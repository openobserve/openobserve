// Copyright 2026 OpenObserve Inc.
//
// Tests for the pure helpers backing ThreadView's chat projection.
// These functions are extracted from the SFC so they can be tested
// without mounting the full component — the goal is to nail down the
// many SDK-specific shapes (OTEL flat / Vertex `contents` / Anthropic
// multipart / agentic injection text) so a future SDK rev doesn't
// silently break the chat view.

import { describe, it, expect, vi } from "vitest";
import {
  getOp,
  getModel,
  getInputRaw,
  getOutputRaw,
  getCost,
  getTokens,
  classifyCacheUse,
  hasLLMPayload,
  classify,
  safeParseJSON,
  normalizeRole,
  extractContent,
  resolveMessageArray,
  messagesFromInput,
  messagesFromOutput,
  looksLikeAgentInjection,
  buildTraceGroup,
  buildTurnDetail,
  spanTimeBounds,
  maxOf,
  toolCallParts,
} from "./threadView.utils";
import { purgeAllQueries } from "@/composables/query/queryClient";

// ===========================================================================
// Field resolvers
// ===========================================================================

describe("getOp", () => {
  // Reads the gen_ai_operation_name directly — spec values are already lowercase.
  it("returns gen_ai_operation_name as-is (spec values are lowercase)", () => {
    expect(getOp({ gen_ai_operation_name: "chat" })).toBe("chat");
  });

  // Does NOT fall back to legacy llm_observation_type.
  it("does not fall back to legacy llm_observation_type", () => {
    expect(getOp({ llm_observation_type: "GENERATION" })).toBe("");
  });

  // Empty / missing fields → empty string (not undefined / NaN).
  it("returns empty string for spans without gen_ai_operation_name", () => {
    expect(getOp({})).toBe("");
    expect(getOp(null)).toBe("");
    expect(getOp(undefined)).toBe("");
  });
});

describe("getModel", () => {
  // gen_ai_response_model wins — that's the model that actually served
  // the call (could differ from request_model for routed/canary setups).
  it("prefers gen_ai_response_model over gen_ai_request_model", () => {
    expect(
      getModel({
        gen_ai_response_model: "claude-sonnet-4-6",
        gen_ai_request_model: "claude-3-opus",
      }),
    ).toBe("claude-sonnet-4-6");
  });

  it("falls back to gen_ai_request_model when response model is absent", () => {
    expect(getModel({ gen_ai_request_model: "gpt-4" })).toBe("gpt-4");
  });

  it("returns empty string when neither field is set", () => {
    expect(getModel({})).toBe("");
  });
});

describe("getInputRaw / getOutputRaw", () => {
  // gen_ai field wins over legacy.
  it("prefers gen_ai_input_messages and gen_ai_output_messages", () => {
    expect(getInputRaw({ gen_ai_input_messages: "[{...}]", llm_input: "ignored" })).toBe("[{...}]");
    expect(getOutputRaw({ gen_ai_output_messages: "[]", llm_output: "ignored" })).toBe("[]");
  });

  // Falls back to legacy.
  it("falls back to llm_input / llm_output", () => {
    expect(getInputRaw({ llm_input: "[{...}]" })).toBe("[{...}]");
    expect(getOutputRaw({ llm_output: "[{...}]" })).toBe("[{...}]");
  });

  // Both missing → undefined (not "" — distinguishes "no field" from
  // "empty string field" for callers like hasLLMPayload).
  it("returns undefined when neither field is set", () => {
    expect(getInputRaw({})).toBeUndefined();
    expect(getOutputRaw({})).toBeUndefined();
  });
});

describe("getCost / getTokens", () => {
  // Both helpers coerce via Number() and OR with 0, so missing/garbage
  // inputs come back as 0 (no NaN bleed).
  it("reads numeric values from gen_ai_* fields", () => {
    expect(getCost({ gen_ai_usage_cost: 0.123 })).toBe(0.123);
    expect(getTokens({ gen_ai_usage_total_tokens: 1234 })).toBe(1234);
  });

  it("falls back to llm_usage_cost_total / llm_usage_tokens_total", () => {
    expect(getCost({ llm_usage_cost_total: 0.5 })).toBe(0.5);
    expect(getTokens({ llm_usage_tokens_total: 200 })).toBe(200);
  });

  // String numbers are coerced — backend may return them as strings.
  it("coerces string numbers", () => {
    expect(getCost({ gen_ai_usage_cost: "1.5" })).toBe(1.5);
    expect(getTokens({ gen_ai_usage_total_tokens: "42" })).toBe(42);
  });

  // Missing field → 0; non-numeric → 0 (never NaN).
  it("returns 0 for missing or non-numeric values", () => {
    expect(getCost({})).toBe(0);
    expect(getTokens({})).toBe(0);
    expect(getCost({ gen_ai_usage_cost: "abc" })).toBe(0);
    expect(getTokens({ gen_ai_usage_total_tokens: null })).toBe(0);
  });
});

describe("classifyCacheUse", () => {
  const call = (id: string, start: number, read: number, write: number, extra = {}) => ({
    trace_id: "t1",
    span_id: id,
    start_time: start,
    gen_ai_response_model: "m1",
    gen_ai_usage_total_tokens: 500,
    gen_ai_usage_cache_read_input_tokens: read,
    gen_ai_usage_cache_creation_input_tokens: write,
    ...extra,
  });
  const states = (spans: any[]) =>
    Object.fromEntries(
      [...classifyCacheUse(spans)].map(([key, use]) => [key.split("/")[1], use.state]),
    );

  it("calls the first write cold and a later read-less call a miss", () => {
    const spans = [call("c", 3, 0, 400), call("a", 1, 0, 400), call("b", 2, 400, 0)];
    expect(states(spans)).toEqual({ a: "cold", b: "hit", c: "miss" });
  });

  it("reports nothing for a model that never uses the cache", () => {
    expect(states([call("a", 1, 0, 0), call("b", 2, 0, 0)])).toEqual({});
  });

  it("tracks warmth per model", () => {
    const other = { gen_ai_response_model: "m2" };
    expect(states([call("a", 1, 0, 400), call("b", 2, 0, 0, other)])).toEqual({ a: "cold" });
  });

  it("does not call a failed call with no tokens a miss", () => {
    const failed = { gen_ai_usage_total_tokens: 0 };
    expect(states([call("a", 1, 0, 400), call("b", 2, 0, 0, failed)])).toEqual({ a: "cold" });
  });

  it("calls a first write a miss when the model was warm before these spans", () => {
    expect(Object.fromEntries(classifyCacheUse([call("a", 1, 0, 400)], ["m1"]))).toMatchObject({
      "t1/a": { state: "miss" },
    });
  });

  it("keeps the calls of two traces apart when they share a span id", () => {
    const spans = [call("a", 1, 10, 0), call("a", 2, 20, 0, { trace_id: "t2" })];
    expect([...classifyCacheUse(spans).values()].map((use) => use.readTokens)).toEqual([10, 20]);
  });
});

// ===========================================================================
// hasLLMPayload + classify
// ===========================================================================

