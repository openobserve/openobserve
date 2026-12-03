#!/usr/bin/env node
// Usage: MATRIX='<generate_matrix output>' e2e-results-tree.js <jobs.json> [report.json]
// Prints the e2e results grouped by feature as job-summary markdown.
const fs = require("fs");

const ICON = { success: "✅", failure: "❌", cancelled: "🚫", skipped: "⏭️" };
const MAX_SPECS = 5;

function formatSeconds(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m ? `${m}m ${s}s` : `${s}s`;
}

function jobSeconds(job) {
  if (!job.started_at || !job.completed_at) return null;
  return (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000;
}

// Files of tests whose final status is "unexpected", relative to playwright-tests/.
function failedFiles(report) {
  const files = new Set();
  const walk = (suite) => {
    for (const spec of suite.specs || []) {
      if ((spec.tests || []).some((t) => t.status === "unexpected")) files.add(spec.file || suite.file);
    }
    (suite.suites || []).forEach(walk);
  };
  (report.suites || []).forEach(walk);
  return files;
}

function laneLine(shard, job, failed) {
  if (!job) return `- ⚪ ${shard.testfolder} · no job found`;
  const parts = [`${ICON[job.conclusion] || "⚪"} ${shard.testfolder}`];
  const sec = jobSeconds(job);
  if (sec !== null) parts.push(formatSeconds(sec));
  const specs = shard.run_files.filter((f) => failed.has(`${shard.actual_folder}/${f}`));
  if (specs.length) {
    const more = specs.length > MAX_SPECS ? ` +${specs.length - MAX_SPECS} more` : "";
    parts.push(specs.slice(0, MAX_SPECS).join(", ") + more);
  }
  return `- ${parts.join(" · ")}`;
}

// Skipped lanes did not run, so they never count as passed; a group stays collapsed unless a lane failed.
function renderTree(include, jobs, failed) {
  const jobByLane = new Map(
    jobs.filter((j) => j.name.startsWith("e2e / ")).map((j) => [j.name.slice("e2e / ".length), j])
  );
  const groups = new Map();
  for (const shard of include) {
    if (!groups.has(shard.group)) groups.set(shard.group, []);
    groups.get(shard.group).push(shard);
  }
  const out = ["### e2e results by feature", ""];
  for (const [group, shards] of groups) {
    const lanes = shards.map((s) => ({ shard: s, job: jobByLane.get(s.testfolder) }));
    const passed = lanes.filter(({ job }) => job && job.conclusion === "success").length;
    const skipped = lanes.filter(({ job }) => job && job.conclusion === "skipped").length;
    const bad = lanes.length - passed - skipped;
    const slowest = Math.max(0, ...lanes.map(({ job }) => (job && jobSeconds(job)) || 0));
    const icon = bad ? ICON.failure : skipped ? ICON.skipped : ICON.success;
    const skippedNote = skipped ? `, ${skipped} skipped` : "";
    const summary = `${icon} ${group}: ${passed}/${lanes.length} lanes passed${skippedNote}, slowest ${formatSeconds(slowest)}`;
    out.push(`<details${bad ? " open" : ""}><summary>${summary}</summary>`, "");
    lanes.forEach(({ shard, job }) => out.push(laneLine(shard, job, failed)));
    out.push("", "</details>");
  }
  return out.join("\n") + "\n";
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    process.stderr.write(`e2e-results-tree: ${file}: ${e.message}\n`);
    return fallback;
  }
}

if (require.main === module) {
  const [jobsPath, reportPath] = process.argv.slice(2);
  const include = JSON.parse(process.env.MATRIX || "{}").include || [];
  const jobs = readJson(jobsPath, { jobs: [] }).jobs || [];
  const failed = reportPath ? failedFiles(readJson(reportPath, {})) : new Set();
  process.stdout.write(renderTree(include, jobs, failed));
}

module.exports = { failedFiles, renderTree };
