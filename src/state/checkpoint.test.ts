import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditLogger, verifyAuditLog } from "./auditLog.js";
import { CheckpointManager, readCheckpoint } from "./checkpoint.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "proofshift-ckpt-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("CheckpointManager", () => {
  it("tracks completed files and resumes unfinished runs without repeating work", () => {
    const dir = makeTempDir();
    const checkpointPath = path.join(dir, "runs", "checkpoint.json");
    const auditLogPath = path.join(dir, "runs", "night-shift.log");
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const log1 = new AuditLogger(auditLogPath);
    const first = CheckpointManager.initOrResume({
      checkpointPath,
      targetRepoPath: "./target-repo",
      baseBranch: "main",
      runId: "ps-test-1",
      auditLog: log1
    });
    expect(first.resumed).toBe(false);

    first.manager.setScanSnapshot({
      baselineCoverage: 82.5,
      currentCoverage: 82.5,
      qualityGateStatus: "ERROR",
      hotspots: [],
      queue: [
        {
          filePath: "src/a.ts",
          componentKey: "k:src/a.ts",
          coverage: 70,
          uncoveredLines: 10,
          complexity: 4,
          riskScore: 40,
          source: "local-vitest"
        },
        {
          filePath: "src/b.ts",
          componentKey: "k:src/b.ts",
          coverage: 60,
          uncoveredLines: 15,
          complexity: 5,
          riskScore: 75,
          source: "local-vitest"
        }
      ]
    });

    first.manager.recordFileResult({
      filePath: "src/a.ts",
      outcome: "FIXED",
      branchName: "proofshift/harden-a",
      testFilePath: "src/a.proofshift.test.ts",
      testsAdded: 4,
      mutantsTested: 3,
      mutantsKilled: 3,
      reason: "MUTANT_KILLED",
      retriesUsed: 0,
      timestamp: new Date().toISOString()
    });
    first.manager.setActiveStep("src/b.ts", "MUTATION_GATE");
    first.manager.markInterrupted();

    const log2 = new AuditLogger(auditLogPath);
    const second = CheckpointManager.initOrResume({
      checkpointPath,
      targetRepoPath: "./target-repo",
      baseBranch: "main",
      runId: "ps-test-2",
      auditLog: log2
    });

    expect(second.resumed).toBe(true);
    const resumedState = second.manager.getState();
    expect(resumedState.runId).toBe("ps-test-1");
    expect(resumedState.restartCount).toBe(1);
    expect(resumedState.restartEvents).toHaveLength(1);
    expect(resumedState.completedFiles).toEqual(["src/a.ts"]);
    expect(resumedState.activeFile).toBe("src/b.ts");
    expect(resumedState.activeStep).toBe("MUTATION_GATE");

    expect(consoleSpy).toHaveBeenCalledWith(
      "[SYSTEM] [RESUME] Resuming from checkpoint: skipping 1 completed files, continuing src/b.ts at step MUTATION_GATE"
    );
    expect(verifyAuditLog(auditLogPath).valid).toBe(true);
  });

  it("starts a fresh run when the prior checkpoint is already completed and handles empty files", () => {
    const dir = makeTempDir();
    const checkpointPath = path.join(dir, "checkpoint.json");
    const auditLogPath = path.join(dir, "night-shift.log");

    writeFileSync(checkpointPath, "", "utf8");
    expect(readCheckpoint(checkpointPath)).toBeNull();

    const log = new AuditLogger(auditLogPath);
    const first = CheckpointManager.initOrResume({
      checkpointPath,
      targetRepoPath: "./target-repo",
      baseBranch: "main",
      runId: "run-done",
      auditLog: log
    });
    first.manager.markCompleted();

    const second = CheckpointManager.initOrResume({
      checkpointPath,
      targetRepoPath: "./target-repo",
      baseBranch: "main",
      runId: "run-fresh",
      auditLog: log
    });

    expect(second.resumed).toBe(false);
    expect(second.manager.getState().runId).toBe("run-fresh");
    expect(second.manager.getState().restartCount).toBe(0);
  });
});