describe("hasLLMPayload", () => {
  it("checks presence without parsing the conversation", () => {
    const parse = vi.spyOn(JSON, "parse");
    try {
      for (const raw of ["", "[]", "{}", " null ", "[ ]", "{  }"])
        expect(hasLLMPayload({ llm_input: raw })).toBe(false);
      expect(hasLLMPayload({ llm_input: '[{"content":"large"}]' })).toBe(true);
      expect(hasLLMPayload({ llm_input: '"nonempty"' })).toBe(true);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("shares decoded values across projections, including null", () => {
    const parse = vi.spyOn(JSON, "parse");
    try {
      for (const raw of ['[{"role":"user","content":"decode-once"}]', "  null  "]) {
        messagesFromInput(raw);
        messagesFromOutput(raw);
        expect(parse.mock.calls.filter(([input]) => input === raw.trim())).toHaveLength(1);
      }
    } finally {
      parse.mockRestore();
    }
  });

  it("distinguishes a JSON encoded blank string from plain text", () => {
    expect(hasLLMPayload({ llm_input: '"  "' })).toBe(false);
    expect(hasLLMPayload({ llm_input: '"\\n"' })).toBe(false);
  });

  // String payloads need to be more than just "{}" or "[]" to count —
  // the trim length > 2 check catches empty stringified objects/arrays.
  it("returns true for a non-empty JSON-string input", () => {
    expect(
      hasLLMPayload({
        gen_ai_input_messages: '[{"role":"user","content":"hi"}]',
      }),
    ).toBe(true);
  });

  it('returns false for empty "[]" or "{}" payloads', () => {
    expect(hasLLMPayload({ gen_ai_input_messages: "[]" })).toBe(false);
    expect(hasLLMPayload({ gen_ai_input_messages: "{}" })).toBe(false);
  });

  it("accepts scalar AnyValue payloads", () => {
    expect(hasLLMPayload({ gen_ai_input_messages: "plain text" })).toBe(true);
    expect(hasLLMPayload({ gen_ai_input_messages: 0 })).toBe(true);
    expect(hasLLMPayload({ gen_ai_input_messages: false })).toBe(true);
  });

  // Object payloads — checks for any keys present.
  it("returns true for an object with at least one key", () => {
    expect(hasLLMPayload({ gen_ai_input_messages: { messages: [] } })).toBe(true);
  });

  it("returns false for an empty object", () => {
    expect(hasLLMPayload({ gen_ai_input_messages: {} })).toBe(false);
  });

  // Missing or null input → no payload.
  it("returns false when input is missing or null", () => {
    expect(hasLLMPayload({})).toBe(false);
    expect(hasLLMPayload({ gen_ai_input_messages: null })).toBe(false);
  });
});

describe("classify", () => {
  // Real LLM call: chat + non-empty payload.
  it('classifies a span with "chat" op and payload as "llm_turn"', () => {
    expect(
      classify({
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: '[{"role":"user","content":"x"}]',
      }),
    ).toBe("llm_turn");
  });

  // Vertex/ADK wrapper span: chat but no payload — should NOT
  // be classified as llm_turn (otherwise step counts double).
  it('classifies chat without payload as "other" (Vertex wrapper guard)', () => {
    expect(classify({ gen_ai_operation_name: "chat" })).toBe("other");
    expect(
      classify({
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: "{}",
      }),
    ).toBe("other");
  });

  it('classifies an execute_tool span as "tool_call"', () => {
    expect(classify({ gen_ai_operation_name: "execute_tool" })).toBe("tool_call");
  });

  it('classifies an invoke_agent span as "agent"', () => {
    expect(classify({ gen_ai_operation_name: "invoke_agent" })).toBe("agent");
  });

  // Server span (kind=2) with no parent → root of the trace.
  it('classifies parentless server spans as "root"', () => {
    expect(classify({ span_kind: "2" })).toBe("root");
  });

  // Server span WITH a parent isn't the root.
  it("does NOT classify server span with parent as root", () => {
    expect(classify({ span_kind: "2", reference_parent_span_id: "abc" })).toBe("other");
  });

  // Anything else → other.
  it('classifies HTTP / random spans as "other"', () => {
    expect(classify({ operation_name: "GET /api" })).toBe("other");
  });
});

// ===========================================================================
// safeParseJSON
// ===========================================================================

describe("safeParseJSON", () => {
  it("parses a valid JSON string", () => {
    expect(safeParseJSON('{"a":1}')).toEqual({ a: 1 });
  });

  // Already-parsed objects pass through (be permissive — backend may
  // hand us either shape).
  it("passes objects/arrays through unchanged", () => {
    const obj = { a: 1 };
    expect(safeParseJSON(obj)).toBe(obj);
    const arr = [1, 2];
    expect(safeParseJSON(arr)).toBe(arr);
  });

  it("returns null for null / undefined / empty string", () => {
    expect(safeParseJSON(null)).toBeNull();
    expect(safeParseJSON(undefined)).toBeNull();
    expect(safeParseJSON("")).toBeNull();
    expect(safeParseJSON("   ")).toBeNull();
  });

  it("returns null for malformed JSON (instead of throwing)", () => {
    expect(safeParseJSON("not json")).toBeNull();
    expect(safeParseJSON("{ unterminated")).toBeNull();
  });

  // Whitespace-padded JSON still parses.
  it("trims whitespace before parsing", () => {
    expect(safeParseJSON("  {} ")).toEqual({});
  });
});

// ===========================================================================
// normalizeRole
// ===========================================================================

describe("normalizeRole", () => {
  // Canonical roles — the values render templates branch on.
  it.each([
    ["system", "system"],
    ["user", "user"],
    ["assistant", "assistant"],
    ["tool", "tool"],
  ])('keeps "%s" as "%s"', (input, expected) => {
    expect(normalizeRole(input)).toBe(expected);
  });

  // Common SDK aliases that should map to the canonical set.
  it.each([
    ["human", "user"], // Anthropic SDK
    ["model", "assistant"], // Vertex / older Gemini
    ["ai", "assistant"], // LangChain
    ["function", "tool"], // OpenAI function-calling era
    ["developer", "system"], // OpenAI Responses API
  ])('maps alias "%s" to "%s"', (input, expected) => {
    expect(normalizeRole(input)).toBe(expected);
  });

  // Case-insensitive — SDKs are inconsistent about case.
  it("is case-insensitive", () => {
    expect(normalizeRole("USER")).toBe("user");
    expect(normalizeRole("Assistant")).toBe("assistant");
  });

  // Unknown / null → "unknown" (renders without role label).
  it('returns "unknown" for unknown / null / undefined', () => {
    expect(normalizeRole("evangelist")).toBe("unknown");
    expect(normalizeRole(null)).toBe("unknown");
    expect(normalizeRole(undefined)).toBe("unknown");
    expect(normalizeRole(42)).toBe("unknown");
  });
});

// ===========================================================================
// extractContent
// ===========================================================================

describe("extractContent", () => {
  // Plain string passes through.
  it("returns plain strings as-is", () => {
    expect(extractContent("hello")).toBe("hello");
  });

  // null/undefined → "" (so callers can safely assign without null-checks).
  it("returns empty string for null / undefined", () => {
    expect(extractContent(null)).toBe("");
    expect(extractContent(undefined)).toBe("");
  });

  // OTEL/Anthropic multipart array of {text} parts.
  it("joins {text} parts with newlines", () => {
    expect(extractContent([{ text: "a" }, { text: "b" }])).toBe("a\nb");
  });

  // Older SDK form: {type:"text", content:"..."}
  it("handles legacy {type:text, content} parts", () => {
    expect(extractContent([{ type: "text", content: "x" }])).toBe("x");
  });

  // Plain string elements inside an array (some SDKs do this).
  it("includes plain string array elements", () => {
    expect(extractContent(["a", "b"])).toBe("a\nb");
  });

  // Vertex/ADK shape: {parts: [{text}]} on the message envelope.
  it("recurses into Vertex/ADK parts arrays", () => {
    expect(extractContent({ parts: [{ text: "hi" }, { text: "there" }] })).toBe("hi\nthere");
  });

  // Vertex/ADK function_response.response.content payload — surface only
  // the textual body, not the wrapper metadata.
  it("recurses into Vertex function_response.response.content", () => {
    expect(
      extractContent([
        {
          function_response: {
            response: { content: [{ text: "result text" }] },
          },
        },
      ]),
    ).toBe("result text");
  });

  // Object with text/content prop directly.
  it("reads text or content prop from a plain object", () => {
    expect(extractContent({ text: "hi" })).toBe("hi");
    expect(extractContent({ content: "yo" })).toBe("yo");
  });

  // Non-text parts (function_call, image, etc.) are dropped — they have
  // first-class rendering elsewhere as tool spans.
  it("drops non-text parts (function_call, image)", () => {
    const result = extractContent([
      { text: "before" },
      { function_call: { name: "f", args: {} } },
      { text: "after" },
    ]);
    expect(result).toBe("before\nafter");
  });

  // Number / boolean → string conversion (rare but safe).
  it("stringifies primitives that aren't strings", () => {
    expect(extractContent(42 as any)).toBe("42");
    expect(extractContent(true as any)).toBe("true");
  });

  // Unknown object shape → empty string (don't dump JSON into the chat).
  it("returns empty string for unrecognised object shapes", () => {
    expect(extractContent({ random: "field" })).toBe("");
  });

  // OTel GenAI semconv v5 part types (issue #14127) — a "thinking then call
  // a tool" turn must survive instead of vanishing entirely.
  it("renders a reasoning part", () => {
    expect(extractContent([{ type: "reasoning", content: "let me check" }])).toBe("let me check");
  });

  // Tool calls render as cards, so the bubble keeps only the surrounding text.
  it("leaves tool_call parts out of the text, for the tool cards", () => {
    const result = extractContent([
      { type: "reasoning", content: "checking the weather" },
      { type: "tool_call", name: "get_weather", arguments: { city: "Boston" } },
    ]);
    expect(result).toBe("checking the weather");
  });

  it("renders a tool_call_response part", () => {
    expect(extractContent([{ type: "tool_call_response", response: "rainy, 57F" }])).toBe(
      "rainy, 57F",
    );
  });

  // blob/file/uri stay suppressed — they have first-class rendering
  // elsewhere and would just dump binary/reference JSON into the chat.
  it("still drops blob/file/uri parts", () => {
    expect(extractContent([{ type: "blob", modality: "image", content: "aGVsbG8=" }])).toBe("");
  });

  // A part type the spec hasn't been taught about yet must not make the
  // whole turn disappear — show a generic marker instead of "".
  it("renders a generic marker for an unrecognised future part type", () => {
    expect(extractContent([{ type: "some_new_part_type", data: 1 }])).toBe("[some_new_part_type]");
  });

  // The same marker applies to a *recognised* type with nothing to render
  // (empty content) — not just genuinely unrecognised ones.
  it("renders a generic marker for a recognised type that yields no text", () => {
    expect(extractContent([{ type: "text" }])).toBe("[text]");
  });

  // Real-world SDK field-name aliases (verified against actual instrumentation
  // source, not the spec doc) — same coverage as genAiParts.spec.ts, exercised
  // through the Thread tab's actual entry point so a regression is caught here too.
  it("renders a `thinking`-typed part", () => {
    expect(extractContent([{ type: "thinking", content: "let me check" }])).toBe("let me check");
  });

  // Anthropic extended thinking is the model's scratchpad, not its reply.
  it("leaves Anthropic thinking and redacted_thinking blocks out of the text", () => {
    expect(
      extractContent([
        { type: "thinking", thinking: "The image is red.", signature: "sig" },
        { type: "redacted_thinking", data: "abc" },
        { type: "text", text: "It's a red square." },
      ]),
    ).toBe("It's a red square.");
  });

  it("renders a tool_call_response part via its `result` field", () => {
    expect(extractContent([{ type: "tool_call_response", result: "rainy, 57F" }])).toBe(
      "rainy, 57F",
    );
  });

  // The exact shape ingested by repro_14127.py's turn 3 (issue-14127-repro/):
  // a real tool-calling turn, end to end through extractContent.
  it("keeps the thinking of a tool-calling turn and drops the call text", () => {
    const result = extractContent([
      { type: "thinking", content: "I should call get_weather for Boston." },
      { type: "tool_call", id: "call_1", name: "get_weather", arguments: { city: "Boston" } },
    ]);
    expect(result).toBe("I should call get_weather for Boston.");
    expect(result).not.toContain("Called get_weather");
  });

  it("lists a turn's tool calls from semconv parts and OpenAI tool_calls", () => {
    expect(
      toolCallParts(
        JSON.stringify([
          {
            role: "assistant",
            parts: [{ type: "tool_call", id: "c1", name: "grep", arguments: { q: "x" } }],
            tool_calls: [{ id: "c2", function: { name: "read", arguments: "{}" } }],
          },
        ]),
      ),
    ).toEqual([
      { id: "c1", name: "grep", arguments: { q: "x" } },
      { id: "c2", name: "read", arguments: "{}" },
    ]);
    expect(toolCallParts(null)).toEqual([]);
  });

  it("renders the tool response side of that turn (tool_call_response with `result`)", () => {
    expect(
      extractContent([
        { type: "tool_call_response", id: "call_1", name: "get_weather", result: "rainy, 57F" },
      ]),
    ).toBe("rainy, 57F");
  });
});

// ===========================================================================
// resolveMessageArray
// ===========================================================================

describe("resolveMessageArray", () => {
  // Shape 1: bare array (OTEL flat format).
  it("returns the array if input is already an array", () => {
    const arr = [{ role: "user" }];
    expect(resolveMessageArray(arr)).toBe(arr);
  });

  // Shape 2: OpenAI-style { messages: [...] }
  it("returns parsed.messages when present", () => {
    const inner = [{ role: "user" }];
    expect(resolveMessageArray({ messages: inner })).toBe(inner);
  });

  // Shape 3: Vertex/ADK { contents: [...] }
  it("returns parsed.contents when present", () => {
    const inner = [{ role: "user", parts: [] }];
    expect(resolveMessageArray({ contents: inner })).toBe(inner);
  });

  // Empty/null/unknown shapes → []
  it("returns [] for null / unknown shapes", () => {
    expect(resolveMessageArray(null)).toEqual([]);
    expect(resolveMessageArray({ random: "field" })).toEqual([]);
  });
});

// ===========================================================================
// messagesFromInput
// ===========================================================================

describe("messagesFromInput", () => {
  // Flat OTEL array — the simplest case.
  it("parses a flat OTEL message array", () => {
    const json = JSON.stringify([
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ]);
    const msgs = messagesFromInput(json);
    expect(msgs.length).toBe(2);
    expect(msgs[0]).toMatchObject({ role: "user", content: "hello" });
    expect(msgs[1]).toMatchObject({ role: "assistant", content: "hi" });
    // sig used for cross-turn dedup.
    expect(msgs[0].sig).toBe("user::hello");
  });

  it("reads OpenInference message.contents[].message_content (input and output)", () => {
    const input = JSON.stringify([
      {
        message: {
          contents: [
            { message_content: { type: "text", text: "What is in this image?" } },
            { message_content: { type: "image", image: { image: { url: "https://x/a.png" } } } },
          ],
          role: "user",
        },
      },
    ]);
    const [msg] = messagesFromInput(input);
    expect(msg.role).toBe("user");
    expect(msg.content).toContain("What is in this image?");
    expect(msg.content).not.toContain("message_content");
    const output = JSON.stringify([
      {
        message: {
          role: "assistant",
          contents: [{ message_content: { type: "text", text: "A red square." } }],
        },
      },
    ]);
    expect(messagesFromOutput(output)[0]).toMatchObject({
      role: "assistant",
      content: "A red square.",
    });
  });

  // OpenAI-style { messages: [...] }
  it("parses an OpenAI-style { messages: [...] } envelope", () => {
    const json = JSON.stringify({
      messages: [{ role: "user", content: "yo" }],
    });
    const msgs = messagesFromInput(json);
    expect(msgs.length).toBe(1);
    expect(msgs[0]).toMatchObject({ role: "user", content: "yo" });
  });

  // Vertex/ADK request: contents + parts, plus config.system_instruction
  // surfaced as a synthetic system message.
  it("synthesises a system message from Vertex config.system_instruction", () => {
    const json = JSON.stringify({
      config: { system_instruction: "Be concise." },
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
    });
    const msgs = messagesFromInput(json);
    expect(msgs[0]).toMatchObject({
      role: "system",
      content: "Be concise.",
    });
    expect(msgs[1]).toMatchObject({ role: "user", content: "hi" });
  });

  // Vertex without a system instruction still parses the contents.
  it("parses Vertex contents without system_instruction", () => {
    const json = JSON.stringify({
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
    });
    const msgs = messagesFromInput(json);
    expect(msgs.length).toBe(1);
    expect(msgs[0].content).toBe("hi");
  });

  // Aliases on the role field are normalised.
  it("normalises aliased roles (human → user, model → assistant)", () => {
    const json = JSON.stringify([
      { role: "human", content: "h" },
      { role: "model", content: "m" },
    ]);
    const [m1, m2] = messagesFromInput(json);
    expect(m1.role).toBe("user");
    expect(m2.role).toBe("assistant");
  });

  it("promotes scalar AnyValue inputs to user messages", () => {
    expect(messagesFromInput("plain text")).toEqual([
      { role: "user", content: "plain text", sig: "user::plain text" },
    ]);
    expect(messagesFromInput(42)).toEqual([{ role: "user", content: "42", sig: "user::42" }]);
    expect(messagesFromInput(false)).toEqual([
      { role: "user", content: "false", sig: "user::false" },
    ]);
  });

  it("decodes JSON-encoded scalar AnyValue inputs", () => {
    expect(messagesFromInput('"encoded text"')).toEqual([
      { role: "user", content: "encoded text", sig: "user::encoded text" },
    ]);
  });

  it("renders unstructured object AnyValues instead of dropping them", () => {
    expect(messagesFromInput({ prompt: "hello" })).toEqual([
      {
        role: "user",
        content: '{"prompt":"hello"}',
        sig: 'user::{"prompt":"hello"}',
      },
    ]);
  });

  // Empty/null input → empty array.
  it("returns [] for null / empty input", () => {
    expect(messagesFromInput(null)).toEqual([]);
    expect(messagesFromInput("")).toEqual([]);
    expect(messagesFromInput("[]")).toEqual([]);
    expect(messagesFromInput("{}")).toEqual([]);
  });

  // Whitespace-only system_instruction is ignored — synthesising an empty
  // system message would clutter the head panel.
  it("ignores whitespace-only system_instruction", () => {
    const json = JSON.stringify({
      config: { system_instruction: "   " },
      contents: [{ role: "user", parts: [{ text: "x" }] }],
    });
    const msgs = messagesFromInput(json);
    expect(msgs.find((m) => m.role === "system")).toBeUndefined();
  });
});

// ===========================================================================
// messagesFromOutput
// ===========================================================================

describe("messagesFromOutput", () => {
  // Vertex/ADK envelope: { content: { role, parts } } → single message.
  it("promotes Vertex { content: {role, parts} } into a single message", () => {
    const json = JSON.stringify({
      content: { role: "model", parts: [{ text: "answer" }] },
    });
    const msgs = messagesFromOutput(json);
    expect(msgs.length).toBe(1);
    expect(msgs[0]).toMatchObject({ role: "assistant", content: "answer" });
  });

  // Anthropic-ish array of messages: parses straight through.
  it("parses an array of assistant messages", () => {
    const json = JSON.stringify([{ role: "assistant", content: "hi" }]);
    const msgs = messagesFromOutput(json);
    expect(msgs.length).toBe(1);
    expect(msgs[0].content).toBe("hi");
  });

  // OpenAI-ish single message object (treated as 1-element array).
  it("treats a single message object as a 1-element array", () => {
    const json = JSON.stringify({
      role: "assistant",
      content: "yo",
    });
    const msgs = messagesFromOutput(json);
    expect(msgs.length).toBe(1);
    expect(msgs[0].content).toBe("yo");
  });

  // No role on output → defaults to "assistant" (matches user expectation
  // for the chat view).
  it("defaults missing role to 'assistant'", () => {
    const json = JSON.stringify([{ content: "answer" }]);
    const [m] = messagesFromOutput(json);
    expect(m.role).toBe("assistant");
  });

  // Empty content → message dropped (don't render an empty bubble).
  it("drops messages with empty content", () => {
    const json = JSON.stringify([{ role: "assistant", content: "" }]);
    expect(messagesFromOutput(json)).toEqual([]);
  });

  // Vertex envelope with empty parts also drops to [].
  it("returns [] for Vertex envelope with no extractable text", () => {
    const json = JSON.stringify({
      content: { role: "model", parts: [{ function_call: { name: "f" } }] },
    });
    expect(messagesFromOutput(json)).toEqual([]);
  });

  it("promotes scalar AnyValue outputs to assistant messages", () => {
    expect(messagesFromOutput("plain response")).toEqual([
      {
        role: "assistant",
        content: "plain response",
        sig: "assistant::plain response",
      },
    ]);
    expect(messagesFromOutput(0)).toEqual([
      { role: "assistant", content: "0", sig: "assistant::0" },
    ]);
    expect(messagesFromOutput(true)).toEqual([
      { role: "assistant", content: "true", sig: "assistant::true" },
    ]);
  });

  it("renders unstructured object AnyValue outputs instead of dropping them", () => {
    expect(messagesFromOutput({ answer: "hello" })).toEqual([
      {
        role: "assistant",
        content: '{"answer":"hello"}',
        sig: 'assistant::{"answer":"hello"}',
      },
    ]);
  });

  it("returns [] for null input", () => {
    expect(messagesFromOutput(null)).toEqual([]);
    expect(messagesFromOutput("[]")).toEqual([]);
    expect(messagesFromOutput("{}")).toEqual([]);
  });
});

// ===========================================================================
// looksLikeAgentInjection
// ===========================================================================

describe("looksLikeAgentInjection", () => {
  // Bracketed envelopes are the most common — agent frameworks wrap
  // tool feedback like this.
  it.each([
    "[tool_result: success]",
    "[tool_call: lookup]",
    "[tool schemas: ...]",
    "[function_call: do_thing]",
    "[function_response: ...]",
    "[tool result: success]",
  ])("flags bracketed envelope: %s", (text) => {
    expect(looksLikeAgentInjection(text)).toBe(true);
  });

  // "For context:" prelude — agents paraphrasing prior turns.
  it.each(["For context: prior turn was X", "for context - blah"])(
    "flags 'For context' prelude: %s",
    (text) => {
      expect(looksLikeAgentInjection(text)).toBe(true);
    },
  );

  // Agent quoting agent: "[agent_name] said: ..." — the regex requires
  // "said" to be immediately followed by `:` or `-` (no whitespace), so
  // `said -` (with a space) doesn't match.
  it.each(["[planner] said: do this", "agent.x said: foo", "[code-runner] said-bar"])(
    'flags "agent said:" pattern: %s',
    (text) => {
      expect(looksLikeAgentInjection(text)).toBe(true);
    },
  );

  // Real human messages should NOT be flagged.
  it.each([
    "Hello, can you help me?",
    "Why isn't my code working?",
    "I need to query my logs for errors.",
  ])("does NOT flag genuine user message: %s", (text) => {
    expect(looksLikeAgentInjection(text)).toBe(false);
  });

  // Empty / whitespace → false (nothing to flag).
  it("returns false for empty / whitespace strings", () => {
    expect(looksLikeAgentInjection("")).toBe(false);
    expect(looksLikeAgentInjection("   ")).toBe(false);
    expect(looksLikeAgentInjection(null as any)).toBe(false);
  });

  // Only first 400 chars (after trim) are scanned — patterns appearing
  // later are ignored. Pad with non-whitespace so trim doesn't remove
  // the prefix and pull the bracketed envelope into the visible head.
  it("only inspects the first 400 chars (rest is ignored)", () => {
    const padding = "x".repeat(500);
    const text = padding + "[tool_result: x]";
    expect(looksLikeAgentInjection(text)).toBe(false);
  });
});

// ===========================================================================
// buildTraceGroup
// ===========================================================================

/** Helper to assemble a synthetic trace from arbitrary span payloads. */
function makeSpan(o: Partial<any> & { span_id: string }): any {
  return {
    trace_id: "TRACE_A",
    span_kind: "1",
    start_time: 0,
    end_time: 0,
    ...o,
  };
}

describe("buildTraceGroup", () => {
  // Empty input → null. Caller (ThreadView) skips rendering for null.
  it("returns null for empty span list", () => {
    expect(buildTraceGroup([])).toBeNull();
  });

  // No LLM-turn spans (just root + tool spans) → null. We don't render
  // a chat for non-LLM traces.
  it("returns null when no llm_turn span exists", () => {
    const spans = [
      makeSpan({ span_id: "root", span_kind: "2" }),
      makeSpan({
        span_id: "tool-1",
        gen_ai_operation_name: "execute_tool",
        reference_parent_span_id: "root",
      }),
    ];
    expect(buildTraceGroup(spans)).toBeNull();
  });

  // Minimal happy path: one LLM turn with a system prompt + user query.
  it("extracts system prompt + user query from turn 0", () => {
    const spans = [
      makeSpan({
        span_id: "root",
        span_kind: "2",
        start_time: 1000,
        end_time: 9000,
      }),
      makeSpan({
        span_id: "turn-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([
          { role: "system", content: "Be helpful." },
          { role: "user", content: "What is 2+2?" },
        ]),
        gen_ai_output_messages: JSON.stringify([{ role: "assistant", content: "4" }]),
        gen_ai_response_model: "gpt-4",
        gen_ai_usage_cost: 0.001,
        start_time: 1000,
        end_time: 9000,
        reference_parent_span_id: "root",
      }),
    ];
    const g = buildTraceGroup(spans)!;
    expect(g).toBeTruthy();
    expect(g.systemPrompt).toBe("Be helpful.");
    expect(g.userQuery).toBe("What is 2+2?");
    expect(g.turns.length).toBe(1);
    expect(g.turns[0].assistant[0].content).toBe("4");
    expect(g.totalCost).toBeCloseTo(0.001);
  });

  // Longer than the shared payload cache takes, so only the per-span cache can answer.
  it.each(["input", "output"])(
    "decodes a span's long %s once, and forgets it on a query purge",
    (kind) => {
      const text = JSON.stringify([{ role: "assistant", content: `answer ${"x".repeat(34_000)}` }]);
      const spans = [
        makeSpan({
          span_id: "t",
          gen_ai_operation_name: "chat",
          gen_ai_input_messages: '[{"role":"user","content":"hi"}]',
          [`gen_ai_${kind}_messages`]: text,
        }),
      ];
      const parse = vi.spyOn(JSON, "parse");
      const decodes = () => parse.mock.calls.filter(([payload]) => payload === text).length;
      const first = buildTraceGroup(spans);
      buildTurnDetail("trace", spans);
      expect(buildTraceGroup(spans)).toEqual(first);
      expect(decodes()).toBe(1);

      purgeAllQueries();
      buildTraceGroup(spans);
      expect(decodes()).toBe(2);
      parse.mockRestore();
    },
  );

  it("shares one decode of a long quoted prompt between classification and the messages", () => {
    const text = JSON.stringify("hi\n" + "x".repeat(34_000));
    const spans = [
      makeSpan({ span_id: "t", gen_ai_operation_name: "chat", gen_ai_input_messages: text }),
    ];
    const parse = vi.spyOn(JSON, "parse");
    expect(buildTraceGroup(spans)?.turns).toHaveLength(1);
    expect(buildTurnDetail("trace", spans).userMessage?.content).toMatch(/^hi\nx/);
    buildTraceGroup(spans);
    expect(parse.mock.calls.filter(([payload]) => payload === text)).toHaveLength(1);
    parse.mockRestore();
  });

  // LLM turns are sorted by start_time, regardless of array order.
  it("sorts llm turns by start_time", () => {
    const spans = [
      makeSpan({
        span_id: "turn-2",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "B" }]),
        start_time: 200,
      }),
      makeSpan({
        span_id: "turn-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "A" }]),
        start_time: 100,
      }),
    ];
    const g = buildTraceGroup(spans)!;
    expect(g.turns[0].span.span_id).toBe("turn-1");
    expect(g.turns[1].span.span_id).toBe("turn-2");
  });

  // Tool spans attach to their parent LLM turn via reference_parent_span_id.
  it("attaches tool spans to their parent LLM turn by parent id", () => {
    const spans = [
      makeSpan({
        span_id: "turn-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "x" }]),
        start_time: 100,
      }),
      makeSpan({
        span_id: "tool-A",
        gen_ai_operation_name: "execute_tool",
        reference_parent_span_id: "turn-1",
        start_time: 110,
      }),
      makeSpan({
        span_id: "tool-B",
        gen_ai_operation_name: "execute_tool",
        reference_parent_span_id: "turn-1",
        start_time: 120,
      }),
    ];
    const g = buildTraceGroup(spans)!;
    expect(g.turns[0].toolCalls.length).toBe(2);
    // Sorted by start_time within the turn.
    expect(g.turns[0].toolCalls.map((t) => t.span_id)).toEqual(["tool-A", "tool-B"]);
  });

  // Tool spans without a matching parent_id fall back to time-window
  // matching against the LLM turns. This handles SDKs that flatten the
  // parent chain (tools listed under root, not under the LLM call).
  it("falls back to time-window match when parent_id doesn't match a turn", () => {
    const spans = [
      makeSpan({
        span_id: "turn-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "x" }]),
        start_time: 100,
      }),
      makeSpan({
        span_id: "turn-2",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "y" }]),
        start_time: 200,
      }),
      // tool-X has no parent_id matching either turn but is timed
      // between turn-1 and turn-2 — must attach to turn-1.
      makeSpan({
        span_id: "tool-X",
        gen_ai_operation_name: "execute_tool",
        reference_parent_span_id: "unrelated",
        start_time: 150,
      }),
    ];
    const g = buildTraceGroup(spans)!;
    expect(g.turns[0].toolCalls.map((t) => t.span_id)).toEqual(["tool-X"]);
    expect(g.turns[1].toolCalls).toEqual([]);
  });

  // Agent-injected user messages are filtered out of follow-up users
  // AND don't take over the canonical userQuery.
  it("filters agent-injection messages from userQuery selection", () => {
    const spans = [
      makeSpan({
        span_id: "turn-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([
          { role: "user", content: "What is 2+2?" },
          // Injected pseudo-user message — agent feedback. Must NOT
          // become the userQuery.
          { role: "user", content: "[tool_result: success]" },
        ]),
        start_time: 100,
      }),
    ];
    const g = buildTraceGroup(spans)!;
    expect(g.userQuery).toBe("What is 2+2?");
  });

  // Historical user messages (turns from prior session traces visible
  // in turn-0's input) get counted but don't pollute the chat.
  it("counts historical user messages without rendering them", () => {
    const spans = [
      makeSpan({
        span_id: "turn-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([
          { role: "user", content: "earlier question A" },
          { role: "assistant", content: "earlier answer" },
          { role: "user", content: "earlier question B" },
          { role: "assistant", content: "answer B" },
          { role: "user", content: "current question" },
        ]),
        start_time: 100,
      }),
    ];
    const g = buildTraceGroup(spans)!;
    expect(g.userQuery).toBe("current question");
    // The two earlier user messages are counted as historical.
    expect(g.historicalUserCount).toBe(2);
  });

  // Follow-up user messages (turns after turn-0) are deduped by
  // signature so the same message visible in N turns' inputs only
  // renders once.
  it("dedupes follow-up user messages by signature across turns", () => {
    const spans = [
      makeSpan({
        span_id: "turn-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "Q1" }]),
        start_time: 100,
      }),
      makeSpan({
        span_id: "turn-2",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([
          { role: "user", content: "Q1" },
          { role: "assistant", content: "A1" },
          { role: "user", content: "Q2-followup" },
        ]),
        start_time: 200,
      }),
      makeSpan({
        span_id: "turn-3",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([
          { role: "user", content: "Q1" },
          { role: "assistant", content: "A1" },
          { role: "user", content: "Q2-followup" }, // duplicate — must NOT render twice
          { role: "assistant", content: "A2" },
        ]),
        start_time: 300,
      }),
    ];
    const g = buildTraceGroup(spans)!;
    // turn-2 introduces Q2-followup once.
    expect(g.turns[1].followupUsers.length).toBe(1);
    expect(g.turns[1].followupUsers[0].content).toBe("Q2-followup");
    // turn-3 sees Q2-followup again but it's deduped.
    expect(g.turns[2].followupUsers.length).toBe(0);
  });

  // Per-trace aggregates: cost summed across LLM turns, duration is
  // root-span span, error count is across ALL spans (not just LLM).
  it("aggregates cost / duration / errorCount", () => {
    const spans = [
      makeSpan({
        span_id: "root",
        span_kind: "2",
        start_time: 1000,
        end_time: 9000,
      }),
      makeSpan({
        span_id: "turn-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "x" }]),
        gen_ai_usage_cost: 0.5,
        start_time: 1000,
        end_time: 5000,
        reference_parent_span_id: "root",
      }),
      makeSpan({
        span_id: "turn-2",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "x" }]),
        gen_ai_usage_cost: 0.25,
        start_time: 5000,
        end_time: 9000,
        reference_parent_span_id: "root",
      }),
      // Tool span errored — must contribute to the trace's errorCount.
      makeSpan({
        span_id: "tool-fail",
        gen_ai_operation_name: "execute_tool",
        reference_parent_span_id: "turn-1",
        span_status: "ERROR",
        start_time: 2000,
        end_time: 2500,
      }),
    ];
    const g = buildTraceGroup(spans)!;
    expect(g.totalCost).toBeCloseTo(0.75);
    expect(g.totalDurationNs).toBe(8000); // 9000 - 1000
    expect(g.errorCount).toBe(1);
  });

  // user identity resolution prefers email, then user_id, then various
  // gen_ai/enduser fallbacks.
  it.each([
    [{ user_email: "alice@x.com" }, "alice@x.com"],
    [{ user_id: "u-42" }, "u-42"],
    [{ gen_ai_user_id: "g-1" }, "g-1"],
    [{ enduser_id: "e-1" }, "e-1"],
    [{ user_name: "alice" }, "alice"],
    [{}, ""],
  ])("resolves userId via fallback chain: %s → %s", (rootExtras, expected) => {
    const spans = [
      makeSpan({
        span_id: "root",
        span_kind: "2",
        start_time: 1000,
        end_time: 2000,
        ...rootExtras,
      }),
      makeSpan({
        span_id: "turn-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "x" }]),
        start_time: 1000,
        end_time: 2000,
        reference_parent_span_id: "root",
      }),
    ];
    const g = buildTraceGroup(spans)!;
    expect(g.userId).toBe(expected);
  });

  // Explicit user_query on the root span wins over message-derived
  // detection — operators/SDK can override what gets shown.
  it("prefers explicit root.user_query over message-derived userQuery", () => {
    const spans = [
      makeSpan({
        span_id: "root",
        span_kind: "2",
        user_query: "EXPLICIT QUESTION",
        start_time: 100,
      }),
      makeSpan({
        span_id: "turn-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "derived question" }]),
        start_time: 100,
        reference_parent_span_id: "root",
      }),
    ];
    const g = buildTraceGroup(spans)!;
    expect(g.userQuery).toBe("EXPLICIT QUESTION");
  });
});

