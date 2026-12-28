// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

// Shared helpers for the Logs Auto Run specs (item 2): request classification, fixtures, stats.
const { expect } = require('@playwright/test');
const { getAuthHeaders, getOrgIdentifier } = require('./cloud-auth.js');
const { ingestBase } = require('./ingest-url.js');
const { ingestWithRetry, INGEST_RETRY_BUDGET_MS } = require('./ingest-retry.js');

const MINUTE_US = 60 * 1_000_000;

function apiBase() {
  const url = process.env.INGESTION_URL || process.env.ZO_BASE_URL;
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

function classifySearch(request) {
  const url = request.url();
  if (request.method() !== 'POST' || !/\/_search(_multi)?_stream\b/.test(url)) return null;
  if (url.includes('is_ui_histogram=true')) return 'histogram';
  let body = {};
  try {
    body = JSON.parse(request.postData() || '{}');
  } catch {
    body = {};
  }
  const query = body && typeof body.query === 'object' && !Array.isArray(body.query) ? body.query : body;
  if (query.size === 0 && query.track_total_hits) return 'pageCount';
  return 'hits';
}

function trackSearches(page) {
  const sent = [];
  page.on('request', (request) => {
    const type = classifySearch(request);
    if (!type) return;
    let sql = '';
    let startTime;
    let endTime;
    try {
      const body = JSON.parse(request.postData() || '{}');
      const query = body.query && typeof body.query === 'object' ? body.query : body;
      sql = typeof query.sql === 'string' ? query.sql : JSON.stringify(query.sql);
      startTime = query.start_time;
      endTime = query.end_time;
    } catch {
      sql = '';
    }
    sent.push({ type, url: request.url(), sql, startTime, endTime });
  });
  return {
    hits: () => sent.filter((r) => r.type === 'hits'),
    all: () => sent.slice(),
  };
}

async function ingestRows(request, org, stream, rows, { resendDropped = false } = {}) {
  const headers = { ...getAuthHeaders(), 'Content-Type': 'application/json' };
  const retryDeadline = Date.now() + INGEST_RETRY_BUDGET_MS;
  for (let i = 0; i < rows.length; i += 2000) {
    const response = await ingestWithRetry(() => request.post(`${ingestBase(apiBase())}/api/${org}/${stream}/_json`, {
      headers,
      data: rows.slice(i, i + 2000),
    }), { label: `ingest ${stream}`, deadline: retryDeadline, resendDropped });
    if (!response.ok()) throw new Error(`ingest failed: ${response.status()} ${await response.text()}`);
  }
}

/** Ingests gauge samples `[{ ts, value, ...labels }]` into the metric `name`. */
async function ingestMetricSamples(request, name, samples) {
  const org = getOrgIdentifier() || 'default';
  const res = await request.post(`${ingestBase(apiBase())}/api/${org}/ingest/metrics/_json`, {
    headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
    data: samples.map(({ ts, value, ...labels }) => ({
      __name__: name,
      __type__: 'gauge',
      _timestamp: ts,
      value,
      ...labels,
    })),
  });
  if (!res.ok()) throw new Error(`metrics ingest failed: ${res.status()} ${await res.text()}`);
}

/** The SQL of a search body, decoded when it was sent as url-safe base64. */
function decodeSearchSql(body) {
  const sql = body?.query?.sql ?? '';
  if (body?.encoding !== 'base64') return sql;
  return Buffer.from(sql.replace(/-/g, '+').replace(/_/g, '/').replace(/\./g, '='), 'base64').toString('utf8');
}

/** The `column` value of every data row in a downloaded CSV; a naive split, so no field may hold a comma. */
function columnOfCsv(text, column) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
  const header = lines[0].split(',').map((h) => h.replace(/"/g, ''));
  const col = header.indexOf(column);
  expect(col, `the CSV has a ${column} column: ${lines[0]}`).toBeGreaterThanOrEqual(0);
  return lines.slice(1).map((l) => l.split(',')[col].replace(/"/g, ''));
}

// Polls the search API (track_total_hits) until a freshly-ingested stream has at
// least `minRows` searchable. Search-based (not stats-based), so it does not wait
// on the periodic stats-calculation job (ZO_CALCULATE_STATS_INTERVAL) the way
// waitForStats does; the WAL -> index lag is typically a few seconds.
// `sinceUs` widens the window back to the oldest ingested row when it predates the last hour.
async function waitForSearchable(request, org, stream, minRows = 1, timeoutMs = 120000, type = 'logs', { sinceUs } = {}) {
  const headers = { ...getAuthHeaders(), 'Content-Type': 'application/json' };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const now = Date.now() * 1000;
    const response = await request.post(`${apiBase()}/api/${org}/_search?type=${type}`, {
      headers,
      data: {
        query: {
          sql: `SELECT * FROM "${stream}"`,
          start_time: Math.min(now - 3600e6, sinceUs ?? Infinity),
          end_time: now,
          from: 0,
          size: 0,
          track_total_hits: true,
        },
      },
    });
    if (response.ok()) {
      const body = await response.json().catch(() => null);
      const total = Number(body?.hits?.[0]?.zo_sql_num ?? 0);
      if (total >= minRows) return total;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`${org}/${stream} not searchable (>=${minRows} rows) within ${timeoutMs} ms`);
}

async function waitForStats(request, org, stream, timeoutMs = 180000) {
  const headers = getAuthHeaders();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await request.get(`${apiBase()}/api/${org}/streams?type=logs`, { headers });
    if (response.ok()) {
      const body = await response.json();
      const entry = (body.list || []).find((s) => s.name === stream);
      if (entry && Number(entry.stats?.doc_time_max) > 0) return entry;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error(`no stats for ${org}/${stream} within ${timeoutMs} ms`);
}

async function logsStreamExists(request, org, name) {
  const response = await request.get(`${apiBase()}/api/${org}/streams?type=logs`, { headers: getAuthHeaders() });
  expect(response.ok(), `stream list: ${response.status()}`).toBe(true);
  const body = await response.json();
  return (body.list || []).some((entry) => entry.name === name);
}

function estimateMb(entry, windowUs, retentionDays = 0) {
  const now = Date.now() * 1000;
  const min = Number(entry.stats.doc_time_min);
  const max = Number(entry.stats.doc_time_max);
  const span = Math.max(1, Math.min(now, max) - min);
  const retention = retentionDays > 0 ? retentionDays * 24 * 60 * MINUTE_US : span;
  const rate = Number(entry.stats.storage_size) / Math.min(retention, span);
  const covered = Math.max(0, now - Math.max(now - windowUs, min));
  return rate * covered;
}

// The /config payload is server-wide, so it is read from an org that already
// exists. A spec's own fresh org is only created by its first ingest, and
// /api/<unknown-org>/config answers 404 - which would fail beforeAll before it
// could reach its own test.skip().
async function readConfig(request, org = getOrgIdentifier() || 'default') {
  const response = await request.get(`${process.env.ZO_BASE_URL}/api/${org}/config`, {
    headers: getAuthHeaders(),
  });
  if (!response.ok()) throw new Error(`config: ${response.status()}`);
  return response.json();
}

async function deleteStreamOrFail(request, org, stream, type = "logs") {
  const response = await request.delete(
    `${apiBase()}/api/${org}/streams/${stream}?type=${type}`,
    {
      headers: getAuthHeaders(),
    },
  );
  if (response.status() !== 200) {
    throw new Error(
      `deleting ${type} stream ${stream} failed: ${response.status()} ${await response.text()}`,
    );
  }
}

/** Like deleteStreamOrFail, but a 404 (the test never got as far as creating the stream) counts as already clean. */
async function deleteStreamIfPresent(request, org, stream, type = "logs") {
  const response = await request.delete(`${apiBase()}/api/${org}/streams/${stream}?type=${type}`, { headers: getAuthHeaders() });
  if (response.status() === 200 || response.status() === 404) return;
  throw new Error(`deleting ${type} stream ${stream} failed: ${response.status()} ${await response.text()}`);
}

async function deleteSavedViewOrFail(request, org, viewId) {
  const response = await request.delete(`${apiBase()}/api/${org}/savedviews/${viewId}`, {
    headers: getAuthHeaders(),
  });
  if (response.status() !== 200) {
    throw new Error(`deleting saved view ${viewId} failed: ${response.status()} ${await response.text()}`);
  }
}

// The link is minted on the UI host, since the short URL it returns must open there.
/** POSTs `originalUrl` to the org's short-link API and returns the raw response. */
async function createShortUrl(request, org, originalUrl) {
  return request.post(`${process.env.ZO_BASE_URL}/api/${org}/short`, {
    headers: getAuthHeaders(),
    data: { original_url: originalUrl },
  });
}

// Yesterday at hour:minute local time, so a range there is finished and within one day.
function yesterdayAtUs(hour, minute = 0) {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  d.setHours(hour, minute, 0, 0);
  return d.getTime() * 1000;
}

function localDateYmd(us) {
  const d = new Date(us / 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function rerunWindowRows({ recent, older, errors, infos }) {
  const nowUs = Date.now() * 1000;
  const rows = [];
  for (let i = 0; i < recent; i++)
    rows.push({ _timestamp: nowUs - (0.5 + i * 0.25) * MINUTE_US, age: 'recent', level: 'info' });
  for (let i = 0; i < older; i++)
    rows.push({ _timestamp: nowUs - (20 + i * 0.5) * MINUTE_US, age: 'older', level: 'info' });
  for (let i = 0; i < errors + infos; i++)
    rows.push({
      _timestamp: nowUs - (0.25 + (i % 10) * 0.2) * MINUTE_US - i * 1000,
      age: 'burst',
      level: i < errors ? 'error' : 'warn',
    });
  return rows;
}

function messageRows(stream, newestUs, count = 3) {
  return Array.from({ length: count }, (_, i) => ({
    _timestamp: newestUs - i * 1e6,
    message: `${stream} row ${i}`,
  }));
}

function serviceCountRows(counts) {
  const nowUs = Date.now() * 1000;
  return Object.entries(counts).flatMap(([service, count]) =>
    Array.from({ length: count }, (_, i) => ({ _timestamp: nowUs - (5 + (i % 40)) * MINUTE_US, service })),
  );
}

function serviceStatusRows(counts, status) {
  const nowUs = Date.now() * 1000;
  const rows = [];
  for (const [service, count] of Object.entries(counts)) {
    for (let i = 0; i < count; i++) {
      rows.push({
        _timestamp: nowUs - 60e6 - rows.length * 1000,
        service,
        status: status[service],
        message: `request from ${service} status ${status[service]}`,
      });
    }
  }
  return rows;
}

function serviceInfoRows(count, service) {
  const nowUs = Date.now() * 1000;
  return Array.from({ length: count }, (_, i) => ({ _timestamp: nowUs - 60e6 - i * 1e6, service, level: 'info' }));
}

/** `withField` rows carrying `field: value`, then `withoutField` rows that lack the field, all a minute or more old. */
function fieldPresenceRows(field, value, withField, withoutField) {
  const nowUs = Date.now() * 1000;
  const rows = [];
  for (let i = 0; i < withField; i++) rows.push({ _timestamp: nowUs - 60e6 - i * 1000, level: 'info', [field]: value });
  for (let i = 0; i < withoutField; i++) rows.push({ _timestamp: nowUs - 90e6 - i * 1000, level: 'info' });
  return rows;
}

function chartTotal(hits) {
  return hits.reduce(
    (sum, hit) =>
      sum +
      Object.values(hit)
        .filter((v) => typeof v === 'number')
        .reduce((a, b) => a + b, 0),
    0,
  );
}

module.exports = {
  MINUTE_US,
  deleteStreamOrFail,
  deleteStreamIfPresent,
  deleteSavedViewOrFail,
  createShortUrl,
  yesterdayAtUs,
  localDateYmd,
  rerunWindowRows,
  serviceCountRows,
  serviceStatusRows,
  serviceInfoRows,
  fieldPresenceRows,
  chartTotal,
  classifySearch,
  trackSearches,
  ingestRows,
  ingestMetricSamples,
  decodeSearchSql,
  columnOfCsv,
  waitForSearchable,
  waitForStats,
  logsStreamExists,
  messageRows,
  estimateMb,
  readConfig,
};
