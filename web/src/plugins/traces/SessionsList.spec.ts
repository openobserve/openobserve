// Copyright 2026 OpenObserve Inc.
//
// @vitest-environment jsdom

// ---------------------------------------------------------------------------
// vi.mock() calls MUST be hoisted above imports.
// ---------------------------------------------------------------------------

import { ref } from "vue";
import type * as Vuex from "vuex";

// Reactive state that tests can mutate to drive component rendering
const mockSessions = ref<any[]>([]);
const mockTotal = ref(0);
const mockHasMore = ref(false);
const mockLoading = ref(false);
const mockError = ref<string | null>(null);
const mockHasLoadedOnce = ref(false);
// These refs are module-scoped in useSessions (survive remount) — the
// component reads/mutates them directly, so the mock must supply real refs.
const mockLastRunAt = ref<number | null>(null);
const mockLoadedOrg = ref<string | null>(null);
const mockLoadedStartTime = ref(1000);
const mockLoadedEndTime = ref(2000);
const mockLoadedRangeKey = ref<string | null>("absolute:1000-2000");
const mockLoadedStream = ref("test-stream");
const mockLoadedAgentFilter = ref("");
const mockCurrentPage = ref(1);
const mockRowsPerPage = ref(20);
const mockSortBy = ref("end_time");
const mockSortOrder = ref<"asc" | "desc">("desc");
const mockSearchFilter = ref("");
const mockAgents = ref<any[]>([]);
const mockAgentsLoaded = ref(false);
const mockAgentsError = ref<"forbidden" | "failed" | null>(null);
const mockAgentsOrg = ref<string | null>(null);
const mockAgentsWindow = ref("");
const mockFetchPage = vi.fn();
const mockCancelAll = vi.fn();
const mockListAgents = vi.fn();
const mockRouterPush = vi.fn();
const mockRouterReplace = vi.fn(() => Promise.resolve());
let mockRouteQuery: Record<string, any> = {};
let mockOrgId = "test-org";
let mockTimezone: string | undefined;

vi.mock("./composables/useSessions", () => ({
  useSessions: vi.fn(() => ({
    sessions: mockSessions,
    total: mockTotal,
    hasMore: mockHasMore,
    loading: mockLoading,
    error: mockError,
    hasLoadedOnce: mockHasLoadedOnce,
    lastRunAt: mockLastRunAt,
    loadedOrg: mockLoadedOrg,
    loadedStartTime: mockLoadedStartTime,
    loadedEndTime: mockLoadedEndTime,
    loadedRangeKey: mockLoadedRangeKey,
    loadedStream: mockLoadedStream,
    loadedAgentFilter: mockLoadedAgentFilter,
    currentPage: mockCurrentPage,
    rowsPerPage: mockRowsPerPage,
    searchFilter: mockSearchFilter,
    sortBy: mockSortBy,
    sortOrder: mockSortOrder,
    agents: mockAgents,
    agentsLoaded: mockAgentsLoaded,
    agentsError: mockAgentsError,
    agentsOrg: mockAgentsOrg,
    agentsWindow: mockAgentsWindow,
    fetchPage: mockFetchPage,
    keepScroll: vi.fn(),
    takeScroll: () => 0,
    cancelAll: mockCancelAll,
  })),
}));

const mockGetStreams = vi.fn();
vi.mock("@/composables/useStreams", () => ({
  default: vi.fn(() => ({
    getStreams: mockGetStreams,
    getStream: vi.fn(async () => ({ schema: [{ name: "user_id", type: "Utf8" }] })),
  })),
}));

// This file's default subject is Agent mode — enterprise-only — independent
// of whatever a developer's local .env happens to set. OSS-forced-stream
// behavior gets its own explicit tests further down, overriding this mock.
vi.mock("@/aws-exports", () => ({
  default: {
    isEnterprise: "true",
    isCloud: "false",
  },
}));

vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: {
    listAgents: (...args: any[]) => mockListAgents(...args),
  },
}));

vi.mock("vue-router", () => ({
  useRouter: vi.fn(() => ({
    push: mockRouterPush,
    replace: mockRouterReplace,
  })),
  useRoute: vi.fn(() => ({ name: "aiSessions", query: mockRouteQuery })),
}));

vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof Vuex>()),
  useStore: vi.fn(() => ({
    state: {
      selectedOrganization: { identifier: mockOrgId },
      timezone: mockTimezone,
    },
  })),
}));

// The component now renders sessions through the design-system OTable
// (props: `data`/`columns`/`loading`, emits `row-click`, cell slots receive
// `{ row }`). The mock mirrors just that contract.
vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: [
      "data",
      "columns",
      "loading",
      "rowKey",
      "virtualScroll",
      "overscan",
      "totalCount",
      "totalCountExact",
      "sorting",
      "sortBy",
      "sortOrder",
      "sortFieldMap",
    ],
    emits: ["row-click", "sort-change"],
    methods: { getScrollTop: () => 0 },
    // Mirrors the OTable contract the component relies on: a loading state, one
    // row per item, the `#empty` slot when there are no rows, and a footer that
    // surfaces the server-side total (the old count pill now lives here).
    template: `
      <div class="otable-mock">
        <div data-test="sessions-list-toolbar">
          <slot name="toolbar" />
        </div>
        <div v-if="loading" data-test="sessions-list-loading" class="otable-loading" />
        <template v-else>
          <div
            v-for="row in data"
            :key="row.sessionId"
            class="table-row"
            :data-session-id="row.sessionId"
            @click="$emit('row-click', row)"
          >
            <slot name="cell-sessionId" :row="row">{{ row.sessionId }}</slot>
            <slot name="cell-userId" :row="row" />
            <slot name="cell-firstUserMessage" :row="row" />
            <slot name="cell-lastSeenNanos" :row="row">{{ row.lastSeenNanos }}</slot>
            <slot name="cell-turns" :row="row">{{ row.turns }}</slot>
            <slot name="cell-durationNanos" :row="row">{{ row.durationNanos }}</slot>
            <span data-test="sessions-list-token-cell">
              <slot name="cell-tokens" :row="row">{{ row.inputTokens }} → {{ row.outputTokens }} = {{ row.tokens }}</slot>
            </span>
            <slot name="cell-cost" :row="row">{{ row.cost }}</slot>
            <slot name="cell-status" :row="row">{{ row.status }}</slot>
          </div>
          <div v-if="!data || data.length === 0" class="otable-empty">
            <slot name="empty" />
          </div>
        </template>
        <div data-test="sessions-list-footer" class="otable-footer">
          {{ totalCount }}
        </div>
      </div>
    `,
  },
}));

vi.mock("@/lib/forms/Select/OSelect.vue", () => ({
  default: {
    name: "OSelect",
    props: ["modelValue", "options", "label"],
    emits: ["update:model-value"],
    template: `
      <div class="o-select" :data-label="label">
        <button
          v-for="option in options"
          :key="option.value || option"
          type="button"
          class="o-select-option"
          @click="$emit('update:model-value', option.value ?? option)"
        >
          {{ option.label ?? option }}
        </button>
      </div>
    `,
  },
}));

vi.mock("@/lib/core/ToggleGroup/OToggleGroup.vue", () => ({
  default: {
    name: "OToggleGroup",
    props: ["modelValue"],
    emits: ["update:model-value"],
    template: `<div data-test="sessions-list-filter-mode" :data-value="modelValue"><slot /></div>`,
  },
}));

