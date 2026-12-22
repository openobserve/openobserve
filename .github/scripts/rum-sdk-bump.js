#!/usr/bin/env node
// plan <records-dir>: prints why, and sets the `version` output when the RUM shard verified a newer browser SDK.
// open: moves the pin in the test sample pages to $VERSION and opens the PR as the owner of $GH_TOKEN.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const SAMPLE_DIR = path.resolve(__dirname, "../../tests/ui-testing/fixtures/rum/cdn-sample");
const RECORD_FILE = "rum-sdk-tested.json";
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const PIN_RE = /(browsersdk\.openobserve\.ai\/)(\d+\.\d+\.\d+)(?=\/)/g;
const REVIEWER = "bhargav-o2";
const ASSIGNEE = "Shrinath-O2";

const branchFor = (version) => `test/rum-sdk-${version}`;

function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  const i = x.findIndex((n, k) => n !== y[k]);
  return i < 0 ? 0 : x[i] - y[i];
}

// Several attempts leave one folder each and the newest is the final result; download-artifact
// extracts a lone match straight into `dir`, with no folder.
function readShardRecord(dir) {
  const attempts = (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .map((name) => ({ name, attempt: Number((name.match(/^last-run-RUM-attempt-(\d+)$/) || [])[1]) }))
    .filter((r) => r.attempt)
    .sort((a, b) => b.attempt - a.attempt);
  const recordDir = attempts.length ? path.join(dir, attempts[0].name) : dir;
  const read = (file) => {
    const full = path.join(recordDir, file);
    return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
  };
  const tested = read(RECORD_FILE);
  return { status: (read("job-status") || "").trim() || null, tested: tested && JSON.parse(tested) };
}

// A cancelled shard leaves no record; one that ran must have, and a renamed one would hide forever, so both are errors.
function resultWithoutRecord(run, repo, runId) {
  const jq = '.jobs[] | select(.name == "e2e / RUM") | .conclusion';
  const conclusion = run("gh", ["api", "--paginate", `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`, "--jq", jq]).trim();
  if (["skipped", "cancelled"].includes(conclusion)) return conclusion;
  if (!conclusion) throw new Error('this run has no "e2e / RUM" job; was the shard renamed?');
  throw new Error(`the RUM shard ran (${conclusion}) but its result record is missing`);
}

function sampleFiles(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((f) => fs.readFileSync(f, "utf8").match(PIN_RE));
}

function readPin(dir) {
  const pins = new Set(
    sampleFiles(dir).flatMap((f) => [...fs.readFileSync(f, "utf8").matchAll(PIN_RE)].map((m) => m[2])),
  );
  if (pins.size !== 1) throw new Error(`expected one pinned SDK version in ${dir}, found: ${[...pins].join(", ") || "none"}`);
  return [...pins][0];
}

function bumpPin(dir, version) {
  if (!VERSION_RE.test(version)) throw new Error(`SDK version must be x.y.z, got ${JSON.stringify(version)}`);
  const files = sampleFiles(dir);
  for (const f of files) fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(PIN_RE, `$1${version}`));
  return files;
}

function decide({ status, tested }, pin, requested) {
  const no = (reason) => ({ version: null, reason });
  if (status !== "success") return no(`the RUM shard did not pass (result: ${status})`);
  if (!tested) return no("the RUM shard passed without recording an SDK version; a re-run that skips the CDN spec does this");
  const { version, replayVerified } = tested;
  if (typeof version !== "string" || !VERSION_RE.test(version))
    return no(`the recorded SDK version is not x.y.z: ${JSON.stringify(version)}`);
  if (requested && version !== requested)
    throw new Error(`SDK ${requested} was released but ${version} was tested; the CDN did not serve ${requested}`);
  const diff = compareVersions(version, pin);
  if (diff === 0) return no(`the shard tested the pinned version ${pin}`);
  if (diff < 0) return no(`the tested version ${version} is older than the pin ${pin}`);
  if (replayVerified !== true) return no(`session replay was not verified on ${version}; its bundle or recorder did not load`);
  return { version, reason: `${version} passed with session replay verified; the pin is ${pin}` };
}

