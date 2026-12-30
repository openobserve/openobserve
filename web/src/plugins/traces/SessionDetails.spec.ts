// Copyright 2026 OpenObserve Inc.
//
// @vitest-environment jsdom

// ---------------------------------------------------------------------------
// vi.mock() calls MUST be hoisted above imports.
// ---------------------------------------------------------------------------

const mockFetchSession = vi.fn();
/** The spans the server holds: every read below answers from it. */
const mockServerSpans = vi.fn();
const mockFetchSessionSpans = vi.fn();
const mockFetchTurnFailedSpans = vi.fn();
const mockGetStream = vi.fn();
const mockFetchTurnSpans = vi.fn();
const mockFetchSessionOutline = vi.fn();
const mockFetchTurnReplies = vi.fn();
const mockExpireTurnSpans = vi.fn();
const mockCancelAll = vi.fn();
const mockMappingGet = vi.fn();
const mockStripHarness = vi.fn();
const mockRouterPush = vi.fn();
const mockRouterBack = vi.fn();

// Mutable route state — tests set these to drive computed values
const mockRouteQuery = {
  session_id: "sess-abc",
  stream: "test-stream",
  from: "1700000000000000",
  to: "1700001000000000",
  org_identifier: "default",
};
let mockRouteName = "sessionDetails";
let mockTimezone: string | undefined;

const mockPhone = vi.hoisted(() => ({ value: false }));
vi.mock("@/composables/useBreakpoint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useBreakpoint")>();
  const { computed, ref } = await import("vue");
  const phone = ref(false);
  return {
    ...actual,
    default: () => {
      phone.value = mockPhone.value;
      return { ...actual.default(), isMobile: computed(() => phone.value) };
    },
  };
});

vi.mock("./composables/useSessions", () => ({
  useSessions: vi.fn(() => ({
    fetchSession: mockFetchSession,
    fetchSessionSpans: mockFetchSessionSpans,
    fetchTurnFailedSpans: mockFetchTurnFailedSpans,
    fetchTurnSpans: mockFetchTurnSpans,
    fetchSessionOutline: mockFetchSessionOutline,
    fetchTurnReplies: mockFetchTurnReplies,
    expireTurnSpans: mockExpireTurnSpans,
    cancelAll: mockCancelAll,
  })),
  PartialSpansError: class PartialSpansError extends Error {
    constructor(
      readonly rows: Record<string, unknown>[],
      readonly failedTraceIds: string[],
    ) {
      super("partial");
    }
  },
}));

vi.mock("@/composables/useStreams", () => ({
  default: vi.fn(() => ({
    getStream: mockGetStream,
  })),
}));

vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: {
    get: (...args: unknown[]) => mockMappingGet(...args),
    stripHarness: (...args: unknown[]) => mockStripHarness(...args),
  },
}));

vi.mock("./TurnPreviewCard.vue", () => ({
  default: {
    name: "TurnPreviewCard",
    props: ["turn", "index", "cachePct", "side", "userText"],
    template: `<span data-test="turn-preview-stub"><slot /></span>`,
  },
}));

vi.mock("./SessionRibbon.vue", () => ({
  default: {
    name: "SessionRibbon",
    props: ["traces", "cachePct", "turnOffset", "userText"],
    emits: ["jump"],
    template: `<div data-test="session-ribbon-stub" />`,
  },
}));

vi.mock("./ThreadView.vue", () => ({
  default: {
    name: "ThreadView",
    props: ["spans", "showSummary", "condenseTurns", "findOpened"],
    emits: ["spanSelected", "update:findOpened"],
    template: `<div data-test="thread-view-stub"><slot v-if="!spans.length" name="empty" /></div>`,
  },
}));

vi.mock("./ThreadToolCalls.vue", () => ({
  default: {
    name: "ThreadToolCalls",
    props: ["toolCalls", "errorTexts"],
    emits: ["spanSelected"],
    template: `<div data-test="thread-tool-calls-stub" />`,
  },
}));

vi.mock("./AiTraceDrawer.vue", () => ({
  default: { name: "AiTraceDrawer", props: ["open", "trace"], template: "<div />" },
}));

vi.mock("vue-router", () => ({
  useRoute: vi.fn(() => ({ query: mockRouteQuery, name: mockRouteName })),
  useRouter: vi.fn(() => ({ push: mockRouterPush, back: mockRouterBack })),
}));

vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({
    state: { selectedOrganization: { identifier: "test-org" }, timezone: mockTimezone },
  })),
}));

vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({
    t: (key: string, params?: Record<string, any>) => {
      if (params) return key + JSON.stringify(params);
      return key === "traces.sessionDetail.currencySymbol" ? "$" : key;
    },
  })),
}));

vi.mock("./composables/useLLMStreamQuery", () => ({
  isCancelledRequest: (e: { name?: string } | null) => e?.name === "CanceledError",
}));

vi.mock("@/utils/zincutils", () => ({
  b64EncodeUnicode: vi.fn((s: string) => `b64(${s})`),
}));

vi.mock("@/composables/useTraces", () => ({
  default: vi.fn(() => ({
    searchObj: {
      meta: { searchMode: "sessions" },
    },
  })),
}));

vi.mock("@/lib/core/Button/OButton.vue", () => ({
  default: {
    name: "OButton",
    props: ["variant", "size"],
    emits: ["click"],
    template: `<button class="o-button" @click="$emit('click', $event)"><slot /></button>`,
  },
}));

vi.mock("./llmInsightsDashboard.utils", () => ({
  splitNumberWithUnit: vi.fn((n: number) => ({ value: n, unit: "" })),
  splitDuration: vi.fn((n: number) => ({ value: n, unit: "ns" })),
  splitCost: vi.fn((n: number) => ({ value: `$${n}`, unit: "" })),
}));

// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import SessionDetails from "./SessionDetails.vue";
import config from "@/aws-exports";
import { queryClient } from "@/composables/query/queryClient";
import { PartialSpansError } from "./composables/useSessions";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeDetail(overrides: Record<string, any> = {}) {
  return {
    sessionId: "sess-abc",
    userId: null,
    serviceName: "my-service",
    firstSeenMicros: 1700000000000000,
    durationNanos: 1000000000,
    turns: 2,
    inputTokens: 100,
    outputTokens: 200,
    tokens: 300,
    cost: 0.005,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputCost: 0,
    cacheCreationInputCost: 0,
    estimatedCostWithoutCache: 0,
    cacheReadSavings: 0,
    netCacheImpact: 0,
    failedCalls: 0,
    status: "ok" as const,
    ...overrides,
  };
}

function makeTrace(overrides: Record<string, any> = {}) {
  return {
    traceId: "trace-xyz",
    startTimeMicros: 1700000001000000000,
    durationNanos: 500000000,
    spanCount: 5,
    inputTokens: 50,
    outputTokens: 100,
    tokens: 150,
    cost: 0.0025,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputCost: 0,
    cacheCreationInputCost: 0,
    estimatedCostWithoutCache: 0,
    cacheReadSavings: 0,
    netCacheImpact: 0,
    errorSpans: 0,
    failedCalls: 0,
    lastCallFailed: false,
    status: "ok" as const,
    model: "gpt-4",
    models: [] as string[],
    ...overrides,
  };
}

function makeSpan(overrides: Record<string, any> = {}) {
  return {
    trace_id: "trace-xyz",
    span_id: "span-1",
    start_time: 1700000001000000000,
    duration: 500000000,
    gen_ai_operation_name: "chat",
    gen_ai_input_messages: JSON.stringify([{ role: "user", content: "Hello" }]),
    gen_ai_output_messages: JSON.stringify([{ role: "assistant", content: "Hi there" }]),
    gen_ai_response_model: "gpt-4",
    ...overrides,
  };
}

type Span = Record<string, unknown>;
async function spansOf(turns: { traceId: string }[]): Promise<Span[]> {
  const ids = turns.map((turn) => turn.traceId);
  return ((await mockServerSpans()) as Span[]).filter((s) => ids.includes(String(s.trace_id)));
}

const turnRowSelector = (traceId = "trace-xyz") => `[data-test="session-turn-row-${traceId}"]`;
const turnHeaderSelector = (traceId = "trace-xyz") =>
  `[data-test="session-turn-header-${traceId}"]`;
const turnBodySelector = (traceId = "trace-xyz") => `[data-test="session-turn-body-${traceId}"]`;

