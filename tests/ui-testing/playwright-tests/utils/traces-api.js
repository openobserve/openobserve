// Copyright 2026 OpenObserve Inc.
/** REST plumbing for trace regression specs; every helper takes an APIRequestContext (page.request or the request fixture). */
const { expect } = require('@playwright/test');
const { getAuthHeaders, getOrgIdentifier } = require('./cloud-auth.js');
const { ingestBase } = require('./ingest-url.js');
const testLogger = require('./test-logger.js');
const { ingestWithRetry, INGEST_OUTAGE_BUDGET_MS } = require('./ingest-retry.js');

const MINUTE_US = 60 * 1000 * 1000;
const HOUR_US = 60 * MINUTE_US;

const ingestionBaseUrl = () => (process.env.INGESTION_URL || process.env.ZO_BASE_URL || '').replace(/\/+$/, '');
const apiBaseUrl = () => (process.env.ZO_BASE_URL || '').replace(/\/+$/, '');
const orgId = () => getOrgIdentifier() || process.env.ORGNAME || 'default';
const stringAttr = (key, value) => ({ key, value: { stringValue: value } });
const intAttr = (key, value) => ({ key, value: { intValue: String(value) } });

/** Ingest an OTLP/JSON `{ resourceSpans }` payload into `stream` and assert it returned 200. */
async function ingestOtlpTraces(request, stream, payload, { message = 'Precondition: traces must ingest', org = orgId() } = {}) {
  const response = await ingestWithRetry(() => request.post(`${ingestBase(ingestionBaseUrl())}/api/${org}/v1/traces`, {
    headers: { ...getAuthHeaders(), 'stream-name': stream },
    data: payload,
  }), { label: `traces ${stream}`, deadline: Date.now() + INGEST_OUTAGE_BUDGET_MS });
  expect(response.status(), message).toBe(200);
}

/** OTLP/JSON payload of one 5 ms server span of `service` that ends at `endUs`. */
function oneSpanTracePayload({ traceId, spanId, name, endUs, service }) {
  const endNs = BigInt(endUs) * 1000n;
  return {
    resourceSpans: [{
      resource: { attributes: [stringAttr('service.name', service)] },
      scopeSpans: [{
        scope: { name: 'e2e' },
        spans: [{
          traceId,
          spanId,
          name,
          kind: 2,
          startTimeUnixNano: String(endNs - 5_000_000n),
          endTimeUnixNano: String(endNs),
          attributes: [],
          status: {},
        }],
      }],
    }],
  };
}

/** OTLP/JSON payload of one 5 ms span per entry of `kinds`, all of `service`, ending a minute ago; ids start with `idPrefix`. */
function spanKindsTracePayload({ idPrefix, kinds, service }) {
  const endNs = BigInt(Date.now() - 60000) * 1000000n;
  const spans = kinds.map((kind, i) => ({
    traceId: `${idPrefix}${String(i).padStart(32 - idPrefix.length, '0')}`,
    spanId: `${idPrefix}${String(i).padStart(16 - idPrefix.length, '0')}`,
    name: `kind ${kind} span ${i}`,
    kind,
    startTimeUnixNano: String(endNs - 5000000n),
    endTimeUnixNano: String(endNs),
    attributes: [],
    status: {},
  }));
  return {
    resourceSpans: [{
      resource: { attributes: [stringAttr('service.name', service)] },
      scopeSpans: [{ scope: { name: 'e2e' }, spans }],
    }],
  };
}

/** Ingest RUM rows into `_rumdata` and assert it returned 200. */
async function ingestRumData(request, rows, { message = 'Precondition: RUM rows must ingest', org = orgId() } = {}) {
  const response = await request.post(`${ingestBase(ingestionBaseUrl())}/api/${org}/_rumdata/_json`, {
    headers: getAuthHeaders(),
    data: rows,
  });
  expect(response.status(), message).toBe(200);
}

/** Run one SQL search over [startUs, endUs] (default: the last hour, one minute ahead); `hits` is [] unless the response is OK. */
async function searchStream(request, sql, { type = 'traces', startUs, endUs, size = 100, org = orgId() } = {}) {
  const windowEndUs = endUs ?? Date.now() * 1000 + MINUTE_US;
  const windowStartUs = startUs ?? windowEndUs - HOUR_US;
  const response = await request.post(`${ingestionBaseUrl()}/api/${org}/_search?type=${type}`, {
    headers: getAuthHeaders(),
    data: { query: { sql, start_time: windowStartUs, end_time: windowEndUs, from: 0, size } },
  });
  const text = await response.text();
  return { status: response.status(), text, hits: response.ok() ? JSON.parse(text).hits || [] : [] };
}