vi.mock("@/lib/core/ToggleGroup/OToggleGroupItem.vue", () => ({
  default: {
    name: "OToggleGroupItem",
    props: ["value"],
    template: `<button type="button" :data-test="'sessions-list-filter-mode-' + value"><slot /></button>`,
  },
}));

vi.mock("@/lib/core/Button/OButton.vue", () => ({
  default: {
    name: "OButton",
    props: ["variant", "size"],
    emits: ["click"],
    template: `<button class="o-button" @click="$emit('click')"><slot /></button>`,
  },
}));

vi.mock("./llmInsightsDashboard.utils", () => ({
  splitNumberWithUnit: vi.fn((n: number) => ({ value: n, unit: "" })),
  splitDuration: vi.fn((n: number) => ({ value: n, unit: "ns" })),
}));

// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import SessionsList from "./SessionsList.vue";
import { buildAgentSessionFilter } from "./llmAgentFilter";
import { sessionNavPosition } from "./composables/useSessionNavContext";
import { COL } from "@/lib/core/Table/OTable.types";
import AiScopeBar from "@/enterprise/components/AIObservability/AiScopeBar.vue";
import config from "@/aws-exports";
import { queryClient } from "@/composables/query/queryClient";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";

const defaultProps = {
  streamName: "test-stream",
  startTime: 1000,
  endTime: 2000,
};

function makeSession(overrides: Record<string, any> = {}) {
  return {
    sessionId: "sess-123",
    firstSeenNanos: 1700000000000000000,
    lastSeenNanos: 1700001000000000000,
    durationNanos: 1000000000,
    turns: 3,
    inputTokens: 100,
    outputTokens: 200,
    tokens: 300,
    cost: 0.0042,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputCost: 0,
    cacheCreationInputCost: 0,
    estimatedCostWithoutCache: 0,
    cacheReadSavings: 0,
    netCacheImpact: 0,
    errorCount: 0,
    status: "ok" as const,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mockSessions.value = [];
  mockTotal.value = 0;
  mockHasMore.value = false;
  mockLoading.value = false;
  mockError.value = null;
  mockHasLoadedOnce.value = false;
  mockLastRunAt.value = null;
  mockLoadedOrg.value = null;
  mockLoadedStartTime.value = 1000;
  mockLoadedEndTime.value = 2000;
  mockLoadedRangeKey.value = "absolute:1000-2000";
  mockLoadedStream.value = "test-stream";
  mockLoadedAgentFilter.value = "";
  mockCurrentPage.value = 1;
  mockRowsPerPage.value = 20;
  mockSearchFilter.value = "";
  mockSortBy.value = "end_time";
  mockSortOrder.value = "desc";
  mockAgents.value = [];
  mockAgentsLoaded.value = false;
  mockAgentsError.value = null;
  mockAgentsOrg.value = null;
  mockAgentsWindow.value = "";
  mockRouteQuery = {};
  mockOrgId = "test-org";
  mockTimezone = undefined;
  // The agents query is cached per window bucket; each test brings its own list.
  queryClient.clear();

  // Default: streams load fine
  mockGetStreams.mockResolvedValue({
    list: [{ name: "test-stream", settings: { is_llm_stream: true } }],
  });
  mockListAgents.mockResolvedValue({ agents: [] });
  mockFetchPage.mockImplementation(async () => {
    mockHasLoadedOnce.value = true;
    mockLoading.value = false;
  });
});

afterEach(() => {
  mountedWrappers.splice(0).forEach((wrapper) => wrapper.unmount());
});

// `agents`/`hasLoadedOnce`/etc. are module-scoped mock singletons (mirroring
// the real useSessions), shared across every mount in this file. A wrapper
// left mounted keeps its own reactive watchers alive against those shared
// refs, so it can react to a LATER test's state changes — unmounting after
// each test (below) is what makes that safe.
const mountedWrappers: ReturnType<typeof mount>[] = [];

async function mountComponent(
  props: typeof defaultProps & { rangeKey?: string; detailRouteName?: string } = defaultProps,
) {
  const wrapper = mount(SessionsList, {
    props,
    global: {
      stubs: {},
    },
  });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

async function refreshComponent(wrapper: any, startTime?: number, endTime?: number) {
  await wrapper.vm.refresh(startTime, endTime);
  await flushPromises();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SessionsList — no LLM streams", () => {
  it("shows the empty state when streamsLoaded and availableStreams is empty", async () => {
    mockGetStreams.mockResolvedValue({ list: [] });
    const wrapper = await mountComponent();

    // With no LLM streams at all, the dedicated first-run empty state renders
    // on its own — the table (and its `#empty` slot) is not mounted.
    expect(wrapper.find("[data-test='sessions-empty-no-streams']").exists()).toBe(true);
  });
});

describe("SessionsList — error state", () => {
  it("shows 'failed to load' message when error is set and hasLoadedOnce=true", async () => {
    mockGetStreams.mockResolvedValue({
      list: [{ name: "test-stream", settings: { is_llm_stream: true } }],
    });
    mockError.value = "Connection refused";
    mockHasLoadedOnce.value = true;

    const wrapper = await mountComponent();
    const text = wrapper.text();
    expect(text).toContain("Failed to load sessions");
    expect(text).toContain("Connection refused");
  });

  it("shows Retry as an action card, as Logs' failed states do, when error is set and hasLoadedOnce=true", async () => {
    mockGetStreams.mockResolvedValue({
      list: [{ name: "test-stream", settings: { is_llm_stream: true } }],
    });
    mockError.value = "Server error";
    mockHasLoadedOnce.value = true;

    const wrapper = await mountComponent();
    const retry = wrapper.find(
      "[data-test='sessions-empty-error'] [data-test='o2-empty-state-action-retry']",
    );
    expect(retry.exists()).toBe(true);
    expect(retry.text()).toContain("Retry");
    expect(retry.classes()).not.toContain("o-button");
  });
});

describe("SessionsList — first load fails", () => {
  it("shows the error state with Retry, not the no-sessions state, when the first read fails", async () => {
    mockGetStreams.mockResolvedValue({
      list: [{ name: "test-stream", settings: { is_llm_stream: true } }],
    });
    mockError.value = "Bad Request";
    mockHasLoadedOnce.value = false;
    mockSessions.value = [];

    const wrapper = await mountComponent();
    expect(wrapper.find("[data-test='sessions-empty-error']").exists()).toBe(true);
    expect(
      wrapper
        .find("[data-test='sessions-empty-error'] [data-test='o2-empty-state-action-retry']")
        .exists(),
    ).toBe(true);
    expect(wrapper.find("[data-test='sessions-empty']").exists()).toBe(false);
  });
});

describe("SessionsList — table toolbar", () => {
  it("puts the column picker in the scope row and gives the table no toolbar, with no second refresh", async () => {
    mockGetStreams.mockResolvedValue({
      list: [{ name: "test-stream", settings: { is_llm_stream: true } }],
    });
    const wrapper = await mountComponent();
    const table = wrapper.findComponent({ name: "OTable" });
    const bar = wrapper.findComponent({ name: "AiScopeBar" });

    expect(bar.findComponent({ name: "OTableColumnToggle" }).exists()).toBe(true);
    expect(table.vm.$slots.toolbar).toBeUndefined();
    expect(table.attributes("table-id")).toBe("ai-sessions-list");
    expect(wrapper.find('[data-test$="refresh-btn"]').exists()).toBe(false);
  });
});

