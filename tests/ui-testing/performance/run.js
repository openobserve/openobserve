#!/usr/bin/env node
// Usage: node performance/run.js <base dist> <head dist> [report.json]
// Reads ZO_BASE_URL, ZO_ROOT_USER_EMAIL, ZO_ROOT_USER_PASSWORD, ORGNAME and PERF_LABELS; writes $GITHUB_STEP_SUMMARY.
const fs = require('fs');
const path = require('path');
const { chromium } = require('@playwright/test');
const { countedChecks, login, timedChecks } = require('./checks.js');
const { OVERRIDE_LABEL, compare, describe, render } = require('./compare.js');
const { seed } = require('./seed.js');
const { startServer } = require('./serve.js');

const ROUNDS = 3;
// Keeps the total odd, so there is one middle round.
const RECHECK_ROUNDS = 2;

function record(samples, result) {
  for (const [check, metrics] of Object.entries(result)) {
    for (const [metric, value] of Object.entries(metrics)) ((samples[check] ??= {})[metric] ??= []).push(value);
  }
}

async function runCheck(check, browser, site) {
  try {
    return await check.run(browser, site);
  } catch (error) {
    console.warn(`${site.name}: "${check.name}" failed, trying once more: ${error.message}`);
  }
  try {
    return await check.run(browser, site);
  } catch (error) {
    throw new Error(`"${check.name}" failed twice on ${site.name}: ${error.message}`, { cause: error });
  }
}

// Alternates which build goes first, so a machine that slows down or speeds up favours neither.
async function measureInTurns(browser, sites, checks, rounds) {
  for (let round = 0; round < rounds; round++) {
    for (const check of checks) {
      const order = round % 2 ? [...sites].reverse() : sites;
      for (const site of order) {
        const result = await runCheck(check, browser, site);
        record(site.samples, result);
        console.log(`${site.name} ${JSON.stringify(result)}`);
      }
    }
  }
}

async function measureTogether(browser, sites, checks) {
  for (const check of checks) {
    const results = await Promise.all(sites.map((site) => runCheck(check, browser, site)));
    results.forEach((result, i) => {
      record(sites[i].samples, result);
      console.log(`${sites[i].name} ${JSON.stringify(result)}`);
    });
  }
}

async function measure(browser, sites) {
  await measureInTurns(browser, sites, timedChecks, ROUNDS);
  await measureTogether(browser, sites, countedChecks);
  const [base, head] = sites.map((s) => s.samples);
  const changed = [...new Set(compare(base, head).filter((r) => r.verdict !== 'same').map((r) => r.check))];
  if (changed.length) {
    console.log(`Measuring again to be sure: ${changed.join('; ')}`);
    const again = (checks) => checks.filter((c) => changed.some((name) => name === c.name || name.startsWith(`${c.name},`)));
    await measureInTurns(browser, sites, again(timedChecks), RECHECK_ROUNDS);
    for (let i = 0; i < RECHECK_ROUNDS; i++) await measureTogether(browser, sites, again(countedChecks));
  }
  return compare(base, head);
}

function report(rows, outFile) {
  const accepted = JSON.parse(process.env.PERF_LABELS || '[]').includes(OVERRIDE_LABEL);
  const worse = rows.filter((r) => r.verdict === 'worse');
  const text = render(rows, accepted);
  console.log(`\n${text}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  if (process.env.CI) worse.forEach((r) => console.log(`::${accepted ? 'warning' : 'error'} title=Slower than main::${describe(r)}`));
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(rows, null, 2));
  return worse.length && !accepted ? 1 : 0;
}

async function main() {
  const [baseDist, headDist, outFile] = process.argv.slice(2);
  if (!baseDist || !headDist) throw new Error('usage: node performance/run.js <base dist> <head dist> [report.json]');
  const servers = await Promise.all([baseDist, headDist].map((dist) => startServer(path.resolve(dist), process.env.ZO_BASE_URL)));
  const browser = await chromium.launch({ args: process.env.CI ? ['--no-sandbox', '--disable-setuid-sandbox'] : [] });
  const setup = await browser.newContext();
  let data;
  try {
    data = await seed(await setup.newPage());
    const sites = servers.map((server, i) => ({ name: ['main', 'this PR'][i], url: server.url, urls: data.urls, samples: {} }));
    for (const site of sites) site.state = await login(browser, site);
    return report(await measure(browser, sites), outFile);
  } finally {
    if (data) await data.cleanup();
    await browser.close();
    servers.forEach((server) => server.close());
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### UI performance: ❌ not measured\n\n${error.message}\n`);
    process.exit(2);
  }
);
