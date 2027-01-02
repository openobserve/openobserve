'use strict';

function complete(connection) {
  if (connection?.pageInfo?.hasNextPage !== false || !Array.isArray(connection.nodes)) {
    throw Error('Missing or incomplete queue metadata');
  }
  return connection.nodes;
}

// A speculative candidate can contain several entries. Checking only the tip would
// lose the cross-build for earlier pairs when GitHub lands a batch.
function needsBuild(branch, entries, expected, lookup) {
  const match = /^gh-readonly-queue\/main\/pr-([1-9]\d*)-[0-9a-f]+$/.exec(branch);
  if (!match) throw Error('Unknown merge queue ref');
  let paired = false;
  let external = false;
  const unmarked = [];
  const members = complete(entries);
  if (
    !members.every((item) => Number.isInteger(item.position)) ||
    new Set(members.map((item) => item.position)).size !== members.length
  ) {
    throw Error('Ambiguous queue order');
  }
  for (const { pullRequest, headCommit } of members.sort((a, b) => a.position - b.position)) {
    const internal =
      pullRequest.headRepository?.nameWithOwner === 'openobserve/openobserve' &&
      pullRequest.author?.login &&
      !/^dependabot(\[bot\])?$/.test(pullRequest.author.login);
    external ||= !internal;
    if (internal) {
      if (pullRequest.headRef.target.status.context) paired = true;
      else unmarked.push(pullRequest);
    }
    if (pullRequest.number === Number(match[1])) {
      if (!expected || headCommit?.oid !== expected) throw Error('Queue commit changed');
      // CI gate can finish before the sister gate publishes its first marker.
      paired ||= unmarked.some(({ headRefName, createdAt }) =>
        detect(headRefName, lookup(headRefName), createdAt),
      );
      if (external && paired)
        throw Error('Queue paired changes separately from external contributions');
      return paired;
    }
  }
  throw Error('Queue candidate no longer present');
}

function matchesFor(branch, prs) {
  return prs
    .filter(
      (pr) =>
        pr.headRefName === branch &&
        pr.headRepository?.nameWithOwner === 'openobserve/o2-enterprise',
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

// PR lifetimes survive head changes, deleted branches and failed queue entries.
// Old, unrelated use of the same branch must not create a new pair.
function newestPeer(branch, prs, created) {
  if (prs.length >= 100 || !Number.isFinite(Date.parse(created)))
    throw Error('Incomplete pair history');
  const peers = matchesFor(branch, prs).filter(
    (pr) =>
      pr.baseRefName === 'main' &&
      (pr.state === 'OPEN' || Date.parse(pr.closedAt) >= Date.parse(created)),
  );
  if (peers.length > 1 && !(Date.parse(peers[0].createdAt) > Date.parse(peers[1].createdAt))) {
    throw Error('Ambiguous Enterprise sisters');
  }
  return peers[0];
}

function detect(branch, prs, created) {
  return Boolean(newestPeer(branch, prs, created));
}

function sister(branch, paired, prs, created) {
  if (matchesFor(branch, prs).some((pr) => pr.state === 'OPEN'))
    throw Error('Merge the open Enterprise PR first');
  if (paired && newestPeer(branch, prs, created)?.state !== 'MERGED') {
    throw Error('The paired Enterprise PR must have merged into main');
  }
}

function enterprisePulls(branch) {
  if (!branch || !process.env.ENT_TOKEN) throw Error('Missing Enterprise lookup inputs');
  const output = require('node:child_process').execFileSync(
    'gh',
    [
      'pr',
      'list',
      '--repo',
      'openobserve/o2-enterprise',
      '--head',
      branch,
      '--state',
      'all',
      '-L',
      '100',
      '--json',
      'state,headRefName,headRepository,createdAt,closedAt,baseRefName',
    ],
    { encoding: 'utf8', env: { ...process.env, GH_TOKEN: process.env.ENT_TOKEN } },
  );
  return JSON.parse(output);
}

module.exports = { needsBuild, sister, detect };

if (require.main === module) {
  const data = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  if (process.argv[2] === 'detect') {
    console.log(detect(process.env.BRANCH, data, process.env.CREATED));
  } else if (process.argv[2] === 'sister') {
    sister(process.env.BRANCH, process.env.PAIRED === 'true', data, process.env.CREATED);
  } else if (process.argv[2] === 'queue') {
    console.log(
      'build=' +
        needsBuild(
          process.env.BRANCH,
          data.data.repository.mergeQueue.entries,
          process.env.SHA,
          enterprisePulls,
        ),
    );
  } else {
    throw Error('Unknown mode');
  }
}