describe("SessionsList — empty sessions", () => {
  it("shows the empty state when hasLoadedOnce=true, not loading, sessions=[]", async () => {
    mockHasLoadedOnce.value = true;
    mockLoading.value = false;
    mockSessions.value = [];

    const wrapper = await mountComponent();
    expect(wrapper.find("[data-test='sessions-empty']").exists()).toBe(true);
  });
});

describe("SessionsList — loading state", () => {
  it("renders loading slot content when loading=true", async () => {
    mockLoading.value = true;
    mockSessions.value = [];
    mockHasLoadedOnce.value = false;

    const wrapper = await mountComponent();
    // The TenstackTable mock renders the loading slot when loading=true
    expect(wrapper.find("[data-test='sessions-list-loading']").exists()).toBe(true);
  });
});

describe("SessionsList — sessions table", () => {
  it("uses the session end time for the Last activity column", async () => {
    mockHasLoadedOnce.value = true;
    mockSessions.value = [makeSession()];

    const wrapper = await mountComponent();
    const table = wrapper.findComponent({ name: "OTable" });
    const column = (table.props("columns") as any[]).find((item) => item.id === "lastSeenNanos");

    // setupTests installs the real en-US catalogue, so `t()` resolves here
    // rather than echoing the key.
    expect(column.header).toBe("Last activity");
    expect(column.accessorKey).toBe("lastSeenNanos");
    expect(column.size).toBe(COL.eventTime);
    // The short AI event-time format, as every other AI table.
    expect(wrapper.text()).toContain("Nov 14, 22:30");
    expect(wrapper.text()).not.toContain("Nov 14, 22:13");
  });

  it("shows Last activity in the org time zone", async () => {
    mockTimezone = "Asia/Kolkata";
    mockHasLoadedOnce.value = true;
    mockSessions.value = [makeSession()];

    const wrapper = await mountComponent();

    expect(wrapper.text()).toContain("Nov 15, 04:00");
  });

  it("uses server sorting and reloads the first page with the selected field", async () => {
    mockRouteQuery = { type: "stream" };
    mockCurrentPage.value = 3;
    const wrapper = await mountComponent();
    const table = wrapper.findComponent({ name: "OTable" });

    expect(table.props("sorting")).toBe("server");
    expect(table.props("sortBy")).toBe("end_time");
    expect(table.props("sortOrder")).toBe("desc");
    expect(table.props("sortFieldMap")).toMatchObject({
      turns: "trace_count",
      durationNanos: "duration",
      tokens: "gen_ai_usage_total_tokens",
      lastSeenNanos: "end_time",
    });

    mockFetchPage.mockClear();
    table.vm.$emit("sort-change", { column: "trace_count", order: "asc" });
    await flushPromises();

    expect(mockSortBy.value).toBe("trace_count");
    expect(mockSortOrder.value).toBe("asc");
    expect(mockCurrentPage.value).toBe(1);
    expect(mockFetchPage).toHaveBeenCalledWith("test-stream", 1000, 2000, 0, 20, "");
  });

  it("clearing a server sort resets to the default sort instead of sticking on the old field", async () => {
    mockRouteQuery = { type: "stream" };
    mockSortBy.value = "gen_ai_usage_cost";
    mockSortOrder.value = "desc";
    const wrapper = await mountComponent();
    const table = wrapper.findComponent({ name: "OTable" });

    mockFetchPage.mockClear();
    table.vm.$emit("sort-change", { column: "", order: "asc" });
    await flushPromises();

    expect(mockSortBy.value).toBe("end_time");
    expect(mockSortOrder.value).toBe("desc");
    expect(mockFetchPage).toHaveBeenCalledTimes(1);
  });

  it("should fetch stream sessions with no agent filter when in stream mode", async () => {
    // Default scope is "agent" now — stream mode is opted into ONLY via the URL
    // `?type=stream` param (a stale saved preference must not land on stream).
    mockRouteQuery = { type: "stream" };
    const wrapper = await mountComponent();
    await refreshComponent(wrapper);

    expect(mockFetchPage).toHaveBeenCalledWith("test-stream", 1000, 2000, 0, 20, "");
  });

  it("loads the agents once per view in stream mode too (agent counts, no-identity banner)", async () => {
    mockRouteQuery = { type: "stream" };
    const wrapper = await mountComponent();
    // The parent's mount-time window replay (no force), possibly twice.
    await (wrapper.vm as any).refresh(undefined, undefined, false);
    await flushPromises();
    await (wrapper.vm as any).refresh(undefined, undefined, false);
    await flushPromises();

    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("stream");
    expect(mockListAgents).toHaveBeenCalledTimes(1);
  });

  it("fetches explicit Stream sessions while the agents request is still pending", async () => {
    mockRouteQuery = { type: "stream" };
    const agentsResult = Promise.withResolvers<{ agents: GenAiAgentListItem[] }>();
    mockListAgents.mockReturnValue(agentsResult.promise);
    const wrapper = await mountComponent();
    // Vue Test Utils omits the script-setup method from its public-instance type.
    const vm = wrapper.vm as unknown as {
      refresh: (start?: number, end?: number, force?: boolean) => Promise<void>;
    };
    const pending = vm.refresh(undefined, undefined, false);
    await flushPromises();
    expect(mockFetchPage).toHaveBeenCalledWith("test-stream", 1000, 2000, 0, 20, "");
    agentsResult.resolve({ agents: [] });
    await pending;
  });

  it("opens in Stream mode with the no-agent-identity banner when the window has no agents", async () => {
    mockListAgents.mockResolvedValue({ agents: [] });
    const wrapper = await mountComponent();
    await refreshComponent(wrapper);

    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("stream");
    expect(mockFetchPage.mock.calls.at(-1)?.[0]).toBe("test-stream");
    expect(wrapper.find("[data-test='sessions-list-no-agent-identity']").exists()).toBe(true);
  });

  it("keeps a URL Agent choice when the window has no agents", async () => {
    mockRouteQuery = { type: "agent" };
    mockListAgents.mockResolvedValue({ agents: [] });
    const wrapper = await mountComponent();
    await refreshComponent(wrapper);

    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("agent");
    expect(wrapper.find("[data-test='sessions-list-no-agent-identity']").exists()).toBe(false);
  });

  it("renders session rows when sessions data is present", async () => {
    mockHasLoadedOnce.value = true;
    mockSessions.value = [
      makeSession({ sessionId: "sess-aaa" }),
      makeSession({ sessionId: "sess-bbb" }),
    ];
    mockTotal.value = 2;

    const wrapper = await mountComponent();
    const rows = wrapper.findAll(".table-row");
    expect(rows).toHaveLength(2);
  });

  it("surfaces the server-side sessions count via the table footer", async () => {
    mockHasLoadedOnce.value = true;
    mockLoading.value = false;
    mockSessions.value = [makeSession()];
    mockTotal.value = 42;

    const wrapper = await mountComponent();
    // The standalone count pill was removed; the total now flows to OTable's
    // footer via `:total-count`.
    const footer = wrapper.find("[data-test='sessions-list-footer']");
    expect(footer.exists()).toBe(true);
    expect(footer.text()).toContain("42");
  });

  it("derives lower-bound count metadata from has-more", async () => {
    mockHasLoadedOnce.value = true;
    mockSessions.value = [makeSession()];
    mockTotal.value = 21;
    mockHasMore.value = true;

    const wrapper = await mountComponent();
    const table = wrapper.findComponent({ name: "OTable" });
    expect(table.props("totalCount")).toBe(21);
    expect(table.props("totalCountExact")).toBe(false);
  });

  it("status badge shows 'ok' status for ok sessions", async () => {
    mockHasLoadedOnce.value = true;
    mockSessions.value = [makeSession({ sessionId: "sess-ok", status: "ok" })];
    mockTotal.value = 1;

    const wrapper = await mountComponent();
    const statusCell = wrapper.find('[data-test="sessions-list-status-sess-ok"]');
    expect(statusCell.exists()).toBe(true);
    // Migrated to <OTag type="sessionStatus">: registry label + success-soft variant.
    expect(statusCell.text()).toContain("Ok");
    expect(statusCell.classes().join(" ")).toContain("badge-success");
  });

  it("status badge shows 'error' status for error sessions", async () => {
    mockHasLoadedOnce.value = true;
    mockSessions.value = [makeSession({ sessionId: "sess-err", status: "error", errorCount: 1 })];
    mockTotal.value = 1;

    const wrapper = await mountComponent();
    const statusCell = wrapper.find('[data-test="sessions-list-status-sess-err"]');
    expect(statusCell.exists()).toBe(true);
    // Migrated to <OTag type="sessionStatus">: registry label + error-soft variant.
    expect(statusCell.text()).toContain("Error");
    expect(statusCell.classes().join(" ")).toContain("badge-error");
  });

  it("token column renders input → output (Σ total) format", async () => {
    mockHasLoadedOnce.value = true;
    mockSessions.value = [makeSession({ inputTokens: 10, outputTokens: 20, tokens: 30 })];
    mockTotal.value = 1;

    const wrapper = await mountComponent();
    // Find the tokens cell slot content
    const tokensCell = wrapper.find("[data-test='sessions-list-token-cell']");
    expect(tokensCell.exists()).toBe(true);
    const text = tokensCell.text();
    expect(text).toContain("→");
    expect(text).toContain("=");
  });
});

