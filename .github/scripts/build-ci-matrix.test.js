#!/usr/bin/env node
// Run with: node --test .github/scripts/build-ci-matrix.test.js (wired into generate_matrix in CI).
const { test, after } = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "build-ci-matrix.js");
const REPO = path.join(__dirname, "../..");
const CI_MATRIX_DIR = path.join(REPO, "tests/ui-testing/ci-matrix");
const BASE = path.join(CI_MATRIX_DIR, "ci_matrix.json");
const MANIFEST = JSON.parse(fs.readFileSync(BASE, "utf8"));
const CONFIG = JSON.parse(fs.readFileSync(path.join(CI_MATRIX_DIR, "smoke_config.json"), "utf8"));
const FULL_COUNT = MANIFEST.length;
const CORE_PLUS_CANARY = [...CONFIG.core_shards, ...CONFIG.always_run].sort();
const SPEC_TIMES = JSON.parse(fs.readFileSync(path.join(CI_MATRIX_DIR, "ci_spec_times.json"), "utf8")).specs;
const LANE_BUDGET_SEC = 390;
const ALERTS_PLUS_CANARY = ["Alerts-Composite-Library", "Alerts-Destinations-Templates", "Alerts-Form", "Alerts-Rules", "Logs-SelectStar"];

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ci-matrix-test-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function run(changedFiles, { base = BASE, env = {} } = {}) {
  const args = [SCRIPT, base];
  if (changedFiles !== null) {
    const tmp = path.join(TMP, "changed.txt");
    fs.writeFileSync(tmp, changedFiles.join("\n") + "\n");
    args.push("--select-for-changes", tmp);
  }
  // Pin the event so the suite passes wherever it runs (generate_matrix also runs on
  // merge_group, where the script's pull_request-only guard would otherwise fail 17 tests).
  const out = execFileSync("node", args, {
    encoding: "utf8",
    env: { ...process.env, GITHUB_EVENT_NAME: "pull_request", ...env },
  });
  return JSON.parse(out).include.map((s) => s.testfolder);
}

// A fixture manifest+config pair in its own dir, for validation-failure tests.
function fixture(name, manifest, config) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "ci_matrix.json"), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, "smoke_config.json"), JSON.stringify(config));
  return path.join(dir, "ci_matrix.json");
}

test("no flag emits the full matrix unchanged", () => {
  assert.strictEqual(run(null).length, FULL_COUNT);
});

test("feature-scoped source change selects its shard plus the canary", () => {
  const folders = run(["web/src/components/alerts/AddAlert.vue"]);
  assert.deepStrictEqual(folders.sort(), ALERTS_PLUS_CANARY);
});

test("spec change selects only the shard owning that spec", () => {
  const folders = run(["tests/ui-testing/playwright-tests/Alerts/alerts-import.spec.js"]);
  assert.deepStrictEqual(folders.sort(), ["Alerts-Rules", "Logs-SelectStar"]);
});

test("dashboards source change selects the dashboard shards and Reports", () => {
  const folders = run(["web/src/components/dashboards/PanelSchemaRenderer.vue"]);
  assert.ok(folders.length > 5 && folders.length < FULL_COUNT);
  for (const f of ["Reports-Manage", "Reports-Scheduling"]) {
    assert.ok(folders.includes(f), `${f} specs build dashboards and must run`);
  }
  assert.ok(
    folders.every((f) => f.startsWith("Dashboards-") || f.startsWith("Reports-") || f === "Logs-SelectStar")
  );
});

test("backend (unmapped) change falls back to the core cross-section", () => {
  const folders = run(["src/service/search/mod.rs"]).sort();
  assert.deepStrictEqual(folders, CORE_PLUS_CANARY);
  // Destinations/templates and the results table have no other lane in the core set.
  for (const f of ["Logs-Results", "Alerts-Destinations-Templates"]) assert.ok(folders.includes(f), f);
});

test("unmapped file alongside a mapped file yields core plus the mapped shard", () => {
  const folders = run(["src/service/search/mod.rs", "web/src/components/rum/SessionViewer.vue"]);
  assert.deepStrictEqual(folders.sort(), [...CORE_PLUS_CANARY, "RUM", "RUM-Token"].sort());
});

test("shared-code change (global_paths) falls back to the full matrix", () => {
  assert.strictEqual(run(["web/src/stores/index.ts"]).length, FULL_COUNT);
  assert.strictEqual(run(["web/package.json"]).length, FULL_COUNT);
});

