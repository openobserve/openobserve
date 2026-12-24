// A custom-SQL heatmap draws its time columns in time order and reports duplicate rows as such (#18475).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");
const { ingestLogRowsAndWaitForCount } = require("../../utils/regression-seed-api.js");

const MINUTES = 8;
const ORDERED = "heatmap ordered by count";
const DUPLICATED = "heatmap over duplicate cells";

// The older the minute, the more rows it holds, so ORDER BY count lists the newest minute first.
function rowsOlderMinutesHeavier() {
  const rows = [];
  for (let k = 0; k < MINUTES; k++) {
    const minuteAgo = 3 + k;
    for (let i = 0; i < 2 * (k + 1); i++) {
      rows.push({
        _timestamp: (seed.minuteStartMs(minuteAgo) + 1000 + i * 100) * 1000,
        level: i % 2 ? "info" : "error",
        latency: i,
      });
    }
  }
  return rows;
}

function heatmapQuery(stream, sql) {
  const query = seed.customQuery(stream, "logs", sql, {
    x: ["x_axis_1"],
    y: ["y_axis_1"],
  });
  query.fields.z = [{ label: "", alias: "z_axis_1", column: "z_axis_1", type: "custom", color: null, functionName: null, args: [] }];
  return query;
}

test.describe.configure({ mode: "serial" });

test.describe(
  "Heatmap time order and duplicate rows (#18475)",
  {
    tag: ["@bug-18475", "@P2", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_heat");
    const stream = `${run}_lat`;
    let dashboardId;

    test.beforeAll(async () => {
      test.setTimeout(120000);
      await ingestLogRowsAndWaitForCount(stream, rowsOlderMinutesHeavier());
      const x = `histogram(_timestamp, '1 minute') as "x_axis_1"`;
      dashboardId = await seed.createDashboard(`${run}_dash`, [
        seed.panel(
          "p_ordered",
          ORDERED,
          "heatmap",
          [
            heatmapQuery(
              stream,
              `SELECT ${x}, level as "y_axis_1", count(*) as "z_axis_1" FROM "${stream}" GROUP BY x_axis_1, y_axis_1 ORDER BY z_axis_1 ASC`,
            ),
          ],
          { w: 192 },
        ),
        seed.panel(
          "p_dup",
          DUPLICATED,
          "heatmap",
          [
            heatmapQuery(
              stream,
              `SELECT ${x}, level as "y_axis_1", latency as "z_axis_1" FROM "${stream}"`,
            ),
          ],
          { w: 192 },
        ),
      ]);
    });

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams([dashboardId], [[stream, "logs"]]);
    });

    test("time columns follow time even when the query orders by count", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const pm = new PageManager(page);
      await page.goto(seed.dashboardUrl(dashboardId));
      const heatmap = pm.dashboardHeatmap;

      await expect
        .poll(async () => (await heatmap.xAxisLabels(ORDERED)).length, {
          timeout: 30000,
        })
        .toBeGreaterThanOrEqual(MINUTES);
      const labels = await heatmap.xAxisLabels(ORDERED);
      expect(labels).toEqual([...labels].sort());
    });

    test("duplicate rows are reported as duplicates, not as a series limit", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const pm = new PageManager(page);
      await page.goto(seed.dashboardUrl(dashboardId));
      const heatmap = pm.dashboardHeatmap;

      await expect(heatmap.noticeChip(DUPLICATED, "duplicate-rows")).toBeVisible({
        timeout: 30000,
      });
      await expect(heatmap.noticeChip(DUPLICATED, "duplicate-rows")).toContainText(
        "Duplicate rows",
      );
      await expect(heatmap.noticeChip(DUPLICATED, "series-cap")).toHaveCount(0);
    });
  },
);
