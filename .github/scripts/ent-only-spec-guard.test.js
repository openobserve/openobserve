#!/usr/bin/env node
// Run with: node --test .github/scripts/ent-only-spec-guard.test.js (run by the Playwright E2E Crosscheck in ent-e2e-gate.yml).
const { test, after } = require("node:test");
const assert = require("node:assert");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ALLOWLIST, MATRIX, MOVE_HINT, check, entMarkers, fsTree, gitTree, tokenize } = require("./ent-only-spec-guard.js");

const SCRIPT = path.join(__dirname, "ent-only-spec-guard.js");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ent-guard-test-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const ENT_SPEC = "test('a', async () => { test.skip(true, 'X is an enterprise-only feature'); });\n";
const OSS_SPEC = "test('a', async () => { expect(1).toBe(1); });\n";
let fixtures = 0;

function tree(specs, allow = []) {
  const root = path.join(TMP, `t${fixtures++}`);
  fs.mkdirSync(path.join(root, "tests/ui-testing/playwright-tests/F"), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(root, MATRIX)), { recursive: true });
  for (const [name, body] of Object.entries(specs)) fs.writeFileSync(path.join(root, "tests/ui-testing/playwright-tests/F", name), body);
  fs.writeFileSync(path.join(root, MATRIX), JSON.stringify([{ testfolder: "F", actual_folder: "F", run_files: Object.keys(specs) }]));
  if (allow !== null) fs.writeFileSync(path.join(root, ALLOWLIST), JSON.stringify({ specs: allow }));
  return root;
}

const entry = (name, kind = "mixed") => ({ spec: `F/${name}`, kind, reason: "test fixture" });
const lines = (src) => entMarkers(src).map((h) => h.line);
const run = (args) => spawnSync("node", [SCRIPT, ...args], { encoding: "utf8" });

const FLAGGED = {
  "if-statement edition gate": "test('a', async () => {\n  if (buildType !== 'enterprise') test.skip();\n});\n",
  "if-block with return": "if (!isEnterprise) {\n  log('x');\n  return test.skip();\n}\n",
  "else branch of an ENT check": "if (await isEnterpriseBuild()) {\n  run();\n} else {\n  test.skip(true, 'x');\n}\n",
  "isEnterprise identifier": "test.skip(!isEnterprise, 'needs the feature');\n",
  "rbacEnabled probe": "test.skip(!(await rbacEnabled(page)), 'skip');\n",
  "arrow function in the condition": "test.skip(!flags.some(f => f.on), 'enterprise-only feature');\n",
  "testInfo.skip": "test('a', async ({}, testInfo) => { testInfo.skip(true, 'X is an enterprise-only feature'); });\n",
  "test.info().skip": "test.info().skip(edition === 'opensource');\n",
  "Enterprise/Cloud wording": "test.skip(true, 'Token reveal grant links are Enterprise/Cloud-only (showGroupLink=false on OSS)');\n",
  "probe that calls an ENT feature cloud-only": "test.skip(true, 'AWS Marketplace onboarding is a cloud-only feature — absent in the OSS build');\n",
  "enterprise + meta-org wording": "test.skip(true, 'Password Policy is an enterprise + meta-org only feature');\n",
  "message in a const": "const MSG =\n  'Workbench is ENT-only';\nif (!avail) test.skip(true, MSG);\n",
  "edition gate with a template message": "test.skip(edition !== 'enterprise', `Runs only on ${fmt(\"it's\", edition)} (x)`);\n",
  "edition gate on ENT or cloud": "test.skip(buildType !== 'enterprise' && buildType !== 'cloud', 'calibration');\n",
  "regex literal with a quote before the skip": "const re = /it's/;\ntest.skip(true, 'enterprise-only');\n",
  "fixme with an edition gate": "test.fixme(config.build_type === 'opensource', 'x');\n",
  "not-supported-on-open-source wording": "test.skip(!avail, 'Not supported on open source');\n",
  "regex literal after an if condition": "if (x) /\"/.test(y);\ntest.skip(true, 'enterprise-only');\n",
};

