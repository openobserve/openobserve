const { test, expect, navigateToBase } = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");
const { SearchJobInspectorPage } = require("../../pages/logsPages/searchJobInspectorPage.js");
const { ingestRows, waitForSearchable, deleteStreamOrFail, readConfig } = require("../utils/auto-run-helpers.js");
const { orgId, ensureOrg } = require("../utils/regression-seed-api.js");
const { uniqueSuffix } = require("../utils/unique-suffix.js");

// Self-hosted has no org delete, so the second org the live-mode org-switch spec uses is reused.
const OTHER_ORG_NAME = "e2e_live_mode_org_switch";
const ROWS = 7;

test.describe("Search Job Inspector", { tag: ["@enterprise", "@searchJobInspector", "@logs"] }, () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const STREAM = `lpf3_insp_${RUN}`;
  const MARKER = `lpf3insp-${RUN}`;
  const SQL = `SELECT * FROM "${STREAM}" WHERE message LIKE '%${MARKER}%'`;
  let pm;
  let inspector;

  test.beforeAll(async ({ request }) => {
    expect(
      (await readConfig(request, orgId())).search_inspector_enabled,
      "start this shard with ZO_SEARCH_INSPECTOR_ENABLED=true",
    ).toBe(true);
    const nowUs = Date.now() * 1000;
    const rows = Array.from({ length: ROWS }, (_, i) => ({ _timestamp: nowUs - 60e6 - i * 1e6, message: `${MARKER} ${i}` }));
    await ingestRows(request, orgId(), STREAM, rows);
    await waitForSearchable(request, orgId(), STREAM, ROWS);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, orgId(), STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    inspector = new SearchJobInspectorPage(page);
  });

  const runAndGetTraceId = (sql = SQL) => inspector.runAndGetTraceId(pm.logsPage, { stream: STREAM, marker: MARKER, sql });

  test(
    "Search Inspect from the menu opens the profile of the trace id typed in",
    { tag: ["@P1"] },
    async ({ page }) => {
      const { traceId } = await runAndGetTraceId();
      await inspector.inspectViaDialog(traceId);

      const url = new URL(page.url());
      expect(url.pathname).toBe(inspector.inspectorPath);
      expect(url.searchParams.get("trace_id")).toBe(traceId);
      await inspector.waitForProfile();
      await inspector.openViewQuery();
      await inspector.expectSqlDrawerContains(STREAM, MARKER);
    },
  );

  test(
    "Inspect from the results bar opens this run's profile: its SQL, its result count, its execution events",
    { tag: ["@P0"] },
    async ({ page }) => {
      const { traceId } = await runAndGetTraceId();
      await inspector.openResultInspect();

      expect(new URL(page.url()).searchParams.get("trace_id"), "the inspector opens this run's trace").toBe(traceId);
      await inspector.waitForProfile();
      await inspector.expectStatValue("Results", String(ROWS));
      await inspector.expectEventRows();
      await inspector.openViewQuery();
      await inspector.expectSqlDrawerContains(STREAM, MARKER);
      await inspector.expectCopySqlVisible();
    },
  );

  test(
    "Inspect from Search History opens the profile of that history row",
    { tag: ["@P2", "@slow"] },
    async ({ page }) => {
      test.setTimeout(300000);
      const historyMarker = `h3-${RUN}`;
      const { traceIds } = await runAndGetTraceId(`${SQL} AND message != '${historyMarker}'`);

      await pm.searchHistoryPage.gotoDirect(process.env.ZO_BASE_URL, orgId());
      // Usage rows publish on ZO_USAGE_PUBLISH_INTERVAL, later under load.
      await inspector.inspectFromHistory(pm.searchHistoryPage, historyMarker, { attempts: 36 });

      // History lists the histogram search too, so the row may be either search of this run.
      expect(traceIds, "the inspector opens a trace of that run").toContain(new URL(page.url()).searchParams.get("trace_id"));
      await inspector.waitForProfile();
      await inspector.openViewQuery();
      await inspector.expectSqlDrawerContains(historyMarker);
    },
  );

  test(
    "Back from the inspector returns to the Logs search it came from",
    { tag: ["@P2"] },
    async ({ page }) => {
      await runAndGetTraceId();
      await inspector.openResultInspect();
      await inspector.clickBack();

      await expect(page).toHaveURL(/\/web\/logs\?/, { timeout: 15000 });
      expect(new URL(page.url()).searchParams.get("stream")).toBe(STREAM);
      await expect.poll(() => pm.logsPage.getVisibleResultTitleText(), { timeout: 30000 }).toContain(`out of ${ROWS} events`);
    },
  );

  test(
    "A malformed trace id shows the server's refusal, not a blank profile",
    { tag: ["@P2"] },
    async () => {
      await inspector.navigateToInspector(`lpf3-not-a-trace-${RUN}`);

      await inspector.expectErrorBannerContains("start_time/end_time must be valid i64");
      await inspector.expectStatValue("Results", "NA");
    },
  );

  test(
    "A trace from another org opens empty there: tiles NA, View Query disabled",
    { tag: ["@P1", "@orgSwitch"] },
    async ({ page }) => {
      const otherOrg = await ensureOrg(OTHER_ORG_NAME);
      const { traceId } = await runAndGetTraceId();

      await inspector.navigateToInspector(traceId);
      await inspector.waitForProfile();
      await inspector.openViewQuery();
      await inspector.expectSqlDrawerContains(MARKER);

      await pm.logsPage.openLogsWithParams(STREAM, { period: "15m", sql_mode: "true", quick_mode: "false" });
      await pm.logsAutoRefreshPage.switchOrg(otherOrg);
      await inspector.inspectViaDialog(traceId);

      expect(new URL(page.url()).searchParams.get("org_identifier"), "Precondition: inspected from the other org").toBe(otherOrg);
      await inspector.expectNoErrorBanner();
      await inspector.expectStatValue("Results", "NA");
      await inspector.expectViewQueryDisabled();
      await inspector.viewQueryTrigger().click({ force: true });
      await inspector.expectSqlDrawerStaysClosed();
    },
  );
});
