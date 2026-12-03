// tracesQueryFailure.spec.js
// Traces shows why a query failed: function_error banners, memory card, range clamp, count failure.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { getAuthHeaders } = require('../utils/cloud-auth.js');
const { orgId } = require('../utils/traces-api.js');
const {
  hexId,
  otlpAttr,
  otlpSpan,
  uniqueTraceStream,
  ingestSpansAndWait,
  deleteTraceStream,
} = require('../../pages/tracesPages/tracesFixtures.js');

const HOUR_US = 3600 * 1e6;
const SERVICES = ['svc-cart', 'svc-checkout', 'svc-frontend', 'svc-payment', 'svc-search'];
const SPANS_PER_SERVICE = 8;
const PARTIAL = 'Please be aware that the response is based on partial data';
// Wording as the server sends it in function_error (checked on a local backend).
const DIVIDE_BY_ZERO = [
  "code: 'Internal error', message: \"External error: Arrow error: Divide by zero error\"",
  PARTIAL,
];
const CAST_FAILED = [
  "code: 'Internal error', message: \"External error: Parquet error: External: Compute error: " +
    "Error evaluating filter predicate: ArrowError(CastError(\\\"Cannot cast string 'POST /reserve' " +
    "to value of Int64 type\\\"), Some(\\\"\\\"))\"",
  PARTIAL,
];
const OUT_OF_MEMORY =
  'Resources exhausted: Failed to allocate additional 268435456 bytes for ' +
  'GroupedHashAggregateStream[0] with 0 bytes already allocated for this reservation';
const RANGE_CLAMP = `${PARTIAL} \n reached max query range limit`;
const SEARCH_STREAM = /\/_search_stream\?/;
const apiBase = () =>
  (process.env.ZO_API_URL || process.env.INGESTION_URL || process.env.ZO_BASE_URL || '').replace(/\/+$/, '');

/** The decoded SQL, window and paging of a `_search_stream` request, or null for any other call. */
function searchOf(request) {
  if (request.method() !== 'POST' || !SEARCH_STREAM.test(request.url())) return null;
  const body = request.postDataJSON?.() ?? null;
  const query = body?.query ?? {};
  if (typeof query.sql !== 'string') return null;
  const sql = body.encoding === 'base64' ? Buffer.from(query.sql, 'base64').toString('utf8') : query.sql;
  return { sql, start: query.start_time, end: query.end_time, from: query.from ?? 0, size: query.size ?? 0, url: request.url() };
}

// Same events, order and metadata keys as a real `_search_stream` answer.
function sseBody(q, { hits = [], function_error, is_partial = false, ...extra } = {}) {
  const results = {
    took: 12,
    took_detail: { total: 12, cache_took: 0, file_list_took: 0, wait_in_queue: 0, idx_took: 0, search_took: 11 },
    hits: [],
    total: hits.length,
    from: q.from,
    size: q.size,
    cached_ratio: 0,
    scan_size: 0,
    idx_scan_size: 0,
    scan_records: hits.length,
    trace_id: hexId(16),
    ...(function_error ? { function_error } : {}),
    is_partial,
    result_cache_ratio: 0,
    work_group: 'short',
    is_histogram_eligible: true,
    peak_memory_usage: 0.0,
    ...extra,
  };
  const meta = { results, streaming_aggs: false, time_offset: { start_time: q.start, end_time: q.end } };
  return (
    'event: progress\ndata: {"percent":0}\n\n' +
    `event: search_response_metadata\ndata: ${JSON.stringify(meta)}\n\n` +
    `event: search_response_hits\ndata: ${JSON.stringify({ hits })}\n\n` +
    'event: progress\ndata: {"percent":100}\n\n' +
    'data: [[DONE]]\n\n'
  );
}

// In CI the UI and API share one origin; locally the dev server calls the API cross-origin.
function corsHeaders(request) {
  const origin = request.headers()['origin'];
  return origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' } : {};
}

const streamed = (patch) => async (route, q) =>
  route.fulfill({
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...corsHeaders(route.request()) },
    body: sseBody(q, typeof patch === 'function' ? patch(q) : patch),
  });

