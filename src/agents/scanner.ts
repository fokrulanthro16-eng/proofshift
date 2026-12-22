import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ProofShiftConfig,
  QualityGateCondition,
  QualityGateSummary,
  SecurityHotspot,
  TargetFileRisk
} from "../types.js";

const execFileAsync = promisify(execFile);

export interface ScanReport {
  readonly source: "sonarcloud" | "local-vitest";
  readonly baselineCoverage: number;
  readonly qualityGate: QualityGateSummary;
  readonly hotspots: SecurityHotspot[];
  readonly rankedFiles: TargetFileRisk[];
}

interface SonarMeasure {
  readonly metric: string;
  readonly value?: string;
}

interface SonarComponent {
  readonly key: string;
  readonly path?: string;
  readonly name?: string;
  readonly measures?: SonarMeasure[];
}

interface SonarComponentTreeResponse {
  readonly paging?: {
    readonly total: number;
    readonly pageIndex: number;
    readonly pageSize: number;
  };
  readonly components?: SonarComponent[];
}

interface SonarComponentResponse {
  readonly component?: SonarComponent;
}

interface SonarHotspotsResponse {
  readonly hotspots?: Array<{
    readonly key: string;
    readonly component: string;
    readonly line?: number;
    readonly message?: string;
    readonly vulnerabilityProbability?: string;
    readonly securityCategory?: string;
    readonly status?: string;
  }>;
}

interface SonarQualityGateResponse {
  readonly projectStatus?: {
    readonly status?: string;
    readonly conditions?: Array<{
      readonly metricKey: string;
      readonly status: string;
      readonly actualValue?: string;
      readonly errorThreshold?: string;
    }>;
  };
}

interface CoverageSummaryEntry {
  readonly lines?: {
    readonly total: number;
    readonly covered: number;
    readonly pct: number;
  };
  readonly statements?: {
    readonly total: number;
    readonly covered: number;
    readonly pct: number;
  };
}

