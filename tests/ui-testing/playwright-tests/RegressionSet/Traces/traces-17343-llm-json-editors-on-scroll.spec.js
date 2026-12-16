const {
  test,
  expect,
  navigateToBase,
  generateUUID,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { deleteStream } = require("../../utils/traces-api.js");

const MESSAGES = 150;
// The renderer keeps at most 50 recently viewed editors; one per message froze the tab.
const MAX_LIVE_EDITORS = 50;

test.describe("LLM Preview mounts JSON message editors as they scroll in (#17343, #17367)", () => {
  let pm;
  let streamName;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterEach(async ({ request }) => {
    if (streamName) await deleteStream(request, streamName);
    streamName = undefined;
  });

  test(
    "expanding 150 JSON tool results mounts only the editors in view",
    { tag: ["@bug-17343", "@P3", "@regression", "@tracesRegression"] },
    async ({ page }) => {
      const suffix = generateUUID();
      streamName = `trace_17343_${suffix}`;
      const spanName = `chat ${suffix}`;
      const messages = Array.from({ length: MESSAGES }, (_, i) => ({
        role: "tool",
        content: JSON.stringify({
          call: i,
          status: "ok",
          rows: [i, i + 1, i + 2],
        }),
      }));
      await pm.genAiTracesIngestionPage.ingestGenAiSpan(streamName, {
        name: spanName,
        kind: 2,
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.input.messages": JSON.stringify(messages),
          "gen_ai.output.messages": JSON.stringify([
            { role: "assistant", content: "done" },
          ]),
        },
      });
      await pm.genAiTracesIngestionPage.pollForSpan(streamName, spanName);

      await pm.tracesPage.navigateToTracesUrlWithStream(streamName);
      await pm.tracesPage.setTimeRange("15m");
      await pm.tracesPage.searchUntilTraceResultVisible();
      await pm.tracesPage.clickFirstTraceResult();
      await pm.tracesPage.selectWaterfallSpan(spanName);
      await pm.tracesPage.expectPreviewTabVisible();
      await pm.tracesPage.clickLlmExpandButton();

      const boxes = pm.tracesPage.getLlmInputJsonMessages();
      const editors = pm.tracesPage.getLlmInputEditors();
      await expect(boxes).toHaveCount(MESSAGES);
      await expect(editors.first()).toBeVisible();
      await expect
        .poll(() => editors.count())
        .toBeLessThanOrEqual(MAX_LIVE_EDITORS);
      await expect(
        pm.tracesPage.getLlmInputJsonPlaceholders().first(),
      ).toBeAttached();

      const last = boxes.nth(MESSAGES - 1);
      await last.scrollIntoViewIfNeeded();
      await expect(pm.tracesPage.getLlmInputEditors(last)).toBeVisible();
      await expect
        .poll(() => editors.count())
        .toBeLessThanOrEqual(MAX_LIVE_EDITORS);
    },
  );
});
