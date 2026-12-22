import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  buildProofShiftTestPath,
  generateAndVerifyTestsWithTirion
} from "./agents/tirionWorker.js";
import {
  commitToIsolatedBranch,
  getCurrentBranch,
  removeTestFileSafely,
  runMutationGate
} from "./agents/mutator.js";
import { writeMorningReports } from "./agents/reporter.js";
import {
  scanRepositoryRisks,
  scanWithLocalVitestFallback
} from "./agents/scanner.js";
import { loadConfig } from "./config.js";
import {
  createProofShiftRuntime,
  recallLessonsFromMemory,
  recordLessonInMemory,
  recoverInterruptedDurableRuns
} from "./omega/runtime.js";
import { AuditLogger, verifyAuditLog } from "./state/auditLog.js";
import { CheckpointManager } from "./state/checkpoint.js";
import type { ProofShiftConfig, TargetFileRisk } from "./types.js";

function sleepInterruptibly(ms: number, isShuttingDown: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const endAt = Date.now() + ms;
    const timer = setInterval(() => {
      if (isShuttingDown() || Date.now() >= endAt) {
        clearInterval(timer);
        resolve();
      }
    }, 500);
  });
}

async function runOmegaDurableTask(params: {
  readonly runtime: ReturnType<typeof createProofShiftRuntime>;
  readonly auditLog: AuditLogger;
  readonly targetFile: string;
  readonly memoryLessons: readonly string[];
}): Promise<void> {
  const lessonsText =
    params.memoryLessons.length > 0
      ? params.memoryLessons.slice(0, 3).join(" | ")
      : "Vitest ESM imports with .js extensions; assert exact values and errors.";

  const durableRecord = await params.runtime.controller.submitIfAbsent(
    params.runtime.agents.tirionWorker.spec,
    {
      input: `Plan 2 concise edge-case assertions for ${params.targetFile}. Context: ${lessonsText.slice(0, 300)}`,
      sessionId: `proofshift-${params.targetFile.replaceAll(/[^a-zA-Z0-9]/g, "-")}`,
      metadata: { targetFile: params.targetFile }
    },
    (existing) =>
      existing.some(
        (record) =>
          record.metadata?.targetFile === params.targetFile &&
          (record.status === "queued" || record.status === "running")
      )
  );

  if (durableRecord) {
    try {
      await params.runtime.worker.run();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      params.auditLog.log("ORCHESTRATOR", "OMEGA_WORKER", `Worker note: ${msg.slice(0, 120)}`);
    }
  }
}

