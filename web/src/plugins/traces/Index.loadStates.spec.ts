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

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { createTracesSqlTexts } from "@/utils/traces/tracesSqlTexts";
import { defineComponent, h, KeepAlive, nextTick, reactive, ref, watch } from "vue";
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import Index from "@/plugins/traces/Index.vue";
import FirstDataPanel from "@/components/ingestion/FirstDataPanel.vue";
import {
  reportTracesChartRefreshFailed,
  startTracesChartLoad,
} from "@/plugins/traces/metrics/tracesFailedRefreshHold";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";

// The default 1 s waitFor flakes when a coverage-instrumented shard mounts the whole page.
vi.setConfig({ testTimeout: 15_000 });
const waitFor = (assertion: () => unknown) => vi.waitFor(assertion, { timeout: 10_000 });

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

const streamList = {
  list: [
    {
      name: "default",
      stream_type: "traces",
      stats: { doc_time_min: 1, doc_time_max: 2, doc_num: 1 },
      schema: [{ name: "trace_id", type: "Utf8" }],
      settings: { partition_keys: {}, full_text_search_keys: [], max_query_range: 0 },
    },
  ],
};

const freshSearchObj = () => ({
  organizationIdentifier: "default",
  loading: false,
  loadingStream: false,
  searchApplied: false,
  runQuery: false,
  config: { splitterModel: 20, lastSplitterPosition: 20, splitterLimit: [0, 40] },
  meta: {
    showFields: true,
    showQuery: true,
    showHistogram: true,
    sqlMode: false,
    searchMode: "traces",
    resultGrid: {
      rowsPerPage: 25,
      sortBy: "start_time",
      sortOrder: "desc",
      showPagination: false,
      navigation: {
        currentRowIndex: 0,
        selectionActive: false,
        pendingPageSelection: null,
        lastOpenedId: null,
      },
    },
    liveMode: false,
    serviceColors: {},
    metricsRangeFilters: new Map(),
  },
  data: {
    query: "",
    editorValue: "",
    errorMsg: "",
    errorCode: 0,
    errorDetail: "",
    stream: {
      streamLists: [] as any[],
      selectedStream: { label: "", value: "" },
      selectedStreamFields: [] as any[],
      selectedFields: [] as string[],
      functions: [],
    },
    streamResults: { list: [] as any[] },
    queryResults: { hits: [] } as any,
    sortedQueryResults: [],
    histogram: { layout: {}, data: [] },
    resultGrid: { currentPage: 0, columns: [], pageRequest: null, pageLoad: null },
    datetime: {
      startTime: 1700000000000000,
      endTime: 1700000900000000,
      relativeTimePeriod: "15m",
      type: "relative",
    },
    queryPayload: null as any,
  },
});

const searchObj = reactive(freshSearchObj());

const {
  mockGetStreams,
  mockGetStream,
  mockFetch,
  mockCancel,
  mockLoadTracesParser,
  mockTakeLanding,
  mockRecordRecent,
  mockSyncUrlViewState,
  mockStopUrlSync,
  mockToast,
} = vi.hoisted(() => ({
  mockGetStreams: vi.fn(),
  mockGetStream: vi.fn(),
  mockFetch: vi.fn(),
  mockCancel: vi.fn(),
  mockLoadTracesParser: vi.fn(),
  mockTakeLanding: vi.fn(),
  mockRecordRecent: vi.fn(),
  mockSyncUrlViewState: vi.fn(),
  mockStopUrlSync: vi.fn(),
  mockToast: vi.fn(),
}));

vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...((await importOriginal()) as any),
  toast: mockToast,
}));

vi.mock("@/aws-exports", () => ({ default: { isCloud: "false", isEnterprise: "true" } }));

vi.mock("@/composables/useTraces", () => ({
  default: () => ({
    searchObj,
    resetSearchObj: vi.fn(),
    getUrlQueryParams: vi.fn(() => ({})),
    applyUrlListState: vi.fn(() => ({ currentPage: null })),
    syncUrlViewState: mockSyncUrlViewState,
    patchUrlViewState: vi.fn(),
    copyTracesUrl: vi.fn(),
    formatTracesMetaData: vi.fn((hits) => hits),
    setServiceColors: vi.fn(),
    loadLocalLogFilterField: vi.fn(),
    updatedLocalLogFilterField: vi.fn(),
    loadTracesParser: mockLoadTracesParser,
    tracesParser: { value: { astify: vi.fn(() => ({ where: null })) } },
    ...sqlTexts(),
  }),
  DEFAULT_TRACE_COLUMNS: {
    spans: ["service_name", "operation_name", "duration", "span_status"],
    traces: ["service_name", "operation_name", "duration", "spans", "status", "service_latency"],
  },
}));

// The real two-text state over the mock searchObj, like the module singleton it stands for.
let sharedSqlTexts: ReturnType<typeof createTracesSqlTexts> | null = null;
const sqlTexts = () => (sharedSqlTexts ??= createTracesSqlTexts(searchObj as any, { value: null }));

vi.mock("@/utils/streamPersist", () => ({
  saveTracesStream: vi.fn(),
  restoreTracesStream: vi.fn(() => ""),
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: mockGetStreams,
    getStream: mockGetStream,
  }),
}));

vi.mock("@/composables/useNotifications", () => ({
  default: () => ({ showErrorNotification: vi.fn() }),
}));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: mockFetch,
    cancelStreamQueryBasedOnRequestId: mockCancel,
  }),
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

vi.mock("@/utils/queryHistory/routes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/queryHistory/routes")>()),
  takeRecentLanding: mockTakeLanding,
}));

vi.mock("@/composables/queryHistory/useRecentSearches", () => ({
  useRecentSearches: () => ({ record: mockRecordRecent }),
}));

const stubs = {
  "search-bar": true,
  StreamFieldPanel: true,
  "search-result": { template: "<div />", methods: { getDashboardData: () => {} } },
  "service-graph": true,
  "services-catalog": true,
  SanitizedHtmlRenderer: true,
  TracesNoDataState: true,
  FirstDataPanel: { template: '<div data-test="first-data-panel"><slot layout="full" /></div>' },
};
const globalOptions = { plugins: [i18n, router], provide: { store }, stubs };

const routeSpy = vi.spyOn(router, "currentRoute", "get");
const setRouteQuery = (query: Record<string, string>) =>
  routeSpy.mockReturnValue({ value: { query, name: "traces", path: "/traces" } } as any);

