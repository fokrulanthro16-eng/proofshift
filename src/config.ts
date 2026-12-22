import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ProofShiftConfig } from "./types.js";

const DEFAULT_DURATION_HOURS = 6.5;
const DEFAULT_CYCLE_MINUTES = 20;
const DEFAULT_MODEL = "ollama:qwen2.5-coder:7b";

/**
 * Parses a `.env` file into `process.env` for keys not already set in the environment.
 */
export function loadDotEnv(envPath: string): void {
  if (!existsSync(envPath)) {
    return;
  }
  const content = readFileSync(envPath, "utf8");
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export interface CliFlags {
  readonly durationHours: number;
  readonly demoFast: boolean;
  readonly localCoverageFallback: boolean;
}

/**
 * Parses ProofShift orchestrator CLI arguments deterministically.
 */
export function parseCliArgs(argv: readonly string[]): CliFlags {
  let durationHours = DEFAULT_DURATION_HOURS;
  let demoFast = false;
  let localCoverageFallback = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--demo-fast") {
      demoFast = true;
    } else if (arg === "--local-coverage-fallback") {
      localCoverageFallback = true;
    } else if (arg.startsWith("--duration-hours=")) {
      const parsed = Number.parseFloat(arg.slice("--duration-hours=".length));
      if (Number.isFinite(parsed) && parsed > 0) {
        durationHours = parsed;
      }
    } else if (arg === "--duration-hours" && i + 1 < argv.length) {
      const parsed = Number.parseFloat(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        durationHours = parsed;
      }
      i += 1;
    }
  }

  return { durationHours, demoFast, localCoverageFallback };
}

/**
 * Builds the validated ProofShift runtime configuration from `.env`, environment, and CLI args.
 */
export function loadConfig(
  projectRoot: string = process.cwd(),
  argv: readonly string[] = process.argv.slice(2)
): ProofShiftConfig {
  loadDotEnv(path.join(projectRoot, ".env"));
  const flags = parseCliArgs(argv);

  const rawTarget = process.env.TARGET_REPO_PATH?.trim() || "./target-repo";
  const targetRepoPath = path.resolve(projectRoot, rawTarget);
  const runsDir = path.resolve(projectRoot, "runs");

  const rawCycle = Number.parseFloat(process.env.CYCLE_INTERVAL_MINUTES ?? "");
  const cycleIntervalMinutes =
    Number.isFinite(rawCycle) && rawCycle > 0 ? rawCycle : DEFAULT_CYCLE_MINUTES;

  const rawSonarInput = process.env.SONAR_TOKEN?.trim() ?? "";
  const sonarToken = rawSonarInput.startsWith("PASTE_") ? "" : rawSonarInput;

  return {
    projectRoot,
    targetRepoPath,
    runsDir,
    checkpointPath: path.join(runsDir, "checkpoint.json"),
    auditLogPath: path.join(runsDir, "night-shift.log"),
    durableRunsPath: path.join(runsDir, "omega-durable-runs.json"),
    memoryStorePath: path.join(runsDir, "omega-memory.json"),
    reportMdPath: path.join(runsDir, "morning-report.md"),
    reportHtmlPath: path.join(runsDir, "morning-report.html"),
    omegaModel: process.env.OMEGA_MODEL?.trim() || DEFAULT_MODEL,
    sonarToken,
    sonarProjectKey: process.env.SONAR_PROJECT_KEY?.trim() ?? "",
    sonarOrg: process.env.SONAR_ORG?.trim() ?? "",
    cycleIntervalMinutes,
    durationHours: flags.durationHours,
    demoFast: flags.demoFast,
    localCoverageFallback: flags.localCoverageFallback
  };
}
