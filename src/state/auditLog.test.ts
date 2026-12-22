import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuditLogger, GENESIS_HASH, verifyAuditLog } from "./auditLog.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "proofshift-audit-"));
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

describe("AuditLogger & verifyAuditLog", () => {
  it("appends SHA-256 hash-chained entries and continues seamlessly across restarts", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "runs", "night-shift.log");

    const logger1 = new AuditLogger(logPath);
    const first = logger1.log("SYSTEM", "START", "Initialized | with pipes\nand newlines", false);
    logger1.log("SCANNER", "SCAN", "Found 3 targets", false);

    expect(first).toContain(`prev:${GENESIS_HASH}`);
    expect(first).not.toContain("\n");

    const logger2 = new AuditLogger(logPath);
    logger2.log("MUTATOR", "COMMIT", "Committed branch", false);

    const verification = verifyAuditLog(logPath);
    expect(verification.valid).toBe(true);
    expect(verification.entryCount).toBe(3);
    expect(verification.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(verification.lastHash).toMatch(/^[0-9a-f]{8}$/);
  });

  it("detects payload tampering in the middle of the chain", () => {
    const dir = makeTempDir();
    const logPath = path.join(dir, "night-shift.log");

    const logger = new AuditLogger(logPath);
    logger.log("SYSTEM", "START", "Boot", false);
    logger.log("TIRION", "TIRION_WRITE", "Generated test", false);
    logger.log("REPORTER", "REPORT", "Done", false);

    const lines = readFileSync(logPath, "utf8").split(/\r?\n/);
    lines[1] = lines[1].replace("Generated test", "Tampered test");
    writeFileSync(logPath, lines.join("\n"), "utf8");

    const verification = verifyAuditLog(logPath);
    expect(verification.valid).toBe(false);
    expect(verification.brokenLine).toBe(2);
    expect(verification.error).toContain("Tampered payload at line 2");
  });

  it("detects broken prev hash links and missing or empty files", () => {
    const dir = makeTempDir();
    const missing = verifyAuditLog(path.join(dir, "missing.log"));
    expect(missing.valid).toBe(false);
    expect(missing.entryCount).toBe(0);

    const emptyPath = path.join(dir, "empty.log");
    writeFileSync(emptyPath, "", "utf8");
    expect(verifyAuditLog(emptyPath).valid).toBe(false);

    const logPath = path.join(dir, "broken.log");
    const logger = new AuditLogger(logPath);
    logger.log("SYSTEM", "START", "Line 1", false);
    logger.log("SYSTEM", "DONE", "Line 2", false);

    const lines = readFileSync(logPath, "utf8").split(/\r?\n/);
    lines[1] = lines[1].replace(/prev:[0-9a-f]{8}/, "prev:deadbeef");
    writeFileSync(logPath, lines.join("\n"), "utf8");

    const broken = verifyAuditLog(logPath);
    expect(broken.valid).toBe(false);
    expect(broken.brokenLine).toBe(2);
    expect(broken.error).toContain("Hash chain break at line 2");
  });
});