const callsOfType = (kind: "main" | "count") =>
  mockFetch.mock.calls.filter(([req]) => {
    // The count query is the only one that asks for a single row.
    const isCount = req.queryReq?.query?.size === 1;
    return kind === "count" ? isCount : !isCount;
  });
const lastCall = (kind: "main" | "count") => callsOfType(kind).at(-1)!;

const keptAliveParents: VueWrapper<any>[] = [];
const mountKeptAlive = () => {
  const show = ref(true);
  const Parent = defineComponent({
    setup: () => () =>
      h(KeepAlive, null, {
        default: () => (show.value ? h(Index) : h("div", { key: "elsewhere" })),
      }),
  });
  const parent = mount(Parent, { attachTo: node, global: globalOptions });
  keptAliveParents.push(parent);
  return { show };
};

describe("Traces page load states", () => {
  let wrapper: VueWrapper<any> | undefined;

  beforeEach(() => {
    Object.assign(searchObj, freshSearchObj());
    mockGetStreams.mockResolvedValue(streamList);
    mockGetStream.mockImplementation((name: string) =>
      Promise.resolve(streamList.list.find((s) => s.name === name)),
    );
    mockLoadTracesParser.mockResolvedValue(undefined);
    mockSyncUrlViewState.mockReturnValue(mockStopUrlSync);
    mockTakeLanding.mockReset().mockReturnValue(null);
    vi.spyOn(router, "push").mockResolvedValue(undefined as any);
    vi.spyOn(router, "replace").mockResolvedValue(undefined as any);
    setRouteQuery({});
  });

  afterEach(async () => {
    wrapper?.unmount();
    wrapper = undefined;
    keptAliveParents.splice(0).forEach((parent) => parent.unmount());
    await flushPromises();
    vi.clearAllMocks();
  });

  it("registers as AppTraces, the name MainLayout's keep-alive list matches", () => {
    expect((Index as any).name).toBe("AppTraces");
  });

  describe("no false onboarding on a cold load", () => {
    it("shows the results layout pending, not the no-streams onboarding, while the parser loads", async () => {
      mockLoadTracesParser.mockReturnValue(new Promise(() => {}));
      wrapper = mount(Index, { attachTo: node, global: globalOptions });
      await flushPromises();

      expect(wrapper.find('[data-test="logs-search-search-result"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="traces-search-loading"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="traces-no-streams-in-org-text"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="traces-no-stream-selected-text"]').exists()).toBe(false);
      // The parser loads alongside the stream list; only the search waits for it.
      expect(mockGetStreams).toHaveBeenCalledTimes(1);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(searchObj.loadingStream).toBe(true);
    });

    it("shows the onboarding once the stream list settles with no streams", async () => {
      mockGetStreams.mockResolvedValue({ list: [] });
      wrapper = mount(Index, { attachTo: node, global: globalOptions });
      await waitFor(() => expect(searchObj.loadingStream).toBe(false));
      await nextTick();

      expect(wrapper.find('[data-test="traces-no-streams-in-org-text"]').exists()).toBe(true);
    });

    it("still loads the stream list when the parser fails to load", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockLoadTracesParser.mockRejectedValue(new Error("chunk"));
      wrapper = mount(Index, { attachTo: node, global: globalOptions });
      await waitFor(() => expect(searchObj.loadingStream).toBe(false));

      expect(mockGetStreams).toHaveBeenCalledTimes(1);
    });
  });

  describe("a refused stream list", () => {
    const refused = () =>
      Object.assign(new Error("Forbidden"), {
        response: { status: 403, data: { message: "raw" } },
      });
    const lock = () => wrapper!.find('[data-test="traces-stream-list-denied"]');

    it("shows the permission lock, not the onboarding or an error toast", async () => {
      mockGetStreams.mockRejectedValue(refused());
      wrapper = mount(Index, { attachTo: node, global: globalOptions });
      await waitFor(() => expect(searchObj.loadingStream).toBe(false));
      await nextTick();

      expect(lock().exists()).toBe(true);
      expect(lock().text()).toContain("missing the List permission on Streams");
      expect(wrapper.find('[data-test="first-data-panel"]').exists()).toBe(false);
      expect(mockToast).not.toHaveBeenCalled();
      expect((wrapper.vm as any).streamListDenials[0].requests[0]).toMatch(
        /^GET \/api\/[^/]+\/streams\?type=traces$/,
      );
    });

    it("keeps the error toast for a failure that is not a refusal", async () => {
      mockGetStreams.mockRejectedValue(
        Object.assign(new Error("boom"), { response: { status: 500 } }),
      );
      wrapper = mount(Index, { attachTo: node, global: globalOptions });
      await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));

      expect(mockToast.mock.calls[0][0]).toMatchObject({ variant: "error" });
      expect(lock().exists()).toBe(false);
    });
  });

  describe("service graph tab by stream list state", () => {
    const serviceGraph = { template: '<div data-test="service-graph-view" />' };
    const mountGraphTab = () => {
      searchObj.meta.searchMode = "service-graph";
      setRouteQuery({ tab: "service-graph" });
      wrapper = mount(Index, {
        attachTo: node,
        global: { ...globalOptions, stubs: { ...stubs, "service-graph": serviceGraph } },
      });
    };
    const graphShown = () => wrapper!.find('[data-test="service-graph-view"]').exists();
    const onboardingShown = () =>
      wrapper!.find('[data-test="traces-no-streams-in-org-text"]').exists();

    it("shows the onboarding and never mounts the graph when the org has no trace streams", async () => {
      let settleList!: (list: unknown) => void;
      mockGetStreams.mockReturnValue(new Promise((resolve) => (settleList = resolve)));
      let settleParser!: () => void;
      mockLoadTracesParser.mockReturnValue(
        new Promise<void>((resolve) => (settleParser = resolve)),
      );
      mountGraphTab();
      await flushPromises();
      expect(mockGetStreams).toHaveBeenCalledWith("traces", false);
      expect(graphShown()).toBe(false);
      expect(onboardingShown()).toBe(false);
      expect(wrapper!.find('[data-test="traces-service-graph-loading"]').exists()).toBe(true);

      settleList({ list: [] });
      await flushPromises();
      expect(graphShown()).toBe(false);

      settleParser();
      await waitFor(() => expect(onboardingShown()).toBe(true));
      expect(graphShown()).toBe(false);
    });

    it("shows the graph as soon as the list has streams, without waiting for the parser", async () => {
      mockLoadTracesParser.mockReturnValue(new Promise(() => {}));
      mountGraphTab();
      await waitFor(() => expect(graphShown()).toBe(true));
      expect(searchObj.loadingStream).toBe(true);
      expect(onboardingShown()).toBe(false);
    });

    it("shows the graph, not the onboarding, when the stream list fails to load", async () => {
      mockGetStreams.mockRejectedValue(new Error("boom"));
      mountGraphTab();
      await waitFor(() => expect(searchObj.loadingStream).toBe(false));
      await waitFor(() => expect(graphShown()).toBe(true));
      expect(onboardingShown()).toBe(false);
    });

    it("swaps the onboarding for the graph once the first traces stream is detected", async () => {
      mockGetStreams.mockResolvedValue({ list: [] });
      mountGraphTab();
      await waitFor(() => expect(onboardingShown()).toBe(true));

      mockGetStreams.mockResolvedValue(streamList);
      wrapper!
        .findComponent(FirstDataPanel)
        .vm.$emit("detected", { streamType: "traces", streamName: "default", count: 1 });
      await waitFor(() => expect(graphShown()).toBe(true));
      expect(onboardingShown()).toBe(false);
      expect(searchObj.data.stream.selectedStream.value).toBe("default");
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("span/trace count while the count query runs", () => {
    const mountSearching = async () => {
      setRouteQuery({ stream: "default" });
      wrapper = mount(Index, { attachTo: node, global: globalOptions });
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
    };
    const countHits = (n: number) => ({
      content: { results: { hits: [{ trace_count: n, span_count: n, error_count: 1 }] } },
    });

    it("keeps the count pending instead of 0 until the count query answers", async () => {
      await mountSearching();
      expect(searchObj.data.queryResults.total).toBeNull();
      expect(searchObj.data.queryResults.countPending).toBe(true);

      lastCall("main")[1].complete(null);
      expect(searchObj.data.queryResults.countPending).toBe(true);

      lastCall("count")[1].data(null, countHits(42));
      lastCall("count")[1].complete(null);
      expect(searchObj.data.queryResults.total).toBe(42);
      expect(searchObj.data.queryResults.countPending).toBe(false);
    });

    it("settles the count when the count query fails", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await mountSearching();
      lastCall("main")[1].complete(null);
      lastCall("count")[1].error(null, new Error("boom"));

      expect(searchObj.data.queryResults.countPending).toBe(false);
      expect(searchObj.data.queryResults.total).toBeNull();
    });

    it("does not let a superseded search's count land on the new results", async () => {
      await mountSearching();
      lastCall("main")[1].complete(null);
      const staleCount = lastCall("count")[1];

      await wrapper!.vm.getQueryData();
      staleCount.data(null, countHits(999));
      staleCount.complete(null);

      expect(searchObj.data.queryResults.total).toBeNull();
      expect(searchObj.data.queryResults.countPending).toBe(true);
    });

    it("clears the pending count when the user cancels the search", async () => {
      await mountSearching();
      wrapper!.vm.cancelSearch();

      expect(searchObj.data.queryResults.countPending).toBe(false);
    });

    describe("error chip and pager across a re-run", () => {
      const settleFirstRun = async () => {
        await mountSearching();
        lastCall("main")[1].complete(null);
        lastCall("count")[1].data(null, countHits(42));
        lastCall("count")[1].complete(null);
        await wrapper!.vm.getQueryData();
      };

      it("shows no error chip or pager before the first count lands", async () => {
        await mountSearching();
        expect(searchObj.data.queryResults.errorCount).toBeUndefined();
        expect(searchObj.meta.resultGrid.showPagination).toBe(false);
      });

      it("keeps the last error count and the pager while the re-run counts", async () => {
        await settleFirstRun();
        expect(searchObj.data.queryResults.countPending).toBe(true);
        expect(searchObj.data.queryResults.errorCount).toBe(1);
        expect(searchObj.meta.resultGrid.showPagination).toBe(true);

        lastCall("main")[1].complete(null);
        lastCall("count")[1].data(null, {
          content: { results: { hits: [{ trace_count: 0, span_count: 0, error_count: 0 }] } },
        });
        lastCall("count")[1].complete(null);
        expect(searchObj.data.queryResults.errorCount).toBe(0);
        expect(searchObj.meta.resultGrid.showPagination).toBe(false);
      });

      it("keeps the last count, error count and pager when the same query's re-run count fails", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        await settleFirstRun();
        lastCall("main")[1].complete(null);
        lastCall("count")[1].error(null, new Error("boom"));

        expect(searchObj.data.queryResults.total).toBe(42);
        expect(searchObj.data.queryResults.errorCount).toBe(1);
        expect(searchObj.meta.resultGrid.showPagination).toBe(true);
      });

      it("drops the kept error count and pager when another query's count fails", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        await mountSearching();
        lastCall("main")[1].complete(null);
        lastCall("count")[1].data(null, countHits(42));
        lastCall("count")[1].complete(null);
        searchObj.data.editorValue = "span_status = 'ERROR'";
        await wrapper!.vm.getQueryData();
        lastCall("main")[1].complete(null);
        lastCall("count")[1].error(null, new Error("boom"));

        expect(searchObj.data.queryResults.total).toBeNull();
        expect(searchObj.data.queryResults.errorCount).toBeUndefined();
        expect(searchObj.meta.resultGrid.showPagination).toBe(false);
      });

      it("drops the kept error count and pager when the re-run is cancelled", async () => {
        await settleFirstRun();
        wrapper!.vm.cancelSearch();

        expect(searchObj.data.queryResults.errorCount).toBeUndefined();
        expect(searchObj.meta.resultGrid.showPagination).toBe(false);
      });

      const settleOnce = async () => {
        await mountSearching();
        lastCall("main")[1].complete(null);
        lastCall("count")[1].data(null, countHits(42));
        lastCall("count")[1].complete(null);
      };

      it("drops the kept error count and pager when the re-run fails to start", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        await settleOnce();
        mockFetch.mockImplementationOnce(() => {
          throw new Error("boom");
        });
        await wrapper!.vm.getQueryData();

        expect(searchObj.data.queryResults.countPending).toBe(false);
        expect(searchObj.data.queryResults.errorCount).toBeUndefined();
        expect(searchObj.meta.resultGrid.showPagination).toBe(false);
      });

      it("keeps the shown results when the re-run's query cannot be built", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        await settleOnce();
        searchObj.data.editorValue = null as any;
        await wrapper!.vm.getQueryData();

        expect(searchObj.data.errorMsg).toBe("");
        expect(searchObj.data.queryResults.countPending).toBe(false);
        expect(searchObj.data.queryResults.total).toBe(42);
        expect(searchObj.loading).toBe(false);
      });

      it("drops the error count and pager when the stream changes", async () => {
        await settleOnce();
        searchObj.data.stream.selectedStream = { label: "other", value: "other" };
        await wrapper!.vm.getQueryData();

        expect(searchObj.data.queryResults.errorCount).toBeUndefined();
        expect(searchObj.meta.resultGrid.showPagination).toBe(false);
      });

      it("drops the error count and pager when the view switches between traces and spans", async () => {
        await settleOnce();
        wrapper!.vm.onSearchModeChange(searchObj.meta.searchMode === "spans" ? "traces" : "spans");

        expect(searchObj.data.queryResults.countPending).toBe(true);
        expect(searchObj.data.queryResults.errorCount).toBeUndefined();
        expect(searchObj.meta.resultGrid.showPagination).toBe(false);
      });
    });
  });

  describe("kept alive behind a trace detail page", () => {
    const settleSearch = async () => {
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      lastCall("main")[1].complete(null);
      lastCall("count")[1].complete(null);
    };
    const leaveAndReturn = async (show: { value: boolean }, query?: Record<string, string>) => {
      show.value = false;
      await flushPromises();
      if (query) setRouteQuery(query);
      show.value = true;
      await flushPromises();
    };

    it("loads once on the first mount", async () => {
      setRouteQuery({ stream: "default" });
      mountKeptAlive();
      await settleSearch();
      await flushPromises();

      expect(mockGetStreams).toHaveBeenCalledTimes(1);
      expect(callsOfType("main")).toHaveLength(1);
    });

    it("re-runs nothing when Back returns to the same URL", async () => {
      setRouteQuery({ stream: "default", period: "15m" });
      const { show } = mountKeptAlive();
      await settleSearch();
      mockGetStreams.mockClear();
      mockFetch.mockClear();

      await leaveAndReturn(show);

      expect(mockGetStreams).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("writes no URL state while it sits in the cache and resumes on return", async () => {
      setRouteQuery({ stream: "default", period: "15m" });
      const { show } = mountKeptAlive();
      await settleSearch();
      expect(mockSyncUrlViewState).toHaveBeenCalledTimes(1);

      show.value = false;
      await flushPromises();
      expect(mockStopUrlSync).toHaveBeenCalledTimes(1);

      show.value = true;
      await flushPromises();
      expect(mockSyncUrlViewState).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["a relative range", { stream: "default", period: "15m" }],
      [
        "an absolute range",
        { stream: "default", from: "1700000000000000", to: "1700000900000000" },
      ],
    ])("Back never re-runs completed results, whatever their age, for %s", async (_, query) => {
      setRouteQuery(query);
      const { show } = mountKeptAlive();
      await settleSearch();
      searchObj.data.resultGrid.currentPage = 2;
      mockFetch.mockClear();

      await leaveAndReturn(show);

      expect(mockFetch).not.toHaveBeenCalled();
      expect(searchObj.data.resultGrid.currentPage).toBe(2);
    });

    it("refreshes when it returns to a different URL", async () => {
      setRouteQuery({ stream: "default", period: "15m" });
      const { show } = mountKeptAlive();
      await settleSearch();
      mockGetStreams.mockClear();
      mockFetch.mockClear();

      await leaveAndReturn(show, { stream: "default", period: "1h" });

      expect(mockGetStreams).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
    });

    it("cancels a search in flight when it leaves and runs it again on return", async () => {
      setRouteQuery({ stream: "default" });
      const { show } = mountKeptAlive();
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      const inFlightId = lastCall("main")[0].traceId;

      show.value = false;
      await flushPromises();
      expect(mockCancel).toHaveBeenCalledWith(expect.objectContaining({ trace_id: inFlightId }));
      expect(searchObj.loading).toBe(false);

      mockFetch.mockClear();
      show.value = true;
      await flushPromises();
      expect(callsOfType("main")).toHaveLength(1);
    });

    it("re-runs a search it left mid-run on the page the user left", async () => {
      setRouteQuery({ stream: "default" });
      const { show } = mountKeptAlive();
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      searchObj.data.resultGrid.currentPage = 2;

      show.value = false;
      await flushPromises();
      mockFetch.mockClear();
      show.value = true;
      await flushPromises();

      expect(callsOfType("main")).toHaveLength(1);
      expect(searchObj.data.resultGrid.currentPage).toBe(2);
      expect(lastCall("main")[0].queryReq.query.from).toBe(
        2 * searchObj.meta.resultGrid.rowsPerPage,
      );
    });

    it("re-fetches only the count when it left while the count was running", async () => {
      setRouteQuery({ stream: "default" });
      const { show } = mountKeptAlive();
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      lastCall("main")[1].complete(null);
      mockFetch.mockClear();

      await leaveAndReturn(show);

      expect(callsOfType("main")).toHaveLength(0);
      expect(callsOfType("count")).toHaveLength(1);
    });

    it("drops the pending count when it returns to a URL that runs nothing", async () => {
      try {
        setRouteQuery({ stream: "default" });
        const { show } = mountKeptAlive();
        await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
        lastCall("main")[1].complete(null);
        mockFetch.mockClear();
        store.state.zoConfig.auto_query_enabled = true;
        localStorage.setItem("oo_toggle_auto_run", "false");

        await leaveAndReturn(show, { period: "1h" });

        await waitFor(() => expect(searchObj.data.queryResults.countPending).toBe(false));
        expect(mockFetch).not.toHaveBeenCalled();
      } finally {
        delete store.state.zoConfig.auto_query_enabled;
        localStorage.removeItem("oo_toggle_auto_run");
      }
    });

    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => (resolve = r));
      return { promise, resolve };
    };

    it("starts nothing when it leaves while the parser loads, and finishes loading on return", async () => {
      setRouteQuery({ stream: "default" });
      const parser = deferred<void>();
      mockLoadTracesParser.mockReturnValueOnce(parser.promise);
      const { show } = mountKeptAlive();
      await flushPromises();

      show.value = false;
      await flushPromises();
      parser.resolve();
      await flushPromises();

      // The stream list loaded alongside the parser; the search, which needs the parser, never started.
      expect(mockGetStreams).toHaveBeenCalledTimes(1);
      expect(mockFetch).not.toHaveBeenCalled();

      show.value = true;
      await flushPromises();
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      expect(searchObj.data.stream.selectedStream.value).toBe("default");
    });

    it("applies no stream list and starts no search when it leaves while the stream list loads", async () => {
      setRouteQuery({ stream: "default" });
      const streams = deferred<typeof streamList>();
      mockGetStreams.mockReturnValueOnce(streams.promise);
      const { show } = mountKeptAlive();
      await waitFor(() => expect(mockGetStreams).toHaveBeenCalledTimes(1));

      show.value = false;
      await flushPromises();
      streams.resolve(streamList);
      await flushPromises();

      expect(mockFetch).not.toHaveBeenCalled();
      expect(searchObj.data.stream.streamLists).toEqual([]);
      expect(searchObj.data.streamResults.list).toEqual([]);

      show.value = true;
      await flushPromises();
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      expect(mockGetStreams).toHaveBeenCalledTimes(2);
      expect(searchObj.data.stream.selectedStream.value).toBe("default");
    });

    it("runs a recent-search restore on return when it left while the stream list loaded", async () => {
      setRouteQuery({ stream: "default" });
      // The router hands a landing out once, so only the first load can claim it.
      mockTakeLanding.mockReturnValueOnce({ run: true });
      const streams = deferred<typeof streamList>();
      mockGetStreams.mockReturnValueOnce(streams.promise);
      const { show } = mountKeptAlive();
      await waitFor(() => expect(mockGetStreams).toHaveBeenCalledTimes(1));

      show.value = false;
      await flushPromises();
      streams.resolve(streamList);
      await flushPromises();
      expect(mockFetch).not.toHaveBeenCalled();

      show.value = true;
      await flushPromises();
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      lastCall("main")[1].complete(null);
      await flushPromises();

      // Only the restore's run is recorded; the default auto-run on a landing is not.
      expect(mockRecordRecent).toHaveBeenCalledTimes(1);
    });

    describe("recorded no_results", () => {
      const recordedResult = async (stream: (handlers: any) => void) => {
        setRouteQuery({ stream: "default", query: btoa("span_status = 'ERROR'") });
        mockTakeLanding.mockReturnValueOnce({ run: true });
        mountKeptAlive();
        await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
        const handlers = lastCall("main")[1];
        stream(handlers);
        handlers.complete(null);
        await flushPromises();
        expect(mockRecordRecent).toHaveBeenCalledTimes(1);
        return mockRecordRecent.mock.calls[0][0].context.no_results;
      };
      const hitsResponse = (results: Record<string, unknown>) => ({
        type: "search_response_hits",
        content: { results },
      });

      it("flags a finished run that wrote no rows", async () => {
        expect(await recordedResult(() => {})).toBe(true);
      });

      it("does not flag a run that wrote rows", async () => {
        const hit = { trace_id: "t1", start_time: 1, end_time: 2, spans: 1 };
        expect(
          await recordedResult((h) => h.data(null, hitsResponse({ hits: [hit] }))),
        ).toBeUndefined();
      });

      it("does not flag a partial run as having no results", async () => {
        expect(
          await recordedResult((h) => h.data(null, hitsResponse({ hits: [], is_partial: true }))),
        ).toBeUndefined();
      });
    });

    it("starts no search from a URL tab change while it sits in the cache", async () => {
      const route = ref({ query: { stream: "default" } as Record<string, string>, name: "traces" });
      routeSpy.mockReturnValue(route as any);
      const { show } = mountKeptAlive();
      await settleSearch();
      await flushPromises();

      show.value = false;
      await flushPromises();
      const shownMode = searchObj.meta.searchMode;
      const otherMode = shownMode === "spans" ? "traces" : "spans";
      route.value = {
        query: { stream: "incoming", tab: otherMode, reload: "true" },
        name: "traces",
      };
      await flushPromises();
      // A mode switch clears the results and re-runs the search, for a URL this page is not showing yet.
      expect(searchObj.meta.searchMode).toBe(shownMode);
      expect(callsOfType("main")).toHaveLength(1);
    });

    it("runs a newer restore over one it left mid-load", async () => {
      setRouteQuery({ stream: "default" });
      mockTakeLanding.mockReturnValueOnce({ run: false });
      const streams = deferred<typeof streamList>();
      mockGetStreams.mockReturnValueOnce(streams.promise);
      const { show } = mountKeptAlive();
      await waitFor(() => expect(mockGetStreams).toHaveBeenCalledTimes(1));

      show.value = false;
      await flushPromises();
      streams.resolve(streamList);
      await flushPromises();
      mockTakeLanding.mockReturnValueOnce({ run: true });
      show.value = true;
      await flushPromises();
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      lastCall("main")[1].complete(null);
      await flushPromises();

      expect(mockRecordRecent).toHaveBeenCalledTimes(1);
    });

    it("writes no field or schema state when it leaves while the stream schema loads", async () => {
      setRouteQuery({ stream: "default" });
      const schema = deferred<(typeof streamList.list)[number]>();
      mockGetStream.mockReturnValueOnce(schema.promise);
      const { show } = mountKeptAlive();
      await waitFor(() => expect(mockGetStream).toHaveBeenCalledTimes(1));

      show.value = false;
      await flushPromises();
      const listedLimit = (searchObj.data.datetime as any).queryRangeRestrictionInHour;
      schema.resolve({
        ...streamList.list[0],
        settings: { ...streamList.list[0].settings, max_query_range: 6 },
      });
      await flushPromises();

      expect(searchObj.data.stream.selectedStreamFields).toEqual([]);
      // The listed limit applies before the schema loads; the left schema's own limit never lands.
      expect((searchObj.data.datetime as any).queryRangeRestrictionInHour).toBe(listedLimit);
      // The search starts without waiting for the schema; leaving cancelled it.
      expect(callsOfType("main")).toHaveLength(1);
      expect(mockCancel).toHaveBeenCalled();

      show.value = true;
      await flushPromises();
      await waitFor(() => expect(callsOfType("main")).toHaveLength(2));
      await waitFor(() =>
        expect(searchObj.data.stream.selectedStreamFields.length).toBeGreaterThan(0),
      );
    });

    it("starts no search when it leaves during a filter handoff's stream load", async () => {
      setRouteQuery({ stream: "default" });
      const { show } = mountKeptAlive();
      await settleSearch();
      mockFetch.mockClear();
      const streams = deferred<typeof streamList>();
      mockGetStreams.mockReturnValueOnce(streams.promise);

      show.value = false;
      await flushPromises();
      setRouteQuery({ stream: "default", filter: "service_name='api'" });
      show.value = true;
      await waitFor(() => expect(mockGetStreams).toHaveBeenCalledTimes(2));
      show.value = false;
      await flushPromises();
      streams.resolve(streamList);
      await flushPromises();

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("starts nothing when it unmounts while the parser loads", async () => {
      setRouteQuery({ stream: "default" });
      const parser = deferred<void>();
      mockLoadTracesParser.mockReturnValueOnce(parser.promise);
      wrapper = mount(Index, { attachTo: node, global: globalOptions });
      await flushPromises();

      wrapper.unmount();
      wrapper = undefined;
      parser.resolve();
      await flushPromises();

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("drops a late batch from a search cancelled by leaving the page", async () => {
      setRouteQuery({ stream: "default" });
      wrapper = mount(Index, { attachTo: node, global: globalOptions });
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      const lateBatch = lastCall("main")[1].data;

      wrapper.unmount();
      wrapper = undefined;
      lateBatch(null, {
        type: "search_response_hits",
        content: { results: { hits: [{ trace_id: "other-org-trace" }] } },
      });

      expect(searchObj.data.queryResults.hits).toEqual([]);
    });
  });
  describe("steady loading (T-1, T-2)", () => {
    const settle = async () => {
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      lastCall("main")[1].complete(null);
      lastCall("count")[1].complete(null);
      await flushPromises();
    };
    const recordLoadingStream = () => {
      const seen: boolean[] = [];
      const stop = watch(
        () => searchObj.loadingStream,
        (value) => seen.push(value),
        { flush: "sync" },
      );
      return { seen, stop };
    };
    const leaveAndReturn = async (show: { value: boolean }, query?: Record<string, string>) => {
      show.value = false;
      await flushPromises();
      if (query) setRouteQuery(query);
      show.value = true;
      await flushPromises();
    };

    it("requests the cold load once each: list, schema, search, count", async () => {
      setRouteQuery({ stream: "default", period: "15m" });
      mountKeptAlive();
      await settle();

      expect(mockGetStreams).toHaveBeenCalledTimes(1);
      expect(mockGetStream).toHaveBeenCalledTimes(1);
      expect(callsOfType("main")).toHaveLength(1);
      expect(callsOfType("count")).toHaveLength(1);
    });

    it("starts the search without waiting for the schema when sorting by time", async () => {
      setRouteQuery({ stream: "default", period: "15m" });
      mockGetStream.mockReturnValue(new Promise(() => {}));
      mountKeptAlive();

      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      expect(searchObj.loadingStream).toBe(false);
    });

    it("waits for the schema when the sort column has to be checked against it", async () => {
      setRouteQuery({ stream: "default", period: "15m" });
      searchObj.meta.resultGrid.sortBy = "service_name";
      let answer!: (value: unknown) => void;
      mockGetStream.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      mountKeptAlive();
      await flushPromises();
      expect(callsOfType("main")).toHaveLength(0);

      answer(streamList.list[0]);
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
    });

    it("keeps the rail's fields on screen while a reload refreshes them", async () => {
      setRouteQuery({ stream: "default", period: "15m" });
      const { show } = mountKeptAlive();
      await settle();
      // The search no longer waits for the fields, so they may land after it.
      await waitFor(() =>
        expect(searchObj.data.stream.selectedStreamFields.length).toBeGreaterThan(0),
      );
      const before = searchObj.data.stream.selectedStreamFields;
      let answer!: (value: unknown) => void;
      mockGetStream.mockReturnValue(new Promise((resolve) => (answer = resolve)));

      await leaveAndReturn(show, { stream: "default", period: "1h" });
      expect(searchObj.data.stream.selectedStreamFields).toBe(before);

      answer(streamList.list[0]);
      await waitFor(() =>
        expect(searchObj.data.stream.selectedStreamFields.length).toBeGreaterThan(0),
      );
    });

    it.each([
      ["as linked", { org_identifier: "default" }],
      [
        "as the route guard delivers it, with the default tab",
        { org_identifier: "default", tab: "spans" },
      ],
    ])(
      "treats a bare menu URL (%s) as the view it had: no reload, no search, URL put back",
      async (_, menuQuery) => {
        const shown = { stream: "default", period: "15m", org_identifier: "default" };
        setRouteQuery(shown);
        const { show } = mountKeptAlive();
        await settle();
        mockGetStreams.mockClear();
        mockFetch.mockClear();
        const replace = vi.mocked(router.replace);
        replace.mockClear();
        const loading = recordLoadingStream();

        await leaveAndReturn(show, menuQuery);
        loading.stop();

        expect(mockGetStreams).not.toHaveBeenCalled();
        expect(mockFetch).not.toHaveBeenCalled();
        expect(replace).toHaveBeenCalledWith({ query: shown });
        expect(loading.seen).not.toContain(true);
      },
    );

    it("refreshes the stream's schema behind a menu return: one request, fields kept, nothing else", async () => {
      const shown = { stream: "default", period: "15m", org_identifier: "default" };
      setRouteQuery(shown);
      const { show } = mountKeptAlive();
      await settle();
      await waitFor(() =>
        expect(searchObj.data.stream.selectedStreamFields.length).toBeGreaterThan(0),
      );
      const before = searchObj.data.stream.selectedStreamFields;
      const hitsBefore = searchObj.data.queryResults;
      mockGetStreams.mockClear();
      mockGetStream.mockClear();
      mockFetch.mockClear();
      let answer!: (value: unknown) => void;
      mockGetStream.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const fieldCounts: number[] = [];
      const stopFields = watch(
        () => searchObj.data.stream.selectedStreamFields.length,
        (n) => fieldCounts.push(n),
        { flush: "sync" },
      );
      const loading = recordLoadingStream();

      await leaveAndReturn(show, { org_identifier: "default" });
      expect(mockGetStream).toHaveBeenCalledTimes(1);
      expect(mockGetStream).toHaveBeenCalledWith("default", "traces", true);
      expect(searchObj.data.stream.selectedStreamFields).toBe(before);

      answer({
        ...streamList.list[0],
        schema: [...streamList.list[0].schema, { name: "new_field", type: "Utf8" }],
      });
      await waitFor(() =>
        expect(
          searchObj.data.stream.selectedStreamFields.map((field: any) => field.name),
        ).toContain("new_field"),
      );
      stopFields();
      loading.stop();

      expect(fieldCounts).not.toContain(0);
      expect(loading.seen).not.toContain(true);
      expect(mockGetStreams).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
      expect(searchObj.data.queryResults).toBe(hitsBefore);
    });

    it("refreshes nothing on a Back to the same URL", async () => {
      setRouteQuery({ stream: "default", period: "15m" });
      const { show } = mountKeptAlive();
      await settle();
      await waitFor(() =>
        expect(searchObj.data.stream.selectedStreamFields.length).toBeGreaterThan(0),
      );
      mockGetStream.mockClear();
      mockFetch.mockClear();

      await leaveAndReturn(show);

      expect(mockGetStream).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("reloads a changed query behind the kept results without raising loadingStream", async () => {
      setRouteQuery({ stream: "default", period: "15m" });
      const { show } = mountKeptAlive();
      await settle();
      mockFetch.mockClear();
      const loading = recordLoadingStream();

      await leaveAndReturn(show, { stream: "default", period: "1h" });
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      loading.stop();

      expect(loading.seen).not.toContain(true);
    });

    describe("the rail's fields belong to their stream", () => {
      const other = {
        ...streamList.list[0],
        name: "other",
        schema: [{ name: "only_in_other", type: "Utf8" }],
      };
      const fieldNames = () =>
        searchObj.data.stream.selectedStreamFields.map((field: any) => field.name);
      const loadDefault = async () => {
        setRouteQuery({ stream: "default", period: "15m" });
        wrapper = mount(Index, { attachTo: node, global: globalOptions });
        await waitFor(() => expect(fieldNames()).toContain("trace_id"));
      };
      const selectStream = (name: string) => {
        searchObj.data.stream.selectedStream = { label: name, value: name };
      };

      it("drops the old stream's fields at once and keeps none when the new schema fails", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        await loadDefault();
        mockGetStream.mockRejectedValue(new Error("schema"));

        selectStream("other");
        const switching = wrapper!.vm.onChangeStream();
        expect(searchObj.data.stream.selectedStreamFields).toEqual([]);
        await switching;
        await flushPromises();

        expect(searchObj.data.stream.selectedStreamFields).toEqual([]);
        expect((searchObj.meta as any).loadingFields).toBe(false);
      });

      it("keeps the same stream's fields while its schema reloads and when the reload fails", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        await loadDefault();
        const before = searchObj.data.stream.selectedStreamFields;
        mockGetStream.mockRejectedValue(new Error("schema"));

        const reloading = wrapper!.vm.extractFields();
        expect(searchObj.data.stream.selectedStreamFields).toBe(before);
        await reloading;

        expect(searchObj.data.stream.selectedStreamFields).toBe(before);
      });

      it("never lets an older stream's schema land over a newer stream's", async () => {
        await loadDefault();
        let answerDefault!: (value: unknown) => void;
        mockGetStream.mockImplementation((name: string) =>
          name === "other"
            ? Promise.resolve(other)
            : new Promise((resolve) => (answerDefault = resolve)),
        );

        const first = wrapper!.vm.extractFields();
        selectStream("other");
        await wrapper!.vm.extractFields();
        expect(fieldNames()).toContain("only_in_other");

        answerDefault({
          ...streamList.list[0],
          schema: [{ name: "only_in_default", type: "Utf8" }],
        });
        await first;
        await flushPromises();
        expect(fieldNames()).toContain("only_in_other");
        expect(fieldNames()).not.toContain("only_in_default");
        expect((searchObj.meta as any).loadingFields).toBe(false);
      });
    });

    it("ignores the server's progress events, so the results line keeps one mode", async () => {
      setRouteQuery({ stream: "default", period: "15m" });
      wrapper = mount(Index, { attachTo: node, global: globalOptions });
      await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
      lastCall("main")[1].data(null, { type: "event_progress", content: { percent: 40 } });
      await flushPromises();

      expect((searchObj.meta as any).searchProgress).toBeUndefined();
      expect(searchObj.loading).toBe(true);
      expect(searchObj.data.queryResults.hits).toEqual([]);
    });

    describe("a failed re-run of the same view", () => {
      const hitsOf = (ids: string[]) => ({
        type: "search_response_hits",
        content: { results: { hits: ids.map((trace_id) => ({ trace_id })) } },
      });

      const loadRows = async () => {
        setRouteQuery({ stream: "default", period: "15m" });
        wrapper = mount(Index, { attachTo: node, global: globalOptions });
        await waitFor(() => expect(callsOfType("main")).toHaveLength(1));
        lastCall("main")[1].data(null, hitsOf(["t1", "t2"]));
        lastCall("main")[1].complete(null);
        lastCall("count")[1].complete(null);
        await flushPromises();
        expect(searchObj.data.queryResults.hits).toHaveLength(2);
      };

      it("keeps the rows and marks the refresh failed instead of the error page", async () => {
        await loadRows();
        searchObj.data.queryResults.errorCount = 3;
        searchObj.meta.resultGrid.showPagination = true;
        wrapper!.vm.getQueryData();
        lastCall("main")[1].error(null, { content: { message: "boom", code: 500 } });
        await flushPromises();

        expect(searchObj.data.queryResults.hits).toHaveLength(2);
        expect((searchObj.meta as any).refreshFailedAt).toEqual(expect.any(Number));
        expect(searchObj.data.errorMsg).toBe("");
        expect(searchObj.loading).toBe(false);
        expect(searchObj.data.queryResults.countPending).toBe(false);
        expect(searchObj.data.queryResults.errorCount).toBe(3);
        expect(searchObj.meta.resultGrid.showPagination).toBe(true);
      });

      it("shows the error, not the old rows under the new order, when a re-sort fails", async () => {
        await loadRows();
        searchObj.meta.resultGrid.sortOrder = "asc";
        wrapper!.vm.getQueryData(false, true);
        await waitFor(() => expect(callsOfType("main")).toHaveLength(2));
        lastCall("main")[1].error(null, { content: { message: "sort failed", code: 500 } });
        await flushPromises();

        expect(searchObj.data.queryResults.hits).toEqual([]);
        expect(searchObj.data.errorMsg).toContain("sort failed");
        expect((searchObj.meta as any).refreshFailedAt ?? null).toBeNull();
      });

      it("puts the pager back on the page the kept rows were read with", async () => {
        await loadRows();
        searchObj.data.resultGrid.currentPage = 2;
        wrapper!.vm.getQueryData(true);
        lastCall("main")[1].data(null, hitsOf(["p3a", "p3b"]));
        lastCall("main")[1].complete(null);
        await flushPromises();

        wrapper!.vm.runQueryFn();
        expect(searchObj.data.resultGrid.currentPage).toBe(0);
        lastCall("main")[1].error(null, { content: { message: "boom", code: 500 } });
        await flushPromises();

        expect(searchObj.data.queryResults.hits.map((hit: any) => hit.trace_id)).toEqual([
          "p3a",
          "p3b",
        ]);
        expect(searchObj.data.resultGrid.currentPage).toBe(2);
        expect((searchObj.meta as any).refreshFailedAt).toEqual(expect.any(Number));
      });

      it("keeps page 1 for page 1's rows when a refresh fails after rows of its own", async () => {
        await loadRows();
        wrapper!.vm.runQueryFn();
        lastCall("main")[1].data(null, hitsOf(["n1"]));
        lastCall("main")[1].error(null, { content: { message: "boom", code: 500 } });
        await flushPromises();

        expect(searchObj.data.queryResults.hits.map((hit: any) => hit.trace_id)).toEqual([
          "t1",
          "t2",
        ]);
        expect(searchObj.data.resultGrid.currentPage).toBe(0);
      });

      it("pages the window of the kept rows after a refresh of the same period fails", async () => {
        await loadRows();
        // The kept rows were read an hour ago; the refresh of the same relative period reads now.
        searchObj.data.queryPayload.query.start_time -= 3_600_000_000;
        searchObj.data.queryPayload.query.end_time -= 3_600_000_000;
        const shownQuery = { ...searchObj.data.queryPayload.query };
        wrapper!.vm.getQueryData();
        expect(lastCall("main")[0].queryReq.start_time).not.toBe(shownQuery.start_time);
        lastCall("main")[1].error(null, { content: { message: "boom", code: 500 } });
        await flushPromises();
        expect(searchObj.data.queryResults.hits).toHaveLength(2);

        searchObj.data.resultGrid.currentPage = 1;
        wrapper!.vm.getQueryData(true);
        const payload = lastCall("main")[0].queryReq;
        const query = payload.query ?? payload;
        expect(query.start_time).toBe(shownQuery.start_time);
        expect(query.end_time).toBe(shownQuery.end_time);
      });

      it.each([
        ["another relative period", () => (searchObj.data.datetime.relativeTimePeriod = "6d")],
        [
          "an absolute range",
          () => {
            const shown = searchObj.data.queryPayload.query;
            Object.assign(searchObj.data.datetime, {
              type: "absolute",
              startTime: shown.start_time - 86_400_000_000,
              endTime: shown.end_time,
            });
          },
        ],
      ])("drops the rows and shows the error when a run over %s fails", async (_name, pick) => {
        await loadRows();
        const before = wrapper!.vm.resultsViewKey();
        pick();
        expect(wrapper!.vm.resultsViewKey()).not.toBe(before);
        wrapper!.vm.getQueryData();
        lastCall("main")[1].error(null, {
          content: { message: "Resources exhausted: Failed to allocate", code: 20008 },
        });
        await flushPromises();

        expect(searchObj.data.queryResults.hits ?? []).toEqual([]);
        expect(searchObj.data.errorMsg).toContain("Resources exhausted");
        expect((searchObj.meta as any).refreshFailedAt ?? null).toBeNull();
      });

      it("keeps the rows of the same relative period while the clock moves", async () => {
        await loadRows();
        const before = wrapper!.vm.resultsViewKey();
        searchObj.data.datetime.startTime += 60_000_000;
        searchObj.data.datetime.endTime += 60_000_000;
        expect(wrapper!.vm.resultsViewKey()).toBe(before);
        wrapper!.vm.getQueryData();
        lastCall("main")[1].error(null, { content: { message: "boom", code: 500 } });
        await flushPromises();

        expect(searchObj.data.queryResults.hits).toHaveLength(2);
        expect((searchObj.meta as any).refreshFailedAt).toEqual(expect.any(Number));
      });

      it("clears the failed mark when a later run lands", async () => {
        await loadRows();
        wrapper!.vm.getQueryData();
        lastCall("main")[1].error(null, { content: { message: "boom", code: 500 } });
        wrapper!.vm.getQueryData();
        lastCall("main")[1].complete(null);
        expect((searchObj.meta as any).refreshFailedAt).toBeNull();
      });

      it("keeps the failed mark when only a chart's refresh failed and the rows landed", async () => {
        await loadRows();
        wrapper!.vm.getQueryData();
        startTracesChartLoad(searchObj as any);
        reportTracesChartRefreshFailed(searchObj as any);
        lastCall("main")[1].data(null, hitsOf(["n1"]));
        lastCall("main")[1].complete(null);
        await flushPromises();

        expect(searchObj.data.queryResults.hits.map((hit: any) => hit.trace_id)).toEqual(["n1"]);
        expect(searchObj.data.errorMsg).toBe("");
        expect((searchObj.meta as any).refreshFailedAt).toEqual(expect.any(Number));
      });

      it("clears a chart's failed mark when a later run's charts and rows land", async () => {
        await loadRows();
        wrapper!.vm.getQueryData();
        startTracesChartLoad(searchObj as any);
        reportTracesChartRefreshFailed(searchObj as any);
        lastCall("main")[1].complete(null);
        wrapper!.vm.getQueryData();
        startTracesChartLoad(searchObj as any);
        lastCall("main")[1].complete(null);

        expect((searchObj.meta as any).refreshFailedAt).toBeNull();
      });

      it("shows the error page when the failing run asked for another query", async () => {
        await loadRows();
        searchObj.data.editorValue = "service_name='x'";
        wrapper!.vm.getQueryData();
        lastCall("main")[1].error(null, { content: { message: "boom", code: 400 } });
        await flushPromises();

        expect(searchObj.data.errorMsg).toContain("boom");
        expect((searchObj.meta as any).refreshFailedAt ?? null).toBeNull();
      });

      it("shows the error page when the failing run asked for another scope", async () => {
        await loadRows();
        searchObj.meta.scope = "root";
        searchObj.data.stream.hasParentColumn = true;
        wrapper!.vm.getQueryData();
        await waitFor(() => expect(callsOfType("main")).toHaveLength(2));
        lastCall("main")[1].error(null, { content: { message: "scope failed", code: 400 } });
        await flushPromises();

        expect(searchObj.data.queryResults.hits ?? []).toEqual([]);
        expect(searchObj.data.errorMsg).toContain("scope failed");
        expect((searchObj.meta as any).refreshFailedAt ?? null).toBeNull();
      });

      it("counts a run with another Group by as another view", async () => {
        await loadRows();
        const ungrouped = wrapper!.vm.resultsViewKey();
        searchObj.meta.groupBy = "service_name";
        expect(wrapper!.vm.resultsViewKey()).not.toBe(ungrouped);
        searchObj.meta.groupBy = "";
        expect(wrapper!.vm.resultsViewKey()).toBe(ungrouped);
      });
    });
  });
});
