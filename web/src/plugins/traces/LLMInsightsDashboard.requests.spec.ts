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

// @vitest-environment jsdom
//
// Counts what the Insights page asks the server for. Everything runs for real down to the transport:
// the KPI queries, the panel loader, the tables and the caches; only the chart itself is left out.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, reactive, ref, toRef, watch } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

const net = vi.hoisted(() => ({
  sql: [] as string[],
  agents: 0,
  versions: 0,
  health: 0,
  panelCache: new Map<string, any>(),
  traces: 0,
  /** The version the server knows; a request answers with the one from when it was sent. */
  version: "1",
  holdVersions: false,
  heldVersions: [] as Array<() => void>,
  /** Queries this matches answer as cut short. */
  partial: null as RegExp | null,
  /** Queries this matches end as usual, but the server says that their answer is partial. */
  serverPartial: null as RegExp | null,
  hits: [] as unknown[],
  columns: [] as string[],
  schemaFails: false,
  /** Rows by query, for an answer that depends on what was asked. */
  rowsOf: null as ((sql: string) => unknown[] | undefined) | null,
  /** Queries `sql` matches fail with `message`. */
  fail: null as { sql: RegExp; message: string } | null,
  /** Queries this matches wait in `held` until the test answers them. */
  hold: null as RegExp | null,
  held: [] as Array<(hits?: unknown[], results?: Record<string, unknown>) => void>,
}));
const UNPRICED = vi.hoisted(() => ({
  id: "unpriced_models",
  status: "warning",
  affected: 2,
  total: 9,
  models: [{ model: "m-1", spans: 2, tokens: 40 }],
  model_count: 1,
  unpriced_tokens: 40,
}));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (payload: any, handlers: any) => {
      const query = payload.queryReq.query;
      const statements: string[] = Array.isArray(query.sql) ? query.sql : [query.sql];
      net.sql.push(...statements.map((s: any) => (typeof s === "string" ? s : s.sql)));
      const cutShort = statements.some((s: any) => net.partial?.test(s?.sql ?? s));
      const rows = net.rowsOf?.(statements.map((s: any) => s?.sql ?? s).join()) ?? net.hits;
      const isPartial = statements.some((s: any) => net.serverPartial?.test(s?.sql ?? s));
      const answer = (hits: unknown[] = rows, results: Record<string, unknown> = {}) => {
        if (isPartial) {
          handlers.data(payload, {
            type: "search_response_metadata",
            content: { results: { is_partial: true } },
          });
        }
        handlers.data(payload, {
          type: "search_response_hits",
          content: { results: { hits, ...results } },
        });
        // A stream cut before its last event reports no end, only that it is over.
        if (cutShort) return handlers.complete(payload, { type: "end", partial: true });
        handlers.data(payload, { type: "end" });
        handlers.complete(payload, { type: "end" });
      };
      if (statements.some((s: any) => net.fail?.sql.test(s?.sql ?? s))) {
        const content = { message: net.fail!.message };
        queueMicrotask(() => handlers.error(payload, { content, type: "error" }));
      } else if (net.hold && statements.some((s: any) => net.hold?.test(s?.sql ?? s))) {
        net.held.push(answer);
      } else {
        queueMicrotask(answer);
      }
    },
    cancelStreamQueryBasedOnRequestId: () => {},
  }),
}));

vi.mock("@/composables/dashboard/usePanelCache", () => ({
  usePanelCache: (folder: string, dashboard: string, panel: string) => {
    const id = `${folder}/${dashboard}/${panel}`;
    return {
      getPanelCache: async () => net.panelCache.get(id) ?? null,
      savePanelCache: async (key: any, value: any, cacheTimeRange: any) => {
        net.panelCache.set(id, JSON.parse(JSON.stringify({ key, value, cacheTimeRange })));
      },
    };
  },
  dropFolderPanelCache: async () => net.panelCache.clear(),
}));
vi.mock("@/composables/dashboard/useAnnotations", () => ({
  useAnnotations: () => ({ refreshAnnotations: async () => [] }),
}));
vi.mock("@/utils/query/sqlUtils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/query/sqlUtils")>()),
  addLabelsToSQlQuery: async (query: string) => query,
  getStreamFromQuery: async () => "default",
}));
vi.mock("@/composables/useLogs/logsUtils", () => ({
  default: () => ({ checkTimestampAlias: () => true }),
}));

