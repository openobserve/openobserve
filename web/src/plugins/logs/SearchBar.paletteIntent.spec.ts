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

import { describe, it, expect, afterEach, vi } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { createRouter, createMemoryHistory, type Router } from "vue-router";
import config from "@/aws-exports";
import SearchBar from "@/plugins/logs/SearchBar.vue";

const show = vi.hoisted(() => vi.fn());

const newRouter = (): Router =>
  createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/logs", name: "logs", component: { template: "<div />" } },
      { path: "/other", name: "other", component: { template: "<div />" } },
    ],
  });

describe("Logs SearchBar — Command K picks", () => {
  let wrapper: VueWrapper<InstanceType<typeof SearchBar>> | undefined;
  const originalIsEnterprise = config.isEnterprise;
  const originalTimechart = store.state.zoConfig.timechart_enabled;
  const originalHistory = store.state.zoConfig.query_history_enabled;

  const mountAt = async (url: string) => {
    const router = newRouter();
    await router.push(url);
    wrapper = mount(SearchBar, {
      global: {
        provide: { store },
        plugins: [i18n, router],
        stubs: {
          QueryEditor: true,
          RecentSearchesDrawer: { template: "<i />", methods: { show } },
        },
      },
    });
    await flushPromises();
    return router;
  };

  afterEach(() => {
    const searchObj = wrapper?.vm.searchObj;
    wrapper?.unmount();
    wrapper = undefined;
    if (searchObj) {
      searchObj.meta.executed = null;
      searchObj.meta.logsVisualizeToggle = "logs";
      searchObj.data.stream.selectedStream = [];
      searchObj.data.stream.streamType = "logs";
    }
    (config as { isEnterprise: string }).isEnterprise = originalIsEnterprise;
    store.state.zoConfig.timechart_enabled = originalTimechart;
    store.state.zoConfig.query_history_enabled = originalHistory;
    show.mockClear();
    vi.restoreAllMocks();
  });

  it("opens Recent searches once on arrival and drops the intent from the URL", async () => {
    store.state.zoConfig.query_history_enabled = true;
    const router = await mountAt(
      "/logs?org_identifier=default&action=recent_searches&palette_intent=n1",
    );
    expect(show).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "default" });
  });

  it("opens it for a pick made while Logs is already open", async () => {
    store.state.zoConfig.query_history_enabled = true;
    const router = await mountAt("/logs?org_identifier=default");
    expect(show).not.toHaveBeenCalled();
    await router.push("/logs?org_identifier=default&action=recent_searches&palette_intent=n2");
    await flushPromises();
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("opens nothing while the server keeps query history off", async () => {
    store.state.zoConfig.query_history_enabled = false;
    await mountAt("/logs?org_identifier=default&action=recent_searches&palette_intent=n1");
    expect(show).not.toHaveBeenCalled();
  });

  it("switches to the picked view through the toolbar's own handler", async () => {
    store.state.zoConfig.timechart_enabled = true;
    const router = await mountAt("/logs?org_identifier=default");
    expect(wrapper!.vm.searchObj.meta.logsVisualizeToggle).toBe("logs");
    await router.push("/logs?org_identifier=default&logs_visualize_toggle=build&palette_intent=n3");
    await flushPromises();
    expect(wrapper!.vm.searchObj.meta.logsVisualizeToggle).toBe("build");
    expect(router.currentRoute.value.query.palette_intent).toBeUndefined();
  });

  it("leaves the view alone when the toggle changes without a pick", async () => {
    const router = await mountAt("/logs?org_identifier=default");
    await router.push("/logs?org_identifier=default&logs_visualize_toggle=build");
    await flushPromises();
    expect(wrapper!.vm.searchObj.meta.logsVisualizeToggle).toBe("logs");
  });

  it("refuses a view the page does not offer a pick for", async () => {
    const router = await mountAt("/logs?org_identifier=default");
    await router.push(
      "/logs?org_identifier=default&logs_visualize_toggle=drilldown&palette_intent=n4",
    );
    await flushPromises();
    expect(wrapper!.vm.searchObj.meta.logsVisualizeToggle).toBe("logs");
  });
});
