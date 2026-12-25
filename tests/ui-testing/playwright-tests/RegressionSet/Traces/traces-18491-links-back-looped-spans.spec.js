// A history step must hold the search that ran, and spans whose parents loop must still show (#18491).
const { test, expect, navigateToBase } = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { TracesRegressionPage } = require("../../../pages/tracesPages/tracesRegressionPage.js");
const {
  hexId,
  otlpSpan,
  uniqueTraceStream,
  ingestSpansAndWait,
  deleteTraceStream,
} = require("../../../pages/tracesPages/tracesFixtures.js");

test.describe("Traces Back and looped spans (#18491)", () => {
  test.describe.configure({ mode: "serial" });
  const stream = uniqueTraceStream("18491");
  const nowNs = BigInt(Date.now()) * 1000000n;
  const loopTrace = hexId(16);
  const rootId = hexId(8);
  const loopX = hexId(8);
  const loopY = hexId(8);
  const queryA = "service_name='svc18491a'";
  const queryB = "service_name='svc18491b'";
  let tr;
  let pm;

  test.beforeAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    await deleteTraceStream(request, stream);
    const loop = [
      otlpSpan({ traceId: loopTrace, spanId: rootId, name: "loop-root-op", nowNs, agoMs: 120000, durationNs: 90000000 }),
      otlpSpan({ traceId: loopTrace, spanId: loopX, parentSpanId: loopY, name: "loop-x-op", nowNs, agoMs: 119000, durationNs: 40000000 }),
      otlpSpan({ traceId: loopTrace, spanId: loopY, parentSpanId: loopX, name: "loop-y-op", nowNs, agoMs: 118000, durationNs: 20000000 }),
    ];
    const plain = (name, agoMs) =>
      otlpSpan({ traceId: hexId(16), name, nowNs, agoMs, durationNs: 50000000 });
    await ingestSpansAndWait(request, stream, {
      svc18491a: [plain("a-op", 100000)],
      svc18491b: [plain("b-op", 90000)],
      svc18491loop: loop,
    });
    await request.dispose();
  });

  test.afterAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    await deleteTraceStream(request, stream);
    await request.dispose();
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    tr = new TracesRegressionPage(page);
  });

  test("a trace whose spans form a parent loop still lists every span", {
    tag: ["@bug-18491", "@P2", "@regression", "@tracesRegression"],
  }, async () => {
    const fromUs = Number(nowNs / 1000n) - 3600e6;
    const toUs = Number(nowNs / 1000n) + 60e6;
    await tr.openTraceDetails(stream, loopTrace, fromUs, toUs);
    await expect
      .poll(() => tr.waterfallOperationNames(), {
        timeout: 20000,
        message: "spans caught in a parent loop must be listed beside the root",
      })
      .toEqual(["loop-root-op", "loop-x-op", "loop-y-op"]);
    await tr.flameGraphCanvasVisible();
  });

  test("Back after a run, and after opening a trace, returns to the search that ran", {
    tag: ["@bug-18491", "@P2", "@regression", "@tracesRegression"],
  }, async ({ page }) => {
    await tr.openSpans(stream, queryA);
    await tr.expectSpansFound(1, "Precondition: search A finds its one span");

    await pm.tracesPage.setQueryEditorValue(queryB);
    await tr.run();
    await tr.expectSpansFound(1, "Precondition: search B finds its one span");
    expect(tr.urlQueryText(), "the URL holds search B after running it").toBe(queryB);

    await page.goBack();
    await expect
      .poll(() => tr.editorText(), { timeout: 20000, message: "Back must show search A, not the text typed for B" })
      .toBe(queryA);
    expect(tr.urlQueryText(), "Back's URL must hold search A").toBe(queryA);

    await page.goForward();
    await expect.poll(() => tr.editorText(), { timeout: 20000 }).toBe(queryB);

    await tr.openFirstResultTrace();
    await expect(page).toHaveURL(/trace-details/, { timeout: 30000 });
    await page.goBack();
    await expect
      .poll(() => tr.editorText(), { timeout: 20000, message: "Back from a trace must restore search B" })
      .toBe(queryB);
    expect(tr.urlQueryText(), "the URL must hold search B after Back from a trace").toBe(queryB);
    await tr.expectResultTableVisible();
  });
});
