const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  needsBuild: select,
  sister: checkSister,
  detect: detectPair,
} = require('./paired-queue.cjs');

const created = '2026-12-20T00:00:00Z';
const sister = (b, m, p) => checkSister(b, m, p, created);
const detect = (b, p) => detectPair(b, p, created);
const needsBuild = (ref, entries, lookup = () => []) => select(ref, entries, 'abc', lookup);
const connection = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
const entry = (number, paired = false) => ({
  position: number,
  headCommit: { oid: 'abc' },
  pullRequest: {
    number,
    headRefName: 'work-' + number,
    createdAt: created,
    headRepository: { nameWithOwner: 'openobserve/openobserve' },
    author: { login: 'alice' },
    headRef: { target: { status: { context: paired ? { state: 'SUCCESS' } : null } } },
  },
});
const branch = 'gh-readonly-queue/main/pr-2-abc123';
const merged = {
  state: 'MERGED',
  createdAt: '2026-12-21T00:00:00Z',
  closedAt: '2026-12-22T00:00:00Z',
  headRefName: 'work-1',
  baseRefName: 'main',
  headRepository: { nameWithOwner: 'openobserve/o2-enterprise' },
};

test('queue detects an unmarked sister even when the gate has not published its status', () => {
  const entries = connection([entry(1), entry(2)]);
  assert.equal(
    needsBuild(branch, entries, () => [merged]),
    true,
  );
  assert.equal(
    needsBuild(branch, entries, () => [{ ...merged, headRefName: 'work-2' }]),
    true,
  );
  assert.equal(
    needsBuild(branch, entries, () => [{ ...merged, closedAt: '2026-12-01' }]),
    false,
  );
  const unavailable = () => {
    throw Error('Enterprise lookup failed');
  };
  assert.throws(() => needsBuild(branch, entries, unavailable), /lookup failed/);
  assert.equal(needsBuild(branch, connection([entry(2, true)]), unavailable), true);
  const fork = entry(2);
  fork.pullRequest.headRepository = null;
  assert.equal(needsBuild(branch, connection([fork]), unavailable), false);
  assert.throws(() => needsBuild(branch, connection([entry(1), fork]), () => [merged]), /external/);
});

test('a merged replacement supersedes a closed sister, but a newer closed or open PR blocks', () => {
  const older = { ...merged, state: 'CLOSED', createdAt: created };
  const newer = { ...older, createdAt: '2026-12-23T00:00:00Z', closedAt: '2026-12-24T00:00:00Z' };
  for (const prs of [
    [older, merged],
    [merged, older],
  ]) {
    assert.equal(detect('work-1', prs), true);
    assert.doesNotThrow(() => sister('work-1', true, prs));
  }
  assert.throws(() => sister('work-1', true, [newer, merged]), /must have merged/);
  assert.throws(() => sister('work-1', true, [merged, { ...older, state: 'OPEN' }]), /open/);
  assert.throws(() => detect('work-1', [merged, { ...merged }]), /Ambiguous/);
});

test('regular queue groups keep their existing result', () => {
  assert.equal(needsBuild(branch, connection([entry(1), entry(2)])), false);
});
test('include pairs earlier in a speculative queue group', () => {
  assert.equal(needsBuild(branch, connection([entry(1, true), entry(2)])), true);
  assert.equal(needsBuild(branch, connection([entry(2, true)])), true);
  assert.equal(needsBuild(branch, connection([entry(2), entry(3, true)])), false);
});
test('missing members, incomplete pages and unknown refs cannot synthesize success', () => {
  const incomplete = entry(2);
  incomplete.pullRequest.headRef = null;
  for (const list of [
    null,
    connection([]),
    connection([entry(1)]),
    connection([incomplete]),
    { ...connection([entry(2)]), pageInfo: { hasNextPage: true } },
  ]) {
    assert.throws(() => needsBuild(branch, list));
  }
  assert.throws(() => needsBuild('main', connection([entry(2)])));
});
test('an explicit pair requires a merged same-repo main sister', () => {
  const pr = {
    state: 'MERGED',
    closedAt: '2026-12-22T00:00:00Z',
    baseRefName: 'main',
    headRefName: 'work',
    headRepository: { nameWithOwner: 'openobserve/o2-enterprise' },
  };
  for (const patch of [
    { state: 'CLOSED' },
    { state: 'OPEN' },
    { baseRefName: 'release' },
    { headRepository: null },
    { headRefName: 'other' },
  ]) {
    assert.throws(() => sister('work', true, [{ ...pr, ...patch }]));
  }
  assert.throws(() => sister('work', true, []));
  assert.throws(() => sister('work', true, Array(100).fill(pr)));
  assert.throws(() => sister('work', true, [{ ...pr, state: 'OPEN' }, pr]));
  assert.doesNotThrow(() => sister('work', true, [pr]));
  assert.doesNotThrow(() => sister('work', false, []));
  assert.doesNotThrow(() => sister('work', false, [{ ...pr, state: 'CLOSED' }]));
  assert.throws(() => sister('work', false, [{ ...pr, state: 'OPEN' }]));
});

test('automatic commit marker survives out-of-order entries', () => {
  const marked = entry(1);
  marked.pullRequest.headRef.target.status.context = { state: 'SUCCESS' };
  assert.equal(needsBuild(branch, connection([entry(2), marked])), true);
  assert.throws(() => needsBuild(branch, connection([entry(2), entry(2)])));
  marked.pullRequest.headRef = null;
  assert.throws(() => needsBuild(branch, connection([marked, entry(2)])));
});

test('reject stale queue commits and keep external code out of cross-builds', () => {
  assert.throws(() => select(branch, connection([entry(2)]), 'other'));
  for (const patch of [
    { headRepository: null },
    { headRepository: { nameWithOwner: 'someone/fork' } },
    { author: { login: 'dependabot' } },
  ]) {
    const external = entry(1);
    Object.assign(external.pullRequest, patch);
    assert.equal(needsBuild(branch, connection([external, entry(2)])), false);
    assert.throws(() => needsBuild(branch, connection([external, entry(2, true)])));
  }
});

test('pair detection needs no label ignores unrelated branches and previously closed pairs', () => {
  const pr = {
    state: 'OPEN',
    headRefName: 'work',
    baseRefName: 'main',
    headRepository: { nameWithOwner: 'openobserve/o2-enterprise' },
  };
  assert.equal(detect('work', [pr]), true);
  for (const patch of [
    { state: 'CLOSED' },
    { state: 'MERGED' },
    { headRepository: null },
    { headRefName: 'other' },
    { baseRefName: 'release' },
  ]) {
    assert.equal(detect('work', [{ ...pr, ...patch }]), false);
  }
  assert.equal(detect('work', []), false);
  assert.throws(() => detect('work', Array(100).fill(pr)));
});

test('a new head after a dequeue remembers the exact sister lifetime', () => {
  const pr = {
    state: 'MERGED',
    closedAt: '2026-12-22T00:00:00Z',
    headRefName: 'work',
    baseRefName: 'main',
    headRepository: { nameWithOwner: 'openobserve/o2-enterprise' },
  };
  const old = { ...pr, closedAt: '2026-12-01T00:00:00Z' };
  assert.equal(detect('work', [pr]), true);
  assert.equal(detect('work', [old]), false);
  assert.doesNotThrow(() => sister('work', true, [pr, old]));
  assert.throws(() => sister('work', true, [{ ...pr, state: 'CLOSED' }, old]));
  assert.throws(() => detect('work', [pr, pr]));
});