const globalStubs = {
  OIcon: {
    template: '<span :data-name="name"><slot /></span>',
    props: ["name", "size"],
  },
  OTooltip: {
    template: '<div><slot /><span><slot name="content" /></span></div>',
    props: ["content", "maxWidth"],
  },
  OSkeleton: {
    template: '<div class="o-skeleton-stub" />',
    props: ["type", "width", "height"],
  },
  OBadge: {
    template: '<span class="o-badge"><slot /></span>',
    props: ["size", "variant"],
  },
  OProgressBar: {
    template: '<div class="o-progress-bar" />',
    props: ["value", "variant", "size"],
  },
  OSearchInput: {
    template: '<input class="o-search-input" />',
    props: ["modelValue", "placeholder", "clearable", "debounce", "size"],
    emits: ["update:modelValue"],
  },
  OSelect: {
    template: '<div class="o-select">{{ label }}</div>',
    props: ["modelValue", "label", "labelPosition", "options"],
    emits: ["update:modelValue"],
  },
  OToggleGroup: {
    template: '<div class="o-toggle-group"><slot /></div>',
    props: ["modelValue"],
    emits: ["update:modelValue"],
  },
  OToggleGroupItem: {
    template: '<button class="o-toggle-group-item"><slot /></button>',
    props: ["value", "size"],
  },
};

async function mountComponent() {
  const wrapper = mount(SessionDetails, {
    global: {
      stubs: globalStubs,
    },
  });
  await flushPromises();
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockServerSpans.mockReset();
  queryClient.clear();
  // Default route query
  mockRouteQuery.session_id = "sess-abc";
  mockRouteQuery.stream = "test-stream";
  mockRouteQuery.from = "1700000000000000";
  mockRouteQuery.to = "1700001000000000";
  mockRouteName = "sessionDetails";
  mockTimezone = undefined;
  // No back-navigable history by default (matches a fresh/direct visit) — tests
  // that need the router.back() path opt in with history.pushState below.
  window.history.replaceState(null, "");

  // Default: successful fetch with detail + one trace
  mockFetchSession.mockResolvedValue({
    detail: makeDetail(),
    traces: [makeTrace()],
  });
  mockServerSpans.mockResolvedValue([makeSpan()]);
  mockFetchSessionSpans.mockImplementation((_stream, turns) => spansOf(turns));
  mockFetchTurnSpans.mockImplementation((_stream, turn) => spansOf([turn]));
  mockFetchSessionOutline.mockImplementation(async (_stream, turns) => {
    let failedTraceIds: string[] = [];
    const spans = await spansOf(turns).catch((e) => {
      if (!(e instanceof PartialSpansError)) throw e;
      failedTraceIds = e.failedTraceIds;
      return e.rows as Span[];
    });
    const recorded = new Set(
      spans.filter((s) => s.gen_ai_operation_name === "execute_tool").map((s) => s.trace_id),
    );
    const toolCallOutputs = spans.filter((s) => !recorded.has(s.trace_id));
    return { spans, toolCallOutputs, failedTraceIds };
  });
  mockFetchTurnReplies.mockResolvedValue({
    replies: new Map(),
    changedTraceIds: [],
    failedTraceIds: [],
  });
  mockFetchTurnFailedSpans.mockResolvedValue([]);
  mockGetStream.mockResolvedValue({ schema: [{ name: "status_message", type: "Utf8" }] });
  mockMappingGet.mockRejectedValue(new Error("not enterprise"));
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SessionDetails — loading state", () => {
  it("shows loading skeleton while fetch is in progress", async () => {
    // fetchSession never resolves during this test
    let resolveSession: (val: any) => void = () => {};
    mockFetchSession.mockReturnValue(
      new Promise((res) => {
        resolveSession = res;
      }),
    );

    const wrapper = mount(SessionDetails, {
      global: { stubs: globalStubs },
    });

    // onMounted fires load() which sets loading=true synchronously.
    // We need one tick to let onMounted execute.
    await wrapper.vm.$nextTick();

    // Before flushPromises — loading=true so the skeleton should be present
    const skeleton = wrapper.find("[data-test='session-detail-skeleton']");
    expect(skeleton.exists()).toBe(true);

    // Clean up
    resolveSession({ detail: makeDetail(), traces: [] });
    await flushPromises();
  });
});

it("numbers loaded traces from the session offset and ranks the top ten turns", async () => {
  const traces = Array.from({ length: 12 }, (_, i) =>
    makeTrace({
      traceId: String(i),
      cost: i + 1,
      durationNanos: 12 - i,
    }),
  );
  mockFetchSession.mockResolvedValueOnce({ detail: makeDetail({ turns: 15 }), traces });
  const wrapper = await mountComponent();
  const vm = wrapper.vm as unknown as {
    turnNumberOf: (id: string) => number;
    costHotspots: { n: number }[];
    slowestTurns: { n: number }[];
  };
  expect(vm.turnNumberOf("0")).toBe(4);
  expect(vm.turnNumberOf("11")).toBe(15);
  expect(vm.turnNumberOf("missing")).toBe(0);
  expect(vm.costHotspots.map((row) => row.n)).toEqual([15, 14, 13, 12, 11, 10, 9, 8, 7, 6]);
  expect(vm.slowestTurns.map((row) => row.n)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  const rail = wrapper.get('[data-test="session-cost-hotspots"]');
  Object.defineProperties(rail.element, {
    scrollHeight: { value: 200 },
    clientHeight: { value: 100 },
    scrollTop: { value: 100 },
  });
  await rail.trigger("scroll");
  expect(vm.costHotspots.slice(10).map((row) => row.n)).toEqual([5, 4]);
  expect(vm.slowestTurns).toHaveLength(10);
  wrapper.unmount();
});

describe("SessionDetails — refresh and cancel", () => {
  const refreshBtn = (w: VueWrapper) => w.find('[data-test="session-detail-refresh-btn"]');

  it("refreshes the turns with the session left on screen", async () => {
    const wrapper = await mountComponent();
    mockFetchSession.mockReturnValue(new Promise(() => {}));
    await refreshBtn(wrapper).trigger("click");
    await wrapper.vm.$nextTick();
    expect(mockFetchSession).toHaveBeenCalledTimes(2);
    expect(wrapper.find("[data-test='session-detail-skeleton']").exists()).toBe(false);
    expect(wrapper.find('[data-test="session-detail-title"]').exists()).toBe(true);
  });

  it("Cancel stops the turn and span reads and keeps what is shown", async () => {
    mockServerSpans.mockReturnValue(new Promise(() => {}));
    const wrapper = await mountComponent();
    expect(refreshBtn(wrapper).text()).toContain("common.cancel");

    await refreshBtn(wrapper).trigger("click");
    expect(mockCancelAll).toHaveBeenCalledTimes(1);
    expect(refreshBtn(wrapper).text()).not.toContain("common.cancel");
    expect(wrapper.find('[data-test="session-detail-title"]').exists()).toBe(true);
  });

  it("never lets a cancelled refresh overwrite the session", async () => {
    const wrapper = await mountComponent();
    let resolveOld!: (v: unknown) => void;
    mockFetchSession.mockReturnValueOnce(new Promise((r) => (resolveOld = r)));
    await refreshBtn(wrapper).trigger("click");
    await refreshBtn(wrapper).trigger("click");
    expect(mockCancelAll).toHaveBeenCalledTimes(1);
    resolveOld({ detail: makeDetail({ sessionId: "stale" }), traces: [] });
    await flushPromises();
    expect(wrapper.find('[data-test="session-detail-title"]').text()).toContain("sess-abc");
  });

  it("shows the cancelled state, not 'session not found', when the first load is cancelled", async () => {
    mockFetchSession.mockReturnValueOnce(new Promise(() => {}));
    const wrapper = mount(SessionDetails, { global: { stubs: globalStubs } });
    await flushPromises();

    await refreshBtn(wrapper).trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="session-detail-cancelled"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain("traces.sessionDetail.sessionNotFound");

    await refreshBtn(wrapper).trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="session-detail-cancelled"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="session-detail-title"]').exists()).toBe(true);
  });

  it("cancels its requests when the page is left", async () => {
    const wrapper = await mountComponent();
    wrapper.unmount();
    expect(mockCancelAll).toHaveBeenCalled();
  });

  it("re-fetches loaded turns' spans on Refresh and replaces their rows", async () => {
    const wrapper = await mountComponent();
    await expandTurn(wrapper);
    expect(wrapper.find(turnBodySelector()).text()).toContain("Hi there");

    mockServerSpans.mockResolvedValue([
      makeSpan({
        gen_ai_output_messages: JSON.stringify([{ role: "assistant", content: "Updated reply" }]),
      }),
      makeSpan({ span_id: "tool-1", gen_ai_operation_name: "execute_tool" }),
    ]);
    await refreshBtn(wrapper).trigger("click");
    await flushPromises();

    expect(mockFetchTurnSpans).toHaveBeenCalledTimes(2);
    expect(mockFetchSessionOutline).toHaveBeenCalledTimes(2);
    // On the press, and again when the refreshed turns arrive.
    expect(mockExpireTurnSpans).toHaveBeenCalledTimes(2);
    const body = wrapper.find(turnBodySelector()).text();
    expect(body).toContain("Updated reply");
    expect(body).toContain("1 traces.sessionDetail.stats.llmCalls");
    expect(body).toContain("1 traces.sessionDetail.stats.toolCalls");
  });

  it("never lets a span response from before a refresh land", async () => {
    const wrapper = await mountComponent();
    let resolveStale!: (v: unknown) => void;
    mockFetchTurnSpans.mockReturnValueOnce(new Promise((r) => (resolveStale = r)));
    await expandTurn(wrapper);
    const { signal } = lastRead(mockFetchTurnSpans);
    expect(signal.aborted).toBe(false);

    mockServerSpans.mockResolvedValue([
      makeSpan({
        gen_ai_output_messages: JSON.stringify([{ role: "assistant", content: "Fresh reply" }]),
      }),
    ]);
    // The first click is Cancel while the turn loads; the second is Refresh.
    await refreshBtn(wrapper).trigger("click");
    expect(signal.aborted).toBe(true);
    await refreshBtn(wrapper).trigger("click");
    await flushPromises();
    resolveStale([
      makeSpan({
        span_id: "stale",
        gen_ai_output_messages: JSON.stringify([{ role: "assistant", content: "Stale reply" }]),
      }),
    ]);
    await flushPromises();

    const body = wrapper.find(turnBodySelector()).text();
    expect(body).toContain("Fresh reply");
    expect(body).not.toContain("Stale reply");
    expect(refreshBtn(wrapper).text()).not.toContain("common.cancel");
  });

  it("keeps a failed turn's spans and replaces the rest when a refresh partly fails", async () => {
    const a = makeTrace({ traceId: "t-a", startTimeMicros: 1700000001000000000 });
    const b = makeTrace({ traceId: "t-b", startTimeMicros: 1700000002000000000 });
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ turns: 2 }),
      traces: [a, b],
      hasOlder: false,
    });
    mockServerSpans.mockResolvedValueOnce([
      makeSpan({
        trace_id: "t-a",
        span_id: "a-1",
        gen_ai_operation_name: "execute_tool",
        gen_ai_tool_name: "grep",
      }),
      makeSpan({ trace_id: "t-b", span_id: "b-1" }),
    ]);
    const wrapper = await mountComponent();

    mockServerSpans.mockRejectedValueOnce(
      new PartialSpansError([makeSpan({ trace_id: "t-b", span_id: "b-2" })], ["t-a"]),
    );
    await refreshBtn(wrapper).trigger("click");
    await flushPromises();
    // The rail says one turn is not counted, so that turn's old tool calls must not be in it.
    expect(wrapper.find("[data-test='session-rail']").text()).not.toContain("grep");

    mockServerSpans.mockResolvedValue([makeSpan({ trace_id: "t-b", span_id: "b-2" })]);
    await expandTurn(wrapper, "t-b");
    expect(wrapper.find(turnBodySelector("t-b")).text()).toContain(
      "1 traces.sessionDetail.stats.llmCalls",
    );
  });
});

