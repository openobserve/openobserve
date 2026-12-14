const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  ingestRows,
  waitForSearchable,
} = require("../../utils/auto-run-helpers.js");
const { pinAutoQuery } = require("../../utils/dashboard-auto-run-fixtures.js");
const { deleteStream } = require("../../utils/traces-api.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_17418_${Math.random().toString(36).slice(2, 8)}`;
const ROW_COUNT = 20;

test.describe("Timechart Add To Dashboard after a chart-type switch (#17418)", () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    const rows = Array.from({ length: ROW_COUNT }, (_, i) => ({
      _timestamp: nowUs - (i + 1) * 30e6,
      level: i % 3 === 0 ? "error" : "info",
      message: `chart switch row ${i}`,
    }));
    await ingestRows(request, ORG, STREAM, rows);
    await waitForSearchable(request, ORG, STREAM, ROW_COUNT);
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, STREAM, { type: "logs" });
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test(
    "switching the chart type keeps Add To Dashboard enabled with no new Run",
    { tag: ["@bug-17418", "@P2", "@regression", "@logsRegression"] },
    async ({ page }) => {
      // Auto-run off so only the explicit Run counts as a run; the Timechart tab needs ZO_TIMECHART_ENABLED.
      await pinAutoQuery(page, false);
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "1h",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsPage.clickVisualizeToggle();
      await pm.logsPage.expectShownVisualizeChartRendered();

      const addToDashboard = pm.logsPage.visibleAddToDashboardButton();
      await expect(addToDashboard).toBeEnabled();

      // Timechart opens as a line chart, so bar is a real switch.
      await pm.logsPage.verifyChartTypeSelected("line");
      await pm.logsPage.selectChartType("bar");
      await pm.logsPage.verifyChartTypeSelected("bar");
      await pm.logsPage.expectShownVisualizeChartRendered();

      // A single read can land before a late disable, so it must stay enabled for five reads in a row.
      let enabledReads = 0;
      await expect
        .poll(
          async () => {
            const disabled =
              (await addToDashboard.getAttribute("aria-disabled")) === "true" ||
              (await addToDashboard.isDisabled());
            enabledReads = disabled ? -Infinity : enabledReads + 1;
            return enabledReads;
          },
          { timeout: 10000, intervals: [400] },
        )
        .toBeGreaterThanOrEqual(5);
    },
  );
});