describe("SessionsList — agent filter", () => {
  const supportAgent = {
    name: "support-agent",
    id: "agent-1",
    source_stream: "agent-stream",
    source_stream_type: "traces",
  };

  it("resolves a URL agent and fetches sessions from the agent source stream", async () => {
    mockRouteQuery = { type: "agent", agent: "support-agent" };
    mockGetStreams.mockResolvedValue({
      list: [{ name: "agent-stream", settings: { is_llm_stream: true } }],
    });
    mockListAgents.mockResolvedValue({ agents: [supportAgent] });

    const wrapper = await mountComponent({ streamName: "", startTime: 1000, endTime: 2000 });
    await refreshComponent(wrapper);

    expect(mockFetchPage).toHaveBeenCalledWith(
      "agent-stream",
      1000,
      2000,
      0,
      20,
      // supportAgent has no env: the env-less variant.
      `(gen_ai_agent_name = 'support-agent' OR ((gen_ai_agent_name IS NULL OR gen_ai_agent_name = '') AND gen_ai_agent_id = 'support-agent')) AND (gen_ai_agent_env IS NULL OR gen_ai_agent_env = '')`,
    );
  });

  it("ANDs a URL filter with the agent clause as one parenthesised term", async () => {
    mockRouteQuery = {
      type: "agent",
      agent: "support-agent",
      filter: "span_status = 'ERROR' OR duration > 5",
    };
    mockGetStreams.mockResolvedValue({
      list: [{ name: "agent-stream", settings: { is_llm_stream: true } }],
    });
    mockListAgents.mockResolvedValue({ agents: [supportAgent] });

    const wrapper = await mountComponent({ streamName: "", startTime: 1000, endTime: 2000 });
    await refreshComponent(wrapper);

    expect(mockFetchPage).toHaveBeenCalledWith(
      "agent-stream",
      1000,
      2000,
      0,
      20,
      `(gen_ai_agent_name = 'support-agent' OR ((gen_ai_agent_name IS NULL OR gen_ai_agent_name = '') AND gen_ai_agent_id = 'support-agent')) AND (gen_ai_agent_env IS NULL OR gen_ai_agent_env = '') AND (span_status = 'ERROR' OR duration > 5)`,
    );
  });

  it("opens on the agent, env and version in the URL (no type), not the first agent", async () => {
    mockRouteQuery = { agent: "omp", env: "production", version: "2" };
    mockGetStreams.mockResolvedValue({
      list: [{ name: "s_prod", settings: { is_llm_stream: true } }],
    });
    const at = (name: string, id: string, stream: string, env: string, version: string) => ({
      name,
      id,
      source_stream: stream,
      source_stream_type: "traces",
      env,
      version,
    });
    mockListAgents.mockResolvedValue({
      agents: [
        at("a23ca1dd38a1ff350", "a23", "s_hash", "staging", "1"),
        at("omp", "omp-staging", "s_staging", "staging", "2"),
        at("omp", "omp-prod", "s_prod", "production", "2"),
      ],
    });

    const wrapper = await mountComponent({ streamName: "", startTime: 1000, endTime: 2000 });
    await refreshComponent(wrapper);

    const vm = wrapper.vm as any;
    expect([vm.filterMode, vm.selectedEnv, vm.selectedAgentName, vm.selectedVersion]).toEqual([
      "agent",
      "production",
      "omp",
      "2",
    ]);
    expect(mockFetchPage.mock.calls.at(-1)?.[0]).toBe("s_prod");
  });

  it("shows the no-agents state and skips session fetch when Agent mode has no agents", async () => {
    mockRouteQuery = { type: "agent" };
    mockGetStreams.mockResolvedValue({
      list: [{ name: "test-stream", settings: { is_llm_stream: true } }],
    });
    mockListAgents.mockResolvedValue({ agents: [] });

    const wrapper = await mountComponent();
    await refreshComponent(wrapper);

    expect(mockFetchPage).not.toHaveBeenCalled();
    expect(wrapper.find("[data-test='sessions-empty-no-agents']").exists()).toBe(true);
  });

  it("routes session details with the selected agent source stream", async () => {
    mockRouteQuery = { type: "agent", agent: "support-agent" };
    mockGetStreams.mockResolvedValue({
      list: [{ name: "agent-stream", settings: { is_llm_stream: true } }],
    });
    mockListAgents.mockResolvedValue({ agents: [supportAgent] });
    mockHasLoadedOnce.value = true;
    mockSessions.value = [makeSession({ sessionId: "sess-agent", userId: "u-1" })];
    mockTotal.value = 1;

    const wrapper = await mountComponent({ streamName: "", startTime: 1000, endTime: 2000 });
    await refreshComponent(wrapper);
    await wrapper.find(".table-row").trigger("click");

    expect(mockRouterPush).toHaveBeenCalledWith({
      name: "sessionDetails",
      query: expect.objectContaining({
        stream: "agent-stream",
        session_id: "sess-agent",
        from: 1000,
        to: 2000,
        org_identifier: "test-org",
        user_id: "u-1",
      }),
    });
  });
});

