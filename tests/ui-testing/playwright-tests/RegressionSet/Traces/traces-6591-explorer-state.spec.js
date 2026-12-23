// traces-6591-explorer-state.spec.js
// Traces Regression — Traces Explorer state and query controls (#6591)
//
// #6591 collected eleven Traces UI defects. This file covers the six that live on
// the Explorer itself; the trace-details ones are in
// traces-6591-details-interactions.spec.js.
//
//   1  the loader was not visible on the Explorer
//   2  the query was reset when coming back from Trace Details
//   3  the results were reset the same way
//   4  the Explorer had no pagination
//   5  "No results found" was shown on the way back, over results that existed
//
// Items 2, 3 and 5 are one round trip, so they are asserted together rather than
// as three separate navigations — splitting them would triple the setup cost and
// still exercise the same transition.
//
// Item 9 ("Cancel query" after Run query) is NOT here: that button is behind
// `config.isEnterprise` in SearchBar.vue, so it cannot exist on the OSS build
// this suite runs against. It lives in traces-ent6591-cancel-query.spec.js.

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const { generateMultiHopTrace } = require('../../utils/service-graph-ingestion.js');
const { ingestOtlpTraces, waitForSearch, deleteStream } = require('../../utils/traces-api.js');

// Enough traces that the Explorer must paginate at the default page size.
const FIXTURE_TRACE_COUNT = 12;
// Its own stream: counts compared across the round trip must not drift with other shards' writes to default.
const STREAM = `e2e_6591_${Math.random().toString(36).slice(2, 8)}`;

function tracesUrl(extra = '') {
  const baseUrl = (process.env['ZO_BASE_URL'] || '').replace(/\/+$/, '');
  const org = process.env['ORGNAME'] || 'default';
  return `${baseUrl}/web/traces?stream=${STREAM}&period=1h&org_identifier=${org}&tab=spans${extra}`;
}

test.describe('Traces Explorer state (#6591)', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async ({ request }) => {
    const traces = Array.from({ length: FIXTURE_TRACE_COUNT }, () =>
      generateMultiHopTrace({ latencyMs: 40 }),
    );
    for (const trace of traces) {
      await ingestOtlpTraces(request, STREAM, trace.payload, { message: 'fixture traces must ingest' });
    }
    const spanTotal = traces
      .flatMap((trace) => trace.payload.resourceSpans)
      .reduce((sum, resource) => sum + resource.scopeSpans.reduce((n, scope) => n + scope.spans.length, 0), 0);
    await waitForSearch(request, `SELECT count(*) AS n FROM "${STREAM}"`, {
      expected: spanTotal,
      pick: (result) => Number(result.hits[0]?.n ?? 0),
      timeout: 120000,
      message: `Precondition: all ${spanTotal} fixture spans must be searchable in ${STREAM}`,
    });
    testLogger.info('Ingested Explorer fixture traces', { stream: STREAM, traces: traces.length, spans: spanTotal });
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    await page.evaluate(() => localStorage.removeItem('o2_trace_active_tab'));
    await page.goto(tracesUrl());
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test('P1: the Explorer shows a loader while it is still loading', {
    tag: ['@traces', '@regression', '@P1', '@all'],
  }, async ({ page }) => {
    // Hold the stream list open so `loadingStream` stays true long enough to
    // observe. Without this the page settles faster than any assertion can run,
    // and the test would pass against a build that renders no loader at all.
    await page.route('**/api/*/streams**', async (route) => {
      await page.waitForTimeout(5000);
      await route.continue();
    });

    await page.goto(tracesUrl());

    await expect(page.locator('[data-test="traces-search-loading"]')).toBeVisible({
      timeout: 15000,
    });

    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('P1: the query and its results survive a round trip through Trace Details', {
    tag: ['@traces', '@regression', '@P1', '@all'],
  }, async ({ page }) => {
    // A filter that is visibly the user's own, so "preserved" cannot be confused
    // with "reset to the default empty query".
    await page.locator('[data-test="log-search-expand-service_name-field-btn"]').click();
    await page.locator('[data-test^="logs-search-subfield-add-service_name-"]').first().waitFor({
      state: 'visible',
      timeout: 20000,
    });
    await page.locator('[data-test^="logs-search-subfield-add-service_name-"]').first().click();
    await page.getByRole('button', { name: 'Run query' }).first().click();
    await page.waitForTimeout(4000);

    const editorBefore = (await page.locator('.monaco-editor').first().innerText()).trim();
    const countBadge = page.locator('[data-test="traces-count-badge"]');
    const countBefore = (await countBadge.innerText()).trim();
    expect(editorBefore, 'precondition: a filter is applied').toContain('service_name');
    expect(countBefore, 'precondition: the result count is shown').toMatch(/\d/);

    await page.locator('table tbody tr').first().locator('td').nth(1).click();
    await expect(page).toHaveURL(/trace-details/, { timeout: 30000 });

    await page.goBack();
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(3000);

    // Item 2: the query is still the user's.
    const editorAfter = (await page.locator('.monaco-editor').first().innerText()).trim();
    expect(editorAfter).toBe(editorBefore);

    // Item 3: the results came back with it.
    await expect(page.locator('table tbody tr').first()).toBeVisible({ timeout: 30000 });
    // Compare the count, not the whole header: its data-age label ticks ("just now" → "6s ago").
    await expect(countBadge).toHaveText(countBefore, { timeout: 30000 });

    // Item 5: and no empty-state was painted over them.
    const saysNoResults = await page.evaluate(() => /no results found/i.test(document.body.innerText));
    expect(saysNoResults, '"No results found" must not appear over results that exist').toBe(false);
  });

  test('P2: the Explorer paginates its results', {
    tag: ['@traces', '@regression', '@P2', '@all'],
  }, async ({ page }) => {
    await page.getByRole('button', { name: 'Run query' }).first().click();
    await page.waitForTimeout(4000);

    // Item 4: pagination exists and can move off page 1.
    const pagination = page.locator('[data-test="traces-search-result-pagination"]');
    await expect(pagination).toBeVisible({ timeout: 30000 });

    const secondPage = page.locator('[data-test="traces-search-result-pagination-page-2"]');
    await expect(secondPage, 'the fixture must produce more than one page').toBeVisible({
      timeout: 15000,
    });
    await secondPage.click();
    await page.waitForTimeout(3000);
    await expect(page.locator('table tbody tr').first()).toBeVisible({ timeout: 20000 });
  });
});
