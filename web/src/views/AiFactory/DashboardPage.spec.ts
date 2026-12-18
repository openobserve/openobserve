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
import { flushPromises, mount } from "@vue/test-utils";
import { computed, reactive, ref } from "vue";
import { createStore } from "vuex";
import { beforeEach, describe, expect, it, vi } from "vitest";

import VariablesValueSelector from "@/components/dashboards/VariablesValueSelector.vue";
import { useVariablesManager } from "@/composables/dashboard/useVariablesManager";
import i18n from "@/locales";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import DashboardPage from "./DashboardPage.vue";

const state = vi.hoisted(() => ({
  data: undefined as unknown,
  error: null as unknown,
  keys: [] as unknown[],
  streams: [] as { name: string }[] | undefined,
  streamsPending: false,
  refetchStreams: vi.fn(),
}));
const valuesRequest = vi.hoisted(() => vi.fn());
const routeState = vi.hoisted(() => ({ query: {} as Record<string, string>, name: "x" }));
const replaced = vi.hoisted(() => ({ calls: [] as unknown[] }));

vi.mock("@tanstack/vue-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/vue-query")>()),
  useQuery: (options: () => { queryKey: readonly unknown[] }) => {
    state.keys.push(options().queryKey);
    if (options().queryKey.includes("streams")) {
      return {
        data: computed(() => state.streams),
        isPending: computed(() => state.streamsPending),
        isFetching: ref(false),
        refetch: state.refetchStreams,
      };
    }
    return {
      data: computed(() => state.data),
      isFetching: ref(false),
      error: computed(() => state.error),
      refetch: vi.fn(),
    };
  },
}));

vi.mock("vue-router", () => ({
  useRoute: () => routeState,
  useRouter: () => ({
    push: vi.fn(),
    replace: (to: unknown) => replaced.calls.push(to),
    currentRoute: { value: routeState },
  }),
}));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: valuesRequest,
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

const definition = () => ({
  version: 8,
  dashboardId: "embedded-dashboard",
  title: "Embedded dashboard",
  tabs: [
    { tabId: "status_cdu", name: "Status & CDU", panels: [] },
    { tabId: "racks", name: "Racks", panels: [] },
  ],
  variables: { list: [] },
});

const Renderer = {
  props: ["dashboardData", "currentTimeObj", "viewOnly", "showTabs"],
  emits: ["variablesManagerReady"],
  inject: ["selectedTabId"],
  template: "<div>{{ selectedTabId }}</div>",
};

const mountPage = () =>
  mount(DashboardPage, {
    props: { dashboard: "facility" },
    global: {
      plugins: [i18n, createStore({ state: { selectedOrganization: { identifier: "default" } } })],
      stubs: {
        AiFactoryPageChrome: {
          emits: ["refresh"],
          template:
            "<div><button data-test='chrome-refresh' @click='$emit(\"refresh\")' /><slot /></div>",
        },
        RenderDashboardCharts: Renderer,
      },
    },
  });