test("playwright.yml wins over the .github ignore glob and forces full", () => {
  assert.strictEqual(run([".github/workflows/playwright.yml"]).length, FULL_COUNT);
});

test("only-ignored changes fall back to the core cross-section", () => {
  assert.deepStrictEqual(run(["README.md", "docs/example.md"]).sort(), CORE_PLUS_CANARY);
});

test("spec not in run_files routes to its folder's shards, not core", () => {
  const folders = run(["tests/ui-testing/playwright-tests/Alerts/brand-new.spec.js"]);
  assert.deepStrictEqual(folders.sort(), ALERTS_PLUS_CANARY);
});

test("shard-local helper routes to its folder's shards", () => {
  const folders = run(["tests/ui-testing/playwright-tests/Alerts/utils/alerts-api-helpers.js"]);
  assert.deepStrictEqual(folders.sort(), ALERTS_PLUS_CANARY);
});

test("shared test infrastructure and test data force the full matrix", () => {
  for (const file of [
    "tests/ui-testing/pages/page-manager.js",
    "tests/ui-testing/playwright-tests/utils/data-ingestion.js",
    "tests/ui-testing/playwright-tests/baseFixtures.js",
    "tests/ui-testing/playwright.config.js",
    "tests/ui-testing/package.json",
    "tests/test-data/logs_data.json",
    "web/src/plugins/index.ts",
  ]) {
    assert.strictEqual(run([file]).length, FULL_COUNT, file);
  }
});

test("cross-folder consumers are routed, not dropped", () => {
  // Dashboards test utils are imported by a Metrics spec.
  let folders = run(["tests/ui-testing/playwright-tests/Dashboards/utils/dashCreation.js"]);
  assert.ok(folders.includes("Metrics"), "Metrics imports dashCreation.js");
  assert.ok(folders.includes("Dashboards-Manage"));
  // cloudPages page objects are consumed by the visualize specs in Dashboards-Query-Editor and by Functions specs.
  folders = run(["tests/ui-testing/pages/cloudPages/cloud-env.js"]);
  assert.ok(folders.includes("Dashboards-Query-Editor") && folders.includes("Functions"), folders.join(","));
  // correlation plugin is runtime-imported by logs, traces, and alerts components.
  folders = run(["web/src/plugins/correlation/CorrelationPanel.vue"]);
  for (const f of ["Logs-Search", "Traces-Details", "Alerts-Rules"]) assert.ok(folders.includes(f), f);
  // RUM-Token's spec asserts on the ingestion RUM config page; ingestion specs now live in Streams.
  folders = run(["web/src/components/ingestion/recommended/FrontendRumConfig.vue"]);
  assert.ok(folders.includes("RUM-Token") && folders.includes("Streams"), folders.join(","));
});

test("empty changed-files list forces the full matrix", () => {
  assert.strictEqual(run([]).length, FULL_COUNT);
});

test("frontend unit spec changes are ignored even inside global dirs", () => {
  const folders = run([
    "web/src/composables/useLogs/useHistogram.spec.ts",
    "web/src/components/alerts/AddAlert.vue",
  ]);
  assert.deepStrictEqual(folders.sort(), ALERTS_PLUS_CANARY);
});

test("page-object change selects its feature's shards", () => {
  const folders = run(["tests/ui-testing/pages/alertsPages/alertsPage.js"]);
  assert.deepStrictEqual(folders.sort(), ALERTS_PLUS_CANARY);
});

test("ignored file alongside a mapped file does not widen the selection", () => {
  const folders = run([".github/workflows/unit-tests.yml", "web/src/components/rum/SessionViewer.vue"]);
  assert.deepStrictEqual(folders.sort(), ["Logs-SelectStar", "RUM", "RUM-Token"]);
});

test("selection refuses to run for non-pull_request events", () => {
  assert.throws(
    () => run(["web/src/components/alerts/AddAlert.vue"], { env: { GITHUB_EVENT_NAME: "merge_group" } }),
    /pull_request-only/
  );
});

