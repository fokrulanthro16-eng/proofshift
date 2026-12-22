import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AuditVerificationResult } from "../state/auditLog.js";
import type { CheckpointState, FileResult } from "../types.js";

export interface ReportSummaryMetrics {
  readonly coverageBefore: number;
  readonly coverageAfter: number;
  readonly coverageDelta: number;
  readonly mutantsTested: number;
  readonly mutantsKilled: number;
  readonly killRatePct: number;
  readonly weakTestsRejected: number;
  readonly acceptedCount: number;
  readonly durationDisplay: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatDuration(startedAt: string, finishedAt?: string): string {
  const startMs = Date.parse(startedAt);
  const endMs = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return "0h 0m 0s";
  }
  const totalSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${hours}h ${minutes}m ${seconds}s`;
}

/**
 * Computes deterministic KPI metrics from checkpoint state.
 */
export function computeReportMetrics(state: CheckpointState): ReportSummaryMetrics {
  const mutantsTested = state.results.reduce((acc, item) => acc + item.mutantsTested, 0);
  const mutantsKilled = state.results.reduce((acc, item) => acc + item.mutantsKilled, 0);
  const killRatePct =
    mutantsTested > 0 ? Math.round((mutantsKilled / mutantsTested) * 1000) / 10 : 0;

  const weakTestsRejected = state.results.filter(
    (item) => item.outcome === "WEAK_TEST_REJECTED"
  ).length;
  const acceptedCount = state.results.filter((item) => item.outcome === "FIXED").length;
  const coverageDelta =
    Math.round((state.currentCoverage - state.baselineCoverage) * 100) / 100;

  return {
    coverageBefore: state.baselineCoverage,
    coverageAfter: state.currentCoverage,
    coverageDelta,
    mutantsTested,
    mutantsKilled,
    killRatePct,
    weakTestsRejected,
    acceptedCount,
    durationDisplay: formatDuration(state.startedAt, state.finishedAt ?? state.updatedAt)
  };
}

function renderMarkdownRow(cells: readonly string[]): string {
  return `| ${cells
    .map((cell) => cell.replaceAll(/\r?\n/g, " ").replaceAll("|", "\\|").trim())
    .join(" | ")} |`;
}

/**
 * Renders the 20-Second Morning Report as Markdown (`runs/morning-report.md`).
 */
export function renderMorningReportMarkdown(
  state: CheckpointState,
  auditStatus: AuditVerificationResult
): string {
  const metrics = computeReportMetrics(state);
  const accepted = state.results.filter((item) => item.outcome === "FIXED");
  const rejected = state.results.filter((item) => item.outcome !== "FIXED");

  const lines: string[] = [
    "# ProofShift Morning Report",
    "",
    `Run ID: \`${state.runId}\` | Status: **${state.status.toUpperCase()}** | Target: \`${state.targetRepoPath}\``,
    "",
    "## Executive KPIs",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    renderMarkdownRow(["SonarQube Quality Gate", state.qualityGateStatus]),
    renderMarkdownRow([
      "Coverage Delta",
      `${metrics.coverageBefore.toFixed(2)}% -> ${metrics.coverageAfter.toFixed(2)}% (${metrics.coverageDelta >= 0 ? "+" : ""}${metrics.coverageDelta.toFixed(2)}%)`
    ]),
    renderMarkdownRow([
      "Mutants Killed",
      `${metrics.mutantsKilled}/${metrics.mutantsTested} (${metrics.killRatePct.toFixed(1)}%)`
    ]),
    renderMarkdownRow(["Weak AI Tests Caught & Rejected", String(metrics.weakTestsRejected)]),
    renderMarkdownRow(["Unattended Runtime", metrics.durationDisplay]),
    renderMarkdownRow(["Crash/Restart Recoveries", String(state.restartCount)]),
    renderMarkdownRow([
      "SHA-256 Audit Chain",
      auditStatus.valid
        ? `VERIFIED (${auditStatus.entryCount} entries, head ${auditStatus.lastHash})`
        : `FAILED (${auditStatus.error ?? "broken chain"})`
    ]),
    "",
    "## Table 1: Ready-to-Merge Branches",
    "",
    "| Branch | Target File | Tests Added | Mutants Killed | Exact Mutant Caught | Diff Stats | Merge Command |",
    "| --- | --- | --- | --- | --- | --- | --- |"
  ];

  if (accepted.length === 0) {
    lines.push(renderMarkdownRow(["—", "No hardened branches yet", "0", "0/0", "—", "—", "—"]));
  } else {
    for (const item of accepted) {
      const branch = item.branchName ?? "—";
      lines.push(
        renderMarkdownRow([
          `\`${branch}\``,
          `\`${item.filePath}\``,
          String(item.testsAdded),
          `${item.mutantsKilled}/${item.mutantsTested}`,
          item.caughtMutantDiff ?? "—",
          item.diffStats ?? "—",
          `\`git merge ${branch}\``
        ])
      );
    }
  }

  lines.push(
    "",
    "## Table 2: Safely Rejected / Needs Human Review",
    "",
    "| Target File | Outcome | Mutants Killed | Reason |",
    "| --- | --- | --- | --- |"
  );

  if (rejected.length === 0) {
    lines.push(renderMarkdownRow(["—", "NONE", "—", "All queued targets passed mutation gate cleanly."]));
  } else {
    for (const item of rejected) {
      lines.push(
        renderMarkdownRow([
          `\`${item.filePath}\``,
          item.outcome,
          `${item.mutantsKilled}/${item.mutantsTested}`,
          item.reason
        ])
      );
    }
  }

  lines.push("", "## Pull-the-Plug Recovery Timeline", "");
  if (state.restartEvents.length === 0) {
    lines.push("- No mid-run crashes or SIGINT restarts recorded in this run.");
  } else {
    for (const event of state.restartEvents) {
      lines.push(
        `- **Killed/Interrupted at:** \`${event.detectedAt}\` -> **Resumed at:** \`${event.resumedAt}\` | Skipped ${event.skippedCompletedCount} completed files | Resumed \`${event.resumedFile ?? "queue"}\` at step \`${event.resumedStep ?? "SCAN"}\``
      );
    }
  }

  lines.push("", "## SonarQube Security Hotspots", "");
  if (state.hotspots.length === 0) {
    lines.push("- 0 unresolved `TO_REVIEW` security hotspots returned.");
  } else {
    for (const hotspot of state.hotspots) {
      lines.push(
        `- [${hotspot.vulnerabilityProbability}] \`${hotspot.component}${hotspot.line ? `:${hotspot.line}` : ""}\` (${hotspot.securityCategory}): ${hotspot.message}`
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

function renderAcceptedHtmlRow(item: FileResult): string {
  const branch = item.branchName ?? "";
  const mergeCmd = branch ? `git merge ${branch}` : "";
  return `<tr>
    <td><code>${escapeHtml(branch || "—")}</code></td>
    <td><code>${escapeHtml(item.filePath)}</code></td>
    <td>${item.testsAdded}</td>
    <td><span class="pill pill-pass">${item.mutantsKilled}/${item.mutantsTested}</span></td>
    <td class="mono-small">${escapeHtml(item.caughtMutantDiff ?? "—")}</td>
    <td class="mono-small">${escapeHtml(item.diffStats ?? "—")}</td>
    <td>${
      mergeCmd
        ? `<div class="copy-wrap"><code>${escapeHtml(mergeCmd)}</code><button class="copy-btn" type="button" data-copy="${escapeHtml(mergeCmd)}">Copy</button></div>`
        : "—"
    }</td>
  </tr>`;
}

function renderRejectedHtmlRow(item: FileResult): string {
  return `<tr>
    <td><code>${escapeHtml(item.filePath)}</code></td>
    <td><span class="pill pill-warn">${escapeHtml(item.outcome)}</span></td>
    <td>${item.mutantsKilled}/${item.mutantsTested}</td>
    <td>${escapeHtml(item.reason)}</td>
  </tr>`;
}

/**
 * Renders a self-contained zero-CDN dark-mode HTML morning report (`runs/morning-report.html`).
 */
export function renderMorningReportHtml(
  state: CheckpointState,
  auditStatus: AuditVerificationResult
): string {
  const metrics = computeReportMetrics(state);
  const accepted = state.results.filter((item) => item.outcome === "FIXED");
  const rejected = state.results.filter((item) => item.outcome !== "FIXED");
  const deltaPrefix = metrics.coverageDelta >= 0 ? "+" : "";
  const gateBadgeClass = state.qualityGateStatus === "OK" ? "pill-pass" : "pill-warn";
  const chainBadgeClass = auditStatus.valid ? "pill-pass" : "pill-fail";

  const acceptedRows =
    accepted.length > 0
      ? accepted.map(renderAcceptedHtmlRow).join("\n")
      : `<tr><td colspan="7" class="empty">No hardened branches committed yet.</td></tr>`;

  const rejectedRows =
    rejected.length > 0
      ? rejected.map(renderRejectedHtmlRow).join("\n")
      : `<tr><td colspan="4" class="empty">Zero weak AI tests or compile failures left unresolved.</td></tr>`;

  const timelineHtml =
    state.restartEvents.length > 0
      ? state.restartEvents
          .map(
            (event) => `<li>
              <span class="timeline-dot"></span>
              <div>
                <strong>Interrupted:</strong> <code>${escapeHtml(event.detectedAt)}</code>
                &rarr; <strong>Resumed:</strong> <code>${escapeHtml(event.resumedAt)}</code>
                <div class="muted">Skipped ${event.skippedCompletedCount} completed files; resumed <code>${escapeHtml(event.resumedFile ?? "queue")}</code> at step <code>${escapeHtml(event.resumedStep ?? "SCAN")}</code></div>
              </div>
            </li>`
          )
          .join("\n")
      : `<li class="empty">No process interruptions occurred during this run.</li>`;

  const hotspotHtml =
    state.hotspots.length > 0
      ? state.hotspots
          .map(
            (hotspot) => `<li>
              <span class="pill pill-warn">${escapeHtml(hotspot.vulnerabilityProbability)}</span>
              <code>${escapeHtml(hotspot.component)}${hotspot.line ? `:${hotspot.line}` : ""}</code>
              <span class="muted">(${escapeHtml(hotspot.securityCategory)})</span> —
              ${escapeHtml(hotspot.message)}
            </li>`
          )
          .join("\n")
      : `<li class="empty">0 unresolved security hotspots flagged.</li>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ProofShift Morning Report — ${escapeHtml(state.runId)}</title>
<style>
  :root {
    --bg: #0b0f17;
    --surface: #121826;
    --surface-alt: #182032;
    --border: #253047;
    --text: #e6edf7;
    --muted: #93a3bc;
    --accent: #38bdf8;
    --pass: #22c55e;
    --warn: #f59e0b;
    --fail: #ef4444;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 28px;
    background: var(--bg);
    color: var(--text);
    font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    line-height: 1.5;
  }
  .container { max-width: 1240px; margin: 0 auto; }
  header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 16px;
    margin-bottom: 24px;
    padding-bottom: 16px;
    border-bottom: 1px solid var(--border);
  }
  h1 { margin: 0; font-size: 1.65rem; letter-spacing: -0.02em; }
  .subtitle { color: var(--muted); font-size: 0.9rem; margin-top: 4px; }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
    gap: 14px;
    margin-bottom: 28px;
  }
  .kpi-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 16px;
  }
  .kpi-label { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
  .kpi-value { font-size: 1.45rem; font-weight: 700; margin-top: 6px; color: var(--text); }
  .kpi-sub { font-size: 0.8rem; color: var(--muted); margin-top: 4px; }
  section {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 20px;
    margin-bottom: 22px;
  }
  h2 { margin: 0 0 14px 0; font-size: 1.1rem; color: var(--accent); }
  table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
  th, td {
    text-align: left;
    padding: 10px 12px;
    border-bottom: 1px solid var(--border);
    vertical-align: top;
  }
  th { color: var(--muted); font-weight: 600; font-size: 0.8rem; text-transform: uppercase; }
  tr:last-child td { border-bottom: none; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    background: var(--surface-alt);
    padding: 2px 6px;
    border-radius: 5px;
    font-size: 0.84em;
  }
  .mono-small { font-family: ui-monospace, Consolas, monospace; font-size: 0.8rem; color: var(--muted); }
  .pill {
    display: inline-block;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 0.76rem;
    font-weight: 700;
  }
  .pill-pass { background: rgba(34, 197, 94, 0.16); color: var(--pass); border: 1px solid rgba(34, 197, 94, 0.35); }
  .pill-warn { background: rgba(245, 158, 11, 0.16); color: var(--warn); border: 1px solid rgba(245, 158, 11, 0.35); }
  .pill-fail { background: rgba(239, 68, 68, 0.16); color: var(--fail); border: 1px solid rgba(239, 68, 68, 0.35); }
  .copy-wrap { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .copy-btn {
    background: var(--surface-alt);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 4px 8px;
    font-size: 0.76rem;
    cursor: pointer;
  }
  .copy-btn:hover { border-color: var(--accent); color: var(--accent); }
  .timeline { list-style: none; padding: 0; margin: 0; display: grid; gap: 12px; }
  .timeline li { display: flex; gap: 12px; align-items: flex-start; }
  .timeline-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--accent); margin-top: 7px; flex-shrink: 0; }
  .hotspots { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
  .muted { color: var(--muted); font-size: 0.85rem; }
  .empty { color: var(--muted); text-align: center; padding: 14px; }
</style>
</head>
<body>
<div class="container">
  <header>
    <div>
      <h1>ProofShift Morning Report</h1>
      <div class="subtitle">Run <code>${escapeHtml(state.runId)}</code> &middot; Target <code>${escapeHtml(state.targetRepoPath)}</code></div>
    </div>
    <div>
      <span class="pill ${chainBadgeClass}">${
        auditStatus.valid
          ? `SHA-256 Chain Verified (${auditStatus.entryCount} entries)`
          : "SHA-256 Chain Failed"
      }</span>
    </div>
  </header>

  <div class="kpi-grid">
    <div class="kpi-card">
      <div class="kpi-label">SonarQube Quality Gate</div>
      <div class="kpi-value"><span class="pill ${gateBadgeClass}">${escapeHtml(state.qualityGateStatus)}</span></div>
      <div class="kpi-sub">Target repo gate posture</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Coverage Delta</div>
      <div class="kpi-value">${metrics.coverageBefore.toFixed(1)}% &rarr; ${metrics.coverageAfter.toFixed(1)}%</div>
      <div class="kpi-sub">${deltaPrefix}${metrics.coverageDelta.toFixed(2)}% net change</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Mutation Kill Rate</div>
      <div class="kpi-value">${metrics.killRatePct.toFixed(1)}%</div>
      <div class="kpi-sub">${metrics.mutantsKilled} of ${metrics.mutantsTested} mutants killed</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Weak AI Tests Rejected</div>
      <div class="kpi-value">${metrics.weakTestsRejected}</div>
      <div class="kpi-sub">Never committed to branches</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Unattended Runtime</div>
      <div class="kpi-value">${escapeHtml(metrics.durationDisplay)}</div>
      <div class="kpi-sub">Local Ollama ($0.00 API cost)</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Crash Recoveries</div>
      <div class="kpi-value">${state.restartCount}</div>
      <div class="kpi-sub">Zero duplicate file work</div>
    </div>
  </div>

  <section>
    <h2>Ready-to-Merge Branches (${accepted.length})</h2>
    <table>
      <thead>
        <tr>
          <th>Branch</th>
          <th>Target File</th>
          <th>Tests Added</th>
          <th>Mutants Killed</th>
          <th>Exact Mutant Caught</th>
          <th>Diff Stats</th>
          <th>Merge Command</th>
        </tr>
      </thead>
      <tbody>
        ${acceptedRows}
      </tbody>
    </table>
  </section>

  <section>
    <h2>Safely Rejected / Needs Human Review (${rejected.length})</h2>
    <table>
      <thead>
        <tr>
          <th>Target File</th>
          <th>Outcome</th>
          <th>Mutants Killed</th>
          <th>Exact Reason</th>
        </tr>
      </thead>
      <tbody>
        ${rejectedRows}
      </tbody>
    </table>
  </section>

  <section>
    <h2>Pull-the-Plug Kill &amp; Resume Recovery Proof</h2>
    <ul class="timeline">
      ${timelineHtml}
    </ul>
  </section>

  <section>
    <h2>SonarQube Security Hotspots</h2>
    <ul class="hotspots">
      ${hotspotHtml}
    </ul>
  </section>
</div>
<script>
document.querySelectorAll('.copy-btn').forEach(function (btn) {
  btn.addEventListener('click', function () {
    var cmd = btn.getAttribute('data-copy') || '';
    if (navigator.clipboard && cmd) {
      navigator.clipboard.writeText(cmd);
      btn.textContent = 'Copied';
      setTimeout(function () { btn.textContent = 'Copy'; }, 1400);
    }
  });
});
</script>
</body>
</html>
`;
}

/**
 * Writes both `runs/morning-report.md` and `runs/morning-report.html`.
 */
export function writeMorningReports(params: {
  readonly state: CheckpointState;
  readonly auditStatus: AuditVerificationResult;
  readonly reportMdPath: string;
  readonly reportHtmlPath: string;
}): { markdown: string; html: string } {
  mkdirSync(path.dirname(params.reportMdPath), { recursive: true });
  mkdirSync(path.dirname(params.reportHtmlPath), { recursive: true });

  const markdown = renderMorningReportMarkdown(params.state, params.auditStatus);
  const html = renderMorningReportHtml(params.state, params.auditStatus);

  writeFileSync(params.reportMdPath, markdown, "utf8");
  writeFileSync(params.reportHtmlPath, html, "utf8");

  return { markdown, html };
}