describe("SessionDetails — error state", () => {
  it("shows 'failed to load' message when fetchSession throws", async () => {
    mockFetchSession.mockRejectedValue(new Error("network error"));

    const wrapper = await mountComponent();
    expect(wrapper.text()).toContain("traces.sessionDetail.failedToLoad");
    expect(wrapper.text()).toContain("network error");
  });

  it("shows the shared failed state with Retry as an action card, as Logs does", async () => {
    mockFetchSession.mockRejectedValue(new Error("server error"));

    const wrapper = await mountComponent();
    const state = wrapper.find("[data-test='session-detail-error']");
    expect(state.classes()).toContain("o2-empty-state--hero");
    const retry = state.find("[data-test='o2-empty-state-action-retry']");
    expect(retry.text()).toContain("traces.sessionDetail.retry");
    expect(retry.classes()).not.toContain("o-button");
  });

  it("clicking Retry calls load again", async () => {
    mockFetchSession.mockRejectedValueOnce(new Error("fail"));
    mockFetchSession.mockResolvedValue({
      detail: makeDetail(),
      traces: [],
    });

    const wrapper = await mountComponent();
    // Should show error first
    expect(wrapper.text()).toContain("traces.sessionDetail.failedToLoad");

    await wrapper.get("[data-test='o2-empty-state-action-retry']").trigger("click");
    await flushPromises();

    // After retry, fetchSession is called again
    expect(mockFetchSession).toHaveBeenCalledTimes(2);
  });
});

describe("SessionDetails — empty states", () => {
  it("draws empty rail cards as the shared slim empty state", async () => {
    mockFetchSession.mockResolvedValue({ detail: makeDetail(), traces: [] });
    const wrapper = await mountComponent();

    expect(wrapper.find("[data-test='session-cost-hotspots-empty']").classes()).toContain(
      "o2-empty-state",
    );
  });

  it("draws a turn search that matches nothing as the shared no-results state", async () => {
    const wrapper = await mountComponent();
    (wrapper.vm as unknown as { searchText: string }).searchText = "zzz-no-such-turn";
    await flushPromises();

    const empty = wrapper.find("[data-test='session-turns-no-match']");
    expect(empty.classes()).toContain("o2-empty-state");
    expect(empty.text()).toContain("traces.sessionDetail.noTurnsMatch");
  });
});

describe("SessionDetails — not found state", () => {
  it("shows 'session not found' when detail=null after load", async () => {
    mockFetchSession.mockResolvedValue({ detail: null, traces: [] });

    const wrapper = await mountComponent();
    expect(wrapper.text()).toContain("traces.sessionDetail.sessionNotFound");
    expect(wrapper.find("[data-test='session-detail-not-found']").classes()).toContain(
      "o2-empty-state--hero",
    );
  });
});

describe("SessionDetails — session ids on a phone", () => {
  it("moves the session and user ids out of the title row into the body on a phone", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ userId: "user-a" }),
      traces: [makeTrace()],
    });
    mockPhone.value = true;
    const phone = await mountComponent();
    mockPhone.value = false;

    expect(phone.find('.app-page-header [data-test="session-detail-title"]').exists()).toBe(false);
    expect(phone.find('[data-test="session-detail-title"]').text()).toContain("sess-abc");
    expect(phone.find('[data-test="session-detail-user-id"]').text()).toBe("user-a");

    const desktop = await mountComponent();
    expect(desktop.find('.app-page-header [data-test="session-detail-title"]').exists()).toBe(true);
  });
});

