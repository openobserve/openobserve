# Playwright CI shard matrices — single source of truth

## Manifest index

Each Playwright workflow builds its matrix from one of these JSON files (via a
`generate_matrix` job). Shared workflows use an OSS **base** + an ENT **overlay**
(`*.ent.json`, in the enterprise repo); ENT-only workflows use a standalone manifest.

| Manifest | Drives workflow | Kind |
|---|---|---|
| `ci_matrix.json` (+ ENT `ci_matrix.ent.json`) | `playwright.yml` (PR gate) | shared base + overlay |
| `ci_matrix_regression.json` (+ ENT `ci_matrix_regression.ent.json`) | `playwright_bugfix_regression.yml` | shared base + overlay |
| `ci_matrix_cloud.json` *(ENT repo)* | `playwright_alpha1.yml` | ENT-only standalone |
| `ci_matrix.json` (+ ENT `ci_matrix.ent.json`) at the env's deployed commit | `playwright_env.yml` *(ENT repo)* | env runs (Chromium or Firefox); envs in `.github/ci/env-e2e-envs.json`, skips in `.github/ci/env-e2e-exclusions.json` |

Base manifests + `build-ci-matrix.js` live in OSS; overlays and ENT-only manifests live
in `o2-enterprise/tests/ui-testing/ci-matrix/`. The merge script is shared (ENT reuses it
from its OSS checkout).

---

## The shared PR-gate matrix (below refers to `ci_matrix.json`)

`ci_matrix.json` (this directory) is the **only** place the Playwright UI shard list
lives. Both the OSS and Enterprise `playwright.yml` workflows build their test matrix
from it at run time via `.github/scripts/build-ci-matrix.js`, so a spec added here runs
in **both** repos automatically — no more hand-syncing two workflow files.

## Adding / moving a spec

- **A regression spec** (covers a bug fix / regression scenario, not new-feature
  coverage): place it under `playwright-tests/RegressionSet/<Feature>/`, matching
  existing folders (`RegressionSet/Logs`, `RegressionSet/Alerts`,
  `RegressionSet/Pipelines`, …) — never a bare top-level `playwright-tests/<Feature>/`
  folder. Then add/extend a shard in `ci_matrix_regression.json` (drives
  `playwright_bugfix_regression.yml`), following the `"<Feature>-Regression"`
  testfolder naming pattern with `"actual_folder": "RegressionSet/<Feature>"`.
  `playwright.config.js`'s `testDir` covers the whole `playwright-tests` tree with no
  ignore, so an unplaced/unwired spec still silently runs in any full/unsharded sweep
  instead of through a named, reported shard.
- **A spec both OSS and ENT run:** edit `ci_matrix.json` only. Add the filename to the
  `run_files` of the right shard (`testfolder`). Done — ENT picks it up on its next run.
- **An enterprise-only spec:** edit `o2-enterprise/tests/ui-testing/ci-matrix/ci_matrix.ent.json`
  (the overlay), never this file. Two shapes:
  - add it to an existing shared shard → `"append": { "<testfolder>": ["my.spec.js"] }`
  - a whole new ENT-only shard → add an object to `"shards": [ … ]`.

  OSS only skips such a spec, and the ENT crosscheck runs only overlay specs, so one
  listed here runs nowhere. The `ci_matrix_guard` job in `playwright.yml` runs
  `.github/scripts/ent-only-spec-guard.js` on a PR that changes `tests/ui-testing/`,
  `playwright.yml`, or the guard, `build-ci-matrix` or `e2e-results-tree` scripts and
  their tests, and nightly with no target branch. The required `playwright_summary`
  check fails when it fails; the e2e
  shards still run. It fails a PR that adds a spec with a skip that fires on OSS but
  not ENT: an edition check (`buildType !== 'enterprise'`, `!isEnterprise`,
  `rbacEnabled`), or a reason that says enterprise-only, Enterprise/Cloud, "absent in
  the OSS build" or "not supported on open source". A spec mixing OSS and ENT tests
  stays here only while `ent_only_allowlist.json` lists it with a kind and a reason; an
  entry that stops matching fails the PR that made it stale.

  The guard reads source, not runtime results, so it misses these skips:
  - a condition stored in a variable first:
    `const s = buildType !== 'enterprise'; test.skip(s, …)`
  - a ternary, `!['enterprise', 'cloud'].includes(edition)`, or a `switch` on the edition
  - `edition === 'opensource' && test.skip()`, or `process.env.IS_OSS === 'true'`
  - `if (!isEnterprise) return;` (an early return, no skip)
  - `process.env.ZO_EDITION !== 'enterprise'`
  - a reason like "Requires an ENT license"
  - a reason with other wording, or one that says only "cloud-only": that passes, as a
    real cloud-only skip must. `Management/onboarding-form-validation.spec.js` calls its
    ENT-run feature "cloud-only" and is caught only because it adds "absent in the OSS
    build", so give a probe skip a reason that names the OSS build.

  A spec the tokenizer cannot read (an unbalanced bracket, or a regex literal holding a
  quote right after `}`) fails the guard with "could not scan" rather than passing.
