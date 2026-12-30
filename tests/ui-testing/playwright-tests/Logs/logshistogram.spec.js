const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const logData = require('../../fixtures/log.json');
const { ingestTestData } = require('../utils/data-ingestion.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');
const { ingestRows, waitForSearchable, deleteStreamOrFail } = require('../utils/auto-run-helpers.js');
const { uniqueSuffix } = require('../utils/unique-suffix.js');

test.describe("Logs Histogram testcases", () => {
  test.describe.configure({ mode: 'parallel' });
  let pm; // Page Manager instance

  test.beforeEach(async ({ page }, testInfo) => {
    // Initialize test setup
    testLogger.testStart(testInfo.title, testInfo.file);

    // Navigate to base URL with authentication
    await navigateToBase(page);
    pm = new PageManager(page);

    // Data ingestion for histogram testing (preserve exact logic)
    await ingestTestData(page);

    // Navigate to logs page and setup for histogram testing
    await page.goto(
      `${logData.logsUrl}?org_identifier=${getOrgIdentifier()}`
    );
    await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});

    await pm.logsPage.selectStream("e2e_automate");
    // The pick starts an auto-run search that can outlast the refresh button's idle wait on slow envs.
    await pm.logsPage.waitForPickedStreamSettled("e2e_automate", 90000);

    // With Auto Run on (cloud default), a toggle, query edit or time pick starts a search that a later refresh click cancels.
    await pm.logsPage.disableAutoRun();

    // Wait for initial search to complete
    const orgName = getOrgIdentifier();
    const allsearch = page.waitForResponse(`**/api/${orgName}/_search**`, { timeout: 60000 });
    await pm.logsPage.clickRefreshButton();
    await allsearch;

    testLogger.info('Histogram test setup completed');
  });

  test.afterEach(async () => {
    try {
      // await pm.commonActions.flipStreaming();
      testLogger.info('Streaming flipped after test');
    } catch (error) {
      testLogger.warn('Streaming flip failed', { error: error.message });
    }
  });

  test("Verify error handling and no results found with histogram", {
    tag: ['@histogram', '@all', '@logs', '@P1']
  }, async ({ page }) => {
    testLogger.info('Testing error handling and no results found with histogram');

    const orgName = getOrgIdentifier();

    // Ensure histogram is ON
    const isHistogramOn = await pm.logsPage.isHistogramOn();
    if (!isHistogramOn) {
      await pm.logsPage.toggleHistogram();
    }

    // Step 1: FTS mode — match_all with no-results string
    await pm.logsPage.ensureFTSMode();
    await pm.logsPage.clearAndFillQueryEditor("match_all('asdukiabnfnsajkn')");
    // clearAndFillQueryEditor only fills the Monaco input; the value reaches the Vue
    // store on a debounce. Without waiting, clickRefresh() below can run the PREVIOUS
    // (valid) query, which returns results instead of the no-events state, so
    // clickErrorMessage() finds no error/no-results element and throws (flaky in CI).
    await pm.logsPage.waitForQueryEditorValue("match_all('asdukiabnfnsajkn')");
    await pm.logsPage.setDateTimeFilter();
    const ftsResponse = page.waitForResponse(`**/api/${orgName}/_search**`, { timeout: 60000 });
    await pm.logsPage.clickRefresh();
    await ftsResponse;
    await pm.logsPage.clickErrorMessage();

    // Step 2: SQL mode — query that returns 0 rows
    // Use double quotes for the table identifier (DataFusion requires this).
    // code > 99999 is impossible for any HTTP status code so results are always 0.
    await pm.logsPage.ensureSQLMode();
    await pm.logsPage.clearAndFillQueryEditor('SELECT * FROM "e2e_automate" WHERE code > 99999');
    // Ensure the new SQL query has propagated to the store before running, otherwise
    // the prior query may execute and clickNoDataFound() won't find the empty state.
    await pm.logsPage.waitForQueryEditorValue('code > 99999');
    const sqlResponse = page.waitForResponse(`**/api/${orgName}/_search**`, { timeout: 60000 });
    await pm.logsPage.clickRefresh();
    await sqlResponse;
    await pm.logsPage.clickNoDataFound();

    await pm.logsPage.enableAutoRun();

    testLogger.info('Error handling and no results verification completed');
  });

  test("Verify error handling with histogram toggle off and on", {
    tag: ['@histogram', '@all', '@logs', '@P1']
  }, async ({ page }) => {
    testLogger.info('Testing error handling with histogram toggle off and on');

    const orgName = getOrgIdentifier();

    // Ensure histogram is OFF
    const isHistogramOn = await pm.logsPage.isHistogramOn();
    if (isHistogramOn) {
      await pm.logsPage.toggleHistogram();
    }

    // Step 1: FTS mode — match_all with no-results string, histogram OFF
    await pm.logsPage.ensureFTSMode();
    await pm.logsPage.clearAndFillQueryEditor("match_all('asdukiabnfnsajkn')");
    // clearAndFillQueryEditor only fills the Monaco input; the value reaches the Vue
    // store on a debounce. Without waiting, clickRefresh() below can run the PREVIOUS
    // (valid) query, which returns results instead of the no-events state, so
    // clickErrorMessage() finds no error/no-results element and throws (flaky in CI).
    await pm.logsPage.waitForQueryEditorValue("match_all('asdukiabnfnsajkn')");
    await pm.logsPage.setDateTimeFilter();
    const ftsResponse = page.waitForResponse(`**/api/${orgName}/_search**`, { timeout: 60000 });
    await pm.logsPage.clickRefresh();
    await ftsResponse;
    await pm.logsPage.clickErrorMessage();

    // Toggle histogram ON
    await pm.logsPage.toggleHistogram();

    // Step 2: SQL mode — query that returns 0 rows, histogram ON
    // Use double quotes for the table identifier (DataFusion requires this).
    // code > 99999 is impossible for any HTTP status code so results are always 0.
    await pm.logsPage.ensureSQLMode();
    await pm.logsPage.clearAndFillQueryEditor('SELECT * FROM "e2e_automate" WHERE code > 99999');
    // Ensure the new SQL query has propagated to the store before running, otherwise
    // the prior query may execute and clickNoDataFound() won't find the empty state.
    await pm.logsPage.waitForQueryEditorValue('code > 99999');
    const sqlResponse = page.waitForResponse(`**/api/${orgName}/_search**`, { timeout: 60000 });
    await pm.logsPage.clickRefresh();
    await sqlResponse;
    await pm.logsPage.clickNoDataFound();

    await pm.logsPage.enableAutoRun();

    testLogger.info('Histogram toggle error handling verification completed');
  });

  test("Verify histogram toggle persistence after multiple queries", {
    tag: ['@histogram', '@all', '@logs', '@P1']
  }, async ({ page }) => {
    testLogger.info('Testing histogram toggle persistence after multiple queries');

    const orgName = getOrgIdentifier();

    // Start with histogram on
    const isHistogramOn = await pm.logsPage.isHistogramOn();
    if (!isHistogramOn) {
      await pm.logsPage.toggleHistogram();
    }

    // Run first query
    await pm.logsPage.typeQuery("SELECT * FROM 'e2e_automate' LIMIT 10");
    await pm.logsPage.setDateTimeFilter();
    // Strategic 500ms wait for SQL query processing - this is functionally necessary
    const firstSearch = page.waitForResponse(`**/api/${orgName}/_search**`, { timeout: 60000 });
    await pm.logsPage.clickRefresh();
    // Strategic 500ms wait for refresh completion - this is functionally necessary
    await firstSearch;

    // Toggle histogram off
    await pm.logsPage.toggleHistogram();
    await pm.logsPage.enableSQLMode();
    // Strategic 500ms wait for SQL mode transition - this is functionally necessary
    await pm.logsPage.enableSQLMode();

    // Run second query
    await pm.logsPage.typeQuery("SELECT count(*) FROM 'e2e_automate'");
    // Strategic 500ms wait for query processing - this is functionally necessary
    const secondSearch = page.waitForResponse(`**/api/${orgName}/_search**`, { timeout: 60000 });
    await pm.logsPage.clickRefresh();
    // Strategic 500ms wait for refresh completion - this is functionally necessary
    await secondSearch;

    // Verify histogram stays off
    await pm.logsPage.verifyHistogramState();

    testLogger.info('Histogram persistence verification completed');
  });

  test("Verify histogram toggle with empty query", {
    tag: ['@histogram', '@all', '@logs', '@P1']
  }, async ({ page }) => {
    testLogger.info('Testing histogram toggle with empty query');

    const orgName = getOrgIdentifier();

    // Start with histogram off
    const isHistogramOn = await pm.logsPage.isHistogramOn();
    if (isHistogramOn) {
      await pm.logsPage.toggleHistogram();
    }

    // Clear query and refresh
    await pm.logsPage.typeQuery("");
    await pm.logsPage.setDateTimeFilter();
    // Strategic 500ms wait for query processing - this is functionally necessary
    const searchResponse = page.waitForResponse(`**/api/${orgName}/_search**`, { timeout: 60000 });
    await pm.logsPage.clickRefresh();
    // Strategic 500ms wait for refresh completion - this is functionally necessary
    await searchResponse;

    // Toggle histogram on
    await pm.logsPage.toggleHistogram();

    // Verify histogram state
    const isHistogramOnAfterToggle = await pm.logsPage.isHistogramOn();
    expect(isHistogramOnAfterToggle).toBeTruthy();

    testLogger.info('Empty query histogram toggle verification completed');
  });

  test("Verify histogram toggle with complex query", {
    tag: ['@histogram', '@all', '@logs', '@P1']
  }, async ({ page }) => {
    testLogger.info('Testing histogram toggle with complex query');

    const orgName = getOrgIdentifier();

    // Start with histogram on
    const isHistogramOn = await pm.logsPage.isHistogramOn();
    if (!isHistogramOn) {
      await pm.logsPage.toggleHistogram();
    }

    // Run complex query
    await pm.logsPage.typeQuery("SELECT * FROM 'e2e_automate' WHERE timestamp > '2024-01-01' AND code < 400 GROUP BY code ORDER BY count(*) DESC LIMIT 5");
    await pm.logsPage.setDateTimeFilter();
    // Strategic 500ms wait for complex SQL query processing - this is functionally necessary
    const complexSearch = page.waitForResponse(`**/api/${orgName}/_search**`, { timeout: 60000 });
    await pm.logsPage.clickRefresh();
    // Strategic 500ms wait for refresh completion - this is functionally necessary
    await complexSearch;

    // Toggle histogram off and verify
    await pm.logsPage.toggleHistogram();
    const isHistogramOff = await pm.logsPage.isHistogramOn();
    expect(!isHistogramOff).toBeTruthy();

    // Run another query and verify histogram stays off
    await pm.logsPage.typeQuery("SELECT count(*) FROM 'e2e_automate'");
    // Strategic 500ms wait for query processing - this is functionally necessary
    const followupSearch = page.waitForResponse(`**/api/${orgName}/_search**`, { timeout: 60000 });
    await pm.logsPage.clickRefresh();
    // Strategic 500ms wait for refresh completion - this is functionally necessary
    await followupSearch;

    const isHistogramStillOff = await pm.logsPage.isHistogramOn();
    expect(!isHistogramStillOff).toBeTruthy();

    testLogger.info('Complex query histogram toggle verification completed');
  });
}); 

