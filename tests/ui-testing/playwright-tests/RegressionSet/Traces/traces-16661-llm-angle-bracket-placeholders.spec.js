const {
  test,
  expect,
  navigateToBase,
  generateUUID,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { deleteStream } = require("../../utils/traces-api.js");

const PLACEHOLDER = "<AGW_EMAIL_4f89279340ab4e28a9b9ce0f57aca0b2_0>";

test.describe("LLM Preview keeps angle-bracket placeholders (#16661)", () => {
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
    "a redaction placeholder shows as text and a script tag stays inert",
    { tag: ["@bug-16661", "@P3", "@regression", "@tracesRegression"] },
    async ({ page }) => {
      const suffix = generateUUID();
      streamName = `trace_16661_${suffix}`;
      const spanName = `chat ${suffix}`;
      await pm.genAiTracesIngestionPage.ingestGenAiSpan(streamName, {
        name: spanName,
        kind: 2,
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.input.messages": JSON.stringify([
            {
              role: "user",
              parts: [
                {
                  type: "text",
                  content: `Mail **${PLACEHOLDER}** and <PERSON_1> <script>window.__xss16661 = 1</script>`,
                },
              ],
            },
          ]),
          "gen_ai.output.messages": JSON.stringify([
            {
              role: "assistant",
              parts: [{ type: "text", content: `Sent to ${PLACEHOLDER}` }],
            },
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

      await pm.tracesPage.expectLlmInputContains(
        `${PLACEHOLDER} and <PERSON_1>`,
      );
      await pm.tracesPage.expectLlmOutputContains(`Sent to ${PLACEHOLDER}`);
      await expect(pm.tracesPage.getLlmInputScriptTags()).toHaveCount(0);
      expect(await page.evaluate(() => window.__xss16661)).toBeUndefined();
    },
  );
});