// Runs the real query, then answers with its hits plus the given metadata.
const withRealHits = (patch) => async (route, q) => {
  const real = await (await route.fetch()).text();
  const hits = [];
  for (const block of real.split('\n\n')) {
    if (!block.startsWith('event: search_response_hits')) continue;
    hits.push(...(JSON.parse(block.slice(block.indexOf('data: ') + 6)).hits || []));
  }
  await streamed({ ...(typeof patch === 'function' ? patch(q) : patch), hits })(route, q);
};

const failsWith = (status, message) => async (route) =>
  route.fulfill({
    status,
    headers: { 'content-type': 'application/json', ...corsHeaders(route.request()) },
    body: JSON.stringify({ code: status, message, error_detail: '' }),
  });

const streamError = (code, message) => async (route) =>
  route.fulfill({
    status: 200,
    headers: { 'content-type': 'text/event-stream', ...corsHeaders(route.request()) },
    body:
      'event: progress\ndata: {"percent":0}\n\n' +
      `event: error\ndata: ${JSON.stringify({ code, message, error_detail: '' })}\n\n`,
  });

/** Answers the search requests `pick` selects with `answer`; every other call goes to the server. */
async function routeSearch(page, pick, answer) {
  await page.route(SEARCH_STREAM, async (route) => {
    const q = searchOf(route.request());
    if (!q || !pick(q)) return route.fallback();
    await answer(route, q);
  });
}

/** Collects the search requests sent from now on. */
function recordSearches(page) {
  const sent = [];
  page.on('request', (request) => {
    const q = searchOf(request);
    if (q) sent.push(q);
  });
  return sent;
}

function spansFor(service, index, nowNs) {
  return Array.from({ length: SPANS_PER_SERVICE }, (_, i) =>
    otlpSpan({
      traceId: hexId(16),
      name: i % 2 ? 'POST /reserve' : 'GET /items',
      nowNs,
      agoMs: 60000 + (index * SPANS_PER_SERVICE + i) * 15000,
      durationNs: 20000000 + i * 1000000,
      attributes: [otlpAttr('http.status_code', i % 4 ? 200 : 500), otlpAttr('user_id', `user-${i}`)],
    }),
  );
}

async function setMaxQueryRange(request, stream, hours) {
  const response = await request.put(`${apiBase()}/api/${orgId()}/streams/${stream}/settings?type=traces`, {
    headers: getAuthHeaders(),
    data: { max_query_range: hours },
  });
  expect(response.status(), `Precondition: Max Query Range ${hours}h must save on ${stream}`).toBe(200);
}