// The services run for real, so their request sharing and response unwrapping are part of the count.
vi.mock("@/services/http", () => ({
  default: () => ({
    // Cancel stops the queries on the server.
    put: async () => ({ data: {} }),
    get: async (url: string, { params }: { params?: Record<string, any> } = {}) => {
      const path = url.split("?")[0];
      if (path.endsWith("/gen_ai/data_health")) {
        net.health++;
        return { data: { checked_at: 1, checks: [UNPRICED] } };
      }
      if (!path.endsWith("/gen_ai/agents")) return { data: {} };
      // Both lists come from one endpoint; the versions one reads a month.
      const wide = params!.end_time - params!.start_time > 86_400_000_000;
      if (wide) net.versions++;
      else net.agents++;
      const version = net.version;
      if (wide && net.holdVersions) {
        await new Promise<void>((resolve) => net.heldVersions.push(resolve));
      }
      return {
        data: {
          agents: ["alpha", "beta"].map((name) => ({
            name,
            env: "prod",
            version,
            source_stream: "default",
            source_stream_type: "traces",
          })),
        },
      };
    },
  }),
}));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: async () => ({ list: [{ name: "default", settings: { is_llm_stream: true } }] }),
    getStream: async () => {
      if (net.schemaFails) throw new Error("schema");
      return { schema: net.columns.map((name) => ({ name })) };
    },
  }),
}));

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("vue-router", () => ({
  useRouter: () => ({ push: vi.fn(), replace: async () => {}, resolve: () => ({ href: "/" }) }),
  useRoute: () => ({ name: "aiLLMInsights", query: {} }),
}));
const state = reactive({
  selectedOrganization: { identifier: "org-1" },
  zoConfig: {},
  timezone: "UTC",
  organizationData: {
    organizationSettings: { scrape_interval: 15 },
    allDashboardData: {} as Record<string, unknown>,
  },
});
vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => ({ state }),
}));

import config from "@/aws-exports";
import { queryClient } from "@/composables/query/queryClient";
import { usePanelDataLoader } from "@/composables/dashboard/usePanelDataLoader";
import { clearInsightsCaches } from "./llmInsightsCache";
import LLMInsightsDashboard from "./LLMInsightsDashboard.vue";

/** The panel renderer without its chart: it loads through the real loader. */
const PanelSchemaRenderer = defineComponent({
  props: ["panelSchema", "selectedTimeObj", "variablesData", "dashboardId", "folderId"],
  emits: ["loading-state-change"],
  setup(props, { emit }) {
    const el = ref(null);
    const { loading } = usePanelDataLoader(
      toRef(props, "panelSchema"),
      toRef(props, "selectedTimeObj"),
      ref({ isVariablesLoading: false, values: [] }),
      el,
      ref(false),
      ref("dashboards"),
      toRef(props, "dashboardId"),
      toRef(props, "folderId"),
      ref(null), // reportId
      ref(null), // runId
      ref(null), // tabId
      ref(null), // tabName
      ref(null), // searchResponse
      ref(false), // is_ui_histogram
      ref("Insights"),
      ref("Folder"),
      ref(false), // shouldRefreshWithoutCache
      ref(null), // regionClusterParams
      ref(false), // allowAnnotationsAPI
    );
    watch(loading, (isLoading) => emit("loading-state-change", isLoading));
    return () => h("div", { ref: el });
  },
});

const NOW = Date.UTC(2026, 9, 12, 10);
const WINDOW = { startTime: (NOW - 3_600_000) * 1000, endTime: NOW * 1000 };
let page: VueWrapper;

const settle = async () => {
  for (let step = 0; step < 40; step++) {
    await vi.advanceTimersByTimeAsync(20);
    await flushPromises();
  }
};

/** What `action` made the page ask for. */
async function requestsOf(action: () => unknown) {
  const before = { sql: net.sql.length, agents: net.agents, versions: net.versions };
  const healthBefore = net.health;
  await action();
  await settle();
  return {
    searches: net.sql.length - before.sql,
    agents: net.agents - before.agents,
    versions: net.versions - before.versions,
    health: net.health - healthBefore,
  };
}

