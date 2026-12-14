const { test, expect } = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const {
  createCorrelationOrg,
  deleteOrg,
  ingestLogs,
  saveIdentity,
  waitForServices,
} = require("../utils/correlation-api-helpers.js");
const {
  withSetupPage,
  openLogsAndQuery,
  openFirstRowDialog,
} = require("../utils/correlation-ui-helpers.js");
const {
  ingestOtlpTraces,
  oneSpanTracePayload,
  waitForStreamRows,
} = require("../utils/traces-api.js");

const LOG_STREAM = "t17749_logs";
const LOG_SERVICE = "svc-logs-17749";
// The spans name another service, so correlation finds no trace stream for the log's service.
const SPAN_SERVICE = "svc-spans-17749";
const SPAN_NAME = "checkout-17749";
const hex = (n) =>
  Array.from({ length: n }, () =>
    Math.floor(Math.random() * 16).toString(16),
  ).join("");

test.describe.configure({ mode: "serial" });

test.describe(
  "Log detail Traces tab finds the trace by its id (#17749)",
  { tag: "@enterprise" },
  () => {
    let org;
    const traceId = hex(32);

    test.beforeAll(async ({ browser }) => {
      test.setTimeout(600_000);
      await withSetupPage(browser, async (page) => {
        org = await createCorrelationOrg(page, "corr_17749");
        const save = await saveIdentity(page, org, {
          sets: [{ id: "k8s", label: "K8s", distinguish_by: ["k8s-cluster"] }],
          tracked_alias_ids: ["k8s-cluster"],
          service_optional: false,
        });
        expect(save.status, JSON.stringify(save.body)).toBe(200);
        await ingestOtlpTraces(
          page.request,
          "default",
          oneSpanTracePayload({
            traceId,
            spanId: hex(16),
            name: SPAN_NAME,
            endUs: Date.now() * 1000,
            service: SPAN_SERVICE,
          }),
          { org },
        );
        await waitForStreamRows(page.request, "default", 1, { traceId, org });
        await ingestLogs(page, org, LOG_STREAM, [
          {
            service: LOG_SERVICE,
            k8s_cluster: "c17749",
            trace_id: traceId,
            message: "order placed",
          },
        ]);
        await waitForServices(
          page,
          org,
          (rows) =>
            rows.some(
              (row) =>
                row.service_name === LOG_SERVICE &&
                (row.logs_streams || []).includes(LOG_STREAM),
            ),
          `${LOG_SERVICE} discovered with its log stream`,
        );
      });
    });

    test.afterAll(async ({ browser }) => {
      await withSetupPage(browser, (page) => deleteOrg(page, org));
    });

    test.beforeEach(async ({}, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
    });

    test(
      "a log whose service has no correlated trace stream still shows its trace",
      { tag: ["@bug-17749", "@P2", "@regression", "@logsRegression"] },
      async ({ page }) => {
        await openLogsAndQuery(page, org, LOG_STREAM);
        await openFirstRowDialog(page);
        await page
          .locator('[data-test="correlated-traces-tab"]')
          .first()
          .click();

        await expect(
          page.locator(".telemetry-correlation-traces").first(),
        ).toBeVisible({ timeout: 60_000 });
        await expect(
          page.locator(".telemetry-correlation-traces").first(),
        ).toContainText(SPAN_NAME);
        await expect(
          page.locator('[data-test^="correlation-no-traces-state"]'),
        ).toHaveCount(0);
      },
    );
  },
);
