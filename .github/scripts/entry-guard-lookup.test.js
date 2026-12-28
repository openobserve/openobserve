#!/usr/bin/env node
const { test } = require("node:test");
const assert = require("node:assert");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "entry-guard-lookup.sh");
const WORKFLOW = ".github/workflows/playwright.yml";
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
shift
url="" jq=""
while [ $# -gt 0 ]; do
  case $1 in
    --jq) jq=$2; shift 2 ;;
    --method) shift 2 ;;
    *) url=$1; shift ;;
  esac
done
echo "$url" >> "$FAKE_GH_DIR/calls"
case "$url" in
  */artifacts\\?name=*) name=\${url#*name=}; file="$FAKE_GH_DIR/artifacts-\${name%%&*}.json" ;;
  */actions/runs/*) file="$FAKE_GH_DIR/run-\${url##*/}.json" ;;
  *) echo "fake gh: unexpected $url" >&2; exit 2 ;;
esac
[ -f "$file" ] || { [ "\${url#*artifacts}" != "$url" ] && echo '{"artifacts":[]}' | jq -r "$jq"; exit 0; }
jq -r "$jq" "$file"
`;

const git = (cwd, ...args) =>
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).stdout.trim();

// main: A (web v1) -> PR branch: B (web v2) -> merge commit M with parents (A, B), the commit CI builds.
function repo({ webChanged }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entry-guard-"));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  git(dir, "init", "-q", "-b", "main");
  write("web/a.ts", "v1");
  write(WORKFLOW, "wf");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "A");
  const a = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-qb", "pr");
  write(webChanged ? "web/a.ts" : "src/rust.rs", "v2");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "B");
  git(dir, "checkout", "-q", "main");
  write("src/other.rs", "main moved");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "C");
  const c = git(dir, "rev-parse", "HEAD");
  git(dir, "merge", "-q", "--no-ff", "-m", "M", "pr");
  return { dir, a, c, m: git(dir, "rev-parse", "HEAD") };
}

const DS_SHA = "d".repeat(40);
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 40);
// resolve_binary's web key: the tree key of web/ and the workflow, mixed with the data-source content commit.
const keyOf = (dir, ref, ds = DS_SHA) => {
  const id = (p) => git(dir, "rev-parse", `${ref}:${p}`);
  return sha(`${sha(`web ${id("web")}\n${WORKFLOW} ${id(WORKFLOW)}\n`)} ${ds}`);
};

const artifact = (over = {}) => ({ expired: false, expires_at: "2099-01-01T00:00:00Z", created_at: "2026-12-08T00:00:00Z", workflow_run: { id: 111, head_repository_id: 7 }, ...over });

function run(r, env, fixtures = {}) {
  const gh = fs.mkdtempSync(path.join(os.tmpdir(), "fake-gh-"));
  fs.writeFileSync(path.join(gh, "gh"), FAKE_GH, { mode: 0o755 });
  for (const [file, body] of Object.entries(fixtures)) fs.writeFileSync(path.join(gh, file), JSON.stringify(body));
  const outFile = path.join(gh, "output");
  const summary = path.join(gh, "summary");
  fs.writeFileSync(outFile, "");
  const res = spawnSync("bash", [SCRIPT], {
    cwd: r.dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${gh}:${process.env.PATH}`, FAKE_GH_DIR: gh, GITHUB_OUTPUT: outFile, GITHUB_STEP_SUMMARY: summary, GITHUB_REPOSITORY: "o/r", REPO_ID: "7", CURRENT_RUN_ID: "999", GITHUB_SHA: r.m, FRONTEND_REUSE: "false", DS_CONTENT_SHA: DS_SHA, ...env },
  });
  assert.strictEqual(res.status, 0, res.stderr);
  const outputs = Object.fromEntries(fs.readFileSync(outFile, "utf8").trim().split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const calls = fs.existsSync(path.join(gh, "calls")) ? fs.readFileSync(path.join(gh, "calls"), "utf8").trim().split("\n") : [];
  return { outputs, calls, summary: fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : "" };
}

test("pull request: the base is the first parent of the merge commit, not the PR's own base.sha", () => {
  const r = repo({ webChanged: true });
  const { outputs } = run(r, { EVENT_NAME: "pull_request" });
  assert.strictEqual(outputs.base_sha, r.c);
  assert.notStrictEqual(outputs.base_sha, r.a);
});

test("pull request, report and build found: each comes from the run that published it", () => {
  const r = repo({ webChanged: true });
  const name = `entry-report-${keyOf(r.dir, r.c)}`;
  const dist = `base-dist-${keyOf(r.dir, r.c)}`;
  const { outputs } = run(r, { EVENT_NAME: "pull_request" }, {
    [`artifacts-${name}.json`]: { artifacts: [artifact()] },
    [`artifacts-${dist}.json`]: { artifacts: [artifact({ workflow_run: { id: 112, head_repository_id: 7 } })] },
    "run-111.json": { path: WORKFLOW },
    "run-112.json": { path: WORKFLOW },
  });
  assert.deepStrictEqual(
    [outputs.guard, outputs.base_report_name, outputs.base_report_run_id, outputs.base_build, outputs.unchanged],
    ["true", name, "111", "false", "false"],
  );
  assert.deepStrictEqual([outputs.base_dist_name, outputs.base_dist_run_id], [dist, "112"]);
  assert.strictEqual(outputs.head_report_run_id, "999");
});