test("only-shards emits exactly the named shards and dies on an unknown name", () => {
  const only = (list, extra = []) =>
    JSON.parse(
      execFileSync("node", [SCRIPT, BASE, "--only-shards", list, ...extra], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_EVENT_NAME: "workflow_dispatch" },
        stdio: ["ignore", "pipe", "pipe"],
      })
    ).include.map((s) => s.testfolder);
  assert.deepStrictEqual(only(" RUM-Token, Org ,RUM-Token"), ["Org", "RUM-Token"]);
  assert.strictEqual(only("").length, FULL_COUNT);
  assert.throws(() => only("RUM-Token,No-Such-Shard"), /names no runnable shard: No-Such-Shard/);
  const changed = path.join(TMP, "only-changed.txt");
  fs.writeFileSync(changed, "web/src/app.ts\n");
  assert.throws(() => only("Org", ["--select-for-changes", changed]), /cannot be combined/);
});

test("restricted_routes_on_empty_data is emitted on every shard, true only where set", () => {
  const include = JSON.parse(
    execFileSync("node", [SCRIPT, BASE], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  ).include;
  const on = include.filter((s) => s.restricted_routes_on_empty_data === "true").map((s) => s.testfolder);
  assert.deepStrictEqual(on, ["Onboarding-Empty-Data"]);
  assert.ok(include.every((s) => ["true", "false"].includes(s.restricted_routes_on_empty_data)));
  const base = fixture("restricted", [
    { testfolder: "X", actual_folder: "X", run_files: ["a.spec.js"], restricted_routes_on_empty_data: true },
  ], { core_shards: ["X"], folder_paths: { X: ["web/x/**"] } });
  const [x] = JSON.parse(execFileSync("node", [SCRIPT, base], { encoding: "utf8" })).include;
  assert.strictEqual(x.restricted_routes_on_empty_data, "true");
});

test("group and mail_sink are emitted on every shard, mail_sink true only where set", () => {
  const include = JSON.parse(
    execFileSync("node", [SCRIPT, BASE], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  ).include;
  const byName = new Map(MANIFEST.map((s) => [s.testfolder, s]));
  for (const s of include) assert.strictEqual(s.group, byName.get(s.testfolder).group, s.testfolder);
  const on = include.filter((s) => s.mail_sink === "true").map((s) => s.testfolder);
  assert.deepStrictEqual(on, ["Alerts-Destinations-Templates"]);
  assert.ok(include.every((s) => ["true", "false"].includes(s.mail_sink)));
});

test("every shard names its feature group", () => {
  const missing = MANIFEST.filter((s) => typeof s.group !== "string" || s.group === "").map((s) => s.testfolder);
  assert.deepStrictEqual(missing, [], `shards without a "group": ${missing.join(", ")}`);
});

test("every shard's predicted run time fits the lane budget", () => {
  const known = Object.values(SPEC_TIMES).map((t) => t.sec).sort((a, b) => a - b);
  const median = known[Math.floor(known.length / 2)];
  const over = [];
  for (const s of MANIFEST.filter((s) => s.run_files.length)) {
    const times = s.run_files.map(
      (f) => SPEC_TIMES[`${s.actual_folder}/${f}`] || { sec: median, serial_sec: median }
    );
    const spread = times.reduce((sum, t) => sum + t.sec, 0) / (s.workers || 5);
    const chain = Math.max(...times.map((t) => t.serial_sec));
    // x1.1 for runner contention, +75 s for job setup and globalSetup, both read off the runs behind ci_spec_times.json.
    const predicted = Math.max(spread, chain) * 1.1 + 75;
    if (predicted > LANE_BUDGET_SEC) over.push(`${s.testfolder} ~${(predicted / 60).toFixed(1)} min`);
  }
  assert.deepStrictEqual(
    over,
    [],
    `over the ${LANE_BUDGET_SEC / 60} min lane budget, split or rebalance: ${over.join(", ")}`
  );
});

test("config errors die eagerly, even when the changed file is global", () => {
  const shard = { testfolder: "X", actual_folder: "X", run_files: ["a.spec.js"] };
  const goodPaths = { folder_paths: { X: ["web/x/**"] }, global_paths: ["web/global/**"] };
  // Unsupported glob syntax dies before any matching happens.
  let base = fixture("badglob", [{ ...shard, paths: ["web/{a,b}/**"] }], { core_shards: ["X"], ...goodPaths });
  assert.throws(() => run(["web/global/app.ts"], { base }), /unsupported glob syntax/);
  // A core_shards entry naming a missing shard dies on the PR that introduces it.
  base = fixture("badcore", [shard], { core_shards: ["Renamed"], ...goodPaths });
  assert.throws(() => run(["web/global/app.ts"], { base }), /unknown shard/);
  // A shard reachable by no globs at all dies rather than rotting to core forever.
  base = fixture("noglobs", [shard], { core_shards: ["X"], folder_paths: {} });
  assert.throws(() => run(["web/global/app.ts"], { base }), /unreachable by source changes/);
});

test("ENT smoke overlay: adds folders, replaces core, dies without it", () => {
  const dir = path.join(TMP, "ent-overlay");
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, "ci_matrix.json");
  fs.writeFileSync(
    base,
    JSON.stringify([{ testfolder: "X", actual_folder: "X", run_files: ["a.spec.js"] }])
  );
  fs.writeFileSync(
    path.join(dir, "smoke_config.json"),
    JSON.stringify({ core_shards: ["X"], folder_paths: { X: ["web/x/**"] } })
  );
  const entDir = path.join(dir, "ent");
  fs.mkdirSync(entDir, { recursive: true });
  const overlay = path.join(entDir, "ci_matrix.ent.json");
  fs.writeFileSync(
    overlay,
    JSON.stringify({ shards: [{ testfolder: "W", actual_folder: "W", run_files: ["w.spec.js"] }] })
  );
  const changed = path.join(dir, "changed.txt");
  const env = { ...process.env, GITHUB_EVENT_NAME: "pull_request" };
  const runEnt = () =>
    JSON.parse(
      execFileSync("node", [SCRIPT, base, overlay, "--select-for-changes", changed], {
        encoding: "utf8",
        env,
      })
    ).include.map((s) => s.testfolder);

  // Without the ENT smoke config the ENT shard is unreachable — validation refuses.
  fs.writeFileSync(changed, "web/x/app.ts\n");
  assert.throws(runEnt, /unreachable by source changes/);

  fs.writeFileSync(
    path.join(entDir, "smoke_config.ent.json"),
    JSON.stringify({ folder_paths: { W: ["o2_enterprise/src/w/**"] }, core_shards: ["X", "W"] })
  );
  fs.writeFileSync(changed, "o2_enterprise/src/w/mod.rs\n");
  assert.deepStrictEqual(runEnt().sort(), ["W"]);
  fs.writeFileSync(changed, "unmapped/file.rs\n");
  assert.deepStrictEqual(runEnt().sort(), ["W", "X"]);
});

test("ENT overlay disabled drops a shared base spec from that shard", () => {
  const dir = path.join(TMP, "ent-disabled");
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, "ci_matrix.json");
  fs.writeFileSync(base, JSON.stringify([{ testfolder: "X", actual_folder: "X", run_files: ["a.spec.js", "b.spec.js"] }]));
  const overlay = path.join(dir, "ci_matrix.ent.json");
  fs.writeFileSync(overlay, JSON.stringify({ disabled: { X: [{ file: "b.spec.js", reason: "OSS-only UI" }] } }));
  const out = JSON.parse(execFileSync("node", [SCRIPT, base, overlay], { encoding: "utf8" }));
  assert.deepStrictEqual(out.include.map((s) => [s.testfolder, s.run_files]), [["X", ["a.spec.js"]]]);
});

