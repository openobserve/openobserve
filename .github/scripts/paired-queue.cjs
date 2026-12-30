'use strict';

function complete(connection) {
  if (connection?.pageInfo?.hasNextPage !== false || !Array.isArray(connection.nodes)) {
    throw Error('Missing or incomplete queue metadata');
  }
  return connection.nodes;
}

// A speculative candidate can contain several entries. Checking only the tip would
// lose the cross-build for earlier pairs when GitHub lands a batch.
function needsBuild(branch, entries, expected) {
  const match = /^gh-readonly-queue\/main\/pr-([1-9]\d*)-[0-9a-f]+$/.exec(branch);
  if (!match) throw Error('Unknown merge queue ref');
  let paired = false;
  let external = false;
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
    if (internal) paired ||= Boolean(pullRequest.headRef.target.status.context);
    paired ||= complete(pullRequest.labels).some((label) => label.name === 'paired-landing');
    if (pullRequest.number === Number(match[1])) {
      if (!expected || headCommit?.oid !== expected) throw Error('Queue commit changed');
      if (external && paired)
        throw Error('Queue paired changes separately from external contributions');
      return paired;
    }
  }
  throw Error('Queue candidate no longer present');
}

function sister(branch, paired, prs) {
  if (paired && prs.length >= 100) throw Error('Incomplete sister history');
  const matches = prs
    .filter(
      (pr) =>
        pr.headRefName === branch &&
        pr.headRepository?.nameWithOwner === 'openobserve/o2-enterprise',
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  if (matches.some((pr) => pr.state === 'OPEN')) throw Error('Merge the open Enterprise PR first');
  if (paired && (matches[0]?.state !== 'MERGED' || matches[0]?.baseRefName !== 'main')) {
    throw Error('The paired Enterprise PR must have merged into main');
  }
}

module.exports = { needsBuild, sister };

if (require.main === module) {
  const data = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  if (process.argv[2] === 'sister') {
    sister(process.env.BRANCH, process.env.PAIRED === 'true', data);
  } else if (process.argv[2] === 'queue') {
    console.log(
      'build=' +
        needsBuild(process.env.BRANCH, data.data.repository.mergeQueue.entries, process.env.SHA),
    );
  } else {
    throw Error('Unknown mode');
  }
}
