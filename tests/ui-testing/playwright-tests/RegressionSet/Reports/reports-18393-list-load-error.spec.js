const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { createReportViaApi } = require('../../../pages/reportsPages/reportCreation.js');

const LIST_API = /\/api\/v2\/[^/]+\/reports(\?.*)?$/;
const LOAD_ERROR = '[data-test="report-list-load-error"]';
const RETRY_ACTION = '[data-test="o2-empty-state-action-retry"]';

test.describe("Reports list load error (#18393)", () => {
  let pm;
  let reportName;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    reportName = `e2e_18393_${Date.now()}`;
    const result = await createReportViaApi(pm.apiCleanup, reportName);
    expect(result.success, `Precondition: report ${reportName} must be created - ${result.error}`).toBe(true);
  });

  test.afterEach(async () => {
    if (reportName) {
      await pm.apiCleanup.deleteReport(reportName).catch((e) =>
        testLogger.warn(`Report cleanup failed for ${reportName}: ${e.message}`)
      );
    }
    reportName = undefined;
  });

  test("a failed list call shows a load error, and Retry brings the report back", {
    tag: ['@bug-18393', '@P2', '@regression', '@reportsRegression', '@reportsRegressionList']
  }, async ({ page }) => {
    await page.route(LIST_API, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"boom"}' })
        : route.continue()
    );

    await pm.reportsPage.navigateToReports();

    // Retries on the 500 delay the error state, hence the long timeout.
    await expect(page.locator(LOAD_ERROR)).toBeVisible({ timeout: 40000 });
    await expect(pm.reportsPage.reportRow(reportName)).toHaveCount(0);

    await page.unroute(LIST_API);
    await page.locator(LOAD_ERROR).locator(RETRY_ACTION).click();

    await pm.reportsPage.expectReportListed(reportName);
    await expect(page.locator(LOAD_ERROR)).toHaveCount(0);
  });

  test("a successful but empty list shows no load error", {
    tag: ['@bug-18393', '@P2', '@regression', '@reportsRegression', '@reportsRegressionList']
  }, async ({ page }) => {
    await page.route(LIST_API, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
        : route.continue()
    );

    await pm.reportsPage.navigateToReports();

    await expect(page.locator('[data-test="o2-empty-state"]').first()).toBeVisible({ timeout: 20000 });
    await expect(page.locator(LOAD_ERROR)).toHaveCount(0);
  });
});
