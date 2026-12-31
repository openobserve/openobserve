# OpenObserve — project rules

## Engineering guidelines

- [.agents/engineering-guidelines.md](.agents/engineering-guidelines.md) governs judgment: task
  tiers, what counts as a hack / over-engineering / over-complication, TDD and the review loop.
  Read it before any change bigger than a one-cause patch; reviewers apply its §2 tests. On
  anything mechanical (ordering, comments, lint thresholds, schema, PR rules) this file and
  the `.agents/rules/` files it points to win.

## Rules for specific work

Read the file before work it covers. Reviewers enforce these rules as strictly as the ones below.

- Scheduled jobs and the choice of the node that runs a job, anything that runs per region or per
  scheduler node, and code that runs a search:
  [.agents/rules/deployment.md](.agents/rules/deployment.md)
- UI code that fetches search results: [.agents/rules/ui-search.md](.agents/rules/ui-search.md)
- New tables or columns (migrations, SeaORM entities):
  [.agents/rules/database-schema.md](.agents/rules/database-schema.md)
- New in-memory caches or buffers: [.agents/rules/memory-budget.md](.agents/rules/memory-budget.md)
- Streams a feature creates to ingest and query its own data:
  [.agents/rules/internal-streams.md](.agents/rules/internal-streams.md)
- `#[cfg(feature = "enterprise")]` code, the root `Cargo.toml`, and changes paired with
  o2-enterprise: [.agents/rules/enterprise.md](.agents/rules/enterprise.md)

## Build & workflow

- Build with `cargo build` (debug). Never use `--release` unless explicitly asked.
- Skip UI build steps (`npm run build`) when working on backend tasks.
- `.env` in the project root overrides process env; check it before running the server.
- Before finishing a task: run `cargo fmt --all` and make the CI clippy command
  pass: `cargo clippy --workspace --all-targets -- -W clippy::too_many_lines
  -W clippy::cognitive_complexity -W clippy::excessive_nesting
  -W clippy::items_after_statements -D warnings`.
- At the end of every task, after verification, run `cargo clean` in the task's
  Rust workspace to remove compilation artifacts. Do not interrupt active builds
  or clean a shared target directory still used by another task.
- Remove temporary worktrees when the task is complete and their results are
  preserved. Archive app-managed worktrees with `archive_worktree`; preserve any
  needed ignored files first. Keep primary checkouts and worktrees still in use.

## Frontend (web/)

- After every change under `web/`, run `npm run format:check` from `web/`
  before considering the task done. If it flags a file, fix it with
  `npx prettier --write <file>` (not a full-repo `--write`) and re-run
  `format:check` to confirm it's clean.

## Rust code organization

Item order inside a file/module, top to bottom (clippy's default grouping):
`mod`/`pub mod` declarations → `use` imports → macros → `const`/`static` → types (`struct`/`enum`/`trait`/`type`), each immediately followed by its own `impl` blocks (inherent impl first, then trait impls) → functions.

- A type and its `impl` blocks stay together. Do not collect all types at the top and all
  `impl` blocks below them; a reader must see a struct's methods right under its fields.
  Types that only serve another type (private helper structs/enums) go after the type that
  uses them, again followed by their own impls. No lint enforces adjacency, review does.

- Function length, cognitive complexity, and nesting depth are capped by the
  thresholds in clippy.toml (set just above the worst existing code). They only
  ratchet down — if CI flags your function, split it instead of raising the
  threshold.
- Never insert a function above the file's constants or type definitions.
- Keep `pub` and private functions grouped. Do not drop a private helper into the
  middle of the pub API block, or a pub fn into a run of private helpers. Place
  new functions next to related functions within the correct group.
- `#[cfg(test)] mod tests` is always the LAST item in a file. CI enforces this
  (clippy `items_after_test_module` runs under `--all-targets -- -D warnings`).
- The module-level order above matches clippy's `arbitrary_source_item_ordering`
  lint with the `source-item-ordering = ["module"]` config in clippy.toml. The
  lint is opt-in (too much pre-existing debt to enable repo-wide); hold the code
  you add to this order even though nothing enforces it yet.
- Authorize multiple streams or objects through `openobserve_core::authz::list` (`authorize_objects`, `readable_streams`).
  Never loop per-object permission checks over a collection that grows with the org.

## Comments

STRICT, and enforced in review — a comment that breaks these is deleted, not
reworded:

- **Two lines, or none.** A comment is at most two lines. No longer comment
  blocks in code (the license header is the only exception). If the point
  needs more than two lines, it does not belong in a comment.
- **Only logical comments — explain WHY.** The single allowed reason to write a
  comment is to state a non-obvious constraint, invariant, or gotcha the code
  itself cannot express. If a comment is not explaining logic, do not write it;
  no comment is better than a filler one.
- **Banned outright** (remove on sight): styling/visual narration (layout,
  spacing, `px`, "matches the header height"), change/modification notes ("now
  we...", "changed to...", "was X"), and narration that restates what the code
  plainly does.
- `///` / JSDoc doc comments on public APIs: at most two lines, and only when
  the behaviour is non-obvious; never to restate the signature.

## Generated SQL

- Use `approx_distinct(x)`, not `count(DISTINCT x)`, which keeps a hash set per group
  and can OOM a high-cardinality `GROUP BY` (#17803). Use `count(*)` when rows are
  already distinct; keep `count(DISTINCT)` only where an exact number is required.

## PR conventions

- CI runs on a PR only while it carries the `ready-for-ci` label and is not a draft
  (no label or draft = nothing runs except `ci-gate`, and no red checks). Add the
  label when you want the run, not when you open the PR; clicking "Merge when
  ready" adds it automatically if it is missing. Which suites run is decided by
  path detection, never by a label. The merge queue only compiles and unit-tests the merged code, so the
  labelled PR run is the one that has to be green.
- PR titles starting with `feat:` require `Design at: #xxx` as the FIRST line
  of the description (enforced by `.github/workflows/feat-design-checker.yml`);
  `fix:`/`chore:`/`test:` PRs skip the check.
- `.github/workflows/sister-oss-gate-auto-rerun.yml` lists by name the workflows behind
  main's required checks. When you rename, add or split such a workflow, update that list.
