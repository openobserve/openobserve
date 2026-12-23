// An agent span without usage attributes must not be stored or shown as 0 tokens / $0; only its LLM call carries usage (#17724, from #16024).
const { test, expect, navigateToBase } = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const {
  ingestOtlpTraces,
  waitForStreamRows,
  deleteStream,
} = require("../../utils/traces-api.js");
const {
  aiAgentTracesPayload,
  uniqueTraceStream,
} = require("../../../pages/tracesPages/tracesFixtures.js");

const AGENT = "weather_agent";
const MODEL = "gpt-4o";
const USAGE = { input: 1200, output: 300 };
const HOUR_US = 3600 * 1e6;

test.describe(
  "Agent spans carry no usage of their own (#17724)",
  { tag: ["@bug-17724", "@P3", "@regression", "@tracesRegression"] },
  () => {
    const stream = uniqueTraceStream("agent_usage");
    const rid = Date.now().toString(36);
    const payload = aiAgentTracesPayload({
      rid,
      app: `e2e-agent-app-${rid}`,
      agent: AGENT,
      tool: "get_weather",
      model: MODEL,
      traces: 1,
      usage: USAGE,
    });
    const spans = payload.resourceSpans[0].scopeSpans[0].spans;
    const traceId = spans[0].traceId;
    const agentSpanId = spans.find((s) => s.name.startsWith("invoke_agent")).spanId;
    const chatSpanId = spans.find((s) => s.name.startsWith("chat")).spanId;
    let hits;

    test.beforeAll(async ({ request }) => {
      await ingestOtlpTraces(request, stream, payload);
      const nowUs = Date.now() * 1000;
      const result = await waitForStreamRows(request, stream, spans.length, {
        traceId,
        startUs: nowUs - HOUR_US,
        endUs: nowUs + HOUR_US,
      });
      hits = result.hits;
    });

    test.afterAll(async ({ request }) => {
      await deleteStream(request, stream);
    });

    test("ingest stores usage only on the LLM call, not zeros on the agent span", async ({}, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      const agent = hits.find((h) => h.span_id === agentSpanId);
      const chat = hits.find((h) => h.span_id === chatSpanId);

      // A missing field and null both mean "no usage"; the bug stored 0 here.
      for (const field of ["gen_ai_usage_total_tokens", "gen_ai_usage_input_tokens", "gen_ai_usage_output_tokens", "gen_ai_usage_cost"]) {
        expect(agent[field] ?? null, `agent span ${field}`).toBeNull();
      }
      expect(Number(chat.gen_ai_usage_input_tokens)).toBe(USAGE.input);
      expect(Number(chat.gen_ai_usage_output_tokens)).toBe(USAGE.output);
      expect(Number(chat.gen_ai_usage_total_tokens)).toBe(USAGE.input + USAGE.output);
      expect(Number(chat.gen_ai_usage_cost)).toBeGreaterThan(0);
    });

    test("trace view shows tokens and cost on the LLM call and none on the agent span", async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const pm = new PageManager(page);
      const nowUs = Date.now() * 1000;
      await pm.tracesPage.navigateToTraceDetailsUrl({ traceId, stream, fromUs: nowUs - HOUR_US, toUs: nowUs + HOUR_US });
      await pm.tracesPage.expectTraceTreeSpanOperationName(agentSpanId, `invoke_agent ${AGENT}`);

      await pm.tracesPage.expectSpanTokens(chatSpanId, "1.5K");
      await pm.tracesPage.expectSpanCostShown(chatSpanId);
      await pm.tracesPage.expectSpanNoUsage(agentSpanId);
    });
  },
);
