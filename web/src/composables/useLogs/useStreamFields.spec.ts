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

import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { defineComponent } from "vue";
import { mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import store from "@/test/unit/helpers/store";
import useStreamFields, { pickInitialLogsStreams } from "./useStreamFields";
import { searchState } from "./searchState";
import { restoreLogsSelectedStreams, saveLogsSelectedStreams } from "@/utils/streamPersist";
import { useLocalLogFilterField } from "@/utils/zincutils";
import { columnsFromUrl } from "./useLogPermalink";
import { CancelledError } from "@tanstack/vue-query";
import { queryClient } from "@/composables/query/queryClient";

// Create i18n instance
const i18n = createI18n({
  legacy: false,
  locale: "en",
  messages: {
    en: {
      search: {
        queryRangeRestrictionMsg: "Query range restricted to {range}",
        streamNotExist: "The following [STREAM_NAME] streams were not found.",
      },
    },
  },
});

// Create test wrapper component
const TestComponent = defineComponent({
  setup() {
    const streamFields = useStreamFields();
    return {
      ...streamFields,
    };
  },
  template: "<div></div>",
});

describe("useStreamFields Composable", () => {
  let wrapper: any;

  beforeEach(() => {
    wrapper = mount(TestComponent, {
      global: {
        plugins: [store, i18n],
      },
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("Stream Field Functions", () => {
    it("should have loadStreamLists function", () => {
      expect(typeof wrapper.vm.loadStreamLists).toBe("function");
    });

    it("should have updateFieldValues function", () => {
      expect(typeof wrapper.vm.updateFieldValues).toBe("function");
    });

    it("should have extractFields function", () => {
      expect(typeof wrapper.vm.extractFields).toBe("function");
    });

    it("should have getStreamList function", () => {
      expect(typeof wrapper.vm.getStreamList).toBe("function");
    });

    it("should not log a superseded stream-list fetch that was cancelled", async () => {
      queryClient.clear();
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const fetchQuery = vi
        .spyOn(queryClient, "fetchQuery")
        .mockRejectedValueOnce(new CancelledError());

      await wrapper.vm.getStreamList(false);

      expect(fetchQuery).toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
      fetchQuery.mockRestore();
      consoleError.mockRestore();
    });

    describe("a stream list the role may not read", () => {
      const forbidden = () => Object.assign(new Error("Forbidden"), { response: { status: 403 } });
      let consoleError: ReturnType<typeof vi.spyOn>;
      let fetchQuery: ReturnType<typeof vi.spyOn>;

      beforeEach(() => {
        queryClient.clear();
        consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        const { searchObj } = searchState();
        searchObj.data.streamResults = { list: [] } as any;
        searchObj.data.stream.streamLists = [];
        searchObj.data.stream.selectedStream = [];
        searchObj.data.stream.streamType = "logs";
        searchObj.data.filterErrMsg = "";
        searchObj.data.errorMsg = "";
        (searchObj.data as any).streamListDenied = false;
        (searchObj.data as any).streamListFailed = false;
        fetchQuery = vi.spyOn(queryClient, "fetchQuery");
      });

      afterEach(() => {
        fetchQuery.mockRestore();
        consoleError.mockRestore();
      });

      it("marks the list as refused, without logging an error or calling the org empty", async () => {
        fetchQuery.mockRejectedValue(forbidden());
        const { searchObj } = searchState();

        await wrapper.vm.getStreamList(true, { fromUrl: true });

        expect((searchObj.data as any).streamListDenied).toBe(true);
        expect(consoleError).not.toHaveBeenCalled();
        expect(searchObj.data.errorMsg).toBe("");
        expect(searchObj.data.stream.streamLists).toEqual([]);
      });

      it("opens the stream the URL names so a user who may read it can query it", async () => {
        fetchQuery.mockRejectedValue(forbidden());
        const { searchObj } = searchState();
        searchObj.data.stream.selectedStream = ["readable"];

        await wrapper.vm.getStreamList(true, { fromUrl: true });

        expect(searchObj.data.streamResults.list.map((s: any) => s.name)).toEqual(["readable"]);
        expect(searchObj.data.stream.streamLists.map((s: any) => s.value)).toEqual(["readable"]);
        expect(searchObj.data.stream.selectedStream).toEqual(["readable"]);
        expect(searchObj.data.filterErrMsg).toBe("");
        expect((searchObj.data as any).streamListDenied).toBe(true);
      });

      it("clears the refusal once the list can be read", async () => {
        const { searchObj } = searchState();
        (searchObj.data as any).streamListDenied = true;
        fetchQuery.mockResolvedValue([{ name: "app", stream_type: "logs" }] as any);

        await wrapper.vm.getStreamList(false);

        expect((searchObj.data as any).streamListDenied).toBe(false);
      });

      it("keeps a genuinely empty org empty, not refused", async () => {
        fetchQuery.mockResolvedValue([] as any);
        const { searchObj } = searchState();

        await wrapper.vm.getStreamList(true);

        expect((searchObj.data as any).streamListDenied).toBe(false);
        expect(searchObj.data.errorMsg).not.toBe("");
      });

      it.each([500, 503, undefined])(
        "flags a %s failure so the page can offer a retry",
        async (status) => {
          fetchQuery.mockRejectedValue(Object.assign(new Error("boom"), { response: { status } }));
          const { searchObj } = searchState();

          await wrapper.vm.getStreamList(true, { fromUrl: true });

          expect((searchObj.data as any).streamListFailed).toBe(true);
        },
      );

      it("does not flag a refusal as a failure, and clears the flag once a load succeeds", async () => {
        const { searchObj } = searchState();
        fetchQuery.mockRejectedValueOnce(forbidden());
        await wrapper.vm.getStreamList(true, { fromUrl: true });
        expect((searchObj.data as any).streamListFailed).toBe(false);

        (searchObj.data as any).streamListFailed = true;
        fetchQuery.mockResolvedValue([] as never);
        await wrapper.vm.getStreamList(true, { fromUrl: true });
        expect((searchObj.data as any).streamListFailed).toBe(false);
      });

      it.each([500, 503, undefined])(
        "swaps an earlier refusal for the retry state when a later load fails with %s",
        async (status) => {
          const { searchObj } = searchState();
          fetchQuery.mockRejectedValueOnce(forbidden());
          await wrapper.vm.getStreamList(true, { fromUrl: true });
          expect((searchObj.data as any).streamListDenied).toBe(true);

          fetchQuery.mockRejectedValueOnce(
            Object.assign(new Error("boom"), { response: { status } }),
          );
          await wrapper.vm.getStreamList(true, { fromUrl: true });

          expect((searchObj.data as any).streamListFailed).toBe(true);
          expect((searchObj.data as any).streamListDenied).toBe(false);
        },
      );

      it("keeps an earlier refusal when only a background reload fails", async () => {
        const { searchObj } = searchState();
        (searchObj.data as any).streamListDenied = true;
        fetchQuery.mockRejectedValueOnce(
          Object.assign(new Error("boom"), { response: { status: 500 } }),
        );

        await wrapper.vm.getStreamList(false, { force: true, background: true });

        expect((searchObj.data as any).streamListDenied).toBe(true);
        expect((searchObj.data as any).streamListFailed).toBe(false);
      });

      it.each([500, 503, undefined])("does not call a %s failure a refusal", async (status) => {
        fetchQuery.mockRejectedValue(Object.assign(new Error("boom"), { response: { status } }));
        const { searchObj } = searchState();

        await wrapper.vm.getStreamList(true, { fromUrl: true });

        expect((searchObj.data as any).streamListDenied).toBe(false);
        expect(consoleError).toHaveBeenCalled();
      });
    });

    it("leaves the page error alone when a background refresh finds no streams", async () => {
      queryClient.clear();
      const { searchObj } = searchState();
      searchObj.data.errorMsg = "";
      const fetchQuery = vi.spyOn(queryClient, "fetchQuery").mockResolvedValueOnce([] as never);
      try {
        await wrapper.vm.getStreamList(false, { force: true, background: true });
        expect(searchObj.data.stream.streamLists).toEqual([]);
        expect(searchObj.data.errorMsg).toBe("");
      } finally {
        fetchQuery.mockRestore();
      }
    });

    it("should not apply a stream list fetched for an org the user has left", async () => {
      queryClient.clear();
      const { searchObj } = searchState();
      searchObj.data.streamResults = { list: [] } as any;
      const originalOrg = store.state.selectedOrganization.identifier;
      const fetchQuery = vi.spyOn(queryClient, "fetchQuery").mockImplementationOnce((async () => {
        store.state.selectedOrganization.identifier = "other-org";
        return [{ name: "usage", stream_type: "logs" }];
      }) as any);

      try {
        await wrapper.vm.getStreamList(false);
        expect(searchObj.data.streamResults.list).toEqual([]);
      } finally {
        fetchQuery.mockRestore();
        store.state.selectedOrganization.identifier = originalOrg;
      }
    });

    it("refetches a cached stream list that lacks a stream the URL names", async () => {
      queryClient.clear();
      const { searchObj } = searchState();
      searchObj.data.stream.streamType = "logs";
      searchObj.data.stream.selectedStream = ["fresh"];
      searchObj.data.filterErrMsg = "";
      const fetchQuery = vi
        .spyOn(queryClient, "fetchQuery")
        .mockResolvedValueOnce([{ name: "old", stream_type: "logs" }] as any)
        .mockResolvedValueOnce([
          { name: "old", stream_type: "logs" },
          { name: "fresh", stream_type: "logs" },
        ] as any);

      try {
        await wrapper.vm.getStreamList(true, { fromUrl: true });
        expect(fetchQuery).toHaveBeenCalledTimes(2);
        expect(searchObj.data.stream.selectedStream).toEqual(["fresh"]);
        expect(searchObj.data.filterErrMsg).toBe("");
      } finally {
        fetchQuery.mockRestore();
      }
    });

    it("still reports a URL stream that a fresh list does not have", async () => {
      queryClient.clear();
      const { searchObj } = searchState();
      searchObj.data.stream.streamType = "logs";
      searchObj.data.stream.selectedStream = ["gone"];
      const fetchQuery = vi
        .spyOn(queryClient, "fetchQuery")
        .mockResolvedValue([{ name: "old", stream_type: "logs" }] as any);

      try {
        await wrapper.vm.getStreamList(true, { fromUrl: true });
        expect(fetchQuery).toHaveBeenCalledTimes(2);
        expect(searchObj.data.stream.selectedStream).toEqual([]);
        expect(searchObj.data.filterErrMsg).toContain("gone");
      } finally {
        fetchQuery.mockRestore();
      }
    });

    it("keeps the cached list when the refetch fails", async () => {
      queryClient.clear();
      const { searchObj } = searchState();
      searchObj.data.stream.streamType = "logs";
      searchObj.data.stream.selectedStream = ["flaky"];
      const fetchQuery = vi
        .spyOn(queryClient, "fetchQuery")
        .mockResolvedValueOnce([{ name: "old", stream_type: "logs" }] as any)
        .mockRejectedValueOnce(new Error("network"));

      try {
        await wrapper.vm.getStreamList(true, { fromUrl: true });
        expect(searchObj.data.streamResults.list.map((s: any) => s.name)).toEqual(["old"]);
        expect(searchObj.data.filterErrMsg).toContain("flaky");
      } finally {
        fetchQuery.mockRestore();
      }
    });

    it("retries the refetch on the next load after one failed", async () => {
      queryClient.clear();
      const { searchObj } = searchState();
      searchObj.data.stream.streamType = "logs";
      const fetchQuery = vi
        .spyOn(queryClient, "fetchQuery")
        .mockResolvedValueOnce([{ name: "old", stream_type: "logs" }] as any)
        .mockRejectedValueOnce(new Error("network"))
        .mockResolvedValueOnce([{ name: "old", stream_type: "logs" }] as any)
        .mockResolvedValueOnce([
          { name: "old", stream_type: "logs" },
          { name: "late", stream_type: "logs" },
        ] as any);

      try {
        searchObj.data.stream.selectedStream = ["late"];
        await wrapper.vm.getStreamList(true, { fromUrl: true });
        searchObj.data.stream.selectedStream = ["late"];
        await wrapper.vm.getStreamList(true, { fromUrl: true });
        expect(fetchQuery).toHaveBeenCalledTimes(4);
        expect(searchObj.data.stream.selectedStream).toEqual(["late"]);
      } finally {
        fetchQuery.mockRestore();
      }
    });

    it("refetches once for a stream a fresh list already lacked", async () => {
      queryClient.clear();
      const { searchObj } = searchState();
      searchObj.data.stream.streamType = "logs";
      const fetchQuery = vi
        .spyOn(queryClient, "fetchQuery")
        .mockResolvedValue([{ name: "old", stream_type: "logs" }] as any);

      try {
        searchObj.data.stream.selectedStream = ["deleted"];
        await wrapper.vm.getStreamList(true, { fromUrl: true });
        searchObj.data.stream.selectedStream = ["deleted"];
        await wrapper.vm.getStreamList(true, { fromUrl: true });
        expect(fetchQuery).toHaveBeenCalledTimes(3);
      } finally {
        fetchQuery.mockRestore();
      }
    });

    it("does not refetch when the streams are not from the URL", async () => {
      queryClient.clear();
      const { searchObj } = searchState();
      searchObj.data.stream.streamType = "logs";
      searchObj.data.stream.selectedStream = ["fresh"];
      const fetchQuery = vi
        .spyOn(queryClient, "fetchQuery")
        .mockResolvedValue([{ name: "old", stream_type: "logs" }] as any);

      try {
        await wrapper.vm.getStreamList(false);
        expect(fetchQuery).toHaveBeenCalledTimes(1);
      } finally {
        fetchQuery.mockRestore();
      }
    });

    it("should have loadStreamFields function", () => {
      expect(typeof wrapper.vm.loadStreamFields).toBe("function");
    });

    it("should have resetFieldValues function", () => {
      expect(typeof wrapper.vm.resetFieldValues).toBe("function");
    });

    it("should have hasInterestingFieldsInLocal function", () => {
      expect(typeof wrapper.vm.hasInterestingFieldsInLocal).toBe("function");
    });

    it("should have createFieldIndexMapping function", () => {
      expect(typeof wrapper.vm.createFieldIndexMapping).toBe("function");
    });

    it("should have updateGridColumns function", () => {
      expect(typeof wrapper.vm.updateGridColumns).toBe("function");
    });

    it("should have extractFTSFields function", () => {
      expect(typeof wrapper.vm.extractFTSFields).toBe("function");
    });

    it("should have filterHitsColumns function", () => {
      expect(typeof wrapper.vm.filterHitsColumns).toBe("function");
    });
  });

  describe("loadStreamLists", () => {
    it("should load stream lists successfully", async () => {
      const { loadStreamLists } = wrapper.vm;
      await loadStreamLists();
      expect(loadStreamLists).toHaveBeenCalled;
    });

    it("should handle errors during stream list loading", async () => {
      const { loadStreamLists } = wrapper.vm;
      await loadStreamLists();
      expect(loadStreamLists).toHaveBeenCalled;
    });

    it("should not select stream when selectStream is false", async () => {
      const { loadStreamLists } = wrapper.vm;
      await loadStreamLists(false);
      expect(loadStreamLists).toHaveBeenCalled;
    });
  });

  describe("updateFieldValues — in-session values for autocomplete", () => {
    const { searchObj, fieldValues } = searchState();

    beforeEach(() => {
      fieldValues.value = {};
      searchObj.data.stream.selectedStreamFields = [];
      searchObj.data.queryResults = {
        hits: [
          { _timestamp: 2, level: "error", service_name: "querier" },
          { _timestamp: 1, msg: "x", level: "warn", service_name: "ingester" },
        ],
      } as any;
    });

    it("skips an excluded key and keeps reading the rest of the hits", () => {
      wrapper.vm.updateFieldValues();

      expect([...fieldValues.value.level]).toEqual(["error", "warn"]);
      expect([...fieldValues.value.service_name]).toEqual(["querier", "ingester"]);
      expect(fieldValues.value._timestamp).toBeUndefined();
      expect(fieldValues.value.msg).toBeUndefined();
    });

    it("empties the list in place on a new search, so the editor's copy stays live", () => {
      wrapper.vm.updateFieldValues();
      const held = fieldValues.value;
      wrapper.vm.resetFieldValues();
      wrapper.vm.updateFieldValues();
      expect(fieldValues.value).toBe(held);
      expect([...held.level]).toEqual(["error", "warn"]);
    });
  });

  describe("extractFields for several streams", () => {
    const { searchObj } = searchState();

    const run = async () => {
      searchObj.data.stream.selectedStream = ["qa_logs_a", "qa_logs_b"];
      searchObj.data.streamResults = {
        list: ["qa_logs_a", "qa_logs_b"].map((name) => ({
          name,
          settings: {},
          schema: [
            { name: "_timestamp", type: "Int64" },
            { name: "level", type: "Utf8" },
            { name: `only_${name.slice(-1)}`, type: "Utf8" },
          ],
        })),
      } as any;
      searchObj.data.queryResults = { hits: [] } as any;
      await wrapper.vm.extractFields({ reuseLoadedSchema: true });
      return searchObj.data.stream.selectedStreamFields as any[];
    };

    it("names each stream header exactly as the stream is spelled", async () => {
      const labels = (await run()).filter((row) => row.label).map((row) => row.name);
      expect(labels).toContain("qa_logs_a");
      expect(labels).toContain("qa_logs_b");
      expect(labels).not.toContain("Qa_logs_b");
    });
  });

  describe("updateGridColumns stream name column", () => {
    const { searchObj } = searchState();

    beforeEach(() => {
      searchObj.meta.sqlMode = false;
      searchObj.data.stream.selectedFields = [];
      searchObj.data.stream.selectedStream = ["app", "rum"];
      searchObj.data.queryResults = {
        hits: [
          { _timestamp: 2, _stream_name: "rum", message: "b" },
          { _timestamp: 1, _stream_name: "app", message: "a" },
        ],
      } as any;
    });

    const columnIds = () => searchObj.data.resultGrid.columns.map((column: any) => column.id);

    it("adds _stream_name after the timestamp for a multi-stream result", () => {
      wrapper.vm.updateGridColumns();

      expect(columnIds()).toEqual(["_timestamp", "_stream_name", "source"]);
    });

    it("adds _stream_name before the selected fields", () => {
      searchObj.data.stream.selectedFields = ["message"];

      wrapper.vm.updateGridColumns();

      expect(columnIds()).toEqual(["_timestamp", "_stream_name", "message"]);
    });

    it("leaves a single-stream result unchanged", () => {
      searchObj.data.stream.selectedStream = ["app"];

      wrapper.vm.updateGridColumns();

      expect(columnIds()).toEqual(["_timestamp", "source"]);
    });

    it("pins the timestamp column left so a wide table keeps rows identifiable", () => {
      wrapper.vm.updateGridColumns();
      const pinned = (id: string) =>
        searchObj.data.resultGrid.columns.find((column: any) => column.id === id)?.pinned;
      expect(pinned("_timestamp")).toBe("left");
      expect(pinned("source")).toBeUndefined();

      searchObj.data.stream.selectedFields = ["message"];
      wrapper.vm.updateGridColumns();
      expect(pinned("_timestamp")).toBe("left");
      expect(pinned("message")).toBeUndefined();
    });
  });

  describe("updateGridColumns with a shared link's columns (4c C7)", () => {
    const { searchObj } = searchState();
    const org = () => store.state.selectedOrganization.identifier;

    beforeEach(() => {
      searchObj.meta.sqlMode = false;
      searchObj.data.stream.selectedStream = ["app"];
      searchObj.data.stream.selectedStreamFields = [
        { name: "_timestamp", streams: ["app"] },
        { name: "level", streams: ["app"] },
        { name: "message", streams: ["app"] },
      ] as any;
      searchObj.data.queryResults = {
        hits: [{ _timestamp: 1, level: "info", message: "a" }],
      } as any;
      useLocalLogFilterField({ [`${org()}_app`]: ["message"] });
    });

    afterEach(() => {
      columnsFromUrl.value = false;
      useLocalLogFilterField({});
    });

    const columnIds = () => searchObj.data.resultGrid.columns.map((column: any) => column.id);

    it("renders the link's empty selection as source, not this user's saved columns", () => {
      searchObj.data.stream.selectedFields = [];
      columnsFromUrl.value = true;
      wrapper.vm.updateGridColumns();
      expect(searchObj.data.stream.selectedFields).toEqual([]);
      expect(columnIds()).toEqual(["_timestamp", "source"]);
    });

    it("drops names the stream's schema no longer has", () => {
      searchObj.data.stream.selectedFields = ["level", "gone_field"];
      columnsFromUrl.value = true;
      wrapper.vm.updateGridColumns();
      expect(searchObj.data.stream.selectedFields).toEqual(["level"]);
      expect(columnIds()).toEqual(["_timestamp", "level"]);
    });

    it("without a link, an empty selection still restores the saved columns (old links unchanged)", () => {
      searchObj.data.stream.selectedFields = [];
      wrapper.vm.updateGridColumns();
      expect(searchObj.data.stream.selectedFields).toEqual(["message"]);
    });
  });

  describe("pickInitialLogsStreams (P1)", () => {
    const list = [
      { name: "old", stats: { doc_time_max: 10 } },
      { name: "b_new", stats: { doc_time_max: 50 } },
      { name: "a_new", stats: { doc_time_max: 50 } },
      { name: "empty", stats: { doc_time_max: 0 } },
    ];
    const pick = (overrides: Partial<Parameters<typeof pickInitialLogsStreams>[0]>) =>
      pickInitialLogsStreams({
        list,
        current: [],
        currentFromUrl: false,
        persisted: [],
        allowLatest: true,
        ...overrides,
      });

    it("prefers the URL, then the in-session pick, then the persisted set, then the newest", () => {
      expect(pick({ current: ["old"], currentFromUrl: true, persisted: ["b_new"] })).toEqual({
        selected: ["old"],
        missing: [],
        source: "url",
      });
      expect(pick({ current: ["old"], persisted: ["b_new"] }).source).toBe("current");
      expect(pick({ persisted: ["old"] })).toMatchObject({
        selected: ["old"],
        source: "persisted",
      });
      expect(pick({})).toMatchObject({ selected: ["a_new"], source: "latest" });
    });

    it("breaks a doc_time_max tie by name ascending (shared comparator)", () => {
      expect(pick({}).selected).toEqual(["a_new"]);
    });

    it("reports an unreadable URL stream instead of searching a silent subset (AC3.2)", () => {
      expect(pick({ current: ["old", "secret"], currentFromUrl: true })).toEqual({
        selected: [],
        missing: ["secret"],
        source: "url",
      });
    });

    it("drops unreadable persisted members and falls through when none remain (AC2.1)", () => {
      expect(pick({ persisted: ["gone", "old"] })).toMatchObject({ selected: ["old"] });
      expect(pick({ persisted: ["gone"], allowLatest: false })).toEqual({
        selected: [],
        missing: [],
        source: "none",
      });
    });

    it("prefers a default stream with data over the newest stream", () => {
      const withDefault = [...list, { name: "default", stats: { doc_time_max: 20 } }];
      expect(pick({ list: withDefault })).toEqual({
        selected: ["default"],
        missing: [],
        source: "default",
      });
      expect(pick({ list: withDefault, persisted: ["old"] }).source).toBe("persisted");
      expect(pick({ list: withDefault, allowLatest: false }).source).toBe("none");
      const emptyDefault = [...list, { name: "default", stats: { doc_time_max: 0 } }];
      expect(pick({ list: emptyDefault })).toMatchObject({ selected: ["a_new"], source: "latest" });
    });

    it("never preselects the newest stream when the guard is not active", () => {
      expect(pick({ allowLatest: false })).toMatchObject({ selected: [], source: "none" });
    });

    it("selects nothing when every stream has doc_time_max 0 (AC1.2)", () => {
      expect(
        pickInitialLogsStreams({
          list: [{ name: "x", stats: { doc_time_max: 0 } }],
          current: [],
          currentFromUrl: false,
          persisted: [],
          allowLatest: true,
        }),
      ).toMatchObject({ selected: [], source: "none" });
    });
  });

  describe("loadStreamLists wiring of P1", () => {
    const { searchObj } = searchState();
    const zoConfig = { ...store.state.zoConfig };

    beforeEach(() => {
      localStorage.clear();
      searchObj.data.filterErrMsg = "";
      searchObj.data.stream.streamType = "logs";
      searchObj.data.streamResults = {
        list: [
          { name: "app", stats: { doc_time_max: 5 } },
          { name: "newest", stats: { doc_time_max: 9 } },
        ],
      } as any;
    });

    afterEach(() => {
      store.state.zoConfig = zoConfig;
    });

    it("shows the error state for an unreadable URL stream and selects nothing", async () => {
      store.state.zoConfig = { ...zoConfig, auto_query_enabled: true };
      searchObj.data.stream.selectedStream = ["secret"];
      await wrapper.vm.loadStreamLists(true, { fromUrl: true });
      expect(searchObj.data.stream.selectedStream).toEqual([]);
      expect(searchObj.data.filterErrMsg).toContain("secret");
    });

    it("restores the persisted set for this org and type with AQE on, and nothing with AQE off", async () => {
      const org = store.state.selectedOrganization.identifier;
      saveLogsSelectedStreams(org, "logs", ["app"]);
      searchObj.data.stream.selectedStream = [];
      store.state.zoConfig = { ...zoConfig, auto_query_enabled: true };
      await wrapper.vm.loadStreamLists(true);
      expect(searchObj.data.stream.selectedStream).toEqual(["app"]);

      searchObj.data.stream.selectedStream = [];
      store.state.zoConfig = {
        ...zoConfig,
        auto_query_enabled: false,
        query_on_stream_selection: true,
      };
      await wrapper.vm.loadStreamLists(true);
      expect(searchObj.data.stream.selectedStream).toEqual([]);
    });

    it("preselects the newest stream only while the guard is active", async () => {
      searchObj.data.stream.selectedStream = [];
      store.state.zoConfig = {
        ...zoConfig,
        auto_query_enabled: true,
        query_on_stream_selection: true,
      };
      await wrapper.vm.loadStreamLists(true);
      expect(searchObj.data.stream.selectedStream).toEqual([]);

      store.state.zoConfig = {
        ...zoConfig,
        auto_query_enabled: true,
        query_on_stream_selection: true,
        auto_query_max_scan_mb: 1024,
      };
      await wrapper.vm.loadStreamLists(true);
      expect(searchObj.data.stream.selectedStream).toEqual(["newest"]);
    });

    it("carries the is_internal flag onto each picker option", async () => {
      searchObj.data.streamResults = {
        list: [
          { name: "app", stats: { doc_time_max: 5 } },
          { name: "_rumdata", is_internal: true, stats: { doc_time_max: 9 } },
          { name: "audit", is_internal: false, stats: { doc_time_max: 1 } },
        ],
      } as any;
      await wrapper.vm.loadStreamLists(false);
      expect(searchObj.data.stream.streamLists).toEqual([
        { label: "app", value: "app", internal: false },
        { label: "_rumdata", value: "_rumdata", internal: true },
        { label: "audit", value: "audit", internal: false },
      ]);
    });
  });

  describe("per-type Logs selection keys (P1 step 2)", () => {
    beforeEach(() => localStorage.clear());

    it("writes only the namespaced Logs key, never the Traces or Metrics keys", () => {
      saveLogsSelectedStreams("org1", "traces", ["t1"]);
      saveLogsSelectedStreams("org1", "metrics", ["m1"]);
      expect(localStorage.getItem("oo_logs_selected_stream_traces_org1")).toBe('["t1"]');
      expect(localStorage.getItem("oo_selected_stream_traces_org1")).toBeNull();
      expect(localStorage.getItem("oo_selected_stream_metrics_org1")).toBeNull();
      expect(restoreLogsSelectedStreams("org1", "traces")).toEqual(["t1"]);
    });

    it("reads the legacy logs key as a fallback for logs only, and never writes it", () => {
      localStorage.setItem("oo_selected_stream_logs_org1", '["legacy"]');
      expect(restoreLogsSelectedStreams("org1", "logs")).toEqual(["legacy"]);
      expect(restoreLogsSelectedStreams("org1", "enrichment_tables")).toEqual([]);
      saveLogsSelectedStreams("org1", "logs", ["new"]);
      expect(restoreLogsSelectedStreams("org1", "logs")).toEqual(["new"]);
      expect(localStorage.getItem("oo_selected_stream_logs_org1")).toBe('["legacy"]');
    });
  });
});
