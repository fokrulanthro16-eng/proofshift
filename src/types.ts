export type PipelineStep =
  | "SCAN"
  | "TIRION_WRITE"
  | "TEST_VERIFY"
  | "MUTATION_GATE"
  | "COMMIT"
  | "REPORT";

export type FileOutcome =
  | "FIXED"
  | "WEAK_TEST_REJECTED"
  | "SKIPPED_COMPILE_FAIL"
  | "ESCALATED";

export type AuditAgent =
  | "SYSTEM"
  | "ORCHESTRATOR"
  | "SCANNER"
  | "TIRION"
  | "MUTATOR"
  | "REPORTER";

export interface TargetFileRisk {
  readonly filePath: string;
  readonly componentKey: string;
  readonly coverage: number;
  readonly uncoveredLines: number;
  readonly complexity: number;
  readonly riskScore: number;
  readonly source: "sonarcloud" | "local-vitest";
}

export interface SecurityHotspot {
  readonly key: string;
  readonly component: string;
  readonly line?: number;
  readonly message: string;
  readonly vulnerabilityProbability: string;
  readonly securityCategory: string;
  readonly status: string;
}

export interface QualityGateCondition {
  readonly metricKey: string;
  readonly status: string;
  readonly actualValue?: string;
  readonly errorThreshold?: string;
}

export interface QualityGateSummary {
  readonly status: string;
  readonly projectKey: string;
  readonly conditions: readonly QualityGateCondition[];
}

export interface MutantRecord {
  readonly line: number;
  readonly originalLine: string;
  readonly mutatedLine: string;
  readonly operatorLabel: string;
  readonly killed: boolean;
  readonly exitCode: number;
}

export interface FileResult {
  readonly filePath: string;
  readonly outcome: FileOutcome;
  readonly branchName?: string;
  readonly testFilePath?: string;
  readonly testsAdded: number;
  readonly mutantsTested: number;
  readonly mutantsKilled: number;
  readonly caughtMutantDiff?: string;
  readonly diffStats?: string;
  readonly reason: string;
  readonly retriesUsed: number;
  readonly timestamp: string;
}

export interface RestartEvent {
  readonly detectedAt: string;
  readonly previousStartedAt: string;
  readonly resumedAt: string;
  readonly skippedCompletedCount: number;
  readonly resumedFile?: string;
  readonly resumedStep?: PipelineStep;
}

export interface CheckpointState {
  readonly version: 1;
  readonly runId: string;
  readonly status: "running" | "completed" | "interrupted";
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt?: string;
  readonly targetRepoPath: string;
  readonly baseBranch: string;
  readonly restartCount: number;
  readonly restartEvents: RestartEvent[];
  readonly baselineCoverage: number;
  readonly currentCoverage: number;
  readonly qualityGateStatus: string;
  readonly hotspots: SecurityHotspot[];
  readonly queue: TargetFileRisk[];
  readonly completedFiles: string[];
  readonly activeFile: string | null;
  readonly activeStep: PipelineStep;
  readonly results: FileResult[];
}

export interface ProofShiftConfig {
  readonly projectRoot: string;
  readonly targetRepoPath: string;
  readonly runsDir: string;
  readonly checkpointPath: string;
  readonly auditLogPath: string;
  readonly durableRunsPath: string;
  readonly memoryStorePath: string;
  readonly reportMdPath: string;
  readonly reportHtmlPath: string;
  readonly omegaModel: string;
  readonly sonarToken: string;
  readonly sonarProjectKey: string;
  readonly sonarOrg: string;
  readonly cycleIntervalMinutes: number;
  readonly durationHours: number;
  readonly demoFast: boolean;
  readonly localCoverageFallback: boolean;
}
