import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { MutantRecord } from "../types.js";

const execFileAsync = promisify(execFile);

export interface CandidateMutant {
  readonly line: number;
  readonly originalLine: string;
  readonly mutatedLine: string;
  readonly operatorLabel: string;
  readonly mutatedSource: string;
}

export interface MutationGateOutcome {
  readonly accepted: boolean;
  readonly originalTestPassed: boolean;
  readonly testsAdded: number;
  readonly mutantsTested: number;
  readonly mutantsKilled: number;
  readonly caughtMutantDiff?: string;
  readonly mutants: MutantRecord[];
  readonly reason: string;
}

export interface GitCommitResult {
  readonly branchName: string;
  readonly commitSha: string;
  readonly diffStats: string;
}

interface MutationRule {
  readonly label: string;
  readonly pattern: RegExp;
  readonly replace: (line: string) => string | null;
}

const MUTATION_RULES: readonly MutationRule[] = [
  {
    label: "=== -> !==",
    pattern: /\s===\s/,
    replace: (line) => {
      const next = line.replace(" === ", " !== ");
      return next === line ? null : next;
    }
  },
  {
    label: "!== -> ===",
    pattern: /\s!==\s/,
    replace: (line) => {
      const next = line.replace(" !== ", " === ");
      return next === line ? null : next;
    }
  },
  {
    label: "> -> <=",
    pattern: /\s>\s/,
    replace: (line) => {
      const next = line.replace(" > ", " <= ");
      return next === line ? null : next;
    }
  },
  {
    label: "<= -> >",
    pattern: /\s<=\s/,
    replace: (line) => {
      const next = line.replace(" <= ", " > ");
      return next === line ? null : next;
    }
  },
  {
    label: "< -> >=",
    pattern: /\s<\s/,
    replace: (line) => {
      const next = line.replace(" < ", " >= ");
      return next === line ? null : next;
    }
  },
  {
    label: ">= -> <",
    pattern: /\s>=\s/,
    replace: (line) => {
      const next = line.replace(" >= ", " < ");
      return next === line ? null : next;
    }
  },
  {
    label: "&& -> ||",
    pattern: /\s&&\s/,
    replace: (line) => {
      const next = line.replace(" && ", " || ");
      return next === line ? null : next;
    }
  },
  {
    label: "|| -> &&",
    pattern: /\s\|\|\s/,
    replace: (line) => {
      const next = line.replace(" || ", " && ");
      return next === line ? null : next;
    }
  },
  {
    label: "return true -> return false",
    pattern: /\breturn\s+true\b/,
    replace: (line) => {
      const next = line.replace(/\breturn\s+true\b/, "return false");
      return next === line ? null : next;
    }
  },
  {
    label: "return false -> return true",
    pattern: /\breturn\s+false\b/,
    replace: (line) => {
      const next = line.replace(/\breturn\s+false\b/, "return true");
      return next === line ? null : next;
    }
  }
];

function isMutatableCodeLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("import ") ||
    trimmed.startsWith("export type ") ||
    trimmed.startsWith("type ") ||
    trimmed.startsWith("interface ")
  ) {
    return false;
  }
  return true;
}