describe("SessionDetails — KPI strip", () => {
  it("shows the selected session user ID in the header", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ userId: "user-a" }),
      traces: [makeTrace()],
    });

    const wrapper = await mountComponent();
    const userId = wrapper.find('[data-test="session-detail-user-id"]');

    expect(userId.exists()).toBe(true);
    expect(userId.text()).toBe("user-a");
  });

  it("renders KPI strip with Turns value", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ turns: 5 }),
      traces: [],
    });

    const wrapper = await mountComponent();
    const kpiStrip = wrapper.find("[data-test='session-detail-kpis']");
    expect(kpiStrip.exists()).toBe(true);
    const turnsKpi = wrapper.find("[data-test='session-detail-kpi-turns']");
    expect(turnsKpi.text()).toContain("traces.sessionDetail.kpi.turns");
    expect(turnsKpi.text()).toContain("5");
  });

  it("renders KPI strip with Duration label", async () => {
    const wrapper = await mountComponent();
    const latencyKpi = wrapper.find("[data-test='session-detail-kpi-latency']");
    expect(latencyKpi.text()).toContain("traces.sessionDetail.kpi.duration");
  });

  it("shows the session's duration in the Duration tile, not the average turn", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ durationNanos: 90_000_000_000 }),
      traces: [
        makeTrace({ traceId: "t1", durationNanos: 400_000_000 }),
        makeTrace({ traceId: "t2", durationNanos: 600_000_000 }),
      ],
    });
    const wrapper = await mountComponent();
    const latencyKpi = wrapper.find("[data-test='session-detail-kpi-latency']");
    // splitDuration is mocked to echo its µs input: the tile value is the
    // session's 90 s; the 500 ms average turn moves to the sub-line.
    expect(latencyKpi.text()).toContain("traces.sessionDetail.kpi.duration90000000ns");
    expect(latencyKpi.text()).toContain('"avg":"500000ns"');
  });

  it("renders KPI strip with Tokens label", async () => {
    const wrapper = await mountComponent();
    const tokensKpi = wrapper.find("[data-test='session-detail-kpi-tokens']");
    expect(tokensKpi.text()).toContain("traces.sessionDetail.kpi.tokens");
  });

  it("renders KPI strip with Cost label", async () => {
    const wrapper = await mountComponent();
    const costKpi = wrapper.find("[data-test='session-detail-kpi-cost']");
    expect(costKpi.text()).toContain("traces.sessionDetail.kpi.cost");
  });

  it("renders a sub-cent session cost to four decimal places", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ cost: 0.0069 }),
      traces: [makeTrace({ cost: 0.0069 })],
    });

    const wrapper = await mountComponent();
    const costKpi = wrapper.find("[data-test='session-detail-kpi-cost']");

    expect(costKpi.text()).toContain("$0.0069");
    expect(costKpi.text()).not.toContain("$0.01");
  });

  describe("peak-turn chip on the Cost tile", () => {
    const peakChips = (wrapper: VueWrapper) =>
      wrapper
        .find("[data-test='session-detail-kpi-cost']")
        .findAll("[data-test='turn-preview-stub']");

    it("is shown for an exact cost", async () => {
      const wrapper = await mountComponent();
      expect(peakChips(wrapper)).toHaveLength(1);
    });

    it("is hidden when the cost is unknown (every token unpriced)", async () => {
      mockFetchSession.mockResolvedValue({
        detail: makeDetail({ cost: 0, tokens: 300, unpricedTokens: 300, unpricedModels: ["m"] }),
        traces: [
          makeTrace({ traceId: "t1", cost: 0, tokens: 150, unpricedTokens: 150 }),
          makeTrace({ traceId: "t2", cost: 0, tokens: 150, unpricedTokens: 150 }),
        ],
      });
      const wrapper = await mountComponent();
      expect(peakChips(wrapper)).toHaveLength(0);
    });

    it("for a partial cost, names the peak turn only when it carries a priced cost", async () => {
      mockFetchSession.mockResolvedValue({
        detail: makeDetail({
          cost: 0.004,
          tokens: 300,
          unpricedTokens: 150,
          unpricedModels: ["m"],
        }),
        traces: [
          makeTrace({ traceId: "t1", cost: 0.004, tokens: 150, unpricedTokens: 0 }),
          makeTrace({ traceId: "t2", cost: 0, tokens: 150, unpricedTokens: 150 }),
        ],
      });
      let wrapper = await mountComponent();
      expect(peakChips(wrapper)).toHaveLength(1);

      // Rounding left every turn at $0: the peak is turn 1 by default, whose
      // tokens are all unpriced, so there is no priced peak to name.
      mockFetchSession.mockResolvedValue({
        detail: makeDetail({
          cost: 0.004,
          tokens: 300,
          unpricedTokens: 150,
          unpricedModels: ["m"],
        }),
        traces: [
          makeTrace({ traceId: "t1", cost: 0, tokens: 150, unpricedTokens: 150 }),
          makeTrace({ traceId: "t2", cost: 0, tokens: 150, unpricedTokens: 0 }),
        ],
      });
      wrapper = await mountComponent();
      expect(peakChips(wrapper)).toHaveLength(0);
    });
  });

  it("renders net cache impact with cost breakdown from session cache fields", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({
        inputTokens: 1000,
        cost: 0.2,
        cacheReadInputTokens: 250,
        cacheCreationInputCost: 0.01,
        estimatedCostWithoutCache: 0.3,
        cacheReadSavings: 0.1234,
        netCacheImpact: 0.1,
      }),
      traces: [],
    });

    const wrapper = await mountComponent();
    const cacheKpi = wrapper.find("[data-test='session-detail-kpi-cacheImpact']");
    expect(cacheKpi.text()).toContain("traces.sessionDetail.kpi.cacheImpact");
    // The reuse share leads; the dollar impact is the supporting line.
    expect(cacheKpi.find(".text-2xl").text()).toBe("25");
    expect(cacheKpi.text()).toContain(
      'traces.sessionDetail.kpiSub.cacheImpact{"impact":"$0.10","tokens":"250"}',
    );
    expect(cacheKpi.text()).toContain("traces.sessionDetail.kpiSub.actualCost");
    expect(cacheKpi.text()).toContain("$0.20");
    expect(cacheKpi.text()).toContain("traces.sessionDetail.kpiSub.estimatedWithoutCache");
    expect(cacheKpi.text()).toContain("$0.30");
    expect(cacheKpi.text()).toContain("traces.sessionDetail.kpiSub.grossCacheReadSavings");
    expect(cacheKpi.text()).toContain("$0.12");
    expect(cacheKpi.text()).toContain("traces.sessionDetail.kpiSub.cacheCreationCost");
    expect(cacheKpi.text()).toContain("$0.01");
    expect(cacheKpi.text()).toContain("traces.sessionDetail.kpiSub.netCacheImpact");
  });

  it("uses total prompt context for cache percentage when input excludes cache tokens", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({
        inputTokens: 13_890,
        outputTokens: 381,
        tokens: 64_191,
        cacheReadInputTokens: 49_920,
        estimatedCostWithoutCache: 0.02808882,
        cacheReadSavings: 0.02153424,
        netCacheImpact: 0.02153424,
      }),
      traces: [],
    });

    const wrapper = await mountComponent();
    const cacheKpi = wrapper.find("[data-test='session-detail-kpi-cacheImpact']");
    expect(cacheKpi.text()).toContain(
      'traces.sessionDetail.kpiSub.cacheImpact{"impact":"$0.02","tokens":"49.9K"}',
    );
    expect(cacheKpi.find(".text-2xl").text()).toBe("78");
  });
});

