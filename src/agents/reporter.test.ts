import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditVerificationResult } from "../state/auditLog.js";
import type { CheckpointState } from "../types.js";
import {
  computeReportMetrics,
  renderMorningReportHtml,
  renderMorningReportMarkdown,
  writeMorningReports
} from "./reporter.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "proofshift-report-"));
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

function buildFixtureState(): CheckpointState {
  return {
    version: 1,
    runId: "ps-report-demo",
    status: "completed",
    startedAt: "2026-12-22T01:00:00.000Z",
    updatedAt: "2026-12-22T07:30:00.000Z",
    finishedAt: "2026-12-22T07:30:00.000Z",
    targetRepoPath: "./target-repo",
    baseBranch: "main",
    restartCount: 1,
    restartEvents: [
      {
        detectedAt: "2026-12-22T03:15:00.000Z",
        previousStartedAt: "2026-12-22T01:00:00.000Z",
        resumedAt: "2026-12-22T03:15:04.000Z",
        skippedCompletedCount: 1,
        resumedFile: "src/util.ts",
        resumedStep: "MUTATION_GATE"
      }
    ],
    baselineCoverage: 79.4,
    currentCoverage: 92.8,
    qualityGateStatus: "OK",
    hotspots: [
      {
        key: "AYx123",
        component: "target:src/plainer.ts",
        line: 42,
        message: "Review dynamic object lookup <script>alert(1)</script>",
        vulnerabilityProbability: "MEDIUM",
        securityCategory: "dos",
        status: "TO_REVIEW"
      }
    ],
    queue: [],
    completedFiles: ["src/util.ts", "src/is.ts"],
    activeFile: null,
    activeStep: "REPORT",
    results: [
      {
        filePath: "src/util.ts",
        outcome: "FIXED",
        branchName: "proofshift/harden-util",
        testFilePath: "src/util.proofshift.test.ts",
        testsAdded: 6,
        mutantsTested: 3,
        mutantsKilled: 3,
        caughtMutantDiff: "line 47: !== -> ===",
        diffStats: "1 file changed, 48 insertions(+)",
        reason: "MUTANT_KILLED (3/3 mutants killed)",
        retriesUsed: 0,
        timestamp: "2026-12-22T03:18:00.000Z"
      },
      {
        filePath: "src/is.ts",
        outcome: "WEAK_TEST_REJECTED",
        testsAdded: 2,
        mutantsTested: 3,
        mutantsKilled: 0,
        reason: "WEAK_AI_TEST_REJECTED (0/3 mutants killed)",
        retriesUsed: 1,
        timestamp: "2026-12-22T04:00:00.000Z"
      }
    ]
  };
}

describe("reporter", () => {
  it("computes accurate KPIs and writes offline dark-mode HTML and Markdown reports", () => {
    const dir = makeTempDir();
    const state = buildFixtureState();
    const audit: AuditVerificationResult = {
      valid: true,
      logPath: path.join(dir, "night-shift.log"),
      entryCount: 18,
      firstTimestamp: "2026-12-22T01:00:00.000Z",
      lastTimestamp: "2026-12-22T07:30:00.000Z",
      elapsedMs: 23_400_000,
      lastHash: "abcdef12"
    };

    const metrics = computeReportMetrics(state);
    expect(metrics.coverageDelta).toBe(13.4);
    expect(metrics.mutantsTested).toBe(6);
    expect(metrics.mutantsKilled).toBe(3);
    expect(metrics.killRatePct).toBe(50);
    expect(metrics.weakTestsRejected).toBe(1);
    expect(metrics.durationDisplay).toBe("6h 30m 0s");

    const md = renderMorningReportMarkdown(state, audit);
    expect(md).toContain("proofshift/harden-util");
    expect(md).toContain("WEAK_TEST_REJECTED");
    expect(md).toContain("2026-12-22T03:15:00.000Z");

    const html = renderMorningReportHtml(state, audit);
    expect(html).toContain("SHA-256 Chain Verified (18 entries)");
    expect(html).toContain("git merge proofshift/harden-util");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toMatch(/https?:\/\/cdn/i);

    const mdPath = path.join(dir, "morning-report.md");
    const htmlPath = path.join(dir, "morning-report.html");
    writeMorningReports({
      state,
      auditStatus: audit,
      reportMdPath: mdPath,
      reportHtmlPath: htmlPath
    });

    expect(readFileSync(mdPath, "utf8")).toContain("# ProofShift Morning Report");
    expect(readFileSync(htmlPath, "utf8")).toContain("<!DOCTYPE html>");
  });
});