const NOT_FLAGGED = {
  "cloud-only edition gate": "test.skip(buildType !== 'enterprise' && buildType !== 'opensource', 'cloud-only');\n",
  "cloud-only gate with ENT wording": "test.skip(buildType !== 'enterprise' && buildType !== 'opensource', 'Enterprise/Cloud-only');\n",
  "cloud environment skip": "test.skip(isCloudEnvironment(), 'Cloud hides this tab');\n",
  "cloud-only probe": "test.skip(!isCloudEnvironment(), 'Onboarding is cloud-only');\n",
  "OSS-only skip": "test.skip(buildType !== 'opensource', `Runs only on OSS (${buildType})`);\n",
  "ENT-side skip with ENT wording": "if (edition === 'enterprise') test.skip(true, 'enterprise-only quirk');\n",
  "disabled test declaration": "test.skip('off for now', async () => { test.skip(edition === 'opensource', 'x'); });\n",
  "disabled test with details": "test.fixme('off', { tag: ['@a'] }, async () => { if (!isEnterprise) test.skip(); });\n",
  "neutral probe": "test.skip(!gate.available, `On-call is not testable here — ${gate.reason}`);\n",
  "skip text in comments and strings": "// test.skip(true, 'enterprise-only')\n/* test.skip(!isEnterprise) */\nconst s = \"test.skip(true, 'enterprise-only')\";\n",
  "other object's skip": "items.test.skip(!isEnterprise);\n",
};

for (const [name, src] of Object.entries(FLAGGED)) {
  test(`flags: ${name}`, () => assert.strictEqual(entMarkers(src).length, 1, src));
}

for (const [name, src] of Object.entries(NOT_FLAGGED)) {
  test(`ignores: ${name}`, () => assert.deepStrictEqual(entMarkers(src), [], src));
}

test("an apostrophe in a comment inside the call args does not hide later skips", () => {
  const src = "test.skip(\n  !ready, // don't run without data\n  'needs data');\ntest.skip(true, 'X is an enterprise-only feature');\n";
  assert.deepStrictEqual(lines(src), [4]);
});

test("a slash after a non-control paren is division, not a regex", () => {
  const types = tokenize("const r = (a) / 2 / b;\nwhile (k) /x/.test(s);\n").map((t) => t.type);
  assert.deepStrictEqual(types.filter((t) => t === "regex").length, 1);
});

test("a hit reports the line of the skip call", () => {
  assert.deepStrictEqual(lines("const a = 1;\n\nif (!isEnt) {\n  test.skip(true, 'x');\n}\n"), [4]);
});

test("an unterminated string fails the scan loudly", () => {
  assert.throws(() => entMarkers("test.skip(true, 'oops);\n"), /unterminated string/);
});

test("a regex with a quote right after a block's } fails the scan loudly", () => {
  assert.throws(() => entMarkers("if (a) { b(); } /\"/.test(y);\n"), /unterminated string/);
});

test("policy: a new ENT-only spec is an error that names the fix", () => {
  const r = check(fsTree(tree({ "ent.spec.js": ENT_SPEC, "oss.spec.js": OSS_SPEC })), fsTree(tree({ "oss.spec.js": OSS_SPEC })));
  assert.strictEqual(r.errors.length, 1);
  assert.strictEqual(r.warnings.length, 0);
  assert.match(r.errors[0].msg, /^F\/ent\.spec\.js: ENT-only spec in the OSS matrix — move it to ci_matrix\.ent\.json \(or split it\)/);
  assert.strictEqual(r.errors[0].line, 1);
});

test("policy: no target tree means every finding is an error", () => {
  assert.strictEqual(check(fsTree(tree({ "ent.spec.js": ENT_SPEC })), null).errors.length, 1);
});

test("policy: a spec the target branch already lists only warns", () => {
  const r = check(fsTree(tree({ "ent.spec.js": ENT_SPEC })), fsTree(tree({ "ent.spec.js": ENT_SPEC })));
  assert.deepStrictEqual([r.errors.length, r.warnings.length], [0, 1]);
  assert.match(r.warnings[0].msg, /already has it/);
});

