// Right-clicking a gauge's centre value opens the same menu as its arc (issue #17942 item 2, PR #18048).
const { test, expect, navigateToBase } = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");

const PANEL_TITLE = "requests per service";
const ROWS_OF = { api: 30, web: 20 };

test.describe("Gauge point menu from the dial's centre (#17942)", {
  tag: ["@bug-17942", "@P3", "@regression", "@dashboards", "@dashboardRegression"],
}, () => {
  let run, stream, dashboardId;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    run = seed.newRunId("e2e_gauge17942");
    stream = `${run}_req`;
    dashboardId = null;
    await navigateToBase(page);
  });

  test.afterEach(async ({}, testInfo) => {
    await seed.cleanupDashboardAndStreams([dashboardId], [[stream, "logs"]]);
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test("View logs from a dial's centre value opens only that dial's rows", async ({ page }) => {
    const services = Object.entries(ROWS_OF).flatMap(([service, n]) => Array(n).fill(service));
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
    dashboardId = await seed.createDashboard(run, [seed.panel("p_gauge", PANEL_TITLE, "gauge", [query])]);

    const { dashboardPointExplorer: explorer, dashboardGauge: gauge } = new PageManager(page);
    await explorer.openDashboard(seed.dashboardUrl(dashboardId));
    await explorer.waitForPanelChart(PANEL_TITLE);
    await gauge.expectDials([{ name: "api", value: 30 }, { name: "web", value: 20 }], PANEL_TITLE);

    await gauge.rightClickDialCentre("web", PANEL_TITLE);
    await expect(explorer.menuItem("view-logs")).toBeVisible();
    expect(await explorer.menuItemDetailText("view-logs")).toContain("service=web");

    await explorer.selectMenuItem("view-logs");
    await explorer.expectDrawerOpen("logs");
    await explorer.expectLogRowCount(ROWS_OF.web);
    for (const text of await explorer.logRecordTexts()) {
      expect(text).toContain(`${run} web row`);
    }
  });
});
