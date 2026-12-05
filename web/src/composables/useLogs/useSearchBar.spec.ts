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
import { defineComponent } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import store from "@/test/unit/helpers/store";
import useSearchBar, { CATALOG_RETRY_INTERVAL, streamSwitchPending } from "./useSearchBar";
import { queryClient } from "@/composables/query/queryClient";
import { queryFunctionsQuery } from "@/services/query_functions.queries";
import queryFunctions from "@/services/query_functions";
import searchState from "./searchState";
import { resetLogsAutoRunForTests, useLogsAutoRun } from "./logsAutoRun";
import { REFRESH_QUERY_ORIGIN } from "./logsRowNav";
import i18nInstance from "@/locales";
const t = (i18nInstance.global as any).t;

const i18n = createI18n({
  legacy: false,
  locale: "en",
  messages: {
    en: {
      search: {
        queryRangeRestrictionMsg: "Query range restricted to {range}",
      },
    },
  },
});

const TestComponent = defineComponent({
  setup() {
    const searchBar = useSearchBar(t);
    return { ...searchBar };
  },
  template: "<div></div>",
});

// Hoisted mocks
const { mockToast } = vi.hoisted(() => ({ mockToast: vi.fn() }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: mockToast,
}));

const { mockCancelSearchQuery } = vi.hoisted(() => ({
  mockCancelSearchQuery: vi.fn(),
}));
vi.mock("@/composables/useSearchWebSocket", () => ({
  default: () => ({
    cancelSearchQueryBasedOnRequestId: mockCancelSearchQuery,
  }),
}));

const { mockDeleteRunningQueries } = vi.hoisted(() => ({
  mockDeleteRunningQueries: vi.fn(),
}));
vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      delete_running_queries: mockDeleteRunningQueries,
      get_regions: vi.fn().mockResolvedValue({ data: {} }),
      search: vi.fn(),
      partition: vi.fn(),
      result_schema: vi.fn(),
    },
  });
});

const { mockGetAllFunctions } = vi.hoisted(() => ({
  mockGetAllFunctions: vi.fn(),
}));
vi.mock("@/composables/useFunctions", () => ({
  default: () => ({ getAllFunctions: mockGetAllFunctions }),
}));

const { mockShowErrorNotification } = vi.hoisted(() => ({
  mockShowErrorNotification: vi.fn(),
}));
vi.mock("@/composables/useNotifications", () => ({
  default: () => ({ showErrorNotification: mockShowErrorNotification }),
}));

const { mockGetStream } = vi.hoisted(() => ({ mockGetStream: vi.fn() }));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStream: mockGetStream,
    isStreamExists: vi.fn().mockReturnValue(true),
    isStreamFetched: vi.fn().mockReturnValue(true),
  }),
}));

const { mockBuildSearch, mockGetDataThroughStream } = vi.hoisted(() => ({
  mockBuildSearch: vi.fn(),
  mockGetDataThroughStream: vi.fn(),
}));
vi.mock("@/composables/useLogs/useSearchStream", () => ({
  default: () => ({
    buildSearch: mockBuildSearch,
    getDataThroughStream: mockGetDataThroughStream,
  }),
}));

const { mockExtractFields } = vi.hoisted(() => ({ mockExtractFields: vi.fn() }));
vi.mock("@/composables/useLogs/useStreamFields", () => ({
  default: () => ({ extractFields: mockExtractFields }),
}));

const { mockConfig, mockLoadSemanticGroups, mockGetCachedSemanticGroups } = vi.hoisted(() => ({
  mockConfig: { isEnterprise: "false", isCloud: "false" },
  mockLoadSemanticGroups: vi.fn(),
  mockGetCachedSemanticGroups: vi.fn(() => null as unknown[] | null),
}));
vi.mock("@/aws-exports", () => ({ default: mockConfig }));
vi.mock("@/utils/semanticGroupsCache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/semanticGroupsCache")>()),
  loadSemanticGroups: mockLoadSemanticGroups,
  getCachedSemanticGroups: mockGetCachedSemanticGroups,
}));

