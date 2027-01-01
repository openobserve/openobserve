// Decides whether the new build is slower than the base build. Pure: no browser, no files.

// A metric regresses when it grows by more than both limits: `slack` in its own unit, `percent` of the base value.
const METRICS = {
  files: { label: 'Files downloaded', slack: 10, percent: 3 },
  kb: { label: 'Downloaded (KB)', slack: 50, percent: 3 },
  apiCalls: { label: 'API calls', slack: 1, percent: 5 },
  rows: { label: 'Table rows drawn', slack: 5, percent: 5 },
  searches: { label: 'Searches', slack: 1, percent: 5 },
  nodesKept: { label: 'DOM nodes kept per visit', slack: 500, percent: 10 },
  listenersKept: { label: 'Listeners kept per visit', slack: 100, percent: 10 },
  heapKeptMb: { label: 'Memory kept per visit (MB)', slack: 2, percent: 15 },
  cpuMs: { label: 'Browser work (CPU ms)', slack: 75, percent: 15 },
  lcpMs: { label: 'Main content shown (ms)', slack: 150, percent: 10 },
};
const OVERRIDE_LABEL = 'ui-perf-ok';

// A machine can change speed between rounds but hardly within one, so the builds are compared round by round
// and the round with the middle difference speaks for all.
function typicalRound(base, head) {
  const rounds = base.map((value, i) => ({ base: value, head: head[i] }));
  rounds.sort((a, b) => a.head - a.base - (b.head - b.base));
  return rounds[(rounds.length - 1) >> 1];
}

function verdictFor({ slack, percent }, base, head) {
  const limit = Math.max(slack, (Math.abs(base) * percent) / 100);
  if (head - base > limit) return 'worse';
  return base - head > limit ? 'better' : 'same';
}

/** `base` and `head` map check name -> metric -> one sample per round. */
function compare(base, head) {
  const rows = [];
  for (const [check, metrics] of Object.entries(head)) {
    for (const [metric, samples] of Object.entries(metrics)) {
      const before = base[check]?.[metric];
      if (!METRICS[metric]) throw new Error(`unknown metric "${metric}" in "${check}"`);
      if (!samples.length || before?.length !== samples.length) throw new Error(`"${check}" has no ${metric} for both builds`);
      const round = typicalRound(before, samples);
      rows.push({ check, metric, ...round, verdict: verdictFor(METRICS[metric], round.base, round.head) });
    }
  }
  return rows;
}

// Adding 0 turns -0 into 0.
const round = (n) => (Math.abs(n) >= 100 ? Math.round(n) : Math.round(n * 10) / 10) + 0;
const number = (n) => round(n).toLocaleString('en-US');
const signed = (n) => `${round(n) > 0 ? '+' : ''}${number(n)}`;

function change({ base, head }) {
  const diff = head - base;
  // A percentage of almost nothing says nothing.
  return round(diff) && base >= 1 ? `${signed(diff)} (${signed(Math.round((diff / base) * 100))}%)` : signed(diff);
}

function table(rows) {
  const lines = rows.map((r) => `| ${r.check} | ${METRICS[r.metric].label} | ${number(r.base)} | ${number(r.head)} | ${change(r)} |`);
  return ['| Check | Measure | main | This PR | Change |', '|---|---|--:|--:|--:|', ...lines].join('\n');
}

function render(rows, accepted = false) {
  const worse = rows.filter((r) => r.verdict === 'worse');
  const better = rows.filter((r) => r.verdict === 'better');
  const out = [];
  if (!worse.length) out.push('### UI performance: ✅ no slower than main');
  else if (accepted) out.push(`### UI performance: ⚠️ slower than main, accepted with the \`${OVERRIDE_LABEL}\` label`, table(worse));
  else {
    out.push('### UI performance: ❌ slower than main', table(worse));
    out.push(`If this is on purpose, add the \`${OVERRIDE_LABEL}\` label and re-run this job.`);
  }
  if (better.length) out.push('**Faster than main**', table(better));
  out.push(`<details><summary>All ${rows.length} measurements</summary>\n\n${table(rows)}\n\n</details>`);
  return out.join('\n\n');
}

const describe = (r) => `${r.check}: ${METRICS[r.metric].label} went from ${number(r.base)} to ${number(r.head)}`;

module.exports = { METRICS, OVERRIDE_LABEL, compare, describe, render };
