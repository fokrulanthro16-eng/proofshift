import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ProofShiftConfig } from "../types.js";
import { runTargetedVitest } from "./mutator.js";

const execFileAsync = promisify(execFile);

const TIRION_TIMEOUT_MS = 120_000;
const MAX_COMPILE_RETRIES = 2;

export interface TirionExecutionOptions {
  readonly config: ProofShiftConfig;
  readonly sourceRelPath: string;
  readonly memoryLessons: readonly string[];
  readonly stricterGuidance?: string;
  readonly onAttemptLog?: (message: string) => void;
}

export interface TirionExecutionResult {
  readonly ok: boolean;
  readonly testFileRelPath: string;
  readonly retriesUsed: number;
  readonly testsOutput: string;
  readonly errorReason?: string;
}

/**
 * Computes `<name>.proofshift.test.ts` beside the target TypeScript module.
 */
export function buildProofShiftTestPath(sourceRelPath: string): string {
  const normalized = sourceRelPath.replaceAll("\\", "/");
  const withoutExt = normalized.replace(/\.tsx?$/i, "");
  return `${withoutExt}.proofshift.test.ts`;
}

/**
 * Extracts Ollama base model slug from an Omega model spec (`ollama:qwen2.5-coder:7b` -> `qwen2.5-coder:7b`).
 */
export function parseTirionProviderEnv(omegaModel: string): {
  readonly profile: string;
  readonly baseModel: string;
} {
  const colonIdx = omegaModel.indexOf(":");
  if (colonIdx <= 0) {
    return { profile: "ollama", baseModel: omegaModel };
  }
  return {
    profile: omegaModel.slice(0, colonIdx),
    baseModel: omegaModel.slice(colonIdx + 1)
  };
}

function resolveTirionCommand(env: NodeJS.ProcessEnv): {
  command: string;
  prefixArgs: string[];
  env: NodeJS.ProcessEnv;
} {
  const nextEnv: NodeJS.ProcessEnv = { ...env };
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? "";
    const tirionDir = path.join(localAppData, "Programs", "tirion");
    const tirionExe = path.join(tirionDir, "tirion.exe");
    if (existsSync(tirionExe)) {
      const currentPath = nextEnv.PATH ?? nextEnv.Path ?? "";
      if (!currentPath.toLowerCase().includes(tirionDir.toLowerCase())) {
        nextEnv.PATH = `${tirionDir};${currentPath}`;
      }
      return { command: tirionExe, prefixArgs: [], env: nextEnv };
    }
    return { command: "cmd.exe", prefixArgs: ["/d", "/s", "/c", "tirion"], env: nextEnv };
  }
  return { command: "tirion", prefixArgs: [], env: nextEnv };
}

function extractTsCodeBlock(text: string): string | null {
  const regex = /```(?:ts|typescript|tsx)?\r?\n([\s\S]*?)```/gi;
  let best: string | null = null;
  let match: RegExpExecArray | null = regex.exec(text);
  while (match !== null) {
    const candidate = match[1].trim();
    if (
      candidate.includes("expect(") &&
      (candidate.includes("import ") || candidate.includes("require("))
    ) {
      if (!best || candidate.length > best.length) {
        best = candidate;
      }
    }
    match = regex.exec(text);
  }
  return best;
}

function hashFileIfExists(absPath: string): string | null {
  if (!existsSync(absPath)) {
    return null;
  }
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

async function listModifiedTrackedFiles(repoPath: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("git", ["diff", "--name-only"], {
      cwd: repoPath,
      timeout: 15_000
    });
    return stdout
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  } catch {
    return [];
  }
}

async function restoreUnwantedModifications(
  repoPath: string,
  allowedRelPath: string,
  sourceBaselineHash: string | null,
  sourceAbsPath: string,
  sourceOriginalText: string
): Promise<void> {
  const modified = await listModifiedTrackedFiles(repoPath);
  const normalizedAllowed = allowedRelPath.replaceAll("\\", "/");
  for (const file of modified) {
    if (file.replaceAll("\\", "/") !== normalizedAllowed) {
      await execFileAsync("git", ["checkout", "--", file], {
        cwd: repoPath,
        timeout: 15_000
      }).catch(() => undefined);
    }
  }
  if (sourceBaselineHash !== null && hashFileIfExists(sourceAbsPath) !== sourceBaselineHash) {
    writeFileSync(sourceAbsPath, sourceOriginalText, "utf8");
  }
}

