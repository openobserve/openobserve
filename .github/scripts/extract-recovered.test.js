#!/usr/bin/env node
// Run with: node --test .github/scripts/extract-recovered.test.js (wired into generate_matrix in CI).
const { test } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { recoveredTests } = require("./extract-recovered.js");

const FILE = "Logs/a.spec.js";
// Each entry is [status, title, describe, project].
const report = (...tests) => ({
  suites: [
    {
      title: FILE,
      file: FILE,
      suites: tests.map(([status, title = "t", describe = "d", projectName = "chromium"]) => ({
        title: describe,
        file: FILE,
        specs: [{ title, file: FILE, tests: [{ projectName, status }] }],
      })),
    },
  ],
});
const row = (title = "t") => ({ module: "Logs", title, file: FILE, status: "recovered_on_rerun" });

test("reports a test that failed before and passed now", () => {
  assert.deepStrictEqual(recoveredTests(report(["expected"]), [report(["unexpected"])]), [row()]);
});

test("ignores tests that are skipped, absent, failed again or flaky now", () => {
  for (const now of [report(["skipped"]), report(), report(["unexpected"]), report(["flaky"])]) {
    assert.deepStrictEqual(recoveredTests(now, [report(["unexpected"])]), []);
  }
});

test("ignores tests that did not fail before", () => {
  for (const before of ["expected", "flaky", "skipped"]) {
    assert.deepStrictEqual(recoveredTests(report(["expected"]), [report([before])]), []);
  }
});

test("matches on describe path and project, not on title alone", () => {
  const before = report(["unexpected", "t", "d1", "chromium"]);
  assert.deepStrictEqual(recoveredTests(report(["expected", "t", "d2", "chromium"]), [before]), []);
  assert.deepStrictEqual(recoveredTests(report(["expected", "t", "d1", "firefox"]), [before]), []);
});

test("third attempt reports only what recovered in it", () => {
  const first = report(["unexpected", "early"], ["unexpected", "late"], ["unexpected", "gap"]);
  const second = report(["expected", "early"], ["unexpected", "late"], ["skipped", "gap"]);
  const third = report(["expected", "early"], ["expected", "late"], ["expected", "gap"]);
  assert.deepStrictEqual(recoveredTests(third, [first, second]), [row("late"), row("gap")]);
});

test("command line warns about unusable earlier reports without printing their content, and never fails", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "extract-recovered-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, text) => {
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, "extract-recovered.js"), ...args], { encoding: "utf8" });
  const current = write("current.json", JSON.stringify(report(["expected"])));
  const failed = write("failed.json", JSON.stringify(report(["unexpected"])));

  const partial = run(current, failed, write("broken.json", "private title"), path.join(dir, "missing.json"));
  assert.strictEqual(partial.status, 0);
  assert.deepStrictEqual(JSON.parse(partial.stdout), [row()]);
  assert.strictEqual(partial.stderr.match(/^::warning::/gm).length, 2);
  assert.ok(!partial.stderr.includes("private title"));

  const noCurrent = run(path.join(dir, "missing.json"), failed);
  assert.strictEqual(noCurrent.status, 0);
  assert.strictEqual(noCurrent.stdout, "[]");
});
