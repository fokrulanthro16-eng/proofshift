import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import {
  agent,
  createOmega,
  createProviderFromModel,
  defineCrew,
  DurableRunController,
  DurableRunWorker,
  FileDurableRunStore,
  FileMemoryStore,
  InMemoryMemoryStore,
  type Crew,
  type MemoryDeleteOptions,
  type MemoryListOptions,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryScope,
  type MemorySearchResult,
  type MemorySnapshotBundle,
  type MemoryStore,
  type MemoryStoreMutationOptions,
  type OmegaAgent,
  type OmegaApp
} from "@future-agi/omega-core";
import type { ProofShiftConfig } from "../types.js";

const WORKSPACE_MEMORY_ID = "proofshift-night-shift";

function isWindowsSymlinkEperm(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const err = error as { code?: string; syscall?: string; message?: string };
  return (
    err.code === "EPERM" &&
    (err.syscall === "symlink" || (err.message?.includes("symlink") ?? false))
  );
}

/**
 * Wraps Omega's native `FileMemoryStore` with an atomic JSON-backed `InMemoryMemoryStore`
 * fallback when Windows lacks `SeCreateSymbolicLinkPrivilege` (`EPERM: symlink`).
 */
export class ResilientFileMemoryStore implements MemoryStore {
  readonly filePath: string;
  private readonly primary: FileMemoryStore;
  private readonly fallback: InMemoryMemoryStore;
  private useFallback = false;
  private fallbackHydrated = false;

  constructor(filePath: string) {
    this.filePath = filePath;
    mkdirSync(path.dirname(filePath), { recursive: true });
    this.primary = new FileMemoryStore(filePath);
    this.fallback = new InMemoryMemoryStore();
    if (this.hasFallbackSnapshotOnDisk()) {
      this.useFallback = true;
    }
  }

  private hasFallbackSnapshotOnDisk(): boolean {
    if (!existsSync(this.filePath)) {
      return false;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as {
        proofshiftSnapshot?: boolean;
      };
      return parsed.proofshiftSnapshot === true;
    } catch {
      return false;
    }
  }

  private async ensureFallbackHydrated(): Promise<void> {
    if (this.fallbackHydrated) {
      return;
    }
    this.fallbackHydrated = true;
    if (!existsSync(this.filePath)) {
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as {
        proofshiftSnapshot?: boolean;
        bundle?: MemorySnapshotBundle;
      };
      if (parsed.proofshiftSnapshot && parsed.bundle) {
        await this.fallback.restoreSnapshot(parsed.bundle);
      }
    } catch {
      // Ignore unreadable or sealed primary files during fallback hydration.
    }
  }

  private async flushFallback(): Promise<void> {
    const bundle = await this.fallback.exportSnapshot();
    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(
      tempPath,
      `${JSON.stringify({ proofshiftSnapshot: true, bundle }, null, 2)}\n`,
      "utf8"
    );
    renameSync(tempPath, this.filePath);
  }

  async put(
    record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">,
    opts?: MemoryStoreMutationOptions
  ): Promise<MemoryRecord> {
    if (!this.useFallback) {
      try {
        return await this.primary.put(record, opts);
      } catch (error) {
        if (!isWindowsSymlinkEperm(error)) {
          throw error;
        }
        this.useFallback = true;
      }
    }
    await this.ensureFallbackHydrated();
    const stored = await this.fallback.put(record, opts);
    await this.flushFallback();
    return stored;
  }

  async search(query: MemoryQuery): Promise<MemorySearchResult[]> {
    if (!this.useFallback) {
      try {
        return await this.primary.search(query);
      } catch (error) {
        if (!isWindowsSymlinkEperm(error)) {
          throw error;
        }
        this.useFallback = true;
      }
    }
    await this.ensureFallbackHydrated();
    return this.fallback.search(query);
  }

  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    if (!this.useFallback) {
      try {
        return await this.primary.list(scope, options);
      } catch (error) {
        if (!isWindowsSymlinkEperm(error)) {
          throw error;
        }
        this.useFallback = true;
      }
    }
    await this.ensureFallbackHydrated();
    return this.fallback.list(scope, options);
  }

  async delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
    if (!this.useFallback) {
      try {
        return await this.primary.delete(id, opts);
      } catch (error) {
        if (!isWindowsSymlinkEperm(error)) {
          throw error;
        }
        this.useFallback = true;
      }
    }
    await this.ensureFallbackHydrated();
    const deleted = await this.fallback.delete(id, opts);
    if (deleted) {
      await this.flushFallback();
    }
    return deleted;
  }
}

export interface OmegaRuntimeContext {
  readonly app: OmegaApp;
  readonly durableStore: FileDurableRunStore;
  readonly controller: DurableRunController;
  readonly worker: DurableRunWorker;
  readonly memoryStore: MemoryStore;
  readonly crew: Crew;
  readonly agents: {
    readonly scanner: OmegaAgent;
    readonly tirionWorker: OmegaAgent;
    readonly reporter: OmegaAgent;
  };
}

/**
 * Initializes native Omega v1.9.0 runtime, Ollama provider, FileDurableRunStore,
 * DurableRunController/Worker, FileMemoryStore, and the 3-agent ProofShift crew.
 */
