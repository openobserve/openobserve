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
import { createRouter, createMemoryHistory } from "vue-router";
import config from "@/aws-exports";
import SearchBar from "@/plugins/logs/SearchBar.vue";
import { resetLogsAutoRunForTests } from "@/composables/useLogs/logsAutoRun";

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: "/logs", name: "logs", component: { template: "<div />" } }],
});

describe("SearchBar - More menu Syntax Guide row", () => {
  let wrapper: VueWrapper<any> | undefined;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    vi.restoreAllMocks();
  });

  const openMenu = async () => {
    resetLogsAutoRunForTests(store);
    wrapper = mount(SearchBar, {
      attachTo: document.body,
      global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
    });
    await flushPromises();
    await wrapper.get('[data-test="logs-search-bar-utilities-menu-btn"]').trigger("click");
    await flushPromises();
  };
  const q = (selector: string) => document.querySelector<HTMLElement>(selector)!;

  it("highlights the whole row, pin included, like the Saved Views row", async () => {
    await openMenu();
    const row = q('[data-test="logs-search-bar-menu-syntax-guide-row"]');
    const pin = q('[data-test="logs-search-bar-menu-pin-syntax-guide-btn"]');
    const guide = q('[data-cy="syntax-guide-button"]');
    expect(row).not.toBeNull();
    expect(row.contains(pin)).toBe(true);
    expect(row.contains(guide)).toBe(true);
    expect(row.className).toContain("hover:bg-dropdown-item-hover-bg");
    expect(row.className).toContain("rounded-default");
    expect(row.className).toContain("has-[[data-cy=syntax-guide-button]:focus-visible]:ring-2");
  });

  it("lets the guide button fill the row instead of shrinking to its label", async () => {
    await openMenu();
    const guide = q('[data-cy="syntax-guide-button"]');
    expect(guide.parentElement!.className).toContain("flex-1");
  });
});

describe("SearchBar - More actions menu separators", () => {
  let wrapper: VueWrapper<any> | undefined;
  const originalEnterprise = config.isEnterprise;
  const originalCloud = config.isCloud;
  const originalInspector = store.state.zoConfig.search_inspector_enabled;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    config.isEnterprise = originalEnterprise;
    config.isCloud = originalCloud;
    store.state.zoConfig.search_inspector_enabled = originalInspector;
    vi.restoreAllMocks();
  });

  const menuKinds = async (inspect: boolean, explain: boolean) => {
    resetLogsAutoRunForTests(store);
    config.isEnterprise = inspect ? "true" : "false";
    config.isCloud = "false";
    store.state.zoConfig.search_inspector_enabled = inspect;
    wrapper = mount(SearchBar, {
      attachTo: document.body,
      global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
    });
    await flushPromises();
    wrapper.vm.searchObj.meta.sqlMode = explain;
    await flushPromises();
    await wrapper.get('[data-test="logs-search-bar-more-options-btn"]').trigger("click");
    await flushPromises();
    const menu = document.querySelector('[role="menu"][data-state="open"]')!;
    return [...menu.children].map((child) =>
      child.getAttribute("role") === "separator" ? "sep" : "content",
    );
  };

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])("never doubles or trails a separator with inspect=%s explain=%s", async (inspect, explain) => {
    const kinds = await menuKinds(inspect, explain);
    expect(kinds.length).toBeGreaterThan(3);
    expect(kinds[0]).toBe("content");
    expect(kinds[kinds.length - 1]).toBe("content");
    expect(kinds.join(",")).not.toContain("sep,sep");
  });
});