describe("SDK tool-call payload shapes", () => {
  // Traceloop/OpenLLMetry, as the pipeline stores gen_ai.completion.0.tool_calls.*.
  const traceloop = JSON.stringify([
    {
      finish_reason: "tool_calls",
      tool_calls: [{ arguments: '{"city": "Bern"}', name: "get_weather", id: "call_t1" }],
      role: "assistant",
    },
  ]);
  // Vercel AI SDK with ai.response.text="" (pipeline wraps the calls in a message).
  const vercelWrapped = JSON.stringify({
    role: "assistant",
    content: "",
    tool_calls: [
      { toolCallType: "function", toolCallId: "call_v9", toolName: "weather", args: '{"q":1}' },
    ],
  });
  // Vercel AI SDK with no ai.response.text: the output is ai.response.toolCalls itself.
  const vercelBare = JSON.stringify([
    {
      toolCallType: "function",
      toolCallId: "call_v1",
      toolName: "weather",
      args: '{"city": "Rome"}',
    },
    { toolCallId: "call_v2", toolName: "time", input: { tz: "CET" } },
  ]);
  const anthropic = JSON.stringify([
    {
      role: "assistant",
      content: [
        { type: "text", text: "Let me check." },
        { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } },
      ],
    },
  ]);
  const openInference = JSON.stringify([
    {
      message: {
        role: "assistant",
        tool_calls: [
          {
            tool_call: {
              id: "call_o1",
              function: { name: "get_weather", arguments: '{"city": "Oslo"}' },
            },
          },
        ],
      },
    },
  ]);

  it.each([
    [
      "Traceloop",
      traceloop,
      [{ id: "call_t1", name: "get_weather", arguments: '{"city": "Bern"}' }],
    ],
    ["Vercel wrapped", vercelWrapped, [{ id: "call_v9", name: "weather", arguments: '{"q":1}' }]],
    [
      "Vercel bare",
      vercelBare,
      [
        { id: "call_v1", name: "weather", arguments: '{"city": "Rome"}' },
        { id: "call_v2", name: "time", arguments: { tz: "CET" } },
      ],
    ],
    [
      "Anthropic",
      anthropic,
      [{ id: "toolu_1", name: "get_weather", arguments: { city: "Paris" } }],
    ],
    [
      "OpenInference",
      openInference,
      [{ id: "call_o1", name: "get_weather", arguments: '{"city": "Oslo"}' }],
    ],
  ])("reads %s tool calls with their names and arguments", (_sdk, output, expected) => {
    expect(toolCallParts(output)).toEqual(expected);
  });

  it.each([
    ["Traceloop", traceloop, []],
    ["Vercel wrapped", vercelWrapped, []],
    ["Vercel bare", vercelBare, []],
    ["OpenInference", openInference, []],
    ["Anthropic", anthropic, ["Let me check."]],
  ])("leaves %s tool calls out of the assistant bubbles", (_sdk, output, expected) => {
    expect(messagesFromOutput(output).map((m) => m.content)).toEqual(expected);
  });

  it("draws a named card for a tool call with no tool span, and skips a nameless one", () => {
    const g = buildTraceGroup([
      makeSpan({
        span_id: "llm",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "Weather in Bern?" }]),
        gen_ai_output_messages: JSON.stringify([
          ...JSON.parse(traceloop),
          { role: "assistant", tool_calls: [{ id: "call_x" }] },
        ]),
        start_time: 100,
        end_time: 200,
      }),
    ])!;
    expect(g.turns[0].assistant).toEqual([]);
    expect(g.turns[0].toolCalls).toMatchObject([
      {
        gen_ai_tool_name: "get_weather",
        gen_ai_tool_call_id: "call_t1",
        gen_ai_tool_call_arguments: '{"city": "Bern"}',
        synthetic: true,
      },
    ]);
  });

  // A wrapped system message must not read as an earlier user message, nor the user turn repeat.
  it("reads an OpenInference trace as a normal conversation", () => {
    const wrap = (message: Record<string, unknown>) => ({ message });
    const system = wrap({ role: "system", content: "You are a weather bot." });
    const user = wrap({ role: "user", content: "Weather in Oslo?" });
    const g = buildTraceGroup([
      makeSpan({
        span_id: "llm-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([system, user]),
        gen_ai_output_messages: openInference,
        start_time: 100,
        end_time: 200,
      }),
      makeSpan({
        span_id: "tool",
        gen_ai_operation_name: "execute_tool",
        gen_ai_tool_name: "get_weather",
        gen_ai_tool_call_id: "call_o1",
        start_time: 210,
        end_time: 260,
      }),
      makeSpan({
        span_id: "llm-2",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([
          system,
          user,
          JSON.parse(openInference)[0],
          wrap({ role: "tool", content: '{"temp_c": -3}' }),
        ]),
        gen_ai_output_messages: JSON.stringify([
          wrap({ role: "assistant", content: "Cold, -3°C in Oslo." }),
        ]),
        start_time: 300,
        end_time: 400,
      }),
    ])!;
    expect(g).toMatchObject({
      systemPrompt: "You are a weather bot.",
      userQuery: "Weather in Oslo?",
      historicalUserCount: 0,
    });
    expect(g.turns.map((t) => t.toolCalls.map((c) => c.span_id))).toEqual([["tool"], []]);
    expect(g.turns.map((t) => t.followupUsers)).toEqual([[], []]);
    expect(g.turns.map((t) => t.assistant.map((m) => m.content))).toEqual([
      [],
      ["Cold, -3°C in Oslo."],
    ]);
  });
  // Anthropic content blocks with no execute_tool span.
  it("reads an Anthropic thinking + text + tool_use turn as a bubble and a card", () => {
    const g = buildTraceGroup([
      makeSpan({
        span_id: "llm",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "What is this?" }]),
        gen_ai_output_messages: JSON.stringify([
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "A red square.", signature: "s" },
              { type: "text", text: "It's a red square. Let me search the docs." },
              { type: "tool_use", id: "toolu_01", name: "search_docs", input: { q: "red" } },
            ],
          },
        ]),
        start_time: 100,
        end_time: 200,
      }),
    ])!;
    expect(g.turns[0].assistant.map((m) => m.content)).toEqual([
      "It's a red square. Let me search the docs.",
    ]);
    expect(g.turns[0].toolCalls).toMatchObject([
      { gen_ai_tool_name: "search_docs", gen_ai_tool_call_id: "toolu_01", synthetic: true },
    ]);
  });

  // One call written as a tool_use block and again in tool_calls.
  it("draws one card for a call listed under the same id in content and tool_calls", () => {
    const output = JSON.stringify([
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_dup", name: "grep", input: { q: "x" } }],
        tool_calls: [
          {
            id: "toolu_dup",
            type: "function",
            function: { name: "grep", arguments: '{"q":"x"}' },
          },
        ],
      },
    ]);
    expect(toolCallParts(output)).toEqual([
      { id: "toolu_dup", name: "grep", arguments: { q: "x" } },
    ]);
    const g = buildTraceGroup([
      makeSpan({
        span_id: "llm",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "find x" }]),
        gen_ai_output_messages: output,
        start_time: 100,
        end_time: 200,
      }),
    ])!;
    expect(g.turns[0].toolCalls).toHaveLength(1);
  });

  it("keys id-less calls apart from calls with an id", () => {
    const g = buildTraceGroup([
      makeSpan({
        span_id: "llm",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([{ role: "user", content: "go" }]),
        gen_ai_output_messages: JSON.stringify([
          {
            role: "assistant",
            tool_calls: [
              { function: { name: "a", arguments: "{}" } },
              { id: "0", function: { name: "b", arguments: "{}" } },
              { function: { name: "c", arguments: "{}" } },
            ],
          },
        ]),
        start_time: 100,
        end_time: 200,
      }),
    ])!;
    const keys = g.turns[0].toolCalls.map((c) => c.span_id);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
  });

  // `outer_task` wraps the only chat and starts 0.2 s before it.
  it("attaches a tool span that starts before the first turn to that turn", () => {
    const chat = {
      gen_ai_operation_name: "chat",
      gen_ai_input_messages: JSON.stringify([{ role: "user", content: "look it up" }]),
      gen_ai_output_messages: JSON.stringify([{ role: "assistant", content: "done" }]),
    };
    const outer = makeSpan({
      span_id: "outer",
      gen_ai_operation_name: "execute_tool",
      gen_ai_tool_name: "outer_task",
      start_time: 80,
      end_time: 1000,
    });
    // Inner tool found by time window.
    const byWindow = buildTraceGroup([
      makeSpan({ span_id: "llm", reference_parent_span_id: "outer", start_time: 100, ...chat }),
      outer,
      makeSpan({ span_id: "inner", gen_ai_operation_name: "execute_tool", start_time: 300 }),
    ])!;
    expect(byWindow.turns[0].toolCalls.map((c) => c.span_id)).toEqual(["outer", "inner"]);
    // Inner tool hangs off the chat span by parent.
    const byParent = buildTraceGroup([
      makeSpan({ span_id: "llm", reference_parent_span_id: "outer", start_time: 100, ...chat }),
      outer,
      makeSpan({
        span_id: "inner",
        reference_parent_span_id: "llm",
        gen_ai_operation_name: "execute_tool",
        start_time: 300,
      }),
    ])!;
    expect(byParent.turns[0].toolCalls.map((c) => c.span_id)).toEqual(["outer", "inner"]);
  });
});