const open = () => {
  page = mount(LLMInsightsDashboard, {
    props: { streamName: "default", ...WINDOW },
    global: {
      stubs: {
        PanelSchemaRenderer,
        CreateAlertAction: true,
        LLMInsightsSearchBar: true,
        LLMDataHealthStrip: true,
        KpiSparkline: true,
        OTable: true,
      },
    },
  });
  return (page.vm as any).refresh(undefined, undefined, false);
};
const versionsShown = () =>
  (page.vm as any).releaseVersionList.map((v: any) => `${v.name}@${v.version}`);
const kpiQueries = (from: number) =>
  net.sql.slice(from).filter((sql) => /as request_count/.test(sql)).length;
const pick = (name: string) => () => {
  (page.vm as any).selectedAgentName = name;
};

describe("LLMInsightsDashboard — requests to the server", () => {
  const edition = config.isEnterprise;
  beforeEach(() => {
    config.isEnterprise = "true";
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    localStorage.clear();
    queryClient.clear();
    clearInsightsCaches();
    net.panelCache.clear();
    net.version = "1";
    net.holdVersions = false;
    net.heldVersions = [];
    net.partial = null;
    net.serverPartial = null;
    net.hold = null;
    net.held = [];
    net.hits = [
      { ts: "2026-10-12T09:50:00", request_count: 1, trace_count: 37, run_p50: 1, run_p95: 2 },
    ];
    net.columns = ["gen_ai_response_model", "trace_id", "gen_ai_response_time_to_first_chunk"];
    net.fail = null;
    net.schemaFails = false;
    net.rowsOf = null;
    net.sql.length = 0;
    net.hold = null;
    net.held = [];
    global.IntersectionObserver = vi.fn(function (this: any, callback: any) {
      this.observe = () => callback([{ isIntersecting: true }]);
      this.disconnect = vi.fn();
      this.unobserve = vi.fn();
    }) as any;
  });
  afterEach(() => {
    page.unmount();
    vi.useRealTimers();
    config.isEnterprise = edition;
  });

  it("counts a first load, a switch, a return, a refresh and a search", async () => {
    const firstLoad = await requestsOf(open);
    // The answers reached the page, so what is counted is what served it.
    expect((page.vm as any).agents.map((a: any) => a.name)).toEqual(["alpha", "beta"]);
    expect(versionsShown()).toEqual(["alpha@1"]);
    expect(page.findComponent({ name: "LLMDataHealthStrip" }).props("health").checks).toEqual([
      UNPRICED,
    ]);
    expect(page.find('[data-test="llm-insights-kpi-traces"]').text()).toContain("37");
    const counts = {
      firstLoad,
      switchAgent: await requestsOf(pick("beta")),
      returnToFirst: await requestsOf(pick("alpha")),
      refresh: await requestsOf(() => (page.vm as any).refresh()),
      // As the page does it for a relative range: the window moves with the refresh key.
      refreshRelative: await requestsOf(async () => {
        const [startTime, endTime] = [WINDOW.startTime, WINDOW.endTime].map((t) => t + 60_000_000);
        await page.setProps({ startTime, endTime, refreshKey: 1 });
        await (page.vm as any).refresh(startTime, endTime);
      }),
      search: await requestsOf(() => (page.vm as any).applySearch("span_status = 'ERROR'")),
    };
    expect(counts).toEqual({
      firstLoad: { searches: 10, agents: 1, versions: 1, health: 1 },
      // One versions request answers every agent.
      switchAgent: { searches: 10, agents: 0, versions: 0, health: 1 },
      returnToFirst: { searches: 0, agents: 0, versions: 0, health: 0 },
      refresh: { searches: 10, agents: 1, versions: 1, health: 1 },
      refreshRelative: { searches: 10, agents: 1, versions: 1, health: 1 },
      // Two more: one checks the filter's syntax, one resolves its trace ids for every query below.
      search: { searches: 12, agents: 0, versions: 0, health: 0 },
    });
  });

  describe("for the latency tiles", () => {
    const TTFT = /gen_ai_response_time_to_first_chunk/;
    const noColumn = `Search field not found: No field named ${TTFT.source}. Valid fields are a, b.`;
    const tile = (id: string) => page.find(`[data-test="llm-insights-kpi-${id}"]`).text();
    const timed = { trace_p50: 3_000_000, trace_p95: 9_000_000 };
    const noRuns = [{ ts: "2026-10-12T09:50:00", request_count: 1, trace_count: 37 }];

    it("adds one search per load only in a window without agent runs, and none on a return", async () => {
      net.hits = noRuns;
      net.rowsOf = (sql) => (/as trace_p50/.test(sql) ? [timed] : undefined);
      const counts = {
        firstLoad: (await requestsOf(open)).searches,
        switchAgent: (await requestsOf(pick("beta"))).searches,
      };
      expect(counts).toEqual({ firstLoad: 11, switchAgent: 11 });
      expect(net.sql.filter((sql) => /as trace_p50/.test(sql))).toHaveLength(2);

      expect((await requestsOf(pick("alpha"))).searches).toBe(0);
    });

    it("calls the duration unknown when only the counts were cut short, and asks nothing for it", async () => {
      net.hits = noRuns;
      net.partial = /^SELECT approx_distinct/;
      expect((await requestsOf(open)).searches).toBe(10);
      expect(tile("task-duration")).toContain("latencyPartial");
      expect(tile("traces")).toContain("37");
    });

    it.each([/as request_count/, /as agent_tokens/])(
      "times the traces when the whole counts have no agent run and only %s was cut short",
      async (partial) => {
        net.rowsOf = (sql) => (/as trace_p50/.test(sql) ? [timed] : undefined);
        net.hits = noRuns;
        net.partial = partial;
        expect((await requestsOf(open)).searches).toBe(11);
        expect(tile("task-duration")).toMatch(/3(\.0+)?\s*s/);
      },
    );

    it("shows no duration of nested runs as one of tasks when the schema did not load", async () => {
      // One run of 10 s with three subagents of 100 ms: only the main agent's name tells them apart.
      net.hits = noRuns;
      const micros = (sql: string) => (/gen_ai_root_agent_name/.test(sql) ? 10_000_000 : 100_000);
      net.rowsOf = (sql) =>
        /as run_p50/.test(sql)
          ? [{ trace_count: 1, run_p50: micros(sql), run_p95: micros(sql) }]
          : undefined;
      net.columns = ["gen_ai_agent_name", "gen_ai_root_agent_name"];
      net.schemaFails = true;
      await requestsOf(open);
      expect(tile("task-duration")).not.toMatch(/100\s*ms/);
      expect(tile("task-duration")).toContain("taskDurationNotLoaded");

      net.schemaFails = false;
      void (page.vm as any).refresh();
      await settle();
      expect(tile("task-duration")).toMatch(/10(\.0+)?\s*s/);
    });

    it("says why there is no duration when no trace has a usable one, and asks again on a return", async () => {
      net.hits = noRuns;
      await requestsOf(open);
      expect(tile("task-duration")).toContain("taskDurationNoData");
      await requestsOf(pick("beta"));
      expect((await requestsOf(pick("alpha"))).searches).toBe(1 + 3);
    });

    it("asks nothing more for a window without traces", async () => {
      net.hits = [];
      await requestsOf(open);
      expect(net.sql.some((sql) => /as trace_p50/.test(sql))).toBe(false);
    });

    it("asks for the traces again on a return when their query failed", async () => {
      net.hits = noRuns;
      net.fail = { sql: /as trace_p50/, message: "timeout" };
      await requestsOf(open);
      expect(tile("task-duration")).toContain("taskDurationNotLoaded");
      expect(tile("traces")).toContain("37");
      net.fail = null;
      await requestsOf(pick("beta"));
      const from = net.sql.length;
      await requestsOf(pick("alpha"));
      expect(net.sql.slice(from).filter((sql) => /as trace_p50/.test(sql))).toHaveLength(1);
    });

    it("never names the time to first token when the schema lacks its column", async () => {
      net.columns = ["gen_ai_response_model", "trace_id"];
      expect((await requestsOf(open)).searches).toBe(10);
      expect(net.sql.some((sql) => TTFT.test(sql))).toBe(false);
      expect(tile("ttft")).toContain("timeToFirstTokenNoData");
    });

    it("asks both totals once more when only the server knows that the column is missing", async () => {
      net.fail = { sql: TTFT, message: noColumn };
      expect((await requestsOf(open)).searches).toBe(12);
      expect(tile("traces")).toContain("37");
      expect(tile("ttft")).toContain("timeToFirstTokenNoData");
    });

    it.each(["Search query timed out", "Too many requests", "No field named other. Valid: x"])(
      "asks nothing again after another failure, and says it failed: %s",
      async (message) => {
        net.fail = { sql: TTFT, message };
        open();
        await settle();
        expect(kpiQueries(0)).toBe(1);
        expect(net.sql.filter((sql) => /^SELECT approx_distinct/.test(sql))).toHaveLength(1);
        expect(page.find('[data-test="llm-insights-empty-error"]').text()).toContain(message);
        expect(page.find('[data-test="llm-insights-kpi-ttft"]').exists()).toBe(false);
      },
    );

    it("calls an answer cut short partial, not without a time to first token", async () => {
      net.partial = /^SELECT approx_distinct/;
      expect((await requestsOf(open)).searches).toBe(10);
      expect(tile("ttft")).toContain("latencyPartial");
      expect(tile("ttft")).not.toContain("timeToFirstTokenNoData");
    });
  });

  it("shows partial KPI numbers with a warning, and asks again on return until they are whole", async () => {
    const chip = () => page.find('[data-test="llm-partial-chip"]').exists();
    for (const cutShort of [/as request_count/, /^SELECT approx_distinct/]) {
      net.partial = cutShort;
      open();
      await settle();
      expect(page.find('[data-test="llm-insights-kpi-traces"]').text()).toContain("37");
      expect(chip()).toBe(true);

      net.partial = null;
      pick("beta")();
      await settle();
      expect(chip()).toBe(false);

      let from = net.sql.length;
      pick("alpha")();
      await settle();
      expect(kpiQueries(from)).toBe(1);
      expect(chip()).toBe(false);

      pick("beta")();
      await settle();
      from = net.sql.length;
      pick("alpha")();
      await settle();
      expect(kpiQueries(from)).toBe(0);
      page.unmount();
      clearInsightsCaches();
    }
    open();
  });

  it("asks again on return for a chart whose answer the server marked partial, until it is whole", async () => {
    const TREND = /as output_tokens/;
    const trends = async (action: () => unknown) => {
      const from = net.sql.length;
      await action();
      await settle();
      return net.sql.slice(from).filter((sql) => TREND.test(sql)).length;
    };
    net.serverPartial = TREND;
    expect(await trends(open)).toBe(1);
    net.serverPartial = null;
    expect(await trends(pick("beta"))).toBe(1);
    expect(await trends(pick("alpha"))).toBe(1);
    expect(await trends(pick("beta"))).toBe(0);
    expect(await trends(pick("alpha"))).toBe(0);
  });

  it("calls the window empty only on a whole answer", async () => {
    const empty = () => page.find('[data-test="llm-insights-empty"]').exists();
    net.hits = [];
    net.partial = /as request_count/;
    open();
    await settle();
    expect(empty()).toBe(false);
    expect(page.find('[data-test="llm-partial-chip"]').exists()).toBe(true);

    net.partial = null;
    void (page.vm as any).refresh();
    await settle();
    expect(empty()).toBe(true);
  });

  it("keeps the warning with the partial numbers when a refresh is cancelled", async () => {
    net.hits = [];
    net.partial = /as request_count/;
    open();
    await settle();

    net.hold = /as request_count/;
    void (page.vm as any).refresh();
    await settle();
    expect(net.held).toHaveLength(1);
    (page.vm as any).cancel();
    await settle();
    expect(page.find('[data-test="llm-insights-empty"]').exists()).toBe(false);
    expect(page.find('[data-test="llm-insights-kpi-traces"]').exists()).toBe(true);
    expect(page.find('[data-test="llm-partial-chip"]').exists()).toBe(true);
  });

  it("a refresh never keeps the versions a request from before it answers with", async () => {
    net.holdVersions = true;
    open();
    await settle();
    expect(net.heldVersions).toHaveLength(1);

    net.version = "2";
    void (page.vm as any).refresh();
    await settle();
    // Another agent asks for the same list while the old request still runs.
    pick("beta")();
    await settle();
    net.holdVersions = false;
    net.heldVersions.forEach((answer) => answer());
    await settle();
    expect(versionsShown()).toEqual(["beta@2"]);

    pick("alpha")();
    await settle();
    expect(versionsShown()).toEqual(["alpha@2"]);
  });

  describe("cost and token queries, whose SQL depends on agent-only usage", () => {
    const AGENT_USAGE = /agent_tokens/;
    /** The three panels' queries since `from`: the cost trend, the token trend and the cost attribution. */
    const usageQueries = (from = 0) =>
      net.sql
        .slice(from)
        .filter((sql) => /as model,.* as cost|as output_tokens|AS unpriced/s.test(sql));
    const pending = () => page.findAll('[data-test="llm-panel-pending"]').length;
    const agentRow = [{ ts: "2026-10-12T09:50:00", agent_tokens: 10, agent_cost: 1 }];

    it.each([
      { name: "none", hits: [], results: {}, union: false },
      { name: "some", hits: agentRow, results: {}, union: true },
      // The rows that were cut off may have had some.
      { name: "a partial answer", hits: [], results: { is_partial: true }, union: true },
    ])("asks each once, after the page knows: $name", async ({ hits, results, union }) => {
      net.hold = AGENT_USAGE;
      open();
      await settle();
      expect(usageQueries()).toEqual([]);
      expect(pending()).toBe(2);

      net.held[0](hits, results);
      await settle();
      expect(usageQueries()).toHaveLength(3);
      expect(usageQueries().map((sql) => sql.includes("UNION ALL"))).toEqual(Array(3).fill(union));
      expect(pending()).toBe(0);
    });

    it("asks nothing for the previous agent when its panels come back before the page knows", async () => {
      // Partial answers are not cached, so a panel that asked again for the old agent would be seen.
      net.partial = /as model,.* as cost|as output_tokens|AS unpriced/s;
      open();
      await settle();
      expect(usageQueries()).toHaveLength(3);

      const from = net.sql.length;
      net.hold = AGENT_USAGE;
      pick("beta")();
      await settle();
      expect(usageQueries(from)).toEqual([]);
      net.held[0]([]);
      await settle();
      expect(usageQueries(from)).toHaveLength(3);
      expect(usageQueries(from).every((sql) => sql.includes("'beta'"))).toBe(true);
    });

    it("decides again for every load, and an older load's late answer decides nothing", async () => {
      net.hold = AGENT_USAGE;
      open();
      await settle();
      net.held[0](agentRow);
      await settle();
      const first = net.sql.length;

      pick("beta")();
      await settle();
      const later = {
        startTime: WINDOW.startTime + 60_000_000,
        endTime: WINDOW.endTime + 60_000_000,
      };
      void (page.vm as any).refresh(later.startTime, later.endTime, false);
      await settle();
      expect(net.held).toHaveLength(3);
      net.held[1](agentRow);
      await settle();
      expect(usageQueries(first)).toEqual([]);
      expect(pending()).toBe(2);

      net.held[2]([]);
      await settle();
      expect(usageQueries(first)).toHaveLength(3);
      expect(usageQueries(first).some((sql) => sql.includes("UNION ALL"))).toBe(false);
    });

    it("Cancel stops the three panels before they ask, and the next refresh asks each once", async () => {
      open();
      await settle();
      const shown = () => ({
        pending: pending(),
        cancelled: page.findAll('[data-test="llm-panel-cancelled"]').length,
        costTrend: page
          .findAllComponents(PanelSchemaRenderer)
          .some((panel) => /cost-trend/.test(panel.props("panelSchema").id)),
        attribution: page.findComponent({ name: "LLMCostAttribution" }).html(),
      });
      expect(shown()).toMatchObject({ pending: 0, cancelled: 0, costTrend: true });
      const stopped = {
        ...{ pending: 0, cancelled: 2, costTrend: false },
        attribution: expect.stringContaining("emptyState.searchCancelled.title"),
      };

      const minutesLater = (minutes: number) =>
        [WINDOW.startTime, WINDOW.endTime].map((time) => time + minutes * 60_000_000);
      const from = net.sql.length;
      net.hold = AGENT_USAGE;
      void (page.vm as any).refresh(...minutesLater(1));
      await settle();
      expect(pending()).toBe(2);
      (page.vm as any).cancel();
      await settle();
      expect(shown()).toEqual(stopped);
      net.held[0](agentRow);
      await settle();
      expect(shown()).toEqual(stopped);
      expect(usageQueries(from)).toEqual([]);

      void (page.vm as any).refresh(...minutesLater(2));
      await settle();
      expect(pending()).toBe(2);
      net.held[1]([]);
      await settle();
      expect(pending()).toBe(0);
      expect(usageQueries(from)).toHaveLength(3);
    });
  });

  it("a refresh during a switch asks every panel again, cached or not", async () => {
    open();
    await settle();
    pick("beta")();
    await settle();
    const { searches } = await requestsOf(async () => {
      pick("alpha")();
      await nextTick();
      void (page.vm as any).refresh();
    });
    expect(searches).toBe(10);
  });
});
