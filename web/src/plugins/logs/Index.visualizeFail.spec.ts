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
import { shownSearch } from "@/composables/useLogs/useLogsUrl";
import { runBeforeAppReloadHooks } from "@/utils/beforeAppReload";
import { b64DecodeUnicode } from "@/utils/zincutils";

const QUERY = 'SELECT _timestamp, level FROM "app_logs"';
const t = vi.hoisted(() => ({ chunk: "fails", arrive: () => {}, queries: [] as unknown[] }));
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
  shownSearch.visualize = null;
});

describe("Logs Visualize after its code failed to download", { timeout: 60000 }, () => {
  it("shows Run, not Cancel, after a Run on the load error, and Retry draws the query", async () => {
    // Slow enough that the failure comes while the fields are still being read.
    vi.spyOn(searchService, "result_schema").mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ data: schema } as any), 100)),
    );
    await openVisualize();
    await vi.waitFor(() => expect(has("logs-visualize-load-error")).toBe(true), 10000);
    await wrapper.vm.handleRunQueryFn();
    // The Run reads the fields to the end, then finds no chart to hand them to.
    await vi.waitFor(() => expect(wrapper.vm.visualizeChartData?.queries?.length).toBe(1), 10000);
    await vi.waitFor(() => expect(loading().fieldsExtractionLoading).toBe(false), 10000);

    // Back to the state right after the failure: nothing was read yet.
    wrapper.vm.visualizeChartData = {};
    t.chunk = "ready";
    await wrapper
      .get('[data-test="logs-visualize-load-error"] [data-test="o2-empty-state-action-retry"]')
      .trigger("click");
    await vi.waitFor(() => expect(t.queries).toContain(QUERY), 20000);
  });

  it("keeps a query typed after the last run when the page saves itself before a reload", async () => {
    vi.spyOn(searchService, "result_schema").mockResolvedValue({ data: schema } as any);
    await openVisualize();
    // The address bar describes the last run, not the text typed since.
    const { searchObj } = wrapper.vm;
    shownSearch.visualize = {
      inputs: {
        streamType: "logs",
        streams: ["app_logs"],
        query: QUERY,
        sqlMode: true,
        functionContent: "",
        definedSchemas: "user_defined_schema",
        quickMode: false,
        regions: [],
        clusters: [],
      },
      period: { type: "relative", period: "15m" },
    } as any;
    const typed = "SELECT level FROM \"app_logs\" WHERE level = 'typed'";
    searchObj.data.query = typed;
    await runBeforeAppReloadHooks();
    expect(b64DecodeUnicode(String(router.currentRoute.value.query.query))).toBe(typed);
  });
});