describe("AI Factory dashboard page", () => {
  beforeEach(() => {
    state.data = undefined;
    state.error = null;
    state.keys = [];
    state.streams = [];
    state.streamsPending = false;
    state.refetchStreams.mockClear();
    valuesRequest.mockClear();
    routeState.query = {};
    replaced.calls = [];
  });

  it("asks for the dashboard it was routed to", () => {
    mountPage();
    expect(state.keys[0]).toEqual(expect.arrayContaining(["ai_factory", "dashboard", "facility"]));
  });

  it("renders the fetched definition read-only with its own tabs, on the scope's time range", async () => {
    state.data = definition();
    routeState.query = { period: "1h" };
    const wrapper = mountPage();
    await flushPromises();
    const renderer = wrapper.findComponent(Renderer);
    expect(renderer.props("viewOnly")).toBe(true);
    expect(renderer.props("showTabs")).toBe(true);
    expect(renderer.props("dashboardData").title).toBe("Embedded dashboard");
    expect(renderer.props("dashboardData").dashboardId).toBe("");
    const { start_time, end_time } = renderer.props("currentTimeObj").__global;
    expect(end_time.getTime() - start_time.getTime()).toBe(60 * 60 * 1_000_000);
  });

  it("copes with a definition held in reactive state", async () => {
    state.data = reactive(definition());
    const wrapper = mountPage();
    await flushPromises();
    expect(wrapper.findComponent(Renderer).props("dashboardData").tabs).toHaveLength(2);
  });

  it("starts on the first tab, or on the tab named in the URL", async () => {
    state.data = definition();
    expect(mountPage().find("[data-test='ai-factory-dashboard']").text()).toBe("status_cdu");
    routeState.query = { tab: "racks" };
    expect(mountPage().find("[data-test='ai-factory-dashboard']").text()).toBe("racks");
    routeState.query = { tab: "no_such_tab" };
    expect(mountPage().find("[data-test='ai-factory-dashboard']").text()).toBe("status_cdu");
  });

  it("writes the first tab into the URL so the page is shareable", async () => {
    state.data = definition();
    mountPage();
    await flushPromises();
    expect(replaced.calls).toEqual([{ query: { tab: "status_cdu" } }]);
  });

  it("commits a pick of a global, tab or panel variable so the panels refresh", async () => {
    state.data = definition();
    const wrapper = mountPage();
    await flushPromises();
    const manager = {
      variablesData: reactive({
        global: [{ name: "rack", value: "r01" }],
        tabs: { racks: [{ name: "leaf", value: "l1" }] },
        panels: { p1: [{ name: "cdu", value: "c1" }] },
      }),
      commitAll: vi.fn(),
    };
    wrapper.findComponent(Renderer).vm.$emit("variablesManagerReady", manager);
    await flushPromises();
    expect(manager.commitAll).not.toHaveBeenCalled();
    manager.variablesData.global[0].value = "r02";
    await flushPromises();
    expect(manager.commitAll).toHaveBeenCalledTimes(1);
    manager.variablesData.tabs.racks[0].value = "l2";
    await flushPromises();
    expect(manager.commitAll).toHaveBeenCalledTimes(2);
    manager.variablesData.panels.p1[0].value = "c2";
    await flushPromises();
    expect(manager.commitAll).toHaveBeenCalledTimes(3);
  });

  it("shows an error notice and no dashboard when the read fails", () => {
    state.error = new Error("403");
    const wrapper = mountPage();
    expect(wrapper.find("[data-test='ai-factory-dashboard-error']").exists()).toBe(true);
    expect(wrapper.find("[data-test='ai-factory-dashboard']").exists()).toBe(false);
  });

  describe("variables that read a stream the org does not have", () => {
    const variable = (name: string, stream: string, extra = {}) => ({
      name,
      type: "query_values",
      multiSelect: true,
      selectAllValueForMultiSelect: "all",
      scope: "global",
      query_data: { stream_type: "metrics", stream, field: name, filter: [] },
      ...extra,
    });
    const withVariables = () => ({
      ...definition(),
      variables: {
        list: [
          variable("rack", "dcgm_fi_dev_gpu_temp"),
          variable("hostname", "dcgm_fi_dev_gpu_temp", {
            query_data: {
              stream_type: "metrics",
              stream: "dcgm_fi_dev_gpu_temp",
              field: "hostname",
              filter: [{ name: "rack", operator: "IN", value: "$rack" }],
            },
          }),
          variable("leaf", "portxmitdataextended", {
            multiSelect: false,
            selectAllValueForMultiSelect: undefined,
          }),
          variable("job", "dcgm_fi_dev_gpu_util", {
            value: "",
            selectAllValueForMultiSelect: "custom",
            customMultiSelectValue: [".*"],
          }),
        ],
      },
    });

    /** Runs the real variable loader on the definition the page renders. */
    const loadVariables = async (
      wrapper: ReturnType<typeof mountPage>,
      search?: { name: string; picked: string; filterText: string },
    ) => {
      const { variables } = wrapper.findComponent(Renderer).props("dashboardData");
      const manager = useVariablesManager(i18n.global.t);
      await manager.initialize(variables.list, { tabs: [] } as any);
      const selector = mount(VariablesValueSelector, {
        props: {
          variablesConfig: variables,
          variablesManager: manager,
          scope: "global",
          selectedTimeDate: { start_time: new Date(1_000), end_time: new Date(2_000) },
          initialVariableValues: { value: {} },
        },
        global: {
          plugins: [
            i18n,
            createStore({
              state: { selectedOrganization: { identifier: "default" }, zoConfig: {} },
            }),
          ],
        },
      });
      await flushPromises();
      if (search) {
        const picker = selector
          .findAllComponents({ name: "VariableQueryValueSelector" })
          .find((p) => p.props("variableItem").name === search.name)!;
        const variableItem = picker.props("variableItem");
        variableItem.value = search.picked;
        picker.vm.$emit("search", { variableItem, filterText: search.filterText });
        await flushPromises();
      }
      const loading = manager.isLoading.value;
      const values = Object.fromEntries(
        manager.variablesData.global.map(({ name, value }) => [name, value]),
      );
      const text = selector.text();
      selector.unmount();
      return {
        loading,
        text,
        values,
        types: manager.variablesData.global.map(({ type }) => type),
        streams: valuesRequest.mock.calls.map(([payload]) => payload.queryReq.stream_name),
      };
    };

    it("asks for no values, and leaves no variable loading", async () => {
      state.data = withVariables();
      state.streams = [{ name: "up" }];
      const wrapper = mountPage();
      await flushPromises();
      expect(await loadVariables(wrapper)).toMatchObject({ loading: false, streams: [] });
    });

    it("keeps each variable's default, which panels of streams that do exist still use", async () => {
      state.data = withVariables();
      const wrapper = mountPage();
      await flushPromises();
      const { values, types, text } = await loadVariables(wrapper);
      expect(text).toContain("<ALL>");
      expect(text).not.toContain(SELECT_ALL_VALUE);
      // A pick from the URL is escaped in a PromQL regex only while the variable keeps this type.
      expect(types).toEqual(Array(4).fill("query_values"));
      expect(values).toEqual({
        rack: [SELECT_ALL_VALUE],
        hostname: [SELECT_ALL_VALUE],
        leaf: null,
        job: [".*"],
      });
    });

    it("keeps the pick and finishes loading when the user types in such a variable", async () => {
      const raw = withVariables();
      raw.variables.list[2].query_data.filter = [
        { name: "level", operator: "=", value: "leaf" },
      ] as never[];
      state.data = raw;
      const wrapper = mountPage();
      await flushPromises();
      const search = { name: "leaf", picked: "leaf-a", filterText: "leaf-b" };
      const { loading, values, streams } = await loadVariables(wrapper, search);
      expect({ loading, leaf: values.leaf, streams }).toEqual({
        loading: false,
        leaf: "leaf-a",
        streams: [],
      });
    });

    it("still loads the variables whose stream exists", async () => {
      state.data = withVariables();
      state.streams = [{ name: "portxmitdataextended" }];
      const wrapper = mountPage();
      await flushPromises();
      expect((await loadVariables(wrapper)).streams).toEqual(["portxmitdataextended"]);
    });

    it("waits for the stream list, and loads every variable when that list cannot be read", async () => {
      state.data = withVariables();
      state.streams = undefined;
      state.streamsPending = true;
      expect(mountPage().find("[data-test='ai-factory-dashboard']").exists()).toBe(false);
      state.streamsPending = false;
      const list = mountPage().findComponent(Renderer).props("dashboardData").variables.list;
      expect(list.map((v: any) => v.query_data.field)).toEqual(["rack", "hostname", "leaf", "job"]);
    });

    it("re-reads the stream list on refresh only while a stream is missing", async () => {
      state.data = withVariables();
      await mountPage().find("[data-test='chrome-refresh']").trigger("click");
      expect(state.refetchStreams).toHaveBeenCalledTimes(1);

      state.streams = ["dcgm_fi_dev_gpu_temp", "portxmitdataextended", "dcgm_fi_dev_gpu_util"].map(
        (name) => ({ name }),
      );
      await mountPage().find("[data-test='chrome-refresh']").trigger("click");
      expect(state.refetchStreams).toHaveBeenCalledTimes(1);
    });
  });
});
