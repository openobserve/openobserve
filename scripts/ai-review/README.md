# AI Code Review (`scripts/ai-review`)

Automated PR review that posts a single consolidated comment on every pull request. Driven by
`.github/workflows/ai-code-review.yml` → `run-review.mjs`, using Claude Sonnet 5.5 (`anthropic-review/claude-sonnet-5-5`) with adaptive thinking via `opencode`, at `high` effort unless the `AI_REVIEW_EFFORT` variable says otherwise (see Effort below).

The posted comment is branded **OpenObserve Code Reviewer**. Branding is *cosmetic + identity
only* — it does not change what the reviewer finds or decides.

The visible comment never names the model or provider behind the review — the heading carries no
model label, and `redactProviderIdentity` in `src/comments.mjs` strips the provider/model ids and every
vendor/family word in them (`anthropic`, `claude`, `sonnet`) out of anything on its way to the PR (a model
naming itself, or an upstream error echoing the slug); file names such as `CLAUDE.md` are left alone.
Naming the model in this repo and in the Actions logs is fine; naming it in the comment is not.
The one exception is the hidden comment marker, which each workflow sets and the runner posts
verbatim (see below): this repo's `<!-- ai-code-review -->` is provider-neutral, while a workflow
whose marker still names the provider, such as o2-enterprise's older one, keeps that name in it.

## How it works (one paragraph)

On each PR the workflow fetches the diff, filters noise, picks a risk tier (`trivial` / `lite` /
`full` / `test-only` / `ci-only`), runs the tier's specialist agents (security, correctness, code-quality, performance,
documentation) in parallel — plus any *conditional* agent whose domain the diff touches (frontend,
qa, and release for migrations, `Cargo.toml`/`package.json`, `src/config/src/config/mod.rs`, `.github/`,
`deploy/` and Docker files) — and a coordinator consolidates their findings into one comment with
a decision. Correctness owns the PR's behaviour end to end (callers, sibling
paths, state, the tests that prove the change); every tier but `ci-only` runs it. Before the agents start, the
runner greps the PR tree for where each symbol the diff changes is used outside the diff, and for
other definitions of the same name (`src/impact.mjs`), and gives that map to every reviewer.
Security and correctness also get `openobserve-checklist.md`, the defect classes that recur in
this repo's fix history, each with a check to run against the diff. The comment PATCHes itself in place on re-review. If a reviewer
fails or times out, the runner (not the model) adds a line to the comment saying which area went
unreviewed.

Each reviewer runs as several cold passes: independent opencode sessions with no shared context,
so one pass's misses can be another's catches (backtesting on an earlier model showed one pass misses
findings two catch). The variable `AI_REVIEW_COLD_PASSES` sets the count (default `2`, clamped to
1–3; `src/passes.mjs`). The coordinator gets every pass's report labelled `<Reviewer>, pass N/M`
and keeps a finding raised by any pass, merging duplicates; the fallback comment unions the passes
and folds findings at the same file and nearby line when one title's words contain the other's (two P0/P1 findings fold only on the same title). An area counts as
reviewed when any of its passes finished, and the comment notes a lost pass. Each pass is billed,
so the review costs about M times one pass; reviewer spans carry `review.pass`.

### Risk tiers

`assessRiskTier` in `run-review.mjs` picks the tier. More than 50 files, or any path that looks
security-sensitive (`auth`, `token`, `secret`, `crypto`, `password`, `oauth`, `unsafe`, `acme`,
`cert`), is `full`. Otherwise a PR whose every file is test code (`tests/`, `test/`, `e2e/`,
`fixtures/`, `*.spec.*`, `*.test.*`, `*_test.rs`; `isTestOnlyPath` in `src/selection.mjs`) is
`test-only` and runs correctness and code-quality, whatever its size (qa joins when Playwright files change); a rename counts by both its source and
its destination, so code moved from `src/` into `tests/` is not test-only. A PR whose every file is CI
definition (`.github/workflows/**`, `.github/actions/**` or a top-level `.github/*.yml`;
`isCiOnlyPath`) is `ci-only` and runs security and release. Scripts, including this engine and the
two opencode configs, are code and take the size tiers below. Everything else is `trivial` (at most 10
lines), `lite` (at most 100 lines) or `full`. Conditional agents are added on top as before, and
`force_full` still forces `full`.

### Effort

`AI_REVIEW_EFFORT` (`low`, `medium`, `high`, `xhigh` or `max`, default `high`) sets the reviewers' effort, and
`AI_REVIEW_COORDINATOR_EFFORT` the coordinator's (default: the reviewers' value). The workflow
passes them as `REVIEW_MODEL_VARIANT` and `REVIEW_COORDINATOR_VARIANT`, and the matrix carries no
variant of its own, so the variables are the only source. Each value is a variant of
`claude-sonnet-5-5` in both opencode configs, which opencode sends as adaptive thinking plus
`"output_config": { "effort": "<value>" }`. A value that is not a declared variant stops the run
before it claims a pass or calls the model, and the comment's earlier verdict and `Auto-approved`
line give way to a 🔴 Low line saying the review did not run. Spans carry the effort in
`gen_ai.request.reasoning_effort`.

### PRs that are never reviewed

