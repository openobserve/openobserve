const { test, expect, navigateToBase } = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { ingestRows, waitForSearchable } = require("../../utils/auto-run-helpers.js");
const { pinAutoQuery } = require("../../utils/dashboard-auto-run-fixtures.js");
const { deleteStream } = require("../../utils/traces-api.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_17739_${Math.random().toString(36).slice(2, 8)}`;
const ROW_COUNT = 3;
// Outside the 15m window, inside CI's ZO_INGEST_ALLOWED_UPTO (5 h), which silently drops older rows.
const NEWEST_US = (Date.now() - 30 * 60 * 1000) * 1000;
const ROWS = Array.from({ length: ROW_COUNT }, (_, i) => ({
  _timestamp: NEWEST_US - i * 1e6,
  level: "info",
  message: `old-row ${i}`,
}));
const OLDEST_US = ROWS[ROW_COUNT - 1]._timestamp;

test.describe("Logs picker after Jump to latest data (#17739)", () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    await ingestRows(request, ORG, STREAM, ROWS);
    await waitForSearchable(request, ORG, STREAM, ROW_COUNT);
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, STREAM, { type: "logs" });
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    // The jump card reads the stream's data bounds, which the stats job fills only every ZO_CALCULATE_STATS_INTERVAL.
    await pm.logsPage.routeStreamDocTimeRange(STREAM, OLDEST_US, NEWEST_US);
  });

  test(
    "opening and closing the Relative tab after a jump keeps the jumped window as the applied range",
    { tag: ["@bug-17739", "@P2", "@regression", "@logsRegression"] },
    async ({ page }) => {
      await page.goto(
        pm.logsPage.logsLink(STREAM, {
          period: "15m",
          refresh: "0",
          sql_mode: "false",
          quick_mode: "false",
          show_histogram: "false",
        }),
      );
      await page.locator('[data-test="logs-no-events-jump-to-data-card"]').click();
      await expect.poll(() => page.url(), { timeout: 15000 }).toContain("from=");

      const picker = page.locator('[data-test="logs-search-bar-date-time-dropdown"]');
      await expect(picker).not.toContainText("Past");

      await picker.click();
      await page.locator('[data-test="date-time-relative-tab"]').click();
      await pm.dateTimePickerPage.expectRelativePanelActive();
      await pm.dateTimePickerPage.closePickerWithEscape();

      await expect(picker).not.toContainText("Past");
      expect(page.url()).toContain("from=");
    },
  );

  test(
    "picking the same relative range after a jump applies it again",
    { tag: ["@bug-17739", "@P2", "@regression", "@logsRegression"] },
    async ({ page }) => {
      // Auto-run is off by default (ZO_AUTO_QUERY_ENABLED), so the picked range applies on Run.
      await pinAutoQuery(page, false);
      await page.goto(
        pm.logsPage.logsLink(STREAM, {
          period: "15m",
          refresh: "0",
          sql_mode: "false",
          quick_mode: "false",
          show_histogram: "false",
        }),
      );
      await page.locator('[data-test="logs-no-events-jump-to-data-card"]').click();
      await expect.poll(() => page.url(), { timeout: 15000 }).toContain("from=");

      const picker = page.locator('[data-test="logs-search-bar-date-time-dropdown"]');
      await picker.click();
      await page.locator('[data-test="date-time-relative-tab"]').click();
      await page.locator('[data-test="date-time-relative-15-m-btn"]').click();

      await expect(picker).toContainText("Past 15 Minutes");
      await pm.logsPage.runQueryAndWaitForResults();
      await expect.poll(() => page.url(), { timeout: 15000 }).toContain("period=15m");
      expect(page.url()).not.toContain("from=");
    },
  );
});
