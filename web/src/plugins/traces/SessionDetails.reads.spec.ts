// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * The session page over the real `useSessions`, answered by a small in-memory span store, so what the
 * page shows is checked against the stored spans and every search it sends is counted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, reactive } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import { queryClient } from "@/composables/query/queryClient";

type Row = Record<string, unknown>;
interface Search {
  sql: string;
  traceId: string;
  rows: Row[];
  settle: () => void;
  fail: () => void;
}

const backend = vi.hoisted(() => ({
  spans: [] as Record<string, unknown>[],
  sessions: {} as Record<string, string[]>,
  details: [] as string[],
  searches: [] as unknown[],
  cancelled: [] as string[],
  /** Searches wait for `settle` or `fail` while this returns true for their SQL. */
  hold: (_sql: string) => false as boolean,
  reject: (_sql: string) => false as boolean,
  /** Searches that end early, as partial, answer with these rows only. */
  partial: (_sql: string) => undefined as Record<string, unknown>[] | undefined,
}));
const searches = backend.searches as Search[];

const push = vi.hoisted(() => vi.fn());
const route = reactive({
  name: "sessionDetails",
  query: {} as Record<string, string>,
});
vi.mock("vue-router", () => ({
  useRoute: () => route,
  useRouter: () => ({ push, back: vi.fn() }),
}));
vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => ({
    state: { selectedOrganization: { identifier: "org" }, timezone: "UTC", zoConfig: {} },
  }),
}));
vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: { get: vi.fn().mockRejectedValue(new Error("not enterprise")), stripHarness: vi.fn() },
}));
vi.mock("./TurnPreviewCard.vue", () => ({
  default: { name: "TurnPreviewCard", template: "<span><slot /></span>" },
}));
vi.mock("./SessionRibbon.vue", () => ({
  default: { name: "SessionRibbon", emits: ["jump"], template: "<div />" },
}));
const threadFillAll = vi.hoisted(() => vi.fn());
vi.mock("./ThreadView.vue", () => ({
  default: {
    name: "ThreadView",
    methods: { fillAll: threadFillAll },
    props: ["spans"],
    emits: ["span-selected"],
    template: `<div data-test="thread-view-stub"><slot v-if="!spans.length" name="empty" /></div>`,
  },
}));
vi.mock("./LLMCacheChip.vue", () => ({
  default: {
    name: "LLMCacheChip",
    props: ["cache"],
    template: "<i>{{ JSON.stringify(cache) }}</i>",
  },
}));

const isTool = (span: Row) => span.gen_ai_operation_name === "execute_tool";
/** Answers the page's own SQL: the trace ids, the operation and content conditions, and the columns. */
function query(sql: string): Row[] {
  const [part, ...others] = sql.split(" UNION ALL ");
  if (others.length) {
    const limit = Number(/LIMIT (\d+)$/.exec(sql)?.[1] ?? Infinity);
    return [part, ...others]
      .flatMap((select) => query(select.replace(/ LIMIT \d+$/, "")))
      .sort((a, b) => Number(a.start_time) - Number(b.start_time))
      .slice(0, limit);
  }
  const where = sql.slice(sql.indexOf("WHERE"));
  const ids = new Set(
    [
      ...(/trace_id (?:IN \(|= )('[^)]*?')(?:\)| AND)/.exec(where)?.[1] ?? "").matchAll(
        /'([^']+)'/g,
      ),
    ].map((m) => m[1]),
  );
  const terms = [...where.matchAll(/str_match_ignore_case\((\w+), '((?:[^']|'')*)'\)/g)];
  const ops = /gen_ai_operation_name IN \(([^)]*)\)/.exec(where)?.[1];
  const spanIds = /span_id IN \(([^)]*)\)/.exec(where)?.[1];
  const withoutOp = /gen_ai_operation_name IS NULL AND gen_ai_input_messages IS NOT NULL/.test(
    where,
  );
  const matched = backend.spans.filter((span) => {
    const op = span.gen_ai_operation_name as string | undefined;
    if (!ids.has(String(span.trace_id))) return false;
    if (spanIds && !spanIds.includes(`'${span.span_id}'`)) return false;
    if (/gen_ai_operation_name IS NOT NULL/.test(where) && !op) return false;
    if (withoutOp && (op || span.gen_ai_input_messages === undefined)) return false;
    if (/gen_ai_operation_name = 'execute_tool'/.test(where) && op !== "execute_tool") return false;
    if (ops && !ops.includes(`'${op}'`)) return false;
    return (
      !terms.length ||
      terms.some(([, field, term]) =>
        String(span[field] ?? "")
          .toLowerCase()
          .includes(term.replace(/''/g, "'").toLowerCase()),
      )
    );
  });
  if (/ORDER BY start_time ASC/.test(where))
    matched.sort((a, b) => Number(a.start_time) - Number(b.start_time));
  const limit = Number(/LIMIT (\d+)/.exec(where)?.[1] ?? Infinity);
  const columns = sql
    .slice("SELECT ".length, sql.indexOf(" FROM "))
    .replace(/substr\((\w+), 1, 64\) AS (\w+)/, "$1:$2")
    .replace(
      /CASE WHEN lower\(\w+\) != 'execute_tool' THEN \w+ END AS reply_output/,
      "reply_output",
    )
    .split(",")
    .map((column) => column.trim());
  return matched.slice(0, limit).map((span) => {
    const row: Row = {};
    for (const column of columns) {
      if (column === "reply_output") {
        if (span.gen_ai_operation_name && !isTool(span)) row[column] = span.gen_ai_output_messages;
        continue;
      }
      const [field, alias] = column.split(":");
      const value = span[field];
      if (value === undefined) continue;
      row[alias ?? field] = alias ? String(value).slice(0, 64) : value;
    }
    return row;
  });
}

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (
      payload: { queryReq: { query: { sql: string } }; traceId: string },
      handlers: {
        data: (p: unknown, r: unknown) => void;
        error: (p: unknown, r: unknown) => void;
        complete: (p: unknown, r: unknown) => void;
      },
    ) => {
      const { sql } = payload.queryReq.query;
      const partial = backend.partial(sql);
      const rows = partial ?? query(sql);
      const search: Search = {
        sql,
        traceId: payload.traceId,
        rows,
        settle: () => {
          if (backend.cancelled.includes(payload.traceId)) return;
          handlers.data(payload, {
            type: "search_response_hits",
            content: { results: { hits: rows, is_partial: !!partial } },
          });
          handlers.complete(payload, {});
        },
        fail: () => handlers.error(payload, { content: { message: "search failed" } }),
      };
      searches.push(search);
      if (backend.hold(sql)) return;
      queueMicrotask(backend.reject(sql) ? search.fail : search.settle);
    },
    cancelStreamQueryBasedOnRequestId: ({ trace_id }: { trace_id: string }) =>
      backend.cancelled.push(trace_id),
  }),
}));