function isLoopConditionLine(line: string): boolean {
  const trimmed = line.trim();
  return /^(for|while)\s*\(/.test(trimmed);
}

/**
 * Generates up to `maxMutants` deterministic single-line mutations for a TypeScript source file.
 */
export function generateSingleLineMutants(
  sourceText: string,
  maxMutants = 3
): CandidateMutant[] {
  const newline = sourceText.includes("\r\n") ? "\r\n" : "\n";
  const lines = sourceText.split(/\r?\n/);
  const candidates: CandidateMutant[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    if (candidates.length >= maxMutants) {
      break;
    }
    const line = lines[index];
    if (!isMutatableCodeLine(line)) {
      continue;
    }
    const isLoop = isLoopConditionLine(line);

    for (const rule of MUTATION_RULES) {
      if (
        isLoop &&
        (rule.label.includes(">") || rule.label.includes("<"))
      ) {
        continue;
      }
      if (!rule.pattern.test(line)) {
        continue;
      }
      const mutatedLine = rule.replace(line);
      if (!mutatedLine || mutatedLine === line) {
        continue;
      }
      const copy = [...lines];
      copy[index] = mutatedLine;
      candidates.push({
        line: index + 1,
        originalLine: line.trim(),
        mutatedLine: mutatedLine.trim(),
        operatorLabel: rule.label,
        mutatedSource: copy.join(newline)
      });
      break;
    }
  }

  return candidates;
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function parsePassedTestsCount(output: string): number {
  const match = /\b(\d+)\s+passed\b/i.exec(output);
  if (!match) {
    return 0;
  }
  const count = Number.parseInt(match[1], 10);
  return Number.isFinite(count) ? count : 0;
}

export interface TargetedVitestResult {
  readonly passed: boolean;
  readonly exitCode: number;
  readonly output: string;
  readonly passedTests?: number;
  readonly failedTests?: number;
  readonly failureDetails?: readonly string[];
}

interface VitestJsonReport {
  readonly numPassedTests?: number;
  readonly numFailedTests?: number;
  readonly testResults?: Array<{
    readonly status?: string;
    readonly message?: string;
    readonly assertionResults?: Array<{
      readonly fullName?: string;
      readonly status?: string;
      readonly failureMessages?: string[];
    }>;
  }>;
}

function parseVitestJsonDiagnostics(rawOutput: string): {
  passedTests: number;
  failedTests: number;
  failureDetails: string[];
} | null {
  const jsonStart = rawOutput.indexOf("{");
  const jsonEnd = rawOutput.lastIndexOf("}");
  if (jsonStart < 0 || jsonEnd <= jsonStart) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawOutput.slice(jsonStart, jsonEnd + 1)) as VitestJsonReport;
    const failureDetails: string[] = [];
    for (const suite of parsed.testResults ?? []) {
      if (suite.status === "failed" && suite.message && (suite.assertionResults ?? []).length === 0) {
        failureDetails.push(`Suite error: ${suite.message.slice(0, 500)}`);
      }
      for (const assertion of suite.assertionResults ?? []) {
        if (assertion.status === "failed") {
          const msg = (assertion.failureMessages ?? []).join(" ").replaceAll(/\s+/g, " ").trim();
          failureDetails.push(`FAIL "${assertion.fullName ?? "test"}": ${msg.slice(0, 350)}`);
        }
      }
    }
    return {
      passedTests: parsed.numPassedTests ?? 0,
      failedTests: parsed.numFailedTests ?? 0,
      failureDetails
    };
  } catch {
    return null;
  }
}

export async function runTargetedVitest(
  targetRepoPath: string,
  testFileRelPath: string,
  includeJsonDiagnostics = false
): Promise<TargetedVitestResult> {
  const normalizedTestPath = testFileRelPath.replaceAll("\\", "/");
  const vitestEntry = path.join(targetRepoPath, "node_modules", "vitest", "vitest.mjs");
  const useNodeDirect = existsSync(vitestEntry);
  const extraFlags = includeJsonDiagnostics ? ["--reporter=json"] : [];
  const command = useNodeDirect
    ? process.execPath
    : process.platform === "win32"
      ? "cmd.exe"
      : "npx";
  const args = useNodeDirect
    ? [vitestEntry, "run", normalizedTestPath, ...extraFlags]
    : process.platform === "win32"
      ? ["/d", "/s", "/c", "npx.cmd", "vitest", "run", normalizedTestPath, ...extraFlags]
      : ["vitest", "run", normalizedTestPath, ...extraFlags];

  try {
    const result = await execFileAsync(command, args, {
      cwd: targetRepoPath,
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024
    });
    const combined = `${result.stdout}\n${result.stderr}`.trim();
    const diag = includeJsonDiagnostics ? parseVitestJsonDiagnostics(result.stdout) : null;
    const passedTests = diag?.passedTests ?? parsePassedTestsCount(combined);
    return {
      passed: passedTests > 0 || !includeJsonDiagnostics,
      exitCode: 0,
      output: includeJsonDiagnostics && passedTests === 0 ? "0 tests executed" : combined,
      passedTests,
      failedTests: diag?.failedTests ?? 0,
      failureDetails: diag?.failureDetails ?? []
    };
  } catch (error) {
    const execErr = error as { code?: number; stdout?: string; stderr?: string; message?: string };
    const stdout = execErr.stdout ?? "";
    const stderr = execErr.stderr ?? "";
    const diag = includeJsonDiagnostics ? parseVitestJsonDiagnostics(stdout) : null;
    const summary =
      diag && diag.failureDetails.length > 0
        ? `Passed=${diag.passedTests}, Failed=${diag.failedTests}\n${diag.failureDetails.join("\n")}`
        : `${stdout}\n${stderr}\n${execErr.message ?? ""}`.trim();
    return {
      passed: false,
      exitCode: typeof execErr.code === "number" ? execErr.code : 1,
      output: summary,
      passedTests: diag?.passedTests,
      failedTests: diag?.failedTests,
      failureDetails: diag?.failureDetails
    };
  }
}

