const { test, expect, navigateToBase } = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { ingestRows, waitForStats } = require("../../utils/auto-run-helpers.js");
const { deleteStream } = require("../../utils/traces-api.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_17739_${Math.random().toString(36).slice(2, 8)}`;
const THREE_DAYS_MS = 3 * 24 * 3600 * 1000;
const ROWS = 3;

test.describe("Logs picker after Jump to latest data (#17739)", () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    const rows = Array.from({ length: ROWS }, (_, i) => ({
      _timestamp: (Date.now() - THREE_DAYS_MS - i * 1000) * 1000,
      level: "info",
      message: `old-row ${i}`,
    }));
    await ingestRows(request, ORG, STREAM, rows);
    await waitForStats(request, ORG, STREAM);
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, STREAM, { type: "logs" });
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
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
      await page.keyboard.press("Escape");

      await expect(picker).not.toContainText("Past");
      expect(page.url()).toContain("from=");
    },
  );

  test(
    "picking the same relative range after a jump applies it again",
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
      await picker.click();
      await page.locator('[data-test="date-time-relative-tab"]').click();
      await page.locator('[data-test="date-time-relative-15-m-btn"]').click();

      await expect(picker).toContainText("Past 15 Minutes");
      await expect.poll(() => page.url(), { timeout: 15000 }).toContain("period=15m");
      expect(page.url()).not.toContain("from=");
    },
  );
});