test.describe("Logs histogram in a non-UTC browser", () => {
  test.describe.configure({ mode: 'serial' });
  test.use({ timezoneId: 'Asia/Kolkata' });
  const STREAM = `lpf3_hist_${uniqueSuffix()}`;
  const STEP_MS = 10000;
  const T0 = Math.floor((Date.now() - 40 * 60000) / 60000) * 60000;
  const T_END = T0 + 15 * 60000;
  const ROWS_MS = [T0 + 125000, T0 + 453000, T0 + 892000];
  const floor10s = (ms) => Math.floor(ms / STEP_MS) * STEP_MS;
  let pm;

  test.beforeAll(async ({ request }) => {
    const rows = ROWS_MS.map((ms, i) => ({ _timestamp: ms * 1000, message: `lpf3 hist ${i}` }));
    await ingestRows(request, getOrgIdentifier(), STREAM, rows);
    await waitForSearchable(request, getOrgIdentifier(), STREAM, rows.length, 120000, 'logs', { sinceUs: ROWS_MS[0] * 1000 - 60e6 });
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, getOrgIdentifier(), STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test("In an Asia/Kolkata browser the 10-second histogram has one bucket per 10 s across the range, with rows in their UTC buckets and zeros elsewhere", {
    tag: ['@histogram', '@logs', '@P2', '@timezone']
  }, async () => {
    await pm.logsPage.openLogsWithParams(STREAM, { from: String(T0 * 1000), to: String(T_END * 1000), sql_mode: 'false', quick_mode: 'false' });
    const zones = await pm.logsActionsPage.timezones();
    expect(['Asia/Kolkata', 'Asia/Calcutta'], 'Precondition: the browser runs in India time').toContain(zones.browser);
    expect([zones.browser, ''], 'Precondition: the app displays the browser zone, not UTC').toContain(zones.stored);

    await pm.logsPage.runQueryAndWaitForResults();
    const buckets = await pm.logsActionsPage.histogramBuckets();
    const xs = buckets.map(([x]) => x);

    expect(xs.filter((x) => x < T0 || x >= T_END), 'every bucket lies inside the selected range').toEqual([]);
    expect(xs.slice(1).map((x, i) => x - xs[i]).filter((d) => d !== STEP_MS), 'buckets are contiguous 10 s steps').toEqual([]);
    expect(buckets.length, 'one 10 s bucket per step across the 15-minute range').toBe(90);
    expect(xs[0], 'the range-start bucket is drawn').toBe(T0);
    expect(buckets.filter(([, y]) => y > 0), 'each row sits in its own UTC 10 s bucket').toEqual(ROWS_MS.map((ms) => [floor10s(ms), 1]));
    expect(buckets.reduce((sum, [, y]) => sum + y, 0)).toBe(ROWS_MS.length);
  });
});

test.describe("Logs histogram for a range under 10 seconds", () => {
  test.describe.configure({ mode: 'serial' });
  const STREAM = `lpf3_hist1s_${uniqueSuffix()}`;
  const SPAN_MS = 9000;
  const hourStart = Math.floor(Date.now() / 3600000) * 3600000;
  let mid = Math.floor((Date.now() - 20 * 60000) / 60000) * 60000;
  // Minute :59 takes the other defect's path, so the in-range case must start elsewhere.
  if (new Date(mid).getUTCMinutes() === 59) mid -= 60000;
  const WINDOWS = { mid, minute59: hourStart - 10000 };
  const ROW_OFFSETS = { mid: [2000, 6000], minute59: [2000, 7000] };
  let pm;

  test.beforeAll(async ({ request }) => {
    const rows = Object.entries(WINDOWS).flatMap(([key, start]) =>
      ROW_OFFSETS[key].map((off) => ({ _timestamp: (start + off) * 1000, message: `lpf3 hist1s ${key}` })));
    await ingestRows(request, getOrgIdentifier(), STREAM, rows);
    // Timestamps are fixed at module load; once the hour rolls over they fall outside the default last-hour poll.
    await waitForSearchable(request, getOrgIdentifier(), STREAM, rows.length, 120000, 'logs', { sinceUs: Math.min(...rows.map((r) => r._timestamp)) - 60e6 });
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, getOrgIdentifier(), STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    pm = new PageManager(page);
    await pm.logsPage.captureHistogramFrames();
    await navigateToBase(page);
  });

  test("1-second buckets stay inside the selected range and include its start (#17656)", {
    tag: ['@histogram', '@logs', '@P2']
  }, async () => {
    const start = WINDOWS.mid;
    const buckets = await pm.logsActionsPage.openOneSecondWindow(pm.logsPage, STREAM, start, SPAN_MS, 2);
    const xs = buckets.map(([x]) => x);
    expect(xs.slice(1).map((x, i) => x - xs[i]).filter((d) => d !== 1000), 'Precondition: zero-fill drew contiguous 1 s buckets').toEqual([]);
    expect(buckets.filter(([, y]) => y > 0), 'Precondition: each row sits in its own 1 s bucket').toEqual(ROW_OFFSETS.mid.map((off) => [start + off, 1]));

    expect(xs.filter((x) => x < start || x >= start + SPAN_MS), 'every bucket lies inside the selected range').toEqual([]);
    expect(xs, 'the range-start bucket is drawn').toContain(start);
  });

  test("1-second buckets are zero-filled when the newest row is in UTC minute :59 (#17656)", {
    tag: ['@histogram', '@logs', '@P3']
  }, async () => {
    const start = WINDOWS.minute59;
    const buckets = await pm.logsActionsPage.openOneSecondWindow(pm.logsPage, STREAM, start, SPAN_MS, 2);
    expect(buckets.filter(([, y]) => y > 0), 'Precondition: each row sits in its own 1 s bucket').toEqual(ROW_OFFSETS.minute59.map((off) => [start + off, 1]));

    const xs = buckets.map(([x]) => x);
    expect(xs.slice(1).map((x, i) => x - xs[i]).filter((d) => d !== 1000), 'empty buckets fill the gaps at 1 s steps').toEqual([]);
    expect(buckets.length, 'one bucket per second of the range').toBe(9);
  });
});
