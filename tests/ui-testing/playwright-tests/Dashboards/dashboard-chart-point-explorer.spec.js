// Dashboard chart-point explorers - E2E Tests
// PR #16428: feat(dashboards): view logs, traces and metrics from a chart point
// Right-clicking a chart point offers View logs / View traces / View metrics, each opening the
// panel's explorer drawer scoped to the clicked time slice and series.

import { test, expect, navigateToBase } from "../utils/enhanced-baseFixtures.js";
import PageManager from "../../pages/page-manager";
import testLogger from "../utils/test-logger.js";
import {
  LEVELS,
  MINUTES,
  ROWS_PER_LEVEL_PER_MIN,
  METRIC_HOST,
  PANELS,
  newRun,
  newSeedRequestContext,
  seedPointExplorerData,
  cleanupPointExplorerData,
  dashboardUrl,
} from "./utils/pointExplorerFixtures.js";

const LEVEL_IN_DETAIL = new RegExp(`level=(${LEVELS.join("|")})`);
const SLICE = /\d{2}:\d{2}(:\d{2})?–\d{2}:\d{2}(:\d{2})?/;

const run = newRun();

test.describe("Dashboard chart-point explorers", () => {
  // One seeded dashboard for the whole file: keep its tests in one worker, without serial's skip-on-failure.
  test.describe.configure({ mode: "default" });

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(240000);
    const request = await newSeedRequestContext(playwright);
    try {
      await seedPointExplorerData(request, run);
    } finally {
      await request.dispose();
    }
  });

  test.afterAll(async () => {
    await cleanupPointExplorerData(run);
  });

  let pm;

  test.beforeEach(async ({ page }) => {
    await navigateToBase(page);
    pm = new PageManager(page);
    await pm.dashboardPointExplorer.openDashboard(dashboardUrl(run));
  });

  // ===== P0 =====

  test(
    "should offer View logs after the Create alert items when right-clicking a logs bar, scoped to the clicked bucket and level",
    { tag: ["@dashboardPointExplorer", "@smoke", "@P0"] },
    async () => {
      const explorer = pm.dashboardPointExplorer;

      await explorer.rightClickPoint(PANELS.logsBar, { expectedItem: "view-logs" });
      await explorer.expectAlertItemsVisible();
      await explorer.expectViewRowsAfterAlertItems();

      const detail = await explorer.menuItemDetailText("view-logs");
      testLogger.info("View logs detail", { detail });
      expect(detail, "the row names the clicked minute").toMatch(SLICE);
      const level = detail.match(LEVEL_IN_DETAIL)?.[1];
      expect(level, `the row names the clicked series: "${detail}"`).toBeTruthy();

      await explorer.selectMenuItem("view-logs");
      await explorer.expectDrawerOpen("logs");

      // One 1-minute bucket of one level holds exactly ROWS_PER_LEVEL_PER_MIN rows.
      await explorer.expectLogRowCount(ROWS_PER_LEVEL_PER_MIN);
      for (const text of await explorer.logRecordTexts()) {
        expect(text).toContain(level);
        expect(text).toContain(`pe-${run.id}`);
      }
    }
  );

  test(
    "should open a log event from the Logs Explorer, step through it, and close back to the list then the dashboard",
    { tag: ["@dashboardPointExplorer", "@smoke", "@P0"] },
    async () => {
      const explorer = pm.dashboardPointExplorer;

      await explorer.rightClickPoint(PANELS.logsBar, { expectedItem: "view-logs" });
      await explorer.selectMenuItem("view-logs");
      await explorer.expectDrawerOpen("logs");
      await explorer.expectLogRowCount(ROWS_PER_LEVEL_PER_MIN);

      await explorer.openFirstLogDetail();
      await expect.poll(() => explorer.logDetailPositionText(), { timeout: 15000 }).toBe(`1 / ${ROWS_PER_LEVEL_PER_MIN}`);
      await explorer.clickLogDetailNext();
      await expect.poll(() => explorer.logDetailPositionText(), { timeout: 15000 }).toBe(`2 / ${ROWS_PER_LEVEL_PER_MIN}`);

      // With an event open, Escape steps back to the list and keeps the drawer.
      await explorer.pressEscape();
      await explorer.expectBackOnLogList();

      // From the list, Escape closes the drawer.
      await explorer.pressEscape();
      await explorer.expectDrawerClosed();
    }
  );

  // ===== P1 =====

  test(
    "should scope a pie slice to the whole panel range and list every row of that level",
    { tag: ["@dashboardPointExplorer", "@functional", "@P1"] },
    async () => {
      const explorer = pm.dashboardPointExplorer;

      await explorer.rightClickPoint(PANELS.logsPie, { expectedItem: "view-logs", yFraction: 0.5 });
      // Pie has no alert series, so the menu carries the point rows only.
      await explorer.expectAlertItemsAbsent();

      const detail = await explorer.menuItemDetailText("view-logs");
      expect(detail).toContain("Whole range");
      const level = detail.match(LEVEL_IN_DETAIL)?.[1];
      expect(level, `the row names the clicked slice: "${detail}"`).toBeTruthy();

      await explorer.selectMenuItem("view-logs");
      await explorer.expectDrawerOpen("logs");

      await explorer.expectLogRowCount(MINUTES * ROWS_PER_LEVEL_PER_MIN);
      for (const text of await explorer.logRecordTexts()) {
        expect(text).toContain(level);
      }
    }
  );

  test(
    "should open the filter row in write-your-own mode with the point's filter, and share the chips choice with the Traces Explorer",
    { tag: ["@dashboardPointExplorer", "@functional", "@P1"] },
    async () => {
      const explorer = pm.dashboardPointExplorer;
      await explorer.clearStoredFilterMode();

      try {
        await explorer.rightClickPoint(PANELS.logsBar, { expectedItem: "view-logs" });
        const level = (await explorer.menuItemDetailText("view-logs")).match(LEVEL_IN_DETAIL)?.[1];
        await explorer.selectMenuItem("view-logs");
        await explorer.expectDrawerOpen("logs");
        await explorer.waitForLogRows();

        // Hidden until the header button opens it; write-your-own is the default.
        await explorer.openLogFilterRow();
        await explorer.expectQueryEditorMode("log-explorer");
        const sql = await explorer.filterEditorText("log-explorer");
        expect(sql).toContain(run.logsStream);
        expect(sql).toContain(`level = '${level}'`);

        await explorer.toggleFilterBuilder("log-explorer");
        await explorer.expectBuilderMode("log-explorer");
        expect(await explorer.storedFilterMode()).toBe("builder");

        await explorer.closeDrawer();

        // One remembered choice for all three explorers: the Traces Explorer opens on chips too.
        await explorer.rightClickPoint(PANELS.tracesBar, { expectedItem: "view-traces" });
        await explorer.selectMenuItem("view-traces");
        await explorer.expectDrawerOpen("traces");
        await explorer.openTraceFilterRow();
        await explorer.expectBuilderMode("trace-explorer");
      } finally {
        await explorer.clearStoredFilterMode();
      }
    }
  );

  test(
    "should show the query error when an edited Logs Explorer query cannot run",
    { tag: ["@dashboardPointExplorer", "@functional", "@P1"] },
    async () => {
      const explorer = pm.dashboardPointExplorer;
      await explorer.clearStoredFilterMode();

      await explorer.rightClickPoint(PANELS.logsBar, { expectedItem: "view-logs" });
      await explorer.selectMenuItem("view-logs");
      await explorer.expectDrawerOpen("logs");
      await explorer.waitForLogRows();

      await explorer.openLogFilterRow();
      await explorer.expectQueryEditorMode("log-explorer");
      await explorer.fillFilterEditor("log-explorer", `SELECT pe_no_such_fn(level) FROM "${run.logsStream}"`);
      await explorer.runLogQuery();

      await explorer.expectLogQueryError();
    }
  );

  test(
    "should open the Traces Explorer directly from a traces-stream bar, list the bucket's one trace and open it",
    { tag: ["@dashboardPointExplorer", "@functional", "@P1"] },
    async () => {
      const explorer = pm.dashboardPointExplorer;

      await explorer.rightClickPoint(PANELS.tracesBar, { expectedItem: "view-traces" });
      // A traces stream has no logs to show.
      await explorer.expectMenuItemAbsent("view-logs");
      expect(await explorer.menuItemDetailText("view-traces")).toMatch(SLICE);

      await explorer.selectMenuItem("view-traces");
      await explorer.expectDrawerOpen("traces");

      // One single-span trace was seeded per minute.
      await explorer.expectTraceRowCount(1);
      expect((await explorer.traceRowTexts())[0]).toMatch(/pe-op-\d{2}/);

      await explorer.openFirstTrace();
      await explorer.pressEscape();
      await explorer.expectBackOnTraceList();
    }
  );

  test(
    "should open the Metrics Explorer directly from a PromQL bar, filtered to the clicked series",
    { tag: ["@dashboardPointExplorer", "@functional", "@P1"] },
    async () => {
      const explorer = pm.dashboardPointExplorer;

      await explorer.rightClickPoint(PANELS.metricsBar, { expectedItem: "view-metrics" });
      // PromQL panels have no logs stream behind them.
      await explorer.expectMenuItemAbsent("view-logs");
      const detail = await explorer.menuItemDetailText("view-metrics");
      expect(detail).toContain(`host=${METRIC_HOST}`);

      await explorer.selectMenuItem("view-metrics");
      await explorer.expectDrawerOpen("metrics");

      const rows = await explorer.metricRowTexts();
      expect(rows.length).toBeGreaterThan(0);
      for (const text of rows) {
        expect(text).toContain(METRIC_HOST);
      }

      await explorer.openFirstMetricSample();
      await explorer.pressEscape();
      await explorer.expectBackOnMetricList();
    }
  );

  // ===== P2 =====

  test(
    "should keep left-click unchanged: no point menu and no explorer on a panel without drilldowns",
    { tag: ["@dashboardPointExplorer", "@functional", "@P2"] },
    async () => {
      const explorer = pm.dashboardPointExplorer;

      await explorer.leftClickChartCentre(PANELS.logsBar);

      await explorer.expectMenuHidden();
      expect(await explorer.visibleMenuItemIds(), "left-click must not offer View rows").toEqual([]);
      await explorer.expectDrawerClosed();
    }
  );
});