- **A new shard:** add a new object to `ci_matrix.json` with `testfolder`,
  `actual_folder`, `group`, `browser`, `run_files`.
- **Splitting a hot folder:** shards may share one `actual_folder` with disjoint
  `run_files`. Shards are named after the feature they cover (`Alerts-Rules`,
  `Dashboards-Variables-Chains`). An ENT overlay `append` key that no longer names a
  base shard fails the build, so a rename needs a same-named ENT twin PR that moves it.

## Lane time budget

`ci_spec_times.json` holds each spec's median test seconds (`sec`) and its longest
unsplittable serial run (`serial_sec`). `build-ci-matrix.test.js` predicts every shard as
`max(sum(sec) / workers, max(serial_sec)) × 1.1 + 75 s` and fails when one passes
6.5 min, naming the shard. A spec missing from the file counts as the median spec. When
it fails, move specs to another lane of the same feature or add a lane; refresh the file
from a recent green full-matrix run when the numbers drift.

## Fields

| field                 | meaning                                                                 |
|-----------------------|-------------------------------------------------------------------------|
| `testfolder`          | shard label — becomes the job name `e2e / <testfolder>` (must be unique) |
| `actual_folder`       | real directory under `playwright-tests/` (e.g. `Logs-Search` → `Logs`)  |
| `group`               | feature area the run summary groups the shard under (e.g. `Logs`)       |
| `browser`             | `chrome`                                                                 |
| `run_files`           | spec filenames run by this shard                                         |
| `disabled`            | *(optional)* specs intentionally turned off — see below                 |
| `quick_mode_enabled`  | *(optional)* `true` starts this shard's server with `ZO_QUICK_MODE_ENABLED` |
| `synthetics_enabled`  | *(optional)* `true` starts this shard's server with `ZO_SYNTHETICS_ENABLED` |
| `restricted_routes_on_empty_data` | *(optional)* `true` starts this shard's server with `ZO_RESTRICTED_ROUTES_ON_EMPTY_DATA` and creates the empty `onboarding_test` org |
| `ingest_allowed_upto` | *(optional)* hours of backdated ingestion this shard's server accepts    |
| `slo_backfill_chunk_secs` | *(optional)* seconds of history one SLO backfill chunk covers on this shard's server |
| `workers`             | *(optional)* pin `--workers=N` for this shard                            |
| `mail_sink`           | *(optional)* `true` starts Mailpit and the distribution-list relay for this shard |

Every *(optional)* key except `disabled` exists because a shard is the smallest
unit that can change it: each shard starts its own server, and these settings are
read once at server start (or, for `workers`, once per Playwright run; for `mail_sink`,
once per job, when the runner starts its local mail services).

- `synthetics_enabled` — synthetics is off by default and its `/api/{org}/synthetics*`
  routes register only when the flag is `true` at start, so only the `Synthetics`
  shard sets it. Every other shard omits it and keeps the product default (off).
- `restricted_routes_on_empty_data` — off by default; `true` starts the server with
  `ZO_RESTRICTED_ROUTES_ON_EMPTY_DATA`, and the workflow then creates an empty
  `onboarding_test` org that never receives data. Only `Onboarding-Empty-Data` sets it.

- `ingest_allowed_upto` — the workflow default is **5 hours**, and older rows are
  dropped while ingestion still answers `200`. A suite that seeds history needs a
  wider window; `SLO-Measurement` sets `240` because SLOs measure a rolling 7-day
  window. Shards that omit it keep the workflow default.
- `workers` — `fullyParallel` runs separate spec **files** concurrently, and
  `test.describe.configure({ mode: 'serial' })` only orders tests *within* one
  file. A shard whose specs contend for a shared server-side resource must pin
  `workers: 1`; the specs cannot express that themselves. `SLO-Measurement` does,
  because both of its specs wait on the SLO backfill job, which runs with
  `ZO_SCHEDULER_SLO_BACKFILL_CONCURRENCY=1`.
- `slo_backfill_chunk_secs` — the server default is **86400** (1 day), so a test
  SLO with a 7-day window backfills in 7 sequential chunks under the concurrency-1
  rule above. `SLO-Measurement` sets `604800` so each of its 7-day-window SLOs
  backfills in a single chunk instead. Safe only because no spec in that shard
  asserts on per-chunk timing or partial coverage — only on the final measured
  state. If a future spec in this shard needs to see backfill mid-flight, give
  that spec its own shard rather than lowering this back down.

## Disabling a spec (JSON has no `//` comments)

