const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  ingestRows,
  waitForSearchable,
  deleteStreamOrFail,
} = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { ingestOtlpTraces, oneSpanTracePayload, waitForStreamRows } = require("../../utils/traces-api.js");
const { generateHexId } = require("../../utils/trace-ingestion.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const MINUTE_US = 60e6;

test.describe("Logs to Traces: View trace from a log row (SC-51)", () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const LOGS = `e2e_lgap_vt_logs_${RUN}`;
  const TRACES = `e2e_lgap_vt_traces_${RUN}`;
  const TRACE_ID = generateHexId(16);
  const SPAN_ID = generateHexId(8);
  const SPAN_NAME = `lgap-view-trace-${RUN}`;
  const LOG_TS_US = Date.now() * 1000 - 2 * MINUTE_US;
  let pm;

  test.beforeAll(async ({ request }) => {
    await ingestOtlpTraces(request, TRACES, oneSpanTracePayload({
      traceId: TRACE_ID, spanId: SPAN_ID, name: SPAN_NAME, endUs: LOG_TS_US, service: "e2e-logs-view-trace",
    }));
    await ingestRows(request, ORG, LOGS, [
      { _timestamp: LOG_TS_US, message: `request handled ${RUN}`, trace_id: TRACE_ID, span_id: SPAN_ID },
    ]);
    await waitForSearchable(request, ORG, LOGS, 1);
    await waitForStreamRows(request, TRACES, 1, { traceId: TRACE_ID, timeout: 120000 });
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, LOGS);
    await deleteStreamOrFail(request, ORG, TRACES, "traces");
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "View trace in the log detail opens that trace in the chosen traces stream, around the log's time",
    { tag: ["@logsRegression", "@regression", "@P1", "@viewTrace"] },
    async ({ page }) => {
      await pm.logsPage.openLogsWithParams(LOGS, { period: "15m", sql_mode: "false", quick_mode: "false" });
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsPage.openFirstRowDetail();

      await pm.logsPage.viewTraceFromDetail(TRACES);

      await expect(page).toHaveURL(/\/web\/traces\/trace-details\?/, { timeout: 30000 });
      const params = new URL(page.url()).searchParams;
      expect(params.get("trace_id")).toBe(TRACE_ID);
      expect(params.get("stream")).toBe(TRACES);
      expect(Number(params.get("from")), "the window opens 15 minutes before the log").toBe(LOG_TS_US - 15 * MINUTE_US);
      expect(Number(params.get("to")), "the window closes 15 minutes after the log").toBe(LOG_TS_US + 15 * MINUTE_US);
      await pm.tracesPage.expectTraceDetailsVisible(30000);
      await pm.tracesPage.expectTraceTreeSpanOperationName(SPAN_ID, SPAN_NAME);
    },
  );
});
