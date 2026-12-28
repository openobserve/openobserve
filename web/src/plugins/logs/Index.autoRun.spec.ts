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

import { describe, expect, it, beforeEach, vi, afterEach, Mock } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";

import { initializeLogsIndexDom } from "@/test/unit/helpers/logsIndex";
import Index from "@/plugins/logs/Index.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
vi.mock("@/stores", async () => {
  const { default: store } = await import("@/test/unit/helpers/store");
  return { default: store };
});
import { createRouter, createMemoryHistory } from "vue-router";

const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: "/", name: "home", component: { template: "<div />" } },
    { path: "/logs", name: "logs", component: { template: "<div />" } },
  ],
});
import { getFieldsFromQuery, getStreamFromQuery } from "@/utils/query/sqlUtils";
import { useLogsAutoRun } from "@/composables/useLogs/logsAutoRun";
import { REFRESH_QUERY_ORIGIN } from "@/composables/useLogs/logsRowNav";
import { urlWriteMode } from "@/composables/useLogs/useLogsUrl";
import { saveLogsStreamType } from "@/utils/streamPersist";
import searchService from "@/services/search";

initializeLogsIndexDom();

const loaderCalls = vi.hoisted(() => [] as string[]);
const loadRuns = vi.hoisted(() => [] as Promise<unknown>[]);
const gridSearches = vi.hoisted(() => ({ stub: false, calls: [] as unknown[][] }));
vi.mock("@/composables/useLogs", async () => {
  const actual =
    await vi.importActual<typeof import("@/composables/useLogs")>("@/composables/useLogs");

  return {
    ...actual,
    default: (...args: Parameters<typeof actual.default>) => {
      const api = actual.default(...args);
      return {
        ...api,
        loadLogsData: (...loadArgs: Parameters<typeof api.loadLogsData>) => {
          loaderCalls.push("logs");
          const run = api.loadLogsData(...loadArgs);
          loadRuns.push(run);
          return run;
        },
        loadVisualizeData: () => {
          loaderCalls.push("visualize");
          return api.loadVisualizeData();
        },
        runGridSearch: (...gridArgs: Parameters<typeof api.runGridSearch>) => {
          if (!gridSearches.stub) return api.runGridSearch(...gridArgs);
          gridSearches.calls.push(gridArgs);
          return Promise.resolve();
        },
      };
    },
    clearSearchObj: vi.fn(),
  };
});

vi.mock("@/composables/useLogs/usePatterns", () => ({
  default: () => ({
    extractPatterns: vi.fn().mockResolvedValue(undefined),
    patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
  }),
  patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
}));

vi.mock("@/plugins/logs/drilldown/LogsDrillDown.vue", () => ({
  __esModule: true,
  default: {
    name: "LogsDrillDown",
    props: {
      streamName: null,
      streamType: null,
      range: null,
      baseFilter: null,
      fields: null,
      samples: null,
      pinned: null,
      selection: null,
      preset: null,
      runKey: Number,
    },
    template: '<div data-test="drill-down-dashboard-stub" />',
  },
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: vi.fn(async () => ({
      list: [{ name: "k8s_json", stream_type: "logs", stats: { doc_time_max: 0 }, schema: [] }],
    })),
    getStream: vi.fn(async () => ({ name: "k8s_json", schema: [{ name: "_timestamp" }] })),
    prefetchStreamSchema: vi.fn(),
    isStreamExists: vi.fn(() => true),
    isStreamFetched: vi.fn(() => true),
    getMultiStreams: vi.fn(async () => []),
  }),
}));

