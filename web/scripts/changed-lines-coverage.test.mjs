import { test } from "node:test";
import assert from "node:assert/strict";
import { gate } from "./changed-lines-coverage.mjs";

// One changed line at src/a.ts:2, with coverage saying that line never ran.
const diff = "+++ b/web/src/a.ts\n@@ -0,0 +2,1 @@\n+run();\n";
const coverage = {
  "web/src/a.ts": { statementMap: { 0: { start: { line: 2 }, end: { line: 2 } } }, s: { 0: 0 } },
};
const base = { diff, coverage, inScope: () => true, readSource: () => "x\nrun();\n", min: 70 };

test("a small diff below the line minimum only reports", () => {
  const r = gate({ ...base, minLines: 10 });
  assert.equal(r.pct, 0);
  assert.equal(r.small, true);
  assert.equal(r.pass, true);
});

test("a diff at the line minimum is gated", () => {
  const r = gate({ ...base, minLines: 1 });
  assert.equal(r.small, false);
  assert.equal(r.pass, false);
});

test("the line minimum counts lines, not files", () => {
  const two = "+++ b/web/src/a.ts\n@@ -0,0 +2,2 @@\n+run();\n+run();\n";
  const lines = { 0: { start: { line: 2 }, end: { line: 3 } } };
  const r = gate({
    ...base,
    diff: two,
    coverage: { "web/src/a.ts": { statementMap: lines, s: { 0: 0 } } },
    readSource: () => "x\nrun();\nrun();\n",
    minLines: 2,
  });
  assert.equal(r.exec, 2);
  assert.equal(r.small, false);
  assert.equal(r.pass, false);
});