export type TargetedTestRunner = (
  targetRepoPath: string,
  testFileRelPath: string
) => Promise<{ passed: boolean; exitCode: number; output: string }>;

/**
 * Executes the deterministic mutation testing gate on `sourceRelPath` using `testFileRelPath`.
 * Always restores exact original source bytes in a `finally` block and verifies SHA-256 parity.
 */
export async function runMutationGate(params: {
  readonly targetRepoPath: string;
  readonly sourceRelPath: string;
  readonly testFileRelPath: string;
  readonly maxMutants?: number;
  readonly testRunner?: TargetedTestRunner;
}): Promise<MutationGateOutcome> {
  const runner = params.testRunner ?? runTargetedVitest;
  const sourceAbsPath = path.resolve(params.targetRepoPath, params.sourceRelPath);
  const originalSource = readFileSync(sourceAbsPath, "utf8");
  const originalHash = sha256Hex(originalSource);

  const baseline = await runner(params.targetRepoPath, params.testFileRelPath);
  if (!baseline.passed) {
    return {
      accepted: false,
      originalTestPassed: false,
      testsAdded: 0,
      mutantsTested: 0,
      mutantsKilled: 0,
      mutants: [],
      reason: `Tests did not pass on unmutated source: ${baseline.output.slice(0, 200)}`
    };
  }

  const testsAdded = Math.max(1, parsePassedTestsCount(baseline.output));
  const candidates = generateSingleLineMutants(originalSource, params.maxMutants ?? 3);

  if (candidates.length === 0) {
    return {
      accepted: false,
      originalTestPassed: true,
      testsAdded,
      mutantsTested: 0,
      mutantsKilled: 0,
      mutants: [],
      reason: "No deterministic single-line mutation operators matched target file"
    };
  }

  const records: MutantRecord[] = [];
  let firstKilledDiff: string | undefined;

  try {
    for (const candidate of candidates) {
      writeFileSync(sourceAbsPath, candidate.mutatedSource, "utf8");
      const mutantRun = await runner(params.targetRepoPath, params.testFileRelPath);
      const killed = !mutantRun.passed;
      records.push({
        line: candidate.line,
        originalLine: candidate.originalLine,
        mutatedLine: candidate.mutatedLine,
        operatorLabel: candidate.operatorLabel,
        killed,
        exitCode: mutantRun.exitCode
      });

      if (killed && !firstKilledDiff) {
        firstKilledDiff = `line ${candidate.line}: ${candidate.operatorLabel} (${candidate.originalLine} -> ${candidate.mutatedLine})`;
      }
    }
  } finally {
    writeFileSync(sourceAbsPath, originalSource, "utf8");
    const restoredHash = sha256Hex(readFileSync(sourceAbsPath, "utf8"));
    if (restoredHash !== originalHash) {
      throw new Error(
        `Integrity failure: failed to restore exact SHA-256 for ${params.sourceRelPath}`
      );
    }
  }

  const mutantsKilled = records.filter((item) => item.killed).length;
  const accepted = mutantsKilled > 0;

  return {
    accepted,
    originalTestPassed: true,
    testsAdded,
    mutantsTested: records.length,
    mutantsKilled,
    caughtMutantDiff: firstKilledDiff,
    mutants: records,
    reason: accepted
      ? `MUTANT_KILLED (${mutantsKilled}/${records.length} mutants killed)`
      : `WEAK_AI_TEST_REJECTED (0/${records.length} mutants killed — assertions passed on broken code)`
  };
}

