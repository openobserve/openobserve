const { test, expect, navigateToBase } = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { ingestRows, waitForSearchable, deleteStreamOrFail } = require("../../utils/auto-run-helpers.js");
const { getAuthHeaders, getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const MINUTE_US = 60e6;

async function postApi(request, path, data) {
  const base = (process.env.INGESTION_URL || process.env.ZO_BASE_URL).replace(/\/$/, "");
  const res = await request.post(`${base}/api/${ORG}${path}`, {
    headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
    data,
  });
  expect(res.ok(), `POST ${path} -> ${res.status()}`).toBe(true);
  return res.json();
}

// ENTERPRISE ONLY: Search History needs `zoConfig.usage_enabled`, which an OSS build hardcodes false (#14316).
test.describe("Search History re-apply keeps the run's own time range (#16987)", () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const STREAM = `e2e_16987_hist_${RUN}`;
  const MARKER = `hist16987_${RUN}`;
  const TO_US = Math.floor(Date.now() / 1000) * 1e6 - 120 * MINUTE_US;
  const FROM_US = TO_US - 60 * MINUTE_US;
  const SQL = `SELECT * FROM "${STREAM}" WHERE message = '${MARKER}'`;
  let pm;

  test.beforeAll(async ({ request }) => {
    // One recent row so the stream is searchable; the window under test is older and holds the marker rows.
    const nowUs = Date.now() * 1000;
    const rows = [
      { _timestamp: nowUs - MINUTE_US, message: "recent" },
      ...Array.from({ length: 4 }, (_, i) => ({ _timestamp: TO_US - (i + 1) * MINUTE_US, message: MARKER })),
    ];
    await ingestRows(request, ORG, STREAM, rows);
    await waitForSearchable(request, ORG, STREAM, 1);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "Go to Logs reopens the query over the window it ran on, not the last 15 minutes",
    { tag: ["@bug-16987", "@regression", "@logsRegression", "@searchHistory", "@P2"] },
    async ({ page, request }) => {
      test.setTimeout(300000);
      const seededUs = Date.now() * 1000;
      // A partitioned run writes one history row per partition; mode "default" searches the whole window in one row.
      const { trace_id: traceId } = await postApi(request, "/_search?type=logs", {
        query: { sql: SQL, start_time: FROM_US, end_time: TO_US, from: 0, size: 10 },
        agent_options: { mode: "default" },
      });
      let markerRows = [];
      // Usage rows publish on ZO_USAGE_PUBLISH_INTERVAL (60s by default), later under load.
      await expect
        .poll(
          async () => {
            const { hits } = await postApi(request, "/_search_history", {
              stream_type: "logs",
              stream_name: STREAM,
              start_time: seededUs - MINUTE_US,
              end_time: Date.now() * 1000 + MINUTE_US,
            });
            markerRows = (hits ?? []).filter((row) => row.sql.includes(MARKER));
            return markerRows.length;
          },
          { timeout: 180000, intervals: [2000], message: "the seeded search must reach Search History" },
        )
        .toBeGreaterThan(0);
      expect(
        markerRows.map((row) => [row.trace_id, row.start_time, row.end_time]),
        "Precondition: the seeded search is the only marker row, and it spans the fixed window",
      ).toEqual([[traceId, FROM_US, TO_US]]);

      await pm.searchHistoryPage.gotoDirect(process.env.ZO_BASE_URL, ORG);
      const reapplied = pm.logsPage.trackSearchRequests({ stream: MARKER });
      await pm.searchHistoryPage.reApplyQuery(MARKER);
      const reappliedSql = await pm.logsPage.getQueryEditorTextWhenReady(MARKER, 30000);
      expect(reappliedSql.trim(), "Go to Logs re-applies the query that ran").toBe(SQL);

      const params = new URL(page.url()).searchParams;
      expect(params.get("period"), "the link must not fall back to a relative period").toBeNull();
      expect([Number(params.get("from")), Number(params.get("to"))]).toEqual([FROM_US, TO_US]);

      await pm.logsPage.expectRunQueryPromptVisible();
      await pm.logsPage.clickRunQueryPromptAction();
      await expect
        .poll(() => reapplied.filter((r) => !r.histogram).length, { timeout: 30000, message: "the re-applied query must run" })
        .toBeGreaterThan(0);
      const rerun = reapplied.filter((r) => !r.histogram).at(-1);
      expect([rerun.startTime, rerun.endTime], "the re-run searches the run's window").toEqual([FROM_US, TO_US]);
    },
  );
});