The workflow's `Skip PRs with nothing to review` step runs right after the engine checkout and
before anything is installed. It lists the PR's files (a rename lists its old path too) and the
author login, committer login and signature state of each commit, and runs `skip-check.mjs` (`nothingToReviewReason` in
`src/selection.mjs`). It skips nothing unless both listings match the PR's `changed_files` and
`commits` counts and stay under the endpoints' caps (3000 files, 250 commits; `listingComplete`),
since a listing cut short could hide a code file or a human commit. A PR is skipped, with nothing posted and no model called, when its author is
`dependabot[bot]` or `renovate[bot]` and every commit is authored by that same bot, committed by
it or by `web-flow` (how GitHub commits a bot's API-made commits) and carries a signature GitHub
verified, when every file is docs (`*.md` or `docs/**`, but not markdown under `scripts/ai-review/` or
`.github/`, nor any instruction loader the sanitizer strips, at any depth and in any case: `AGENTS.md`, `CLAUDE.md`,
`CONTEXT.md` or a file under `.claude/`, `.agents/` or `.opencode/`; `isLoaderPath` in `src/sanitize.mjs`), or when every file is one the
translation workflow commits (`web/src/locales/languages/*.json` other than `en-US.json`, which a
person writes, and `scripts/translations/.translation_state.json`). Every other bot or App author
is reviewed, and so is a dependency-bot PR someone else pushed to. A manual dispatch always
reviews, and so does a run where the file or commit listing, or `skip-check.mjs` itself, fails.

The coordinator also lists the findings it kept in a hidden JSON block, which the runner strips
from the comment. Kept P0, P1 and P2 findings whose `file:line` is an added or context line of the
diff are posted as one `COMMENT` review with inline threads (at most 10, never approve or request
changes). Each thread carries a hidden fingerprint of file and title, so a re-run skips findings
already posted by `REVIEW_BOT_LOGIN`. A failed inline post only logs a warning. The threads are
off by default; set the variable `AI_REVIEW_INLINE` to `true` to turn them on.

Findings are graded `p0` to `p3`. P0 (blocker) and P1 (major concern) both give the decision `blocked`; P2 and P3
do not block, and only those give `approved_with_comments`; no findings gives `approved`. A review
keeps at most 3 P2 and 2 P3 findings: the coordinator is told to drop the rest, and the runner
enforces the cap itself only in the fallback comment it renders when the coordinator fails. Legacy
severity words from a reviewer are mapped in `src/severity.mjs`. The review stays advisory: the check does not go red on a blocker.

Every new commit gets one review, and the last reviewed commit is not reviewed again. Only the
latest review is recorded, so a force-push back to an older reviewed head is reviewed again. A
finished review records what it covered in a hidden `o2-review-sha` tag (the head SHA, plus the paired head in a
paired review, so a new commit on either side is new) and shows it in a visible `Reviewed commit`
line with the review number. A run whose head matches the tag skips before any model call, which
covers a queued run, a re-label and the paired dispatch from openobserve (o2-enterprise does not
set `REVIEW_MANUAL_RUN`); a manual dispatch here, `force_full` or `ignore_pass_limit` reviews it again. The tag is only written when it is true: the diff the reviewers read is rebuilt locally
from `MERGE_BASE_SHA` and `HEAD_SHA` (both sides of a paired review), because the API serves the
branch as it is now. If that cannot be done, or no reviewer finished (each one failed or returned
nothing parseable), the run writes no tag and names no commit, so that commit can be reviewed again.
A run where no reviewer finished also reports `Not reviewed` and fails the check.

A stamped review that was complete (every reviewer pass finished without a failure, timeout or
wrap-up, and the coordinator merged them without falling back; `reviewComplete` in
`src/passes.mjs`) also records a fingerprint of the unfiltered diff, in a hidden
`o2-review-diff` tag (`diffFingerprint` in `src/pr-diff.mjs`: a SHA-256 of the diff with blob ids
and hunk line numbers removed but each hunk's function context kept, so the same lines changed in another function differ, while a rebase or a merge from main that leaves the PR's own changed
and context lines alone keeps it). Lockfiles, assets and generated files the reviewers never see are
in it, so adding one reviews again instead of carrying the old merge confidence over. Equal text proves
the same change only where it sits once in the base, so both the write and the skip also need every
hunk's old lines (context and removed lines) to occur exactly once in its base file (`hunksLocatable`);
an edit to one of two identical blocks, or a base file that cannot be read, reviews. When a new head's pinned diff has the same fingerprint, the run
skips with `unchanged_diff` before any model call: it uses no pass, keeps the review and its merge
confidence, and moves the `o2-review-sha` tag to the new head; the `Reviewed commit` line keeps the
commit the findings' line numbers refer to. Binary files keep their blob ids and trailing spaces count, so
both still change the fingerprint. The
check runs ahead of the review cap, so such a push is skipped, not refused, after the cap. A manual
dispatch (`REVIEW_MANUAL_RUN`), `force_full` or `ignore_pass_limit` always reviews, and so does a
diff that is not pinned to the head. In `approve` mode the skip still dismisses the earlier
approval, and the kept review's `Auto-approved` line becomes `Needs human review`, because a
skip does not rerun the approval gate's checks. A partial review records no fingerprint, so the next push
reviews again even when its diff is the same.

There is no cap on reviews per PR unless the variable `AI_REVIEW_MAX_PASSES` is a positive integer;
unset, empty, `0` or an invalid value means no cap. Reviews are counted either way, in a hidden
`o2-review-pass` tag written before the reviewers start, so a run stopped by removing the label or
by a draft conversion still counts. A run in which no reviewer finished gives its pass back. A
hand-started review (`REVIEW_MANUAL_RUN`, `force_full` or `ignore_pass_limit`) is also counted in a
hidden `o2-review-manual:<count>[:<key>]` tag, and the cap counts only the others. Once one is
counted, the footer reads `review 4 · 3 of 3 automatic · 1 manual`, the limit note adds the manual
count and the commit the latest one reviewed, and the trace carries `review.manual_passes` and
`review.manual_run`. The paired pointer and the "key not set" notice keep both tags.
When a cap is set and reached, later
pushes skip before any model call and the limit note on the comment names the commit that was
reviewed and the one that was not. If the bot's comments cannot be read (no reviewer app token, or
the list call fails) the run fails instead of reviewing, since neither the reviewed commit nor the
count can be checked.

A push does not cancel a review in progress: the paid run finishes and only the newest push waits
in the concurrency queue. To review a commit again, dispatch the workflow (a plain dispatch or
`force_full` bypasses the dedupe only; `ignore_pass_limit` bypasses both the dedupe and the cap; the
two inputs are forwarded to a paired o2-enterprise review), or delete the review comment to reset the count.

The comment marker is matched as a pattern, so a retired provider leg's comment is adopted and
rewritten in place, including older comments whose marker was redacted to
`<!-- ai-code-review-[redacted] -->`. The marker is added after redaction, so it survives verbatim
even when it names the provider.

## Merge confidence

The comment carries one line right after the decision callout, for example
`**Merge confidence: 🟢 High** — no blockers; all reviewers finished; tests changed`. The runner
computes it from facts in `src/confidence.mjs`; the model cannot write it, and any such line in its
output is stripped. It is advisory evidence, not a guarantee: reviewers sample the code.

| Level | When (the lowest that applies wins, every cause is listed) |
|-------|---------------------------------------------------------------|
| 🔴 Low | Any P0 or P1; the kept findings could not be counted; the Security or Correctness reviewer did not finish; no reviewer finished or ran |
| 🟡 Medium | Any other reviewer did not finish; the coordinator failed, so findings are un-judged; any P2; production code changed with no test changed |
| 🟢 High | Otherwise. P3 findings alone do not lower it |

Production means `src/`, `web/src/` and the enterprise `o2_*/src/` trees, outside test paths. Tests
mean `tests/`, `test/`, `__tests__/`, `*.spec.*`, `*.test.*`, and Rust files that add `#[test]`,
`#[tokio::test]` or `#[cfg(test)]`. Both are read from the unfiltered diff, so a production file
the noise filter hides from reviewers still counts. A paired review counts both repos. When a cap is set and a push
is skipped at it, the line turns to 🔴 Low and names the unreviewed commit, until a full review
replaces it.
While a run reviews a new commit, the line reads `**Merge confidence: 🟡 Reviewing**` and names that
commit, so an earlier level never stands for it; the final review replaces the line, and a cancelled
run leaves it in place. The level it replaced is kept in a hidden `o2-review-held` tag: if the head
later returns to the reviewed commit, the skip restores that level, at no pass and with no model
call, while the gate's line stays off because its approval was dismissed. The level is the trace attribute `review.merge_confidence` and `merge_confidence` in the findings
artifact.

## Auto-approve for small PRs

