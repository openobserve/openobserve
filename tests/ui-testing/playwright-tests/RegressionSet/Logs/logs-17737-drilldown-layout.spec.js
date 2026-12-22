// Drill down (#17737): the histogram follows its strip's width, the chips are never cut, and SQL mode hides the field list.

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  TracesRegressionPage,
} = require("../../../pages/tracesPages/tracesRegressionPage.js");
const {
  uniqueTraceStream,
  ingestLogsAndWait,
  deleteTraceStream,
  drillDownLogRows,
} = require("../../../pages/tracesPages/tracesFixtures.js");
const { withApiRequest } = require("../../utils/traces-api.js");

// The chips leave the toolbar line below this width (45rem), the case the issue saw with the AI panel open.
const NARROW_TOOLBAR_PX = 720;

test.describe("Drill down layout (#17737)", () => {
  test.describe.configure({ mode: "serial" });
  const stream = uniqueTraceStream("17737");
  let tr;
  let pm;

  test.beforeAll(async ({ playwright }) => {
    // A resend after a stored write would make 80 rows, which the searchable-count precondition catches.
    await withApiRequest(playwright, (request) =>
      ingestLogsAndWait(request, stream, drillDownLogRows(40), {
        resendDropped: true,
      }),
    );
  });

  test.afterAll(async ({ playwright }) => {
    await withApiRequest(playwright, (request) =>
      deleteTraceStream(request, stream, "logs"),
    );
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    tr = new TracesRegressionPage(page);
    pm = new PageManager(page);
  });

  test(
    "the histogram redraws to its strip's width when the field list collapses and expands",
    {
      tag: ["@bug-17737", "@P2", "@regression", "@logsRegression"],
    },
    async () => {
      await tr.openLogs(stream);
      await tr.runLogsSearch();
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();

      await pm.logsPage.expectDrillDownCanvasFitsStrip("the histogram fills its strip");
      const { plot: openWidth } = await pm.logsPage.getDrillDownStripWidths();

      await pm.logsPage.toggleDimensionSidebar();
      await expect
        .poll(async () => (await pm.logsPage.getDrillDownStripWidths()).plot, {
          message: "collapsing the field list widens the strip",
        })
        .toBeGreaterThan(openWidth + 50);
      await pm.logsPage.expectDrillDownCanvasFitsStrip(
        "after the collapse the histogram redraws to the wider strip",
      );

      await pm.logsPage.toggleDimensionSidebar();
      await expect
        .poll(async () => (await pm.logsPage.getDrillDownStripWidths()).plot, {
          message: "expanding the field list narrows the strip again",
        })
        .toBeLessThan(openWidth + 10);
      await pm.logsPage.expectDrillDownCanvasFitsStrip(
        "after the expand the histogram redraws to the narrower strip",
      );
    },
  );

  test(
    "the Selected and Baseline chips stay whole when the Drill down pane is narrow",
    {
      tag: ["@bug-17737", "@P2", "@regression", "@logsRegression"],
    },
    async ({ page }) => {
      await page.setViewportSize({ width: 1024, height: 800 });
      await tr.openLogs(stream);
      await tr.runLogsSearch();
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();

      // Brushed right to left: the hover tooltip opens right of the cursor and would swallow a rightward drag.
      await pm.logsPage.brushDrillDownStrip(0.6, 0.3);
      await pm.logsPage.widenDrillDownRailToMax();
      await pm.logsPage.expectDrillDownChipsVisible();
      await expect
        .poll(() => pm.logsPage.getDrillDownToolbarWidth(), {
          message: `Setup: the toolbar is narrower than ${NARROW_TOOLBAR_PX}px`,
        })
        .toBeLessThan(NARROW_TOOLBAR_PX);

      await expect
        .poll(() => pm.logsPage.getDrillDownCutChipParts(), {
          message: "no part of the Selected or Baseline chip is cut off",
        })
        .toEqual([]);
      await pm.logsPage.expectDrillDownStripClearVisible();
    },
  );

  test(
    "SQL mode disables Drill down and hides its field list, and the notice's button turns SQL mode off",
    {
      tag: ["@bug-17737", "@P2", "@regression", "@logsRegression"],
    },
    async () => {
      await tr.openLogs(stream);
      await tr.runLogsSearch();
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();

      // The Run a query prompt after SQL mode turns off is covered by logs-17734-drilldown-sql-mode-toggle.spec.js.
      await pm.logsPage.clickSQLModeToggle();
      await pm.logsPage.expectDrillDownSqlModeNotice();
      await pm.logsPage.turnOffSqlModeFromDrillDown();
    },
  );
});
