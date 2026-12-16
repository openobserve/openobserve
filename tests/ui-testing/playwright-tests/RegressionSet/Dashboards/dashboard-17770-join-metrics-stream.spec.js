// The dashboard query builder joins a logs panel to a metrics stream with a typed JOIN (PR #17770, #9945).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const {
  JoinHelper,
  getTableRowCount,
} = require("../../../pages/dashboardPages/dashboard-joins.js");
const {
  postRows,
  waitForInstantQuery,
} = require("../../utils/metrics-explore-seed.js");
const {
  trackPanelRuns,
} = require("../../utils/dashboard-auto-run-fixtures.js");
const seed = require("../../utils/dashboard-panel-seed.js");

const SERVICES = ["svc_a", "svc_b"];

test.describe(
  "Dashboard join on a stream of another type (PR #17770)",
  {
    tag: ["@bug-17770", "@P2", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_xjoin");
    const logsStream = `${run}_req`;
    const metric = `${run}_cpu`;
    let dashboardId;

    test.beforeAll(async ({ playwright }) => {
      test.setTimeout(180000);
      await seed.ingestSpreadLogRows(logsStream, 20, (i) => ({
        service: SERVICES[i % 2],
        path: `/p${i % 4}`,
        status: 200,
      }));
      const request = await playwright.request.newContext();
      try {
        const now = Date.now();
        const rows = [];
        for (const service of SERVICES) {
          for (let s = 60; s <= 1200; s += 60)
            rows.push({
              __name__: metric,
              __type__: "gauge",
              service,
              _timestamp: (now - s * 1000) * 1000,
              value: 5,
            });
        }
        await postRows(request, rows);
        await waitForInstantQuery(request, metric);
      } finally {
        await request.dispose();
      }
      dashboardId = await seed.createDashboard(`${run}_dash`, []);
    });

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams(
        [dashboardId],
        [
          [logsStream, "logs"],
          [metric, "metrics"],
        ],
      );
    });

    test('a logs panel joined to a metrics stream writes metrics."<stream>" and runs', async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      test.setTimeout(240000);
      await navigateToBase(page);
      const pm = new PageManager(page);
      const joins = new JoinHelper(page);
      const runs = trackPanelRuns(page);

      await page.goto(seed.dashboardUrl(dashboardId));
      await pm.dashboardCreate.addPanel();
      await pm.dashboardPanelActions.addPanelName("cross type join");
      await pm.chartTypeSelector.selectChartType("table");
      await pm.chartTypeSelector.selectStreamType("logs");
      await pm.chartTypeSelector.selectStream(logsStream);

      await joins.configureJoin(
        "left",
        metric,
        [{ leftField: "service", operation: "=", rightField: "service" }],
        0,
        { streamType: "metrics" },
      );
      await joins.verifyJoinChipVisible(metric, 0, expect);

      await pm.chartTypeSelector.searchAndAddField("path", "x");
      await pm.chartTypeSelector.removeField("y_axis_1", "y");
      await pm.chartTypeSelector.searchAndAddField("status", "y");
      await pm.dashboardPanelActions.applyDashboardBtn();

      await expect
        .poll(() => runs.from(logsStream).join("\n"), {
          message: "the panel ran its join query",
          timeout: 30000,
        })
        .toContain("JOIN");
      const sql = runs.from(logsStream).at(-1);
      testLogger.info("Join SQL", { sql });
      expect(sql).toMatch(new RegExp(`LEFT JOIN metrics\\."${metric}"`));

      await expect
        .poll(() => getTableRowCount(page), {
          message: "the joined query returns rows",
          timeout: 30000,
        })
        .toBeGreaterThan(0);
      await expect(pm.dashboardNotices.errorIcon).toHaveCount(0);
    });
  },
);