test.describe('Traces query failure display', () => {
  // One stream and its Max Query Range are shared, so the tests run in order on one worker.
  test.describe.configure({ mode: 'serial' });
  const stream = uniqueTraceStream('qfail');
  const limited = uniqueTraceStream('qfail_lim');
  const GROUPED = `SELECT service_name, count(*) AS n FROM "${stream}" GROUP BY service_name`;
  const DIVIDE = `SELECT service_name, sum(duration) / count(http_status_code) AS x FROM "${stream}" GROUP BY service_name`;
  const CAST_SQL = `SELECT * FROM "${stream}" WHERE CAST(user_id AS BIGINT) > 10`;
  const CAST_FILTER = 'CAST(operation_name AS BIGINT) > 1';
  const TYPO = `SELECT servce_name FROM "${stream}"`;
  let pm;
  let sqlOn = false;

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(180000);
    const nowNs = BigInt(Date.now()) * 1000000n;
    const request = await playwright.request.newContext();
    const byService = Object.fromEntries(SERVICES.map((s, i) => [s, spansFor(s, i, nowNs)]));
    await ingestSpansAndWait(request, stream, byService);
    await ingestSpansAndWait(request, limited, { 'svc-limited': spansFor('svc-limited', 0, nowNs) });
    await setMaxQueryRange(request, limited, 1);
    await request.dispose();
  });

  test.afterAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    await setMaxQueryRange(request, limited, 0).catch(() => {});
    await deleteTraceStream(request, stream);
    await deleteTraceStream(request, limited);
    await request.dispose();
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    pm = new PageManager(page);
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  // A direct link skips the nav rail, whose hover flyout can cover the stream picker.
  async function openSpans(page, streamName = stream, period = '15m') {
    await navigateToBase(page);
    await page.goto(
      `${process.env.ZO_BASE_URL}/web/traces?org_identifier=${orgId()}&stream=${encodeURIComponent(streamName)}&period=${period}&tab=spans`,
    );
    // A cold dev server can take longer than the 10 s toggle check to mount the page.
    await expect(page.locator(pm.tracesPage.queryEditor)).toBeVisible({ timeout: 30000 });
    await pm.tracesPage.expectSpansModeActive();
    await expect(page.locator('[data-test="log-search-index-list-select-stream-trigger"]')).toHaveAttribute(
      'data-test-selected-value',
      streamName,
      { timeout: 20000 },
    );
    sqlOn = false;
  }

  // A null range keeps the picker as it is.
  async function runSql(sql, range = '1h') {
    if (!sqlOn) {
      await pm.tracesPage.toggleSqlModeFromToolbar();
      await pm.tracesPage.expectSqlMode(true);
      sqlOn = true;
    }
    await pm.tracesPage.setQueryEditorValue(sql);
    if (range) await pm.tracesPage.setTimeRange(range);
    await pm.tracesPage.clickRunQuery();
  }

  async function runFilter(filter, range = '1h') {
    await pm.tracesPage.setQueryEditorValue(filter);
    await pm.tracesPage.setTimeRange(range);
    await pm.tracesPage.clickRunQuery();
  }

  test('P1: AC-1 AC-13 A divide-by-zero answer with no rows shows the open warning banner over the empty state', {
    tag: ['@tracesQueryFailure', '@traces', '@P1', '@all'],
  }, async ({ page }) => {
    await routeSearch(page, (q) => q.sql === DIVIDE, streamed({ function_error: DIVIDE_BY_ZERO, is_partial: true }));
    await openSpans(page);
    await runSql(DIVIDE);

    const banner = pm.tracesPage.getNoEventsQueryError();
    await expect(banner).toBeVisible({ timeout: 20000 });
    await expect(banner).toHaveAttribute('role', 'alert');
    await expect(banner).toContainText('Query execution warning');
    await expect(banner).toContainText('Divide by zero');
    await expect(pm.tracesPage.getNoEventsState()).toBeVisible();
    await expect(pm.tracesPage.getSqlPartialIcon()).toHaveCount(0);
    await expect(pm.tracesPage.getFunctionErrorStrip()).toHaveCount(0);
  });

  test('P1: AC-3 Rows with a function_error keep rows, charts and the results bar under a collapsed strip', {
    tag: ['@tracesQueryFailure', '@traces', '@P1', '@all'],
  }, async ({ page }) => {
    await routeSearch(page, (q) => q.sql === GROUPED, withRealHits({ function_error: DIVIDE_BY_ZERO, is_partial: true }));
    await openSpans(page);
    await runSql(GROUPED);

    const strip = pm.tracesPage.getFunctionErrorStrip();
    await expect(strip).toBeVisible({ timeout: 20000 });
    await expect(strip).toHaveAttribute('role', 'alert');
    await expect(strip).toContainText('Query execution warning');
    await expect(strip.getByText('Divide by zero')).toBeHidden();
    await expect(pm.tracesPage.getSqlResultTable()).toContainText('svc-cart');
    await expect(pm.tracesPage.getRedMetricsDashboard()).toBeVisible();
    await expect(pm.tracesPage.getSectionHeader()).toBeVisible();
    await expect(pm.tracesPage.getSqlPartialIcon()).toHaveCount(0);

    await pm.tracesPage.getFunctionErrorToggle().getByRole('button').first().click();
    await expect(strip.getByText(/Divide by zero/)).toBeVisible();
  });

  test('P1: AC-4 A CAST failure names its reason in filter mode and in SQL mode', {
    tag: ['@tracesQueryFailure', '@traces', '@P1', '@all'],
  }, async ({ page }) => {
    await routeSearch(page, (q) => q.sql.includes('CAST('), streamed({ function_error: CAST_FAILED, is_partial: true }));
    await openSpans(page);

    await runFilter(CAST_FILTER);
    const banner = pm.tracesPage.getNoEventsQueryError();
    await expect(banner).toBeVisible({ timeout: 20000 });
    await expect(banner).toContainText("Cannot cast string 'POST /reserve' to value of Int64 type");

    await runSql(CAST_SQL);
    await expect(banner).toBeVisible({ timeout: 20000 });
    await expect(banner).toContainText("Cannot cast string 'POST /reserve' to value of Int64 type");
    await expect(pm.tracesPage.getSqlPartialIcon()).toHaveCount(0);
  });

  const memoryCases = [
    { name: 'a 500 on Past 1 Hour in SQL mode', mode: 'sql', range: '1h', lastHour: false, answer: failsWith(500, OUT_OF_MEMORY) },
    {
      name: 'a 200 function_error on Past 6 Days in SQL mode',
      mode: 'sql',
      range: '6d',
      lastHour: true,
      answer: streamed({ function_error: [`code: 'Internal error', message: "${OUT_OF_MEMORY}"`, PARTIAL], is_partial: true }),
    },
    { name: 'a 500 on Past 6 Days in filter mode', mode: 'filter', range: '6d', lastHour: true, answer: failsWith(500, OUT_OF_MEMORY) },
  ];
  for (const c of memoryCases) {
    test(`P1: AC-5 Out of memory as ${c.name} shows the memory card${c.lastHour ? ' with Use last 1 hour' : ' with no range action'}`, {
      tag: ['@tracesQueryFailure', '@traces', '@P1', '@all'],
    }, async ({ page }) => {
      const filter = "service_name = 'svc-cart'";
      const isRows = (q) => (c.mode === 'sql' ? q.sql === GROUPED : /^SELECT \* FROM/.test(q.sql) && q.sql.includes(filter));
      await routeSearch(page, isRows, c.answer);
      await openSpans(page);
      if (c.mode === 'sql') await runSql(GROUPED, c.range);
      else await runFilter(filter, c.range);

      await expect(pm.tracesPage.getSqlErrorState()).toBeVisible({ timeout: 20000 });
      await expect(pm.tracesPage.getQueryErrorTitle()).toHaveText('This query ran out of memory');
      await expect(pm.tracesPage.getSqlErrorState()).toContainText('Select fewer fields');
      await expect(pm.tracesPage.getLastHourFixCard()).toHaveCount(c.lastHour ? 1 : 0);
    });
  }

  test('P1: AC-6 A failed run on a new range drops the old rows, and Use last 1 hour brings rows back', {
    tag: ['@tracesQueryFailure', '@traces', '@P1', '@all'],
  }, async ({ page }) => {
    await openSpans(page);
    await runSql(GROUPED, '1h');
    await expect(pm.tracesPage.getSqlResultTable()).toContainText('svc-cart', { timeout: 20000 });

    await routeSearch(page, (q) => q.sql === GROUPED && q.end - q.start > 2 * HOUR_US, failsWith(500, OUT_OF_MEMORY));
    await pm.tracesPage.setTimeRange('6d');
    await pm.tracesPage.clickRunQuery();

    await expect(pm.tracesPage.getLastHourFixCard()).toBeVisible({ timeout: 20000 });
    await expect(pm.tracesPage.getQueryErrorTitle()).toHaveText('This query ran out of memory');
    await expect(pm.tracesPage.getSqlResultTable()).toHaveCount(0);

    await pm.tracesPage.getLastHourFixCard().click();
    await expect(pm.tracesPage.getSqlResultTable()).toContainText('svc-cart', { timeout: 20000 });
    await expect(pm.tracesPage.getSqlErrorState()).toHaveCount(0);
    await expect(pm.tracesPage.getDateTimeButton()).toContainText('Past 1 Hour');
  });

  for (const mode of ['filter', 'sql']) {
    test(`P1: AC-8 A 6 hour pick carried to a stream limited to 1 hour runs the last hour in ${mode} mode`, {
      tag: ['@tracesQueryFailure', '@traces', '@P1', '@all'],
    }, async ({ page }) => {
      // The stream switch rebuilds the window from the URL, which takes a pick only on Run.
      await openSpans(page, stream, '6h');
      await expect(pm.tracesPage.getDateTimeButton()).toContainText('Past 6 Hours');
      await pm.tracesPage.selectTraceStream(limited);
      await expect(pm.tracesPage.getDateTimeButton()).toContainText('Past 1 Hour', { timeout: 20000 });

      const sent = recordSearches(page);
      const rowsSql = `SELECT service_name, count(*) AS n FROM "${limited}" GROUP BY service_name`;
      if (mode === 'sql') await runSql(rowsSql, null);
      else await pm.tracesPage.clickRunQuery();

      const isRows = (q) => (mode === 'sql' ? q.sql === rowsSql : /^SELECT \* FROM/.test(q.sql));
      const isChart = (q) => /histogram\(/i.test(q.sql);
      await expect.poll(() => sent.some(isRows) && sent.some(isChart), { timeout: 20000 }).toBe(true);
      for (const q of sent.filter((q) => q.sql.includes(limited) && (isRows(q) || isChart(q)))) {
        expect(q.end - q.start, `${q.sql.slice(0, 60)} must span the last hour`).toBeLessThanOrEqual(HOUR_US + 60e6);
      }
      await expect(pm.tracesPage.getDateTimeButton()).toContainText('Past 1 Hour');
      await expect(pm.tracesPage.getSqlPartialIcon()).toHaveCount(0);
    });
  }

  test('P1: AC-8 A link with Past 6 Hours to a stream limited to 1 hour runs the last hour and says so', {
    tag: ['@tracesQueryFailure', '@traces', '@P1', '@all'],
  }, async ({ page }) => {
    const sent = recordSearches(page);
    await openSpans(page, limited, '6h');

    await expect(page.getByText('Selected range exceeds the 1-hour limit').first()).toBeVisible({ timeout: 20000 });
    await expect(pm.tracesPage.getDateTimeButton()).toContainText('Past 1 Hour');
    await expect.poll(() => sent.some((q) => q.sql.includes(limited)), { timeout: 20000 }).toBe(true);
    for (const q of sent.filter((q) => q.sql.includes(limited))) {
      expect(q.end - q.start, `${q.sql.slice(0, 60)} must span the last hour`).toBeLessThanOrEqual(HOUR_US + 60e6);
    }
  });

  test('P1: AC-8 A server range clamp moves the picker and the charts to the returned range', {
    tag: ['@tracesQueryFailure', '@traces', '@P1', '@all'],
  }, async ({ page }) => {
    let clamped = null;
    await routeSearch(page, (q) => q.sql === GROUPED, withRealHits((q) => {
      clamped = { start: q.end - HOUR_US, end: q.end };
      return { function_error: [RANGE_CLAMP], is_partial: true, new_start_time: clamped.start, new_end_time: clamped.end };
    }));
    await openSpans(page);
    const sent = recordSearches(page);
    await runSql(GROUPED, '6h');

    const strip = pm.tracesPage.getFunctionErrorStrip();
    await expect(strip).toBeVisible({ timeout: 20000 });
    await pm.tracesPage.getFunctionErrorToggle().getByRole('button').first().click();
    await expect(strip).toContainText('reached max query range limit');
    await expect(strip).toContainText('Data returned for');
    await expect(pm.tracesPage.getSqlPartialIcon()).toHaveCount(0);
    await expect(pm.tracesPage.getDateTimeButton()).toContainText(/\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} - /);
    await expect
      .poll(() => sent.some((q) => /histogram\(/i.test(q.sql) && q.start === clamped.start && q.end === clamped.end), {
        timeout: 20000,
        message: 'the charts must reload on the range the server returned',
      })
      .toBe(true);
  });

  test('P1: AC-9 A failed count keeps the rows and the pager, and Next reaches rows 26 to 50', {
    tag: ['@tracesQueryFailure', '@traces', '@P1', '@all'],
  }, async ({ page }) => {
    await routeSearch(page, (q) => /^select count\(\*\) as span_count/.test(q.sql) && q.sql.includes(stream), failsWith(500, 'Internal error'));
    await openSpans(page);
    const sent = recordSearches(page);
    await runFilter('');

    await expect(pm.tracesPage.getCountUnavailableNote()).toBeVisible({ timeout: 20000 });
    await expect(pm.tracesPage.getCountUnavailableNote()).toContainText('Total count unavailable');
    await expect(pm.tracesPage.getTraceResultRows()).toHaveCount(25);
    await expect(pm.tracesPage.getPaginationPage(2)).toBeVisible();

    await pm.tracesPage.clickResultPaginationNext();
    await expect.poll(() => sent.some((q) => /^SELECT \* FROM/.test(q.sql) && q.from === 25), { timeout: 20000 }).toBe(true);
    await expect(pm.tracesPage.getTraceResultRows()).toHaveCount(SERVICES.length * SPANS_PER_SERVICE - 25, { timeout: 20000 });
    await expect(pm.tracesPage.getPaginationPage(3)).toHaveCount(0);
  });

  test('P1: AC-10 A failure after the SQL was edited mid-run keeps the edit and draws no charts', {
    tag: ['@tracesQueryFailure', '@traces', '@P1', '@all'],
  }, async ({ page }) => {
    let arrived;
    const requestArrived = new Promise((resolve) => (arrived = resolve));
    let release;
    const released = new Promise((resolve) => (release = resolve));
    await routeSearch(page, (q) => q.sql === GROUPED, async (route, q) => {
      arrived();
      await released;
      await streamError(400, `Search field not found: Schema error: No field named servce_name.`)(route, q);
    });
    await openSpans(page);
    await runSql(GROUPED);
    await requestArrived;
    const edited = `${GROUPED} ORDER BY n DESC`;
    await pm.tracesPage.setQueryEditorValue(edited);
    release();

    await expect(pm.tracesPage.getSearchErrorMessage()).toBeVisible({ timeout: 20000 });
    await expect(pm.tracesPage.getSearchErrorMessage()).toContainText('servce_name');
    await pm.tracesPage.expectQueryEditorValue(edited);
    await expect(pm.tracesPage.getRedMetricsDashboard()).toHaveCount(0);
  });

  test('P1: AC-11 At 720x450 the SQL error shows without scrolling', {
    tag: ['@tracesQueryFailure', '@traces', '@P1', '@all'],
  }, async ({ page }) => {
    await openSpans(page);
    await page.setViewportSize({ width: 720, height: 450 });
    await runSql(TYPO);
    await expect(pm.tracesPage.getSqlErrorState()).toBeVisible({ timeout: 20000 });

    await expect(pm.tracesPage.getQueryErrorTitle()).toBeInViewport();
    await expect(pm.tracesPage.getRedMetricsDashboard()).toHaveCount(0);
    await expect(pm.tracesPage.getFunctionErrorStrip()).toHaveCount(0);
  });

  test('P1: AC-12 AC-13 Good, failing, good: the error replaces the charts and results bar, then both come back', {
    tag: ['@tracesQueryFailure', '@traces', '@P1', '@all'],
  }, async ({ page }) => {
    await openSpans(page);
    await runSql(GROUPED);
    await expect(pm.tracesPage.getSqlResultTable()).toContainText('svc-cart', { timeout: 20000 });
    await expect(pm.tracesPage.getRedMetricsDashboard()).toBeVisible();
    await expect(pm.tracesPage.getSectionHeader()).toBeVisible();
    await expect.poll(() => pm.tracesPage.getRegionAnnouncer().textContent(), { timeout: 10000 }).toContain(`${SERVICES.length} rows found`);

    await runSql(TYPO);
    await expect(pm.tracesPage.getSearchErrorMessage()).toBeVisible({ timeout: 20000 });
    await expect(pm.tracesPage.getSearchErrorAlert()).toHaveAttribute('role', 'alert');
    await expect(pm.tracesPage.getSearchErrorAlert()).toContainText('servce_name');
    await expect(pm.tracesPage.getRedMetricsDashboard()).toHaveCount(0);
    await expect(pm.tracesPage.getSectionHeader()).toHaveCount(0);

    await runSql(GROUPED);
    await expect(pm.tracesPage.getSqlResultTable()).toContainText('svc-cart', { timeout: 20000 });
    await expect(pm.tracesPage.getRedMetricsDashboard()).toBeVisible();
    await expect(pm.tracesPage.getSectionHeader()).toBeVisible();
    await expect(pm.tracesPage.getSearchErrorMessage()).toHaveCount(0);
  });

  test('P2: AC-13 A Group by result is announced in groups', {
    tag: ['@tracesQueryFailure', '@traces', '@P2', '@all'],
  }, async ({ page }) => {
    await openSpans(page);
    await expect(pm.tracesPage.getRedMetricsDashboard()).toBeVisible({ timeout: 20000 });
    await pm.tracesPage.pickGroupBy('service_name');
    await expect(pm.tracesPage.getGroupsTable()).toContainText('svc-cart', { timeout: 20000 });
    await expect.poll(() => pm.tracesPage.getRegionAnnouncer().textContent(), { timeout: 10000 }).toContain(`${SERVICES.length} groups found`);
  });

  test('P2: AC-14 Troubleshoot this query sends the error and its detail to the assistant', {
    tag: ['@tracesQueryFailure', '@traces', '@P2', '@all'],
  }, async ({ page, request }) => {
    const config = await (await request.get(`${apiBase()}/config`, { headers: getAuthHeaders() })).json();
    test.skip(config.ai_enabled !== true, 'The AI assistant is not enabled on this server (OSS); vitest covers the door payloads.');

    const SUM_SQL = `SELECT service_name, sum(operation_name) AS n FROM "${stream}" GROUP BY service_name`;
    let aiBody = null;
    await page.route(/\/ai\/chat_stream/, async (route) => {
      aiBody = route.request().postData() ?? '';
      await route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream', ...corsHeaders(route.request()) }, body: 'data: [[DONE]]\n\n' });
    });
    await openSpans(page);
    await runSql(SUM_SQL);
    await expect(pm.tracesPage.getSqlErrorState()).toBeVisible({ timeout: 20000 });
    await pm.tracesPage.getQueryErrorTroubleshootDoor().click();

    await expect.poll(() => aiBody, { timeout: 20000 }).not.toBeNull();
    expect(aiBody).toContain('sum(operation_name)');
    expect(aiBody).not.toContain('ran successfully but returned no results');
  });

  test('P2: AC-15 Logs still shows its own Query execution warning for a function_error', {
    tag: ['@tracesQueryFailure', '@traces', '@logs', '@P2', '@all'],
  }, async ({ page }) => {
    const logsSql = 'SELECT CAST(message AS BIGINT) AS x FROM "e2e_automate"';
    await routeSearch(page, (q) => q.sql.includes('CAST(message AS BIGINT)'), streamed({ function_error: CAST_FAILED, is_partial: true }));
    await navigateToBase(page);
    // Logs runs a linked query on load, so a Run click here would cancel it.
    const query = encodeURIComponent(Buffer.from(logsSql).toString('base64'));
    await page.goto(
      `${process.env.ZO_BASE_URL}/web/logs?org_identifier=${orgId()}&stream_type=logs&stream=e2e_automate&period=15m&sql_mode=true&query=${query}`,
    );

    const banner = page.locator('[data-test="logs-no-events-query-error"]');
    await expect(banner).toBeVisible({ timeout: 20000 });
    await expect(banner).toContainText("Cannot cast string 'POST /reserve'");
  });
});
