#!/usr/bin/env node
// Run with: node --test .github/scripts/rum-sdk-bump.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { compareVersions, readShardRecord, readPin, bumpPin, decide, plan, openPr, SAMPLE_DIR } = require("./rum-sdk-bump.js");

const PIN = "0.4.3";
const REPO = "openobserve/openobserve";
const BRANCH = "test/rum-sdk-0.4.5";
const green = (version, replayVerified = true) => ({ status: "success", tested: { version, replayVerified } });

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rum-sdk-bump-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writeRecord(dir, { status, tested }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "job-status"), `${status}\n`);
  if (tested) fs.writeFileSync(path.join(dir, "rum-sdk-tested.json"), JSON.stringify(tested));
  return dir;
}
function records(t, attempts) {
  const dir = scratch(t);
  for (const [n, record] of Object.entries(attempts)) writeRecord(path.join(dir, `last-run-RUM-attempt-${n}`), record);
  return dir;
}
function samples(t, pin = PIN) {
  const dir = path.join(scratch(t), "cdn-sample");
  fs.cpSync(SAMPLE_DIR, dir, { recursive: true });
  bumpPin(dir, pin);
  return dir;
}
// Records every command; `answers` maps a substring of the command line to its output or an Error to throw.
function fakeRun(answers = {}) {
  const calls = [];
  const run = (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    const hit = Object.keys(answers).find((k) => line.includes(k));
    if (hit && answers[hit] instanceof Error) throw answers[hit];
    return hit ? answers[hit] : "[]";
  };
  return { run, calls };
}

test("versions compare by number, not by text", () => {
  assert.ok(compareVersions("0.4.10", "0.4.9") > 0);
  assert.ok(compareVersions("1.0.0", "0.9.9") > 0);
  assert.ok(compareVersions("0.4.2", "0.4.3") < 0);
  assert.strictEqual(compareVersions("0.4.3", "0.4.3"), 0);
});

test("a newer version with replay verified is proposed", () => {
  assert.strictEqual(decide(green("0.4.5"), PIN).version, "0.4.5");
});

test("nothing is proposed otherwise, and the reason says why", () => {
  const cases = [
    [green("0.4.3"), /tested the pinned version/],
    [green("0.4.2"), /older than the pin/],
    [green("0.4.5", false), /replay was not verified/],
    [{ ...green("0.4.5"), status: "failure" }, /did not pass \(result: failure\)/],
    [{ ...green("0.4.5"), status: "cancelled" }, /did not pass/],
    [{ status: "success", tested: null }, /without recording an SDK version/],
    [green("0.4.5; rm -rf /"), /not x\.y\.z/],
    [green("x0.4.5"), /not x\.y\.z/],
    [green(null), /not x\.y\.z/],
  ];
  for (const [record, reason] of cases) {
    const verdict = decide(record, PIN);
    assert.strictEqual(verdict.version, null, JSON.stringify(record));
    assert.match(verdict.reason, reason);
  }
});

test("a released version must be the one tested", () => {
  assert.strictEqual(decide(green("0.4.5"), PIN, "0.4.5").version, "0.4.5");
  assert.match(decide(green(PIN), PIN, PIN).reason, /tested the pinned version/);
  assert.throws(() => decide(green(PIN, true), PIN, "0.4.5"), /0\.4\.5 was released but 0\.4\.3 was tested/);
  assert.match(decide({ ...green(PIN), status: "failure" }, PIN, "0.4.5").reason, /did not pass/);
});

test("the newest attempt decides, never an earlier green one", (t) => {
  const dir = records(t, { 2: green("0.4.5"), 10: { status: "failure", tested: null } });
  assert.strictEqual(readShardRecord(dir).status, "failure");
  assert.deepStrictEqual(readShardRecord(path.join(dir, "missing")), { status: null, tested: null });
});

test("a lone attempt, extracted without a folder, is read the same way", (t) => {
  const planLoose = (record) =>
    plan({ ...fakeRun(), repo: REPO, runId: "1", recordsDir: writeRecord(scratch(t), record), sampleDir: samples(t) });
  assert.strictEqual(planLoose(green("0.4.5")).version, "0.4.5");
  const failed = planLoose({ ...green("0.4.5"), status: "failure" });
  assert.strictEqual(failed.version, null);
  assert.match(failed.reason, /did not pass \(result: failure\)/);
});

test("a missing record is an error unless the RUM shard was skipped or cancelled", (t) => {
  const planMissing = (conclusion) =>
    plan({ ...fakeRun({ "actions/runs/1/jobs": conclusion }), repo: REPO, runId: "1", recordsDir: scratch(t), sampleDir: samples(t) });
  for (const ran of ["success\n", "failure\n"]) assert.throws(() => planMissing(ran), /record is missing/);
  assert.throws(() => planMissing(""), /no "e2e \/ RUM" job/);
  for (const quiet of ["skipped", "cancelled"]) assert.match(planMissing(`${quiet}\n`).reason, new RegExp(`result: ${quiet}`));
});

