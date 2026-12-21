// Trellis cells show whole value labels and titles, a shared zero line, readable tiny ticks and an empty-cell message (#17500, PR #17777).

const {
  test,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");

const PANEL_ID = "p_trellis";
const NARROW_SERVICES = Array.from(
  { length: 16 },
  (_, i) => `svc_${String(i + 1).padStart(2, "0")}`,
);
const NARROW_BASES = [15_000_000, 40_000, -1_000, 6_000];

test.describe(
  "Trellis value labels, titles and empty cells (#17500)",
  {
    tag: ["@bug-17500", "@P2", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_trellis17500");
    const streams = {
      narrow: `${run}_narrow`,
      shared: `${run}_shared`,
      sparse: `${run}_sparse`,
    };
    const dashboards = {};
    test.beforeAll(async () => {
      test.setTimeout(180000);
      await Promise.all([
        seed.ingestSpreadLogRows(streams.narrow, 160, (i) => ({
          service: NARROW_SERVICES[i % 16],
          val: NARROW_BASES[i % 4] * (1 + (i % 5) / 10),
        })),
        seed.ingestSpreadLogRows(streams.shared, 40, (i) =>
          i % 2 === 0
            ? { service: "big", val: 1_000_000 * (1 + (i % 10)) }
            : { service: "neg", val: -50 + (i % 10) * 10 },
        ),
        // "empty" rows carry no val, so that cell's series holds no number.
        seed.ingestSpreadLogRows(streams.sparse, 40, (i) =>
          i % 2 === 0
            ? { service: "tiny", val: 1.5e-9 * (1 + (i % 10) / 10) }
            : { service: "empty" },
        ),
      ]);
      dashboards.narrow = await seed.createDashboard(`${run}_narrow`, [
        seed.trellisLinePanel(
          PANEL_ID,
          seed.maxPerMinuteByQuery(streams.narrow, "logs", "val", "service"),
          { num_of_columns: 16, y_axis_mode: "independent" },
        ),
      ]);
      dashboards.shared = await seed.createDashboard(`${run}_shared`, [
        seed.trellisLinePanel(
          PANEL_ID,
          seed.maxPerMinuteByQuery(streams.shared, "logs", "val", "service"),
          { num_of_columns: 2, y_axis_mode: "shared" },
        ),
      ]);
      dashboards.sparse = await seed.createDashboard(`${run}_sparse`, [
        seed.trellisLinePanel(
          PANEL_ID,
          seed.maxPerMinuteByQuery(streams.sparse, "logs", "val", "service"),
          { num_of_columns: 2, y_axis_mode: "independent" },
        ),
      ]);
    });

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
    });

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams(
        Object.values(dashboards),
        Object.values(streams).map((stream) => [stream, "logs"]),
      );
    });

    test("Independent cells 16 columns wide keep every value label and title whole", async ({
      page,
    }) => {
      const pm = new PageManager(page);
      await pm.dashboardPanelActions.openTrellisDashboard(
        seed.dashboardUrl(dashboards.narrow),
        NARROW_SERVICES.length,
      );

      const texts =
        await pm.dashboardPanelActions.expectChartTitlesAndLabelsWhole(
          NARROW_SERVICES,
          NARROW_SERVICES.length,
        );
      testLogger.info("Painted trellis texts", {
        texts: texts.map((t) => t.text),
      });
    });

    test("Shared mode draws the negative cell's zero line at the same height as the others, with no value label over the first title", async ({
      page,
    }) => {
      const pm = new PageManager(page);
      await pm.dashboardPanelActions.openTrellisDashboard(
        seed.dashboardUrl(dashboards.shared),
        2,
      );

      const cells =
        await pm.dashboardPanelActions.waitForTrellisSharedZeroLine(2);
      testLogger.info("Shared trellis value axes", { cells });
      await pm.dashboardPanelActions.expectNoValueLabelOverText(cells[0].name);
    });

    test("tiny values get readable ticks and a cell with no numbers says No Data", async ({
      page,
    }) => {
      const pm = new PageManager(page);
      await pm.dashboardPanelActions.openTrellisDashboard(
        seed.dashboardUrl(dashboards.sparse),
        2,
      );

      const labels =
        await pm.dashboardPanelActions.expectTrellisCellTicksDistinct("tiny");
      testLogger.info("Tiny cell value-axis labels", { labels });
      await pm.dashboardPanelActions.expectChartPaintsText("No Data");
    });
  },
);