const details = vi.hoisted(() => vi.fn());
vi.mock("@/services/sessions", () => ({ default: { details, list: vi.fn() } }));

import SessionDetails from "./SessionDetails.vue";
import { SESSION_SPANS_PER_QUERY, SESSION_TURNS_PAGE_SIZE } from "./composables/useSessions";

const BASE_NS = 1_700_000_000_000_000_000;
const messages = (role: string, content: string) => JSON.stringify([{ role, content }]);
/** The same text as an SDK that escapes every non-ASCII character writes it. */
const escaped = (json: string) =>
  json.replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const toolCalls = (...calls: { id?: string; name: string }[]) =>
  JSON.stringify([
    {
      role: "assistant",
      content: "",
      tool_calls: calls.map(({ id, name }) => ({ id, type: "function", function: { name } })),
    },
  ]);

let clock = 0;
function addTurn(sessionId: string, traceId: string, spans: Row[]) {
  (backend.sessions[sessionId] ||= []).push(traceId);
  spans.forEach((span, i) =>
    backend.spans.push({
      trace_id: traceId,
      span_id: `${traceId}-${i}`,
      operation_name: "op",
      start_time: BASE_NS + ++clock * 1_000_000,
      end_time: BASE_NS + clock * 1_000_000 + 500_000,
      duration: 500,
      gen_ai_response_model: span.gen_ai_operation_name === "execute_tool" ? undefined : "model-a",
      gen_ai_usage_total_tokens: 10,
      ...span,
    }),
  );
}
const chat = (input: string, output: string, extra: Row = {}): Row => ({
  gen_ai_operation_name: "chat",
  gen_ai_input_messages: input,
  gen_ai_output_messages: output,
  ...extra,
});
const tool = (name: string | undefined, extra: Row = {}): Row => ({
  gen_ai_operation_name: "execute_tool",
  gen_ai_tool_name: name,
  ...extra,
});

/** The details endpoint: one row per turn, newest page first, its prompt taken from the first span with one. */
function answerDetails(req: { sessionId: string; from?: number; size?: number }) {
  backend.details.push(req.sessionId);
  const ids = [...(backend.sessions[req.sessionId] ?? [])].reverse();
  const size = req.size ?? 200;
  const hits = ids.slice(req.from ?? 0, (req.from ?? 0) + size).map((traceId) => {
    const spans = backend.spans.filter((s) => s.trace_id === traceId);
    const sum = (key: string) => spans.reduce((total, s) => total + (Number(s[key]) || 0), 0);
    return {
      trace_id: traceId,
      start_time: spans[0]?.start_time,
      end_time: spans[spans.length - 1]?.end_time,
      spans: [spans.length, 0],
      models: ["model-a"],
      gen_ai_usage_total_tokens: sum("gen_ai_usage_total_tokens"),
      gen_ai_usage_cache_read_input_tokens: sum("gen_ai_usage_cache_read_input_tokens"),
      gen_ai_usage_cache_creation_input_tokens: sum("gen_ai_usage_cache_creation_input_tokens"),
      gen_ai_input_messages: spans.find((s) => s.gen_ai_input_messages)?.gen_ai_input_messages,
    };
  });
  return Promise.resolve({ data: { hits, total: ids.length } });
}

/** One session holding every way a turn can record its tools, cache use and messages. */
function seedMixedSession() {
  addTurn("mixed", "tools", [
    chat(messages("user", "List the files"), toolCalls({ id: "a", name: "grep" }), {
      gen_ai_usage_cache_creation_input_tokens: 100,
    }),
    tool("grep", { duration: 2_000 }),
    tool("grep", { duration: 1_000 }),
    tool(undefined, { operation_name: "run_shell" }),
    chat(messages("user", "List the files"), messages("assistant", "Three files found"), {
      gen_ai_usage_cache_read_input_tokens: 90,
    }),
  ]);
  addTurn("mixed", "output-only", [
    chat(messages("user", "Weather?"), toolCalls({ id: "w1", name: "weather" }, { name: "clock" })),
    // The second call repeats w1 in its history, as an SDK that resends the conversation does.
    chat(messages("user", "Weather?"), toolCalls({ id: "w1", name: "weather" }), {
      gen_ai_usage_cache_read_input_tokens: 50,
    }),
    chat(
      messages("user", "Weather?"),
      escaped(messages("assistant", "Il fait très beau à Zürich")),
      { gen_ai_usage_cache_read_input_tokens: 50 },
    ),
  ]);
  addTurn("mixed", "wrapper", [
    // A wrapper span without a prompt is not a model call: neither its tools nor its cache use count.
    chat("[]", toolCalls({ id: "x", name: "ghost" }), {
      gen_ai_operation_name: "generate_content",
      gen_ai_usage_cache_read_input_tokens: 70,
    }),
    chat(messages("user", "Explain the plan"), messages("assistant", "Here is the plan")),
  ]);
  addTurn("mixed", "tool-first", [
    tool("search", { gen_ai_input_messages: messages("user", "internal lookup arguments") }),
    chat(messages("user", "Who owns billing?"), messages("assistant", "The payments team")),
  ]);
}