describe("SessionsList — agent selection survives a back-navigation remount", () => {
  const agentA = {
    name: "agent-a",
    id: "agent-a-id",
    source_stream: "stream-a",
    source_stream_type: "traces",
    env: "prod",
    version: "v1",
  };
  const agentB = {
    name: "agent-b",
    id: "agent-b-id",
    source_stream: "stream-b",
    source_stream_type: "traces",
    env: "prod",
    version: "v1",
  };
  // Same NAME as agentB, different env — proves restore uses the exact
  // (env, name, version) triple rather than picking the first name match.
  const agentBStaging = {
    name: "agent-b",
    id: "agent-b-staging-id",
    source_stream: "stream-b-staging",
    source_stream_type: "traces",
    env: "staging",
    version: "v1",
  };

  it("restores the previously-picked agent instead of defaulting to the first one", async () => {
    // Simulates returning from a session detail: the list was already loaded
    // (module-scoped state survives the unmount/remount), and the user had
    // picked "agent-b" last time — persisted to localStorage since the `Back`
    // navigation doesn't always round-trip it via the URL.
    localStorage.setItem("sessionsList_agentFilter", "agent-b");
    localStorage.setItem("sessionsList_envFilter", "prod");
    localStorage.setItem("sessionsList_versionFilter", "v1");
    mockAgents.value = [agentA, agentB];
    mockAgentsLoaded.value = true;
    mockAgentsOrg.value = "test-org";
    mockHasLoadedOnce.value = true;
    mockLoadedOrg.value = "test-org";
    mockLoadedStream.value = agentB.source_stream;
    mockLoadedAgentFilter.value = buildAgentSessionFilter(agentB, agentB.source_stream);
    mockError.value = null;

    const wrapper = await mountComponent({ streamName: "", startTime: 1000, endTime: 2000 });
    // Mirrors SessionsPage's mount-replay call after the DateTime fires its
    // programmatic window replay on remount (force=false, unlike a real date
    // change or explicit refresh).
    await wrapper.vm.refresh(1000, 2000, false);
    await flushPromises();

    expect(wrapper.findComponent(AiScopeBar).props("selectedAgentName")).toBe("agent-b");
    // Restoring the selection must not defeat the point of the cache guard.
    expect(mockFetchPage).not.toHaveBeenCalled();
  });

  it("restores the exact env, not just a same-named agent under a different one", async () => {
    localStorage.setItem("sessionsList_agentFilter", "agent-b");
    localStorage.setItem("sessionsList_envFilter", "staging");
    localStorage.setItem("sessionsList_versionFilter", "v1");
    // "agent-b" exists under BOTH prod and staging — agentB (prod) comes
    // first in the list, so a name-only restore would wrongly land on it.
    mockAgents.value = [agentA, agentB, agentBStaging];
    mockAgentsLoaded.value = true;
    mockAgentsOrg.value = "test-org";
    mockHasLoadedOnce.value = true;
    mockLoadedOrg.value = "test-org";
    mockLoadedStream.value = agentBStaging.source_stream;
    mockLoadedAgentFilter.value = buildAgentSessionFilter(
      agentBStaging,
      agentBStaging.source_stream,
    );
    mockError.value = null;

    const wrapper = await mountComponent({ streamName: "", startTime: 1000, endTime: 2000 });
    await wrapper.vm.refresh(1000, 2000, false);
    await flushPromises();

    const cascadeProps = wrapper.findComponent(AiScopeBar).props();
    expect(cascadeProps.selectedAgentName).toBe("agent-b");
    expect(cascadeProps.selectedEnv).toBe("staging");
  });
});

describe("SessionsList — auto mode is decided per org", () => {
  const agentA = {
    name: "agent-a",
    id: "agent-a-id",
    source_stream: "test-stream",
    source_stream_type: "traces",
  };

  it("opens in Stream mode on an org without agents after one with agents", async () => {
    // The module-scoped list still holds the previous org's agents (it decided
    // Agent mode there); this org has none and the user never chose a mode.
    mockAgents.value = [agentA];
    mockAgentsLoaded.value = true;
    mockAgentsOrg.value = "org-with-agents";
    mockListAgents.mockResolvedValue({ agents: [] });

    const wrapper = await mountComponent();
    await refreshComponent(wrapper);

    expect(mockListAgents).toHaveBeenCalledWith("test-org", 1000, 2000);
    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("stream");
    expect(wrapper.find("[data-test='sessions-empty-no-agents']").exists()).toBe(false);
    expect(mockFetchPage.mock.calls.at(-1)?.[0]).toBe("test-stream");
  });

  it("decides an auto mode again only when the user picks a window", async () => {
    mockListAgents.mockResolvedValue({ agents: [agentA] });
    const wrapper = await mountComponent();
    await refreshComponent(wrapper);
    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("agent");

    // A forced reload that is not a window pick keeps the decided mode.
    mockListAgents.mockResolvedValue({ agents: [] });
    await (wrapper.vm as any).refresh(3000, 4000, true);
    await flushPromises();
    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("agent");

    await (wrapper.vm as any).refresh(5000, 6000, true, true);
    await flushPromises();
    expect(mockListAgents).toHaveBeenLastCalledWith("test-org", 5000, 6000);
    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("stream");
  });

  it("keeps an explicit Agent choice when the user picks a window with no agents", async () => {
    mockRouteQuery = { type: "agent" };
    mockListAgents.mockResolvedValue({ agents: [agentA] });
    const wrapper = await mountComponent();
    await refreshComponent(wrapper);

    mockListAgents.mockResolvedValue({ agents: [] });
    await (wrapper.vm as any).refresh(5000, 6000, true, true);
    await flushPromises();
    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("agent");
  });

  it("does not let a module-scoped list from another window settle the mode", async () => {
    // A back-navigation remount: the module-scoped list (from an earlier window)
    // holds agents and shows Agent mode, but the next load that runs decides
    // from its own window's list.
    mockAgents.value = [agentA];
    mockAgentsLoaded.value = true;
    mockAgentsOrg.value = "test-org";
    mockListAgents.mockResolvedValue({ agents: [] });

    const wrapper = await mountComponent();
    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("agent");
    await refreshComponent(wrapper);
    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("stream");
  });
});

describe("SessionsList — org round trip through an org without trace streams", () => {
  // The parent's DateTime replays its window on mount: a non-forced load.
  async function mountReplay() {
    const wrapper = await mountComponent();
    await (wrapper.vm as any).refresh(undefined, undefined, false);
    await flushPromises();
  }

  it("loads the first org's sessions again after visiting an org with no streams", async () => {
    // The list was filled for org-a.
    mockHasLoadedOnce.value = true;
    mockLoadedOrg.value = "org-a";
    mockSessions.value = [makeSession()];

    // org-b has no trace streams: the load ends with an empty list.
    mockOrgId = "org-b";
    mockGetStreams.mockResolvedValue({ list: [] });
    await mountReplay();
    expect(mockFetchPage).not.toHaveBeenCalled();
    expect(mockSessions.value).toEqual([]);

    // Back on org-a, the empty list is not served as org-a's.
    mockOrgId = "org-a";
    mockGetStreams.mockResolvedValue({
      list: [{ name: "test-stream", settings: { is_llm_stream: true } }],
    });
    await mountReplay();
    expect(mockFetchPage).toHaveBeenCalledTimes(1);
    expect(mockFetchPage.mock.calls[0][0]).toBe("test-stream");
  });
});

