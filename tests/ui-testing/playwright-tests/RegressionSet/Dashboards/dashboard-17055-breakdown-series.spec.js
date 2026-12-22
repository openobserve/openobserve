// OSS#17055 items 2-4: a breakdown chart keeps missing and empty values apart, Go To Logs filters by the clicked series, and a capped panel says so.

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");
const fx = require("../../utils/dashboard-17055-fixtures.js");
const {
  ingestLogRowsAndWaitForCount,
} = require("../../utils/regression-seed-api.js");
const {
  decodeUrlSafeBase64,
} = require("../../utils/dashboard-auto-run-fixtures.js");

const BREAKDOWN_PANEL = "count by svc";
// svc per row: 12 named, 8 without the field, 4 with an empty string.
const SVC_ROWS = [
  ...Array(12).fill("alpha"),
  ...Array(8).fill(null),
  ...Array(4).fill(""),
];
const SERIES_TOTALS = [
  { name: "(empty)", total: 4 },
  { name: "(null)", total: 8 },
  { name: "alpha", total: 12 },
];
const SERIES_FILTERS = [
  ["alpha", "svc = 'alpha'"],
  ["(null)", "svc IS NULL"],
  ["(empty)", "svc = ''"],
];

test.describe(
  "Breakdown chart series, Go To Logs and series cap (#17055)",
  {
    tag: ["@bug-17055", "@P1", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_17055bd");
    const svcStream = `${run}_svc`;
    const hostStream = `${run}_host`;
    const mixedStream = `${run}_mixed`;
    const dashboardIds = [];
    let pm;

    test.beforeAll(async () => {
      test.setTimeout(240000);
      await ingestLogRowsAndWaitForCount(
        svcStream,
        fx.oneBucketRows(SVC_ROWS.length, (i) => ({
          ...(SVC_ROWS[i] === null ? {} : { svc: SVC_ROWS[i] }),
          msg: `${run} row ${i}`,
        })),
      );
      await ingestLogRowsAndWaitForCount(
        hostStream,
        fx.oneBucketRows(80, (i) => ({ host: `h${i}`, v: i })),
      );
      await ingestLogRowsAndWaitForCount(
        mixedStream,
        fx.oneBucketRows(150, (i) => ({ host: `h${i}`, svc: `s${i % 15}` })),
      );
    });

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams(dashboardIds, [
        [svcStream, "logs"],
        [hostStream, "logs"],
        [mixedStream, "logs"],
      ]);
    });

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      pm = new PageManager(page);
    });

    test("missing and empty breakdown values draw as two series with their own counts, and Go To Logs filters by the clicked one", async ({
      page,
    }) => {
      const id = await seed.createDashboard(`${run}_breakdown`, [
        seed.panel(
          "p_svc",
          BREAKDOWN_PANEL,
          "bar",
          [fx.perMinuteByQuery(svcStream, "svc")],
          {
            config: { drilldown: [fx.logsDrilldown()] },
          },
        ),
      ]);
      dashboardIds.push(id);
      const explorer = pm.dashboardPointExplorer;
      await explorer.openDashboard(seed.dashboardUrl(id));
      await explorer.waitForPanelChart(BREAKDOWN_PANEL);

      const totals = async () =>
        (await pm.dashboardPanelActions.getChartSeries())
          .filter((s) => s.name)
          .map((s) => ({
            name: s.name,
            total: s.values
              .filter((v) => typeof v === "number")
              .reduce((a, b) => a + b, 0),
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
      await expect
        .poll(totals, {
          timeout: 30000,
          message: "one series per svc value",
        })
        .toEqual(SERIES_TOTALS);

      for (const [series, filter] of SERIES_FILTERS) {
        await explorer.clickBarOfSeries(BREAKDOWN_PANEL, series);
        const logsTab = await pm.dashboardDrilldown.openDrilldownInNewTab(
          fx.DRILLDOWN_NAME,
          /\/web\/logs\?.*query=/,
        );
        const query = decodeUrlSafeBase64(
          new URL(logsTab.url()).searchParams.get("query"),
        );
        expect(
          query.replace(/\s+/g, " ").trim(),
          `Go To Logs on series ${series}`,
        ).toBe(`SELECT * FROM "${svcStream}" WHERE ${filter}`);
        await logsTab.close();
      }
    });

    test("two y-axes over 80 hosts show the series-cap chip, and one y-axis draws them all without it", async ({
      page,
    }) => {
      const id = await seed.createDashboard(`${run}_two_axes`, [
        seed.panel("p_two", "two axes", "line", [
          fx.perMinuteByQuery(hostStream, "host", [fx.countY(), fx.maxY("v")]),
        ]),
        seed.panel("p_one", "one axis", "line", [
          fx.perMinuteByQuery(hostStream, "host"),
        ]),
      ]);
      dashboardIds.push(id);
      const explorer = pm.dashboardPointExplorer;
      await explorer.openDashboard(seed.dashboardUrl(id));

      await explorer.waitForPanelChart("two axes");
      await expect(
        pm.dashboardNotices.panelNoticeChip("two axes", "series-cap"),
      ).toHaveText(/100\/160 series/, { timeout: 30000 });

      await explorer.waitForPanelChart("one axis");
      const oneAxisSeries = async () =>
        (
          await pm.dashboardPanelActions.getChartSeriesNames(
            '[data-test="dashboard-panel-container"][data-test-panel-title="one axis"] [data-test="chart-renderer"]',
          )
        ).length;
      await expect
        .poll(oneAxisSeries, {
          timeout: 30000,
          message: "every host is drawn",
        })
        .toBe(80);
      await expect(
        pm.dashboardNotices.panelNoticeChip("one axis", "series-cap"),
      ).toHaveCount(0);
    });

    test("a capped second query shows the series-cap chip when the first query is under the limit", async ({
      page,
    }) => {
      const id = await seed.createDashboard(`${run}_multi_query`, [
        seed.panel("p_multi", "svc then host", "line", [
          fx.perMinuteByQuery(mixedStream, "svc"),
          fx.perMinuteByQuery(mixedStream, "host"),
        ]),
      ]);
      dashboardIds.push(id);
      const explorer = pm.dashboardPointExplorer;
      await explorer.openDashboard(seed.dashboardUrl(id));
      await explorer.waitForPanelChart("svc then host");
      // 15 svc series plus the 100 of 150 host series the cap keeps.
      await expect(
        pm.dashboardNotices.panelNoticeChip("svc then host", "series-cap"),
      ).toHaveText(/115\/165 series/, { timeout: 30000 });
    });
  },
);
