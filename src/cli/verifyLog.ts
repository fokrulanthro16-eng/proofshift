import path from "node:path";
import { verifyAuditLog } from "../state/auditLog.js";

function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${hours}h ${minutes}m ${seconds}s`;
}

function main(): void {
  const argPath = process.argv[2];
  const logPath = path.resolve(process.cwd(), argPath ?? "runs/night-shift.log");
  const result = verifyAuditLog(logPath);

  console.log(`Audit Log Verification: ${result.logPath}`);
  console.log(`Entries Verified:       ${result.entryCount}`);
  if (result.firstTimestamp && result.lastTimestamp) {
    console.log(`Window:                 ${result.firstTimestamp} -> ${result.lastTimestamp}`);
  }
  console.log(`Elapsed Duration:       ${formatDuration(result.elapsedMs)} (${result.elapsedMs} ms)`);
  console.log(`Chain Head Hash:        ${result.lastHash}`);

  if (!result.valid) {
    console.error(`INTEGRITY CHECK FAILED: ${result.error ?? "Unknown error"}`);
    process.exitCode = 1;
    return;
  }

  console.log("INTEGRITY CHECK PASSED: 100% intact SHA-256 hash chain.");
}

main();
