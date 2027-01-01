#!/usr/bin/env node
// Run with: node --test tests/ui-testing/performance/compare.test.js (wired into generate_matrix in playwright.yml).
const { test } = require('node:test');
const assert = require('node:assert');
const { METRICS, OVERRIDE_LABEL, compare, describe, render } = require('./compare.js');

const verdict = (metric, before, after) => compare({ page: { [metric]: before } }, { page: { [metric]: after } })[0].verdict;

test('growth must pass both the slack and the percentage to count', () => {
  assert.strictEqual(verdict('files', [100], [110]), 'same');
  assert.strictEqual(verdict('files', [100], [111]), 'worse');
  assert.strictEqual(verdict('files', [1000], [1025]), 'same');
  assert.strictEqual(verdict('files', [1000], [1031]), 'worse');
});

test('the known issues would have been caught', () => {
  assert.strictEqual(verdict('rows', [45], [225]), 'worse');
  assert.strictEqual(verdict('nodesKept', [20], [11539]), 'worse');
  assert.strictEqual(verdict('listenersKept', [0], [1852]), 'worse');
  assert.strictEqual(verdict('searches', [0], [12]), 'worse');
});

test('a base of zero, or a negative one, still has a limit', () => {
  assert.strictEqual(verdict('searches', [0], [1]), 'same');
  assert.strictEqual(verdict('nodesKept', [-300], [100]), 'same');
  assert.strictEqual(verdict('nodesKept', [-300], [900]), 'worse');
});

test('one odd round never decides, a slow build always does', () => {
  assert.strictEqual(verdict('cpuMs', [1000, 1010, 1020], [1005, 4000, 1030]), 'same');
  assert.strictEqual(verdict('cpuMs', [1000, 3000, 1020], [1500, 4500, 1510]), 'worse');
});

test('a machine that changes speed between rounds does not look like a slow build', () => {
  // Real samples of two equal builds: the first round ran at another speed for one of them.
  assert.strictEqual(verdict('cpuMs', [735, 1069, 1117, 1160, 1106, 1101], [1076, 1054, 1207, 1175, 1131, 1141]), 'same');
});

test('the numbers shown come from one real round', () => {
  const [row] = compare({ page: { cpuMs: [100, 200, 300] } }, { page: { cpuMs: [110, 290, 350] } });
  assert.deepStrictEqual([row.base, row.head], [300, 350]);
});

test('a measurement missing on one side is an error, not a pass', () => {
  assert.throws(() => compare({}, { page: { files: [1] } }), /no files for both builds/);
  assert.throws(() => compare({ page: { files: [] } }, { page: { files: [1] } }), /no files for both builds/);
  assert.throws(() => compare({ page: { speed: [1] } }, { page: { speed: [1] } }), /unknown metric/);
});

test('the report names what got slower and how to accept it', () => {
  const rows = compare({ home: { files: [600], kb: [3000] } }, { home: { files: [700], kb: [2000] } });
  const text = render(rows);
  assert.match(text, /❌ slower than main/);
  assert.match(text, /\| home \| Files downloaded \| 600 \| 700 \| \+100 \(\+17%\) \|/);
  assert.match(text, /\*\*Faster than main\*\*[\s\S]*-1,000 \(-33%\)/);
  assert.ok(text.includes(OVERRIDE_LABEL));
  assert.match(render(rows, true), /accepted with the/);
  assert.match(render(rows.filter((r) => r.verdict !== 'worse')), /✅ no slower than main/);
  assert.strictEqual(describe(rows[0]), 'home: Files downloaded went from 600 to 700');
});

test('a change too small to show, or from almost nothing, has no percentage', () => {
  const cell = (before, after) => render(compare({ p: { heapKeptMb: [before] } }, { p: { heapKeptMb: [after] } })).match(/\| ([^|]+) \|\n\n<\/details>/)[1];
  assert.strictEqual(cell(13.1, 13.12), '0');
  assert.strictEqual(cell(0.1, 0.3), '+0.2');
  assert.strictEqual(cell(-0.3, 0), '+0.3');
  assert.strictEqual(cell(10, 13), '+3 (+30%)');
  assert.strictEqual(cell(10, 7), '-3 (-30%)');
});

test('every metric has a label and both limits', () => {
  for (const [name, m] of Object.entries(METRICS)) assert.ok(m.label && m.slack > 0 && m.percent > 0, name);
});