test("pull request, report found but its build is gone: the base web is built again", () => {
  const r = repo({ webChanged: true });
  const name = `entry-report-${keyOf(r.dir, r.c)}`;
  const { outputs } = run(r, { EVENT_NAME: "pull_request" }, { [`artifacts-${name}.json`]: { artifacts: [artifact()] }, "run-111.json": { path: WORKFLOW } });
  assert.deepStrictEqual([outputs.base_build, outputs.base_report_run_id, outputs.base_dist_run_id], ["true", "111", "999"]);
});

test("pull request, report missing: the base web is built in this run", () => {
  const r = repo({ webChanged: true });
  const { outputs } = run(r, { EVENT_NAME: "pull_request" });
  assert.deepStrictEqual([outputs.base_build, outputs.base_report_run_id, outputs.base_report_name], ["true", "999", `entry-report-${keyOf(r.dir, r.c)}`]);
});

test("web inputs identical to the base: nothing to build or download", () => {
  const r = repo({ webChanged: false });
  const { outputs, calls, summary } = run(r, { EVENT_NAME: "pull_request" });
  assert.deepStrictEqual([outputs.unchanged, outputs.base_build], ["true", "false"]);
  assert.deepStrictEqual(calls, []);
  assert.match(summary, /unchanged[\s\S]*identical to the base commit/);
});

test("a reused frontend's report is looked up by its web key, then beside the frontend itself", () => {
  const r = repo({ webChanged: true });
  const name = `entry-report-${keyOf(r.dir, "HEAD")}`;
  const fixtures = { [`artifacts-${name}.json`]: { artifacts: [artifact({ workflow_run: { id: 222, head_repository_id: 7 } })] }, "run-222.json": { path: WORKFLOW } };
  assert.strictEqual(run(r, { EVENT_NAME: "pull_request", FRONTEND_REUSE: "true" }, fixtures).outputs.head_report_run_id, "222");
  assert.strictEqual(run(r, { EVENT_NAME: "pull_request", FRONTEND_REUSE: "true" }).outputs.head_report_run_id, "");
  assert.strictEqual(run(r, { EVENT_NAME: "pull_request", FRONTEND_REUSE: "true", FRONTEND_RUN_ID: "333" }).outputs.head_report_run_id, "333");
});

test("reports from expired artifacts, forks and other workflows are never trusted", () => {
  const r = repo({ webChanged: true });
  const name = `entry-report-${keyOf(r.dir, r.c)}`;
  const artifacts = [
    artifact({ expired: true, workflow_run: { id: 301, head_repository_id: 7 }, created_at: "2026-12-08T05:00:00Z" }),
    artifact({ workflow_run: { id: 302, head_repository_id: 8 }, created_at: "2026-12-08T04:00:00Z" }),
    artifact({ workflow_run: { id: 303, head_repository_id: 7 }, created_at: "2026-12-08T03:00:00Z" }),
    artifact({ expires_at: "2020-01-01T00:00:00Z", workflow_run: { id: 304, head_repository_id: 7 }, created_at: "2026-12-08T02:30:00Z" }),
    artifact({ workflow_run: { id: 305, head_repository_id: 7 }, created_at: "2026-12-08T02:00:00Z" }),
  ];
  const fixtures = { [`artifacts-${name}.json`]: { artifacts }, "run-303.json": { path: ".github/workflows/evil.yml" }, "run-305.json": { path: `${WORKFLOW}@refs/pull/1/merge` } };
  assert.strictEqual(run(r, { EVENT_NAME: "pull_request" }, fixtures).outputs.base_report_run_id, "305");
});

test("without a resolved content commit the reports are named by commit", () => {
  const r = repo({ webChanged: true });
  const { outputs } = run(r, { EVENT_NAME: "pull_request", DS_CONTENT_SHA: "" });
  assert.deepStrictEqual([outputs.head_report_name, outputs.base_report_name], [`entry-report-sha-${r.m}`, `entry-report-sha-${r.c}`]);
});

test("a report built for another content commit is not the base: the key moves with it", () => {
  const r = repo({ webChanged: true });
  const stale = `entry-report-${keyOf(r.dir, r.c, "e".repeat(40))}`;
  const { outputs } = run(r, { EVENT_NAME: "pull_request" }, { [`artifacts-${stale}.json`]: { artifacts: [artifact()] }, "run-111.json": { path: WORKFLOW } });
  assert.strictEqual(outputs.base_build, "true");
});

test("runs that are not pull requests compare nothing but still name their report", () => {
  const r = repo({ webChanged: true });
  for (const event of ["schedule", "workflow_dispatch"]) assert.deepStrictEqual(run(r, { EVENT_NAME: event }).outputs, { head_report_name: `entry-report-${keyOf(r.dir, "HEAD")}`, guard: "false" });
});