export function createProofShiftRuntime(
  config: ProofShiftConfig
): OmegaRuntimeContext {
  mkdirSync(config.runsDir, { recursive: true });
  mkdirSync(path.dirname(config.durableRunsPath), { recursive: true });
  mkdirSync(path.dirname(config.memoryStorePath), { recursive: true });

  const provider = createProviderFromModel(config.omegaModel, {
    timeoutMs: 120_000,
    totalTimeoutMs: 180_000
  });

  const memoryStore = new ResilientFileMemoryStore(config.memoryStorePath);
  const durableStore = new FileDurableRunStore(config.durableRunsPath);

  const scannerAgent = agent({
    id: "scanner",
    name: "SonarQube Risk Scanner",
    instructions:
      "You analyze SonarQube Cloud coverage, complexity, and security hotspots for TypeScript files and prioritize high-risk uncovered modules concisely.",
    model: provider.id,
    memory: {
      enabled: true,
      scopes: ["workspace", "agent"],
      writeScope: "workspace",
      topK: 6
    }
  });

  const tirionWorkerAgent = agent({
    id: "tirion-worker",
    name: "Tirion Mutation-Tested Worker",
    instructions:
      "You coordinate headless Tirion unit-test generation for uncovered edge cases (null, empty, boundary, error paths) and enforce deterministic mutation killing.",
    model: provider.id,
    memory: {
      enabled: true,
      scopes: ["workspace", "agent"],
      writeScope: "workspace",
      topK: 8
    }
  });

  const reporterAgent = agent({
    id: "reporter",
    name: "Night Shift Morning Reporter",
    instructions:
      "You summarize overnight coverage improvements, mutation kill rates, rejected weak AI tests, and crash recovery proofs in crisp engineering bullet points.",
    model: provider.id,
    memory: {
      enabled: true,
      scopes: ["workspace", "agent"],
      writeScope: "workspace",
      topK: 6
    }
  });

  const app = createOmega({
    providers: [provider],
    memory: memoryStore,
    agents: [scannerAgent, tirionWorkerAgent, reporterAgent],
    defaultAgent: "scanner",
    askAgents: false
  });

  const controller = new DurableRunController({
    runtime: app.runtime,
    store: durableStore,
    maxRunDurationMs: 120_000
  });

  const worker = new DurableRunWorker({
    controller,
    workerId: `proofshift-worker-${process.pid}`,
    pollIntervalMs: 100,
    recoverStaleAfterMs: 5_000,
    maxRuns: 1
  });

  const crew = defineCrew({
    app,
    tasks: [
      {
        id: "scan-risks",
        agent: "scanner",
        description:
          "Given target summary for {repoName}: {scanSummary}. Write one sentence naming the top priority risk file.",
        expectedOutput: "One plain-text sentence naming the top file."
      },
      {
        id: "plan-tests",
        agent: "tirion-worker",
        description:
          "Using conventions ({memoryLessons}), state two concrete edge cases to test in {targetFile} in plain text.",
        expectedOutput: "Two plain-text edge-case ideas.",
        context: ["scan-risks"]
      },
      {
        id: "brief-summary",
        agent: "reporter",
        description:
          "Write a concise one-line status headline for {repoName} hardening.",
        expectedOutput: "One plain-text status headline.",
        context: ["plan-tests"]
      }
    ]
  });

  return {
    app,
    durableStore,
    controller,
    worker,
    memoryStore,
    crew,
    agents: {
      scanner: scannerAgent,
      tirionWorker: tirionWorkerAgent,
      reporter: reporterAgent
    }
  };
}

/**
 * Persists a repo convention, winning test pattern, or weak-test rejection lesson in FileMemoryStore.
 */
export async function recordLessonInMemory(
  memoryStore: MemoryStore,
  params: {
    readonly category: "convention" | "weak-test-rejected" | "mutant-killed";
    readonly filePath: string;
    readonly content: string;
    readonly metadata?: Record<string, string | number | boolean>;
  }
): Promise<MemoryRecord> {
  return memoryStore.put({
    kind: params.category === "convention" ? "procedural" : "episodic",
    scope: "workspace",
    workspaceId: WORKSPACE_MEMORY_ID,
    agentId: "tirion-worker",
    content: params.content,
    tags: ["proofshift", params.category, params.filePath],
    importance: params.category === "weak-test-rejected" ? 0.95 : 0.8,
    metadata: {
      filePath: params.filePath,
      category: params.category,
      ...(params.metadata ?? {})
    }
  });
}

/**
 * Recalls relevant repo conventions and past weak-test lessons for `filePath` from FileMemoryStore.
 */
export async function recallLessonsFromMemory(
  memoryStore: MemoryStore,
  filePath: string
): Promise<string[]> {
  const results = await memoryStore.search({
    text: `${filePath} test convention weak assertion mutation`,
    scopes: ["workspace"],
    workspaceId: WORKSPACE_MEMORY_ID,
    limit: 6
  });

  return results.map((hit) => hit.record.content);
}

/**
 * Recovers any stale `running` records in FileDurableRunStore after a process crash/kill.
 */
export async function recoverInterruptedDurableRuns(
  durableStore: FileDurableRunStore
): Promise<number> {
  const running = await durableStore.list("running");
  let recovered = 0;

  for (const record of running) {
    const result = await durableStore.recoverStale(
      record.id,
      record.startedAt,
      {
        status: "queued",
        reason: "Recovered stale running record after unexpected process termination"
      },
      { status: "queued" }
    );
    if (result) {
      recovered += 1;
    }
  }

  return recovered;
}