async function settle() {
  for (let i = 0; i < 6; i++) await flushPromises();
}

const mounted: VueWrapper[] = [];
async function open(sessionId: string) {
  route.query = {
    session_id: sessionId,
    stream: "llm",
    from: String(BASE_NS / 1000),
    to: String(BASE_NS / 1000 + 1e9),
    org_identifier: "org",
  };
  const wrapper = mount(SessionDetails, {
    global: {
      plugins: [i18n],
      stubs: {
        OTooltip: true,
        OSearchInput: {
          name: "OSearchInput",
          props: ["modelValue"],
          emits: ["update:modelValue"],
          template: "<input />",
        },
      },
    },
  });
  mounted.push(wrapper);
  await settle();
  return wrapper;
}
const switchTo = (sessionId: string) => {
  route.query = { ...route.query, session_id: sessionId };
};
const find = (wrapper: VueWrapper, dataTest: string) => wrapper.find(`[data-test="${dataTest}"]`);
const rows = (wrapper: VueWrapper) =>
  wrapper
    .findAll('[data-test^="session-turn-row-"]')
    .map((row) => row.attributes("data-test")!.replace("session-turn-row-", ""));
const body = (wrapper: VueWrapper, traceId: string) =>
  find(wrapper, `session-turn-body-${traceId}`);
async function toggle(wrapper: VueWrapper, traceId: string) {
  await find(wrapper, `session-turn-header-${traceId}`).trigger("click");
  await settle();
}
async function setView(wrapper: VueWrapper, mode: string) {
  (wrapper.vm as unknown as { setViewMode: (mode: string) => void }).setViewMode(mode);
  await settle();
}
const showPretty = (wrapper: VueWrapper) => setView(wrapper, "pretty");
async function searchFor(wrapper: VueWrapper, text: string) {
  wrapper.findComponent({ name: "OSearchInput" }).vm.$emit("update:modelValue", text);
  await nextTick();
}
const hotspots = (wrapper: VueWrapper) =>
  (
    wrapper.vm as unknown as {
      toolHotspots: { name: string; calls: number; durationNanos: number; turns: number[] }[];
    }
  ).toolHotspots.map(({ name, calls, durationNanos, turns }) => ({
    name,
    calls,
    durationNanos,
    turns,
  }));
/** Searches that bring back whole prompts. */
const promptReads = () =>
  searches.filter(({ sql }) =>
    /gen_ai_input_messages,|gen_ai_input_messages FROM/.test(
      sql.slice(0, sql.indexOf(" FROM ") + 6).replace(/substr\([^)]*\)/, ""),
    ),
  );

beforeEach(() => {
  clock = 0;
  backend.spans = [];
  backend.sessions = {};
  backend.details.length = 0;
  searches.length = 0;
  backend.cancelled.length = 0;
  backend.hold = () => false;
  backend.reject = () => false;
  backend.partial = () => undefined;
  details.mockReset().mockImplementation(answerDetails);
  push.mockReset();
  queryClient.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  mounted.splice(0).forEach((wrapper) => wrapper.unmount());
  vi.restoreAllMocks();
});

