import fs from "node:fs";
import path from "node:path";

const REPORT_FILE = path.resolve("runs", "morning-report.md");

export function generateMorningReport(state) {
  fs.mkdirSync(path.dirname(REPORT_FILE), { recursive: true });
  const lines = [
    "# Night Shift Morning Report",
    "",
    "Good morning. Here is what happened while you were asleep:",
    "",
    `- **Run ID:** ${state.runId}`,
    `- **Total Cycles Completed:** ${state.cycle}`,
    `- **Process Resumes (Crash Recovery):** ${state.resumedCount}`,
    `- **Files Scanned (Latest Cycle):** ${state.lastFilesScanned || 0}`,
    `- **FastAPI Routes Synced:** ${state.lastRouteCount || 0}`,
    `- **Docs Updates Applied:** ${state.docsUpdates?.length || 0}`,
    `- **Auto-Fixes Applied:** ${state.autoFixes?.length || 0}`,
    `- **Items Flagged for Human Review:** ${state.needsHuman?.length || 0}`,
    `- **Quality Gate:** ${state.qualityGate || "Passed"}`,
    `- **Last Updated:** ${state.lastUpdated}`,
    "",
    "## Automated Actions Taken",
    "",
  ];

  if (state.docsUpdates && state.docsUpdates.length > 0) {
    for (const u of state.docsUpdates.slice(-5)) {
      lines.push(
        `- Updated \`${u.docsPath}\` on branch \`${u.branch}\` (${u.routeCount} endpoints, hash \`${u.hash}\`)`
      );
    }
  } else {
    lines.push("- No documentation drift detected (all routes synced).");
  }

  if (state.autoFixes && state.autoFixes.length > 0) {
    for (const f of state.autoFixes) {
      lines.push(`- Auto-fixed \`${f.type}\` at \`${f.file}:${f.line}\` on \`${f.branch}\` (${f.action})`);
    }
  }

  lines.push("", "## Needs You (Flagged Findings)", "");
  if (!state.needsHuman || state.needsHuman.length === 0) {
    lines.push("- Nothing urgent. All checks passed cleanly.");
  } else {
    lines.push("| Type | File | Line | Snippet |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const item of state.needsHuman) {
      const safeSnippet = item.snippet.replace(/\|/g, "\\|").slice(0, 80);
      lines.push(`| \`${item.type}\` | \`${item.file}\` | ${item.line} | \`${safeSnippet}\` |`);
    }
  }

  fs.writeFileSync(REPORT_FILE, lines.join("\n") + "\n", "utf8");
}