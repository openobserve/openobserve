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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { createMemoryHistory, createRouter } from "vue-router";
import config from "@/aws-exports";
import SearchBar from "@/plugins/logs/SearchBar.vue";
import { resetLogsAutoRunForTests } from "@/composables/useLogs/logsAutoRun";

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: "/logs", name: "logs", component: { template: "<div />" } }],
});
const dt = (id: string) => `[data-test="${id}"]`;

describe("SearchBar — Enterprise features on an OSS build", () => {
  let wrapper: VueWrapper<any> | undefined;
  const originalIsEnterprise = config.isEnterprise;
  const originalIsCloud = config.isCloud;
  const originalAiEnabled = store.state.zoConfig.ai_enabled;

  const mountSearchBar = (toolbarWidth = 0) => {
    if (toolbarWidth) {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement,
      ) {
        const isToolbarBar =
          this.classList.contains("border-border-default") &&
          this.classList.contains("overflow-hidden");
        return { width: isToolbarBar ? toolbarWidth : 0 } as DOMRect;
      });
    }
    return mount(SearchBar, {
      attachTo: document.body,
      global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
    });
  };

  const setEdition = (enterprise: string, cloud = "false") => {
    (config as any).isEnterprise = enterprise;
    (config as any).isCloud = cloud;
  };

  beforeEach(() => {
    resetLogsAutoRunForTests(store);
    localStorage.setItem("o2.logs.queryInput", "builder");
    store.state.zoConfig.ai_enabled = true;
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    (config as any).isEnterprise = originalIsEnterprise;
    (config as any).isCloud = originalIsCloud;
    store.state.zoConfig.ai_enabled = originalAiEnabled;
    localStorage.removeItem("o2.logs.queryInput");
    vi.restoreAllMocks();
  });

  it("omits the Patterns toggle on OSS", async () => {
    setEdition("false");
    wrapper = mountSearchBar(1600);
    await flushPromises();
    expect(wrapper.find(dt("logs-patterns-toggle")).exists()).toBe(false);
    expect(wrapper.find(dt("logs-drilldown-toggle")).exists()).toBe(true);
  });

  it("keeps the Patterns toggle, unlocked, on Enterprise", async () => {
    setEdition("true");
    wrapper = mountSearchBar(1600);
    await flushPromises();
    expect(wrapper.find(dt("logs-patterns-toggle")).exists()).toBe(true);
    expect(wrapper.find(`${dt("logs-patterns-toggle")} .lock-chip`).exists()).toBe(false);
  });

  it("omits the Schedule group and its divider from the More menu on OSS", async () => {
    setEdition("false");
    wrapper = mountSearchBar();
    await flushPromises();
    await wrapper.get(dt("logs-search-bar-more-options-btn")).trigger("click");
    await flushPromises();
    expect(document.querySelector(dt("logs-create-alert-btn"))).not.toBeNull();
    expect(document.querySelector(dt("search-scheduler-create-new-btn"))).toBeNull();
    expect(document.querySelector(dt("search-scheduler-list-btn"))).toBeNull();
    expect(document.querySelector(dt("search-scheduler-locked-icon"))).toBeNull();
  });

  it("keeps the Schedule group in the More menu on Enterprise", async () => {
    setEdition("true");
    wrapper = mountSearchBar();
    await flushPromises();
    await wrapper.get(dt("logs-search-bar-more-options-btn")).trigger("click");
    await flushPromises();
    expect(document.querySelector(dt("search-scheduler-create-new-btn"))).not.toBeNull();
    expect(document.querySelector(dt("search-scheduler-list-btn"))).not.toBeNull();
  });

  it("omits the builder's AI button on OSS even though the AI flag is on", async () => {
    setEdition("false");
    wrapper = mountSearchBar();
    await flushPromises();
    wrapper.vm.searchObj.data.stream.selectedStream = ["app_logs"];
    await flushPromises();
    expect(wrapper.find(dt("logs-search-bar-filter-builder")).exists()).toBe(true);
    expect(wrapper.vm.aiButtonShown).toBe(false);
    expect(wrapper.find(dt("logs-search-bar-filter-builder-ai-btn")).exists()).toBe(false);
  });

  it("shows the builder's AI button on Enterprise", async () => {
    setEdition("true");
    wrapper = mountSearchBar();
    await flushPromises();
    wrapper.vm.searchObj.data.stream.selectedStream = ["app_logs"];
    await flushPromises();
    expect(wrapper.vm.aiButtonShown).toBe(true);
    expect(wrapper.find(dt("logs-search-bar-filter-builder-ai-btn")).exists()).toBe(true);
  });
});