describe("SessionDetails — turn rows", () => {
  it("renders a turn row for each trace", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail(),
      traces: [makeTrace({ traceId: "t1" }), makeTrace({ traceId: "t2" })],
    });

    const wrapper = await mountComponent();
    const rows = wrapper.findAll("[data-test^='session-turn-row-']");
    expect(rows).toHaveLength(2);
  });

  it("renders turn numbers on turn rows", async () => {
    const wrapper = await mountComponent();
    const row = wrapper.find(turnRowSelector());
    expect(row.text()).toContain("1");
  });

  it("reads spans over the session's range when it starts before the link's window", async () => {
    // The details endpoint widens the window, so this session starts 1e6 s before `from`.
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ firstSeenMicros: 1699000000000000000, durationNanos: 1e15 }),
      traces: [makeTrace()],
    });

    const wrapper = await mountComponent();
    await expandTurn(wrapper);

    const range = [1698999999999999, 1700000000000001, [], expect.any(AbortSignal)];
    const turn = expect.objectContaining({ traceId: "trace-xyz" });
    expect(mockFetchSessionOutline).toHaveBeenCalledWith("test-stream", [turn], ...range);
    expect(mockFetchTurnSpans).toHaveBeenCalledWith("test-stream", turn, ...range);
  });

  it("loads older turns on demand and fetches only their spans", async () => {
    const newer = makeTrace({ traceId: "t-new", startTimeMicros: 1700000002000000000 });
    const older = makeTrace({ traceId: "t-old", startTimeMicros: 1700000001000000000 });
    mockFetchSession.mockResolvedValueOnce({
      detail: makeDetail({ turns: 2 }),
      traces: [newer],
      hasOlder: true,
    });
    mockFetchSession.mockResolvedValueOnce({
      detail: makeDetail({ turns: 2 }),
      traces: [older, newer],
      hasOlder: false,
    });

    const wrapper = await mountComponent();
    // Counts say they cover the loaded turn, not the whole session.
    expect(wrapper.find("[data-test='session-detail-kpi-errors']").text()).toContain(
      "traces.sessionDetail.kpiSub.errorsNoneLoaded",
    );
    await wrapper.find("[data-test='session-load-older-turns-btn']").trigger("click");
    await flushPromises();

    expect(mockFetchSession).toHaveBeenLastCalledWith(
      "test-stream",
      "sess-abc",
      1700000000000000,
      1700001000000000,
      [newer],
    );
    expect(wrapper.find(turnRowSelector("t-old")).exists()).toBe(true);
    expect(mockFetchSessionOutline).toHaveBeenCalledTimes(2);
    expect(mockFetchSessionOutline.mock.calls[1][1]).toEqual([older]);
    // Every turn is loaded: the notice and the control are gone.
    expect(wrapper.find("[data-test='session-older-turns-banner']").exists()).toBe(false);
    expect(wrapper.find("[data-test='session-detail-kpi-errors']").text()).toContain(
      "traces.sessionDetail.kpiSub.errorsNone",
    );
    expect(wrapper.find("[data-test='session-detail-kpi-errors']").text()).not.toContain(
      "errorsNoneLoaded",
    );
  });

  it("tells the Pretty thread that older turns bring back that the find bar can be open", async () => {
    const newer = makeTrace({ traceId: "t-new", startTimeMicros: 1700000002000000000 });
    const older = makeTrace({ traceId: "t-old", startTimeMicros: 1700000001000000000 });
    const detail = makeDetail({ turns: 2 });
    mockFetchSession.mockResolvedValueOnce({ detail, traces: [newer], hasOlder: true });
    mockFetchSession.mockResolvedValueOnce({ detail, traces: [older, newer], hasOlder: false });
    const wrapper = await mountComponent();
    const setViewMode = async (mode: string) => {
      (wrapper.vm as unknown as { setViewMode: (m: string) => void }).setViewMode(mode);
      await flushPromises();
    };
    const thread = () => wrapper.findComponent({ name: "ThreadView" });
    await setViewMode("pretty");
    const first = thread().vm;
    first.$emit("update:findOpened", true);
    await wrapper.find("[data-test='session-load-older-turns-btn']").trigger("click");
    await flushPromises();
    expect(thread().vm).not.toBe(first);
    expect(thread().props("findOpened")).toBe(true);

    await setViewMode("collapsed");
    await setViewMode("pretty");
    expect(thread().props("findOpened")).toBe(false);
  });

  it("drops an in-flight older page once a refresh starts", async () => {
    const newer = makeTrace({ traceId: "t-new", startTimeMicros: 1700000002000000000 });
    const older = makeTrace({ traceId: "t-old", startTimeMicros: 1700000001000000000 });
    const firstPage = { detail: makeDetail({ turns: 2 }), traces: [newer], hasOlder: true };
    mockFetchSession.mockResolvedValueOnce(firstPage);
    const wrapper = await mountComponent();

    let resolveOlder!: (v: unknown) => void;
    mockFetchSession.mockReturnValueOnce(new Promise((r) => (resolveOlder = r)));
    await wrapper.find("[data-test='session-load-older-turns-btn']").trigger("click");
    mockFetchSession.mockResolvedValueOnce(firstPage);
    await wrapper.find('[data-test="session-detail-refresh-btn"]').trigger("click");
    await flushPromises();

    resolveOlder({ detail: makeDetail({ turns: 2 }), traces: [older, newer], hasOlder: false });
    await flushPromises();
    expect(wrapper.find(turnRowSelector("t-old")).exists()).toBe(false);
    const loadOlder = wrapper.find("[data-test='session-load-older-turns-btn']");
    expect(loadOlder.exists()).toBe(true);
    expect(loadOlder.attributes("disabled")).toBeUndefined();
  });

  it("keeps each turn's session number when older turns load", async () => {
    const t1 = makeTrace({ traceId: "t1", startTimeMicros: 1700000001000000000 });
    const t2 = makeTrace({ traceId: "t2", startTimeMicros: 1700000002000000000 });
    const t3 = makeTrace({ traceId: "t3", startTimeMicros: 1700000003000000000 });
    mockFetchSession.mockResolvedValueOnce({
      detail: makeDetail({ turns: 3 }),
      traces: [t3],
      hasOlder: true,
    });
    mockFetchSession.mockResolvedValueOnce({
      detail: makeDetail({ turns: 3 }),
      traces: [t1, t2, t3],
      hasOlder: false,
    });

    const wrapper = await mountComponent();
    // Only the newest turn is loaded: it is turn 3 of 3, not turn 1.
    expect(wrapper.find(turnRowSelector("t3")).attributes("id")).toBe("turn-3");
    expect(wrapper.findComponent({ name: "SessionRibbon" }).props("turnOffset")).toBe(2);

    await wrapper.find("[data-test='session-load-older-turns-btn']").trigger("click");
    await flushPromises();

    expect(wrapper.find(turnRowSelector("t3")).attributes("id")).toBe("turn-3");
    expect(wrapper.find(turnRowSelector("t1")).attributes("id")).toBe("turn-1");
    const ribbon = wrapper.findComponent({ name: "SessionRibbon" });
    expect(ribbon.props("turnOffset")).toBe(0);
    // A jump by session turn number opens that turn.
    ribbon.vm.$emit("jump", 2);
    await flushPromises();
    expect(wrapper.find(turnBodySelector("t2")).exists()).toBe(true);
    expect(wrapper.find(turnBodySelector("t3")).exists()).toBe(false);
  });

  // The server applies the Rust regex, so a pattern browser RegExp rejects like `(?s)` still works.
  it("hides the agent's harness text in the turn title and body", async () => {
    const message = "<env>\nos: linux\n</env>\nFix the login bug";
    const patterns = ["regex (?s)<env>.*?</env>"];
    mockMappingGet.mockResolvedValue({ harness_patterns: [{ agent: "omp", patterns }] });
    mockStripHarness.mockImplementation(async (_org: string, _p: string[], texts: string[]) =>
      texts.map((text) =>
        text === message
          ? { text: "Fix the login bug", hidden: 1, only: null }
          : { text, hidden: 0, only: null },
      ),
    );
    mockFetchSession.mockResolvedValue({
      detail: makeDetail(),
      traces: [makeTrace({ turnUserMessage: message, agentName: "omp" })],
    });
    mockServerSpans.mockResolvedValue([
      makeSpan({ gen_ai_input_messages: JSON.stringify([{ role: "user", content: message }]) }),
    ]);

    const wrapper = await mountComponent();
    expect(mockStripHarness).toHaveBeenCalledWith("test-org", patterns, [message]);
    const header = wrapper.find(turnHeaderSelector());
    expect(header.text()).toContain("Fix the login bug");
    expect(header.text()).not.toContain("os: linux");

    await header.trigger("click");
    await flushPromises();
    const body = wrapper.find(turnBodySelector());
    expect(body.text()).toContain("Fix the login bug");
    expect(body.text()).not.toContain("os: linux");
    const hidden = wrapper.find('[data-test="session-turn-harness-trace-xyz"]');
    expect(hidden.text()).toContain('readableSessions.hidden{"n":1}');
    // The ribbon's hover card hides it too.
    const ribbon = wrapper.findComponent({ name: "SessionRibbon" });
    const [turn] = ribbon.props("traces");
    expect(ribbon.props("userText")(turn)).toBe("Fix the login bug");

    // Show puts the text back for that turn.
    await hidden.trigger("click");
    expect(wrapper.find(turnBodySelector()).text()).toContain("os: linux");
    expect(ribbon.props("userText")(turn)).toBeUndefined();
  });

  it("picks the harness patterns of the first turn's agent", async () => {
    mockMappingGet.mockResolvedValue({
      harness_patterns: [{ agent: "task", patterns: ["<env>"] }],
    });
    mockStripHarness.mockResolvedValue([]);
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ turns: 2 }),
      traces: [
        makeTrace({ traceId: "t1", turnUserMessage: "<env>a</env>", agentName: "omp" }),
        makeTrace({
          traceId: "t2",
          startTimeMicros: 1700000002000000000,
          turnUserMessage: "<env>b</env>",
          agentName: "task",
        }),
      ],
    });
    mockServerSpans.mockResolvedValue([]);

    await mountComponent();
    expect(mockStripHarness).not.toHaveBeenCalled();
  });

  it("shows the full message when the server cannot hide harness text", async () => {
    const message = "<env>x</env>\nFix the login bug";
    mockMappingGet.mockResolvedValue({
      harness_patterns: [{ agent: "omp", patterns: ["regex (?s)<env>.*?</env>"] }],
    });
    mockStripHarness.mockRejectedValue(new Error("network"));
    mockFetchSession.mockResolvedValue({
      detail: makeDetail(),
      traces: [makeTrace({ turnUserMessage: message, agentName: "omp" })],
    });
    mockServerSpans.mockResolvedValue([]);

    const wrapper = await mountComponent();
    expect(wrapper.find(turnHeaderSelector()).text()).toContain("<env>x</env>");
  });

  it("uses the full trace ID in the row test hook", async () => {
    const traceId = "abcdef1234567890abcdef1234567890";
    mockFetchSession.mockResolvedValue({
      detail: makeDetail(),
      traces: [makeTrace({ traceId })],
    });

    const wrapper = await mountComponent();
    expect(wrapper.find(turnRowSelector(traceId)).exists()).toBe(true);
  });

  it("turn row uses critical surface tint for error traces", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail(),
      traces: [makeTrace({ traceId: "err-trace", status: "error" })],
    });

    const wrapper = await mountComponent();
    const row = wrapper.find(turnRowSelector("err-trace"));
    expect(row.classes()).toContain("bg-surface-tint-error");
  });

  it("turn row uses default surface for ok traces", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail(),
      traces: [makeTrace({ traceId: "ok-trace", status: "ok" })],
    });

    const wrapper = await mountComponent();
    const row = wrapper.find(turnRowSelector("ok-trace"));
    expect(row.classes()).toContain("bg-surface-base");
  });

  it("status badge in turn header uses critical class for error traces", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail(),
      traces: [makeTrace({ status: "error" })],
    });

    const wrapper = await mountComponent();
    const header = wrapper.find(turnHeaderSelector());
    // Look for the status badge span within the header
    const badgeSpan = header
      .findAll("span")
      .find((s) => s.classes().join("").includes("text-error-500"));
    expect(badgeSpan).toBeTruthy();
  });

  it("status badge in turn header uses healthy class for ok traces", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail(),
      traces: [makeTrace({ status: "ok" })],
    });

    const wrapper = await mountComponent();
    const header = wrapper.find(turnHeaderSelector());
    const badgeSpan = header
      .findAll("span")
      .find((s) => s.classes().join("").includes("text-text-secondary"));
    expect(badgeSpan).toBeTruthy();
  });

  it("token metric column shows total tokens", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail(),
      traces: [makeTrace({ inputTokens: 50, outputTokens: 100, tokens: 150 })],
    });

    const wrapper = await mountComponent();
    const header = wrapper.find(turnHeaderSelector());
    expect(header.text()).toContain("150");
  });
});