const { mockSavedViewsGet } = vi.hoisted(() => ({
  mockSavedViewsGet: vi.fn(),
}));
vi.mock("@/services/saved_views", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { get: mockSavedViewsGet },
  });
});

vi.mock("@/utils/query/sqlIdentifiers", () => ({
  quoteSqlIdentifierIfNeeded: vi.fn((s: string) => `"${s}"`),
}));

const { mockArraysMatch } = vi.hoisted(() => ({ mockArraysMatch: vi.fn() }));
vi.mock("@/utils/zincutils", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    arraysMatch: mockArraysMatch,
    useLocalLogFilterField: vi.fn().mockReturnValue({ value: {} }),
    useLocalWrapContent: vi.fn().mockReturnValue(null),
  };
});

describe("useSearchBar Composable", () => {
  let wrapper: ReturnType<typeof mount>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetLogsAutoRunForTests();
    mockDeleteRunningQueries.mockResolvedValue({
      data: [{ is_success: true }],
    });
    mockBuildSearch.mockReturnValue({ query: { sql: "SELECT * FROM test" } });
    mockGetStream.mockResolvedValue({ schema: [{ name: "field1" }] });
    mockExtractFields.mockResolvedValue(undefined);
    wrapper = mount(TestComponent, {
      global: { plugins: [store, i18n] },
    });
  });

  describe("function existence", () => {
    it("should expose onStreamChange", () => {
      expect(typeof wrapper.vm.onStreamChange).toBe("function");
    });

    it("should expose getFunctions", () => {
      expect(typeof wrapper.vm.getFunctions).toBe("function");
    });

    it("should expose getSavedViews", () => {
      expect(typeof wrapper.vm.getSavedViews).toBe("function");
    });

    it("should expose getRegionInfo", () => {
      expect(typeof wrapper.vm.getRegionInfo).toBe("function");
    });

    it("fetches no clusters while the license locks super_cluster", async () => {
      const { default: searchService } = await import("@/services/search");
      store.state.zoConfig = { ...store.state.zoConfig, features: { super_cluster: "locked" } };
      try {
        wrapper.vm.getRegionInfo();
        expect(searchService.get_regions).not.toHaveBeenCalled();
        store.state.zoConfig = { ...store.state.zoConfig, features: {} };
        wrapper.vm.getRegionInfo();
        expect(searchService.get_regions).toHaveBeenCalledTimes(1);
      } finally {
        store.state.zoConfig = { ...store.state.zoConfig, features: {} };
      }
    });

    it("should expose setSelectedStreams", () => {
      expect(typeof wrapper.vm.setSelectedStreams).toBe("function");
    });

    it("should expose getQueryData", () => {
      expect(typeof wrapper.vm.getQueryData).toBe("function");
    });

    it("should expose sendCancelSearchMessage", () => {
      expect(typeof wrapper.vm.sendCancelSearchMessage).toBe("function");
    });

    it("should expose cancelQuery", () => {
      expect(typeof wrapper.vm.cancelQuery).toBe("function");
    });

    it("should expose handleQueryData", () => {
      expect(typeof wrapper.vm.handleQueryData).toBe("function");
    });

    it("should expose setDateTime", () => {
      expect(typeof wrapper.vm.setDateTime).toBe("function");
    });
  });

  describe("getQueryData — license-locked signal", () => {
    const lock = (features: Record<string, string>, streamType: string) => {
      const { searchObj } = searchState();
      searchObj.data.stream.streamLists = [{ label: "app", value: "app" }];
      searchObj.data.stream.selectedStream = ["app"];
      searchObj.data.stream.streamType = streamType;
      searchObj.loading = true;
      store.state.zoConfig = { ...store.state.zoConfig, features };
      return searchObj;
    };

    afterEach(() => {
      store.state.zoConfig = { ...store.state.zoConfig, features: {} };
      searchState().searchObj.data.stream.streamType = "logs";
    });

    it("sends no search for a locked stream type and clears the loading state", async () => {
      const searchObj = lock({ traces: "locked" }, "traces");
      await (wrapper.vm as any).getQueryData(false);
      expect(mockGetDataThroughStream).not.toHaveBeenCalled();
      expect(searchObj.loading).toBe(false);
    });

    it("sends no search for logs while logs is locked", async () => {
      lock({ logs: "locked" }, "logs");
      await (wrapper.vm as any).getQueryData(false);
      expect(mockGetDataThroughStream).not.toHaveBeenCalled();
    });

    it("still searches a stream type that is not locked", async () => {
      lock({ traces: "locked" }, "logs");
      await (wrapper.vm as any).getQueryData(false);
      expect(mockGetDataThroughStream).toHaveBeenCalled();
    });
  });

  describe("getQueryData — drawer-close rule and selection reset (4a §3.2.5, §3.2.7)", () => {
    const prime = (pending: boolean) => {
      const { searchObj } = searchState();
      searchObj.data.stream.streamLists = [{ label: "app", value: "app" }];
      searchObj.data.stream.selectedStream = ["app"];
      searchObj.meta.showDetailTab = true;
      searchObj.meta.resultGrid.navigation = {
        currentRowIndex: 49,
        selectionActive: true,
        pendingPageSelection: pending ? { page: 2, position: "first", requestId: null } : null,
      };
      return searchObj;
    };

    it("a new query closes the drawer and drops the open row", async () => {
      const searchObj = prime(true);
      await (wrapper.vm as any).getQueryData(false);
      expect(searchObj.meta.showDetailTab).toBe(false);
      expect(searchObj.meta.resultGrid.navigation).toEqual({
        currentRowIndex: null,
        selectionActive: false,
        pendingPageSelection: null,
      });
      expect(mockGetDataThroughStream).toHaveBeenCalledWith(false, undefined, {
        reuseSchema: false,
      });
    });

    it("a J/K crossing's page query keeps the drawer and the selection", async () => {
      const searchObj = prime(true);
      await (wrapper.vm as any).getQueryData(true);
      expect(searchObj.meta.showDetailTab).toBe(true);
      expect(searchObj.meta.resultGrid.navigation.currentRowIndex).toBe(49);
      expect(searchObj.meta.resultGrid.navigation.pendingPageSelection?.page).toBe(2);
      expect(mockGetDataThroughStream).toHaveBeenCalledWith(true, undefined, {
        reuseSchema: false,
      });
    });

    it("a mouse page query still closes the drawer", async () => {
      const searchObj = prime(false);
      await (wrapper.vm as any).getQueryData(true);
      expect(searchObj.meta.showDetailTab).toBe(false);
    });

    it("an auto-refresh query keeps the drawer and drops only the stale row index", async () => {
      const searchObj = prime(false);
      await (wrapper.vm as any).getQueryData(false, { origin: REFRESH_QUERY_ORIGIN });
      expect(searchObj.meta.showDetailTab).toBe(true);
      expect(searchObj.meta.resultGrid.navigation).toEqual({
        currentRowIndex: null,
        selectionActive: true,
        pendingPageSelection: null,
      });
      expect(mockGetDataThroughStream).toHaveBeenCalledWith(false, undefined, {
        reuseSchema: false,
      });
    });

    it("an auto-refresh query with the drawer closed still drops the selection", async () => {
      const searchObj = prime(false);
      searchObj.meta.showDetailTab = false;
      await (wrapper.vm as any).getQueryData(false, { origin: REFRESH_QUERY_ORIGIN });
      expect(searchObj.meta.resultGrid.navigation.currentRowIndex).toBeNull();
      expect(searchObj.meta.resultGrid.navigation.selectionActive).toBe(false);
    });
  });

  describe("getQueryData — semantic groups a filter needs", () => {
    let releaseGroups: (groups: unknown[]) => void;

    const prime = (query: string) => {
      const { searchObj } = searchState();
      searchObj.data.stream.streamLists = [{ label: "app", value: "app" }];
      searchObj.data.stream.selectedStream = ["app"];
      searchObj.data.query = query;
    };

    beforeEach(() => {
      mockConfig.isEnterprise = "true";
      mockGetCachedSemanticGroups.mockReturnValue(null);
      mockLoadSemanticGroups.mockReturnValue(
        new Promise((resolve) => {
          releaseGroups = resolve;
        }),
      );
    });

    afterEach(() => {
      mockConfig.isEnterprise = "false";
      searchState().searchObj.data.query = "";
    });

    it("waits for uncached groups before building a filtered search", async () => {
      prime("host = 'a'");
      const run = (wrapper.vm as any).getQueryData(false);
      await flushPromises();
      expect(mockGetDataThroughStream).not.toHaveBeenCalled();

      releaseGroups([]);
      await run;
      expect(mockGetDataThroughStream).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["no filter", "", null, "true"],
      ["cached groups", "host = 'a'", [], "true"],
      ["an OSS build", "host = 'a'", null, "false"],
    ])("dispatches in the same tick with %s", (_case, query, cached, enterprise) => {
      mockConfig.isEnterprise = enterprise as string;
      mockGetCachedSemanticGroups.mockReturnValue(cached as unknown[] | null);
      prime(query as string);
      void (wrapper.vm as any).getQueryData(false);
      expect(mockGetDataThroughStream).toHaveBeenCalledTimes(1);
      expect(mockLoadSemanticGroups).not.toHaveBeenCalled();
    });

    it("does not send a search superseded while it waited", async () => {
      prime("host = 'a'");
      const run = (wrapper.vm as any).getQueryData(false, { generationId: 987654 });
      releaseGroups([]);
      await run;
      expect(mockGetDataThroughStream).not.toHaveBeenCalled();
    });
  });

  describe("getQueryData — function catalog SQL mode needs", () => {
    let releaseCatalog: (list: unknown[]) => void;
    let fetchSpy: ReturnType<typeof vi.spyOn>;
    const catalogKey = () =>
      queryFunctionsQuery(store.state.selectedOrganization.identifier).queryKey;

    const prime = (sqlMode: boolean) => {
      const { searchObj } = searchState();
      searchObj.data.stream.streamLists = [{ label: "app", value: "app" }];
      searchObj.data.stream.selectedStream = ["app"];
      searchObj.meta.sqlMode = sqlMode;
    };

    beforeEach(() => {
      queryClient.removeQueries({ queryKey: catalogKey() });
      fetchSpy = vi.spyOn(queryClient, "fetchQuery").mockReturnValue(
        new Promise((resolve) => {
          releaseCatalog = resolve as (list: unknown[]) => void;
        }) as any,
      );
    });

    afterEach(() => {
      fetchSpy.mockRestore();
      queryClient.removeQueries({ queryKey: catalogKey() });
      searchState().searchObj.meta.sqlMode = false;
    });

    it("waits for an uncached catalog before building a SQL search", async () => {
      prime(true);
      const run = (wrapper.vm as any).getQueryData(false);
      await flushPromises();
      expect(mockGetDataThroughStream).not.toHaveBeenCalled();

      releaseCatalog([]);
      await run;
      expect(mockGetDataThroughStream).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["a cached catalog", true, true],
      ["non-SQL mode", false, false],
    ])("dispatches in the same tick with %s", (_case, sqlMode, cached) => {
      if (cached) queryClient.setQueryData(catalogKey(), []);
      prime(sqlMode as boolean);
      void (wrapper.vm as any).getQueryData(false);
      expect(mockGetDataThroughStream).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe("getQueryData — function catalog that fails to load", () => {
    let listSpy: ReturnType<typeof vi.spyOn>;
    const catalogKey = () =>
      queryFunctionsQuery(store.state.selectedOrganization.identifier).queryKey;

    beforeEach(() => {
      queryClient.removeQueries({ queryKey: catalogKey() });
      listSpy = vi.spyOn(queryFunctions, "list").mockRejectedValue({ response: { status: 500 } });
      const { searchObj } = searchState();
      searchObj.data.stream.streamLists = [{ label: "app", value: "app" }];
      searchObj.data.stream.selectedStream = ["app"];
      searchObj.meta.sqlMode = true;
    });

    afterEach(() => {
      vi.restoreAllMocks();
      queryClient.removeQueries({ queryKey: catalogKey() });
      searchState().searchObj.meta.sqlMode = false;
    });

    // setupTests turns retry off globally, so assert the opt-out the app's retry policy needs.
    it("asks once without retrying, then runs the search", async () => {
      const fetchSpy = vi.spyOn(queryClient, "fetchQuery");
      await (wrapper.vm as any).getQueryData(false);
      expect(fetchSpy).toHaveBeenCalledWith(expect.objectContaining({ retry: false }));
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(mockGetDataThroughStream).toHaveBeenCalledTimes(1);
    });

    it("does not wait again after a recent failure", async () => {
      await (wrapper.vm as any).getQueryData(false);
      mockGetDataThroughStream.mockClear();

      void (wrapper.vm as any).getQueryData(false);
      expect(mockGetDataThroughStream).toHaveBeenCalledTimes(1);
      expect(listSpy).toHaveBeenCalledTimes(1);
    });

    it("refetches in the background a minute after a failure, without waiting", async () => {
      await (wrapper.vm as any).getQueryData(false);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + CATALOG_RETRY_INTERVAL + 1);
      mockGetDataThroughStream.mockClear();

      void (wrapper.vm as any).getQueryData(false);
      expect(mockGetDataThroughStream).toHaveBeenCalledTimes(1);
      await flushPromises();
      expect(listSpy).toHaveBeenCalledTimes(2);
    });

    it("does not wait for a background refetch that is still in flight", async () => {
      await (wrapper.vm as any).getQueryData(false);
      listSpy.mockReturnValue(new Promise(() => {}));
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + CATALOG_RETRY_INTERVAL + 1);
      void (wrapper.vm as any).getQueryData(false);
      await flushPromises();
      expect(listSpy).toHaveBeenCalledTimes(2);
      mockGetDataThroughStream.mockClear();

      void (wrapper.vm as any).getQueryData(false);
      expect(mockGetDataThroughStream).toHaveBeenCalledTimes(1);
      expect(listSpy).toHaveBeenCalledTimes(2);
    });

    it("uses the catalog from the next search once a background refetch succeeds", async () => {
      await (wrapper.vm as any).getQueryData(false);
      const catalog = [{ name: "approx_distinct", kind: "aggregate" }];
      listSpy.mockResolvedValue({ data: { list: catalog } });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + CATALOG_RETRY_INTERVAL + 1);
      void (wrapper.vm as any).getQueryData(false);
      await flushPromises();
      expect(queryClient.getQueryData(catalogKey())).toEqual(catalog);

      mockGetDataThroughStream.mockClear();
      void (wrapper.vm as any).getQueryData(false);
      expect(mockGetDataThroughStream).toHaveBeenCalledTimes(1);
      expect(listSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe("onStreamChange", () => {
    it("clears carried-over selectedFields so FTS re-selects for the new stream", async () => {
      // Carried over from a previously selected stream. "field1" even exists
      // in the new stream's schema (per the getStream mock), but switching
      // streams should still drop it so the post-search fill-rate check picks
      // a fresh default column for the new stream.
      const { searchObj } = searchState();
      searchObj.data.stream.selectedStream = ["new_stream"];
      searchObj.data.stream.selectedFields = ["log", "field1"];

      await wrapper.vm.onStreamChange("");

      expect(searchObj.data.stream.selectedFields).toEqual([]);
    });

    it("drops the previous stream's values, so autocomplete never offers them for the new one", async () => {
      const { searchObj, fieldValues } = searchState();
      fieldValues.value = { field1: new Set(["old-stream-only"]) };
      const held = fieldValues.value;
      searchObj.data.stream.selectedStream = ["new_stream"];

      await wrapper.vm.onStreamChange("");

      expect(fieldValues.value).toBe(held);
      expect(fieldValues.value).toEqual({});
    });

    // searchObj.loading drives the results-grid skeleton, so it must stay off
    // when the stream change only refreshes the schema.
    describe("results-grid loading flag", () => {
      const originalQueryOnStreamSelection = store.state.zoConfig.query_on_stream_selection;
      const originalAutoQueryEnabled = store.state.zoConfig.auto_query_enabled;

      afterEach(() => {
        store.state.zoConfig.query_on_stream_selection = originalQueryOnStreamSelection;
        store.state.zoConfig.auto_query_enabled = originalAutoQueryEnabled;
      });

      it("stays false when Auto Run Query is off and search is button-triggered", async () => {
        store.state.zoConfig.query_on_stream_selection = true;
        store.state.zoConfig.auto_query_enabled = true;
        const { searchObj } = searchState();
        searchObj.data.stream.selectedStream = ["new_stream"];
        searchObj.meta.liveMode = false;
        searchObj.loading = false;

        // Asserted before the first await, where the flag is set.
        const pending = wrapper.vm.onStreamChange("");
        expect(searchObj.loading).toBe(false);
        await pending;

        expect(searchObj.loading).toBe(false);
      });

      it("requests one guarded 'stream' run after the fields load when Auto Run is on", async () => {
        store.state.zoConfig.query_on_stream_selection = true;
        store.state.zoConfig.auto_query_enabled = true;
        const { searchObj } = searchState();
        searchObj.data.stream.selectedStream = ["new_stream"];
        searchObj.data.stream.streamLists = [{ label: "new_stream", value: "new_stream" }];
        searchObj.meta.liveMode = true;
        searchObj.meta.editorDirty = false;
        searchObj.loading = false;
        const logs = vi.fn();
        useLogsAutoRun().setExecutors({ logs });

        await wrapper.vm.onStreamChange("", { origin: "selector" });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(logs).toHaveBeenCalledTimes(1);
        expect(logs.mock.calls[0][0]).toMatchObject({ reason: "stream", kind: "refinement" });
      });

      it("never runs for an editor-origin stream change (D3)", async () => {
        store.state.zoConfig.query_on_stream_selection = true;
        store.state.zoConfig.auto_query_enabled = true;
        const { searchObj } = searchState();
        searchObj.data.stream.selectedStream = ["typed_stream"];
        searchObj.meta.liveMode = true;
        const logs = vi.fn();
        useLogsAutoRun().setExecutors({ logs });

        await wrapper.vm.onStreamChange("", { origin: "editor" });
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(logs).not.toHaveBeenCalled();
      });

      it("builds the field list from the schema it just fetched instead of fetching it again", async () => {
        store.state.zoConfig.query_on_stream_selection = true;
        const { searchObj } = searchState();
        searchObj.data.stream.selectedStream = ["new_stream"];
        searchObj.data.streamResults = { list: [{ name: "new_stream", schema: [] }] } as any;

        await wrapper.vm.onStreamChange("", { origin: "selector" });

        expect(mockExtractFields).toHaveBeenCalledWith({ reuseLoadedSchema: true });
        expect(searchObj.data.streamResults.list[0].schema).toEqual([{ name: "field1" }]);
      });

      it("keeps the results skeleton until the stream's run has started", async () => {
        store.state.zoConfig.query_on_stream_selection = true;
        store.state.zoConfig.auto_query_enabled = true;
        const { searchObj } = searchState();
        searchObj.data.stream.selectedStream = ["new_stream"];
        searchObj.data.stream.streamLists = [{ label: "new_stream", value: "new_stream" }];
        searchObj.meta.liveMode = true;
        searchObj.meta.editorDirty = false;
        let pendingAtRun: boolean | null = null;
        useLogsAutoRun().setExecutors({
          logs: () => void (pendingAtRun = streamSwitchPending.value),
        });

        const switching = wrapper.vm.onStreamChange("", { origin: "selector" });
        expect(streamSwitchPending.value).toBe(true);
        await switching;
        expect(streamSwitchPending.value).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(pendingAtRun).toBe(true);
        expect(streamSwitchPending.value).toBe(false);
      });

      it("shows no results skeleton for an editor-origin stream change, which never runs", async () => {
        const { searchObj } = searchState();
        searchObj.data.stream.selectedStream = ["typed_stream"];

        const switching = wrapper.vm.onStreamChange("", { origin: "editor" });
        expect(streamSwitchPending.value).toBe(false);
        await switching;
      });

      it("keeps the legacy run when the deployment auto-queries on stream selection", async () => {
        store.state.zoConfig.query_on_stream_selection = false;
        const { searchObj } = searchState();
        searchObj.data.stream.selectedStream = ["new_stream"];
        searchObj.meta.liveMode = false;
        searchObj.loading = false;
        const logs = vi.fn();
        useLogsAutoRun().setExecutors({ logs });

        await wrapper.vm.onStreamChange("");

        expect(logs).toHaveBeenCalledTimes(1);
        expect(logs.mock.calls[0][0]).toMatchObject({ reason: "explicit", kind: "explicit" });
      });
    });

    describe("SQL mode query for several streams", () => {
      const schemas: Record<string, { name: string }[]> = {
        foo: [{ name: "_timestamp" }, { name: "shared" }, { name: "foo_only" }],
        bar: [{ name: "_timestamp" }, { name: "shared" }, { name: "bar_only" }],
      };

      afterEach(() => {
        const { searchObj } = searchState();
        searchObj.meta.sqlMode = false;
        searchObj.meta.quickMode = false;
        searchObj.data.stream.interestingFieldList = [];
        searchObj.data.query = "";
        searchObj.data.editorValue = "";
      });

      // The interesting fields are still the first stream's, so a shared list would name them in the second arm.
      it.each([
        ["foo", "bar"],
        ["bar", "foo"],
      ])("selects only the arm's own fields when %s is picked before %s", async (first, second) => {
        mockGetStream.mockImplementation(async (name: string) => ({ schema: schemas[name] }));
        const { searchObj } = searchState();
        searchObj.meta.sqlMode = true;
        searchObj.meta.quickMode = true;
        searchObj.data.stream.selectedStream = [first, second];
        searchObj.data.stream.interestingFieldList = ["_timestamp", "shared", `${first}_only`];

        await (wrapper.vm as any).onStreamChange("", { origin: "selector" });

        expect(searchObj.data.query).toBe(
          `SELECT "_timestamp","shared","${first}_only" FROM "${first}"` +
            ` UNION ALL BY NAME SELECT "_timestamp","shared" FROM "${second}"`,
        );
      });

      it("selects * in every arm when quick mode is off", async () => {
        mockGetStream.mockImplementation(async (name: string) => ({ schema: schemas[name] }));
        const { searchObj } = searchState();
        searchObj.meta.sqlMode = true;
        searchObj.data.stream.selectedStream = ["foo", "bar"];
        searchObj.data.stream.interestingFieldList = ["_timestamp", "foo_only"];

        await (wrapper.vm as any).onStreamChange("", { origin: "selector" });

        expect(searchObj.data.query).toBe(
          'SELECT * FROM "foo" UNION ALL BY NAME SELECT * FROM "bar"',
        );
      });
    });
  });

  describe("cancelQuery", () => {
    it("should resolve true immediately when not enterprise", async () => {
      const result = await wrapper.vm.cancelQuery();
      expect(result).toBe(true);
    });

    it("should resolve true when no trace IDs exist", async () => {
      const result = await wrapper.vm.cancelQuery();
      expect(result).toBe(true);
      expect(mockDeleteRunningQueries).not.toHaveBeenCalled();
    });
  });

  describe("sendCancelSearchMessage", () => {
    it("should set isOperationCancelled false for empty search requests", () => {
      wrapper.vm.sendCancelSearchMessage([]);
      expect(mockCancelSearchQuery).not.toHaveBeenCalled();
    });

    it("should send cancel for each search request trace ID", () => {
      const searchRequests = ["trace-1", "trace-2", "trace-3"];

      wrapper.vm.sendCancelSearchMessage(searchRequests);

      expect(mockCancelSearchQuery).toHaveBeenCalledTimes(3);
      expect(mockCancelSearchQuery).toHaveBeenCalledWith({
        trace_id: "trace-1",
        org_id: expect.any(String),
      });
      expect(mockCancelSearchQuery).toHaveBeenCalledWith({
        trace_id: "trace-2",
        org_id: expect.any(String),
      });
    });

    it("should handle single search request", () => {
      wrapper.vm.sendCancelSearchMessage(["trace-single"]);

      expect(mockCancelSearchQuery).toHaveBeenCalledTimes(1);
      expect(mockCancelSearchQuery).toHaveBeenCalledWith({
        trace_id: "trace-single",
        org_id: expect.any(String),
      });
    });
  });

  describe("getSavedViews", () => {
    it("should set loadingSavedView true during fetch", async () => {
      mockSavedViewsGet.mockReturnValue(
        new Promise(() => {}), // Never resolves
      );

      wrapper.vm.getSavedViews();
      // Loading state is set before the async call
    });

    it("lists only logs views: untyped ones and view_type logs", async () => {
      mockSavedViewsGet.mockResolvedValue({
        data: {
          views: [
            { view_id: "1", view_name: "legacy" },
            { view_id: "2", view_name: "logs", view_type: "logs" },
            { view_id: "3", view_name: "traces", view_type: "traces" },
            { view_id: "4", view_name: "grid", view_type: "metrics_explorer" },
          ],
        },
      });

      wrapper.vm.getSavedViews(true);
      await flushPromises();

      const ids = searchState().searchObj.data.savedViews.map((v: any) => v.view_id);
      expect(ids).toEqual(["1", "2"]);
    });

    it("resolves with the complete list on success and undefined on failure", async () => {
      const views = [
        { view_id: "1", view_name: "legacy" },
        { view_id: "3", view_name: "traces", view_type: "traces" },
      ];
      mockSavedViewsGet.mockResolvedValue({ data: { views } });
      await expect(wrapper.vm.getSavedViews(true)).resolves.toEqual(views);

      mockSavedViewsGet.mockRejectedValue(new Error("boom"));
      await expect(wrapper.vm.getSavedViews(true)).resolves.toBeUndefined();
      expect(searchState().searchObj.loadingSavedView).toBe(false);
    });
  });

  describe("getFunctions", () => {
    it("should call getAllFunctions when functions list is empty", async () => {
      store.state.organizationData.functions = [];
      mockGetAllFunctions.mockResolvedValue(undefined);

      await wrapper.vm.getFunctions();
      expect(mockGetAllFunctions).toHaveBeenCalled();
    });

    /// Asking every time is the point: the query answers from cache while it is
    /// fresh, so a populated store must not be what decides.
    it("still calls getAllFunctions when the store already holds a list", async () => {
      store.state.organizationData.functions = [
        { name: "existing", num_args: 1, function: "fn() {}" },
      ];
      mockGetAllFunctions.mockResolvedValue(undefined);

      await wrapper.vm.getFunctions();
      expect(mockGetAllFunctions).toHaveBeenCalled();
    });

    it("should show error notification on failure", async () => {
      store.state.organizationData.functions = [];
      mockGetAllFunctions.mockRejectedValue(new Error("Network error"));

      await wrapper.vm.getFunctions();
      expect(mockShowErrorNotification).toHaveBeenCalledWith("Error while fetching functions");
    });
  });

  describe("setDateTime", () => {
    it("should be callable with valid period", () => {
      expect(() => wrapper.vm.setDateTime("5m")).not.toThrow();
    });

    it("should be callable with days period", () => {
      expect(() => wrapper.vm.setDateTime("1d")).not.toThrow();
    });

    it("should be callable with hours period", () => {
      expect(() => wrapper.vm.setDateTime("2h")).not.toThrow();
    });

    it("should be callable with weeks period", () => {
      expect(() => wrapper.vm.setDateTime("1w")).not.toThrow();
    });

    it("should handle default period", () => {
      expect(() => wrapper.vm.setDateTime("15m")).not.toThrow();
    });
  });
});