/**
 * Sanitizes a source relative path into an isolated git branch name under `proofshift/harden-*`.
 */
export function buildHardenedBranchName(sourceRelPath: string): string {
  const withoutExt = sourceRelPath
    .replaceAll("\\", "/")
    .replace(/\.tsx?$/i, "")
    .replace(/^src\//i, "");
  const rawSlug = withoutExt
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = rawSlug.length;
  while (start < end && rawSlug[start] === "-") {
    start += 1;
  }
  while (end > start && rawSlug[end - 1] === "-") {
    end -= 1;
  }
  const slug = rawSlug.slice(start, end);
  return `proofshift/harden-${slug || "module"}`;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024
  });
  return result.stdout.trim();
}

/**
 * Resolves the current branch name of a git repository.
 */
export async function getCurrentBranch(repoPath: string): Promise<string> {
  const branch = await runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return branch || "main";
}

async function resolveGitAuthorFlags(repoPath: string): Promise<string[]> {
  let hasName = false;
  let hasEmail = false;
  try {
    hasName = (await runGit(repoPath, ["config", "user.name"])).length > 0;
  } catch {
    hasName = false;
  }
  try {
    hasEmail = (await runGit(repoPath, ["config", "user.email"])).length > 0;
  } catch {
    hasEmail = false;
  }

  const flags: string[] = [];
  if (!hasName) {
    flags.push("-c", "user.name=ProofShift");
  }
  if (!hasEmail) {
    flags.push("-c", "user.email=proofshift@users.noreply.github.com");
  }
  return flags;
}

/**
 * Commits ONLY the verified test file to an isolated `proofshift/harden-*` branch
 * and always switches back to `baseBranch` inside a `finally` block.
 */
export async function commitToIsolatedBranch(params: {
  readonly targetRepoPath: string;
  readonly baseBranch: string;
  readonly sourceRelPath: string;
  readonly testFileRelPath: string;
  readonly mutantsKilled: number;
  readonly mutantsTested: number;
}): Promise<GitCommitResult> {
  const branchName = buildHardenedBranchName(params.sourceRelPath);
  const normalizedTestPath = params.testFileRelPath.replaceAll("\\", "/");
  const authorFlags = await resolveGitAuthorFlags(params.targetRepoPath);

  try {
    await runGit(params.targetRepoPath, ["checkout", "-B", branchName]);
    await runGit(params.targetRepoPath, ["add", "--", normalizedTestPath]);
    await runGit(params.targetRepoPath, [
      ...authorFlags,
      "commit",
      "-m",
      `test(proofshift): harden ${params.sourceRelPath} (${params.mutantsKilled}/${params.mutantsTested} mutants killed)`
    ]);
    const commitSha = await runGit(params.targetRepoPath, ["rev-parse", "--short", "HEAD"]);
    const diffStats = await runGit(params.targetRepoPath, [
      "show",
      "--stat",
      "--format=",
      "HEAD"
    ]);

    return {
      branchName,
      commitSha,
      diffStats: diffStats.split(/\r?\n/).pop()?.trim() ?? "1 file changed"
    };
  } catch (error) {
    await runGit(params.targetRepoPath, ["reset", "--", normalizedTestPath]).catch(
      () => undefined
    );
    throw error;
  } finally {
    await runGit(params.targetRepoPath, ["checkout", params.baseBranch]);
  }
}

/**
 * Removes an unaccepted or failed temporary test file cleanly from disk.
 */
export function removeTestFileSafely(
  targetRepoPath: string,
  testFileRelPath: string
): void {
  const absPath = path.resolve(targetRepoPath, testFileRelPath);
  rmSync(absPath, { force: true });
}