test("every selection glob matches at least one tracked file", () => {
  const tracked = execFileSync("git", ["-C", REPO, "ls-files"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const globToRegExp = (glob) => {
    let re = "";
    for (let i = 0; i < glob.length; i++) {
      const c = glob[i];
      if (c === "*") {
        if (glob[i + 1] === "*") {
          re += ".*";
          i++;
          if (glob[i + 1] === "/") i++;
        } else re += "[^/]*";
      } else if (".+^$()|\\".includes(c)) re += "\\" + c;
      else re += c;
    }
    return new RegExp("^" + re + "$");
  };
  const lists = [
    ...Object.entries(CONFIG.folder_paths).map(([k, v]) => [`folder_paths.${k}`, v]),
    ["global_paths", CONFIG.global_paths],
    ...MANIFEST.filter((s) => s.paths).map((s) => [`shard ${s.testfolder} paths`, s.paths]),
  ];
  for (const [name, globs] of lists) {
    for (const glob of globs) {
      const re = globToRegExp(glob);
      assert.ok(
        tracked.some((f) => re.test(f)),
        `${name}: "${glob}" matches no tracked file — stale after a rename?`
      );
    }
  }
});

test("every run_files entry exists on disk in its shard's folder", () => {
  for (const s of MANIFEST) {
    for (const spec of s.run_files) {
      const p = path.join(REPO, "tests/ui-testing/playwright-tests", s.actual_folder, spec);
      assert.ok(fs.existsSync(p), `${s.testfolder}: ${spec} not found at ${p}`);
    }
  }
});
