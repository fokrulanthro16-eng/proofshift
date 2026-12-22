import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import type {
  CheckpointState,
  FileResult,
  PipelineStep,
  SecurityHotspot,
  TargetFileRisk
} from "../types.js";
import type { AuditLogger } from "./auditLog.js";

export const PIPELINE_STEPS: readonly PipelineStep[] = [
  "SCAN",
  "TIRION_WRITE",
  "TEST_VERIFY",
  "MUTATION_GATE",
  "COMMIT",
  "REPORT"
];

/**
 * Atomically persists `state` to `checkpointPath` using write-to-temp + rename.
 */
export function writeCheckpointAtomic(
  checkpointPath: string,
  state: CheckpointState
): void {
  mkdirSync(path.dirname(checkpointPath), { recursive: true });
  const tempPath = `${checkpointPath}.${process.pid}.${Date.now()}.tmp`;
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  writeFileSync(tempPath, payload, "utf8");
  renameSync(tempPath, checkpointPath);
}

/**
 * Reads an existing checkpoint file if present and structurally valid.
 */
export function readCheckpoint(checkpointPath: string): CheckpointState | null {
  if (!existsSync(checkpointPath)) {
    return null;
  }
  const raw = readFileSync(checkpointPath, "utf8");
  if (raw.trim().length === 0) {
    return null;
  }
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("runId" in parsed) ||
    !("completedFiles" in parsed) ||
    !("results" in parsed)
  ) {
    return null;
  }
  return parsed as CheckpointState;
}

export interface InitCheckpointOptions {
  readonly checkpointPath: string;
  readonly targetRepoPath: string;
  readonly baseBranch: string;
  readonly runId: string;
  readonly auditLog: AuditLogger;
  readonly durableRunsPath?: string;
}

function countUnfinishedDurableRuns(durableRunsPath?: string): number {
  if (!durableRunsPath || !existsSync(durableRunsPath)) {
    return 0;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(durableRunsPath, "utf8"));
    if (!Array.isArray(parsed)) {
      return 0;
    }
    return parsed.filter(
      (item): item is { status?: string } =>
        typeof item === "object" &&
        item !== null &&
        "status" in item &&
        (item.status === "queued" || item.status === "running")
    ).length;
  } catch {
    return 0;
  }
}

/**
 * Manages crash-safe checkpoint persistence and startup resume recovery.
 */
export class CheckpointManager {
  readonly checkpointPath: string;
  private state: CheckpointState;

  private constructor(checkpointPath: string, initialState: CheckpointState) {
    this.checkpointPath = checkpointPath;
    this.state = initialState;
  }

  /**
   * Loads an unfinished checkpoint (if present) and logs deterministic resume recovery,
   * or initializes a fresh checkpoint for a new run.
   */
  static initOrResume(options: InitCheckpointOptions): {
    manager: CheckpointManager;
    resumed: boolean;
  } {
    const existing = readCheckpoint(options.checkpointPath);
    const pendingDurableCount = countUnfinishedDurableRuns(options.durableRunsPath);
    const now = new Date().toISOString();

    if (
      existing &&
      existing.status !== "completed" &&
      (existing.queue.length > 0 ||
        existing.completedFiles.length > 0 ||
        existing.activeFile !== null ||
        pendingDurableCount > 0)
    ) {
      const targetLabel = existing.activeFile ?? existing.queue[0]?.filePath ?? "queue";
      const resumeStep = existing.activeStep ?? "SCAN";
      const resumedState: CheckpointState = {
        ...existing,
        status: "running",
        updatedAt: now,
        restartCount: existing.restartCount + 1,
        restartEvents: [
          ...existing.restartEvents,
          {
            detectedAt: existing.updatedAt,
            previousStartedAt: existing.startedAt,
            resumedAt: now,
            skippedCompletedCount: existing.completedFiles.length,
            resumedFile: targetLabel,
            resumedStep: resumeStep
          }
        ]
      };

      writeCheckpointAtomic(options.checkpointPath, resumedState);
      options.auditLog.log(
        "SYSTEM",
        "RESUME",
        `Resuming from checkpoint: skipping ${resumedState.completedFiles.length} completed files, continuing ${targetLabel} at step ${resumeStep}`
      );
      return {
        manager: new CheckpointManager(options.checkpointPath, resumedState),
        resumed: true
      };
    }

    const freshState: CheckpointState = {
      version: 1,
      runId: options.runId,
      status: "running",
      startedAt: now,
      updatedAt: now,
      targetRepoPath: options.targetRepoPath,
      baseBranch: options.baseBranch,
      restartCount: 0,
      restartEvents: [],
      baselineCoverage: 0,
      currentCoverage: 0,
      qualityGateStatus: "UNKNOWN",
      hotspots: [],
      queue: [],
      completedFiles: [],
      activeFile: null,
      activeStep: "SCAN",
      results: []
    };

    writeCheckpointAtomic(options.checkpointPath, freshState);
    return {
      manager: new CheckpointManager(options.checkpointPath, freshState),
      resumed: false
    };
  }

  getState(): CheckpointState {
    return this.state;
  }

  private persist(next: CheckpointState): CheckpointState {
    this.state = {
      ...next,
      updatedAt: new Date().toISOString()
    };
    writeCheckpointAtomic(this.checkpointPath, this.state);
    return this.state;
  }

  setScanSnapshot(params: {
    baselineCoverage?: number;
    currentCoverage: number;
    qualityGateStatus: string;
    hotspots: SecurityHotspot[];
    queue: TargetFileRisk[];
  }): CheckpointState {
    const baselineCoverage =
      this.state.baselineCoverage > 0
        ? this.state.baselineCoverage
        : (params.baselineCoverage ?? params.currentCoverage);

    return this.persist({
      ...this.state,
      baselineCoverage,
      currentCoverage: params.currentCoverage,
      qualityGateStatus: params.qualityGateStatus,
      hotspots: params.hotspots,
      queue: params.queue
    });
  }

  setActiveStep(activeFile: string | null, activeStep: PipelineStep): CheckpointState {
    return this.persist({
      ...this.state,
      activeFile,
      activeStep
    });
  }

  recordFileResult(result: FileResult): CheckpointState {
    const completedSet = new Set(this.state.completedFiles);
    completedSet.add(result.filePath);

    const filteredResults = this.state.results.filter(
      (existing) => existing.filePath !== result.filePath
    );

    return this.persist({
      ...this.state,
      completedFiles: Array.from(completedSet),
      results: [...filteredResults, result]
    });
  }

  updateCoverage(currentCoverage: number, qualityGateStatus?: string): CheckpointState {
    return this.persist({
      ...this.state,
      currentCoverage,
      qualityGateStatus: qualityGateStatus ?? this.state.qualityGateStatus
    });
  }

  markInterrupted(): CheckpointState {
    return this.persist({
      ...this.state,
      status: "interrupted"
    });
  }

  markCompleted(): CheckpointState {
    const now = new Date().toISOString();
    return this.persist({
      ...this.state,
      status: "completed",
      activeFile: null,
      activeStep: "REPORT",
      finishedAt: now
    });
  }
}
