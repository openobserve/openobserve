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

// With the real Visualize view and panel editor: which query reaches the chart when the view's code is slow or fails.
import { describe, expect, it, vi, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";

import Index from "@/plugins/logs/Index.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
vi.mock("@/stores", async () => {
  const { default: store } = await import("@/test/unit/helpers/store");
  return { default: store };
});
import router from "@/test/unit/helpers/router";
import searchService from "@/services/search";

const QUERY = 'SELECT _timestamp, level FROM "app_logs"';
const t = vi.hoisted(() => ({ chunk: "slow", arrive: () => {}, queries: [] as unknown[] }));
vi.mock("@/plugins/logs/VisualizeLogsQuery.vue", async (importOriginal) => {
  if (t.chunk === "fails") throw new Error("chunk failed");
  if (t.chunk === "slow") await new Promise<void>((resolve) => (t.arrive = resolve));
  return importOriginal();
});
// Records each query the panel editor hands the chart; the real chart searches with it.
vi.mock("@/components/dashboards/PanelSchemaRenderer.vue", async () => {
  const { defineComponent, h, watch } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      name: "PanelSchemaRenderer",
      props: ["panelSchema"],
      setup(props: any) {
        watch(
          () => props.panelSchema?.queries?.[0]?.query,
          (query) => query && t.queries.push(query),
          { immediate: true },
        );
        return () => h("div", { "data-test": "chart" });
      },
    }),
  };
});

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

let wrapper: any;
const has = (test: string) => wrapper.find(`[data-test="${test}"]`).exists();
const loading = () => wrapper.vm.$.provides.variablesAndPanelsDataLoadingState;
const openVisualize = async () => {
  (store.state as any).logs = { isInitialized: true, logs: {} };
  vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
  wrapper = mount(Index, {
    attachTo: "#app",
    global: { provide: { store }, plugins: [i18n, router], config: { errorHandler: vi.fn() } },
  });
  await flushPromises();
  const { searchObj } = wrapper.vm;
  searchObj.meta.logsVisualizeToggle = "logs";
  searchObj.data.stream.streamLists = [{ label: "app_logs", value: "app_logs" }];
  searchObj.data.stream.selectedStream = ["app_logs"];
  searchObj.data.stream.streamType = "logs";
  searchObj.data.stream.selectedStreamFields = [{ name: "_timestamp" }, { name: "level" }];
  searchObj.data.stream.interestingFieldList = ["_timestamp", "level"];
  searchObj.meta.sqlMode = true;
  searchObj.data.query = QUERY;
  searchObj.data.queryResults = {};
  searchObj.loadingStream = false;
  searchObj.loading = false;
  await flushPromises();
  await vi.dynamicImportSettled();
  searchObj.meta.logsVisualizeToggle = "visualize";
  await flushPromises();
};
const schema = {
  group_by: [],
  projections: ["_timestamp", "level"],
  timeseries_field: "_timestamp",
};

afterEach(() => {
  wrapper?.unmount();
  vi.restoreAllMocks();
  t.queries.length = 0;
});

describe("Logs Visualize while its code downloads", { timeout: 60000 }, () => {
  it("sends no query when the user pressed Cancel before the code arrived", async () => {
    vi.spyOn(searchService, "result_schema").mockResolvedValue({ data: schema } as any);
    await openVisualize();
    await vi.waitFor(() => expect(wrapper.vm.visualizeChartData?.queries?.length).toBe(1), 10000);
    expect(loading().fieldsExtractionLoading).toBe(true);

    window.dispatchEvent(new Event("cancelQuery"));
    expect(loading().fieldsExtractionLoading).toBe(false);
    t.arrive();
    await vi.waitFor(() => expect(has("chart")).toBe(true), 20000);
    await flushPromises();
    expect(t.queries).toEqual([]);

    // The next Run works as usual.
    await wrapper.vm.handleRunQueryFn();
    await vi.waitFor(() => expect(t.queries).toContain(QUERY), 10000);

    // Once the chart is there it handles Cancel itself, and keeps what it shows.
    window.dispatchEvent(new Event("cancelQuery"));
    expect(wrapper.vm.visualizeChartData.queries).toHaveLength(1);
  });
});