async function runOmegaCycleCrew(params: {
  readonly runtime: ReturnType<typeof createProofShiftRuntime>;
  readonly auditLog: AuditLogger;
  readonly repoName: string;
  readonly scanSummary: string;
  readonly targetFile: string;
  readonly memoryLessons: readonly string[];
}): Promise<void> {
  const lessonsText =
    params.memoryLessons.length > 0
      ? params.memoryLessons.slice(0, 2).join(" | ")
      : "Vitest ESM imports with .js extensions.";

  try {
    const crewResult = await params.runtime.crew.kickoff({
      repoName: params.repoName,
      scanSummary: params.scanSummary,
      targetFile: params.targetFile,
      memoryLessons: lessonsText
    });
    const finalNote =
      typeof crewResult.output === "string"
        ? crewResult.output
        : JSON.stringify(crewResult.output);
    params.auditLog.log(
      "ORCHESTRATOR",
      "OMEGA_CREW",
      `Cycle crew brief (${params.targetFile}): ${finalNote.slice(0, 180)}`
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    params.auditLog.log(
      "ORCHESTRATOR",
      "OMEGA_CREW",
      `Crew continued deterministically: ${msg.slice(0, 140)}`
    );
  }
}

async function processTargetFile(params: {
  readonly target: TargetFileRisk;
  readonly config: ProofShiftConfig;
  readonly checkpoint: CheckpointManager;
  readonly auditLog: AuditLogger;
  readonly runtime: ReturnType<typeof createProofShiftRuntime>;
  readonly baseBranch: string;
  readonly resumeStep?: string;
  readonly isShuttingDown: () => boolean;
}): Promise<void> {
  const { target, config, checkpoint, auditLog, runtime, baseBranch } = params;
  const expectedTestPath = buildProofShiftTestPath(target.filePath);
  const expectedTestAbs = path.resolve(config.targetRepoPath, expectedTestPath);

  const lessons = await recallLessonsFromMemory(runtime.memoryStore, target.filePath);

  await runOmegaDurableTask({
    runtime,
    auditLog,
    targetFile: target.filePath,
    memoryLessons: lessons
  });

  if (params.isShuttingDown()) {
    return;
  }

  let testFileRelPath = expectedTestPath;
  let retriesUsed = 0;

  const canSkipTirionWrite =
    (params.resumeStep === "MUTATION_GATE" ||
      params.resumeStep === "COMMIT" ||
      params.resumeStep === "TEST_VERIFY") &&
    existsSync(expectedTestAbs);

  if (!canSkipTirionWrite) {
    checkpoint.setActiveStep(target.filePath, "TIRION_WRITE");
    auditLog.log(
      "TIRION",
      "TIRION_WRITE",
      `Delegating ${target.filePath} (riskScore=${target.riskScore}) to headless Tirion`
    );

    const tirionResult = await generateAndVerifyTestsWithTirion({
      config,
      sourceRelPath: target.filePath,
      memoryLessons: lessons,
      onAttemptLog: (msg) => auditLog.log("TIRION", "TEST_VERIFY", msg)
    });

    testFileRelPath = tirionResult.testFileRelPath;
    retriesUsed = tirionResult.retriesUsed;
    checkpoint.setActiveStep(target.filePath, "TEST_VERIFY");

    if (!tirionResult.ok) {
      const reason = tirionResult.errorReason ?? "SKIPPED_COMPILE_FAIL";
      auditLog.log("TIRION", "TEST_VERIFY", `Skipped ${target.filePath}: ${reason}`);
      checkpoint.recordFileResult({
        filePath: target.filePath,
        outcome: "SKIPPED_COMPILE_FAIL",
        testsAdded: 0,
        mutantsTested: 0,
        mutantsKilled: 0,
        reason,
        retriesUsed,
        timestamp: new Date().toISOString()
      });
      return;
    }

    await recordLessonInMemory(runtime.memoryStore, {
      category: "convention",
      filePath: target.filePath,
      content: `Verified Vitest import and compilation pattern for ${target.filePath} via ${testFileRelPath}`
    });
  } else {
    auditLog.log(
      "TIRION",
      "TEST_VERIFY",
      `Using existing generated test ${testFileRelPath} from interrupted step ${params.resumeStep}`
    );
  }

  if (params.isShuttingDown()) {
    return;
  }

  checkpoint.setActiveStep(target.filePath, "MUTATION_GATE");
  auditLog.log("MUTATOR", "MUTATION_GATE", `Running deterministic single-line mutants on ${target.filePath}`);

  let gate = await runMutationGate({
    targetRepoPath: config.targetRepoPath,
    sourceRelPath: target.filePath,
    testFileRelPath
  });

  if (!gate.accepted && gate.originalTestPassed && gate.mutantsTested > 0) {
    const survivingSummary = gate.mutants
      .filter((m) => !m.killed)
      .map((m) => `line ${m.line}: ${m.operatorLabel} (${m.originalLine} -> ${m.mutatedLine})`)
      .join("; ");

    auditLog.log(
      "MUTATOR",
      "MUTATION_GATE",
      `WEAK_AI_TEST_REJECTED on ${target.filePath}: ${survivingSummary}. Logging lesson and retrying once.`
    );

    await recordLessonInMemory(runtime.memoryStore, {
      category: "weak-test-rejected",
      filePath: target.filePath,
      content: `Rejected weak tests on ${target.filePath}: surviving mutants [${survivingSummary}]. Assert exact branch outputs for both true and false conditions.`
    });

    if (params.isShuttingDown()) {
      return;
    }

    checkpoint.setActiveStep(target.filePath, "TIRION_WRITE");
    const stricterAttempt = await generateAndVerifyTestsWithTirion({
      config,
      sourceRelPath: target.filePath,
      memoryLessons: await recallLessonsFromMemory(runtime.memoryStore, target.filePath),
      stricterGuidance: `Your previous tests passed even when these mutations broke the code: ${survivingSummary}. Add strict assertions that FAIL if those branches are inverted!`,
      onAttemptLog: (msg) => auditLog.log("TIRION", "TEST_VERIFY", msg)
    });

    retriesUsed += stricterAttempt.retriesUsed + 1;
    if (stricterAttempt.ok) {
      checkpoint.setActiveStep(target.filePath, "MUTATION_GATE");
      gate = await runMutationGate({
        targetRepoPath: config.targetRepoPath,
        sourceRelPath: target.filePath,
        testFileRelPath: stricterAttempt.testFileRelPath
      });
    }
  }

  if (!gate.accepted) {
    removeTestFileSafely(config.targetRepoPath, testFileRelPath);
    const outcome =
      gate.originalTestPassed && gate.mutantsTested > 0
        ? "WEAK_TEST_REJECTED"
        : "ESCALATED";
    auditLog.log("MUTATOR", "MUTATION_GATE", `${outcome} ${target.filePath}: ${gate.reason}`);
    checkpoint.recordFileResult({
      filePath: target.filePath,
      outcome,
      testsAdded: gate.testsAdded,
      mutantsTested: gate.mutantsTested,
      mutantsKilled: gate.mutantsKilled,
      reason: gate.reason,
      retriesUsed,
      timestamp: new Date().toISOString()
    });
    return;
  }

  if (params.isShuttingDown()) {
    return;
  }

  checkpoint.setActiveStep(target.filePath, "COMMIT");
  if (config.localCoverageFallback) {
    try {
      const updatedScan = await scanWithLocalVitestFallback(config, true);
      const prevCov = checkpoint.getState().currentCoverage;
      const bestCoverage = Math.max(prevCov, updatedScan.baselineCoverage);
      checkpoint.updateCoverage(bestCoverage, updatedScan.qualityGate.status);
    } catch {
      // Non-fatal coverage refresh miss keeps previous coverage snapshot.
    }
  }

  const commitInfo = await commitToIsolatedBranch({
    targetRepoPath: config.targetRepoPath,
    baseBranch,
    sourceRelPath: target.filePath,
    testFileRelPath,
    mutantsKilled: gate.mutantsKilled,
    mutantsTested: gate.mutantsTested
  });

  await recordLessonInMemory(runtime.memoryStore, {
    category: "mutant-killed",
    filePath: target.filePath,
    content: `Hardened ${target.filePath} on ${commitInfo.branchName}; killed ${gate.mutantsKilled}/${gate.mutantsTested} mutants (${gate.caughtMutantDiff ?? "verified"}).`
  });

  auditLog.log(
    "MUTATOR",
    "COMMIT",
    `Accepted ${target.filePath} -> branch ${commitInfo.branchName} (${commitInfo.commitSha}), killed ${gate.mutantsKilled}/${gate.mutantsTested} mutants`
  );

  checkpoint.recordFileResult({
    filePath: target.filePath,
    outcome: "FIXED",
    branchName: commitInfo.branchName,
    testFilePath: testFileRelPath,
    testsAdded: gate.testsAdded,
    mutantsTested: gate.mutantsTested,
    mutantsKilled: gate.mutantsKilled,
    caughtMutantDiff: gate.caughtMutantDiff,
    diffStats: commitInfo.diffStats,
    reason: gate.reason,
    retriesUsed,
    timestamp: new Date().toISOString()
  });
}

function writeAndLogReports(
  config: ProofShiftConfig,
  checkpoint: CheckpointManager,
  auditLog: AuditLogger
): void {
  const state = checkpoint.getState();
  const auditResult = verifyAuditLog(config.auditLogPath);
  writeMorningReports({
    state,
    auditStatus: auditResult,
    reportMdPath: config.reportMdPath,
    reportHtmlPath: config.reportHtmlPath
  });
  auditLog.log(
    "REPORTER",
    "REPORT",
    `Generated morning reports (${path.basename(config.reportMdPath)}, ${path.basename(config.reportHtmlPath)}) | chain=${auditResult.valid ? "VALID" : "INVALID"}`
  );
}

async function main(): Promise<void> {
  const config = loadConfig(process.cwd(), process.argv.slice(2));
  if (!existsSync(config.targetRepoPath)) {
    throw new Error(`TARGET_REPO_PATH does not exist: ${config.targetRepoPath}`);
  }

  const auditLog = new AuditLogger(config.auditLogPath);
  const detectedBranch = await getCurrentBranch(config.targetRepoPath);
  const baseBranch = detectedBranch.startsWith("proofshift/harden-")
    ? "main"
    : detectedBranch;
  const runtime = createProofShiftRuntime(config);
  const recoveredRuns = await recoverInterruptedDurableRuns(runtime.durableStore);

  const { manager: checkpoint, resumed } = CheckpointManager.initOrResume({
    checkpointPath: config.checkpointPath,
    targetRepoPath: config.targetRepoPath,
    baseBranch,
    runId: `ps-${randomUUID().slice(0, 8)}`,
    auditLog,
    durableRunsPath: config.durableRunsPath
  });

  if (recoveredRuns > 0) {
    auditLog.log(
      "SYSTEM",
      "DURABLE_STORE",
      `Recovered ${recoveredRuns} stale durable run(s) in FileDurableRunStore`
    );
  }

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    checkpoint.markInterrupted();
    auditLog.log(
      "SYSTEM",
      "SIGNAL",
      `Received ${signal}; flushed checkpoint.json and night-shift.log safely`
    );
    process.exit(130);
  };

  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  try {
    if (!resumed) {
      await recordLessonInMemory(runtime.memoryStore, {
        category: "convention",
        filePath: "repo-conventions",
        content:
          "Target uses Vitest with ESM .js import specifiers (e.g. './util.js'). Never modify production source files."
      });
      auditLog.log(
        "ORCHESTRATOR",
        "START",
        `ProofShift started (model=${config.omegaModel}, mode=${config.demoFast ? "demo-fast" : `${config.durationHours}h`}, scanner=${config.localCoverageFallback ? "local-vitest" : "sonarcloud"})`
      );
    }

    const deadlineMs =
      Date.parse(checkpoint.getState().startedAt) + config.durationHours * 3_600_000;
    const maxDemoFiles = 2;

    while (!shuttingDown) {
      const currentState = checkpoint.getState();
      const shouldScanNow =
        currentState.queue.length === 0 ||
        currentState.queue.every((item) => currentState.completedFiles.includes(item.filePath));

      if (shouldScanNow) {
        checkpoint.setActiveStep(null, "SCAN");
        auditLog.log("SCANNER", "SCAN", "Scanning target repository risk profile");
        const scanReport = await scanRepositoryRisks(config, true);
        checkpoint.setScanSnapshot({
          baselineCoverage: scanReport.baselineCoverage,
          currentCoverage: scanReport.baselineCoverage,
          qualityGateStatus: scanReport.qualityGate.status,
          hotspots: scanReport.hotspots,
          queue: scanReport.rankedFiles
        });
        auditLog.log(
          "SCANNER",
          "SCAN",
          `Baseline coverage=${scanReport.baselineCoverage.toFixed(2)}%, gate=${scanReport.qualityGate.status}, rankedTargets=${scanReport.rankedFiles.length}, hotspots=${scanReport.hotspots.length}`
        );
      }

      const refreshedState = checkpoint.getState();
      const completedSet = new Set(refreshedState.completedFiles);
      const pendingTargets = refreshedState.queue.filter(
        (item) => !completedSet.has(item.filePath)
      );

      if (pendingTargets.length > 0 && !resumed) {
        const top = pendingTargets[0];
        await runOmegaCycleCrew({
          runtime,
          auditLog,
          repoName: path.basename(config.targetRepoPath),
          scanSummary: `${pendingTargets.length} targets, top=${top.filePath} (risk=${top.riskScore})`,
          targetFile: top.filePath,
          memoryLessons: await recallLessonsFromMemory(runtime.memoryStore, top.filePath)
        });
      }

      if (config.demoFast) {
        const countVerified = (): number =>
          checkpoint
            .getState()
            .results.filter(
              (r) => r.outcome === "FIXED" || r.outcome === "WEAK_TEST_REJECTED"
            ).length;
        let attemptsInDemo = 0;
        for (const target of pendingTargets) {
          if (shuttingDown || countVerified() >= maxDemoFiles || attemptsInDemo >= 5) {
            break;
          }
          attemptsInDemo += 1;
          const resumeStep =
            refreshedState.activeFile === target.filePath
              ? refreshedState.activeStep
              : undefined;
          await processTargetFile({
            target,
            config,
            checkpoint,
            auditLog,
            runtime,
            baseBranch: refreshedState.baseBranch,
            resumeStep,
            isShuttingDown: () => shuttingDown
          });
        }
        break;
      }

      for (const target of pendingTargets) {
        if (shuttingDown || Date.now() >= deadlineMs) {
          break;
        }
        const resumeStep =
          refreshedState.activeFile === target.filePath
            ? refreshedState.activeStep
            : undefined;
        await processTargetFile({
          target,
          config,
          checkpoint,
          auditLog,
          runtime,
          baseBranch: refreshedState.baseBranch,
          resumeStep,
          isShuttingDown: () => shuttingDown
        });
      }

      checkpoint.setActiveStep(null, "REPORT");
      writeAndLogReports(config, checkpoint, auditLog);

      if (shuttingDown || Date.now() >= deadlineMs) {
        break;
      }

      const waitMs = Math.min(
        config.cycleIntervalMinutes * 60_000,
        Math.max(1_000, deadlineMs - Date.now())
      );
      auditLog.log(
        "ORCHESTRATOR",
        "SLEEP",
        `Cycle complete; sleeping ${Math.round(waitMs / 1000)}s before next SonarQube poll`
      );
      await sleepInterruptibly(waitMs, () => shuttingDown);
    }

    if (!shuttingDown) {
      checkpoint.markCompleted();
      writeAndLogReports(config, checkpoint, auditLog);
      auditLog.log("ORCHESTRATOR", "DONE", "Night Shift run completed cleanly.");
    }
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
  }
}

main().catch((error) => {
  console.error("ProofShift fatal error:", error);
  process.exitCode = 1;
});
