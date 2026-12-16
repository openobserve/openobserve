// Right-clicking a bar gauge bar offers View logs, filtered to the clicked label (o2-enterprise#3294, PR #17756).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");

const PANEL_TITLE = "requests per service";
const ROWS_OF = { api: 30, web: 20 };

test.describe(
  "View logs from a bar gauge point (o2-enterprise#3294)",
  {
    tag: ["@bug-3294", "@P3", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_bgauge");
    const stream = `${run}_req`;
    let dashboardId;

    test.beforeAll(async () => {
      test.setTimeout(120000);
      const services = Object.entries(ROWS_OF).flatMap(([service, n]) =>
        Array(n).fill(service),
      );
      await seed.ingestSpreadLogRows(stream, services.length, (i) => ({
        service: services[i],
        message: `${run} ${services[i]} row ${i}`,
      }));
      const query = seed.builderQuery(
        stream,
        "logs",
        `SELECT service as "x_axis_1", count(_timestamp) as "y_axis_1" FROM "${stream}" GROUP BY x_axis_1`,
        {
          x: [seed.builderField("x_axis_1", "service")],
          y: [seed.builderField("y_axis_1", "_timestamp", "count")],
        },
      );
      dashboardId = await seed.createDashboard(`${run}_dash`, [
        seed.panel("p_bgauge", PANEL_TITLE, "bar-gauge", [query]),
      ]);
    });

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams([dashboardId], [[stream, "logs"]]);
    });

    test("View logs on a bar opens only that service's rows over the panel range", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const explorer = new PageManager(page).dashboardPointExplorer;
      await explorer.openDashboard(seed.dashboardUrl(dashboardId));

      await explorer.rightClickPoint(PANEL_TITLE, {
        expectedItem: "view-logs",
        yFraction: 0.3,
      });
      const detail = await explorer.menuItemDetailText("view-logs");
      const service = detail.match(/service=(api|web)/)?.[1];
      expect(
        service,
        `the row names the clicked bar: "${detail}"`,
      ).toBeTruthy();

      await explorer.selectMenuItem("view-logs");
      await explorer.expectDrawerOpen("logs");
      await explorer.expectLogRowCount(ROWS_OF[service]);
      for (const text of await explorer.logRecordTexts()) {
        expect(text).toContain(`${run} ${service} row`);
      }
    });
  },
);