describe("what the page shows matches the stored spans", () => {
  beforeEach(seedMixedSession);

  it("counts tool spans, and the calls only an LLM output holds", async () => {
    const wrapper = await open("mixed");
    expect(hotspots(wrapper)).toEqual([
      { name: "grep", calls: 2, durationNanos: 3_000_000, turns: [1] },
      { name: "run_shell", calls: 1, durationNanos: 500_000, turns: [1] },
      { name: "search", calls: 1, durationNanos: 500_000, turns: [4] },
      { name: "weather", calls: 1, durationNanos: 0, turns: [2] },
      { name: "clock", calls: 1, durationNanos: 0, turns: [2] },
    ]);
  });

  it("counts cache use over model calls only, on the tile and on each turn", async () => {
    const wrapper = await open("mixed");
    expect(find(wrapper, "session-detail-kpi-cacheImpact").text()).toContain("3 of 7 calls");
    const cache = (id: string) => {
      const chip = find(wrapper, `session-turn-cache-${id}`);
      return chip.exists() ? JSON.parse(chip.text()) : null;
    };
    expect(cache("tools")).toEqual({ misses: 0, readTokens: 90, writeTokens: 100 });
    expect(cache("output-only")).toEqual({ misses: 1, readTokens: 100, writeTokens: 0 });
    expect(cache("wrapper")).toEqual({ misses: 1, readTokens: 0, writeTokens: 0 });
    expect(cache("tool-first")).toEqual({ misses: 1, readTokens: 0, writeTokens: 0 });
  });

  it.each([
    ["a final reply", "three files", ["tools"]],
    ["a reply stored with escaped characters", "très beau à zürich", ["output-only"]],
    ["a question", "explain", ["wrapper"]],
    ["the question of a turn whose first span is a tool", "owns billing", ["tool-first"]],
    ["a planning step, which is not a message of the turn", "weather w1", []],
    ["nothing", "no such words", []],
  ])("finds %s", async (_what, text, expected) => {
    const wrapper = await open("mixed");
    await searchFor(wrapper, text);
    await settle();
    expect(rows(wrapper)).toEqual(expected);
    expect(find(wrapper, "session-turns-no-match").exists()).toBe(!expected.length);
  });

  it("counts from whole prompts and outputs, however they are written", async () => {
    const spaces = " ".repeat(80);
    const cached = { gen_ai_usage_cache_read_input_tokens: 40 };
    addTurn("odd", "padded", [
      chat(
        spaces + messages("user", "Padded"),
        toolCalls({ id: "p", name: "padded_tool" }),
        cached,
      ),
    ]);
    addTurn("odd", "empty", [
      chat(`[${spaces}]`, toolCalls({ id: "g1", name: "ghost" }), cached),
      chat(`{}${spaces}`, toolCalls({ id: "g2", name: "ghost" }), cached),
      chat(`"${spaces}"`, toolCalls({ id: "g3", name: "ghost" }), cached),
    ]);
    addTurn("odd", "escaped", [
      chat(
        messages("user", "Escaped"),
        '[{"role":"assistant","content":[{"type":"\\u0074ool_use","id":"e","name":"look_up"}]}]',
      ),
      chat(
        messages("user", "Escaped"),
        '[{"type":"\\u0066\\u0075nction_call","call_id":"f","name":"look_in"}]',
      ),
    ]);
    const wrapper = await open("odd");
    expect(
      hotspots(wrapper)
        .map(({ name, calls }) => `${name} ${calls}`)
        .sort(),
    ).toEqual(["look_in 1", "look_up 1", "padded_tool 1"]);
    // One hit in "padded", then two misses in "escaped"; the empty prompts are no model calls.
    expect(find(wrapper, "session-detail-kpi-cacheImpact").text()).toContain("1 of 3");
  });

  it.each([61, 62, 63])(
    "leaves out a null prompt that starts after %i spaces and is cut inside the word",
    async (padding) => {
      const reply = messages("assistant", "Done");
      addTurn("padded", "p", [
        chat(`${" ".repeat(padding)}null`, toolCalls({ id: "g", name: "ghost" }), {
          gen_ai_usage_cache_read_input_tokens: 40,
        }),
        chat(messages("user", "Go"), reply),
      ]);
      const wrapper = await open("padded");
      expect(hotspots(wrapper)).toEqual([]);
      expect(find(wrapper, "session-turn-row-p").find("i").exists()).toBe(false);
    },
  );

  it("does not take one turn's span for another's that has the same span id", async () => {
    const reply = messages("assistant", "Done");
    addTurn("same", "wrapped", [
      chat("[]", toolCalls({ id: "g", name: "ghost" }), { span_id: "same-id" }),
      chat(messages("user", "One"), reply),
    ]);
    addTurn("same", "plain", [chat(messages("user", "Two"), reply, { span_id: "same-id" })]);
    expect(hotspots(await open("same"))).toEqual([]);
  });

  it("keeps the cache use of turns whose model calls have the same span id apart", async () => {
    const ask = (question: string, tokens: number) =>
      chat(messages("user", question), messages("assistant", "Done"), {
        span_id: "same-id",
        gen_ai_usage_cache_read_input_tokens: tokens,
      });
    addTurn("same", "ten", [ask("One", 10)]);
    addTurn("same", "twenty", [ask("Two", 20)]);
    const wrapper = await open("same");
    const readTokens = (id: string) =>
      JSON.parse(find(wrapper, `session-turn-cache-${id}`).text()).readTokens;
    expect([readTokens("ten"), readTokens("twenty")]).toEqual([10, 20]);
    expect(find(wrapper, "session-detail-kpi-cacheImpact").text()).toContain("2 of 2 calls");
  });

  it("opens the trace the selected span belongs to when another turn has the same span id", async () => {
    const ask = chat(messages("user", "One"), messages("assistant", "Done"), {
      span_id: "same-id",
    });
    addTurn("same", "first", [ask]);
    addTurn("same", "second", [ask]);
    const wrapper = await open("same");
    await showPretty(wrapper);
    wrapper.findComponent({ name: "ThreadView" }).vm.$emit("span-selected", "same-id", "second");
    await flushPromises();
    expect(wrapper.findComponent({ name: "AiTraceDrawer" }).props("trace")).toMatchObject({
      traceId: "second",
      spanId: "same-id",
    });
    expect(push).not.toHaveBeenCalled();
  });

  it("keeps the last reply, and the search match on it, of a turn that outgrew its row", async () => {
    addTurn("big", "b", [
      chat(messages("user", "Go"), messages("assistant", "Working")),
      ...Array.from({ length: SESSION_SPANS_PER_QUERY - 1 }, () => tool("grep")),
    ]);
    const wrapper = await open("big");
    // The turn runs on after its row was read.
    addTurn("later", "b", [
      tool("grep", { span_id: "late-1" }),
      chat(messages("user", "Go"), messages("assistant", "All finished"), { span_id: "late-2" }),
    ]);
    await searchFor(wrapper, "all finished");
    await settle();
    expect(rows(wrapper)).toEqual(["b"]);
    await toggle(wrapper, "b");
    expect(rows(wrapper)).toEqual(["b"]);
    expect(body(wrapper, "b").text()).toContain("All finished");
  });

  it("leaves a turn's old tool calls out of the rail when a refresh could not count it", async () => {
    const wrapper = await open("mixed");
    expect(hotspots(wrapper)).not.toEqual([]);
    backend.reject = (sql) => sql.includes("prompt_head");
    await find(wrapper, "session-detail-refresh-btn").trigger("click");
    await settle();
    expect(find(wrapper, "session-tool-hotspots-failed").text()).toContain("4");
    expect(hotspots(wrapper)).toEqual([]);
    expect(find(wrapper, "session-turn-cache-tools").exists()).toBe(false);
  });

  it("keeps an opened turn's tools open while the Pretty view is shown", async () => {
    const wrapper = await open("mixed");
    await toggle(wrapper, "output-only");
    await body(wrapper, "output-only").find(".tt-toggle").trigger("click");
    const tools = body(wrapper, "output-only").find(".tt-body").element;
    await showPretty(wrapper);
    await setView(wrapper, "collapsed");
    expect(body(wrapper, "output-only").find(".tt-body").element).toBe(tools);
  });

  it("fills in the Pretty thread before it scrolls to a turn", async () => {
    const wrapper = await open("mixed");
    await showPretty(wrapper);
    const target = document.createElement("div");
    vi.spyOn(document, "getElementById").mockImplementation((id) =>
      id === "pretty-turn-2" ? target : null,
    );
    const scrolled = (target.scrollIntoView = vi.fn());
    wrapper.findComponent({ name: "SessionRibbon" }).vm.$emit("jump", 2);
    await settle();
    expect(threadFillAll).toHaveBeenCalledBefore(scrolled);
    expect(scrolled).toHaveBeenCalledOnce();
  });

  it("keeps the Pretty thread in place while more turns are read", async () => {
    const wrapper = await open("mixed");
    await showPretty(wrapper);
    const thread = find(wrapper, "thread-view-stub").element;
    addTurn("mixed", "new", [chat(messages("user", "Next"), messages("assistant", "Sure"))]);
    backend.hold = () => true;
    await find(wrapper, "session-detail-refresh-btn").trigger("click");
    await settle();
    expect(find(wrapper, "thread-view-stub").element).toBe(thread);
    // The skeleton stands for turns above the loaded ones; the new turn comes below them.
    expect(find(wrapper, "session-pretty-skeleton").exists()).toBe(false);
    backend.hold = () => false;
    searches.forEach((search) => search.settle());
    await settle();
    expect(find(wrapper, "thread-view-stub").element).toBe(thread);
  });

  it("shows an opened turn's question, reply and tool calls", async () => {
    const wrapper = await open("mixed");
    await toggle(wrapper, "output-only");
    const text = body(wrapper, "output-only").text();
    expect(text).toContain("Weather?");
    expect(text).toContain("Il fait très beau à Zürich");
    expect(text).toContain("3 LLM calls · 2 Tool calls");
  });
});