Every shard ships with a `"disabled": []` placeholder, so turning a spec off is a
fill-in-the-blank — don't delete the spec you want to remember, **move it into that
shard's `disabled` array** with a reason. `build-ci-matrix.js` never emits `disabled`, so
those specs don't run, but the record survives and is git-diffable:

```json
{
  "testfolder": "Alerts-Rules",
  "run_files": ["alerts-ui-operations.spec.js"],
  "disabled": [
    { "file": "alerts-e2e-flow.spec.js", "reason": "flaky; pending rewrite" }
  ]
}
```

A spec cannot be in both `run_files` and `disabled` — the build fails if it is. Any
`_comment` (or `_`-prefixed) key is also ignored, for free-form notes.

**Enterprise-only disabled specs** go in the overlay's `disabled` map, keyed by shard:
`"disabled": { "Alerts-Rules": [ { "file": "…", "reason": "…" } ] }`.

The ENT overlay only ever carries the **delta** from OSS. It must not re-list any spec
already in `ci_matrix.json`; `build-ci-matrix.js` fails the run if it does.

## What the build script validates

Every workflow that builds its matrix through `build-ci-matrix.js` gets the same checks,
so a bad manifest fails at `generate_matrix` instead of somewhere downstream:

- unique `testfolder`, no shard with an empty `run_files`
- no spec listed twice — **within a shard or across two shards**. Two shards listing the
  same spec silently runs it twice; it happens when two PRs register the same new spec in
  different shards.
- no spec in both `run_files` and `disabled`
- a shard with no `run_files` **and** no `disabled` entries is rejected: it records nothing
  and runs nothing. An entry with no `run_files` but a populated `disabled` array is a
  documentation-only entry (used by `ci_matrix_cloud.json` to record why a whole module
  stays off a suite); it is skipped, never emitted, and logged as such.
- **every `run_files` entry exists on disk.** This is the one that cannot be seen from a
  green run: `playwright_alpha1.yml` skips a missing path with a warning, and a Playwright
  path argument matching nothing simply selects no tests — so a renamed or split spec stops
  running while its shard stays green. Paths resolve against `../playwright-tests/` next to
  the manifest; the check is skipped (with a log line) if that tree is not checked out.

---
---

## The alpha1 cloud matrix (`ci_matrix_cloud.json`, ENT repo)

Alpha1 runs nightly against a shared, deployed cloud env, so it is **deliberately a
subset** of the PR gate. Alpha mirrors production: a feature that is off in cloud is off
here too, and its specs do not belong in this manifest at all.

Because that manifest is standalone (no OSS base, no merge), a spec added to
`ci_matrix.json` never reaches alpha on its own. **That is not a failure, and adding a
spec here is nobody's obligation in a PR** — the author of an OSS spec has no way to know
whether it works on cloud, and a guessed reason is worse than none.

Review the delta on purpose now and then instead — monthly is plenty. Nothing enforces
it, and nothing should: an alpha shard is only worth adding once someone has confirmed it
passes there.

The one thing CI does enforce is that a manifest cannot name a spec that no longer exists.
For `ci_matrix_cloud.json` that check lives in the shard's own test step, because alpha1
builds its matrix directly from the manifest; for the manifests built through
`build-ci-matrix.js` it happens earlier, at `generate_matrix`. Neither existed when
`logsQueryBuilder.spec.js` stayed listed for ~4 months after it was split — the test step
printed a cross and carried on, so the shard lost its coverage while the job stayed green.

### Deciding whether a spec belongs on alpha

**Check whether the feature is even on in cloud first.** The infra repo is the source of
truth, not the code defaults:

```
infra/apps/eks-o2-alpha/values.yaml        # alpha
infra/apps/eks-eu1-o2-prod/values.yaml     # prod (also eks-ap1, aks-us2)
```

Off in alpha *and* prod means a product decision, not an alpha gap — `Workflows`
(`O2_WORKFLOWS_ENABLED=false` everywhere) and `Reports` (hidden via
`O2_CUSTOM_HIDE_MENUS`) are both. Watch for commented-out entries in those files; a
careless grep reports flags that are not actually set.

Other things that keep a spec off alpha:

- needs a boot flag the deployment fixes — `ZO_QUICK_MODE_ENABLED`, `ingest_allowed_upto`
- mutates shared state other shards depend on — org users, the org RUM token
- the spec already self-skips on cloud (`test.skip(isCloudEnvironment(), …)`)
- the product genuinely differs on cloud — no internal login form (Dex OIDC), tabs hidden

Prove a spec passes on alpha before adding it. Adding a batch and letting the nightly
sort them out costs the suite its credibility.

### Modules with no alpha shard

When every spec in a module is ruled out, there is no shard to hang the `disabled`
entries on. Add a **documentation-only** entry: same shape, but `"run_files": []`.
`generate_matrix` filters those out, so they never become a job — they exist only to
record the verdict. See the `Workflows`, `Reports`, `SLO`, `RUM` and `Logs-SelectStar`
entries.
