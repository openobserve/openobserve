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

import i18n from "@/locales";
import DashboardPage from "./DashboardPage.vue";

const state = vi.hoisted(() => ({
  data: undefined as unknown,
  error: null as unknown,
  keys: [] as unknown[],
}));
const routeState = vi.hoisted(() => ({ query: {} as Record<string, string>, name: "x" }));
const replaced = vi.hoisted(() => ({ calls: [] as unknown[] }));

vi.mock("@tanstack/vue-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/vue-query")>()),
  useQuery: (options: () => { queryKey: readonly unknown[] }) => {
    state.keys.push(options().queryKey);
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
        AiFactoryPageChrome: { template: "<div><slot /></div>" },
        RenderDashboardCharts: Renderer,
      },
    },
  });

describe("AI Factory dashboard page", () => {
  beforeEach(() => {
    state.data = undefined;
    state.error = null;
    state.keys = [];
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
});
