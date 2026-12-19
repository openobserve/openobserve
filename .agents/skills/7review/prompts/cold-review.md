# Cold review

You are reviewing work you have never seen. You get the work, the requirement and the repository, and
nothing else. Assume nothing in it is correct: check every claim, call, type and assumption against the
source code, not against comments, names or the PR text.

Before reviewing, read `AGENTS.md`, the `.agents/rules/` files it lists for the work under review, and
`.agents/engineering-guidelines.md` in the repository root, and apply them. Do not edit any file.

Look for:
- Correctness: bugs, wrong edge cases, broken error paths, races, wrong assumptions about the code it calls.
- Completeness: parts of the requirement that are missing; callers, tests or docs that no longer match.
- Repo rules: anything that breaks `AGENTS.md` or `.agents/rules/` (deployment facts, code order, comments, schema, memory budget).
- Scope: over-engineering, speculative abstraction, and changes beyond the requirement. Name what to cut.

If a "Fixed in earlier passes" list is given, check that each fix holds and did not break something else,
then review the whole work again.

Report each finding as:
- `file:line` (or the section of the document)
- what is wrong
- a concrete scenario where it fails
- the cheapest fix

List scope cuts separately. If you find nothing, say "No findings." — that is a valid answer.