function alreadyProposed(run, repo, version) {
  const branch = branchFor(version);
  const head = `${repo.split("/")[0]}:${branch}`;
  const [pr] = JSON.parse(run("gh", ["api", "-X", "GET", `repos/${repo}/pulls`, "-f", "state=all", "-f", `head=${head}`]));
  if (pr) return `already proposed in ${pr.html_url} (${pr.state})`;
  const refs = JSON.parse(run("gh", ["api", `repos/${repo}/git/matching-refs/heads/${branch}`]));
  const exists = refs.some((r) => r.ref === `refs/heads/${branch}`);
  return exists ? `branch ${branch} exists without a PR; delete the branch to retry this version` : null;
}

function plan({ run, repo, runId, requested, recordsDir, sampleDir = SAMPLE_DIR }) {
  const record = readShardRecord(recordsDir);
  if (!record.status) record.status = resultWithoutRecord(run, repo, runId);
  const verdict = decide(record, readPin(sampleDir), requested);
  const existing = verdict.version && alreadyProposed(run, repo, verdict.version);
  return existing ? { version: null, reason: existing } : verdict;
}

function openPr({ run, warn, repo, version, requested, runUrl, token, sampleDir = SAMPLE_DIR }) {
  if (!token) throw new Error("ORG_ADMIN_TOKEN is empty; a PR opened with GITHUB_TOKEN would not start CI");
  const branch = branchFor(version);
  const files = bumpPin(sampleDir, version);
  const title = `test(rum): bump the pinned CDN SDK to ${version}`;
  const trigger = requested ? "RUM shard run for the browser SDK release" : "nightly RUM shard";
  const body = `The ${trigger} passed on ${version}, session replay included: ${runUrl}\nOnly the test sample pages change; the version in the customer setup snippet is not touched.`;

  // Commit as the PAT owner so the commit and the PR share one author.
  const user = JSON.parse(run("gh", ["api", "user"]));
  if (!user.login || !user.id) throw new Error("gh api user returned no identity; check that ORG_ADMIN_TOKEN is valid");
  run("git", ["config", "user.name", user.login]);
  run("git", ["config", "user.email", `${user.id}+${user.login}@users.noreply.github.com`]);
  run("git", ["checkout", "-b", branch]);
  run("git", ["add", "--", ...files]);
  // The run URL keeps two racing runs' commits different, so the second push is always rejected.
  run("git", ["commit", "-m", title, "-m", runUrl]);
  run("gh", ["auth", "setup-git"]);
  run("git", ["push", "origin", `HEAD:refs/heads/${branch}`]);

  let url;
  try {
    url = run("gh", ["pr", "create", "--repo", repo, "--base", "main", "--head", branch, "--title", title, "--body", body]).trim();
  } catch (e) {
    // A branch left without a PR would make every later nightly skip this version.
    run("git", ["push", "origin", "--delete", branch]);
    throw e;
  }
  const issue = `repos/${repo}/issues/${url.split("/").pop()}`;
  const optional = (what, args) => {
    try {
      run("gh", ["api", "--silent", "-X", "POST", ...args]);
    } catch (e) {
      warn(`Could not ${what} on ${url}: ${e.message}`);
    }
  };
  optional(`assign ${ASSIGNEE}`, [`${issue}/assignees`, "-f", `assignees[]=${ASSIGNEE}`]);
  optional(`request ${REVIEWER}`, [
    `${issue.replace("/issues/", "/pulls/")}/requested_reviewers`,
    "-f",
    `reviewers[]=${REVIEWER}`,
  ]);
  // Not optional: without this label the PR gets no CI.
  run("gh", ["api", "--silent", "-X", "POST", `${issue}/labels`, "-f", "labels[]=ready-for-ci"]);
  return url;
}

function main([command, recordsDir]) {
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId, VERSION: version, RUN_URL: runUrl, GH_TOKEN: token } = process.env;
  const requested = process.env.RUM_SDK_VERSION;
  if (command === "plan" && recordsDir) {
    const { version: next, reason } = plan({ run, repo, runId, requested, recordsDir });
    console.log(`::notice title=Browser SDK bump::${next ? "Opening a PR" : "No PR"}: ${reason}`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `version=${next || ""}\n`);
  } else if (command === "open") {
    const warn = (msg) => console.log(`::warning::${msg}`);
    console.log(`Opened ${openPr({ run, warn, repo, version, requested, runUrl, token })}`);
  } else {
    throw new Error("usage: rum-sdk-bump.js plan <records-dir> | open");
  }
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { compareVersions, readShardRecord, readPin, bumpPin, decide, plan, openPr, SAMPLE_DIR };