Small, low-risk PRs can skip the human reviewer. The PR title, body, diff and file names are
untrusted input to a model that can be prompt-injected, so the model's verdict alone can never
approve: `src/auto-approve.mjs` checks every condition in code, and any failure, or any fact it could
not read, means a human reviews. The bot never merges; it has no Contents write.

All of these are required:

1. The reviewers ran under the read-only `default` config. Under `ci-full` they have a shell while
   the parent process holds the app token, so `approve` is ineligible with "reviewers can run
   commands". `shadow` records that reason too, plus `eligible_ignoring_config`, so the data stays
   useful while the workflow sets `ci-full`.
2. The raw diff has at most 100 changed lines and 5 files, with no binary file, mode change, symlink,
   submodule, file path that cannot be read, or rename/copy whose header shows no file mode (an
   unchanged rename does not say whether it moved a symlink or submodule). The diff is rebuilt locally from `MERGE_BASE_SHA` and
   `HEAD_SHA` in `./pr` before any reviewer starts, and the reviewers and every size condition use
   that pinned diff. If it cannot be built the review carries on with the API diff and the run is
   ineligible.
3. Every raw file was reviewed: no filtered file, no truncation, and the diff agrees with the PR's
   `changed_files`, `additions` and `deletions`.
4. No path, old or new, matches `SENSITIVE_PATHS`.
5. Merge confidence is High, no reviewer reported a finding and none was kept, the findings were
   counted (one inline block, every entry with a title and a known severity), the coordinator did not fall back, and the decision callout of the sanitized text, the one that gets posted, is an approval.
6. The Security and Correctness reviewers ran and finished, as did every other selected reviewer,
   and each one that ran saw the whole filtered diff. Finished means the output parsed into findings
   or held a complete `<no-issues>` element, inside a `<findings>` report that is not in a code span or an HTML comment, with no `<finding>` or `<findings>` left open and no
   `<finding>` block left unread; empty, free-form or cut-off text does not count, even after an earlier
   finding parsed, and also keeps confidence below High. A PR within the size limit is forced to the `full` tier with `fileFocus` bypassed whenever
   the mode is not `off`; agents that require focus may still opt out when no file is in their domain.
7. It is not a paired review, and the workflow proved that: only its "no open PR on this branch"
   path sets `REVIEW_PAIR_CLEAR`. A failed lookup, a missing token, a failed dispatch or
   `ignore_paired` leaves it unset, which is ineligible.
8. The author is not a bot and is an `OWNER`, `MEMBER` or `COLLABORATOR`.
9. The title, body, file paths and added lines hit no injection tripwire (phrases aimed at the
   reviewers, review markers, invisible Unicode), matched after NFKC, lowercasing and whitespace
   folding, with a letters-only pass for spaced-out phrases. Added lines and file paths must be
   printable ASCII or tab; the title and body may carry emoji but no Cyrillic or Greek letters. A hit
   disqualifies without proving intent, and the reason never echoes the text. The title and body
   checked are the exact ones given to the reviewers, and the PR re-read at the end must still match
   them: an edit after the review started is ineligible, even one that removes a hit.
10. There is no `no-auto-approve` label and no outstanding `CHANGES_REQUESTED` review.
11. Re-read right before deciding, the PR head still equals the reviewed commit, the PR is open and
    not a draft, and its base branch is `main`.

The mode comes from `AI_REVIEW_AUTO_APPROVE`, passed as `REVIEW_AUTO_APPROVE`:

| Mode | Effect |
|------|--------|
| `off` | The engine default, and what any unknown value means. No reads, no writes. |
| `shadow` | The workflow default. Decides and records `auto_approve` in the findings artifact and `review.auto_approve.*` on the trace. Nothing shows on the PR and nothing is written. |
| `approve` | Submits an `APPROVE` review pinned to the head commit, and adds `**Auto-approved**` or `**Needs human review** — <reasons>` under the confidence line. Never requests changes. |

In `approve` mode every run for a new commit first dismisses the bot's earlier approvals, before any
reviewer starts, so an approval never survives a later push. A failed dismissal is a warning and
makes the run ineligible. A failed approval is a warning and never fails the job.

### Before turning on approve

0. Restrict the `ai-review` environment to `main` in both repos. It has no branch policy today, so a
   workflow added on any branch can read its secrets.
1. Run the reviewers on the read-only config: set `REVIEW_OPENCODE_CONFIG` to `default` in the
   workflow. Until then every run is ineligible, whatever the variable says.
2. Turn on "dismiss stale approvals on push" in `main`'s ruleset. The engine dismisses its own
   approvals only when it runs, and no engine run happens on a paired deferral, a disabled workflow
   or a setup failure.
3. Confirm an approval from the app satisfies the required review on `main`; that depends on the
   ruleset. CI must still pass either way.
4. Leave `shadow` on and grade the artifact's decisions against what humans did. Use
   `eligible_ignoring_config` while the workflow is still on `ci-full`.

Usage of failed and retried attempts is added to the call's span, so a timed-out agent still shows
what it was billed. Every reviewer's parsed findings and the
coordinator's kept list are also uploaded as the `ai-review-findings-*` artifact (7 days,
scrubbed like the comment). Full engine details live in the code;
the rest of this README covers **trusted execution, setup, activation, and rollback**.

The v2 redesign (inline findings, a verifier, a human gate) is specified in
`openobserve/designs` → `meta/process-improvements/ai-code-review-v2/DESIGN.md`; this directory
currently holds its P0 hardening.

## Trusted execution

A PR must never be able to run code next to the review secrets or weaken its own review.