describe("provider-native payloads", () => {
  // A LangChain ChatGeneration keeps its own text next to the message object.
  it.each([
    ["minimal", [{ text: "visible answer", message: { id: "m1", meta: true } }], "visible answer"],
    [
      "LangChain ChatGeneration",
      [
        {
          text: "LCEL is the LangChain Expression Language.",
          type: "ChatGeneration",
          message: {
            lc: 1,
            type: "constructor",
            id: ["langchain", "schema", "messages", "AIMessage"],
            kwargs: { content: "LCEL is …", type: "ai" },
          },
        },
      ],
      "LCEL is the LangChain Expression Language.",
    ],
  ])("reads a %s record's own text, not the message it wraps", (_shape, output, expected) => {
    expect(messagesFromOutput(JSON.stringify(output))).toEqual([
      { role: "assistant", content: expected, sig: `assistant::${expected}` },
    ]);
  });

  it("reads an OpenAI Responses trace: developer prompt, function_call card, no raw items", () => {
    const developer = { role: "developer", content: "You are a search bot." };
    const user = { role: "user", content: [{ type: "input_text", text: "Find LCEL docs" }] };
    const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
    const call = {
      type: "function_call",
      id: "fc_1",
      call_id: "call_r1",
      name: "search",
      arguments: '{"q":"LCEL"}',
    };
    const g = buildTraceGroup([
      makeSpan({
        span_id: "llm-1",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([developer, user]),
        gen_ai_output_messages: JSON.stringify([reasoning, call]),
        start_time: 100,
        end_time: 200,
      }),
      makeSpan({
        span_id: "llm-2",
        gen_ai_operation_name: "chat",
        gen_ai_input_messages: JSON.stringify([
          developer,
          user,
          reasoning,
          call,
          { type: "function_call_output", call_id: "call_r1", output: '{"hits":3}' },
        ]),
        gen_ai_output_messages: JSON.stringify([
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Here are the LCEL docs." }],
          },
        ]),
        start_time: 300,
        end_time: 400,
      }),
    ])!;
    expect(g.systemPrompt).toBe("You are a search bot.");
    expect(g.userQuery).toBe("Find LCEL docs");
    expect(g.turns.map((t) => t.assistant.map((m) => m.content))).toEqual([
      [],
      ["Here are the LCEL docs."],
    ]);
    expect(g.turns.map((t) => t.followupUsers)).toEqual([[], []]);
    expect(g.turns[0].toolCalls).toMatchObject([
      { gen_ai_tool_name: "search", gen_ai_tool_call_id: "call_r1", synthetic: true },
    ]);
  });

  // The cheap, unambiguous provider envelopes.
  it("surfaces an Anthropic or Bedrock top-level system prompt", () => {
    expect(
      messagesFromInput(
        JSON.stringify({ system: "Be terse.", messages: [{ role: "user", content: "hi" }] }),
      ).map((m) => [m.role, m.content]),
    ).toEqual([
      ["system", "Be terse."],
      ["user", "hi"],
    ]);
    expect(
      messagesFromInput(
        JSON.stringify({
          system: [{ text: "Be kind." }],
          messages: [{ role: "user", content: [{ text: "hello" }] }],
        }),
      ).map((m) => [m.role, m.content]),
    ).toEqual([
      ["system", "Be kind."],
      ["user", "hello"],
    ]);
  });

  it("reads LangChain constructor and dict messages, one list per prompt", () => {
    const lc = (cls: string, kwargs: Record<string, unknown>) => ({
      lc: 1,
      type: "constructor",
      id: ["langchain", "schema", "messages", cls],
      kwargs,
    });
    expect(
      messagesFromInput(
        JSON.stringify([
          [lc("SystemMessage", { content: "Be brief." }), lc("HumanMessage", { content: "hi" })],
        ]),
      ).map((m) => [m.role, m.content]),
    ).toEqual([
      ["system", "Be brief."],
      ["user", "hi"],
    ]);
    expect(
      messagesFromInput(
        JSON.stringify({
          messages: [[{ type: "human", data: { content: "hey", type: "human" } }]],
        }),
      ).map((m) => [m.role, m.content]),
    ).toEqual([["user", "hey"]]);
    const aiWithCall = lc("AIMessage", {
      content: "",
      tool_calls: [{ name: "lookup", args: { q: 1 }, id: "call_lc", type: "tool_call" }],
    });
    expect(messagesFromOutput(JSON.stringify([aiWithCall]))).toEqual([]);
    expect(toolCallParts(JSON.stringify([aiWithCall]))).toEqual([
      { id: "call_lc", name: "lookup", arguments: { q: 1 } },
    ]);
  });

  it("reads a Gemini candidates response with text and a functionCall", () => {
    const output = JSON.stringify({
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { text: "Checking the weather." },
              { functionCall: { name: "get_weather", args: { city: "Rome" } } },
            ],
          },
          finishReason: "STOP",
        },
      ],
    });
    expect(messagesFromOutput(output).map((m) => [m.role, m.content])).toEqual([
      ["assistant", "Checking the weather."],
    ]);
    expect(toolCallParts(output)).toEqual([
      { id: "", name: "get_weather", arguments: { city: "Rome" } },
    ]);
  });

  it("reads a Bedrock Converse output message with text and toolUse", () => {
    const output = JSON.stringify({
      output: {
        message: {
          role: "assistant",
          content: [
            { text: "Let me look." },
            { toolUse: { toolUseId: "tooluse_1", name: "lookup", input: { id: 7 } } },
          ],
        },
      },
      stopReason: "tool_use",
    });
    expect(messagesFromOutput(output).map((m) => [m.role, m.content])).toEqual([
      ["assistant", "Let me look."],
    ]);
    expect(toolCallParts(output)).toEqual([
      { id: "tooluse_1", name: "lookup", arguments: { id: 7 } },
    ]);
  });

  it("reads LlamaIndex blocks", () => {
    expect(
      messagesFromInput(
        JSON.stringify([{ role: "user", blocks: [{ block_type: "text", text: "Summarise" }] }]),
      ).map((m) => [m.role, m.content]),
    ).toEqual([["user", "Summarise"]]);
  });
});