describe("Logs Index — first landing and URL loads (item 2)", { timeout: 30000 }, () => {
  let wrapper: any;
  const org = store.state.selectedOrganization.identifier;
  const originalZoConfig = { ...store.state.zoConfig };

  const land = async (query: Record<string, string>, zoConfig: Record<string, unknown>) => {
    store.state.zoConfig = { ...originalZoConfig, ...zoConfig };
    (store.state as any).logs = { isInitialized: false, logs: {} };
    vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
    (getFieldsFromQuery as Mock).mockResolvedValue({ fields: [], filters: [], streamName: "" });
    await router.replace({ name: "logs", query: { org_identifier: org, ...query } });
    loadRuns.length = 0;
    wrapper = mount(Index, {
      attachTo: "#app",
      global: { provide: { store }, plugins: [i18n, router] },
    });
    const logs = vi.fn();
    wrapper.vm.autoRun.setExecutors({ logs });
    await vi.waitFor(() => expect(loadRuns.length).toBeGreaterThan(0), { timeout: 10000 });
    await Promise.allSettled(loadRuns);
    await vi.waitFor(() => expect(wrapper.vm.autoRun.engine.hasPendingRequest()).toBe(false));
    await flushPromises();
    expect(wrapper.vm.searchObj.data.stream.streamLists.length).toBeGreaterThan(0);
    return logs;
  };

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(async () => {
    wrapper?.unmount();
    store.state.zoConfig = originalZoConfig;
    vi.restoreAllMocks();
    localStorage.clear();
    await router.replace({ path: router.currentRoute.value.path, query: {} });
  });

  // The auto-run object lives as long as the app, so a run it still held would keep the page in memory.
  it("drops the page's runs when the page closes", async () => {
    const logs = await land({}, { auto_query_enabled: true, query_on_stream_selection: true });
    const { autoRun } = wrapper.vm;
    expect(autoRun.executors.logs).toBe(logs);
    wrapper.unmount();
    wrapper = null;
    await flushPromises();
    expect(autoRun.executors.logs).not.toBe(logs);
  });

  it("the stream-list skeleton clears once the first load ends, even when no list arrived", async () => {
    await land({}, { auto_query_enabled: true, query_on_stream_selection: true });
    wrapper.vm.searchObj.data.streamResults = {};
    await nextTick();
    expect(wrapper.vm.streamListPending).toBe(false);
  });

  it("#14759: Auto Run off restores the last stream and runs nothing", async () => {
    localStorage.setItem("oo_toggle_auto_run", "false");
    localStorage.setItem(`oo_logs_selected_stream_logs_${org}`, '["k8s_json"]');
    const logs = await land(
      {},
      { auto_query_enabled: true, query_on_stream_selection: true, auto_query_max_scan_mb: 0 },
    );
    expect(wrapper.vm.searchObj.data.stream.selectedStream).toEqual(["k8s_json"]);
    expect(logs).not.toHaveBeenCalled();
    expect(wrapper.vm.searchObj.meta.searchApplied).toBe(false);
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="logs-search-apply-search-text"]').exists()).toBe(true),
    );
  });

  it("a landing that runs nothing lets the user's first search push history", async () => {
    localStorage.setItem("oo_toggle_auto_run", "false");
    localStorage.setItem(`oo_logs_selected_stream_logs_${org}`, '["k8s_json"]');
    await router.replace({ name: "home" });
    const logs = await land(
      {},
      { auto_query_enabled: true, query_on_stream_selection: true, auto_query_max_scan_mb: 0 },
    );
    expect(logs).not.toHaveBeenCalled();
    const current = router.currentRoute.value.query;
    expect(urlWriteMode(current, { ...current, stream: "k8s_json", query: "ZWRpdGVk" })).toBe(
      "push",
    );
  });

  it.each([
    ["licensed", {}, "traces"],
    ["locked", { traces: "locked" }, "logs"],
  ])("restores a remembered traces type only while traces is %s", async (_s, features, type) => {
    saveLogsStreamType(org, "traces");
    await land({}, { auto_query_enabled: true, query_on_stream_selection: true, features });
    expect(wrapper.vm.searchObj.data.stream.streamType).toBe(type);
  });

  it("#17289: a stream_type in the URL applies to that visit only and is not remembered", async () => {
    const aqe = { auto_query_enabled: true, query_on_stream_selection: true };
    await land({ stream_type: "traces" }, aqe);
    expect(wrapper.vm.searchObj.data.stream.streamType).toBe("traces");
    expect(localStorage.getItem(`oo_logs_stream_type_${org}`)).toBeNull();
    wrapper.unmount();
    await land({}, aqe);
    expect(wrapper.vm.searchObj.data.stream.streamType).toBe("logs");
  });

  it("AQE=false: no restore and no preselect, as today", async () => {
    localStorage.setItem(`oo_logs_selected_stream_logs_${org}`, '["k8s_json"]');
    const logs = await land(
      {},
      { auto_query_enabled: false, query_on_stream_selection: true, auto_query_max_scan_mb: 500 },
    );
    expect(wrapper.vm.searchObj.data.stream.selectedStream).toEqual([]);
    expect(logs).not.toHaveBeenCalled();
  });

  it("a URL naming an unreadable stream shows the error state and sends no search (AC3.2)", async () => {
    const logs = await land(
      { stream: "secret_stream", stream_type: "logs", period: "15m" },
      { auto_query_enabled: true, query_on_stream_selection: true },
    );
    expect(wrapper.vm.searchObj.data.stream.selectedStream).toEqual([]);
    expect(wrapper.vm.searchObj.data.filterErrMsg).toContain("secret_stream");
    expect(logs).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="logs-search-filter-error-message"]').exists()).toBe(true),
    );
  });

  it("draws a URL stream's field list as loading, never empty, from the first render until its fields load", async () => {
    store.state.zoConfig = {
      ...originalZoConfig,
      auto_query_enabled: true,
      query_on_stream_selection: true,
    };
    (store.state as any).logs = { isInitialized: false, logs: {} };
    vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
    (getFieldsFromQuery as Mock).mockResolvedValue({ fields: [], filters: [], streamName: "" });
    await router.replace({
      name: "logs",
      query: { org_identifier: org, stream: "k8s_json", stream_type: "logs", period: "15m" },
    });
    loadRuns.length = 0;
    wrapper = mount(Index, {
      attachTo: "#app",
      global: { provide: { store }, plugins: [i18n, router] },
    });
    expect(wrapper.vm.searchObj.loadingStream).toBe(true);
    wrapper.vm.autoRun.setExecutors({ logs: vi.fn() });
    await vi.waitFor(() => expect(loadRuns.length).toBeGreaterThan(0), { timeout: 10000 });
    await Promise.allSettled(loadRuns);
    await flushPromises();
    expect(wrapper.vm.searchObj.loadingStream).toBe(false);
  });

  it("a readable URL stream is an entry point: it runs once even with Auto Run off", async () => {
    localStorage.setItem("oo_toggle_auto_run", "false");
    const logs = await land(
      { stream: "k8s_json", stream_type: "logs", period: "15m" },
      { auto_query_enabled: true, query_on_stream_selection: true, auto_query_max_scan_mb: 0 },
    );
    await vi.waitFor(() => expect(logs).toHaveBeenCalledTimes(1));
    expect(logs.mock.calls[0][0]).toMatchObject({ reason: "url", kind: "entry" });
  });

  describe("re-applied query links (AI chat, search history)", () => {
    const reApply = async (
      query: Record<string, string>,
      zoConfig: Record<string, unknown> = {},
      logs?: Mock,
    ) => {
      store.state.zoConfig = { ...originalZoConfig, auto_query_enabled: true, ...zoConfig };
      (store.state as any).logs = { isInitialized: false, logs: {} };
      vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
      (getFieldsFromQuery as Mock).mockResolvedValue({ fields: [], filters: [], streamName: "" });
      await router.replace({ name: "logs", query: { org_identifier: org, ...query } });
      wrapper = mount(Index, {
        attachTo: "#app",
        global: { provide: { store }, plugins: [i18n, router] },
      });
      if (logs) wrapper.vm.autoRun.setExecutors({ logs });
      await vi.waitFor(
        () => expect(wrapper.vm.searchObj.data.stream.streamLists.length).toBeGreaterThan(0),
        { timeout: 10000 },
      );
      await flushPromises();
    };

    it.each(["ai_chat_query", "search_history_re_apply"])(
      "%s naming a missing stream shows stream-not-found",
      async (type) => {
        await reApply({ type, stream: "app_query_metrics", stream_type: "logs", period: "15m" });
        expect(wrapper.vm.searchObj.data.stream.selectedStream).toEqual([]);
        expect(wrapper.vm.searchObj.data.filterErrMsg).toContain("app_query_metrics");
        await vi.waitFor(() =>
          expect(wrapper.find('[data-test="logs-search-filter-error-message"]').exists()).toBe(
            true,
          ),
        );
      },
    );

    it.each(["ai_chat_query", "search_history_re_apply"])(
      "%s naming an existing stream selects it with no error",
      async (type) => {
        await reApply({ type, stream: "k8s_json", stream_type: "logs", period: "15m" });
        expect(wrapper.vm.searchObj.data.stream.selectedStream).toEqual(["k8s_json"]);
        expect(wrapper.vm.searchObj.data.filterErrMsg).toBe("");
      },
    );

    it.each(["ai_chat_query", "search_history_re_apply"])(
      "%s loaded without running shows the run-query prompt, not an empty result grid",
      async (type) => {
        await reApply(
          { type, stream: "k8s_json", stream_type: "logs", period: "15m" },
          { auto_query_enabled: false, query_on_stream_selection: true },
        );
        await vi.waitFor(() =>
          expect(wrapper.vm.searchObj.data.stream.selectedStreamFields.length).toBeGreaterThan(0),
        );
        await flushPromises();
        expect(wrapper.vm.searchObj.meta.searchApplied).toBe(false);
        expect(wrapper.find('[data-test="logs-search-apply-search-text"]').exists()).toBe(true);
        expect(wrapper.find('[data-test="logs-search-search-result"]').exists()).toBe(false);
      },
    );

    it("a search Auto Run starts during a re-apply keeps its hits", async () => {
      const logs = vi.fn(async () => {
        wrapper.vm.searchObj.data.queryResults = { hits: [{ _timestamp: 1, body: "row" }] };
        wrapper.vm.searchObj.meta.searchApplied = true;
      });
      await reApply(
        { type: "search_history_re_apply", stream: "k8s_json", stream_type: "logs", period: "15m" },
        { auto_query_enabled: true, query_on_stream_selection: false },
        logs,
      );
      await vi.waitFor(() =>
        expect(wrapper.vm.searchObj.data.stream.selectedStreamFields.length).toBeGreaterThan(0),
      );
      await vi.waitFor(() => expect(logs).toHaveBeenCalled());
      await flushPromises();
      expect(wrapper.vm.searchObj.data.queryResults.hits).toHaveLength(1);
      expect(wrapper.find('[data-test="logs-search-apply-search-text"]').exists()).toBe(false);
    });

    it("a search Auto Run starts during a re-apply keeps loading, not the run-query prompt, while it is pending", async () => {
      const logs = vi.fn(() => {
        wrapper.vm.searchObj.loading = true;
        return new Promise(() => {});
      });
      await reApply(
        { type: "search_history_re_apply", stream: "k8s_json", stream_type: "logs", period: "15m" },
        { auto_query_enabled: true, query_on_stream_selection: false },
        logs,
      );
      await vi.waitFor(() =>
        expect(wrapper.vm.searchObj.data.stream.selectedStreamFields.length).toBeGreaterThan(0),
      );
      await vi.waitFor(() => expect(logs).toHaveBeenCalled());
      await flushPromises();
      expect(wrapper.vm.searchObj.loading).toBe(true);
      expect(wrapper.find('[data-test="logs-search-apply-search-text"]').exists()).toBe(false);
    });

    it("a re-applied query loaded without running lets the user's edited run push history", async () => {
      await router.replace({ name: "home" });
      await reApply({
        type: "search_history_re_apply",
        stream: "k8s_json",
        stream_type: "logs",
        period: "15m",
      });
      await vi.waitFor(() =>
        expect(wrapper.vm.searchObj.data.stream.selectedStreamFields.length).toBeGreaterThan(0),
      );
      await flushPromises();
      const current = router.currentRoute.value.query;
      expect(urlWriteMode(current, { ...current, query: "ZWRpdGVk" })).toBe("push");
    });

    it("an ai_chat_query link opened on a loaded page shows stream-not-found", async () => {
      await reApply({ stream: "k8s_json", stream_type: "logs", period: "15m" });
      await router.replace({
        name: "logs",
        query: {
          org_identifier: org,
          type: "ai_chat_query",
          stream: "app_query_metrics",
          stream_type: "logs",
          period: "15m",
        },
      });
      await vi.waitFor(() =>
        expect(wrapper.vm.searchObj.data.filterErrMsg).toContain("app_query_metrics"),
      );
      expect(wrapper.vm.searchObj.data.stream.selectedStream).toEqual([]);
    });

    it("re-applying an existing stream after a missing one clears the not-found error", async () => {
      await reApply({
        type: "ai_chat_query",
        stream: "app_query_metrics",
        stream_type: "logs",
        period: "15m",
      });
      expect(wrapper.vm.searchObj.data.filterErrMsg).toContain("app_query_metrics");
      await router.replace({
        name: "logs",
        query: {
          org_identifier: org,
          type: "search_history_re_apply",
          stream: "k8s_json",
          stream_type: "logs",
          period: "15m",
        },
      });
      await vi.waitFor(() =>
        expect(wrapper.vm.searchObj.data.stream.selectedStream).toEqual(["k8s_json"]),
      );
      await flushPromises();
      expect(wrapper.vm.searchObj.data.filterErrMsg).toBe("");
    });
  });

  describe("entry points and explicit runs after landing", () => {
    const ready = async (zoConfig: Record<string, unknown> = {}) => {
      const logs = await land(
        { stream: "k8s_json", stream_type: "logs", period: "15m" },
        { auto_query_enabled: true, query_on_stream_selection: true, ...zoConfig },
      );
      const histogram = vi.fn();
      const patterns = vi.fn();
      const visualize = vi.fn();
      wrapper.vm.autoRun.setExecutors({ histogram, patterns, visualize });
      expect(logs.mock.calls.some((call: any[]) => call[0].reasons.includes("url"))).toBe(true);
      const engine = wrapper.vm.autoRun.engine;
      const landed = engine.currentGeneration("grid");
      if (landed) engine.settleGeneration(landed.id);
      logs.mockClear();
      return { logs, histogram, patterns, visualize };
    };

    it("auto-refresh ticks go through requestRun and pause while results are stale (P3)", async () => {
      const { logs } = await ready();
      const engine = wrapper.vm.autoRun.engine;
      const landed = engine.currentGeneration("grid");
      wrapper.vm.searchObj.meta.executed = {
        generation: landed.id,
        signature: wrapper.vm.autoRun.readSignature(),
        req: {},
        complete: true,
      };
      wrapper.vm.searchObj.meta.consentedScope = null;
      vi.useFakeTimers();
      try {
        wrapper.vm.searchObj.meta.refreshInterval = 5;
        wrapper.vm.refreshData();
        const refreshes = () =>
          logs.mock.calls.filter((call: any[]) => call[0].reason === "refresh").length;
        await vi.advanceTimersByTimeAsync(5001);
        expect(refreshes()).toBe(1);
        engine.settleGeneration(engine.currentGeneration("grid").id);

        wrapper.vm.searchObj.data.query = "level='error'";
        await vi.advanceTimersByTimeAsync(5001);
        expect(refreshes()).toBe(1);
        expect(engine.hasMissedTick()).toBe(true);
      } finally {
        wrapper.vm.searchObj.meta.refreshInterval = 0;
        wrapper.vm.refreshData();
        vi.useRealTimers();
      }
    });

    it("only a refresh tick tags its grid query with the refresh origin", async () => {
      const setExecutors = vi.spyOn(useLogsAutoRun(), "setExecutors");
      await ready();
      const executeGridRun = setExecutors.mock.calls.find((c) => c[0].logs && c[0].visualize)?.[0]
        .logs;
      expect(executeGridRun).toBeTypeOf("function");
      const generation = wrapper.vm.autoRun.engine.currentGeneration("grid");
      const run = (reason: string) =>
        executeGridRun!({
          generation,
          reason,
          reasons: [reason],
          kind: "refinement",
          op: "full",
          signature: wrapper.vm.autoRun.readSignature(),
          target: "live",
        } as any);
      gridSearches.stub = true;
      gridSearches.calls.length = 0;
      try {
        await run("refresh");
        await run("explicit");
        expect(gridSearches.calls.map((args) => args[2])).toEqual([
          REFRESH_QUERY_ORIGIN,
          undefined,
        ]);
      } finally {
        gridSearches.stub = false;
        setExecutors.mockRestore();
      }
    });

    it("turning auto-refresh off runs the query once, since live ticks fetch no total", async () => {
      const { logs } = await ready();
      wrapper.vm.searchObj.meta.refreshInterval = 5;
      wrapper.vm.onChangeInterval();
      await flushPromises();
      logs.mockClear();
      wrapper.vm.searchObj.meta.refreshInterval = 0;
      wrapper.vm.onChangeInterval();
      await flushPromises();
      expect(logs.mock.calls.map((c: any[]) => c[0].reason)).toEqual(["explicit"]);
      logs.mockClear();
      wrapper.vm.onChangeInterval();
      await flushPromises();
      expect(logs).not.toHaveBeenCalled();
    });

    it("turning auto-refresh off never runs unsaved editor edits", async () => {
      const { logs } = await ready();
      wrapper.vm.searchObj.meta.refreshInterval = 5;
      wrapper.vm.onChangeInterval();
      await flushPromises();
      logs.mockClear();
      wrapper.vm.searchObj.data.query = "level = ";
      wrapper.vm.autoRun.engine.markEditorDirty();
      wrapper.vm.searchObj.meta.refreshInterval = 0;
      wrapper.vm.onChangeInterval();
      await flushPromises();
      expect(logs).not.toHaveBeenCalled();
      expect(wrapper.vm.searchObj.meta.editorDirty).toBe(true);
    });

    it("pagination and page size are explicit page runs", async () => {
      const { logs } = await ready();
      wrapper.vm.searchObj.meta.refreshInterval = 0;
      wrapper.vm.searchObj.meta.jobId = "";
      await wrapper.vm.getMoreData();
      await wrapper.vm.getMoreDataRecordsPerPage();
      expect(logs.mock.calls.map((c: any[]) => [c[0].reason, c[0].op])).toEqual([
        ["pagination", "page"],
        ["page-size", "page"],
      ]);
    });

    it("the histogram reveal sends a histogram request and no hits request (C14)", async () => {
      const { logs, histogram } = await ready();
      wrapper.vm.searchObj.data.queryResults = { hits: [{ a: 1 }] };
      wrapper.vm.searchObj.meta.jobId = "";
      const request = vi.spyOn(wrapper.vm.autoRun, "request");
      wrapper.vm.searchObj.meta.showHistogram = false;
      await flushPromises();
      wrapper.vm.searchObj.meta.histogramDirtyFlag = true;
      await flushPromises();
      wrapper.vm.searchObj.meta.showHistogram = true;
      await flushPromises();
      await vi.waitFor(() => expect(histogram).toHaveBeenCalledTimes(1));
      expect(wrapper.vm.autoRun.engine.hasPendingRequest()).toBe(false);
      expect(request.mock.results.map((r: any) => r.value)).toEqual(["scheduled"]);
      expect(logs).not.toHaveBeenCalled();
    });

    it("hiding and re-showing a current histogram keeps its counts for later pages", async () => {
      const { logs, histogram } = await ready();
      const aggs = [{ zo_sql_key: "2026-10-29T10:00:00", zo_sql_num: 3600000 }];
      wrapper.vm.searchObj.data.queryResults = { hits: [{ a: 1 }], aggs };
      wrapper.vm.searchObj.meta.jobId = "";
      wrapper.vm.searchObj.meta.histogramDirtyFlag = false;
      wrapper.vm.searchObj.meta.showHistogram = false;
      await flushPromises();
      wrapper.vm.searchObj.meta.showHistogram = true;
      await flushPromises();
      expect(wrapper.vm.searchObj.data.queryResults.aggs).toEqual(aggs);
      expect(histogram).not.toHaveBeenCalled();
      expect(logs).not.toHaveBeenCalled();
    });

    it("keep-alive reactivation on Visualize is a guarded visualize-restore (C21)", async () => {
      const { visualize } = await ready();
      wrapper.vm.searchObj.meta.logsVisualizeToggle = "visualize";
      await wrapper.vm.handleActivation();
      await vi.waitFor(() => expect(visualize).toHaveBeenCalledTimes(1));
      expect(visualize.mock.calls[0][0]).toMatchObject({
        reason: "visualize-restore",
        kind: "entry",
      });
    });

    describe("toggling to Visualize with no reusable Logs results (o2-enterprise#3701)", () => {
      const toggleToVisualize = async () => {
        await ready();
        vi.spyOn(searchService, "result_schema").mockResolvedValue({
          data: { group_by: [], projections: ["_timestamp"], timeseries_field: null },
        } as any);
        const engine = wrapper.vm.autoRun.engine;
        const landed = engine.currentGeneration("grid");
        wrapper.vm.searchObj.meta.logsVisualizeToggle = "visualize";
        await vi.waitFor(() => expect(engine.currentGeneration("grid").id).not.toBe(landed.id), {
          timeout: 10000,
        });
        return engine.currentGeneration("grid");
      };
      // The Visualize chart mounts lazily and reads the stream too, so call counts do not mark the copy.
      const copied = () =>
        vi.waitFor(() => expect(wrapper.vm.visualizeChartData.queries?.[0]?.query).toBeTruthy());

      afterEach(() => {
        (getStreamFromQuery as Mock).mockReset();
      });

      it("records the chart load the toggle starts once it ends", async () => {
        (getStreamFromQuery as Mock).mockResolvedValue("k8s_json");
        const run = await toggleToVisualize();
        expect(run.op).toBe("visualize");
        expect(wrapper.vm.autoRun.hasPanelRun(run.id)).toBe(true);
        await copied();
        await flushPromises();

        const loading = wrapper.vm.$.provides.variablesAndPanelsDataLoadingState;
        loading.panels = { ...loading.panels, chart: true };
        await nextTick();
        expect(wrapper.vm.searchObj.meta.runOutcome.visualize).toBe("running");
        loading.panels = { ...loading.panels, chart: false };
        await nextTick();

        expect(wrapper.vm.autoRun.hasPanelRun(run.id)).toBe(false);
        expect(wrapper.vm.searchObj.meta.runOutcome.visualize).toBe("complete");
        expect(wrapper.vm.searchObj.meta.executedPanel).toMatchObject({
          surface: "visualize",
          generation: run.id,
          complete: true,
        });
      });

      it("closes the run as failed when the toggle flow throws after opening it", async () => {
        (getStreamFromQuery as Mock)
          .mockResolvedValueOnce("k8s_json")
          .mockRejectedValueOnce(new Error("stream lookup failed"));
        const run = await toggleToVisualize();
        expect(run.op).toBe("visualize");
        await vi.waitFor(() =>
          expect(wrapper.vm.searchObj.meta.runOutcome.visualize).toBe("failed"),
        );
        expect(wrapper.vm.autoRun.hasPanelRun(run.id)).toBe(false);
        expect(run.settled).toBe(true);
        expect(wrapper.vm.searchObj.meta.executedPanel).toBeNull();
      });

      it("records the config the toggle handed the chart, not one edited before its load starts", async () => {
        (getStreamFromQuery as Mock).mockResolvedValue("k8s_json");
        const run = await toggleToVisualize();
        await copied();
        await flushPromises();
        const handed = wrapper.vm.autoRun.panelSignature("visualize");

        const config = wrapper.vm.dashboardPanelData.data.config;
        config.connect_nulls = !config.connect_nulls;
        await nextTick();
        expect(wrapper.vm.autoRun.panelSignature("visualize")).not.toBe(handed);
        const loading = wrapper.vm.$.provides.variablesAndPanelsDataLoadingState;
        loading.panels = { ...loading.panels, chart: true };
        await nextTick();
        loading.panels = { ...loading.panels, chart: false };
        await nextTick();

        expect(wrapper.vm.searchObj.meta.executedPanel).toMatchObject({
          generation: run.id,
          configSignature: handed,
        });
      });

      describe("a chart load that ends without querying, while the user stays on Visualize", () => {
        const mountChart = async () => {
          (getStreamFromQuery as Mock).mockResolvedValue("k8s_json");
          const run = await toggleToVisualize();
          await vi.waitFor(
            () =>
              expect(wrapper.findComponent({ name: "PanelSchemaRenderer" }).exists()).toBe(true),
            { timeout: 10000 },
          );
          await copied();
          await flushPromises();
          expect(wrapper.vm.autoRun.hasPanelRun(run.id)).toBe(true);
          return run;
        };

        it("cancels the run when the chart's loader finds no query to run", async () => {
          const run = await mountChart();

          wrapper.vm.visualizeChartData.queries[0].query = "";
          await vi.waitFor(() => expect(wrapper.vm.autoRun.hasPanelRun(run.id)).toBe(false));

          expect(run.settled).toBe(true);
          expect(wrapper.vm.searchObj.meta.runOutcome.visualize).toBe("cancelled");
          expect(wrapper.vm.searchObj.meta.executedPanel).toBeNull();
        });

        it("cancels a Run's chart load that finds no query to run, so the grid lane goes idle", async () => {
          const setExecutors = vi.spyOn(useLogsAutoRun(), "setExecutors");
          try {
            const toggle = await mountChart();
            const engine = wrapper.vm.autoRun.engine;
            // ready() stubs the visualize executor, so the Run needs Index's real one back.
            const executePanelRun = setExecutors.mock.calls.find(
              (c) => c[0].logs && c[0].visualize,
            )?.[0].visualize;
            expect(executePanelRun).toBeTypeOf("function");
            wrapper.vm.autoRun.setExecutors({ visualize: executePanelRun });
            const toggleChart = wrapper.vm.visualizeChartData;

            wrapper.vm.searchBarRef.handleRunQueryFn();
            await vi.waitFor(() => expect(engine.currentGeneration("grid").id).not.toBe(toggle.id));
            const run = engine.currentGeneration("grid");
            expect(run).toMatchObject({ op: "visualize", reason: "run" });
            await vi.waitFor(() => {
              expect(wrapper.vm.visualizeChartData).not.toBe(toggleChart);
              expect(wrapper.vm.visualizeChartData.queries?.[0]?.query).toBeTruthy();
            });
            await flushPromises();
            expect(wrapper.vm.autoRun.hasPanelRun(run.id)).toBe(true);
            expect(run.settled).toBe(false);

            wrapper.vm.visualizeChartData.queries[0].query = "";
            await vi.waitFor(() => expect(wrapper.vm.autoRun.hasPanelRun(run.id)).toBe(false));

            // These are the terms of the engine's private isBusy(), which defers auto-refresh while true.
            expect(run.settled).toBe(true);
            expect(engine.currentGeneration("grid").id).toBe(run.id);
            const patterns = engine.currentGeneration("patterns");
            expect(!patterns || patterns.settled || patterns.cancelled).toBe(true);
            expect(engine.hasPendingRequest()).toBe(false);
            expect(wrapper.vm.searchObj.meta.runOutcome.visualize).toBe("cancelled");
            expect(wrapper.vm.searchObj.meta.executedPanel).toBeNull();
          } finally {
            setExecutors.mockRestore();
          }
        });

        it("records the handed config when the chart shows a result it already had", async () => {
          const run = await mountChart();
          const handed = wrapper.vm.autoRun.panelSignature("visualize");

          wrapper
            .findComponent({ name: "PanelSchemaRenderer" })
            .vm.$emit("load-ended-without-fetch", true);
          await nextTick();

          expect(wrapper.vm.autoRun.hasPanelRun(run.id)).toBe(false);
          expect(wrapper.vm.searchObj.meta.runOutcome.visualize).toBe("complete");
          expect(wrapper.vm.searchObj.meta.executedPanel).toMatchObject({
            surface: "visualize",
            generation: run.id,
            configSignature: handed,
          });
        });

        it("ignores the hidden Visualize chart while Build has a run open", async () => {
          await mountChart();
          wrapper.vm.searchObj.meta.logsVisualizeToggle = "build";
          await flushPromises();
          const build = wrapper.vm.autoRun.openPanelRun();
          wrapper.vm.autoRun.markPanelDispatched(build);
          const chart = wrapper
            .findComponent({ name: "VisualizeLogsQuery" })
            .findComponent({ name: "PanelSchemaRenderer" });
          expect(chart.exists()).toBe(true);

          chart.vm.$emit("load-ended-without-fetch", false);
          await nextTick();

          expect(wrapper.vm.autoRun.hasPanelRun(build)).toBe(true);
          expect(wrapper.vm.searchObj.meta.runOutcome.build).toBe("running");
        });
      });

      it("cancels the run when the user leaves Visualize before the chart starts loading", async () => {
        (getStreamFromQuery as Mock).mockResolvedValue("k8s_json");
        const run = await toggleToVisualize();
        await copied();
        await flushPromises();
        expect(wrapper.vm.autoRun.hasPanelRun(run.id)).toBe(true);

        wrapper.vm.searchObj.meta.logsVisualizeToggle = "logs";
        await nextTick();

        expect(wrapper.vm.autoRun.hasPanelRun(run.id)).toBe(false);
        expect(run.settled).toBe(true);
        expect(wrapper.vm.searchObj.meta.runOutcome.visualize).toBe("cancelled");
      });
    });

    it("Cmd/Ctrl+Enter during a streaming run cancels it and starts a new one", async () => {
      const { logs } = await ready();
      wrapper.vm.searchData();
      const first = wrapper.vm.autoRun.engine.currentGeneration("grid");
      wrapper.vm.searchObj.loading = true;
      wrapper.vm.searchBarRef.handleRunQueryFn();
      const second = wrapper.vm.autoRun.engine.currentGeneration("grid");
      expect(first.cancelled).toBe(true);
      expect(second.id).not.toBe(first.id);
      expect(logs).toHaveBeenCalledTimes(2);
    });

    it("blocks an over-budget URL load, shows the guard, and Run anyway runs it once (J5)", async () => {
      localStorage.setItem("oo_toggle_auto_run", "false");
      const logs = await land(
        { stream: "k8s_json", stream_type: "logs", period: "7d" },
        { auto_query_enabled: true, query_on_stream_selection: true, auto_query_max_scan_mb: 1 },
      );
      wrapper.vm.searchObj.data.streamResults.list[0].stats = {
        doc_time_min: Date.now() * 1000 - 3600e6 * 48,
        doc_time_max: Date.now() * 1000,
        storage_size: 4800,
      };
      wrapper.vm.autoRun.engine.resetScope("url");
      wrapper.vm.autoRun.request("url");
      await vi.waitFor(() =>
        expect(wrapper.vm.searchObj.meta.autoRunBlocked).toMatchObject({ reason: "url" }),
      );
      expect(wrapper.vm.autoRun.engine.hasPendingRequest()).toBe(false);
      expect(logs).not.toHaveBeenCalled();
      await vi.waitFor(() =>
        expect(wrapper.find('[data-test="logs-auto-run-guard"]').exists()).toBe(true),
      );
      expect(wrapper.find('[data-test="logs-auto-run-guard-estimate"]').text()).toContain(
        "k8s_json",
      );

      await wrapper.find('[data-test="logs-auto-run-guard-run-btn"]').trigger("click");
      expect(logs).toHaveBeenCalledTimes(1);
      expect(logs.mock.calls[0][0]).toMatchObject({ reason: "run-anyway", kind: "explicit" });
      expect(wrapper.vm.searchObj.meta.autoRunBlocked).toBeNull();
    });

    it("Narrow to sets only the date and runs once after re-checking the guard", async () => {
      const logs = await land(
        { stream: "k8s_json", stream_type: "logs", period: "7d" },
        { auto_query_enabled: true, query_on_stream_selection: true, auto_query_max_scan_mb: 5 },
      );
      wrapper.vm.searchObj.data.streamResults.list[0].stats = {
        doc_time_min: Date.now() * 1000 - 3600e6 * 48,
        doc_time_max: Date.now() * 1000,
        storage_size: 4800,
      };
      logs.mockClear();
      wrapper.vm.onGuardNarrow("1m");
      expect(wrapper.vm.searchObj.data.datetime).toMatchObject({
        type: "relative",
        relativeTimePeriod: "1m",
      });
      expect(logs).toHaveBeenCalledTimes(1);
      expect(logs.mock.calls[0][0]).toMatchObject({ reason: "narrow" });
    });
  });
});
