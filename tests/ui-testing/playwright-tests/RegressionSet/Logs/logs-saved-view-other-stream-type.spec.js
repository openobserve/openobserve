const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { LogsActionsPage } = require("../../../pages/logsPages/logsActionsPage.js");
const {
  ingestRows,
  waitForSearchable,
  deleteStreamOrFail,
  deleteSavedViewOrFail,
} = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const LOG_ROWS = 9;
const METRIC_SAMPLES = 4;

test.describe("Logs saved view of another stream type", () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const LOG_STREAM = `lpf2v_svx_logs_${RUN}`;
  const METRIC = `lpf2v_svx_metric_${RUN}`;
  const createdViews = [];
  let pm;
  let logsActions;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    await ingestRows(
      request,
      ORG,
      LOG_STREAM,
      Array.from({ length: LOG_ROWS }, (_, i) => ({
        _timestamp: nowUs - 60e6 - i * 1e6,
        level: "info",
        seq: i,
      })),
    );
    await LogsActionsPage.ingestMetricSamples(
      request,
      METRIC,
      Array.from({ length: METRIC_SAMPLES }, (_, i) => ({
        ts: nowUs - 90e6 - i * 10e6,
        value: i + 1,
        host: "lpf2v",
      })),
    );
    await waitForSearchable(request, ORG, LOG_STREAM, LOG_ROWS);
    await waitForSearchable(request, ORG, METRIC, METRIC_SAMPLES, 120000, "metrics");
  });

  test.afterAll(async ({ request }) => {
    const errors = [];
    for (const id of createdViews)
      await deleteSavedViewOrFail(request, ORG, id).catch((e) => errors.push(e.message));
    for (const [stream, type] of [
      [LOG_STREAM, "logs"],
      [METRIC, "metrics"],
    ])
      await deleteStreamOrFail(request, ORG, stream, type).catch((e) => errors.push(e.message));
    if (errors.length) throw new Error(`cleanup failed: ${errors.join("; ")}`);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    logsActions = new LogsActionsPage(page);
  });

  test(
    "applying a metrics view from a logs search switches the page to metrics and shows the metric's samples",
    { tag: ["@savedViews", "@P2", "@regression", "@logsRegression"] },
    async ({ page }) => {
      const viewName = `lpf2v_svx_view_${RUN}`;
      createdViews.push(
        await pm.logsPage.createSavedViewViaApi(viewName, {
          data: {
            stream: {
              selectedStream: [METRIC],
              streamType: "metrics",
              selectedFields: [],
            },
            resultGrid: { columns: [] },
            query: "",
          },
          meta: { sqlMode: false },
        }),
      );
      await pm.logsPage.openLogsWithQueryText(LOG_STREAM, "", "15m");
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getResultHitsCount(), "setup: the logs run").toBe(LOG_ROWS);
      await expect(page.locator(logsActions.backToLogsBtn)).toBeHidden();

      const metricSearch = page.waitForRequest(
        (req) =>
          req.method() === "POST" &&
          /\/_search(_stream)?\?/.test(req.url()) &&
          new URL(req.url()).searchParams.get("type") === "metrics" &&
          !req.url().includes("is_ui_histogram=true"),
        { timeout: 30000 },
      );
      await pm.logsPage.applySavedViewByName(viewName);
      await metricSearch;
      await expect(pm.logsPage.toastByVariant("success")).toHaveAttribute(
        "data-test-message",
        new RegExp(viewName),
        { timeout: 15000 },
      );

      await expect.poll(() => logsActions.logsUrlParams(), { timeout: 15000 }).toEqual({
        streamType: "metrics",
        stream: METRIC,
      });
      await expect(page.locator(logsActions.backToLogsBtn)).toBeVisible();
      await expect(page.locator(logsActions.streamSelectTrigger)).toContainText(METRIC);
      await expect
        .poll(() => pm.logsPage.getResultHitsCount(), {
          timeout: 30000,
          message: "the metric's samples, not the logs rows",
        })
        .toBe(METRIC_SAMPLES);
    },
  );
});