// ===========================================================================
// buildTurnDetail
// ===========================================================================

describe("buildTurnDetail", () => {
  // Real capture: one agent turn where the `chat` span WRAPS the tool call it
  // makes, so the `execute_tool` span is the newest span by start_time.
  // ns timestamps are kept as strings — they exceed Number precision, and
  // `buildTurnDetail` coerces with Number() anyway.
  const chatSpan = {
    span_id: "9c7e26618777ec86",
    trace_id: "01a013ea454b703bbda018c5c5a0175f",
    gen_ai_operation_name: "chat",
    gen_ai_request_model: "deepseek-v4-pro",
    gen_ai_response_model: "deepseek-v4-pro",
    start_time: "1787040515717940269",
    gen_ai_input_messages: JSON.stringify([
      { role: "user", content: "how many streams are there" },
    ]),
    gen_ai_output_messages: JSON.stringify([
      { role: "assistant", content: "There are **3,647 streams** in the `default` organization." },
    ]),
  };
  const toolSpan = {
    span_id: "dc20fb56909bd06c",
    trace_id: "01a013ea454b703bbda018c5c5a0175f",
    gen_ai_operation_name: "execute_tool",
    gen_ai_tool_name: "o2_StreamList",
    start_time: "1787040518081711486",
    gen_ai_input_messages: JSON.stringify({ org_id: "default", limit: 10, offset: 0 }),
    gen_ai_output_messages: JSON.stringify({
      total: 3647,
      items: [{ name: "_agent_signals", stream_type: "logs" }],
    }),
  };
  const wrapperSpan = {
    span_id: "a491937f8c278d4e",
    trace_id: "01a013ea454b703bbda018c5c5a0175f",
    gen_ai_operation_name: "span",
    start_time: "1787040515717926621",
  };

  it("uses the chat span's reply, not the tool result, when the tool span is newest", () => {
    const d = buildTurnDetail("t1", [chatSpan, toolSpan, wrapperSpan]);
    expect(d.assistantMessage?.content).toBe(
      "There are **3,647 streams** in the `default` organization.",
    );
    expect(d.assistantMessage?.content).not.toContain("_agent_signals");
  });

  it("does not mistake tool arguments for the user question", () => {
    // Tool span sorted FIRST — the forward walk must still skip it.
    const d = buildTurnDetail("t1", [{ ...toolSpan, start_time: 1 }, chatSpan]);
    expect(d.userMessage?.content).toBe("how many streams are there");
  });

  it("still counts tool and LLM spans it excludes from messages", () => {
    const d = buildTurnDetail("t1", [chatSpan, toolSpan, wrapperSpan]);
    expect(d.llmCalls).toBe(1);
    expect(d.toolCalls).toBe(1);
    expect(d.otherCalls).toBe(1);
    expect(d.otherOps).toEqual(["span"]);
    expect(d.model).toBe("deepseek-v4-pro");
    expect(d.traceId).toBe("t1");
  });

  it("takes the LAST assistant reply across a multi-call turn", () => {
    const planning = {
      ...chatSpan,
      span_id: "plan",
      start_time: 100,
      gen_ai_output_messages: JSON.stringify([
        { role: "assistant", content: "I should call o2_StreamList." },
      ]),
    };
    const answer = { ...chatSpan, span_id: "answer", start_time: 300 };
    const tool = { ...toolSpan, start_time: 200 };
    const d = buildTurnDetail("t1", [planning, tool, answer]);
    expect(d.assistantMessage?.content).toBe(
      "There are **3,647 streams** in the `default` organization.",
    );
  });

  it("returns null messages for a trace with no chat spans", () => {
    const d = buildTurnDetail("t1", [toolSpan]);
    expect(d.userMessage).toBeNull();
    expect(d.assistantMessage).toBeNull();
    expect(d.toolCalls).toBe(1);
  });

  it("handles an empty span list", () => {
    const d = buildTurnDetail("t1", []);
    expect(d).toEqual({
      traceId: "t1",
      userMessage: null,
      assistantMessage: null,
      model: null,
      llmCalls: 0,
      toolCalls: 0,
      otherCalls: 0,
      otherOps: [],
    });
  });
});

