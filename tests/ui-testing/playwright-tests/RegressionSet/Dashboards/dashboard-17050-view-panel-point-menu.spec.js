// A chart point in View Panel offers View logs and opens the clicked series' rows (#17050, PR #17387).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");

const PANEL_ID = "p_levels";
const PANEL_TITLE = "logs by level";
const LEVELS = ["error", "info"];
// View Panel is wide, so one-minute bars are thin with gaps between them; probe densely across the plot.
const VIEW_PANEL_PROBE_X = Array.from(
  { length: 29 },
  (_, i) => 0.22 + i * 0.02,
);

test.describe(
  "Chart point menu in View Panel (#17050)",
  {
    tag: ["@bug-17050", "@P3", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_vpmenu");
    const stream = `${run}_logs`;
    let dashboardId;

    test.beforeAll(async () => {
      test.setTimeout(120000);
      await seed.ingestSpreadLogRows(stream, 80, (i) => ({
        level: LEVELS[i % 2],
        message: `${run} row ${i}`,
      }));
      const query = seed.builderQuery(
        stream,
        "logs",
        `SELECT histogram(_timestamp, '1 minute') as "x_axis_1", count(_timestamp) as "y_axis_1", level as "breakdown_1" FROM "${stream}" GROUP BY x_axis_1, breakdown_1 ORDER BY x_axis_1 ASC`,
        {
          x: [seed.builderField("x_axis_1", "_timestamp", "histogram")],
          y: [seed.builderField("y_axis_1", "_timestamp", "count")],
          breakdown: [seed.builderField("breakdown_1", "level")],
        },
      );
      dashboardId = await seed.createDashboard(`${run}_dash`, [
        seed.panel(PANEL_ID, PANEL_TITLE, "stacked", [query]),
      ]);
    });

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams([dashboardId], [[stream, "logs"]]);
    });

    test("right-clicking a bar in View Panel offers View logs, which opens that series' rows", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const pm = new PageManager(page);
      const explorer = pm.dashboardPointExplorer;
      await explorer.openDashboard(seed.dashboardUrl(dashboardId));
      await explorer.waitForPanelChart(PANEL_TITLE);
      const viewPanel = await explorer.openViewPanel(PANEL_TITLE);

      await explorer.rightClickPointIn(viewPanel, "View Panel", {
        expectedItem: "view-logs",
        yFraction: 0.8,
        probeX: VIEW_PANEL_PROBE_X,
      });
      const detail = await explorer.menuItemDetailText("view-logs");
      const level = detail.match(
        new RegExp(`level=(${LEVELS.join("|")})`),
      )?.[1];
      expect(
        level,
        `the row names the clicked series: "${detail}"`,
      ).toBeTruthy();

      await explorer.selectMenuItem("view-logs");
      await explorer.expectDrawerOpen("logs");
      const rows = await explorer.logRecordTexts();
      expect(rows.length).toBeGreaterThan(0);
      for (const text of rows) {
        expect(text).toContain(run);
        expect(text).toContain(level);
      }
    });
  },
);