/** The signal is every read's last argument. */
function lastRead(read: ReturnType<typeof vi.fn>): { signal: AbortSignal } {
  return { signal: read.mock.lastCall!.at(-1) as AbortSignal };
}

async function expandTurn(wrapper: any, traceId = "trace-xyz") {
  const header = wrapper.find(turnHeaderSelector(traceId));
  expect(header.exists()).toBe(true);
  await header.trigger("click");
  await flushPromises();
}

describe("SessionDetails — turn expand/collapse", () => {
  it("shows skeleton while turn detail is loading", async () => {
    let resolveSpans: (val: any[]) => void = () => {};
    mockServerSpans.mockReturnValue(
      new Promise((res) => {
        resolveSpans = res;
      }),
    );

    const wrapper = await mountComponent();

    // Click the turn header to expand
    await expandTurn(wrapper);
    await wrapper.vm.$nextTick();

    // While loading, skeleton should be shown (turn-body with loading state)
    const turnBody = wrapper.find(turnBodySelector());
    expect(turnBody.exists()).toBe(true);
    const skeletons = wrapper.findAll(".o-skeleton-stub");
    expect(skeletons.length).toBeGreaterThan(0);

    // Clean up
    resolveSpans([makeSpan()]);
    await flushPromises();
  });

  it("shows user and assistant message blocks after turn detail loads", async () => {
    const wrapper = await mountComponent();

    // Click the turn header to expand
    await expandTurn(wrapper);

    const body = wrapper.find(turnBodySelector());
    expect(body.exists()).toBe(true);
    const text = body.text();
    expect(text).toContain("traces.sessionDetail.roles.user");
    expect(text).toContain("traces.sessionDetail.roles.assistant");
  });

  it("shows user message content when expanded", async () => {
    const wrapper = await mountComponent();
    await expandTurn(wrapper);

    expect(wrapper.text()).toContain("Hello");
  });

  it("shows assistant message content when expanded", async () => {
    const wrapper = await mountComponent();
    await expandTurn(wrapper);

    expect(wrapper.text()).toContain("Hi there");
  });

  it("preserves placeholders and Markdown in the assistant turn detail", async () => {
    mockServerSpans.mockResolvedValue([
      makeSpan({
        gen_ai_output_messages: JSON.stringify([
          { role: "assistant", content: "**Email**: <PERSON_1>" },
        ]),
      }),
    ]);
    const wrapper = await mountComponent();
    await expandTurn(wrapper);
    const reply = wrapper.get(`${turnBodySelector()} .markdown-body`);
    expect(reply.text()).toContain("<PERSON_1>");
    expect(reply.get("strong").text()).toBe("Email");
  });

  it("collapses turn body when header is clicked again", async () => {
    const wrapper = await mountComponent();
    const header = wrapper.find(turnHeaderSelector());

    // Expand
    await header.trigger("click");
    await flushPromises();
    expect(wrapper.find(turnBodySelector()).exists()).toBe(true);

    // Collapse
    await header.trigger("click");
    await wrapper.vm.$nextTick();
    expect(wrapper.find(turnBodySelector()).exists()).toBe(false);
  });
});

describe("SessionDetails — session span derived counts", () => {
  it("shows LLM and tool call counts from session spans", async () => {
    mockServerSpans.mockResolvedValue([
      makeSpan({ span_id: "llm-1" }),
      makeSpan({ span_id: "tool-1", gen_ai_operation_name: "execute_tool" }),
      makeSpan({ span_id: "tool-2", gen_ai_operation_name: "execute_tool" }),
    ]);

    const wrapper = await mountComponent();
    await expandTurn(wrapper);

    const body = wrapper.find(turnBodySelector());
    expect(body.text()).toContain("1 traces.sessionDetail.stats.llmCalls");
    expect(body.text()).toContain("2 traces.sessionDetail.stats.toolCalls");
  });

  it("omits span counts when no session spans are available for the turn", async () => {
    mockServerSpans.mockResolvedValue([]);

    const wrapper = await mountComponent();
    await expandTurn(wrapper);

    const body = wrapper.find(turnBodySelector());
    expect(body.text()).not.toContain("traces.sessionDetail.stats.llmCalls");
    expect(body.text()).not.toContain("traces.sessionDetail.stats.toolCalls");
  });

  it("counts tool calls found only in the LLM output, with no tool span", async () => {
    const toolCallOutput = (id: string) =>
      JSON.stringify([
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id, type: "function", function: { name: "grep", arguments: "{}" } }],
        },
      ]);
    mockServerSpans.mockResolvedValue([
      makeSpan({ span_id: "llm-1", gen_ai_output_messages: toolCallOutput("c1") }),
    ]);

    const wrapper = await mountComponent();
    await expandTurn(wrapper);

    const calls = wrapper.findComponent({ name: "ThreadToolCalls" }).props("toolCalls");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ gen_ai_tool_name: "grep", synthetic: true });
    expect(wrapper.find(turnBodySelector()).text()).toContain(
      "1 traces.sessionDetail.stats.toolCalls",
    );
    const rail = wrapper.find("[data-test='session-rail']").text();
    expect(rail).toContain("grep");
    expect(rail).not.toContain("traces.sessionDetail.rail.noTools");
  });

  it("decodes a long output once for the turn card and its tool calls, also after a recompute", async () => {
    const output = JSON.stringify([
      {
        role: "assistant",
        content: "x".repeat(34_000),
        tool_calls: [{ id: "c1", function: { name: "grep", arguments: "{}" } }],
      },
    ]);
    mockServerSpans.mockResolvedValue([
      makeSpan({ span_id: "llm-1", gen_ai_output_messages: output }),
    ]);
    const parse = vi.spyOn(JSON, "parse");
    const wrapper = await mountComponent();
    await expandTurn(wrapper);
    const state = (wrapper.vm as any).$.setupState;
    state.sessionSpans = [...state.sessionSpans];
    await flushPromises();

    expect(wrapper.find(turnBodySelector()).text()).toContain(
      "1 traces.sessionDetail.stats.toolCalls",
    );
    expect(parse.mock.calls.filter(([text]) => text === output)).toHaveLength(1);
    parse.mockRestore();
  });

  it("does not double-count a payload tool call that has its own tool span", async () => {
    mockServerSpans.mockResolvedValue([
      makeSpan({
        span_id: "llm-1",
        gen_ai_output_messages: JSON.stringify([
          {
            role: "assistant",
            tool_calls: [{ id: "c1", function: { name: "grep", arguments: "{}" } }],
          },
        ]),
      }),
      makeSpan({
        span_id: "tool-1",
        gen_ai_operation_name: "execute_tool",
        gen_ai_tool_name: "grep",
        gen_ai_tool_call_id: "c1",
      }),
    ]);

    const wrapper = await mountComponent();
    await expandTurn(wrapper);

    const calls = wrapper.findComponent({ name: "ThreadToolCalls" }).props("toolCalls");
    expect(calls.map((c: { span_id: string }) => c.span_id)).toEqual(["tool-1"]);
  });
});