describe("SessionsList — agents list fails to load", () => {
  it("shows the load error with a retry in Agent mode, not the no-agents state", async () => {
    mockRouteQuery = { type: "agent" };
    mockListAgents.mockRejectedValue(
      Object.assign(new Error("boom"), { isAxiosError: true, response: { status: 500 } }),
    );

    const wrapper = await mountComponent();
    await refreshComponent(wrapper);

    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("agent");
    expect(wrapper.find("[data-test='sessions-list-no-agent-identity']").exists()).toBe(false);
    expect(wrapper.find("[data-test='sessions-empty-no-agents']").exists()).toBe(false);
    expect(wrapper.find("[data-test='sessions-empty-agents-error']").exists()).toBe(true);

    mockListAgents.mockResolvedValue({ agents: [] });
    await wrapper.find("[data-test='o2-empty-state-action-retry']").trigger("click");
    await flushPromises();

    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("agent");
    expect(wrapper.find("[data-test='sessions-empty-agents-error']").exists()).toBe(false);
    expect(wrapper.find("[data-test='sessions-empty-no-agents']").exists()).toBe(true);
  });

  it("shows the no-access state for a 403", async () => {
    mockRouteQuery = { type: "agent" };
    mockListAgents.mockRejectedValue(
      Object.assign(new Error("Forbidden"), { isAxiosError: true, response: { status: 403 } }),
    );

    const wrapper = await mountComponent();
    await refreshComponent(wrapper);

    expect(wrapper.find("[data-test='sessions-empty-agents-forbidden']").exists()).toBe(true);
    expect(wrapper.find("[data-test='sessions-list-no-agent-identity']").exists()).toBe(false);
  });
});

describe("SessionsList — row click", () => {
  it("emits sessionSelected with the row data when a row is clicked", async () => {
    const session = makeSession({ sessionId: "sess-click" });
    mockHasLoadedOnce.value = true;
    mockSessions.value = [session];
    mockTotal.value = 1;

    const wrapper = await mountComponent();
    const row = wrapper.find(".table-row");
    expect(row.exists()).toBe(true);
    await row.trigger("click");

    const emitted = wrapper.emitted("sessionSelected");
    expect(emitted).toBeTruthy();
    expect(emitted![0][0]).toMatchObject({ sessionId: "sess-click" });
  });
});

describe("SessionsList — OSS builds (neither isEnterprise nor isCloud is 'true')", () => {
  afterEach(() => {
    // Every other describe block in this file assumes enterprise mode (see
    // the module-level @/aws-exports mock) — restore it so later tests aren't
    // affected by mutating the shared mock object here.
    config.isEnterprise = "true";
    config.isCloud = "false";
  });

  it("omits the Stream/Agent toggle — Agent mode needs the enterprise-only agent-mapping API", async () => {
    config.isEnterprise = "false";
    const wrapper = await mountComponent();
    expect(wrapper.find("[data-test='sessions-list-filter-mode']").exists()).toBe(false);
    expect(wrapper.find("[data-test='sessions-list-filter-mode-agent']").exists()).toBe(false);
  });

  it("forces Stream mode even when the URL asks for Agent mode", async () => {
    config.isEnterprise = "false";
    mockRouteQuery = { type: "agent" };
    const wrapper = await mountComponent();
    await flushPromises();
    // filterMode stays pinned to stream, so the stream selector stays up.
    expect(wrapper.find("[data-test='sessions-list-stream-selector']").exists()).toBe(true);
    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("stream");
  });

  it("still shows the toggle on a cloud build (isCloud true) even with isEnterprise false — cloud registers the same enterprise route/backend", async () => {
    config.isEnterprise = "false";
    config.isCloud = "true";
    const wrapper = await mountComponent();
    expect(wrapper.find("[data-test='sessions-list-filter-mode']").exists()).toBe(true);
  });

  it("opens in Agent mode on a cloud build when the window has agents, same as enterprise", async () => {
    config.isEnterprise = "false";
    config.isCloud = "true";
    mockListAgents.mockResolvedValue({
      agents: [{ name: "a", id: "a", source_stream: "test-stream", source_stream_type: "traces" }],
    });
    const wrapper = await mountComponent();
    await refreshComponent(wrapper);
    expect(wrapper.find("[data-test='sessions-list-cascade-agent']").exists()).toBe(true);
  });

  it("opens a URL agent on a cloud build, same as enterprise", async () => {
    config.isEnterprise = "false";
    config.isCloud = "true";
    mockRouteQuery = { type: "agent" };
    mockListAgents.mockResolvedValue({
      agents: [{ name: "a", id: "a", source_stream: "test-stream", source_stream_type: "traces" }],
    });
    const wrapper = await mountComponent();
    await refreshComponent(wrapper);
    expect((wrapper.vm as unknown as { filterMode: string }).filterMode).toBe("agent");
    expect(wrapper.findComponent(AiScopeBar).props("selectedAgentName")).toBe("a");
  });
});