describe("two views reading one turn", () => {
  const isTurnRead = (sql: string) => /end_time, span_status/.test(sql);
  beforeEach(() => {
    addTurn("s", "t1", [chat(messages("user", "Question"), messages("assistant", "Answer"))]);
    backend.hold = isTurnRead;
  });
  const turnReads = () => searches.filter(({ sql }) => isTurnRead(sql));

  it("shares the search, and one view leaving does not take it from the other", async () => {
    const leaving = await open("s");
    const staying = await open("s");
    await toggle(leaving, "t1");
    await toggle(staying, "t1");
    expect(turnReads()).toHaveLength(1);

    leaving.unmount();
    await settle();
    expect(backend.cancelled).toEqual([]);
    turnReads()[0].settle();
    await settle();
    expect(body(staying, "t1").text()).toContain("Answer");
  });

  it("keeps the other view's turn when one view presses Cancel", async () => {
    const cancelling = await open("s");
    const staying = await open("s");
    await toggle(cancelling, "t1");
    await toggle(staying, "t1");
    await find(cancelling, "session-detail-refresh-btn").trigger("click");
    await settle();
    expect(backend.cancelled).toEqual([]);
    expect(find(cancelling, "session-turn-spans-error-t1").exists()).toBe(true);
    turnReads()[0].settle();
    await settle();
    expect(body(staying, "t1").text()).toContain("Answer");
  });

  it("reads the turn again on Refresh while the other view still waits for the old read", async () => {
    const refreshing = await open("s");
    const staying = await open("s");
    await toggle(refreshing, "t1");
    await toggle(staying, "t1");
    const refresh = () => find(refreshing, "session-detail-refresh-btn").trigger("click");
    await refresh();
    await settle();
    // The reply was still being written when the first read ran.
    backend.spans[0].gen_ai_output_messages = messages("assistant", "Finished answer");
    await refresh();
    await settle();
    expect(turnReads()).toHaveLength(2);
    turnReads()[1].settle();
    turnReads()[0].settle();
    await settle();
    expect(body(refreshing, "t1").text()).toContain("Finished answer");
    expect(body(staying, "t1").text()).toContain("Answer");
  });

  it("cancels the search when the last view leaves", async () => {
    const first = await open("s");
    const second = await open("s");
    await toggle(first, "t1");
    await toggle(second, "t1");
    first.unmount();
    second.unmount();
    expect(backend.cancelled).toContain(turnReads()[0].traceId);
  });

  it.each([
    ["another reader cancels it", () => void queryClient.cancelQueries()],
    ["a purge drops it", () => queryClient.clear()],
  ])("offers Retry, not an endless skeleton, when %s", async (_what, end) => {
    const wrapper = await open("s");
    await toggle(wrapper, "t1");
    end();
    await settle();
    backend.hold = () => false;
    const failed = find(wrapper, "session-turn-spans-error-t1");
    expect(failed.exists()).toBe(true);
    await failed.find("button").trigger("click");
    await settle();
    expect(body(wrapper, "t1").text()).toContain("Answer");
  });
});

