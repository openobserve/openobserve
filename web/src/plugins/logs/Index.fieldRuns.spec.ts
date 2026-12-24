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
import { mount, flushPromises } from "@vue/test-utils";

import Index from "@/plugins/logs/Index.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
vi.mock("@/stores", async () => {
  const { default: store } = await import("@/test/unit/helpers/store");
  return { default: store };
});
import router from "@/test/unit/helpers/router";

const { sent, aborted } = vi.hoisted(() => ({
  sent: [] as { payload: any; handlers: any }[],
  aborted: [] as string[],
}));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (payload: any, handlers: any) => {
      sent.push({ payload, handlers });
      return Promise.resolve();
    },
    cancelStreamQueryBasedOnRequestId: ({ trace_id }: { trace_id: string }) => {
      aborted.push(trace_id);
    },
  }),
}));

vi.mock("@/composables/useLogs/usePatterns", () => ({
  default: () => ({
    extractPatterns: vi.fn().mockResolvedValue(undefined),
    patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
  }),
  patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
}));

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

const appStream = {
  name: "app",
  stream_type: "logs",
  schema: [
    { name: "_timestamp", type: "Int64" },
    { name: "message", type: "Utf8" },
  ],
  settings: {},
};

const hits = [
  { _timestamp: 1_700_000_000_000_002, message: "second" },
  { _timestamp: 1_700_000_000_000_001, message: "first" },
];