describe("SessionsList — filters", () => {
  const FILTER_INPUT = "[data-test='sessions-list-filter-bar-input']";
  const USER_CHIP = "[data-test='sessions-list-filter-bar-chip-user_id-value']";
  const USER_FILTER = "user_id = 'luis'";
  const firstPage = ["test-stream", 1000, 2000, 0, 20] as const;

  async function mountInStreamMode() {
    mockRouteQuery = { type: "stream", ...mockRouteQuery };
    const wrapper = await mountComponent();
    await refreshComponent(wrapper);
    mockFetchPage.mockClear();
    mockRouterReplace.mockClear();
    return wrapper;
  }

  it("puts the only filter in the scope row, after the stream select and its agent count", async () => {
    const wrapper = await mountInStreamMode();
    const bar = wrapper.findComponent(AiScopeBar);
    const filter = bar.get(FILTER_INPUT).element;
    const count = bar.get("[data-test='sessions-stream-count']").element;
    expect(count.compareDocumentPosition(filter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(wrapper.find("[data-test='sessions-list-search-field']").exists()).toBe(false);
  });

  it("applies a condition from the filter bar to page one and writes it to the URL", async () => {
    const wrapper = await mountInStreamMode();
    mockCurrentPage.value = 3;
    const input = wrapper.get(FILTER_INPUT);
    await input.setValue("user_id=luis");
    await input.trigger("keydown", { key: "Enter" });
    await flushPromises();

    expect(mockFetchPage).toHaveBeenCalledTimes(1);
    expect(mockFetchPage).toHaveBeenCalledWith(...firstPage, USER_FILTER);
    expect(mockRouterReplace).toHaveBeenLastCalledWith({
      query: expect.objectContaining({ filter: USER_FILTER }),
    });
  });

  it("shows a linked user as an editable filter and drops it on clear", async () => {
    mockRouteQuery = { type: "stream", filter: "user_id='o''brien'" };
    const wrapper = await mountComponent();
    await refreshComponent(wrapper);
    expect(wrapper.get(USER_CHIP).text()).toContain("o'brien");
    expect(mockFetchPage).toHaveBeenLastCalledWith(...firstPage, "user_id='o''brien'");
    expect(wrapper.find("[data-test='sessions-empty']").exists()).toBe(false);

    await wrapper.get("[data-test='sessions-empty-search'] button").trigger("click");
    await flushPromises();
    expect(mockFetchPage).toHaveBeenLastCalledWith(...firstPage, "");
    expect(mockRouterReplace.mock.lastCall?.[0].query).not.toHaveProperty("filter");
    expect(wrapper.find(USER_CHIP).exists()).toBe(false);
  });

  it("back navigation restores the filtered rows and filter chips without fetching", async () => {
    mockHasLoadedOnce.value = true;
    mockLoadedOrg.value = "test-org";
    mockSearchFilter.value = USER_FILTER;
    mockLoadedAgentFilter.value = USER_FILTER;
    mockSessions.value = [makeSession({ sessionId: "sess-luis", userId: "luis@example.com" })];
    mockTotal.value = 1;
    mockRouteQuery = { type: "stream", filter: USER_FILTER };
    // A Back navigation: the history entry knows the page it came back from.
    window.history.replaceState({ forward: "/ai/session-details" }, "");

    const wrapper = await mountComponent();
    await wrapper.vm.refresh(1000, 2000, false);
    await flushPromises();
    window.history.replaceState(null, "");

    expect(mockFetchPage).not.toHaveBeenCalled();
    expect(wrapper.find("[data-session-id='sess-luis']").exists()).toBe(true);
    expect(wrapper.get(USER_CHIP).text()).toContain("luis");
  });

  it("a followed link with the same filter fetches: it may name another stream", async () => {
    mockHasLoadedOnce.value = true;
    mockLoadedOrg.value = "test-org";
    mockSearchFilter.value = USER_FILTER;
    mockLoadedAgentFilter.value = USER_FILTER;
    mockSessions.value = [makeSession({ sessionId: "sess-luis", userId: "luis@example.com" })];
    mockRouteQuery = { type: "stream", filter: USER_FILTER };

    const wrapper = await mountComponent();
    await wrapper.vm.refresh(1000, 2000, false);
    await flushPromises();

    expect(mockFetchPage).toHaveBeenCalledWith(...firstPage, USER_FILTER);
  });
});

describe("SessionsList — AI Observability columns", () => {
  const aiProps = { ...defaultProps, detailRouteName: "aiSessionDetails" };

  async function mountAi(rows: Record<string, unknown>[]) {
    mockRouteQuery = { type: "stream" };
    mockHasLoadedOnce.value = true;
    mockSessions.value = rows.map((r) =>
      makeSession({ userId: "", firstUserMessage: "", title: "", ...r }),
    );
    mockTotal.value = rows.length;
    return mountComponent(aiProps);
  }

  it("virtualizes fixed-height AI rows with overscan 15 and leaves classic harness rows unmeasured", async () => {
    const ai = await mountAi([]);
    const aiTable = ai.findComponent({ name: "OTable" });
    expect(aiTable.props("virtualScroll")).toBe(true);
    expect(aiTable.props("overscan")).toBe(15);
    const classic = await mountComponent();
    expect(classic.findComponent({ name: "OTable" }).props("virtualScroll")).toBe(false);
  });

  it("leads with the user and the first message; the session id is not a column", async () => {
    const wrapper = await mountAi([]);
    const ids = (
      wrapper.findComponent({ name: "OTable" }).props("columns") as { id: string }[]
    ).map((c) => c.id);
    expect(ids.slice(0, 2)).toEqual(["userId", "firstUserMessage"]);
    expect(ids).not.toContain("sessionId");
  });

  // 1024px leaves 696px for the table; the pinned copy action takes 80 of it.
  it("keeps User through Cost clear of the pinned action at 1024px", async () => {
    const wrapper = await mountAi([]);
    const columns = wrapper.findComponent({ name: "OTable" }).props("columns") as {
      id: string;
      size: number;
      minSize?: number;
      meta?: { flex?: boolean };
    }[];
    const through = columns.slice(0, columns.findIndex((c) => c.id === "cost") + 1);
    const width = through.reduce((sum, c) => sum + (c.meta?.flex ? (c.minSize ?? 0) : c.size), 0);
    expect(width).toBeLessThanOrEqual(696 - 80);
  });

  it("keeps the classic column set outside AI Observability", async () => {
    mockRouteQuery = { type: "stream" };
    const wrapper = await mountComponent();
    const ids = (
      wrapper.findComponent({ name: "OTable" }).props("columns") as { id: string }[]
    ).map((c) => c.id);
    expect(ids).toContain("sessionId");
  });

  it("counts errors in spans, so the list is not read as errored turns", async () => {
    const wrapper = await mountAi([
      { sessionId: "s-err", status: "error", errorCount: 202 },
      { sessionId: "s-one", status: "error", errorCount: 1 },
    ]);
    expect(wrapper.get('[data-test="sessions-list-status-s-err"]').text()).toBe("202 error spans");
    expect(wrapper.get('[data-test="sessions-list-status-s-one"]').text()).toBe("1 error span");
  });

  it("shows the first message, or the title when there is none", async () => {
    const wrapper = await mountAi([
      { sessionId: "s-msg", firstUserMessage: "  refund   my order ", title: "Refund" },
      { sessionId: "s-title", firstUserMessage: "", title: "Billing question" },
    ]);
    expect(wrapper.get("[data-test='sessions-list-first-message-s-msg']").text()).toBe(
      "refund my order",
    );
    expect(wrapper.get("[data-test='sessions-list-first-message-s-title']").text()).toBe(
      "Billing question",
    );
  });

  it("reads the human field of a JSON first message", async () => {
    const wrapper = await mountAi([
      { sessionId: "s-json", firstUserMessage: '{"query":"where is my parcel","k":3}', title: "" },
    ]);
    expect(wrapper.get("[data-test='sessions-list-first-message-s-json']").text()).toBe(
      "where is my parcel",
    );
  });

  it("keeps the first-message cell with a muted — when the session has no message or title", async () => {
    const wrapper = await mountAi([{ sessionId: "s-none", firstUserMessage: "", title: "" }]);
    const cell = wrapper.get("[data-test='sessions-list-first-message-s-none']");
    expect(cell.text()).toBe("—");
    expect(cell.classes()).toContain("text-text-muted");
    expect(cell.classes()).not.toContain("font-medium");
  });

  it("renders the user and first-message cells in the table's one text size", async () => {
    const wrapper = await mountAi([
      { sessionId: "s-font", userId: "ada@example.com", firstUserMessage: "hi", title: "" },
    ]);
    const row = wrapper.get("[data-session-id='s-font']");
    const message = wrapper.get("[data-test='sessions-list-first-message-s-font']");
    expect(message.classes()).toContain("text-xs");
    expect(row.find("span.block.text-xs").exists()).toBe(true);
  });

  it("shows — for a session without tokens", async () => {
    const wrapper = await mountAi([{ sessionId: "s-zero", tokens: 0 }]);
    expect(
      wrapper.get("[data-session-id='s-zero'] [data-test='sessions-list-token-cell']").text(),
    ).toBe("—");
  });
});

describe("SessionsList — cancel and the back-navigation cache", () => {
  async function mountCached() {
    mockHasLoadedOnce.value = true;
    mockLoadedOrg.value = "test-org";
    mockSessions.value = [makeSession({ sessionId: "sess-old", firstUserMessage: "Hello" })];
    mockRouteQuery = { type: "stream" };
    window.history.replaceState({ forward: "/ai/session-details" }, "");
    const wrapper = await mountComponent();
    window.history.replaceState(null, "");
    return wrapper;
  }

  it.each(["start", "end", "stream", "agent", "relative-period"])(
    "reloads a cached page with another %s",
    async (changed) => {
      const wrapper = await mountCached();
      if (changed === "start") mockLoadedRangeKey.value = "absolute:900-2000";
      if (changed === "end") mockLoadedRangeKey.value = "absolute:1000-1900";
      if (changed === "stream") mockLoadedStream.value = "other";
      if (changed === "agent") mockLoadedAgentFilter.value = "gen_ai_agent_name = 'other'";
      if (changed === "relative-period") mockLoadedRangeKey.value = "relative:1h";
      await wrapper.vm.refresh(1000, 2000, false);
      expect(mockFetchPage).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["organisation", () => (mockLoadedOrg.value = "other-org"), 0],
    ["stream", () => (mockLoadedStream.value = "other"), 0],
    ["agent", () => (mockLoadedAgentFilter.value = "gen_ai_agent_name = 'other'"), 0],
    ["range", () => (mockLoadedRangeKey.value = "relative:1h"), 0],
    ["nothing", () => (mockHasLoadedOnce.value = false), 4],
  ])(
    "asks for the page that fits when page 5 was left and %s differs",
    async (_what, change, page) => {
      const wrapper = await mountCached();
      mockCurrentPage.value = 5;
      change();
      await wrapper.vm.refresh(1000, 2000, false);
      await flushPromises();
      expect(mockFetchPage).toHaveBeenCalledExactlyOnceWith(
        "test-stream",
        1000,
        2000,
        page,
        20,
        "",
      );
      expect(mockCurrentPage.value).toBe(page + 1);
    },
  );

  it("keeps cached rows on back-navigation when a relative period re-anchors to a newer clock", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      mockHasLoadedOnce.value = true;
      mockLoadedOrg.value = "test-org";
      mockLoadedStartTime.value = 1000;
      mockLoadedEndTime.value = 2000;
      mockLoadedRangeKey.value = "relative:15m";
      mockLoadedStream.value = "test-stream";
      mockLoadedAgentFilter.value = "";
      mockError.value = null;

      vi.advanceTimersByTime(60_000);
      const wrapper = await mountComponent({
        streamName: "test-stream",
        startTime: 61_000,
        endTime: 62_000,
        rangeKey: "relative:15m",
      });
      await wrapper.vm.refresh(61_000, 62_000, false);
      expect(mockFetchPage).not.toHaveBeenCalled();

      await wrapper.vm.refresh(61_000, 62_000, true);
      expect(mockFetchPage).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-fetches on return after a load was cancelled mid-flight", async () => {
    const wrapper = await mountCached();
    mockLoading.value = true;
    wrapper.vm.cancel();
    expect(mockCancelAll).toHaveBeenCalled();

    await wrapper.vm.refresh(3000, 4000, false);
    await flushPromises();
    expect(mockFetchPage).toHaveBeenCalledWith("test-stream", 3000, 4000, 0, 20, "");
  });

  it("reads the agents of the cached rows' window when the page was left before they landed", async () => {
    const agent = (name: string) => ({
      name,
      source_stream: "test-stream",
      source_stream_type: "traces",
    });
    const [startA, endA, startB, endB] = [60_000, 120_000, 600_000, 660_000];
    const wrapper = await mountCached();
    mockListAgents.mockResolvedValueOnce({ agents: [agent("window-a")] });
    await wrapper.vm.refresh(startA, endA);
    await flushPromises();
    expect(mockAgents.value.map((a) => a.name)).toEqual(["window-a"]);

    mockListAgents.mockReturnValueOnce(new Promise(() => {}));
    await wrapper.vm.refresh(startB, endB);
    mockLoadedStartTime.value = startB;
    mockLoadedEndTime.value = endB;
    mockLoadedRangeKey.value = `absolute:${startB}-${endB}`;
    mountedWrappers.splice(mountedWrappers.indexOf(wrapper), 1);
    wrapper.unmount();

    queryClient.clear();
    mockFetchPage.mockClear();
    mockListAgents.mockResolvedValueOnce({ agents: [agent("window-b")] });
    const returned = await mountComponent();
    await returned.vm.refresh(startB, endB, false);
    await flushPromises();
    expect(mockFetchPage).not.toHaveBeenCalled();
    expect(mockAgents.value.map((a) => a.name)).toEqual(["window-b"]);
  });

  it.each(["sessionDetails", "aiSessionDetails"])(
    "links a row of %s to the window its page was loaded for, not the current one",
    async (detailRouteName) => {
      const wrapper = await mountCached();
      const current = { startTime: 5000, endTime: 6000, rangeKey: "relative:15m", detailRouteName };
      await wrapper.setProps(current);
      const cells = wrapper.findAllComponents({ name: "LLMCostCell" });
      expect(cells).toHaveLength(1);
      expect(cells[0].props("timeWindow")).toEqual({ start: 1000, end: 2000 });
      await wrapper.get("[data-session-id='sess-old']").trigger("click");
      const query = mockRouterPush.mock.calls[0][0].query;
      expect(query).toMatchObject({ from: 1000, to: 2000 });
    },
  );

  it("requests no agents for a cached list that unmounts before its streams load", async () => {
    const streams = Promise.withResolvers<{ list: unknown[] }>();
    mockGetStreams.mockReturnValue(streams.promise);
    const wrapper = await mountCached();
    await wrapper.vm.refresh(1000, 2000, false);
    mountedWrappers.splice(mountedWrappers.indexOf(wrapper), 1);
    wrapper.unmount();

    streams.resolve({ list: [{ name: "test-stream", settings: { is_llm_stream: true } }] });
    await flushPromises();
    expect(mockListAgents).not.toHaveBeenCalled();
  });

  it("re-fetches on remount after leaving the page during a load", async () => {
    const wrapper = await mountCached();
    mockLoading.value = true;
    mountedWrappers.splice(mountedWrappers.indexOf(wrapper), 1);
    wrapper.unmount();
    mockLoading.value = false;

    const remounted = await mountComponent();
    await remounted.vm.refresh(1000, 2000, false);
    await flushPromises();
    expect(mockFetchPage).toHaveBeenCalled();
  });

  it("keeps serving the loaded rows when Cancel finds no load in flight", async () => {
    const wrapper = await mountCached();
    wrapper.vm.cancel();

    await wrapper.vm.refresh(1000, 2000, false);
    await flushPromises();
    expect(mockFetchPage).not.toHaveBeenCalled();
    expect(wrapper.find("[data-session-id='sess-old']").exists()).toBe(true);
  });
});

describe("SessionsList — opening a session", () => {
  async function openLoadedList() {
    mockRouteQuery = { type: "stream", stream: "test-stream" };
    mockHasLoadedOnce.value = true;
    mockLoadedOrg.value = "test-org";
    mockSessions.value = ["s-0", "s-1"].map((sessionId) =>
      makeSession({ sessionId, firstUserMessage: "Hello" }),
    );
    mockTotal.value = 22;
    return mountComponent({ ...defaultProps, detailRouteName: "aiSessionDetails" });
  }

  it("hands the stepper the page, window and place of the row that was opened", async () => {
    mockCurrentPage.value = 2;
    mockLoadedStartTime.value = 1500;
    mockLoadedEndTime.value = 2500;
    const list = await openLoadedList();
    await list.find('[data-session-id="s-1"]').trigger("click");
    const scope = { orgId: "test-org", stream: "test-stream", startTime: 1500, endTime: 2500 };
    expect(sessionNavPosition({ ...scope, sessionId: "s-1" })).toEqual({
      current: 22,
      total: 22,
      hasPrev: true,
      hasNext: false,
    });
    // The page of the session reads the same window, so its place in the list is found.
    expect(mockRouterPush.mock.lastCall?.[0].query).toMatchObject({ from: 1500, to: 2500 });
  });

  it("opens no row of the previous query while the next one loads", async () => {
    const list = await openLoadedList();
    mockLoading.value = true;
    list.findComponent({ name: "OTable" }).vm.$emit("row-click", mockSessions.value[0]);
    expect(mockRouterPush).not.toHaveBeenCalled();
  });
});