function readSiblingTestSnippet(
  targetRepoPath: string,
  sourceRelPath: string
): string | null {
  const dir = path.dirname(sourceRelPath);
  const base = path.basename(sourceRelPath, path.extname(sourceRelPath));
  const candidates = [
    path.join(dir, `${base}.test.ts`),
    path.join(dir, `${base}.spec.ts`),
    path.join(dir, "index.test.ts")
  ];
  for (const candidate of candidates) {
    const abs = path.resolve(targetRepoPath, candidate);
    if (existsSync(abs)) {
      return readFileSync(abs, "utf8").slice(0, 1_400);
    }
  }
  return null;
}

function findUncoveredLines(
  targetRepoPath: string,
  sourceRelPath: string
): number[] {
  const covPath = path.join(targetRepoPath, "coverage", "coverage-final.json");
  if (!existsSync(covPath)) {
    return [];
  }
  try {
    const raw = JSON.parse(readFileSync(covPath, "utf8")) as Record<
      string,
      {
        statementMap?: Record<string, { start?: { line?: number } }>;
        s?: Record<string, number>;
      }
    >;
    const normalizedTarget = sourceRelPath.replaceAll("\\", "/").toLowerCase();
    for (const [key, entry] of Object.entries(raw)) {
      if (!key.replaceAll("\\", "/").toLowerCase().endsWith(normalizedTarget)) {
        continue;
      }
      const lines = new Set<number>();
      for (const [stmtId, hits] of Object.entries(entry.s ?? {})) {
        if (hits === 0) {
          const lineNum = entry.statementMap?.[stmtId]?.start?.line;
          if (typeof lineNum === "number") {
            lines.add(lineNum);
          }
        }
      }
      return Array.from(lines).sort((a, b) => a - b).slice(0, 20);
    }
  } catch {
    return [];
  }
  return [];
}

function buildCompactSourceContext(
  sourceContent: string,
  uncoveredLines: readonly number[]
): string {
  const lines = sourceContent.split(/\r?\n/);
  const numbered = lines.map((text, idx) => `${idx + 1}: ${text}`);
  const full = numbered.join("\n");
  if (full.length <= 9_500) {
    return full;
  }

  const keep = new Set<number>();
  for (let i = 0; i < Math.min(35, lines.length); i += 1) {
    keep.add(i);
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*export\s+(async\s+)?(function|class|const)\b/.test(lines[i])) {
      for (let k = Math.max(0, i - 1); k < Math.min(lines.length, i + 55); k += 1) {
        keep.add(k);
      }
    }
  }
  for (const lineNum of uncoveredLines) {
    const idx = lineNum - 1;
    for (let k = Math.max(0, idx - 6); k <= Math.min(lines.length - 1, idx + 8); k += 1) {
      keep.add(k);
    }
  }

  const sorted = Array.from(keep).sort((a, b) => a - b);
  const chunks: string[] = [];
  let prev = -2;
  for (const idx of sorted) {
    if (idx > prev + 1) {
      chunks.push("...");
    }
    chunks.push(numbered[idx]);
    prev = idx;
  }
  return chunks.join("\n").slice(0, 10_000);
}

function extractExportedSymbols(sourceContent: string): string[] {
  const names = new Set<string>();
  const exportPattern = /^export\s+(?:async\s+)?(?:function|class|const|let)\s+([A-Za-z_][A-Za-z0-9_]*)/;
  for (const line of sourceContent.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    const match = exportPattern.exec(trimmed);
    if (match) {
      names.add(match[1]);
    }
  }
  return Array.from(names);
}