describe("what a session open reads", () => {
  function seedLongSession(turns: number) {
    for (let i = 0; i < turns; i++)
      addTurn("long", `t${i}`, [
        chat(messages("user", `question ${i}`), messages("assistant", `reply ${i}`)),
        tool("grep"),
      ]);
  }

  it("asks for no whole prompt, however many turns the session has", async () => {
    seedLongSession(SESSION_TURNS_PAGE_SIZE + 40);
    const wrapper = await open("long");
    expect(promptReads()).toEqual([]);
    expect(searches).toHaveLength(1);
    expect(hotspots(wrapper)[0]).toMatchObject({ name: "grep", calls: SESSION_TURNS_PAGE_SIZE });
    // Every turn is listed, and only those on the first screen have all their cells.
    expect(rows(wrapper)).toHaveLength(SESSION_TURNS_PAGE_SIZE);
    const cells = wrapper.findAll('[data-test^="session-turn-header-"]');
    expect(cells.filter((row) => row.find(".tabular-nums.text-right").exists())).toHaveLength(16);
    expect(cells.every((row) => row.text().includes("question"))).toBe(true);

    await find(wrapper, "session-load-older-turns-btn").trigger("click");
    await settle();
    // Only the older turns are read, and the counts now cover all of them.
    expect(searches).toHaveLength(2);
    expect(hotspots(wrapper)[0]).toMatchObject({
      name: "grep",
      calls: SESSION_TURNS_PAGE_SIZE + 40,
    });
    expect(promptReads()).toEqual([]);
  }, 30_000);

  it("reads one turn when it opens, and nothing when it opens again", async () => {
    seedLongSession(3);
    const wrapper = await open("long");
    await toggle(wrapper, "t1");
    expect(promptReads()).toHaveLength(1);
    expect(promptReads()[0].sql).toContain("trace_id IN ('t1')");
    await toggle(wrapper, "t1");
    await toggle(wrapper, "t1");
    expect(body(wrapper, "t1").text()).toContain("reply 1");
    expect(promptReads()).toHaveLength(1);

    // Another visit is answered from the cache.
    wrapper.unmount();
    const again = await open("long");
    await toggle(again, "t1");
    expect(body(again, "t1").text()).toContain("reply 1");
    expect(promptReads()).toHaveLength(1);

    // Refresh is not.
    await find(again, "session-detail-refresh-btn").trigger("click");
    await settle();
    expect(promptReads()).toHaveLength(2);
  });

  it("reads an opened older turn again when it comes back after a refresh", async () => {
    seedLongSession(SESSION_TURNS_PAGE_SIZE + 5);
    const wrapper = await open("long");
    const loadOlder = async () => {
      await find(wrapper, "session-load-older-turns-btn").trigger("click");
      await settle();
    };
    await loadOlder();
    const oldest = rows(wrapper)[0];
    await toggle(wrapper, oldest);
    expect(body(wrapper, oldest).text()).toContain("reply");
    await find(wrapper, "session-detail-refresh-btn").trigger("click");
    await settle();
    await loadOlder();
    expect(find(wrapper, `session-turn-spans-error-${oldest}`).exists()).toBe(false);
    expect(body(wrapper, oldest).text()).toContain("reply");
    expect(promptReads()).toHaveLength(2);
  }, 30_000);

  it("shows an empty session as not found and searches nothing", async () => {
    const wrapper = await open("no-such-session");
    expect(find(wrapper, "session-detail-not-found").exists()).toBe(true);
    expect(searches).toEqual([]);
  });

  it("shows no tool count until every loaded turn is counted", async () => {
    seedLongSession(2);
    backend.hold = () => true;
    const wrapper = await open("long");
    const rail = find(wrapper, "session-rail");
    expect(rail.text()).not.toContain("grep");
    expect(find(wrapper, "session-tool-hotspots-empty").exists()).toBe(false);
    searches[0].settle();
    await settle();
    expect(rail.text()).toContain("grep");
  });

  it("reports turns it could not count, and counts them on Retry", async () => {
    seedLongSession(2);
    backend.reject = () => true;
    const wrapper = await open("long");
    expect(find(wrapper, "session-tool-hotspots-failed").text()).toContain("2");
    expect(find(wrapper, "session-tool-hotspots-empty").exists()).toBe(false);
    backend.reject = () => false;
    await find(wrapper, "session-tool-hotspots-failed").find("button").trigger("click");
    await settle();
    expect(find(wrapper, "session-tool-hotspots-failed").exists()).toBe(false);
    expect(hotspots(wrapper)[0]).toMatchObject({ name: "grep", calls: 2 });
  });
});

