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

import { describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, ref } from "vue";

// The sandbox chunk fails to load, as it does offline or after a deploy renamed it.
vi.mock("@/components/dashboards/panels/CustomChartSandboxRenderer.vue", () => {
  throw new Error("chunk load failed");
});
const loaders = vi.hoisted(() => [] as { data: any; settled: any }[]);
vi.mock("@/composables/dashboard/usePanelDataLoader", () => ({
  usePanelDataLoader: vi.fn(() => {
    const data = ref([]);
    const isFirstLoadSettled = ref(false);
    loaders.push({ data, settled: isFirstLoadSettled });
    return {
      data,
      loading: ref(false),
      errorDetail: ref({ message: "", code: "" }),
      metadata: ref({ queries: [] }),
      resultMetaData: ref([]),
      annotations: ref([]),
      lastTriggeredAt: ref(null),
      isCachedDataDifferWithCurrentTimeRange: ref(false),
      searchRequestTraceIds: ref([]),
      loadingProgressPercentage: ref(0),
      isPartialData: ref(false),
      isFirstLoadSettled,
    };
  }),
}));
vi.mock("@/utils/dashboard/convertPanelData", () => ({
  convertPanelData: vi.fn(async (panelSchema: any, data: any) =>
    panelSchema.type === "custom_chart"
      ? {
          chartType: "custom_chart",
          run: { code: "var option = {};", data, panelId: panelSchema.id },
        }
      : { chartType: "line", options: {} },
  ),
}));
vi.mock("@/components/dashboards/panels/ChartRenderer.vue", () => ({
  __esModule: true,
  default: { name: "ChartRenderer", template: '<div data-test="chart-renderer"></div>' },
}));

import PanelSchemaRenderer from "@/components/dashboards/PanelSchemaRenderer.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

const panel = (type: string) => ({
  selectedTimeObj: { start_time: new Date(0), end_time: new Date(60_000) },
  panelSchema: {
    id: `panel-${type}`,
    type,
    queryType: "sql",
    customChartContent: "var option = {};",
    queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
    config: {},
  },
  variablesData: { values: [] },
});

describe("PanelSchemaRenderer when the custom chart sandbox chunk fails to load", () => {
  it("reports the error and keeps the other panels rendering", async () => {
    const errorHandler = vi.fn();
    const Dashboard = defineComponent({
      render: () =>
        h("div", [
          h(PanelSchemaRenderer, panel("custom_chart")),
          h(PanelSchemaRenderer, panel("line")),
        ]),
    });
    const wrapper = mount(Dashboard, {
      global: {
        plugins: [i18n, store],
        config: { errorHandler },
        provide: {
          hoveredSeriesState: { value: null },
          variablesAndPanelsDataLoadingState: {
            panels: {},
            variablesData: {},
            searchRequestTraceIds: {},
          },
        },
      },
    });
    await flushPromises();
    for (const loader of loaders) {
      loader.data.value = [[{ count: 1 }]];
      loader.settled.value = true;
    }

    await vi.waitFor(() =>
      expect(errorHandler.mock.calls.map((call) => call[2])).toContain("async component loader"),
    );
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="chart-renderer"]').exists()).toBe(true),
    );
    expect(wrapper.find('[data-test="dashboard-custom-chart-sandbox"]').exists()).toBe(false);
    expect(wrapper.text()).toContain(i18n.global.t("emptyState.loadError.title"));
    // A retry cannot work before the page reloads, so the panel asks for that and offers no button.
    expect(wrapper.text()).toContain(i18n.global.t("emptyState.loadError.reloadPage"));
    expect(wrapper.find('[data-test="o2-empty-state-action-retry"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