function buildTirionPrompt(params: {
  readonly targetRepoPath: string;
  readonly sourceRelPath: string;
  readonly testFileRelPath: string;
  readonly sourceContent: string;
  readonly memoryLessons: readonly string[];
  readonly previousError?: string;
  readonly previousTestCode?: string;
  readonly stricterGuidance?: string;
}): string {
  const baseName = path.basename(params.sourceRelPath, path.extname(params.sourceRelPath));
  const importPath = `./${baseName}.js`;
  const exportedSymbols = extractExportedSymbols(params.sourceContent);
  const uncoveredLines = findUncoveredLines(params.targetRepoPath, params.sourceRelPath);
  const siblingSnippet = readSiblingTestSnippet(params.targetRepoPath, params.sourceRelPath);
  const compactSource = buildCompactSourceContext(params.sourceContent, uncoveredLines);

  if (params.previousTestCode && params.previousError) {
    return [
      `OVERWRITE "${params.testFileRelPath}" (testing "${params.sourceRelPath}") so 100% of Vitest tests pass.`,
      `Available exports from "${importPath}": ${exportedSymbols.join(", ") || "(check source)"}`,
      `RULES:`,
      `- Overwrite ONLY "${params.testFileRelPath}" completely (or output the complete file in one \`\`\`ts block). NEVER modify "${params.sourceRelPath}".`,
      `- Ensure valid imports at the top: import { describe, it, expect } from "vitest"; and import needed symbols from "${importPath}" (plus SuperJSON from "./index.js" if used). NEVER use \`jest\` globals.`,
      `- KEEP all tests that already passed.`,
      `- For EVERY failing test listed in DIAGNOSTICS below: if the fix is obvious from the error (like missing import or wrong expected value), fix it; OTHERWISE DELETE that failing \`it(...)\` block completely so ZERO tests fail.`,
      `- Keep at least 3 strong passing tests with exact \`expect(...)\` assertions.`,
      `- Do NOT run vitest or shell commands yourself.`,
      "",
      `CURRENT TEST FILE (${params.testFileRelPath}):`,
      "```ts",
      params.previousTestCode.slice(0, 4_500),
      "```",
      "",
      "VITEST DIAGNOSTICS:",
      params.previousError.slice(0, 3_500),
      ...(params.stricterGuidance
        ? ["", "MUTATION GATE FEEDBACK:", params.stricterGuidance]
        : [])
    ].join("\n");
  }

  const lessonsBlock =
    params.memoryLessons.length > 0
      ? params.memoryLessons
          .slice(0, 4)
          .map((lesson, idx) => `${idx + 1}. ${lesson}`)
          .join("\n")
      : "Use Vitest ESM imports with .js extensions.";

  const lines = [
    `Create ONLY "${params.testFileRelPath}" to unit-test "${params.sourceRelPath}".`,
    `Exported symbols in "${importPath}": ${exportedSymbols.join(", ") || "(default/named exports)"}`,
    `RULES:`,
    `- NEVER modify "${params.sourceRelPath}" or any file other than "${params.testFileRelPath}".`,
    `- Import { describe, it, expect } from "vitest" and import ONLY exported symbols from "${importPath}" (and SuperJSON from "./index.js" if needed). NEVER use \`jest\` (use \`vi\` from "vitest" if spying).`,
    `- Write 4 to 6 focused, accurate tests matching the exact TypeScript parameter types and return shapes in the source below.`,
    `- Target uncovered lines [${uncoveredLines.join(", ") || "all branches"}] with edge cases (empty inputs, boundaries, symbols/prototypes, error branches — only pass null/undefined where valid or assert toThrow if the function throws).`,
    `- Use strong assertions (toBe, toEqual, toThrow) that FAIL if ===/!==, </<=/>/>=, &&/||, or return booleans mutate.`,
    `- Do NOT run vitest or shell commands yourself — write "${params.testFileRelPath}" directly and stop.`,
    "",
    "Lessons:",
    lessonsBlock
  ];

  if (siblingSnippet) {
    lines.push("", "Working test style example from this repo:", "```ts", siblingSnippet, "```");
  }

  if (params.stricterGuidance) {
    lines.push("", "MUTATION GATE FEEDBACK (MUST FIX):", params.stricterGuidance);
  }

  lines.push(
    "",
    `Target source excerpt (${params.sourceRelPath}):`,
    "```ts",
    compactSource,
    "```"
  );

  return lines.join("\n");
}

async function spawnTirionPrompt(params: {
  readonly targetRepoPath: string;
  readonly promptText: string;
  readonly omegaModel: string;
}): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  const stamp = `${process.pid}-${Date.now()}`;
  const promptAbsPath = path.join(os.tmpdir(), `proofshift-prompt-${stamp}.tmp`);
  const instructionsAbsPath = path.join(os.tmpdir(), `proofshift-inst-${stamp}.tmp`);

  writeFileSync(promptAbsPath, params.promptText, "utf8");
  writeFileSync(
    instructionsAbsPath,
    "You are a fast TypeScript Vitest test writer. Write the requested .proofshift.test.ts file directly using your file edit/write tool, verify exact symbol imports, and stop immediately without running unrelated commands.",
    "utf8"
  );

  const { profile, baseModel } = parseTirionProviderEnv(params.omegaModel);
  const resolved = resolveTirionCommand(process.env);

  const childEnv: NodeJS.ProcessEnv = {
    ...resolved.env,
    TIRION_BUILD_PROVIDER_PROFILE: profile,
    TIRION_BUILD_BASE_MODEL: baseModel,
    OLLAMA_NUM_CTX: "16384",
    OLLAMA_KEEP_ALIVE: "30m"
  };

  const args = [
    ...resolved.prefixArgs,
    "--prompt",
    `@${promptAbsPath}`,
    "--instructions-file",
    instructionsAbsPath,
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "auto-approve-ask",
    "--deny-tool",
    "shell",
    "--ephemeral",
    "--in-process",
    "--no-subagents",
    "--no-memory-auto-save",
    "--timeout",
    "110"
  ];

  try {
    return await new Promise((resolve) => {
      const child = spawn(resolved.command, args, {
        cwd: params.targetRepoPath,
        env: childEnv,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"]
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          child.kill();
        }
      }, TIRION_TIMEOUT_MS);

      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      child.on("error", (err) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({
          exitCode: 1,
          stdout,
          stderr: `${stderr}\n${err.message}`.trim(),
          timedOut
        });
      });

      child.on("close", (code) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({
          exitCode: code ?? (timedOut ? 143 : 1),
          stdout,
          stderr,
          timedOut
        });
      });
    });
  } finally {
    rmSync(promptAbsPath, { force: true });
    rmSync(instructionsAbsPath, { force: true });
  }
}

