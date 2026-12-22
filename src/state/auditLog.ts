import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AuditAgent } from "../types.js";

export const GENESIS_HASH = "00000000";

const LOG_LINE_PATTERN =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) \| prev:([0-9a-f]{8}) \| hash:([0-9a-f]{8}) \| ([^|]+) \| ([^|]+) \| (.*)$/;

export interface AuditVerificationResult {
  readonly valid: boolean;
  readonly logPath: string;
  readonly entryCount: number;
  readonly firstTimestamp?: string;
  readonly lastTimestamp?: string;
  readonly elapsedMs: number;
  readonly lastHash: string;
  readonly brokenLine?: number;
  readonly error?: string;
}

function sanitizeField(value: string): string {
  return value.replaceAll(/\r?\n/g, " ").replaceAll("|", "/").trim();
}

/**
 * Computes the deterministic 8-hex-character SHA-256 link for one audit log line.
 */
export function computeEntryHash(
  timestamp: string,
  prevHash: string,
  agent: string,
  step: string,
  message: string
): string {
  const payload = `${timestamp} | prev:${prevHash} | ${agent} | ${step} | ${message}`;
  return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 8);
}

/**
 * Verifies the entire SHA-256 hash chain in `logPath` from genesis to the final line.
 */
export function verifyAuditLog(logPath: string): AuditVerificationResult {
  if (!existsSync(logPath)) {
    return {
      valid: false,
      logPath,
      entryCount: 0,
      elapsedMs: 0,
      lastHash: GENESIS_HASH,
      error: `Audit log does not exist: ${logPath}`
    };
  }

  const raw = readFileSync(logPath, "utf8");
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return {
      valid: false,
      logPath,
      entryCount: 0,
      elapsedMs: 0,
      lastHash: GENESIS_HASH,
      error: "Audit log is empty"
    };
  }

  let expectedPrev = GENESIS_HASH;
  let firstTimestamp: string | undefined;
  let lastTimestamp: string | undefined;
  let previousMs = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const match = LOG_LINE_PATTERN.exec(lines[index]);
    if (!match) {
      return {
        valid: false,
        logPath,
        entryCount: index,
        firstTimestamp,
        lastTimestamp,
        elapsedMs: 0,
        lastHash: expectedPrev,
        brokenLine: lineNumber,
        error: `Malformed log line at line ${lineNumber}`
      };
    }

    const [, timestamp, prevHex, hashHex, rawAgent, rawStep, message] = match;
    const agent = rawAgent.trim();
    const step = rawStep.trim();

    if (prevHex !== expectedPrev) {
      return {
        valid: false,
        logPath,
        entryCount: index,
        firstTimestamp,
        lastTimestamp,
        elapsedMs: 0,
        lastHash: expectedPrev,
        brokenLine: lineNumber,
        error: `Hash chain break at line ${lineNumber}: expected prev:${expectedPrev}, got prev:${prevHex}`
      };
    }

    const expectedHash = computeEntryHash(timestamp, prevHex, agent, step, message);
    if (hashHex !== expectedHash) {
      return {
        valid: false,
        logPath,
        entryCount: index,
        firstTimestamp,
        lastTimestamp,
        elapsedMs: 0,
        lastHash: expectedPrev,
        brokenLine: lineNumber,
        error: `Tampered payload at line ${lineNumber}: expected hash:${expectedHash}, got hash:${hashHex}`
      };
    }

    const currentMs = Date.parse(timestamp);
    if (!Number.isFinite(currentMs)) {
      return {
        valid: false,
        logPath,
        entryCount: index,
        firstTimestamp,
        lastTimestamp,
        elapsedMs: 0,
        lastHash: expectedPrev,
        brokenLine: lineNumber,
        error: `Invalid ISO timestamp at line ${lineNumber}: ${timestamp}`
      };
    }
    if (index > 0 && currentMs < previousMs) {
      return {
        valid: false,
        logPath,
        entryCount: index,
        firstTimestamp,
        lastTimestamp,
        elapsedMs: 0,
        lastHash: expectedPrev,
        brokenLine: lineNumber,
        error: `Timestamp regression at line ${lineNumber}: ${timestamp}`
      };
    }

    firstTimestamp ??= timestamp;
    lastTimestamp = timestamp;
    previousMs = currentMs;
    expectedPrev = hashHex;
  }

  const elapsedMs =
    firstTimestamp && lastTimestamp
      ? Math.max(0, Date.parse(lastTimestamp) - Date.parse(firstTimestamp))
      : 0;

  return {
    valid: true,
    logPath,
    entryCount: lines.length,
    firstTimestamp,
    lastTimestamp,
    elapsedMs,
    lastHash: expectedPrev
  };
}

/**
 * Append-only SHA-256 hash-chained logger persisted to `runs/night-shift.log`.
 */
export class AuditLogger {
  readonly logPath: string;
  private lastHash: string;

  constructor(logPath: string) {
    this.logPath = logPath;
    mkdirSync(path.dirname(logPath), { recursive: true });
    this.lastHash = this.recoverLastHash();
  }

  private recoverLastHash(): string {
    if (!existsSync(this.logPath)) {
      return GENESIS_HASH;
    }
    const lines = readFileSync(this.logPath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0);
    if (lines.length === 0) {
      return GENESIS_HASH;
    }
    const lastMatch = LOG_LINE_PATTERN.exec(lines[lines.length - 1]);
    return lastMatch ? lastMatch[3] : GENESIS_HASH;
  }

  /**
   * Appends a hash-chained log line synchronously so SIGINT/crashes never leave partial frames.
   */
  log(agent: AuditAgent, step: string, message: string, mirrorConsole = true): string {
    const timestamp = new Date().toISOString();
    const safeAgent = sanitizeField(agent);
    const safeStep = sanitizeField(step);
    const safeMessage = sanitizeField(message);
    const prevHash = this.lastHash;
    const hash = computeEntryHash(timestamp, prevHash, safeAgent, safeStep, safeMessage);
    const line = `${timestamp} | prev:${prevHash} | hash:${hash} | ${safeAgent} | ${safeStep} | ${safeMessage}`;

    appendFileSync(this.logPath, `${line}\n`, "utf8");
    this.lastHash = hash;

    if (mirrorConsole) {
      console.log(`[${safeAgent}] [${safeStep}] ${safeMessage}`);
    }
    return line;
  }
}
