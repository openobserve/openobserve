// Flame graph panels name a capped top-N result and draw a 5,000-frame stack (#17515, PR #17556).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");

// Above the server's default 1000-row limit for a dashboard query.
const STACKS = 1200;
const DEEP_FRAMES = 5000;
const TOP = "flame top stacks";
const DEEP = "flame deep stack";

test.describe(
  "Flame graph panel follow-ups (#17515)",
  {
    tag: ["@bug-17515", "@P3", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_flame");
    const wide = `${run}_wide`;
    const deep = `${run}_deep`;
    let dashboardId;

    test.beforeAll(async () => {
      test.setTimeout(120000);
      await seed.ingestSpreadLogRows(wide, STACKS, (i) => ({
        stack: `main;handler_${i % 40};leaf_${i}`,
        value: i + 1,
      }));
      const frames = Array.from(
        { length: DEEP_FRAMES },
        (_, i) => `f${i}`,
      ).join(";");
      await seed.ingestSpreadLogRows(deep, 1, () => ({
        stack: frames,
        value: 1,
      }));
      const flame = (stream) =>
        seed.customQuery(
          stream,
          "logs",
          `SELECT stack, sum(value) AS value FROM "${stream}" GROUP BY stack ORDER BY value DESC`,
          { x: ["stack"], y: ["value"] },
        );
      dashboardId = await seed.createDashboard(`${run}_dash`, [
        seed.panel("p_top", TOP, "flame-graph", [flame(wide)]),
        seed.panel("p_deep", DEEP, "flame-graph", [flame(deep)]),
      ]);
    });

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams(
        [dashboardId],
        [
          [wide, "logs"],
          [deep, "logs"],
        ],
      );
    });

    test('a capped ORDER BY value DESC result is named "Top 1,000 stacks"', async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const pm = new PageManager(page);
      await pm.dashboardPointExplorer.openDashboard(
        seed.dashboardUrl(dashboardId),
      );

      await expect(pm.dashboardNotices.panelFlameGraphPlot(TOP)).toBeVisible({
        timeout: 30000,
      });
      await expect(
        pm.dashboardNotices.panelNoticeChip(TOP, "capped-stacks"),
      ).toHaveText(/Top 1,000 stacks/, { timeout: 30000 });
    });

    test("a 5,000-frame stack draws instead of failing on the call stack", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const pm = new PageManager(page);
      const pageErrors = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await pm.dashboardPointExplorer.openDashboard(
        seed.dashboardUrl(dashboardId),
      );

      await expect(pm.dashboardNotices.panelFlameGraphPlot(DEEP)).toBeVisible({
        timeout: 30000,
      });
      await expect(pm.dashboardNotices.panelErrorIcon(DEEP)).toHaveCount(0);
      await expect(pm.dashboardNotices.panelByTitle(DEEP)).not.toContainText(
        "Maximum call stack",
      );
      expect(pageErrors.filter((m) => /call stack/i.test(m))).toEqual([]);
    });
  },
);
