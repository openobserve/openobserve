// A daily SQL bar's tooltip names the bucket's date, not a clock time (#10458, PR #17765).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");

const PANEL_ID = "p_daily";
const PANEL_TITLE = "requests per day";
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// A UTC day bucket read on an IST clock is where the fake 05:30:00 came from.
test.use({ timezoneId: "Asia/Kolkata" });

test.describe(
  "Dashboard tooltip names the bucket (#10458)",
  {
    tag: ["@bug-10458", "@P3", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_tiptime");
    const stream = `${run}_req`;
    let dashboardId;

    test.beforeAll(async () => {
      test.setTimeout(120000);
      await seed.ingestSpreadLogRows(stream, 20, (i) => ({
        message: `${run} row ${i}`,
      }));
      dashboardId = await seed.createDashboard(`${run}_dash`, [
        seed.panel(PANEL_ID, PANEL_TITLE, "bar", [
          seed.dailyCountQuery(stream, "logs"),
        ]),
      ]);
    });

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams([dashboardId], [[stream, "logs"]]);
    });

    test("a daily bucket's tooltip header is its date, with no clock time", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const explorer = new PageManager(page).dashboardPointExplorer;
      await explorer.openDashboard(seed.dashboardUrl(dashboardId, "1h"));

      const header = (await explorer.chartTooltipText(PANEL_TITLE))
        .split("\n")[0]
        .trim();
      testLogger.info("Tooltip header", { header });
      expect(header).toMatch(DATE_ONLY);
    });
  },
);
