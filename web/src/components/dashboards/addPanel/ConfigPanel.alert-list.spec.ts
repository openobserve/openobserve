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

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { computed, reactive } from "vue";

vi.mock("@/composables/dashboard/useDashboardPanel", () => ({
  default: vi.fn(),
  useDashboardPanelData: vi.fn(),
}));

vi.mock("@/services/common", () => ({
  default: {
    list_Folders: vi.fn(async () => ({
      data: { list: [{ name: "Payments", folderId: "payments", description: "" }] },
    })),
  },
}));

vi.mock("@/utils/dashboard/searchLabelsConfig", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const allExpanded = Object.fromEntries(
    Object.keys(actual.DEFAULT_EXPANDED_SECTIONS as Record<string, boolean>).map((k) => [k, true]),
  );
  return { ...actual, DEFAULT_EXPANDED_SECTIONS: allExpanded };
});

// JSDOM has no layout, so the real virtualizer renders no rows; render them all.
vi.mock("@tanstack/vue-virtual", async () => {
  const { computed: vueComputed, unref } = await import("vue");
  return {
    useVirtualizer: (options: any) =>
      vueComputed(() => {
        const count = unref(options).count;
        return {
          getVirtualItems: () =>
            Array.from({ length: count }, (_, index) => ({
              index,
              key: index,
              start: index * 28,
              size: 28,
              end: (index + 1) * 28,
              lane: 0,
            })),
          getTotalSize: () => count * 28,
          scrollToIndex: () => {},
          measureElement: () => {},
        };
      }),
  };
});

import ConfigPanel from "@/components/dashboards/addPanel/ConfigPanel.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import useDashboardPanelData from "@/composables/dashboard/useDashboardPanel";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { queryClient as appQueryClient } from "@/composables/query/queryClient";
import { folderKeys } from "@/services/common.querykeys";

const makePanel = (type: string, config: Record<string, unknown> = {}) =>
  reactive<any>({
    data: {
      id: "panel-1",
      title: "Test Panel",
      description: "",
      type,
      queryType: "sql",
      queries: [
        {
          query: 'SELECT * FROM "demo_app"',
          customQuery: true,
          fields: { breakdown: [], x: [], y: [] },
          config: { time_shift: [], limit: 1000 },
        },
      ],
      config: {
        unit: null,
        unit_custom: "",
        trellis: { layout: null, num_of_columns: 1, group_by_y_axis: false },
        legend_width: { value: null, unit: "px" },
        label_option: { position: null, rotate: 0 },
        map_type: { type: "world" },
        base_map: { type: "osm" },
        map_symbol_style: { size: "by Value", size_by_value: { min: 1, max: 100 }, size_fixed: 2 },
        ...config,
      },
    },
    layout: { currentQueryIndex: 0 },
    meta: {
      dateTime: {
        start_time: new Date("2023-01-01T00:00:00Z"),
        end_time: new Date("2023-01-01T23:59:59Z"),
      },
      stream: {
        selectedStreamFields: [],
        customQueryFields: [],
      },
    },
  });