describe("message search", () => {
  const isReplyRead = (sql: string) =>
    sql.startsWith("SELECT span_id, trace_id, start_time, gen_ai");
  beforeEach(seedMixedSession);

  it("downloads messages once, not once per search", async () => {
    const wrapper = await open("mixed");
    await searchFor(wrapper, "three files");
    await settle();
    const read = searches.length;
    for (const text of ["here is the plan", "payments team", "nothing at all"]) {
      await searchFor(wrapper, text);
      await settle();
    }
    expect(searches).toHaveLength(read);
  });

  it("finds the model call's question when a span without an operation name supplied the row's", async () => {
    addTurn("wrapped", "w", [
      { gen_ai_input_messages: messages("user", "outer wrapper request") },
      chat(messages("user", "who pays the billing"), messages("assistant", "Finance")),
    ]);
    const wrapper = await open("wrapped");
    for (const text of ["billing", "outer wrapper", "finance"]) {
      await searchFor(wrapper, text);
      await settle();
      expect(rows(wrapper)).toEqual(["w"]);
    }
  });

  it("reads the whole turn when two first spans started together", async () => {
    const start_time = BASE_NS + 500_000_000;
    const reply = messages("assistant", "Finance");
    addTurn("tied", "t", [
      chat(messages("user", "outer request"), reply, { start_time }),
      chat(messages("user", "who pays the billing"), reply, { start_time }),
    ]);
    const wrapper = await open("tied");
    await searchFor(wrapper, "billing");
    await settle();
    expect(promptReads()).toHaveLength(1);
  });

  it.each(["hello hello", "howdy howdy"])(
    "does not find %s in a turn that says it once, read by a search and then opened",
    async (text) => {
      addTurn("once", "o", [chat(messages("user", "howdy"), messages("assistant", "hello"))]);
      const wrapper = await open("once");
      await searchFor(wrapper, "hello");
      await settle();
      expect(rows(wrapper)).toEqual(["o"]);
      await toggle(wrapper, "o");
      await searchFor(wrapper, text);
      await settle();
      expect(rows(wrapper)).toEqual([]);
    },
  );

  it("reads the whole turn when a refresh could not read its outline again", async () => {
    addTurn("late", "l", [
      chat(messages("user", "who pays the billing"), messages("assistant", "Finance")),
    ]);
    const wrapper = await open("late");
    // The turn's first span arrives after the first open and takes over the row's question.
    const start_time = BASE_NS + 1;
    addTurn("late", "l", [tool("lookup", { gen_ai_input_messages: "{}", start_time })]);
    backend.sessions.late = ["l"];
    backend.spans.unshift(backend.spans.pop()!);
    backend.spans[0].gen_ai_input_messages = messages("user", "lookup arguments");
    backend.reject = (sql) => sql.includes("prompt_head");
    await find(wrapper, "session-detail-refresh-btn").trigger("click");
    await settle();
    await searchFor(wrapper, "billing");
    await settle();
    expect(rows(wrapper)).toEqual(["l"]);
  });

  it("reads the whole turn when an earlier model call arrived after its row was read", async () => {
    addTurn("early", "e", [
      chat(messages("user", "outer request"), messages("assistant", "Finance"), {
        start_time: BASE_NS + 500_000_000,
      }),
      { operation_name: "GET /accounts" },
    ]);
    addTurn("early", "unchanged", [
      chat(messages("user", "Hi"), messages("assistant", "Hello")),
      { operation_name: "GET /accounts" },
    ]);
    details.mockImplementationOnce(async (req) => {
      const answer = await answerDetails(req);
      addTurn("early", "e", [
        chat(messages("user", "who pays the billing"), messages("assistant", "Looking"), {
          span_id: "late",
          // Inside the turn's time range, which bounds every read.
          start_time: BASE_NS + 400_000_000,
        }),
      ]);
      return answer;
    });
    const wrapper = await open("early");
    const isTurnRead = (sql: string) => /end_time, span_status/.test(sql);
    backend.reject = isTurnRead;
    await searchFor(wrapper, "billing");
    await settle();
    expect(promptReads()[0].sql).toContain("trace_id IN ('e')");
    backend.reject = () => false;
    await find(wrapper, "session-search-failed").find("button").trigger("click");
    await settle();
    expect(rows(wrapper)).toEqual(["e"]);
  });

  it("finds a turn by its last reply, not by the part of it that a failed read brought", async () => {
    // Two first spans started together, so only a full read can answer the search.
    const start_time = BASE_NS + 500_000_000;
    const question = messages("user", "who pays");
    addTurn("cut", "c", [
      chat(question, messages("assistant", "Checking billing"), { start_time }),
      chat(question, messages("assistant", "Finance"), { start_time }),
    ]);
    const wrapper = await open("cut");
    backend.partial = () => backend.spans.slice(-2, -1);
    await toggle(wrapper, "c");
    expect(body(wrapper, "c").text()).toContain("Checking billing");
    expect(find(wrapper, "session-turn-spans-error-c").exists()).toBe(true);
    expect(find(wrapper, "session-turn-header-c").text()).not.toContain("Checking billing");
    await searchFor(wrapper, "checking billing");
    await settle();
    expect(find(wrapper, "session-search-failed").exists()).toBe(true);
    expect(find(wrapper, "session-turn-count").exists()).toBe(false);
    backend.partial = () => undefined;
    await find(wrapper, "session-search-failed").find("button").trigger("click");
    await settle();
    expect(find(wrapper, "session-search-failed").exists()).toBe(false);
    expect(rows(wrapper)).toEqual([]);
    await searchFor(wrapper, "finance");
    expect(rows(wrapper)).toEqual(["c"]);
  });

  it("does not match the reply that a failed refresh left on screen", async () => {
    addTurn("stale", "s", [chat(messages("user", "Ask"), messages("assistant", "Draft"))]);
    const wrapper = await open("stale");
    await toggle(wrapper, "s");
    backend.reject = () => true;
    backend.spans[backend.spans.length - 1].gen_ai_output_messages = messages("assistant", "Final");
    await find(wrapper, "session-detail-refresh-btn").trigger("click");
    await settle();
    expect(body(wrapper, "s").text()).toContain("Draft");
    expect(find(wrapper, "session-turn-header-s").text()).not.toContain("Draft");
    await searchFor(wrapper, "draft");
    await settle();
    expect(find(wrapper, "session-search-failed").exists()).toBe(true);
    expect(find(wrapper, "session-turn-count").exists()).toBe(false);
  });

  it("says it is searching, not that nothing matches, until the messages arrive", async () => {
    const wrapper = await open("mixed");
    backend.hold = isReplyRead;
    await searchFor(wrapper, "three files");
    await settle();
    expect(find(wrapper, "session-search-pending").exists()).toBe(true);
    expect(find(wrapper, "session-turns-no-match").exists()).toBe(false);
    expect(find(wrapper, "session-turn-count").exists()).toBe(false);
    searches.filter(({ sql }) => isReplyRead(sql)).forEach((search) => search.settle());
    await settle();
    expect(find(wrapper, "session-search-pending").exists()).toBe(false);
    expect(rows(wrapper)).toEqual(["tools"]);
    expect(find(wrapper, "session-turn-count").text()).toContain("1");
  });

  it("says the search failed, with Retry, when the messages could not be read", async () => {
    const wrapper = await open("mixed");
    backend.reject = isReplyRead;
    await searchFor(wrapper, "three files");
    await settle();
    const failed = find(wrapper, "session-search-failed");
    expect(failed.exists()).toBe(true);
    expect(find(wrapper, "session-turns-no-match").exists()).toBe(false);
    expect(find(wrapper, "session-turn-count").exists()).toBe(false);
    backend.reject = () => false;
    await failed.find("button").trigger("click");
    await settle();
    expect(find(wrapper, "session-search-failed").exists()).toBe(false);
    expect(rows(wrapper)).toEqual(["tools"]);
  });

  it("starts no search read when Cancel ends the outline, and finishes on Retry", async () => {
    const isOutline = (sql: string) => sql.includes("prompt_head");
    backend.hold = isOutline;
    const wrapper = await open("mixed");
    await searchFor(wrapper, "three files");
    await settle();
    expect(find(wrapper, "session-search-pending").exists()).toBe(true);
    const read = searches.length;
    await find(wrapper, "session-detail-refresh-btn").trigger("click");
    await settle();
    expect(searches).toHaveLength(read);
    const failed = find(wrapper, "session-search-failed");
    expect(failed.exists()).toBe(true);

    backend.hold = () => false;
    await failed.find("button").trigger("click");
    await settle();
    expect(rows(wrapper)).toEqual(["tools"]);
    expect(isOutline(searches[read].sql)).toBe(true);
  });
});