| Layer | What it does |
|-------|--------------|
| `pull_request_target` | The workflow file and the engine always come from `main`. A PR's edits to `scripts/ai-review/**`, `opencode.jsonc`, `opencode.ci.jsonc` or the workflow take effect only after merge. |
| Two checkouts | `./engine` = `main` (sparse: this directory, the opencode configs, `.agents/rules`, the ui-architect and eslint skill references). `./pr` = the PR head SHA, data only: no `npm`, no build, no hooks; `persist-credentials: false`. |
| `src/sanitize.mjs` | Before opencode starts, deletes from `./pr` every symlink and, at any depth, `AGENTS.md`, `CLAUDE.md`, `CONTEXT.md`, `opencode.json[c]`, `.opencode/`, `.claude/`, `.agents/`, then fails the job if any remain. Copies the base-branch skill references to `./pr/.o2-review-context/skills/`, which the prompts read. The base-branch `AGENTS.md` and `web/AGENTS.md`, or `CLAUDE.md` where a directory has no `AGENTS.md`, and the `.agents/rules/*.md` files `AGENTS.md` points to (listed by the workflow in `REVIEW_RULES_FILES`, one path per line; without it, the engine's `AGENTS.md` and `.agents/rules/*.md`) go into every reviewer's system prompt instead, so the repo rules still apply without the PR being able to edit them. |
| `src/opencode.mjs` env allowlist | `opencode serve` runs in `./pr` with only `PATH`, a fresh temp `HOME`/XDG dirs, `OPENCODE_CONFIG` (this repo's `opencode.jsonc` or `opencode.ci.jsonc` from `./engine`), the `OPENCODE_*` disable flags, a random server password and the one provider key. No `GH_*`, `GITHUB_*`, `ACTIONS_*`, `RUNNER_*` or `O2_*` variables. |
| Config selection | `REVIEW_OPENCODE_CONFIG` = `default` (`opencode.jsonc`) or `ci-full` (`opencode.ci.jsonc`); any other value stops the run. The workflow sets `ci-full`, which keeps `approve` ineligible (see Auto-approve). |
| `opencode.jsonc` permissions | Each `ai-review-*` agent: deny `*`, then allow `read`, `glob`, `grep`; `external_directory` denied. A `provider.use` policy allows only `anthropic-review`. LSP, formatters, snapshots and sharing are off. |
| `opencode.ci.jsonc` permissions | Same provider, model, variants and agents. Each agent allows `*` (read, glob, grep, edit, write run with no prompt), then denies `webfetch`, `websearch`, `subagent`, `question` (which would wait on an answer nobody in CI gives), `execute` (opencode 2.2.0's Code Mode: it runs JavaScript with `fetch`, so it would reach the network past the `webfetch` deny) and `skill` (reviewers read the skill copies with `read`). `shell` is kept to an allowlist: `git diff`, `git log`, `git show`, `git blame`, `git ls-files`, `git status` (each also after `git --no-pager`), `git rev-parse`, `git merge-base`, `git cat-file -p`/`-t`/`-s`, `rg`, `grep`, `cat`, `ls`, `head`, `tail`, `find`, `sed -n` and `wc`. Later deny rules refuse `find` with `-exec`, `-execdir`, `-ok`, `-okdir`, `-delete`, `-fprint`, `-fprint0`, `-fprintf` or `-fls` as a separate word; `tail -f`, `-F` and `--follow`; any absolute path, `../` path, `=/` argument or `environ` in `cat`, `head`, `tail`, `grep`, `rg`, `sed` and `wc` (so `/proc/*/environ` and `/dev/*` are not read through them); and any command containing `>` (an output redirect). `git grep` is not allowed (its `-O` runs a pager command). opencode checks every command in a pipeline, `&&` or `;` chain and inside `$(...)` or backticks, so the command runs only when every part is allowed, and a denied command fails outright, without a prompt. The allowlist stops builds, installs and long exploration. It is not a sandbox: `rg --pre` or a GNU `sed` `e` command can still run a program, a glob or a relative path inside the checkout is not inspected, and edit/write stay allowed in the disposable checkout. The PR checkout is untrusted input, and the provider key is in the opencode process environment, so a command that gets past these rules can read it. |
| Startup self-check | Refuses to review if any agent is missing, any non-built-in plugin or MCP server loaded, or a granted tool's plugin is not active. Under `default` it also refuses any agent that resolves to allow a tool other than `read`/`glob`/`grep` or any outside directory; under `ci-full` it refuses an agent that does not allow read, glob, grep, edit and write without asking, that leaves webfetch, websearch, subagent, question, execute or skill enabled, or whose shell is denied or not restricted to an allowlist. Permission prompts are rejected under `default` and approved once under `ci-full`. |
| `src/comments.mjs` | The previous review is only ever a marker comment by the reviewer app (`REVIEW_BOT_LOGIN` = `<app-slug>[bot]`), read across every page; anyone else's comment carrying the marker is never fed to the reviewers or edited. When the app token cannot be minted the review posts as `github-actions[bot]`, which any same-repo PR workflow can also post as, so that run uses no previous review and posts a fresh comment. |
| `src/scrub.mjs` | Before posting: redacts values of secret-named env vars and token-shaped strings (inside code too), breaks forged `<!-- o2-review` markers, and neutralises `@mentions` outside code. |

Sanitize is load-bearing, not belt and braces: opencode 1.18.x imported plugins from a project
`.opencode/plugin(s)/` directory at prompt time even with `OPENCODE_DISABLE_PROJECT_CONFIG` set.
2.2.0 no longer does in our tests, but 2.x dropped `OPENCODE_PURE` and the plugin and skill flags,
so nothing pins that. `test/integration/opencode-sandbox.test.mjs` plants every loader and proves
the combination holds.

Fork PRs are skipped (they would need the on-request review of v2). Diffs over the API limit are
rebuilt locally from the merge base, which the workflow fetches into `./pr`; the local diff
ignores the PR's `.gitattributes` (`--no-ext-diff --no-textconv --text`).

### opencode transport and pin

The engine targets the opencode 2.x API under `/api`. It never makes a request that waits for an
agent run: it creates a session bound to the agent, model and variant, puts the system prompt in a
session instruction entry, sends `POST /api/session/:id/prompt` (which returns once the prompt is
admitted), follows `session.execution.succeeded` / `failed` / `interrupted` on `/api/event` (with a
poll for the session's idle record as a safety net), then reads the last assistant message. A
blocking request that waits for the run dies at undici's 300 s `headersTimeout` ("fetch failed").
A timed-out agent is interrupted server-side; transient provider errors are retried at most twice,
each in a fresh session.

A wrap-up keeps a long session's findings instead of discarding them at the 20-minute timeout. A
reviewer still running 3 minutes before its timeout is interrupted, and once opencode confirms the
interrupt the same session gets one more prompt asking for its verified findings in the required
format with no further tools. The interrupt keeps the steps already run, so the answer comes from
what the agent read, mostly from cache. If the interrupt is not confirmed, or the answer does not
arrive in time, the session ends as a timeout, as before; a run that finished on its own just
before the interrupt keeps its own answer. No agent sets opencode's `steps` cap: on 2.2.0 the capped
turn ends the request on an assistant message (its "maximum steps reached" text), a prefill the
model rejects with a 400 when thinking is on; `test/integration/opencode-sandbox.test.mjs` pins
that. Reviewer
spans carry `review.wrapped_up`. A wrapped-up answer counts as findings but not as a finished
reviewer, so an area with no uninterrupted pass lowers merge confidence like an unfinished one and
blocks auto-approval. Sessions shorter than 6 minutes, and the coordinator, get no
wrap-up.

The binary is pinned in `opencode-pin.env` and installed by `install-opencode.sh`, which verifies
the release asset's SHA-256: `OPENCODE_SHA256` for `opencode-linux-x64.tar.gz`, and
`OPENCODE_SHA256_ARM64` for `opencode-linux-arm64.tar.gz`, which the installer takes on Linux
aarch64 (the o2o containers on Apple silicon). Bump all three lines together, to a release at least
14 days old (waived once, for 2.2.0).

## Setup: the `ai-review` environment (admin, one-time)

The review job runs in the GitHub environment `ai-review` with `deployment: false` (no deployment
records on PRs). Create it under *Settings → Environments* with **Deployment branches: selected
branches → `main`**, in both repos, then:

- Move `OO_REVIEWER_APP_PRIVATE_KEY` into it and delete the repo-level copy (only this workflow
  uses it).
- The model keys are the `*_ANT_REVIEW_KEY` secrets in this environment (see API keys below); the
  workflow passes the chosen one to opencode as `ANTHROPIC_REVIEW_API_KEY` (a name no bundled
  opencode provider reads). Held at repo or org level, any same-repo PR can add a workflow that
  reads them, so keeping them in this environment is the stronger setup.
- The `deepseek-review` provider stays defined in both opencode configs: switching back means
  allowing it in `policies`, pointing `model` and the agents at it, and restoring the matrix leg and
  its key in the workflow.
- Rotate `O2_TRACE_*` to an ingest-only credential; they stay at repo level because other AI
  workflows export to the same stream.
- Give the reviewer app *Actions: write* and *Pull requests: read* on o2-enterprise and
  *Pull requests: write* on openobserve (it already has this), installed on both repos, for paired PRs (below). A new
  permission waits for an org owner to accept it on the installation; until then the token cannot
  be minted and paired OSS PRs are reviewed on their own as well.

Without a working `*_ANT_REVIEW_KEY` the job posts a "not reviewed: key not set" comment. If the `ai-review`
environment does not exist, GitHub creates it on the first run with no branch restriction, so
create it with the `main` policy before merging. Set the **organization** variable `AI_REVIEW_ENABLED` to `false`
to stop every review run in both repos (the job never starts, so no secret is read); unset or any
other value runs. Set it on one repo only and paired OSS PRs still defer to an ENT review that
never runs.

### API keys

- Add a key as a secret named `<NAME>_ANT_REVIEW_KEY` (for example `HARSH_ANT_REVIEW_KEY`), then
  list it in the `Select review API key` step's `env:`. Names are listed one by one so no step needs `toJSON(secrets)`.
- No API reports a key's remaining credit, so `select-key.mjs` probes every key on every run with a
  1-token request, starting at `GITHUB_RUN_ID % count` (keys sorted by name) to spread the load. The
  first key that answers 200 is exported, masked, as `ANTHROPIC_REVIEW_API_KEY`; logs name the secret only.
- An out-of-credit or spend-capped key is skipped but stays in the pool, so it rejoins once topped
  up. Revoked keys (401/403) are skipped too. If only rate-limited or unavailable keys answer, the
  first of them is used. A key that runs dry mid-review is not rescued; a rerun picks another.
- Only the `Select review API key` step receives the key secrets, and it runs the engine checked out
  from the base branch, never PR code.

## Paired o2-enterprise PRs

A change that spans both repos uses the same branch name in each. Those changes are reviewed once,
in o2-enterprise:

- **OSS side.** When the PR's branch has an open same-named o2-enterprise PR, this workflow does
  not review. If that PR is out of draft and labelled `ready-for-ci`, it dispatches the
  o2-enterprise review; otherwise it waits for that PR to become ready, so a draft ENT PR never
  gets a paid run through its OSS twin. Either way it replaces this PR's review comment with a
  pointer (`post-paired-pointer.sh`, which replaces the same comment the runner would: the reviewer
  app's newest comment carrying any review marker). This uses a reviewer-app token scoped to o2-enterprise
  (Pull requests read, Actions write); if it cannot be minted or the lookup fails, the OSS review
  runs as usual, even when the PR still carries an older pointer. If the dispatch fails, the OSS review runs. To force an OSS review anyway, dispatch this workflow with `ignore_paired`.
- **ENT side.** The o2-enterprise workflow checks out this engine pinned by commit SHA, finds the
  open same-named OSS PR, checks it out to `./pr/openobserve`, and reviews both diffs in one run.
  OSS files appear with an `openobserve/` prefix in the review, and the OSS `AGENTS.md`,
  `.agents/rules/*.md` and `web/AGENTS.md` at the pinned commit join the rules. After a paired review it updates the OSS
  PR's pointer as the reviewer app, so the pointer is right even when the ENT PR was opened second.
- **Windows.** If the ENT PR closes, the OSS pointer stays until the next OSS push, which reviews
  the OSS PR on its own and replaces the pointer. If a paired ENT run fails, the failure shows on
  the ENT PR, not the OSS one.

## The Frontend UI Reviewer

`frontend` is one of the **conditional** agents (see `qa` below): it is appended to whatever the
tier selected whenever the diff touches `web/src` (excluding specs), so a 6-line UI change still
gets reviewed even at the `trivial` tier. `requiresFocus: true` is the other half of that contract — the generic focus filter
falls back to the *full* diff when an agent matches no files, which would otherwise have the
frontend reviewer opining on Rust; with the flag set it skips the PR entirely instead.

Its remit is deliberately narrow: **only the half of `.agents/skills/ui-architect/` that no lint
rule or check script can see** — structure (`OPageHeader`/`OPageLayout`/`OTable` vs hand-rolled
markup), cross-file consistency (a `sortable` column vs the Rust handler's sort keys; route ↔ nav
entry ↔ rail gate agreement; a token in `:root` but not `dark.css`), values that are well-formed
but wrong (`text-[0.8125rem]`, a `parseInt`-read px converted to rem), and i18n *semantics*
(`raw()` on real copy, a catalogue key for `Kafka`). Everything `local/no-hardcoded-px`,
`lint:design:strict`, stylelint or `type-check:app` already fails the build on is explicitly
out of scope — see the "What NOT to Flag" table in `agents/frontend.md`.

## The QA / Test Reviewer

`qa` is a conditional agent on the same contract as `frontend`, appended whenever the diff touches
the Playwright E2E test code under `tests/ui-testing/` — a spec or helper under `playwright-tests/`,
a page object under `pages/`, a util under `utils/` (`.js`/`.ts`), or a `playwright*.config`. Committed app fixtures
(`fixtures/**`) and the other suites under `tests/` are deliberately excluded, so the agent never
applies POM/selector rules to sample application code. It is
a **static** review of the *tests themselves* — it never runs them, so a green CI run clears none of
its findings. It folds in the Council's Sentinel rules (POM compliance incl. selectors inside
`expect(...)`, `testLogger` not `console.log`, real assertions — no `expect(true).toBe(true)`,
awaited async, no hardcoded creds) plus the Test Inspector's highest-value check: **`data-test` ↔
component selector cross-validation** (grep each added selector across `web/src` and flag any the
test relies on that no component renders — the "19 broken selectors, 14/14 green" failure mode).
Actually executing the suite stays with `playwright.yml`; this agent only reads.

Adding another conditional agent: define it in `AGENTS` (with `requiresFocus` if it is
domain-scoped), add a `{ agent, matches }` entry to `CONDITIONAL_AGENTS`, register
`ai-review-<key>` in `opencode.jsonc` with the same read-only tool policy and in `opencode.ci.jsonc` with the allow-all one, and add its glyph to
`CATEGORY_GLYPH` and to `agents/coordinator.md`.

## Identity: how the comment gets its author

The comment is posted with whatever token `run-review.mjs` sees as `GH_TOKEN`:

- **Branded** — a GitHub App installation token (comment authored by *OpenObserve Code Reviewer*
  with its avatar).
- **Fallback** — `github.token` (comment authored by `github-actions[bot]`).

The workflow mints the App token via `actions/create-github-app-token`, **gated on the
`OO_REVIEWER_APP_ID` repo/org variable**:

```yaml
- id: app_token
  if: env.REVIEW_RUN == 'true' && vars.OO_REVIEWER_APP_ID != ''
  continue-on-error: true          # never breaks CI if minting fails
  uses: actions/create-github-app-token@<pinned-sha>  # v3.2.0
  with:
    app-id: ${{ vars.OO_REVIEWER_APP_ID }}
    private-key: ${{ secrets.OO_REVIEWER_APP_PRIVATE_KEY }}
# ...
  env:
    GH_TOKEN: ${{ steps.app_token.outputs.token || github.token }}
```

This is **fail-safe at every stage**:
| Situation | What happens |
|-----------|--------------|
| Variable unset | Token step skipped → posts as `github-actions[bot]` |
| Variable set, App not installed / key wrong | Mint fails, `continue-on-error` → empty token → `\|\| github.token` → posts as `github-actions[bot]` |
| Variable set, App installed | Mint succeeds → posts as **OpenObserve Code Reviewer** |

## Provisioning the GitHub App (one-time)

1. **Create** a GitHub App (org-owned preferred; personal works but must be set to
   *Any account* to install on org repos). Name: `OpenObserve Code Reviewer`; upload the brand
   logo as the avatar; **uncheck Webhook → Active** (no server, no events).
2. **Permissions (minimum):** Pull requests **Read & write**, Contents **Read-only**, Metadata
   **Read-only**. **Do NOT grant Contents write** — the review agents never see this token, and it
   must not be write-capable.
3. **Install** the App on `openobserve` and `o2-enterprise`.
4. **Generate a private key** (`.pem`) and note the numeric **App ID**.
5. **Set on both repos** (or at org level), under *Settings → Secrets and variables → Actions*:
   - Variable `OO_REVIEWER_APP_ID` = the App ID (this is the on/off gate).
   - Secret `OO_REVIEWER_APP_PRIVATE_KEY` = full contents of the `.pem`.

Via CLI:
```bash
gh variable set OO_REVIEWER_APP_ID --body "<APP_ID>"        --repo openobserve/openobserve
gh secret   set OO_REVIEWER_APP_PRIVATE_KEY < <key.pem>     --repo openobserve/openobserve
gh variable set OO_REVIEWER_APP_ID --body "<APP_ID>"        --repo openobserve/o2-enterprise
gh secret   set OO_REVIEWER_APP_PRIVATE_KEY < <key.pem>     --repo openobserve/o2-enterprise
```

## Rollback

Delete the `OO_REVIEWER_APP_ID` variable on the repo(s). The next review instantly reverts to
`github-actions[bot]`. No code change, no revert needed.

## Skipping a review

There is no text skip marker any more: `[skip ci]`, `[skip review]` and `break glass` used to
disable the review for anyone who could comment, including the model quoting them. The review
runs only on non-draft PRs labelled `ready-for-ci`, and it is advisory. Removing the label or
converting the PR to draft cancels a review in progress. An audited
`/review skip` command arrives with v2 (WP-14).

## Dry runs and cost experiments

Everything here is for measuring what a review costs and finds; none of it changes a review that
sets none of these variables. `run-review.mjs` has a dry-run mode and four experiment arm flags;
`run-experiment.mjs` drives them over an OpenObserve dataset and reports to the Experiments UI. The
workflows are untouched, and nothing here runs in GitHub Actions.

### Dry run

`REVIEW_DRY_RUN=true` (exactly `true`) runs a whole review against two pinned commits and writes
nothing to GitHub: no comment create or patch, no pass tag, no inline review, no approval or
dismissal, no paired pointer, no failure notice. It does not look for a previous review, so the
dedupe, unchanged-diff and pass-limit skips never apply and every invocation reviews. It still
filters, tiers, selects reviewers and runs them and the coordinator, and keeps the empty-diff and
all-reviewers-failed handling (the first ends the run as `skipped`, the second as an error).

It refuses to start unless all of these hold, before any model or GitHub call:

- `PR_DIR` is an existing scratch directory, apart from the engine checkout, with no instruction
  file (`AGENTS.md`, `CLAUDE.md`, `.opencode`, ...) or credential file (`.netrc`, `.npmrc`,
  `.git-credentials`, `.env`) in any ancestor directory, since opencode reads ancestors.
- `PR_DIR` (and the paired directory inside it, if any) is the root of its own git checkout, at
  exactly the pinned head, whole (no sparse checkout, skip-worktree or assume-unchanged entry) and with no changed, untracked or git-ignored file (the paired directory is not counted
  as an extra file of the outer one). A checkout of another revision, or a dirty one, would be
  reviewed as if it were the pinned commit. Every git the engine starts in a dry run gets an
  environment of only `PATH`, `HOME`, `LC_ALL` and `GIT_TERMINAL_PROMPT`; `gh` gets only `PATH`,
  `HOME`, `GH_TOKEN`, `GH_HOST` and `GH_CONFIG_DIR`.
- `MERGE_BASE_SHA` and `HEAD_SHA` (and the paired side, if any) are full 40-character SHAs, and
  `PR_NUMBER` and `GITHUB_REPOSITORY` are well formed. The diff is the local diff of exactly those
  two commits; there is no live-diff fallback.
- `REVIEW_ARTIFACT_DIR` is an absolute path outside `PR_DIR`.
- The opencode config is the read-only one (`REVIEW_OPENCODE_CONFIG` unset or `default`).
- `O2_TRACE_STREAM`, if set, is not a production stream. Spans go to `ai_code_review_experiments`
  unless it names another.
- `REVIEW_PROVIDER_ID`, `REVIEW_MODEL_ID` and `REVIEW_API_KEY_ENV` name a registered provider and
  model, and that provider reads its key from that variable.

The tree goes through the same `sanitizePrTree` as CI before opencode starts. `gh` is only ever
asked for PR metadata (`pr view --json ...`, with the existing fallback if that fails); any other
`gh` command throws. The auto-approve gate is forced off. Logs, errors, trace strings and
artifacts pass the secret scrubber.

opencode serves a private copy of `opencode.jsonc` derived at start: the model defaults and the
provider policy are replaced by the one selected provider and every other provider is denied.
The copy lives in the fresh `HOME` and is removed with it; the shipped files and the production
config path do not change. Only the selected provider's key variable reaches opencode.

A dry run writes two files to `REVIEW_ARTIFACT_DIR`: `review-findings.json` (as in CI) and
`review-run-summary.json`, on every exit including errors and the overall timeout:
`trace_id`, `duration_ms`, `outcome`, `tier`, `agents` (after any fold), `kept_findings`,
`sessions[]` (`agent`, `pass`, `attempt`, `duration_ms`, `outcome`, `tokens`, `cost`) and `totals`.
Every attempt is its own session, so retried and failed attempts count. `tokens` is the session's
own total (opencode's session totals); when that read fails the session's usage is unknown, not the
last message's counts. It has `input`
(uncached), `output` (visible), `reasoning`, `cache_read` and `cache_write`. A count the provider
did not report is `null`, never `0`, and a total is only stated when every session reported it
(`totals.complete`). A session still running at the timeout is recorded as `interrupted` with
unknown usage. `REVIEW_TOKEN_PRICES` is JSON in USD per million tokens
(`{"input":3,"output":15,"cache_read":0.3,"cache_write":3.75}`; reasoning is priced as output);
a cost is computed only when every count and price it needs is known.

`REVIEW_EXPERIMENT_ID`, `REVIEW_EXPERIMENT_ARM`, `REVIEW_EXPERIMENT_ROW_ID` and
`REVIEW_EXPERIMENT_TRIAL` (zero-based) become `openobserve.experiment.{id,arm,row_id,trial_index}`
on every span.

### Experiment arms

Each flag is off unless exactly `true`. A, B and C also run outside a dry run (C refuses without B); E refuses to,
before any model or GitHub call. Nothing in the workflows sets C.

| Arm | Setting | What changes |
|---|---|---|
| baseline | none | Current behaviour. |
| A | `REVIEW_ARM_STAGGER` | The first reviewer pass runs alone. The pool is released on its first completed assistant response (opencode's `session.step.ended`, not the end of the session), when that pass fails or is skipped, or after 90 seconds. Nothing else is staggered. |
| B | A + `REVIEW_ARM_SHARED_PREFIX` | Every reviewer's system prompt is the same bytes (shared rules and repo rules). The agent prompt and checklist lead the user turn, outside the task's own character budget. The coordinator is unchanged. |
| C | B + `REVIEW_ARM_SHARED_CONTEXT` | The PR context, one common unfocused filtered diff and the impact map follow the trusted rules in the shared system prompt as `<untrusted_pr_data>` (closers escaped), so every reviewer after the first reads rules and PR data from the provider cache. The block gets the user-turn budget (`MAX_USER_PROMPT_CHARS`, the same limit the baseline task has) whatever the rules' length; description first, then the diff, then the map; truncation is marked and the closing marker is kept. `callOpencode` cuts the rules at 100,000 characters as before and appends the block uncut. Each reviewer's own focus stays in its user turn as a `<focus_files>` list (at most 500 paths) with a note to concentrate on them within its remit, so system and block are the same bytes for all; no list when the focus selects every file, none, or the run is a gate candidate. A diff cut in the block records no diff fingerprint. Frontend, QA and Release are still decided from the full diff. PR text sits in the system prompt (see the note below the table). |
| D | `REVIEW_MODEL_VARIANT=medium` | Plain configuration; the coordinator follows. |
| E | `REVIEW_ARM_FOLD` | Security folds into Correctness, Performance and Documentation into Code Quality, only where the host was selected (a CI-only PR keeps Security). The remits and file focus are combined, the checklist is written once, and each finding keeps the category of its own remit. |

The `ready-for-ci` label is the workflow's trigger policy for automatic runs, and a manual `workflow_dispatch`
on `main` bypasses it; the C flag itself checks no label, repository or author, so whoever sets it accepts PR text in the system prompt.
The `<focus_files>` list is also budgeted in characters (20,000, whole paths only) so that its omission count, closing tag and instruction always arrive.

With every flag off the prompts sent to the model are byte-identical to the unflagged runner
(`test/arms.test.mjs` compares them with the old templates).

### Providers

`opencode.jsonc` and `opencode.ci.jsonc` also register `openrouter-review` with model
`anthropic/claude-sonnet-5.5` (Anthropic Messages at `https://openrouter.ai/api/v1`, key in
`OPENROUTER_REVIEW_API_KEY`, the same five effort variants). The static policies still allow only
`anthropic-review`, so only a dry run's derived config can select it:
`REVIEW_PROVIDER_ID=openrouter-review REVIEW_MODEL_ID=anthropic/claude-sonnet-5.5 REVIEW_API_KEY_ENV=OPENROUTER_REVIEW_API_KEY`.
Every request to it carries `"provider": {"order": ["anthropic"], "allow_fallbacks": false}` (the
provider block's `body`): OpenRouter's sticky routing keys on the first system and first user message,
which differ per reviewer, so unpinned sessions can land on different upstreams with separate prompt caches.

### Cost experiments

`run-experiment.mjs` runs the engine as a dry run once per dataset row and trial and reports each
result to an SDK experiment. Run it in the o2o container (Node 24), never in a workflow:

```bash
OPENOBSERVE_URL=... OPENOBSERVE_ORG=... OPENOBSERVE_AUTH_TOKEN='Basic ...' OPENROUTER_REVIEW_API_KEY=... \
  node run-experiment.mjs --dataset ai-code-review-prs-v1 --arm b --trials 3 --tag cost-small
```

| Option | |
|---|---|
| `--dataset <name\|id>` | The dataset (required). |
| `--arm <baseline\|a\|b\|c\|d\|e>` | The arm (required). |
| `--trials <n>` | Trials per row, 1 to 50 (required). |
| `--tag <tag>` | Only rows carrying the tag; the same tag goes into the experiment's `datasetFilter.tags`. |
| `--rows <id,...>` | Only the rows with these dataset logical ids (for example `pr-16317,pr-16893`; each must exist in the snapshot); goes into `datasetFilter.logicalIds`. Not with `--tag`; a resume must pass the same ids. |
| `--resume <id>` | Continue an experiment. |
| `--row-gap-min <min>` | Cooldown between runs (default 6). |
| `--gap-scope all\|row` | The cooldown follows any run (default) or only a run of the same row. |
| `--plan` | Read only: print what would run (rows, slots, fingerprint, pricing, preflight) and start nothing. |

`OPENOBSERVE_AUTH_TOKEN` is sent verbatim as the `Authorization` header. It is the only
credential for the OpenObserve API; the trace exporter reuses it when it is a Basic credential
(or `O2_TRACE_AUTH` if set). The model key stays out of git and logs; the harness scrubs everything
it prints. Optionally `REVIEW_EXPERIMENT_GH_TOKEN` supplies a read-only GitHub token for the PR
metadata read (without it that read falls back); give it nothing that can write. The engine is
started with an allowlisted environment, so none of the harness's other variables reach it.

`REVIEW_COLD_PASSES` (set in the harness's environment; it passes it to every engine) must equal production's
repository variable `AI_REVIEW_COLD_PASSES`, which is `1` (since 2026-11-03, per production traces'
`review_cold_passes`); the engine's own default is `2`, so an experiment that leaves it unset runs twice the passes.

What it does, in order:

1. Pages `GET /datasets/{id}/rows` at one pinned `snapshotVersion` and keeps the tagged rows.
2. Checks the numeric score configs `ai_review_cache_write_tokens`, `ai_review_cache_read_tokens`,
   `ai_review_recall` and `ai_review_new_findings` exist (it never creates one) and stops if not.
3. For a new experiment, reads OpenRouter's public `/api/v1/models` price for the model, converts it
   to USD per million tokens and freezes it in the experiment's config; a resume reuses the frozen
   prices. It creates the experiment with `task: {type: "sdk", taskFingerprint, config}`, the pinned
   `datasetVersion`, `trialCount` and no scorers. The fingerprint hashes the engine commit, the arm
   and the effective model, effort and cold-pass count, so a resume under other code is refused. An
   engine with any changed, staged or untracked file under `scripts/ai-review`, `opencode*.jsonc`,
   `AGENTS.md` or the skill references `src/sanitize.mjs` copies into the review's tree is refused
   (commit it first), since the commit would not name the code that runs. Files marked assume-unchanged or
   skip-worktree under those paths are refused too (status hides their edits). Ignored files inside the
   skill-reference paths are refused, since `sanitize` copies the trees whole; ignored files elsewhere
   under `scripts/ai-review` (`node_modules`) are allowed.
4. Pages `/experiments/{id}/slots` and runs them trial by trial. Each row's repository and both full
   SHAs are validated, then fetched (public repositories, `git` from argument vectors with no config
   files, hooks, filters, submodules or credentials) into a fresh scratch checkout. The trusted
   engine reviews it under the harness's permissions (the read-only config, not `ci-full`). The
   row's `expectedOutput` and `metadata` are never given to the engine or put in its tree; the
   harness reads the expectation only after the engine exits, to score.
5. Posts `{records, scores}` for each slot to `/experiments/{id}/records`: the fingerprint, `ok`,
   `error` or `skipped`, the kept findings and outcome on `ok`, latency, tokens in (cache included)
   and out (reasoning included) when known, the estimated cost when known and the trace id, plus
   the four scores (`recall` and `new_findings` only where the row has an expectation; a count that
   is unknown is left out). A `null` expectation is scored on cost and tokens only; an empty one has
   recall 1.
6. Finalizes only after every part of every report was accepted. The first refused part stops the
   run, so no later review is paid for, and nothing is finalized.

Recall pairs kept and expected findings one to one so that as many pairs as possible form (a best
assignment, not first come first served), preferring the same title and then the nearer line. A pair
is the same file, lines within 5 (a line either side lacks is not held against it), and the same
normalized title or at least two shared content words covering at least half of the longer title.
Only findings that are eligible for each other are assigned, in groups that share an eligible pair,
so an empty side or a set with nothing eligible costs nothing. Every kept finding left unpaired is new.

Resuming (`--resume <id>`) takes the lock, then loads the experiment and checks its fingerprint,
dataset, trial count and tag (pass the `--tag` it was created with, or none). It plans from the
experiment's own pinned snapshot version and slots and does not read the dataset's current rows, so
retagging or editing the dataset in between changes nothing. It pages the experiment's results and skips every
slot that is already `ok` or `skipped`. An experiment in `failed` is retried through `/retry`
first, and only then are its failed slots done again; a slot that errored inside a still-running
experiment stays as it is, since the server refuses to replace it. Each slot's report is saved
before it is posted and kept until accepted, so a report the server could not take is replayed
without reviewing the slot again. An interrupted run (Ctrl-C) is never finalized.

Runs are serialized by a lock the operating system holds: a loopback TCP port derived from the real
path of the work directory, so a symlink to it is the same lock (a second run finds it taken and
stops, whatever the timing, and a run that dies at any point releases it at once). The lock closes
every connection made to it, so no client can keep a release waiting. A plan takes no lock. The
cooldown (default 6 minutes after any
run ended) survives across arms and resumes, because the provider's cache lives about five minutes
and a closer second run would read the first one's cache and look cheaper than production. A run
cut off before it ended still holds its cooldown. The work directory is
`REVIEW_EXPERIMENT_STATE_DIR` (default `<tmpdir>/o2-ai-review-experiments`); it holds
`cooldown.json` and the report outbox, and the harness refuses a directory that is, or is an
ancestor of, where review checkouts are made. Every git the harness runs gets the same minimal
environment, and the engine runs in its own process group, which is ended whole when a slot is
cancelled or the engine exits. The engine's stdin is a pipe only the harness holds (`REVIEW_EXIT_WITH_PARENT`):
the engine does no work until it reads one "go" byte, which the harness sends only after the group is recorded,
and if the harness dies, even by `kill -9`, the engine sees EOF (before or after "go") and ends its group, opencode included.
The harness keeps its SIGINT/SIGTERM handler until cleanup is done, so a repeated signal cannot skip it.
It records each engine's process-group id in `engine-group.json` in the work directory before that byte
and removes it once the group is gone; a group still there after the sweep stops the run, record kept. A harness killed outright leaves the record; the next
run takes the lock, counts the record's row (and the all-rows clock) as active from the moment it looks, and
stops naming the group if it is still alive, so no second review can start while the first one's tree is running.

opencode's own git probes (project detection) run inside the model process with the model key in
their environment: opencode needs the key, production has the same exposure, and the experiments run
under the read-only config, where the model has no shell to reach them.

Not verified: the OpenRouter endpoint's actual acceptance of the `x-api-key` header the Anthropic
provider sends, its cache breakpoints and its cache read/write accounting, and the experiment
endpoints on the introspection organisation. Arms A to C depend on the cache accounting being
right, so confirm it on a first small run before reading any cost comparison. No paid run was made
while this was built.

## Testing

```bash
npm ci --ignore-scripts
npm test                                   # unit tests
OPENCODE_BIN=/path/to/opencode npm run test:integration   # real pinned opencode + stub model
```

`.github/workflows/ai-review-tests.yml` runs both on PRs that touch the engine. Because the
review itself always runs `main`'s copy, a PR cannot exercise its own workflow or engine edits
end to end: validate those in a sandbox repo, or dispatch the workflow from `main` after merge.

The harness and the dry run have their own tests: `test/arms.test.mjs`, `test/experiment.test.mjs`
(a local fake OpenObserve and OpenRouter, local git remotes and a fake engine) and, with the real
binary, an end-to-end dry run in `test/integration/opencode-sandbox.test.mjs`.

## Notes

- `actions/create-github-app-token` is pinned to a full commit SHA (it receives the App's private
  key). Bump the pin deliberately after review — same discipline as the opencode pin.
- The App installation's granted permissions bound the token; keep the install at the minimum
  above so a mis-scoped install can't hand the reviewer a write-capable credential.
- o2-enterprise has no engine copy: its workflow checks out this directory at a pinned commit.

## Trace content and GenAI attributes

The review exports model instructions, input, and output to the configured OpenObserve trace
stream. These values can contain repository source and PR context, so access to that stream must
be restricted accordingly.

Model spans use the OpenTelemetry GenAI content attributes:

- `gen_ai.system_instructions`
- `gen_ai.input.messages`
- `gen_ai.output.messages`

Token counts come from the Opencode session totals, which cover every step of the run, with the
final assistant message as the fallback. Model, response ID, and finish reasons come from that
assistant message.
The engine sends no `gen_ai.usage.cost`: OpenObserve computes the cost from the token counts and its
model pricing table, so the configs carry no prices. Do not put content-length metadata below
`gen_ai.prompt.*`: OpenObserve recognizes that
prefix as legacy TraceLoop prompt content and would tokenize the metadata instead of the prompt.