describe("Logs Index: field counts follow the grid runs", { timeout: 30000 }, () => {
  let wrapper: any;
  let noteRun: ReturnType<typeof vi.spyOn>;
  let markStaleFields: ReturnType<typeof vi.spyOn>;

  const searchHits = () => sent.filter((s) => s.payload.type === "search");
  const runButton = () => wrapper.find('[data-test="logs-search-bar-refresh-btn"]');
  const run = async () => {
    const before = searchHits().length;
    await runButton().trigger("click");
    await vi.waitFor(() => expect(searchHits()).toHaveLength(before + 1));
  };
  const deliver = async () => {
    const { payload, handlers } = searchHits().at(-1)!;
    handlers.data(payload, {
      type: "search_response_metadata",
      content: { results: { total: hits.length, hits: [] } },
    });
    handlers.data(payload, { type: "search_response_hits", content: { results: { hits } } });
    handlers.complete(payload, {});
    await flushPromises();
    await vi.waitFor(() => expect(wrapper.vm.searchObj.loading).toBe(false));
  };
  const lastNoted = () => noteRun.mock.results.at(-1)?.value;

  beforeEach(async () => {
    (store.state as any).logs = { isInitialized: true, logs: {} };
    vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
    wrapper = mount(Index, {
      attachTo: "#app",
      global: { provide: { store }, plugins: [i18n, router] },
    });
    await flushPromises();
    sent.length = 0;
    aborted.length = 0;
    const { searchObj, fieldSource } = wrapper.vm;
    searchObj.data.streamResults = { list: [appStream] };
    searchObj.data.stream.streamLists = [{ label: "app", value: "app" }];
    searchObj.data.stream.selectedStream = ["app"];
    searchObj.data.stream.selectedStreamFields = appStream.schema.map((f) => ({
      name: f.name,
      streams: ["app"],
    }));
    searchObj.meta.sqlMode = false;
    searchObj.meta.showHistogram = false;
    searchObj.meta.logsVisualizeToggle = "logs";
    searchObj.meta.refreshInterval = 0;
    searchObj.meta.jobId = "";
    searchObj.data.query = "";
    searchObj.data.editorValue = "";
    await flushPromises();
    noteRun = vi.spyOn(fieldSource, "noteRun");
    markStaleFields = vi.spyOn(fieldSource, "markStaleFields");
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.restoreAllMocks();
  });

  it("notes a full run and lands it by its id once it succeeds", async () => {
    await run();
    expect(noteRun).toHaveBeenCalledTimes(1);
    expect(markStaleFields).not.toHaveBeenCalled();
    await deliver();
    expect(markStaleFields).toHaveBeenCalledTimes(1);
    expect(markStaleFields).toHaveBeenCalledWith(lastNoted());
  });

  it("never notes or lands a page run", async () => {
    await run();
    await deliver();
    wrapper.vm.autoRun.engine.requestRun("pagination");
    await vi.waitFor(() => expect(searchHits()).toHaveLength(2));
    await deliver();
    expect(noteRun).toHaveBeenCalledTimes(1);
    expect(markStaleFields).toHaveBeenCalledTimes(1);
  });

  it("never lands a failed run", async () => {
    await run();
    const { payload, handlers } = searchHits()[0];
    handlers.error(payload, { content: { message: "boom", code: 500 } });
    await flushPromises();
    expect(noteRun).toHaveBeenCalledTimes(1);
    expect(markStaleFields).not.toHaveBeenCalled();
  });

  it("leaves the last run as it was after a cancelled run, and lands only the next run", async () => {
    await run();
    await deliver();
    wrapper.vm.autoRun.engine.requestRun("explicit");
    await vi.waitFor(() => expect(searchHits()).toHaveLength(2));
    await vi.waitFor(() => expect(runButton().text()).toBe("Cancel query"));
    await runButton().trigger("click");
    await flushPromises();
    expect(aborted).toContain(searchHits()[1].payload.traceId);
    expect(markStaleFields).toHaveBeenCalledTimes(1);
    await run();
    await deliver();
    expect(noteRun).toHaveBeenCalledTimes(3);
    expect(markStaleFields).toHaveBeenCalledTimes(2);
    expect(markStaleFields).toHaveBeenLastCalledWith(lastNoted());
  });

  it.each([
    ["lands a run cancelled after some rows arrived", hits, 1],
    ["never lands a run cancelled after an answer without rows", [], 0],
  ])("%s", async (_label, rows, landed) => {
    await run();
    const { payload, handlers } = searchHits()[0];
    handlers.data(payload, {
      type: "search_response_metadata",
      content: { results: { total: rows.length, hits: [] } },
    });
    if (rows.length)
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { hits: rows } },
      });
    await vi.waitFor(() => expect(runButton().text()).toBe("Cancel query"));
    await runButton().trigger("click");
    await flushPromises();
    expect(markStaleFields).toHaveBeenCalledTimes(landed);
    if (landed) expect(markStaleFields).toHaveBeenCalledWith(lastNoted());
  });

  it("lets a field's refresh finish when a search starts, and marks it once that search lands", async () => {
    const { fieldSource, searchObj } = wrapper.vm;
    const message = { name: "message", isSchemaField: true, showValues: true, streams: ["app"] };
    const answer = (key: string) => {
      const { payload, handlers } = sent.filter((s) => s.payload.type === "values").at(-1)!;
      handlers.data(payload, {
        type: "search_response_hits",
        content: { results: { hits: [{ values: [{ zo_sql_key: key, zo_sql_num: 1 }] }] } },
      });
      handlers.complete(payload, {});
      return flushPromises();
    };
    await run();
    await deliver();
    fieldSource.openField(message);
    await answer("old");
    searchObj.data.query = searchObj.data.editorValue = "message='x' AND _timestamp > 1";
    wrapper.vm.autoRun.engine.requestRun("explicit");
    await vi.waitFor(() => expect(searchHits()).toHaveLength(2));
    await deliver();
    expect(fieldSource.valuesStatus(message)).toBe("stale");
    fieldSource.refreshValues("message");
    expect(fieldSource.valuesStatus(message)).toBe("refreshing");
    wrapper.vm.autoRun.engine.requestRun("run");
    await vi.waitFor(() => expect(searchHits()).toHaveLength(3));
    expect(fieldSource.valuesStatus(message)).toBe("refreshing");
    await answer("new");
    expect(fieldSource.fieldValues.value.message.values).toEqual([{ key: "new", count: 1 }]);
    expect(fieldSource.valuesStatus(message)).toBeNull();
    await deliver();
    expect(fieldSource.valuesStatus(message)).toBe("stale");
  });

  it("notes an auto-refresh tick as one, and a run the user starts as theirs", async () => {
    await run();
    expect(noteRun).toHaveBeenLastCalledWith({ tick: false, manual: true });
    wrapper.vm.searchObj.meta.refreshInterval = 10;
    await deliver();
    await vi.waitFor(() =>
      expect(wrapper.vm.autoRun.engine.requestRun("refresh")).toBe("scheduled"),
    );
    await vi.waitFor(() => expect(noteRun).toHaveBeenCalledTimes(2));
    expect(noteRun).toHaveBeenLastCalledWith({ tick: true, manual: false });
  });

  it("notes the results' refresh button as the user's run, and a time pick's search as an auto run", async () => {
    await run();
    await deliver();
    // The results are an async component, slow to load on a busy machine.
    const results = await vi.waitUntil(
      () => {
        const found = wrapper.findComponent({ name: "SearchResult" });
        return found.exists() && found;
      },
      { timeout: 20000 },
    );
    results.vm.$emit("run-query");
    await vi.waitFor(() => expect(searchHits()).toHaveLength(2));
    expect(noteRun).toHaveBeenLastCalledWith({ tick: false, manual: true });
    await deliver();
    wrapper.findComponent({ name: "ComponentSearchSearchBar" }).vm.$emit("searchdata");
    await vi.waitFor(() => expect(searchHits()).toHaveLength(3));
    expect(noteRun).toHaveBeenLastCalledWith({ tick: false, manual: false });
    await deliver();
    wrapper.vm.searchObj.runQuery = true;
    await vi.waitFor(() => expect(searchHits()).toHaveLength(4));
    expect(noteRun).toHaveBeenLastCalledWith({ tick: false, manual: false });
  });

  it.each([
    ["run", true],
    ["explicit", false],
  ])("notes a Patterns run asked for as %s with manual %s", async (reason, manual) => {
    wrapper.vm.searchObj.meta.logsVisualizeToggle = "patterns";
    await flushPromises();
    wrapper.vm.autoRun.engine.requestRun(reason);
    await vi.waitFor(() => expect(noteRun).toHaveBeenLastCalledWith({ manual }));
  });
});