/**
 * Invokes headless Tirion CLI backed by local Ollama to generate and verify
 * `<name>.proofshift.test.ts` with up to 2 stderr-feedback compile/test retries.
 */
export async function generateAndVerifyTestsWithTirion(
  options: TirionExecutionOptions
): Promise<TirionExecutionResult> {
  const testFileRelPath = buildProofShiftTestPath(options.sourceRelPath);
  const testAbsPath = path.resolve(options.config.targetRepoPath, testFileRelPath);
  const sourceAbsPath = path.resolve(options.config.targetRepoPath, options.sourceRelPath);
  const sourceContent = readFileSync(sourceAbsPath, "utf8");
  const sourceHash = hashFileIfExists(sourceAbsPath);

  let previousError: string | undefined;

  for (let attempt = 0; attempt <= MAX_COMPILE_RETRIES; attempt += 1) {
    options.onAttemptLog?.(
      `Tirion attempt ${attempt + 1}/${MAX_COMPILE_RETRIES + 1} for ${options.sourceRelPath}`
    );

    const existingTestCode = existsSync(testAbsPath)
      ? readFileSync(testAbsPath, "utf8")
      : undefined;

    const promptText = buildTirionPrompt({
      targetRepoPath: options.config.targetRepoPath,
      sourceRelPath: options.sourceRelPath,
      testFileRelPath,
      sourceContent,
      memoryLessons: options.memoryLessons,
      previousError,
      previousTestCode: existingTestCode,
      stricterGuidance: options.stricterGuidance
    });

    const prevTestHash = hashFileIfExists(testAbsPath);
    const run = await spawnTirionPrompt({
      targetRepoPath: options.config.targetRepoPath,
      promptText,
      omegaModel: options.config.omegaModel
    });

    await restoreUnwantedModifications(
      options.config.targetRepoPath,
      testFileRelPath,
      sourceHash,
      sourceAbsPath,
      sourceContent
    );

    if (run.timedOut) {
      previousError = `Tirion CLI timed out after ${TIRION_TIMEOUT_MS / 1000}s`;
      continue;
    }

    const currentTestHash = hashFileIfExists(testAbsPath);
    if (!existsSync(testAbsPath) || currentTestHash === prevTestHash) {
      const extracted = extractTsCodeBlock(run.stdout);
      if (extracted) {
        writeFileSync(testAbsPath, `${extracted}\n`, "utf8");
      }
    }

    if (!existsSync(testAbsPath)) {
      previousError = `Tirion did not create ${testFileRelPath}. stderr=${run.stderr.slice(0, 400)}`;
      continue;
    }

    const testContent = readFileSync(testAbsPath, "utf8");
    if (!testContent.includes("expect(")) {
      previousError = `Generated ${testFileRelPath} has no Vitest expect() assertions.`;
      continue;
    }

    const vitestResult = await runTargetedVitest(
      options.config.targetRepoPath,
      testFileRelPath,
      true
    );
    if (vitestResult.passed) {
      return {
        ok: true,
        testFileRelPath,
        retriesUsed: attempt,
        testsOutput: `${vitestResult.passedTests ?? 1} passed`
      };
    }

    previousError = vitestResult.output;
  }

  rmSync(testAbsPath, { force: true });
  return {
    ok: false,
    testFileRelPath,
    retriesUsed: MAX_COMPILE_RETRIES,
    testsOutput: previousError ?? "Unknown test verification failure",
    errorReason: `SKIPPED_COMPILE_FAIL after ${MAX_COMPILE_RETRIES + 1} attempts: ${(previousError ?? "").slice(0, 240)}`
  };
}
