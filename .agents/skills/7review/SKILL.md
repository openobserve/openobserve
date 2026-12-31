---
name: 7review
description: Review a change, plan or document in seven sequential passes, fixing each pass's findings before the next starts — two self-reviews, a cold subagent review, two fresh Codex reviews, a Codex performance review and a Codex security review. A "5-pass review" stops after pass 5; a screencast gets two cold Codex passes only. Use when the user says "7review", "7-pass review", "seven pass review", "5-pass review", "run the passes", or "review this screencast".
---

# 7review

The passes run one after another. Each pass's findings are fixed (or rejected with a reason) before the
next pass starts, so every later pass reviews the fixed work.

| # | pass | who | looks for |
|---|---|---|---|
| 1 | Self-review 1 | this session | correctness, completeness and scope against the requirement |
| 2 | Self-review 2 | this session | what pass 1's fixes missed or broke |
| 3 | Cold subagent review | fresh subagent | everything, checked against the source |
| 4 | Codex review 1 | fresh `codex exec` | everything, from a different model and harness |
| 5 | Codex review 2 | fresh `codex exec` | whether earlier fixes held, and what is left |
| 6 | Performance review | fresh `codex exec` | performance problems at realistic OpenObserve scale |
| 7 | Security review | fresh `codex exec review` (code) or `codex exec` (plan/doc) | exploits that would work as deployed |

Modes: **7-pass** (default) runs all seven. **5-pass** stops after pass 5. **Screencast** runs only two
cold `codex exec` passes (see the end).

## Rules for every pass

- **Scope.** Each pass also cuts over-engineering and scope creep, and the pass report says what was cut.
- **Old issues and noise.** Passes 6 and 7 ignore pre-existing issues the change does not touch. Zero
  findings is a valid result for any pass; do not invent findings to fill a pass.
- **Cold means cold.** Passes 3–7 get the work, the requirement in the user's words and the repo. They
  never get this session's reasoning, design notes or opinion of the work. A subagent is a new agent,
  never a `fork`. Every Codex run is a new `--ephemeral` process, never `codex exec resume` or `fork`.
- **Verify before fixing.** Check every finding against the source. Fix the real ones and reject the
  wrong ones with a one-line reason. A finding that changes the requirement or the plan goes to the user.
- **Gates after code fixes.** After fixing code, rerun the repo gates from `AGENTS.md` (fmt, clippy,
  the affected tests) before starting the next pass.

## Setup

1. Pin down the target and write it as the brief every cold pass receives:
   ```
   ## The work
   Kind: code change | plan | document
   Requirement: <the requirement in the user's words, or the issue/spec it implements>
   Where: <repo path>; `git diff main...HEAD` plus uncommitted changes | <file path>
   ```
   For a paired openobserve + o2-enterprise change, list both worktree paths under `Where`.
2. Ledger, outside the repo: `L=~/.claude/7review/<repo>/<branch-slug>`; `mkdir -p "$L"`.
   Save the brief as `$L/brief.md`. Nothing from the ledger is committed.

## Passes 1–2: self-review

Read the whole diff or document again (`git diff main...HEAD`, `git status` for untracked files),
not from memory. Check it against the requirement:
- **Correctness:** every branch, error path and edge case; the claims in comments, docs and the PR text.
- **Completeness:** every part of the requirement is done; callers, tests and docs follow the change.
- **Scope:** nothing beyond the requirement; apply `.agents/engineering-guidelines.md` §2, `AGENTS.md` and the `.agents/rules/` files it lists for the work.

Fix the findings. Pass 2 then does the same full read again, with extra attention to the lines pass 1
changed.

## Pass 3: cold subagent review

Spawn a new `general-purpose` agent (not a fork). Its prompt is `prompts/cold-review.md` followed by
`$L/brief.md`, nothing else. Verify and fix what it returns.

## Codex passes 4–7

Run each in the background (they take minutes) and wait for the notification; never poll. `S` is this
skill's directory, `R` the repo root. Each run writes its final message to `$L/pass-N.md`.

```bash
# pass 4: cold review
cat "$S/prompts/cold-review.md" "$L/brief.md" | codex exec --ephemeral -s read-only -C "$R" -o "$L/pass-4.md" -

# pass 5: same prompt plus $L/fixed.md, headed "## Fixed in earlier passes", one line per finding and its fix from passes 1–4
cat "$S/prompts/cold-review.md" "$L/brief.md" "$L/fixed.md" | codex exec --ephemeral -s read-only -C "$R" -o "$L/pass-5.md" -

# pass 6: performance
cat "$S/prompts/performance.md" "$L/brief.md" | codex exec --ephemeral -s read-only -C "$R" -o "$L/pass-6.md" -

# pass 7, code change: codex's review mode (it has no -C, so cd first)
cat "$S/prompts/security.md" "$L/brief.md" | (cd "$R" && codex exec review --ephemeral -o "$L/pass-7.md" -)
# pass 7, plan or document
cat "$S/prompts/security.md" "$L/brief.md" | codex exec --ephemeral -s read-only -C "$R" -o "$L/pass-7.md" -
```

`codex exec review` refuses `--base` together with a custom prompt, so the brief's `Where:` line is what
tells it which diff to review. If `codex` is not on PATH or a run fails, stop and tell the user; do not
swap in a Claude reviewer for a Codex pass.

## Screencast mode

Two fresh `codex exec` runs, the findings of the first fixed before the second. The brief says what the
screencast must show and gives its script or captions. For a video, extract key frames
(`ffmpeg -i <video> -vf fps=1/3 "$L/frame-%03d.png"`) and attach them with `-i`. Use
`prompts/cold-review.md`; the reviewer checks that the screencast shows what it claims, in a clear order,
with no secrets or personal data on screen.

## Report

After the last pass, give the user one table, one row per pass: findings, fixed, rejected (with the
reason), cut for scope. Then list anything left for the user to decide. Zero-finding passes still get a
row.
