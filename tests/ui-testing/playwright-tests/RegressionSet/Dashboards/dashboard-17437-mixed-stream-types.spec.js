// A panel with a logs query and a traces query sends one multi-stream search per stream type (#17437, PR #17730).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const {
  ingestOtlpTraces,
  waitForSearch,
} = require("../../utils/traces-api.js");
const seed = require("../../utils/dashboard-panel-seed.js");

const PANEL_TITLE = "mixed logs and traces";
const LOG_ROWS = 40;

test.describe(
  "Dashboard panel mixing logs and traces queries (#17437)",
  {
    tag: ["@bug-17437", "@P1", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_mix");
    const logsStream = `${run}_logs`;
    const tracesStream = `${run}_traces`;
    let dashboardId;

    test.beforeAll(async ({ playwright }) => {
      test.setTimeout(180000);
      await seed.ingestSpreadLogRows(logsStream, LOG_ROWS, (i) => ({
        level: i % 2 ? "info" : "error",
        message: `${run} row ${i}`,
      }));
      const request = await playwright.request.newContext();
      try {
        await ingestOtlpTraces(
          request,
          tracesStream,
          seed.spreadTracePayload(`${run}-svc`),
          { message: "Precondition: traces must ingest" },
        );
        await waitForSearch(request, `SELECT trace_id FROM "${tracesStream}"`, {
          expected: 20,
          message: "Precondition: 20 seeded spans must be searchable",
        });
      } finally {
        await request.dispose();
      }
      // The traces stream name exists only as a traces stream, so a search sent as logs cannot find it.
      dashboardId = await seed.createDashboard(`${run}_dash`, [
        seed.panel("p_mixed", PANEL_TITLE, "bar", [
          seed.countPerMinuteQuery(logsStream, "logs"),
          seed.countPerMinuteQuery(tracesStream, "traces"),
        ]),
      ]);
    });

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams(
        [dashboardId],
        [
          [logsStream, "logs"],
          [tracesStream, "traces"],
        ],
      );
    });

    test("runs the logs query as logs and the traces query as traces, and draws without an error", async ({
      page,
      context,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const pm = new PageManager(page);
      const searches = seed.trackMultiStreamSearches(context);

      await pm.dashboardPointExplorer.openDashboard(
        seed.dashboardUrl(dashboardId),
      );

      await expect
        .poll(() => searches.map((s) => s.type).sort(), {
          message: "one _search_multi_stream per stream type",
          timeout: 30000,
        })
        .toEqual(["logs", "traces"]);
      const byType = Object.fromEntries(
        searches.map((s) => [s.type, s.sqls.join("\n")]),
      );
      testLogger.info("Multi-stream searches", { byType });
      expect(byType.logs).toContain(`"${logsStream}"`);
      expect(byType.logs).not.toContain(`"${tracesStream}"`);
      expect(byType.traces).toContain(`"${tracesStream}"`);
      expect(byType.traces).not.toContain(`"${logsStream}"`);

      await pm.dashboardPointExplorer.waitForPanelChart(PANEL_TITLE);
      await expect(
        pm.dashboardPointExplorer
          .panel(PANEL_TITLE)
          .locator(pm.dashboardNotices.errorIcon),
      ).toHaveCount(0);
    });
  },
);