describe("ConfigPanel alert list settings", { timeout: 30_000 }, () => {
  let wrapper: VueWrapper<any> | undefined;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    document.body.innerHTML = "";
  });

  const mountPanel = async (
    type: string,
    config: Record<string, unknown> = {},
    adjust: (panel: any) => void = () => {},
  ) => {
    const panel = makePanel(type, config);
    adjust(panel);
    vi.mocked(useDashboardPanelData).mockReturnValue({
      dashboardPanelData: panel,
      promqlMode: false,
      isPivotMode: computed(() => false),
      selectedStreamFields: [],
    } as any);
    store.state.selectedOrganization = { identifier: "test-org" };
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    wrapper = mount(ConfigPanel, {
      attachTo: document.body,
      props: { variablesData: { values: [] }, panelData: {} },
      global: {
        plugins: [i18n, store, [VueQueryPlugin, { queryClient }]],
        provide: { dashboardPanelDataPageKey: "dashboard" },
        stubs: {
          ColorBySeries: { template: "<div />" },
          OverrideConfig: { template: "<div />" },
          ValueMapping: { template: "<div />" },
        },
      },
    });
    await vi.dynamicImportSettled();
    await flushPromises();
    return panel;
  };

  const has = (test: string) => wrapper!.find(`[data-test="${test}"]`).exists();
  const isShown = (test: string) => {
    const el = wrapper!.find(`[data-test="${test}"]`);
    return el.exists() && el.isVisible();
  };
  const emitFrom = async (name: string, test: string, value: unknown) => {
    const control = wrapper!
      .findAllComponents({ name })
      .find((component: any) => component.attributes("data-test") === test);
    expect(control, test).toBeTruthy();
    control!.vm.$emit("update:modelValue", value);
    await flushPromises();
  };

  it("mounting writes none of the new keys", async () => {
    const panel = await mountPanel("alert-list");
    const before = JSON.stringify(panel.data.config);
    await flushPromises();
    expect(JSON.stringify(panel.data.config)).toBe(before);
  });

  it("alert list: writes folder, states, sort and max with the right JSON types", async () => {
    const panel = await mountPanel("alert-list");
    expect(isShown("dashboard-config-alert_list_sort")).toBe(true);
    expect(isShown("dashboard-config-unit")).toBe(false);
    await emitFrom("OSelect", "dashboard-config-alert_list_folder", "payments");
    await emitFrom("OSelect", "dashboard-config-alert_list_state", ["firing", "error"]);
    await emitFrom("OSelect", "dashboard-config-alert_list_sort", "time");
    await emitFrom("OInput", "dashboard-config-alert_list_max", "5");
    expect(panel.data.config).toMatchObject({
      alert_list_folder: "payments",
      alert_list_state: ["firing", "error"],
      alert_list_sort: "time",
      alert_list_max: 5,
    });
    await emitFrom("OSelect", "dashboard-config-alert_list_folder", "__all_folders__");
    await emitFrom("OSelect", "dashboard-config-alert_list_state", []);
    await emitFrom("OInput", "dashboard-config-alert_list_max", "");
    for (const key of ["alert_list_folder", "alert_list_state", "alert_list_max"]) {
      expect(key in panel.data.config, key).toBe(false);
    }
  });

  it("alert list: each Default names what an unset option falls back to", async () => {
    const panel = await mountPanel("alert-list");
    const select = (test: string) =>
      wrapper!
        .findAllComponents({ name: "OSelect" })
        .find((component: any) => component.attributes("data-test") === test)!;
    expect(select("dashboard-config-alert_list_sort").props("options")[0].label).toBe(
      "Default (State)",
    );
    expect(select("dashboard-config-alert_list_folder").props("options")[0].label).toBe(
      "Default (All folders)",
    );
    expect(select("dashboard-config-alert_list_state").props("placeholder")).toBe(
      "Default (All states)",
    );
    const max = wrapper!
      .findAllComponents({ name: "OInput" })
      .find(
        (component: any) => component.attributes("data-test") === "dashboard-config-alert_list_max",
      )!;
    expect(max.props("placeholder")).toBe("Default: 20");
    await emitFrom("OSelect", "dashboard-config-alert_list_sort", "name");
    expect(panel.data.config.alert_list_sort).toBe("name");
    await emitFrom("OSelect", "dashboard-config-alert_list_sort", "__default__");
    expect("alert_list_sort" in panel.data.config).toBe(false);
  });

  it("alert list: the time sort is named after the column it orders", async () => {
    await mountPanel("alert-list");
    const sort = wrapper!
      .findAllComponents({ name: "OSelect" })
      .find(
        (component: any) =>
          component.attributes("data-test") === "dashboard-config-alert_list_sort",
      )!;
    const time = sort.props("options").find((option: any) => option.value === "time");
    expect(time.label).toBe("Last satisfied");
    expect(String(i18n.global.t("alerts.lastSatisfied")).toLowerCase()).toMatch(/^last satisfied/);
  });

  it("alert list: Maximum alerts shows the range error inline", async () => {
    await mountPanel("alert-list");
    const max = () =>
      wrapper!
        .findAllComponents({ name: "OInput" })
        .find(
          (component: any) =>
            component.attributes("data-test") === "dashboard-config-alert_list_max",
        )!;
    for (const bad of ["0", "5000"]) {
      await emitFrom("OInput", "dashboard-config-alert_list_max", bad);
      expect(max().props("error"), bad).toBe(true);
      expect(max().props("errorMessage"), bad).toBe("Maximum alerts must be between 1 and 1000");
    }
    await emitFrom("OInput", "dashboard-config-alert_list_max", "5");
    expect(max().props("error")).toBe(false);
  });

  describe("a folder that no longer exists", () => {
    const deletedId = "7533047830731030528";
    const folderSelect = () =>
      wrapper!
        .findAllComponents({ name: "OSelect" })
        .find(
          (component: any) =>
            component.attributes("data-test") === "dashboard-config-alert_list_folder",
        )!;
    const missingOption = () =>
      folderSelect()
        .props("options")
        .find((option: any) => option.value === deletedId);

    it("alert list: a folder missing from the list is named unavailable, not shown bare", async () => {
      await mountPanel("alert-list", { alert_list_folder: deletedId });
      expect(missingOption()?.label).toBe(`Unavailable folder (${deletedId})`);
      expect(isShown("dashboard-config-alert_list_folder-missing")).toBe(true);
    });

    it("alert list: an existing folder gets no warning", async () => {
      await mountPanel("alert-list", { alert_list_folder: "payments" });
      expect(missingOption()).toBeUndefined();
      expect(has("dashboard-config-alert_list_folder-missing")).toBe(false);
    });

    it("alert list: asks once more before trusting a cached list that lacks the folder", async () => {
      const common = (await import("@/services/common")).default;
      const listFolders = vi.mocked(common.list_Folders);
      listFolders.mockClear();
      listFolders.mockImplementation(
        async (_org: string, type: string) =>
          ({
            data: {
              list: [
                {
                  name: type === "alerts" ? "Fresh" : "Board",
                  folderId: deletedId,
                  description: "",
                },
              ],
            },
          }) as any,
      );
      // setupTests installs the app's client, so that is the cache the sidebar reads.
      appQueryClient.setQueryData(
        folderKeys.optional("test-org", "alerts"),
        { folders: [{ name: "Payments", folderId: "payments" }], forbidden: false },
        { updatedAt: Date.now() - 60_000 },
      );
      try {
        await mountPanel("alert-list", { alert_list_folder: deletedId });
        expect(listFolders.mock.calls.filter(([, type]) => type === "alerts")).toHaveLength(1);
        expect(String(missingOption()?.label)).toBe("Fresh");
        expect(has("dashboard-config-alert_list_folder-missing")).toBe(false);
      } finally {
        listFolders.mockImplementation(
          async () =>
            ({
              data: { list: [{ name: "Payments", folderId: "payments", description: "" }] },
            }) as any,
        );
      }
    });

    it("alert list: a user who may not list folders is not told the folder is gone", async () => {
      const common = (await import("@/services/common")).default;
      vi.mocked(common.list_Folders).mockRejectedValueOnce({ response: { status: 403 } });
      await mountPanel("alert-list", { alert_list_folder: deletedId });
      expect(missingOption()).toBeUndefined();
      expect(has("dashboard-config-alert_list_folder-missing")).toBe(false);
    });
  });

  it("other charts show none of the alert list controls", async () => {
    await mountPanel("line");
    expect(has("dashboard-config-alert_list_sort")).toBe(false);
    expect(isShown("dashboard-config-show-legend")).toBe(true);
  });
});
