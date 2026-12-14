// The panel's Tooltip time format option is saved with the panel and applied to the tooltip header (PR #17765).

const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const PageManager = require("../../pages/page-manager.js");
const testLogger = require("../utils/test-logger.js");
const seed = require("../utils/dashboard-panel-seed.js");

const PANEL_ID = "p_daily";
const PANEL_TITLE = "requests per day";
const DATE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

test.use({ timezoneId: "Asia/Kolkata" });

test.describe(
  "ConfigPanel — Tooltip time format",
  { tag: ["@dashboards", "@P3"] },
  () => {
    const run = seed.newRunId("e2e_tipfmt");
    const stream = `${run}_req`;
    let dashboardId;

    test.beforeAll(async () => {
      test.setTimeout(120000);
      await seed.ingestSpreadLogRows(stream, 20, (i) => ({
        message: `${run} row ${i}`,
      }));
      const query = seed.builderQuery(
        stream,
        "logs",
        `SELECT histogram(_timestamp, '1 day') as "x_axis_1", count(_timestamp) as "y_axis_1" FROM "${stream}" GROUP BY x_axis_1 ORDER BY x_axis_1 ASC`,
        {
          x: [seed.builderField("x_axis_1", "_timestamp", "histogram")],
          y: [seed.builderField("y_axis_1", "_timestamp", "count")],
        },
      );
      query.fields.x[0].args = [
        { type: "field", value: { field: "_timestamp", streamAlias: null } },
        { type: "histogramInterval", value: "1 day" },
      ];
      dashboardId = await seed.createDashboard(`${run}_dash`, [
        seed.panel(PANEL_ID, PANEL_TITLE, "bar", [query]),
      ]);
    });

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams([dashboardId], [[stream, "logs"]]);
    });

    test('Tooltip time format "Date and time" is saved with the panel and shows the full time', async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const pm = new PageManager(page);
      await pm.dashboardPanelValidation.openPanelEditor(dashboardId, PANEL_ID);
      await pm.dashboardPanelConfigs.openConfigPanel();
      await pm.dashboardPanelConfigs.selectConfigOption(
        "dashboard-config-tooltip_time_format",
        "Date and time",
      );
      await pm.dashboardPanelValidation.savePanelExpectSaved();

      const saved = (await seed.getDashboard(dashboardId)).tabs[0].panels.find(
        (p) => p.id === PANEL_ID,
      );
      expect(saved.config.tooltip_time_format).toBe("date_time");

      await pm.dashboardPointExplorer.openDashboard(
        seed.dashboardUrl(dashboardId, "1h"),
      );
      const header = (
        await pm.dashboardPointExplorer.chartTooltipText(PANEL_TITLE)
      )
        .split("\n")[0]
        .trim();
      expect(header).toMatch(DATE_TIME);
    });
  },
);
