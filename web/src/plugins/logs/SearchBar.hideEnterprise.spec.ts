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
import { createMemoryHistory, createRouter } from "vue-router";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import config from "@/aws-exports";
import SearchBar from "@/plugins/logs/SearchBar.vue";
import { resetLogsAutoRunForTests } from "@/composables/useLogs/logsAutoRun";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: "/logs", name: "logs", component: { template: "<div />" } }],
});
const dt = (id: string) => `[data-test="${id}"]`;

describe("SearchBar — hiding Enterprise features", () => {
  let wrapper: VueWrapper<any> | undefined;
  const originalIsEnterprise = config.isEnterprise;
  const originalIsCloud = config.isCloud;
  const originalZoConfig = store.state.zoConfig;

  beforeEach(() => {
    resetLogsAutoRunForTests(store);
    localStorage.clear();
    useHideEnterpriseFeatures().setHidden(false);
    (config as any).isEnterprise = "false";
    (config as any).isCloud = "false";
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    useHideEnterpriseFeatures().setHidden(false);
    (config as any).isEnterprise = originalIsEnterprise;
    (config as any).isCloud = originalIsCloud;
    store.state.zoConfig = originalZoConfig;
    vi.restoreAllMocks();
  });

  // jsdom reports zero widths, which collapses the toggle group into the narrow-width dropdown.
  const mountSearchBar = async (toolbarWidth = 0) => {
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
    wrapper = mount(SearchBar, {
      attachTo: document.body,
      global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
    });
    await flushPromises();
    return wrapper;
  };

  const openMoreMenu = async (w: VueWrapper<any>) => {
    await w.get(dt("logs-search-bar-more-options-btn")).trigger("click");
    await flushPromises();
  };

  it("shows the locked Patterns toggle and Scheduled Search items on OSS when not hidden", async () => {
    const w = await mountSearchBar(1600);
    expect(w.find(dt("logs-patterns-toggle")).exists()).toBe(true);
    await openMoreMenu(w);
    expect(document.querySelector(dt("search-scheduler-create-new-btn"))).not.toBeNull();
    expect(document.querySelector(dt("search-scheduler-list-btn"))).not.toBeNull();
  });

  it("drops the Patterns toggle and the Scheduled Search group on OSS when hidden", async () => {
    useHideEnterpriseFeatures().setHidden(true);
    const w = await mountSearchBar(1600);
    expect(w.find(dt("logs-build-toggle")).exists()).toBe(true);
    expect(w.find(dt("logs-patterns-toggle")).exists()).toBe(false);
    await openMoreMenu(w);
    expect(document.querySelector(dt("search-scheduler-create-new-btn"))).toBeNull();
    expect(document.querySelector(dt("search-scheduler-list-btn"))).toBeNull();
    expect(document.querySelector(dt("logs-create-alert-btn"))).not.toBeNull();
  });

  it("keeps the scheduled search items on a cloud build even when the flag is set", async () => {
    useHideEnterpriseFeatures().setHidden(true);
    (config as any).isCloud = "true";
    const w = await mountSearchBar();
    await openMoreMenu(w);
    expect(document.querySelector(dt("search-scheduler-create-new-btn"))).not.toBeNull();
  });

  it("keeps the locked Patterns toggle on pure Cloud with the flag off", async () => {
    (config as any).isCloud = "true";
    const w = await mountSearchBar(1600);
    expect(w.find(dt("logs-patterns-toggle")).exists()).toBe(true);
  });

  it("drops the builder's locked AI button on OSS only when hidden", async () => {
    localStorage.setItem("o2.logs.queryInput", "builder");
    const w = await mountSearchBar();
    w.vm.searchObj.data.stream.selectedStream = ["app_logs"];
    await flushPromises();
    expect(w.find(dt("logs-search-bar-filter-builder-ai-btn")).exists()).toBe(true);
    useHideEnterpriseFeatures().setHidden(true);
    await flushPromises();
    expect(w.find(dt("logs-search-bar-filter-builder-ai-btn")).exists()).toBe(false);
    localStorage.removeItem("o2.logs.queryInput");
  });
});
