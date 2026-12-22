import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";
import {
  computeRiskScore,
  estimateComplexity,
  scanWithLocalVitestFallback
} from "./scanner.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "proofshift-scanner-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("scanner", () => {
  it("estimates cyclomatic complexity while ignoring comments and strings", () => {
    const code = [
      "// if (fake) while (fake) && ||",
      "export function classify(x: number | null): string {",
      "  const label = 'if (a && b) ? c : d';",
      "  if (x === null || x < 0) {",
      "    return label;",
      "  }",
      "  return x > 10 ? 'high' : 'low';",
      "}"
    ].join("\n");

    const complexity = estimateComplexity(code);
    expect(complexity).toBe(4);
    expect(computeRiskScore(10, complexity)).toBe(40);
  });

  it("reads local Vitest coverage JSON and ranks uncovered .ts files by riskScore", async () => {
    const root = makeTempDir();
    const repo = path.join(root, "target");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    mkdirSync(path.join(repo, "coverage"), { recursive: true });

    const highFile = path.join(repo, "src", "high.ts");
    const lowFile = path.join(repo, "src", "low.ts");

    writeFileSync(
      highFile,
      "export function a(x: number) { if (x > 1 && x < 10) { return 1; } return 0; }\n",
      "utf8"
    );
    writeFileSync(lowFile, "export function b(x: number) { return x; }\n", "utf8");

    const summary = {
      total: { lines: { total: 20, covered: 12, pct: 60 } },
      [highFile]: { lines: { total: 10, covered: 4, pct: 40 } },
      [lowFile]: { lines: { total: 10, covered: 8, pct: 80 } }
    };
    writeFileSync(
      path.join(repo, "coverage", "coverage-summary.json"),
      JSON.stringify(summary),
      "utf8"
    );

    const config = loadConfig(root, ["--local-coverage-fallback"]);
    const report = await scanWithLocalVitestFallback(
      { ...config, targetRepoPath: repo },
      false
    );

    expect(report.baselineCoverage).toBe(60);
    expect(report.rankedFiles).toHaveLength(2);
    expect(report.rankedFiles[0].filePath).toBe("src/high.ts");
    expect(report.rankedFiles[0].uncoveredLines).toBe(6);
    expect(report.rankedFiles[0].riskScore).toBeGreaterThan(
      report.rankedFiles[1].riskScore
    );
  });
});
