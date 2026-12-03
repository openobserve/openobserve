#!/usr/bin/env node
// Run with: node --test .github/scripts/e2e-results-tree.test.js (wired into generate_matrix in CI).
const { test } = require("node:test");
const assert = require("node:assert");
const { failedFiles, renderTree } = require("./e2e-results-tree.js");

const lane = (testfolder, group, actual_folder, run_files) => ({ testfolder, group, actual_folder, run_files });
const job = (name, conclusion, seconds) => ({
  name: `e2e / ${name}`,
  conclusion,
  started_at: "2026-12-01T10:00:00Z",
  completed_at: new Date(Date.parse("2026-12-01T10:00:00Z") + seconds * 1000).toISOString(),
});

const INCLUDE = [
  lane("Alerts-Rules", "Alerts", "Alerts", ["a.spec.js", "b.spec.js"]),
  lane("Alerts-Composite-Library", "Alerts", "Alerts", ["c.spec.js"]),
  lane("Metrics", "Metrics", "Metrics", ["m.spec.js"]),
  lane("Org", "Org", "Org", ["o.spec.js"]),
];

test("failedFiles collects the files of unexpected tests at any depth", () => {
  const report = {
    suites: [
      {
        file: "Alerts/a.spec.js",
        specs: [{ file: "Alerts/a.spec.js", tests: [{ status: "unexpected" }] }],
        suites: [{ specs: [{ file: "Alerts/b.spec.js", tests: [{ status: "flaky" }] }] }],
      },
      { file: "Metrics/m.spec.js", suites: [{ specs: [{ file: "Metrics/m.spec.js", tests: [{ status: "unexpected" }] }] }] },
    ],
  };
  assert.deepStrictEqual([...failedFiles(report)].sort(), ["Alerts/a.spec.js", "Metrics/m.spec.js"]);
  assert.deepStrictEqual([...failedFiles({})], []);
});

test("renderTree groups lanes, opens failing groups and names failing specs", () => {
  const jobs = [
    job("Alerts-Rules", "failure", 340),
    job("Alerts-Composite-Library", "success", 192),
    job("Metrics", "success", 45),
    { name: "Merge Reports", conclusion: "success" },
  ];
  const md = renderTree(INCLUDE, jobs, new Set(["Alerts/a.spec.js"]));
  const lines = md.split("\n");
  assert.ok(lines.includes("<details open><summary>❌ Alerts: 1/2 lanes passed, slowest 5m 40s</summary>"), md);
  assert.ok(lines.includes("- ❌ Alerts-Rules · 5m 40s · a.spec.js"), md);
  assert.ok(lines.includes("- ✅ Alerts-Composite-Library · 3m 12s"), md);
  assert.ok(lines.includes("<details><summary>✅ Metrics: 1/1 lanes passed, slowest 45s</summary>"), md);
  assert.ok(lines.includes("<details open><summary>❌ Org: 0/1 lanes passed, slowest 0s</summary>"), md);
  assert.ok(lines.includes("- ⚪ Org · no job found"), md);
});

test("renderTree never counts skipped lanes as passed", () => {
  const jobs = [
    job("Alerts-Rules", "success", 60),
    job("Alerts-Composite-Library", "skipped", 0),
    job("Metrics", "skipped", 0),
    job("Org", "failure", 30),
  ];
  const md = renderTree(INCLUDE, jobs, new Set());
  const lines = md.split("\n");
  assert.ok(lines.includes("<details><summary>⏭️ Alerts: 1/2 lanes passed, 1 skipped, slowest 1m 0s</summary>"), md);
  assert.ok(lines.includes("- ⏭️ Alerts-Composite-Library · 0s"), md);
  assert.ok(lines.includes("<details><summary>⏭️ Metrics: 0/1 lanes passed, 1 skipped, slowest 0s</summary>"), md);
  assert.ok(lines.includes("<details open><summary>❌ Org: 0/1 lanes passed, slowest 30s</summary>"), md);
  assert.ok(!md.includes("✅ Metrics"), md);
});

test("renderTree caps the failing spec list", () => {
  const files = ["1", "2", "3", "4", "5", "6", "7"].map((n) => `f${n}.spec.js`);
  const md = renderTree(
    [lane("Big", "G", "G", files)],
    [job("Big", "failure", 10)],
    new Set(files.map((f) => `G/${f}`))
  );
  assert.ok(md.includes("- ❌ Big · 10s · f1.spec.js, f2.spec.js, f3.spec.js, f4.spec.js, f5.spec.js +2 more"), md);
});
