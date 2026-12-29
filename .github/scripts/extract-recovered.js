#!/usr/bin/env node
// Tests that failed in an earlier attempt of a run and passed in this one, as extract-flaky.js rows with status "recovered_on_rerun".
// Usage: extract-recovered.js <current report.json> <earlier report.json>... (earlier ones oldest first)
const fs = require("fs");

function readReport(path) {
  try {
    const report = JSON.parse(fs.readFileSync(path, "utf8"));
    return Array.isArray(report.suites) ? report : null;
  } catch {
    return null;
  }
}

function listTests(report) {
  const out = [];
  (function walk(suite, path) {
    for (const sp of suite.specs || []) {
      const file = sp.file || suite.file || "";
      for (const t of sp.tests || []) {
        out.push({ key: JSON.stringify([t.projectName, file, ...path, sp.title]), file, title: sp.title, status: t.status });
      }
    }
    for (const s of suite.suites || []) walk(s, [...path, s.title]);
  })(report, []);
  return out;
}

function recoveredTests(current, earlier) {
  // A skipped or absent test keeps its last verdict, so a shard that died in between does not hide a recovery.
  const failed = new Set();
  for (const report of earlier) {
    for (const t of listTests(report)) {
      if (t.status === "unexpected") failed.add(t.key);
      else if (t.status === "expected" || t.status === "flaky") failed.delete(t.key);
    }
  }
  // A test that is flaky now already gets a "flaky" row for this attempt; a second row would count it twice.
  return listTests(current)
    .filter((t) => t.status === "expected" && failed.has(t.key))
    .map(({ file, title }) => ({ module: file.split("/")[0] || "unknown", title, file, status: "recovered_on_rerun" }));
}

function main([currentPath, ...earlierPaths]) {
  const earlier = earlierPaths.map((path) => {
    const report = readReport(path);
    if (!report) console.error(`::warning::No usable earlier test report at ${path}; tests that recovered since that attempt may be missing`);
    return report;
  });
  const current = readReport(currentPath);
  if (!current) console.error("extract-recovered: no usable current report");
  process.stdout.write(JSON.stringify(current ? recoveredTests(current, earlier.filter(Boolean)) : []));
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { recoveredTests };