describe("spanTimeBounds / maxOf", () => {
  it("returns the earliest start and latest end, skipping missing or invalid times", () => {
    expect(
      spanTimeBounds([
        { start_time: 30, end_time: 90 },
        { start_time: "10", end_time: 50 },
        { start_time: undefined, end_time: 120 },
        { start_time: Number.NaN, end_time: "x" },
      ]),
    ).toEqual({ startNs: 10, endNs: 120 });
  });

  it("returns null when no span carries a start or an end", () => {
    expect(spanTimeBounds([])).toBeNull();
    expect(spanTimeBounds([{ start_time: 5 }])).toBeNull();
    expect(spanTimeBounds([{ end_time: 5 }])).toBeNull();
  });

  it("maxOf matches Math.max for small inputs", () => {
    expect(maxOf([3, 9, 2])).toBe(9);
    expect(maxOf([])).toBe(-Infinity);
    expect(maxOf([], 0)).toBe(0);
    expect(maxOf([-4], 0)).toBe(0);
  });

  it("handles 200,000 spans without a RangeError", () => {
    const spans = Array.from({ length: 200_000 }, (_, i) => ({
      start_time: 1_000 + i,
      end_time: 2_000 + i * 2,
      depth: i % 7,
    }));
    expect(spanTimeBounds(spans)).toEqual({ startNs: 1_000, endNs: 2_000 + 199_999 * 2 });
    expect(maxOf(spans.map((s) => s.depth))).toBe(6);
  });

  it("buildTraceGroup computes the total duration over 200,000 spans", () => {
    const spans: any[] = Array.from({ length: 200_000 }, (_, i) =>
      makeSpan({ span_id: `s${i}`, start_time: 1_000 + i, end_time: 1_500 + i }),
    );
    spans[0] = makeSpan({
      span_id: "turn-1",
      gen_ai_operation_name: "chat",
      gen_ai_input_messages: JSON.stringify([{ role: "user", content: "x" }]),
      start_time: 1_000,
      end_time: 1_500,
    });
    expect(buildTraceGroup(spans)!.totalDurationNs).toBe(1_500 + 199_999 - 1_000);
  });
});