function stripCommentsAndStrings(sourceText: string): string {
  const out: string[] = [];
  let i = 0;
  const len = sourceText.length;

  while (i < len) {
    const ch = sourceText[i];
    const next = i + 1 < len ? sourceText[i + 1] : "";

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && sourceText[i] !== "\n") {
        i += 1;
      }
      out.push(" ");
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(sourceText[i] === "*" && sourceText[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      out.push(" ");
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (sourceText[i] === "\\") {
          i += 2;
          continue;
        }
        if (sourceText[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out.push('""');
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

/**
 * Estimates McCabe cyclomatic complexity from TypeScript source control-flow constructs.
 */
export function estimateComplexity(sourceText: string): number {
  const stripped = stripCommentsAndStrings(sourceText);
  const branchTokens = stripped.match(
    /\b(if|else\s+if|for|while|case|catch)\b|\?\?|\|\||&&|\?/g
  );
  return 1 + (branchTokens ? branchTokens.length : 0);
}

/**
 * Computes normalized risk score for ranking uncovered source files.
 */
export function computeRiskScore(uncoveredLines: number, complexity: number): number {
  return uncoveredLines * Math.max(1, complexity);
}

function isEligibleTargetSource(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  if (!normalized.endsWith(".ts") || normalized.endsWith(".d.ts")) {
    return false;
  }
  if (
    normalized.includes(".test.") ||
    normalized.includes(".spec.") ||
    normalized.includes("/__tests__/") ||
    normalized.includes("/test/") ||
    normalized.includes("/dist/") ||
    normalized.includes("/node_modules/")
  ) {
    return false;
  }
  return true;
}

async function fetchSonarJson<T>(url: string, token: string): Promise<T> {
  const basicAuth = Buffer.from(`${token}:`, "utf8").toString("base64");
  const response = await fetch(url, {
    headers: {
      Authorization: `Basic ${basicAuth}`,
      Accept: "application/json"
    }
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`SonarQube Cloud API ${response.status} (${url}): ${body.slice(0, 300)}`);
  }
  return (await response.json()) as T;
}

function readMeasureNumber(measures: readonly SonarMeasure[] | undefined, key: string): number {
  const found = measures?.find((item) => item.metric === key);
  if (!found || found.value === undefined) {
    return 0;
  }
  const num = Number.parseFloat(found.value);
  return Number.isFinite(num) ? num : 0;
}

/**
 * Queries live SonarQube Cloud REST API for component coverage, complexity, hotspots, and quality gate.
 */
export async function scanWithSonarCloud(config: ProofShiftConfig): Promise<ScanReport> {
  if (!config.sonarToken || !config.sonarProjectKey) {
    throw new Error(
      "Missing SONAR_TOKEN or SONAR_PROJECT_KEY in .env. Populate SonarQube Cloud credentials or pass --local-coverage-fallback."
    );
  }

  const baseUrl = "https://sonarcloud.io";
  const projectKey = encodeURIComponent(config.sonarProjectKey);

  const [projectMeasure, qualityGateRaw, hotspotsRaw] = await Promise.all([
    fetchSonarJson<SonarComponentResponse>(
      `${baseUrl}/api/measures/component?component=${projectKey}&metricKeys=coverage,uncovered_lines,complexity`,
      config.sonarToken
    ),
    fetchSonarJson<SonarQualityGateResponse>(
      `${baseUrl}/api/qualitygates/project_status?projectKey=${projectKey}`,
      config.sonarToken
    ),
    fetchSonarJson<SonarHotspotsResponse>(
      `${baseUrl}/api/hotspots/search?projectKey=${projectKey}&status=TO_REVIEW&ps=100`,
      config.sonarToken
    )
  ]);

  const rankedFiles: TargetFileRisk[] = [];
  let page = 1;
  const pageSize = 500;

  while (true) {
    const tree = await fetchSonarJson<SonarComponentTreeResponse>(
      `${baseUrl}/api/measures/component_tree?component=${projectKey}&metricKeys=coverage,uncovered_lines,complexity&qualifiers=FIL&ps=${pageSize}&p=${page}`,
      config.sonarToken
    );

    const components = tree.components ?? [];
    for (const component of components) {
      const filePath = component.path ?? component.name ?? "";
      if (!isEligibleTargetSource(filePath)) {
        continue;
      }
      const coverage = readMeasureNumber(component.measures, "coverage");
      const uncoveredLines = Math.round(readMeasureNumber(component.measures, "uncovered_lines"));
      const complexity = Math.max(1, Math.round(readMeasureNumber(component.measures, "complexity")));
      if (uncoveredLines <= 0) {
        continue;
      }
      rankedFiles.push({
        filePath: filePath.replaceAll("\\", "/"),
        componentKey: component.key,
        coverage,
        uncoveredLines,
        complexity,
        riskScore: computeRiskScore(uncoveredLines, complexity),
        source: "sonarcloud"
      });
    }

    const total = tree.paging?.total ?? components.length;
    if (page * pageSize >= total || components.length === 0) {
      break;
    }
    page += 1;
  }

  rankedFiles.sort((a, b) => b.riskScore - a.riskScore || a.filePath.localeCompare(b.filePath));

  const baselineCoverage = readMeasureNumber(projectMeasure.component?.measures, "coverage");
  const conditions: QualityGateCondition[] = (qualityGateRaw.projectStatus?.conditions ?? []).map(
    (c) => ({
      metricKey: c.metricKey,
      status: c.status,
      actualValue: c.actualValue,
      errorThreshold: c.errorThreshold
    })
  );

  const hotspots: SecurityHotspot[] = (hotspotsRaw.hotspots ?? []).map((item) => ({
    key: item.key,
    component: item.component,
    line: item.line,
    message: item.message ?? "Security hotspot requires review",
    vulnerabilityProbability: item.vulnerabilityProbability ?? "MEDIUM",
    securityCategory: item.securityCategory ?? "security",
    status: item.status ?? "TO_REVIEW"
  }));

  return {
    source: "sonarcloud",
    baselineCoverage,
    qualityGate: {
      status: qualityGateRaw.projectStatus?.status ?? "NONE",
      projectKey: config.sonarProjectKey,
      conditions
    },
    hotspots,
    rankedFiles
  };
}

/**
 * Executes real Vitest V8 coverage inside `targetRepoPath` and returns JSON coverage metrics.
 */
export async function runLocalVitestCoverage(targetRepoPath: string): Promise<void> {
  const vitestEntry = path.join(targetRepoPath, "node_modules", "vitest", "vitest.mjs");
  const useNodeDirect = existsSync(vitestEntry);
  const command = useNodeDirect
    ? process.execPath
    : process.platform === "win32"
      ? "cmd.exe"
      : "npx";
  const prefix = useNodeDirect
    ? [vitestEntry]
    : process.platform === "win32"
      ? ["/d", "/s", "/c", "npx.cmd", "vitest"]
      : ["vitest"];

  try {
    await execFileAsync(
      command,
      [
        ...prefix,
        "run",
        "--coverage.enabled",
        "--coverage.reporter=json-summary",
        "--coverage.reporter=json"
      ],
      {
        cwd: targetRepoPath,
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024
      }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("coverage.enabled")) {
      throw error;
    }
    await execFileAsync(
      command,
      [
        ...prefix,
        "run",
        "--coverage",
        "--coverage.reporter=json-summary",
        "--coverage.reporter=json"
      ],
      {
        cwd: targetRepoPath,
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024
      }
    );
  }
}

/**
 * Reads real Vitest coverage JSON from `targetRepoPath/coverage/coverage-summary.json`
 * (running Vitest coverage first if requested or missing).
 */
export async function scanWithLocalVitestFallback(
  config: ProofShiftConfig,
  refreshCoverage = true
): Promise<ScanReport> {
  const summaryPath = path.join(config.targetRepoPath, "coverage", "coverage-summary.json");
  if (refreshCoverage || !existsSync(summaryPath)) {
    await runLocalVitestCoverage(config.targetRepoPath);
  }

  if (!existsSync(summaryPath)) {
    throw new Error(
      `Local Vitest coverage summary was not generated at ${summaryPath}. Verify @vitest/coverage-v8 is installed in ${config.targetRepoPath}.`
    );
  }

  const parsed = JSON.parse(readFileSync(summaryPath, "utf8")) as Record<
    string,
    CoverageSummaryEntry
  >;

  const totalEntry = parsed.total;
  const baselineCoverage =
    totalEntry?.lines?.pct ?? totalEntry?.statements?.pct ?? 0;

  const rankedFiles: TargetFileRisk[] = [];

  for (const [rawKey, entry] of Object.entries(parsed)) {
    if (rawKey === "total") {
      continue;
    }
    const relPath = path.isAbsolute(rawKey)
      ? path.relative(config.targetRepoPath, rawKey).replaceAll("\\", "/")
      : rawKey.replaceAll("\\", "/");

    if (!isEligibleTargetSource(relPath)) {
      continue;
    }

    const totalLines = entry.lines?.total ?? entry.statements?.total ?? 0;
    const coveredLines = entry.lines?.covered ?? entry.statements?.covered ?? 0;
    const uncoveredLines = Math.max(0, totalLines - coveredLines);
    const pct = entry.lines?.pct ?? entry.statements?.pct ?? 100;

    if (uncoveredLines <= 0) {
      continue;
    }

    const absPath = path.resolve(config.targetRepoPath, relPath);
    const sourceText = existsSync(absPath) ? readFileSync(absPath, "utf8") : "";
    const complexity = estimateComplexity(sourceText);

    rankedFiles.push({
      filePath: relPath,
      componentKey: `${config.sonarProjectKey || "local"}:${relPath}`,
      coverage: pct,
      uncoveredLines,
      complexity,
      riskScore: computeRiskScore(uncoveredLines, complexity),
      source: "local-vitest"
    });
  }

  rankedFiles.sort((a, b) => b.riskScore - a.riskScore || a.filePath.localeCompare(b.filePath));

  return {
    source: "local-vitest",
    baselineCoverage,
    qualityGate: {
      status: baselineCoverage >= 80 ? "OK" : "ERROR",
      projectKey: config.sonarProjectKey || path.basename(config.targetRepoPath),
      conditions: [
        {
          metricKey: "local_line_coverage",
          status: baselineCoverage >= 80 ? "OK" : "ERROR",
          actualValue: String(baselineCoverage),
          errorThreshold: "80"
        }
      ]
    },
    hotspots: [],
    rankedFiles
  };
}

/**
 * Discovers uncovered TypeScript targets via live SonarQube Cloud API or explicit local Vitest fallback.
 */
export async function scanRepositoryRisks(
  config: ProofShiftConfig,
  refreshLocal = true
): Promise<ScanReport> {
  if (config.localCoverageFallback) {
    return scanWithLocalVitestFallback(config, refreshLocal);
  }
  return scanWithSonarCloud(config);
}
