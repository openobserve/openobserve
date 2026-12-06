// logsAnalyzeDimensions.spec.js
// Tests for OpenObserve Logs Analyze Dimensions feature
// Feature: Volume analysis on logs data by examining distribution across different dimensions

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const logData = require('../../fixtures/log.json');

test.describe("Logs Analyze Dimensions testcases", () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);

    await navigateToBase(page);
    pm = new PageManager(page);

    // Navigate to logs page
    await page.goto(`${logData.logsUrl}?org_identifier=${process.env["ORGNAME"]}`);

    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});

    testLogger.info('Test setup completed for logs analyze dimensions');
  });

  test.afterEach(async ({ }, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  // Helper: select stream, run search, wait for results, and assert analyze button visible
  async function searchAndOpenAnalyzeButton(page) {
    await pm.logsPage.selectStream(logData.Stream);
    await pm.logsPage.setDateTimeTo15Minutes();
    await pm.logsPage.clickRefresh();
    await pm.logsPage.waitForSearchResultsToLoad();
    await pm.logsPage.waitForSearchResultRows();

    const hasResults = await pm.logsPage.isLogsSearchResultTableVisible();
    expect(hasResults, 'Search must return results — check data ingestion').toBeTruthy();

    // Wait for analyze button to appear (reactive state may need a moment after results render)
    await pm.logsPage.expectAnalyzeDimensionsButtonVisible();
  }

  // ─── P0 — Critical Path Tests ────────────────────────────────────────────────

  test("P0: Analyze button opens dashboard and charts load", {
    tag: ['@logsAnalyze', '@logs', '@smoke', '@P0', '@all']
  }, async ({ page }) => {
    testLogger.info('Testing analyze button opens dashboard with chart content');

    await searchAndOpenAnalyzeButton(page);

    // Click analyze button
    await pm.logsPage.clickAnalyzeDimensionsButton();
    await pm.logsPage.waitForAnalysisDashboardLoad();

    // Dashboard should be visible
    const dashboardVisible = await pm.logsPage.isAnalysisDashboardVisible();
    expect(dashboardVisible).toBeTruthy();

    // After waitForLoad, should no longer be loading
    const isLoading = await pm.logsPage.isAnalysisDashboardLoading();
    expect(isLoading).toBeFalsy();

    testLogger.info('Analysis dashboard opened successfully');

    await pm.logsPage.closeAnalysisDashboard();
  });

  // ─── P1 — Functional Tests ───────────────────────────────────────────────────

  test("P1: Dashboard close button works", {
    tag: ['@logsAnalyze', '@logs', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    testLogger.info('Testing analysis dashboard close functionality');

    await searchAndOpenAnalyzeButton(page);

    // Open dashboard
    await pm.logsPage.clickAnalyzeDimensionsButton();
    await pm.logsPage.waitForAnalysisDashboardLoad();

    let dashboardVisible = await pm.logsPage.isAnalysisDashboardVisible();
    expect(dashboardVisible).toBeTruthy();

    // Close dashboard
    await pm.logsPage.closeAnalysisDashboard();
    await pm.logsPage.waitForDashboardClose();

    // Verify closed
    dashboardVisible = await pm.logsPage.isAnalysisDashboardVisible();
    expect(dashboardVisible).toBeFalsy();

    testLogger.info('Dashboard close button works correctly');
  });

  test("P1: Dimension sidebar visible, collapse, and expand", {
    tag: ['@logsAnalyze', '@logs', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    testLogger.info('Testing dimension sidebar visibility and collapse/expand');

    await searchAndOpenAnalyzeButton(page);

    await pm.logsPage.clickAnalyzeDimensionsButton();
    await pm.logsPage.waitForAnalysisDashboardLoad();

    let sidebarVisible = await pm.logsPage.isDimensionSidebarVisible();
    expect(sidebarVisible).toBeTruthy();
    const checkboxCount = await pm.logsPage.getDimensionCheckboxCount();
    expect(checkboxCount).toBeGreaterThan(0);
    testLogger.info(`Dimension sidebar visible with ${checkboxCount} checkboxes`);

    await pm.logsPage.toggleDimensionSidebar();
    sidebarVisible = await pm.logsPage.isDimensionSidebarVisible();
    expect(sidebarVisible).toBeFalsy();

    await pm.logsPage.toggleDimensionSidebar();
    sidebarVisible = await pm.logsPage.isDimensionSidebarVisible();
    expect(sidebarVisible).toBeTruthy();

    await pm.logsPage.closeAnalysisDashboard();
  });

  test("P1: Dimension search filters the checkbox list", {
    tag: ['@logsAnalyze', '@logs', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    testLogger.info('Testing dimension search filtering');

    await searchAndOpenAnalyzeButton(page);

    await pm.logsPage.clickAnalyzeDimensionsButton();
    await pm.logsPage.waitForAnalysisDashboardLoad();

    const fields = await pm.logsPage.getDrillDownDimensionFields();
    expect(fields.length, 'Precondition: several fields to filter').toBeGreaterThan(1);
    const target = fields[fields.length - 1];

    await pm.logsPage.searchDimension(target);
    await expect.poll(() => pm.logsPage.getDrillDownDimensionFields()).toContain(target);
    const shown = await pm.logsPage.getDrillDownDimensionFields();
    expect(shown.length, 'the search narrows the list').toBeLessThan(fields.length);
    for (const field of shown) expect(field.toLowerCase()).toContain(target.toLowerCase());

    await pm.logsPage.searchDimension('zz_no_such_field_zz');
    await expect(page.locator(pm.logsPage.drillDownDimensionsNoMatch)).toBeVisible();
    expect(await pm.logsPage.getDimensionCheckboxCount()).toBe(0);

    await pm.logsPage.closeAnalysisDashboard();
  });

  test("P1: Ticking a field shows its panel and rides in the URL; unticking removes it", {
    tag: ['@logsAnalyze', '@logs', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    testLogger.info('Testing a sidebar checkbox shows and keeps a field panel');

    await searchAndOpenAnalyzeButton(page);

    await pm.logsPage.clickAnalyzeDimensionsButton();
    await pm.logsPage.waitForAnalysisDashboardLoad();

    const checked = await pm.logsPage.getDrillDownCheckedFields();
    const field = (await pm.logsPage.getDrillDownDimensionFields()).find((f) => !checked.includes(f));
    expect(field, 'Precondition: one field starts unticked').toBeTruthy();
    const order = await pm.logsPage.getDrillDownDimensionFields();

    await pm.logsPage.toggleDrillDownField(field);
    await expect.poll(() => pm.logsPage.getDrillDownCheckedFields()).toContain(field);
    await expect.poll(() => pm.logsPage.getDrillDownCardFields()).toContain(field);
    expect(await pm.logsPage.getDrillDownDimensionFields(), 'ticking never reorders the list').toEqual(order);
    expect(new URL(page.url()).searchParams.get('drilldown_dims')).toContain(field);

    await pm.logsPage.toggleDrillDownField(field);
    await expect.poll(() => pm.logsPage.getDrillDownCheckedFields()).not.toContain(field);
    await expect.poll(() => pm.logsPage.getDrillDownCardFields()).not.toContain(field);

    await pm.logsPage.closeAnalysisDashboard();
  });

  test("P1: Stream select sits atop the sidebar", {
    tag: ['@logsAnalyze', '@logs', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    await searchAndOpenAnalyzeButton(page);

    await pm.logsPage.clickAnalyzeDimensionsButton();
    await pm.logsPage.waitForAnalysisDashboardLoad();

    await expect(pm.logsPage.drillDownSidebarStreamSelect()).toBeVisible();
    await expect(pm.logsPage.drillDownSidebarStreamSelect()).toHaveAttribute('data-test-selected-value', logData.Stream);

    await pm.logsPage.closeAnalysisDashboard();
  });

  test("P1: Recent preset compares the halves of the range and rides in the URL", {
    tag: ['@logsAnalyze', '@logs', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    await searchAndOpenAnalyzeButton(page);

    await pm.logsPage.clickAnalyzeDimensionsButton();
    await pm.logsPage.waitForAnalysisDashboardLoad();

    await pm.logsPage.selectDrillDownPreset('recent');
    await expect.poll(() => new URL(page.url()).searchParams.get('drilldown_preset')).toBe('recent');
    await expect(page.locator(pm.logsPage.drillDownSelectedChip)).toContainText('→');
    await expect(page.locator(pm.logsPage.drillDownBaselineChip)).toContainText('→');

    await page.reload();
    await pm.logsPage.waitForAnalysisDashboardLoad();
    expect(new URL(page.url()).searchParams.get('drilldown_preset')).toBe('recent');
    await expect(page.locator(pm.logsPage.drillDownSelectedChip)).toContainText('→');
  });

  test("P1: Panel menu switches a field between values and histogram and remembers it", {
    tag: ['@logsAnalyze', '@logs', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    await searchAndOpenAnalyzeButton(page);

    await pm.logsPage.clickAnalyzeDimensionsButton();
    await pm.logsPage.waitForAnalysisDashboardLoad();

    const [field] = await pm.logsPage.getDrillDownCardFields();
    expect(field, 'Precondition: Drill down shows a panel').toBeTruthy();
    const before = await pm.logsPage.getDrillDownCardKind(field);
    const after = before === 'numeric' ? 'categorical' : 'numeric';

    await pm.logsPage.toggleDrillDownChartKind(field);
    await expect.poll(() => pm.logsPage.getDrillDownCardKind(field)).toBe(after);

    await page.reload();
    await pm.logsPage.waitForAnalysisDashboardLoad();
    await expect.poll(() => pm.logsPage.getDrillDownCardKind(field)).toBe(after);

    await pm.logsPage.toggleDrillDownChartKind(field);
    await expect.poll(() => pm.logsPage.getDrillDownCardKind(field)).toBe(before);
  });

  // ─── P2 — Edge Cases ─────────────────────────────────────────────────────────

  test("P2: Drill down disabled in SQL mode", {
    tag: ['@logsAnalyze', '@logs', '@edge', '@P2', '@all']
  }, async ({ page }) => {
    testLogger.info('Testing Drill down toggle disabled in SQL mode');

    // First do a normal search so the Drill down toggle is enabled with results
    await searchAndOpenAnalyzeButton(page);

    // Switch to SQL mode — the toggle stays visible but becomes disabled (:disabled="sqlMode")
    await pm.logsPage.clickSQLModeSwitch();
    await pm.logsPage.waitForSQLModeActive();

    // Drill down toggle is disabled in SQL mode
    await pm.logsPage.expectAnalyzeDimensionsButtonNotVisible();

    testLogger.info('Drill down toggle correctly disabled in SQL mode');
  });

  test("P2: Drill down shows no dashboard without search results", {
    tag: ['@logsAnalyze', '@logs', '@edge', '@P2', '@all']
  }, async ({ page }) => {
    testLogger.info('Testing Drill down shows no dashboard when there are no results');

    // Navigate to logs page but do NOT select a stream — no auto-search runs,
    // so the hits array is empty and the Drill down page has nothing to analyze
    await page.goto(`${logData.logsUrl}?org_identifier=${process.env["ORGNAME"]}`);
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});

    // No results: Drill down shows the results pane's empty state (pick a stream, else run a query).
    await page.locator('[data-test="logs-drilldown-toggle"]').click();
    await expect(
      page
        .locator('[data-test="logs-drill-down-no-stream-selected-text"]')
        .or(page.locator('[data-test="logs-drill-down-apply-search-text"]')),
    ).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-test="logs-drilldown"]')).not.toBeVisible();

    testLogger.info('Drill down correctly shows no dashboard when no results');
  });

  test("P2: Dashboard loading state transitions to content", {
    tag: ['@logsAnalyze', '@logs', '@edge', '@P2', '@all']
  }, async ({ page }) => {
    testLogger.info('Testing dashboard loading state');

    await searchAndOpenAnalyzeButton(page);

    // Drill down's panel queries stream with search_type=insights; holding them keeps its placeholders on screen to assert.
    const delayed = (url) =>
      url.pathname.startsWith('/api/') &&
      url.pathname.endsWith('/_search_stream') &&
      url.searchParams.get('search_type') === 'insights';
    await page.route(delayed, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await route.continue();
    });
    await pm.logsPage.clickAnalyzeDimensionsButton();
    await expect(page.locator(pm.logsPage.drillDownLoading).first()).toBeVisible({ timeout: 10000 });
    await page.unroute(delayed);

    // Wait for load to complete
    await pm.logsPage.waitForAnalysisDashboardLoad();

    // After loading, should have content
    const dashboardVisible = await pm.logsPage.isAnalysisDashboardVisible();
    expect(dashboardVisible).toBeTruthy();

    const hasCharts = await pm.logsPage.hasAnalysisDashboardCharts();
    testLogger.info(`After load — Charts: ${hasCharts}`);
    expect(hasCharts).toBeTruthy();

    testLogger.info('Dashboard loading state test completed');

    await pm.logsPage.closeAnalysisDashboard();
  });
});