/** Poll searchStream until `pick(result)` (default: the hit count) equals `expected`, and return the last result. */
async function waitForSearch(request, sql, { expected, message, pick = (result) => result.hits.length, timeout = 60000, ...searchOpts }) {
  let last = null;
  await expect.poll(async () => {
    last = await searchStream(request, sql, searchOpts);
    return pick(last);
  }, { timeout, intervals: [2000], message }).toBe(expected);
  return last;
}

/** Gate a one-shot page load on freshly ingested rows: wait until `stream` (optionally one trace) returns `expected` rows. */
async function waitForStreamRows(request, stream, expected, { traceId, traceIdField = 'trace_id', message, ...searchOpts } = {}) {
  const where = traceId ? ` WHERE ${traceIdField} = '${traceId}'` : '';
  return await waitForSearch(request, `SELECT * FROM "${stream}"${where}`, {
    expected,
    message: message || `Precondition: ${expected} ingested rows must be searchable in ${stream}`,
    ...searchOpts,
  });
}

/** The org's trace-id field name, which trace-to-logs links filter on; the server default when unset. */
async function orgTraceIdField(request, { org = orgId() } = {}) {
  const response = await request.get(`${apiBaseUrl()}/api/${org}/settings`, { headers: getAuthHeaders() });
  expect(response.status(), 'Precondition: org settings must be readable').toBe(200);
  return (await response.json()).data?.trace_id_field_name || 'trace_id';
}

/** Field names in a stream's schema, or [] when the schema cannot be read. */
async function streamFieldNames(request, stream, { type = 'traces', org = orgId() } = {}) {
  const response = await request.get(`${ingestionBaseUrl()}/api/${org}/streams/${stream}/schema?type=${type}`, { headers: getAuthHeaders() });
  if (!response.ok()) return [];
  return ((await response.json()).schema || []).map((field) => field.name);
}

/** Best-effort stream delete that logs a failure instead of throwing; resolves to the HTTP status (0 on a network error). */
async function deleteStream(request, stream, { type = 'traces', org = orgId() } = {}) {
  try {
    const response = await request.delete(`${ingestionBaseUrl()}/api/${org}/streams/${stream}?type=${type}`, { headers: getAuthHeaders() });
    if (response.status() === 404) testLogger.info(`${type} stream ${stream} was already absent`);
    else if (!response.ok()) testLogger.warn(`deleting ${type} stream ${stream} failed: ${response.status()} ${await response.text()}`);
    return response.status();
  } catch (e) {
    testLogger.warn(`deleting ${type} stream ${stream} failed: ${e.message}`);
    return 0;
  }
}

/** Types without user-defined schema need the empty field list. */
async function createEmptyStream(request, stream, type, { org = orgId() } = {}) {
  const response = await request.post(`${ingestionBaseUrl()}/api/${org}/streams/${stream}?type=${type}`, {
    headers: getAuthHeaders(),
    data: {
      fields: [],
      settings: { partition_keys: [], index_fields: [], full_text_search_keys: [], bloom_filter_fields: [], defined_schema_fields: [] },
    },
  });
  expect(response.status(), `Precondition: the ${type} stream must be created`).toBe(200);
}

/** Create a saved view, assert it returned 200, and resolve to its view_id. */
async function createSavedView(request, view, { message = 'Precondition: saved view must be created', org = orgId() } = {}) {
  const response = await request.post(`${apiBaseUrl()}/api/${org}/savedviews`, {
    headers: getAuthHeaders(),
    data: view,
  });
  expect(response.status(), message).toBe(200);
  return (await response.json()).view_id;
}

/** Best-effort saved-view delete for afterEach; a missing id is a no-op. */
async function deleteSavedView(request, viewId, { org = orgId() } = {}) {
  if (!viewId) return;
  await request
    .delete(`${apiBaseUrl()}/api/${org}/savedviews/${viewId}`, { headers: getAuthHeaders() })
    .catch(() => {});
}

/** Run `fn` with a fresh APIRequestContext from the `playwright` fixture, disposing it afterwards. */
async function withApiRequest(playwright, fn) {
  const request = await playwright.request.newContext();
  try {
    return await fn(request);
  } finally {
    await request.dispose();
  }
}

module.exports = {
  orgId,
  withApiRequest,
  stringAttr,
  intAttr,
  ingestOtlpTraces,
  oneSpanTracePayload,
  spanKindsTracePayload,
  ingestRumData,
  searchStream,
  waitForSearch,
  waitForStreamRows,
  orgTraceIdField,
  streamFieldNames,
  deleteStream,
  createEmptyStream,
  createSavedView,
  deleteSavedView,
};