describe("SessionDetails — span fetch failure", () => {
  it("shows an error with Retry on the turn and in Tool Hotspots, not 'not captured'", async () => {
    mockServerSpans.mockRejectedValue(new Error("500"));

    const wrapper = await mountComponent();
    await expandTurn(wrapper);

    const body = wrapper.find(turnBodySelector());
    expect(body.text()).toContain("traces.sessionDetail.spansFailed");
    expect(body.text()).not.toContain("traces.sessionDetail.noUserMessage");
    const caption = wrapper.find("[data-test='session-tool-hotspots-failed']");
    expect(caption.text()).toContain('traces.sessionDetail.rail.toolsFailed{"n":1}');
    expect(wrapper.text()).not.toContain("traces.sessionDetail.rail.noTools");

    mockServerSpans.mockResolvedValue([makeSpan()]);
    const turnState = wrapper.find("[data-test='session-turn-spans-error-trace-xyz']");
    expect(turnState.classes()).toContain("o2-empty-state");
    await turnState
      .find("[data-test='o2-empty-state-action-turn-spans-retry-trace-xyz']")
      .trigger("click");
    await flushPromises();

    expect(wrapper.find(turnBodySelector()).text()).toContain("Hello");
    expect(wrapper.find("[data-test='session-turn-spans-error-trace-xyz']").exists()).toBe(false);

    await wrapper.find("[data-test='session-tool-hotspots-failed'] button").trigger("click");
    await flushPromises();
    expect(wrapper.find("[data-test='session-tool-hotspots-failed']").exists()).toBe(false);
  });

  it("marks only the older turns whose span fetch failed after Load Older Turns", async () => {
    const newer = makeTrace({ traceId: "t-new", startTimeMicros: 1700000002000000000 });
    const older = makeTrace({ traceId: "t-old", startTimeMicros: 1700000001000000000 });
    mockFetchSession.mockResolvedValueOnce({
      detail: makeDetail({ turns: 2 }),
      traces: [newer],
      hasOlder: true,
    });
    mockFetchSession.mockResolvedValueOnce({
      detail: makeDetail({ turns: 2 }),
      traces: [older, newer],
      hasOlder: false,
    });
    mockServerSpans.mockResolvedValue([makeSpan({ trace_id: "t-new" })]);
    mockFetchTurnSpans.mockImplementation((_stream, turn) =>
      turn.traceId === "t-old" ? Promise.reject(new Error("500")) : spansOf([turn]),
    );

    const wrapper = await mountComponent();
    await wrapper.find("[data-test='session-load-older-turns-btn']").trigger("click");
    await flushPromises();
    await expandTurn(wrapper, "t-new");
    await expandTurn(wrapper, "t-old");

    expect(wrapper.find("[data-test='session-turn-spans-error-t-old']").exists()).toBe(true);
    expect(wrapper.find("[data-test='session-turn-spans-error-t-new']").exists()).toBe(false);
    expect(wrapper.find(turnBodySelector("t-new")).text()).toContain("Hello");
  });
});

it("keeps the turns whose spans loaded when only some span queries fail", async () => {
  const a = makeTrace({ traceId: "t-a", startTimeMicros: 1700000001000000000 });
  const b = makeTrace({ traceId: "t-b", startTimeMicros: 1700000002000000000 });
  mockFetchSession.mockResolvedValueOnce({
    detail: makeDetail({ turns: 2 }),
    traces: [a, b],
    hasOlder: false,
  });
  mockServerSpans.mockRejectedValue(
    new PartialSpansError([makeSpan({ trace_id: "t-b" })], ["t-a"]),
  );

  const wrapper = await mountComponent();
  await expandTurn(wrapper, "t-a");
  await expandTurn(wrapper, "t-b");

  expect(wrapper.find("[data-test='session-turn-spans-error-t-a']").exists()).toBe(true);
  expect(wrapper.find("[data-test='session-turn-spans-error-t-b']").exists()).toBe(false);
  expect(wrapper.find(turnBodySelector("t-b")).text()).toContain("Hello");
  expect(wrapper.find("[data-test='session-tool-hotspots-failed']").text()).toContain(
    'traces.sessionDetail.rail.toolsFailed{"n":1}',
  );
});

describe("SessionDetails — Pretty view without spans", () => {
  const showPretty = async (wrapper: VueWrapper) => {
    (wrapper.vm as unknown as { setViewMode: (m: string) => void }).setViewMode("pretty");
    await flushPromises();
  };

  it("lists the turns from the session data when no span of them loaded", async () => {
    mockServerSpans.mockResolvedValue([]);
    const wrapper = await mountComponent();
    await showPretty(wrapper);
    const turn = wrapper.find("[data-test='session-pretty-turn-trace-xyz']");
    expect(turn.text()).toContain("traces.sessionDetail.noMessagesCaptured");
    expect(wrapper.text()).not.toContain("traces.threadView.noSpansLoaded");
  });

  it("says the turn could not load, with Retry, when its span fetch failed", async () => {
    mockServerSpans.mockRejectedValue(new Error("500"));
    const wrapper = await mountComponent();
    await showPretty(wrapper);
    expect(wrapper.find("[data-test='session-pretty-turn-trace-xyz']").text()).toContain(
      "traces.sessionDetail.turnLoadFailed",
    );
    expect(
      wrapper.find("[data-test='o2-empty-state-action-pretty-turn-retry-trace-xyz']").exists(),
    ).toBe(true);
  });
});