test("policy: an allowlisted spec passes", () => {
  const r = check(fsTree(tree({ "ent.spec.js": ENT_SPEC }, [entry("ent.spec.js")])), null);
  assert.deepStrictEqual([r.errors.length, r.warnings.length, r.allowed], [0, 0, 1]);
});

test("policy: the PR that removes an allowlisted spec's ENT skip gets a stale-allowlist error", () => {
  const allow = [entry("ent.spec.js")];
  const r = check(fsTree(tree({ "ent.spec.js": OSS_SPEC }, allow)), fsTree(tree({ "ent.spec.js": ENT_SPEC }, allow)));
  assert.strictEqual(r.errors.length, 1);
  assert.match(r.errors[0].msg, /allowlisted F\/ent\.spec\.js no longer has an ENT-only skip/);
});

test("policy: an allowlisted spec dropped from the matrix is a stale-allowlist error", () => {
  const allow = [entry("ent.spec.js")];
  const r = check(fsTree(tree({ "oss.spec.js": OSS_SPEC }, allow)), fsTree(tree({ "ent.spec.js": ENT_SPEC }, allow)));
  assert.match(r.errors[0].msg, /is no longer in .*ci_matrix\.json/);
});

test("policy: a new allowlist entry that matches nothing is an error", () => {
  const r = check(fsTree(tree({ "oss.spec.js": OSS_SPEC }, [entry("oss.spec.js")])), fsTree(tree({ "oss.spec.js": OSS_SPEC })));
  assert.strictEqual(r.errors.length, 1);
});

test("policy: an entry already stale on the target branch only warns", () => {
  const allow = [entry("oss.spec.js")];
  const r = check(fsTree(tree({ "oss.spec.js": OSS_SPEC }, allow)), fsTree(tree({ "oss.spec.js": OSS_SPEC }, allow)));
  assert.deepStrictEqual([r.errors.length, r.warnings.length], [0, 1]);
});

test("policy: a listed spec missing from the tree is an error", () => {
  const root = tree({ "ent.spec.js": ENT_SPEC });
  fs.rmSync(path.join(root, "tests/ui-testing/playwright-tests/F/ent.spec.js"));
  assert.match(check(fsTree(root), null).errors[0].msg, /missing from the tree/);
});

test("allowlist entries need a known kind and a reason", () => {
  assert.throws(() => check(fsTree(tree({ "ent.spec.js": ENT_SPEC }, [{ spec: "F/ent.spec.js", reason: "r" }])), null), /kind/);
  assert.throws(() => check(fsTree(tree({ "ent.spec.js": ENT_SPEC }, [{ spec: "F/ent.spec.js", kind: "mixed" }])), null), /reason/);
  assert.throws(() => check(fsTree(tree({ "ent.spec.js": ENT_SPEC }, null)), null), /is missing/);
});

test("CLI: an error exits 1 with the fix in the annotation title", () => {
  const r = run(["--root", tree({ "ent.spec.js": ENT_SPEC })]);
  assert.strictEqual(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(`::error file=tests/ui-testing/playwright-tests/F/ent.spec.js,line=1,title=${MOVE_HINT}::`), r.stderr);
});

test("CLI: a clean tree exits 0", () => {
  const r = run(["--root", tree({ "oss.spec.js": OSS_SPEC })]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /0 error\(s\), 0 warning\(s\)/);
});

test("CLI: a listed spec that cannot be scanned exits 1", () => {
  const r = run(["--root", tree({ "bad.spec.js": "test.skip(true, 'oops);\n" })]);
  assert.strictEqual(r.status, 1, r.stderr);
  assert.match(r.stderr, /F\/bad\.spec\.js: could not scan \(line 1: unterminated string/);
});

test("CLI: an unknown flag fails with usage", () => {
  const r = run(["--nope", "x"]);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /usage:/);
});

test("git target: reads the base commit and rejects a bad ref", () => {
  const root = tree({ "ent.spec.js": ENT_SPEC });
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  assert.deepStrictEqual(check(fsTree(root), gitTree(root, "HEAD")).warnings.length, 1);
  assert.throws(() => gitTree(root, "no-such-ref"), /not a commit/);
  const r = run(["--root", root, "--target-ref", "HEAD"]);
  assert.strictEqual(r.status, 0, r.stderr);
});
