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
import { ref } from "vue";

// Counts loads of the real sandbox renderer, so a test can see when its chunk is requested.
const sandbox = vi.hoisted(() => ({ loads: 0, gate: Promise.resolve() as Promise<void> }));
const loader = vi.hoisted(() => ({ data: null as any, settled: null as any }));
vi.mock("@/components/dashboards/panels/CustomChartSandboxRenderer.vue", async (importOriginal) => {
  sandbox.loads++;
  await sandbox.gate;
  return importOriginal();
});
vi.mock("@/composables/dashboard/usePanelDataLoader", () => ({
  usePanelDataLoader: vi.fn(() => ({
    data: (loader.data = ref([])),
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
    isFirstLoadSettled: (loader.settled = ref(false)),
  })),
}));
vi.mock("@/utils/dashboard/convertPanelData", () => ({ convertPanelData: vi.fn() }));
vi.mock("@/components/dashboards/panels/ChartRenderer.vue", () => ({
  __esModule: true,
  default: { name: "ChartRenderer", template: '<div data-test="chart-renderer"></div>' },
}));

import PanelSchemaRenderer from "@/components/dashboards/PanelSchemaRenderer.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { convertPanelData } from "@/utils/dashboard/convertPanelData";

const CODE = "var option = { series: [] };";
const mountPanel = async (type: string, beforeAnswer = async () => {}) => {
  const wrapper = mount(PanelSchemaRenderer, {
    attachTo: document.body,
    props: {
      selectedTimeObj: { start_time: new Date(0), end_time: new Date(60_000) },
      panelSchema: {
        id: `panel-${type}`,
        type,
        queryType: "sql",
        customChartContent: CODE,
        queries: [{ query: "SELECT 1", customQuery: true, fields: {}, config: {} }],
        config: {},
      },
      variablesData: { values: [] },
    },
    global: {
      plugins: [i18n, store],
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
  await beforeAnswer();
  loader.data.value = [[{ count: 1 }]];
  loader.settled.value = true;
  return wrapper;
};

// The sandbox is a large module, which a busy runner can take seconds to load.
const SLOW = { timeout: 20000 };

describe("PanelSchemaRenderer custom chart sandbox loading", { timeout: 60000 }, () => {
  it("mounts a non-custom panel without loading the sandbox module", async () => {
    vi.mocked(convertPanelData).mockResolvedValue({ chartType: "line", options: {} } as any);
    const wrapper = await mountPanel("line");
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="chart-renderer"]').exists()).toBe(true),
    );
    expect(sandbox.loads).toBe(0);
    wrapper.unmount();
  });

  it("renders a custom chart panel through the sandbox once its chunk loads", async () => {
    const run = { code: CODE, data: [[{ count: 1 }]], panelId: "panel-custom_chart" };
    vi.mocked(convertPanelData).mockResolvedValue({ chartType: "custom_chart", run } as any);
    let arrive = () => {};
    sandbox.gate = new Promise((resolve) => (arrive = resolve));
    // Asked for at once, before the query has an answer.
    const wrapper = await mountPanel("custom_chart", () =>
      vi.waitFor(() => expect(sandbox.loads).toBe(1)),
    );
    const placeholder = () => wrapper.findComponent({ name: "PanelChartPlaceholder" }).exists();
    await vi.waitFor(() => expect(placeholder()).toBe(true), SLOW);
    arrive();
    await vi.waitFor(() => expect(wrapper.find("iframe").exists()).toBe(true), SLOW);
    expect(placeholder()).toBe(false);

    expect(sandbox.loads).toBe(1);
    const iframe = wrapper.find("iframe");
    expect((iframe.element as HTMLIFrameElement).srcdoc).toContain(CODE);
    wrapper.unmount();
  });
});