describe("SessionDetails — navigation", () => {
  it("opens a turn's trace beside the session, and a clicked span's trace on that span", async () => {
    const wrapper = await mountComponent();
    await expandTurn(wrapper);
    const drawer = () => wrapper.findComponent({ name: "AiTraceDrawer" });

    await wrapper.find('[data-test="session-turn-view-trace-trace-xyz"]').trigger("click");
    expect(drawer().props("open")).toBe(true);
    expect(drawer().props("trace")).toMatchObject({ traceId: "trace-xyz", stream: "test-stream" });
    expect(drawer().props("trace")).not.toHaveProperty("spanId");

    wrapper
      .findComponent({ name: "ThreadToolCalls" })
      .vm.$emit("spanSelected", "span-1", "trace-xyz");
    await flushPromises();
    expect(drawer().props("trace")).toMatchObject({ traceId: "trace-xyz", spanId: "span-1" });
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("back button returns to the traces sessions tab when there's no history to pop", async () => {
    const wrapper = await mountComponent();

    await wrapper.find("[data-test='session-detail-back-btn']").trigger("click");

    expect(mockRouterPush).toHaveBeenCalled();
    const pushArg = mockRouterPush.mock.calls[0][0];
    expect(pushArg.name).toBe("traces");
    expect(pushArg.query.tab).toBe("sessions");
  });

  it("uses real browser back when history allows it, so the list's own filters round-trip", async () => {
    window.history.pushState({ back: "/previous" }, "", "/previous-fake-url");
    const wrapper = await mountComponent();

    await wrapper.find("[data-test='session-detail-back-btn']").trigger("click");

    expect(mockRouterBack).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("falls back to a manual push to the AI sessions list when opened without history", async () => {
    mockRouteName = "aiSessionDetails";
    const wrapper = await mountComponent();

    await wrapper.find("[data-test='session-detail-back-btn']").trigger("click");

    expect(mockRouterBack).not.toHaveBeenCalled();
    expect(mockRouterPush).toHaveBeenCalled();
    const pushArg = mockRouterPush.mock.calls[0][0];
    expect(pushArg.name).toBe("aiSessions");
  });

  it("shows turn times in the org time zone", async () => {
    mockTimezone = "Asia/Kolkata";
    const wrapper = await mountComponent();

    const vm = wrapper.vm as unknown as { formatTime: (nanos: number) => string };
    expect(vm.formatTime(1700000001000000000)).toBe("03:43:21");
  });

  it("labels the back button with the AI sessions key, not the RUM one", async () => {
    const wrapper = await mountComponent();

    expect(
      wrapper.find("[data-test='session-detail-back-btn']").attributes("aria-label"),
    ).toContain("aiObservability.nav.sessions");
  });
});

describe("SessionDetails — Evaluate lock by edition", () => {
  const originalIsEnterprise = config.isEnterprise;
  const evaluateStubs = { ...globalStubs, TraceAnnotateMenu: { template: "<div />" } };
  // The license lock reads the injected store: the spec's vuex mock cannot reach its preloaded module.
  const mountLocked = async () => {
    const { createStore } = await vi.importActual<typeof import("vuex")>("vuex");
    const lockedLicense = createStore({
      state: { zoConfig: { features: { ai_observability: "locked" } } },
    });
    return mount(SessionDetails, { global: { stubs: evaluateStubs, plugins: [lockedLicense] } });
  };

  afterEach(() => {
    (config as any).isEnterprise = originalIsEnterprise;
  });

  it("shows the locked Evaluate button on Enterprise when the license locks AI Observability", async () => {
    (config as any).isEnterprise = "true";
    const wrapper = await mountLocked();
    await flushPromises();
    await flushPromises();
    expect(wrapper.find('[data-test="session-detail-evaluate-btn"]').exists()).toBe(true);
  });

  it("omits the locked Evaluate button on an OSS build whose backend reports the license locked", async () => {
    (config as any).isEnterprise = "false";
    const wrapper = await mountLocked();
    await flushPromises();
    await flushPromises();
    expect(wrapper.find('[data-test="session-detail-evaluate-btn"]').exists()).toBe(false);
  });
});

describe("SessionDetails — Annotate by edition", () => {
  const originalIsEnterprise = config.isEnterprise;
  const annotateStubs = {
    ...globalStubs,
    TraceAnnotateMenu: { template: "<div />" },
  };

  afterEach(() => {
    (config as any).isEnterprise = originalIsEnterprise;
  });

  it("omits Annotate on OSS", async () => {
    (config as any).isEnterprise = "false";
    const wrapper = mount(SessionDetails, { global: { stubs: annotateStubs } });
    await flushPromises();
    await flushPromises();
    expect(wrapper.find('[data-test="session-detail-annotate-btn"]').exists()).toBe(false);
  });

  it("offers Annotate on Enterprise", async () => {
    (config as any).isEnterprise = "true";
    const wrapper = mount(SessionDetails, { global: { stubs: annotateStubs } });
    await flushPromises();
    await flushPromises();
    expect(wrapper.find('[data-test="session-detail-annotate-btn"]').exists()).toBe(true);
  });
});

describe("SessionDetails — failed calls", () => {
  const failed = (spanId: string, extra: Record<string, unknown> = {}) => ({
    traceId: "trace-xyz",
    spanId,
    parentSpanId: "root",
    isRoot: false,
    toolName: "",
    operationName: spanId,
    operation: "execute_tool",
    errorText: "",
    endTime: 0,
    ...extra,
  });

  it("lists an answered turn's failed calls in its row, naming a tool-less child by its tool", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ failedCalls: 3 }),
      traces: [makeTrace({ failedCalls: 3, errorSpans: 3 }), makeTrace({ traceId: "clean" })],
    });
    mockServerSpans.mockResolvedValue([
      makeSpan({
        span_id: "cc-tool",
        gen_ai_operation_name: "execute_tool",
        gen_ai_tool_name: "Bash",
      }),
    ]);
    mockFetchTurnFailedSpans.mockResolvedValue([
      failed("bash-1", {
        toolName: "bash",
        errorText: "Tests  1 failed | 37 passed (38) · exit 1",
      }),
      failed("exec", { parentSpanId: "cc-tool", operation: "", errorText: "ENOENT: no such file" }),
      failed("read-1", { toolName: "read" }),
    ]);

    const wrapper = await mountComponent();

    // Only turns that failed or have failed calls are read.
    expect(
      mockFetchTurnFailedSpans.mock.calls[0][1].map((tr: { traceId: string }) => tr.traceId),
    ).toEqual(["trace-xyz"]);
    const row = wrapper.find(turnRowSelector());
    expect(row.classes()).toContain("bg-surface-base");
    const strip = wrapper.get('[data-test="session-turn-failed-calls-trace-xyz"]');
    const lines = strip.findAll("li").map((li) => li.findAll("span").map((c) => c.text()));
    expect(lines).toEqual([
      ["", "bash", "Tests  1 failed | 37 passed (38) · exit 1"],
      ["", "Bash", "ENOENT: no such file"],
      [],
    ]);
    expect(strip.get('[data-test="failed-calls-more"]').text()).toBe(
      'traces.sessionDetail.moreFailedCalls{"n":1}',
    );
  });

  it("says why a failed turn failed and keeps its other failed calls in the strip", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ failedCalls: 1, status: "error" }),
      traces: [makeTrace({ status: "error", lastCallFailed: true, failedCalls: 1, errorSpans: 2 })],
    });
    mockFetchTurnFailedSpans.mockResolvedValue([
      failed("grep", { toolName: "grep", errorText: "No such file or directory", endTime: 10 }),
      failed("chat", {
        operation: "chat",
        operationName: "chat claude-opus-5-5",
        errorText: "529 Overloaded",
        endTime: 20,
      }),
    ]);

    const wrapper = await mountComponent();

    const header = wrapper.get(turnHeaderSelector());
    expect(header.text()).toContain(
      'traces.sessionDetail.turnFailedBy{"name":"chat claude-opus-5-5","error":"529 Overloaded"}',
    );
    const strip = wrapper.get('[data-test="session-turn-failed-calls-trace-xyz"]');
    expect(strip.findAll("li").map((li) => li.findAll("span").map((c) => c.text()))).toEqual([
      ["", "grep", "No such file or directory"],
    ]);
  });

  it("keeps the failed calls of two turns apart when their spans share an id", async () => {
    const turns = ["t-a", "t-b"];
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ failedCalls: 2 }),
      traces: turns.map((traceId) => makeTrace({ traceId, failedCalls: 1, errorSpans: 1 })),
    });
    mockServerSpans.mockResolvedValue(
      turns.map((traceId) =>
        makeSpan({
          trace_id: traceId,
          span_id: "parent",
          gen_ai_operation_name: "execute_tool",
          gen_ai_tool_name: `tool of ${traceId}`,
        }),
      ),
    );
    mockFetchTurnFailedSpans.mockResolvedValue(
      turns.map((traceId) =>
        failed("child", { traceId, parentSpanId: "parent", errorText: `error of ${traceId}` }),
      ),
    );

    const wrapper = await mountComponent();
    for (const traceId of turns) {
      const strip = wrapper.get(`[data-test="session-turn-failed-calls-${traceId}"]`);
      expect(strip.text()).toContain(`tool of ${traceId}`);
      expect(strip.text()).toContain(`error of ${traceId}`);
      await wrapper.get(turnHeaderSelector(traceId)).trigger("click");
      await flushPromises();
      const calls = wrapper
        .get(turnBodySelector(traceId))
        .findComponent({ name: "ThreadToolCalls" });
      expect([...calls.props("errorTexts")]).toEqual([["child", `error of ${traceId}`]]);
    }
  });

  it("ends the read of failed calls on Cancel, and reads them on the next load", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ failedCalls: 1 }),
      traces: [makeTrace({ failedCalls: 1, errorSpans: 1 })],
    });
    let answerLate!: (rows: unknown[]) => void;
    mockFetchTurnFailedSpans.mockReturnValueOnce(
      new Promise((resolve) => {
        answerLate = resolve;
      }),
    );
    const wrapper = await mountComponent();
    const strip = () => wrapper.find('[data-test="session-turn-failed-calls-trace-xyz"]');
    const signal = mockFetchTurnFailedSpans.mock.calls[0][5] as AbortSignal;
    expect(signal.aborted).toBe(false);

    const button = wrapper.get('[data-test="session-detail-refresh-btn"]');
    expect(button.text()).toBe("common.cancel");
    await button.trigger("click");
    expect(signal.aborted).toBe(true);
    answerLate([failed("late")]);
    await flushPromises();
    expect(strip().exists()).toBe(false);

    mockFetchTurnFailedSpans.mockResolvedValue([failed("read", { toolName: "read" })]);
    await wrapper.get('[data-test="session-detail-refresh-btn"]').trigger("click");
    await flushPromises();
    await flushPromises();
    expect(strip().text()).toContain("read");
  });

  it("filters the conversation to turns with failed calls", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ failedCalls: 1 }),
      traces: [
        makeTrace({ traceId: "with-calls", failedCalls: 1 }),
        makeTrace({ traceId: "clean" }),
      ],
    });
    const wrapper = await mountComponent();
    const select = wrapper
      .findAllComponents(".o-select")
      .find((c) => c.props("label") === "traces.sessionDetail.filters.status")!;
    expect(select.props("options")).toContainEqual({
      label: "traces.sessionDetail.statusFailedCalls",
      value: "failed_calls",
    });
    select.vm.$emit("update:modelValue", "failed_calls");
    await flushPromises();
    expect(wrapper.find(turnRowSelector("with-calls")).exists()).toBe(true);
    expect(wrapper.find(turnRowSelector("clean")).exists()).toBe(false);
  });
});

describe("SessionDetails — failed calls after a failed schema read", () => {
  it("reads the schema again on the next load instead of keeping the failure", async () => {
    mockFetchSession.mockResolvedValue({
      detail: makeDetail({ failedCalls: 1 }),
      traces: [makeTrace({ failedCalls: 1 })],
    });
    mockGetStream.mockRejectedValueOnce(new Error("schema 503"));
    const wrapper = await mountComponent();
    expect(mockFetchTurnFailedSpans).not.toHaveBeenCalled();

    await wrapper.get('[data-test="session-detail-refresh-btn"]').trigger("click");
    await flushPromises();
    await flushPromises();

    expect(mockGetStream).toHaveBeenCalledTimes(2);
    const columns = mockFetchTurnFailedSpans.mock.calls[0][4] as Set<string>;
    expect([...columns]).toEqual(["status_message"]);
  });
});
