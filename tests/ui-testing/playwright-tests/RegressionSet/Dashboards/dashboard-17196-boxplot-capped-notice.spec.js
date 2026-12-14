// A custom-SQL box plot over capped raw rows says its statistics are sampled; an uncapped one does not (#17196, PR #17386).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");

// Above the server's default 1000-row limit for a dashboard query.
const ROWS = 1200;
const CAPPED = "box over capped rows";
const SMALL = "box over few rows";

test.describe(
  "Box plot sampled-statistics notice (#17196)",
  {
    tag: ["@bug-17196", "@P3", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_box");
    const stream = `${run}_lat`;
    let dashboardId;

    test.beforeAll(async () => {
      test.setTimeout(120000);
      await seed.ingestSpreadLogRows(stream, ROWS, (i) => ({
        level: i % 2 ? "info" : "error",
        latency: i % 97,
      }));
      const rawBox = (where) =>
        seed.customQuery(
          stream,
          "logs",
          `SELECT level as "x_axis_1", latency as "y_axis_1" FROM "${stream}"${where}`,
          { x: ["x_axis_1"], y: ["y_axis_1"] },
        );
      dashboardId = await seed.createDashboard(`${run}_dash`, [
        seed.panel("p_capped", CAPPED, "boxplot", [rawBox("")]),
        seed.panel("p_small", SMALL, "boxplot", [
          rawBox(` WHERE latency < 10`),
        ]),
      ]);
    });

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams([dashboardId], [[stream, "logs"]]);
    });

    test("the capped panel shows Sampled statistics and the uncapped one shows no notice", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const pm = new PageManager(page);
      await pm.dashboardPointExplorer.openDashboard(
        seed.dashboardUrl(dashboardId),
      );

      await expect(
        pm.dashboardNotices.panelNoticeChip(CAPPED, "boxplot-capped"),
      ).toBeVisible({ timeout: 30000 });
      await expect(
        pm.dashboardNotices.panelNoticeChip(CAPPED, "boxplot-capped"),
      ).toContainText("Sampled statistics");

      await pm.dashboardPointExplorer.waitForPanelChart(SMALL);
      await expect(
        pm.dashboardNotices.panelNoticeChip(SMALL, "boxplot-capped"),
      ).toHaveCount(0);
    });
  },
);