test("plan proposes a version only when no branch or PR for it exists", (t) => {
  const recordsDir = records(t, { 1: green("0.4.5") });
  const sampleDir = samples(t);
  const planWith = (answers) => plan({ ...fakeRun(answers), repo: REPO, recordsDir, sampleDir });

  assert.strictEqual(planWith({}).version, "0.4.5");
  // matching-refs is a prefix match, so a longer version's branch must not count.
  assert.strictEqual(planWith({ "matching-refs": JSON.stringify([{ ref: `refs/heads/${BRANCH}0` }]) }).version, "0.4.5");

  const branch = planWith({ "matching-refs": JSON.stringify([{ ref: `refs/heads/${BRANCH}` }]) });
  assert.strictEqual(branch.version, null);
  assert.match(branch.reason, /exists without a PR; delete the branch/);
  for (const state of ["open", "closed"]) {
    const pr = planWith({ [`head=openobserve:${BRANCH}`]: JSON.stringify([{ state, html_url: "https://x/pull/7" }]) });
    assert.strictEqual(pr.version, null);
    assert.match(pr.reason, new RegExp(`pull/7 \\(${state}\\)`));
  }
  assert.throws(() => planWith({ "matching-refs": new Error("HTTP 502") }), /502/);
});

test("the bump moves every pin in the real sample pages and nothing else", (t) => {
  const dir = samples(t);
  const before = Object.fromEntries(fs.readdirSync(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]));
  const changed = bumpPin(dir, "9.8.7").map((f) => path.basename(f));
  assert.ok(changed.includes("index.html"));
  assert.strictEqual(readPin(dir), "9.8.7");
  for (const [f, old] of Object.entries(before)) {
    assert.strictEqual(fs.readFileSync(path.join(dir, f), "utf8").replaceAll("/9.8.7/", `/${PIN}/`), old, f);
  }
  assert.throws(() => bumpPin(dir, "0.4.5/../x"), /x\.y\.z/);
});

test("sample pages that disagree on the pin are an error", (t) => {
  const dir = samples(t);
  fs.appendFileSync(path.join(dir, "about.html"), "https://browsersdk.openobserve.ai/0.1.0/openobserve-rum.js");
  assert.throws(() => readPin(dir), /expected one pinned SDK version/);
});

const user = JSON.stringify({ login: "someone", id: 42 });
const openWith = (t, answers, over = {}) => {
  const fake = fakeRun({ "gh api user": user, "pr create": "https://github.com/openobserve/openobserve/pull/99\n", ...answers });
  const warnings = [];
  const go = () =>
    openPr({
      run: fake.run,
      warn: (m) => warnings.push(m),
      repo: REPO,
      version: "0.4.5",
      runUrl: "https://github.com/openobserve/openobserve/actions/runs/1",
      token: "t",
      sampleDir: samples(t),
      ...over,
    });
  return { go, warnings, calls: fake.calls };
};

test("open commits as the token owner, labels, assigns and requests review, and never merges", (t) => {
  const { go, warnings, calls } = openWith(t, {});
  assert.match(go(), /pull\/99$/);
  const has = (s) => assert.ok(calls.some((c) => c.includes(s)), s);
  has("git config user.email 42+someone@users.noreply.github.com");
  has(`git push origin HEAD:refs/heads/${BRANCH}`);
  has("--title test(rum): bump the pinned CDN SDK to 0.4.5");
  has("actions/runs/1");
  has("issues/99/labels -f labels[]=ready-for-ci");
  has("issues/99/assignees -f assignees[]=Shrinath-O2");
  has("pulls/99/requested_reviewers -f reviewers[]=bhargav-o2");
  has("--body The nightly RUM shard passed on 0.4.5");
  assert.ok(!calls.some((c) => /merge/.test(c)));
  assert.deepStrictEqual(warnings, []);
});

test("a release-triggered PR says so", (t) => {
  const { go, calls } = openWith(t, {}, { requested: "0.4.5" });
  go();
  assert.ok(calls.some((c) => c.includes("--body The RUM shard run for the browser SDK release passed on 0.4.5")));
});

test("a refused reviewer or assignee only warns; a refused label fails", (t) => {
  const soft = openWith(t, { requested_reviewers: new Error("HTTP 422"), assignees: new Error("HTTP 422") });
  assert.match(soft.go(), /pull\/99$/);
  assert.strictEqual(soft.warnings.length, 2);
  assert.ok(soft.calls.some((c) => c.includes("ready-for-ci")));
  assert.throws(openWith(t, { "/labels": new Error("HTTP 403") }).go, /403/);
});

test("an empty token stops before anything is run", (t) => {
  const { go, calls } = openWith(t, {}, { token: "" });
  assert.throws(go, /ORG_ADMIN_TOKEN is empty/);
  assert.deepStrictEqual(calls, []);
});

test("a branch whose PR could not be created is removed", (t) => {
  const { go, calls } = openWith(t, { "pr create": new Error("boom") });
  assert.throws(go, /boom/);
  assert.ok(calls.includes(`git push origin --delete ${BRANCH}`));
});