it("reads a turn opened during a refresh again when the refresh lands", async () => {
  addTurn("grows", "g", [chat(messages("user", "Ask"), messages("assistant", "Thinking"))]);
  const wrapper = await open("grows");
  let land!: () => void;
  details.mockImplementationOnce(
    (req) => new Promise((resolve) => (land = () => resolve(answerDetails(req)))),
  );
  await find(wrapper, "session-detail-refresh-btn").trigger("click");
  backend.hold = () => true;
  await toggle(wrapper, "g");
  const early = searches[searches.length - 1];
  expect(early.rows).toHaveLength(1);
  addTurn("grows", "g", [chat(messages("user", "Ask"), messages("assistant", "Final answer"))]);
  backend.sessions.grows = ["g"];
  backend.hold = () => false;
  land();
  await settle();
  early.settle();
  await settle();
  expect(backend.cancelled).toEqual([early.traceId]);
  expect(body(wrapper, "g").text()).toContain("Final answer");
});

it.each(["finished", "is shared with another view"])(
  "reads a turn again when the refresh lands and its early read %s",
  async (early) => {
    addTurn("same", "s", [chat(messages("user", "Ask"), messages("assistant", "Thinking"))]);
    const other = await open("same");
    const wrapper = await open("same");
    let land!: () => void;
    details.mockImplementationOnce(
      (req) => new Promise((resolve) => (land = () => resolve(answerDetails(req)))),
    );
    await find(wrapper, "session-detail-refresh-btn").trigger("click");
    backend.hold = () => early !== "finished";
    await toggle(wrapper, "s");
    await toggle(other, "s");
    const read = searches[searches.length - 1];
    // Only the reply changes: the turn's span count and time range stay as they were.
    backend.spans[0].gen_ai_output_messages = messages("assistant", "Final answer");
    backend.hold = () => false;
    land();
    await settle();
    read.settle();
    await settle();
    expect(body(wrapper, "s").text()).toContain("Final answer");
    expect(body(other, "s").text()).toContain("Thinking");
  },
);

it.each(["has not landed", "failed"])(
  "reads a turn again on a Refresh pressed when the reopened session's first list %s",
  async (list) => {
    addTurn("again", "a", [chat(messages("user", "Ask"), messages("assistant", "Early text"))]);
    const first = await open("again");
    await toggle(first, "a");
    expect(body(first, "a").text()).toContain("Early text");
    first.unmount();
    backend.spans[0].gen_ai_output_messages = messages("assistant", "Finished answer");

    details.mockImplementationOnce(() =>
      list === "failed" ? Promise.reject(new Error("no list")) : new Promise(() => {}),
    );
    const second = await open("again");
    const refresh = () => find(second, "session-detail-refresh-btn").trigger("click");
    // While the list loads the button cancels it, and the next press loads again.
    if (list === "has not landed") await refresh();
    await refresh();
    await settle();
    await toggle(second, "a");
    expect(body(second, "a").text()).toContain("Finished answer");
  },
);

describe("leaving a session before it is read", () => {
  beforeEach(() => {
    addTurn("a", "a1", [
      chat(messages("user", "Ask A"), messages("assistant", "Reply A")),
      tool("tool_a"),
    ]);
    addTurn("b", "b1", [
      chat(messages("user", "Ask B"), messages("assistant", "Reply B")),
      tool("tool_b"),
    ]);
  });

  it("shows only the last session after quick switches", async () => {
    const wrapper = await open("a");
    await toggle(wrapper, "a1");
    await searchFor(wrapper, "reply a");
    backend.hold = () => true;
    switchTo("b");
    await settle();
    expect(rows(wrapper)).toEqual(["b1"]);
    switchTo("a");
    await nextTick();
    switchTo("b");
    await settle();
    searches.forEach((search) => search.settle());
    await settle();
    expect(rows(wrapper)).toEqual(["b1"]);
    expect(hotspots(wrapper).map(({ name }) => name)).toEqual(["tool_b"]);
    expect(wrapper.text()).not.toContain("Reply A");
  });

  it("drops a session list that arrives after the switch", async () => {
    const wrapper = await open("b");
    let land!: () => void;
    details.mockImplementationOnce(
      (req) => new Promise((resolve) => (land = () => resolve(answerDetails(req)))),
    );
    switchTo("a");
    await settle();
    switchTo("b");
    await settle();
    land();
    await settle();
    expect(rows(wrapper)).toEqual(["b1"]);
  });

  it("cancels every running search when the session changes, and when the page is left", async () => {
    backend.hold = () => true;
    const wrapper = await open("a");
    await toggle(wrapper, "a1");
    const ofA = searches.map(({ traceId }) => traceId);
    expect(ofA).toHaveLength(2);
    switchTo("b");
    await settle();
    expect(backend.cancelled).toEqual(expect.arrayContaining(ofA));
    await toggle(wrapper, "b1");
    wrapper.unmount();
    expect([...backend.cancelled].sort()).toEqual(searches.map(({ traceId }) => traceId).sort());
  });

  it("offers Retry after an error, and reads the turn on Retry", async () => {
    const wrapper = await open("a");
    backend.reject = () => true;
    await toggle(wrapper, "a1");
    const failed = find(wrapper, "session-turn-spans-error-a1");
    expect(failed.exists()).toBe(true);
    backend.reject = () => false;
    await failed.find("button").trigger("click");
    await settle();
    expect(find(wrapper, "session-turn-spans-error-a1").exists()).toBe(false);
    expect(body(wrapper, "a1").text()).toContain("Reply A");
  });
});
