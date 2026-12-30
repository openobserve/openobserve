const { test } = require('node:test');
const assert = require('node:assert/strict');
const { needsBuild: select, sister } = require('./paired-queue.cjs');

const needsBuild = (ref, entries) => select(ref, entries, 'abc');
const connection = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
const entry = (number, paired = false) => ({
  position: number,
  headCommit: { oid: 'abc' },
  pullRequest: {
    number,
    headRepository: { nameWithOwner: 'openobserve/openobserve' },
    author: { login: 'alice' },
    headRef: { target: { status: { context: null } } },
    labels: connection(paired ? [{ name: 'paired-landing' }] : []),
  },
});
const branch = 'gh-readonly-queue/main/pr-2-abc123';
test('regular queue groups keep their existing result', () => {
  assert.equal(needsBuild(branch, connection([entry(1), entry(2)])), false);
});
test('include pairs earlier in a speculative queue group', () => {
  assert.equal(needsBuild(branch, connection([entry(1, true), entry(2)])), true);
  assert.equal(needsBuild(branch, connection([entry(2, true)])), true);
  assert.equal(needsBuild(branch, connection([entry(2), entry(3, true)])), false);
});
test('missing members, incomplete pages and unknown refs cannot synthesize success', () => {
  const labels = entry(2);
  labels.pullRequest.labels.pageInfo.hasNextPage = true;
  for (const list of [
    null,
    connection([]),
    connection([entry(1)]),
    connection([labels]),
    { ...connection([entry(2)]), pageInfo: { hasNextPage: true } },
  ]) {
    assert.throws(() => needsBuild(branch, list));
  }
  assert.throws(() => needsBuild('main', connection([entry(2)])));
});
test('an explicit pair requires a merged same-repo main sister', () => {
  const pr = {
    state: 'MERGED',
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

test('commit opt-in survives label removal and out-of-order entries', () => {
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
