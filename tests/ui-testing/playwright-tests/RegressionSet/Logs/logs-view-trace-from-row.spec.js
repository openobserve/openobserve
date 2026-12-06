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
const { getAuthHeaders, getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { ingestBase } = require("../../utils/ingest-url.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");
const { selectOSelectOption } = require("../../../pages/alertsPages/oselectHelpers.js");

const ORG = getOrgIdentifier() || "default";
const MINUTE_US = 60e6;
const hex = (bytes) =>
  Array.from({ length: bytes * 2 }, () => Math.floor(Math.random() * 16).toString(16)).join("");

async function ingestOneSpanTrace(request, stream, { traceId, spanId, name, endUs }) {
  const endNs = BigInt(endUs) * 1000n;
  const response = await request.post(`${ingestBase(process.env.INGESTION_URL || process.env.ZO_BASE_URL)}/api/${ORG}/v1/traces`, {
    headers: { ...getAuthHeaders(), "Content-Type": "application/json", "stream-name": stream },
    data: {
      resourceSpans: [{
        resource: { attributes: [{ key: "service.name", value: { stringValue: "e2e-logs-view-trace" } }] },
        scopeSpans: [{
          scope: { name: "e2e" },
          spans: [{
            traceId,
            spanId,
            name,
            kind: 2,
            startTimeUnixNano: String(endNs - 5_000_000n),
            endTimeUnixNano: String(endNs),
            attributes: [],
            status: {},
          }],
        }],
      }],
    },
  });
  if (!response.ok()) throw new Error(`trace ingest failed: ${response.status()} ${await response.text()}`);
}

async function waitForTraceSearchable(request, stream, traceId, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const now = Date.now() * 1000;
    const response = await request.post(`${process.env.ZO_BASE_URL}/api/${ORG}/_search?type=traces`, {
      headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
      data: {
        query: {
          sql: `SELECT trace_id FROM "${stream}" WHERE trace_id = '${traceId}'`,
          start_time: now - 60 * MINUTE_US,
          end_time: now,
          size: 1,
        },
      },
    });
    if (response.ok() && ((await response.json()).hits ?? []).length) return;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`trace ${traceId} not searchable in ${stream} within ${timeoutMs} ms`);
}

test.describe("Logs to Traces: View trace from a log row (SC-51)", () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const LOGS = `e2e_lgap_vt_logs_${RUN}`;
  const TRACES = `e2e_lgap_vt_traces_${RUN}`;
  const TRACE_ID = hex(16);
  const SPAN_ID = hex(8);
  const SPAN_NAME = `lgap-view-trace-${RUN}`;
  const LOG_TS_US = Date.now() * 1000 - 2 * MINUTE_US;
  let pm;

  test.beforeAll(async ({ request }) => {
    await ingestOneSpanTrace(request, TRACES, { traceId: TRACE_ID, spanId: SPAN_ID, name: SPAN_NAME, endUs: LOG_TS_US });
    await ingestRows(request, ORG, LOGS, [
      { _timestamp: LOG_TS_US, message: `request handled ${RUN}`, trace_id: TRACE_ID, span_id: SPAN_ID },
    ]);
    await waitForSearchable(request, ORG, LOGS, 1);
    await waitForTraceSearchable(request, TRACES, TRACE_ID);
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
      await page.locator('[data-test="o2-table-cell-message"]').first().click();
      await expect(page.locator('[data-test="logs-search-result-detail-dialog"]')).toBeVisible({ timeout: 15000 });

      await selectOSelectOption(page, '[data-test="log-detail-view-trace-stream-select"]', TRACES);
      await page.locator('[data-test="log-detail-view-trace-btn"]').click();

      await expect(page).toHaveURL(/\/web\/traces\/trace-details\?/, { timeout: 30000 });
      const params = new URL(page.url()).searchParams;
      expect(params.get("trace_id")).toBe(TRACE_ID);
      expect(params.get("stream")).toBe(TRACES);
      expect(Number(params.get("from")), "the window opens 15 minutes before the log").toBe(LOG_TS_US - 15 * MINUTE_US);
      expect(Number(params.get("to")), "the window closes 15 minutes after the log").toBe(LOG_TS_US + 15 * MINUTE_US);
      await expect(page.locator('[data-test="trace-details-tree"]')).toBeVisible({ timeout: 30000 });
      await expect(page.locator(`[data-test="trace-tree-span-operation-name-${SPAN_ID}"]`)).toHaveText(SPAN_NAME, { timeout: 30000 });
    },
  );
});
