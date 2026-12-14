const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  ingestOtlpTraces,
  oneSpanTracePayload,
  waitForStreamRows,
  deleteStream,
} = require("../../utils/traces-api.js");

const STREAM = `trace_17365_${Date.now()}`;
const SPANS = 7;

test.describe("Traces SQL Mode result columns (#17365)", () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    const endUs = Date.now() * 1000 - 60e6;
    const payload = oneSpanTracePayload({
      traceId: "17365".padEnd(32, "0"),
      spanId: "17365".padEnd(16, "0"),
      name: "span 0",
      endUs,
      service: "svc-17365",
    });
    const [template] = payload.resourceSpans[0].scopeSpans[0].spans;
    payload.resourceSpans[0].scopeSpans[0].spans = Array.from(
      { length: SPANS },
      (_, i) => ({
        ...template,
        spanId: `17365${String(i).padStart(11, "0")}`,
        name: `span ${i}`,
      }),
    );
    await ingestOtlpTraces(request, STREAM, payload);
    await waitForStreamRows(request, STREAM, SPANS);
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    await pm.tracesPage.navigateToTracesUrlWithStream(STREAM);
    await pm.tracesPage.switchToSpansMode();
    await pm.tracesPage.toggleSqlModeFromToolbar();
    await pm.tracesPage.expectSqlMode(true);
  });

  test(
    "a count aliased as duration shows as a plain number, not a time",
    { tag: ["@bug-17365", "@P3", "@regression", "@tracesRegression"] },
    async () => {
      await pm.tracesPage.setQueryEditorValue(
        `SELECT count(*) AS duration FROM "${STREAM}"`,
      );
      await pm.tracesPage.setTimeRange("15m");
      await pm.tracesPage.runSearch();

      await expect(pm.tracesPage.getSqlResultFirstCell()).toHaveText(
        new RegExp(`^\\s*${SPANS}\\s*$`),
        { timeout: 20000 },
      );
    },
  );
});
