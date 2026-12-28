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

import { describe, it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { createRouter, createMemoryHistory } from "vue-router";
import SearchBar from "@/plugins/logs/SearchBar.vue";

const showErrorNotification = vi.hoisted(() => vi.fn());
vi.mock("@/composables/useNotifications", async (importOriginal) => {
  const { default: original } = await importOriginal<any>();
  return { default: () => ({ ...original(), showErrorNotification }) };
});
const chunk = vi.hoisted(() => ({ tries: 0 }));
vi.mock("@/components/QueryPlanDialog.vue", () => {
  chunk.tries++;
  throw new Error("chunk failed");
});

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: "/logs", name: "logs", component: { template: "<div />" } }],
});

describe("SearchBar - Explain query dialog that fails to load", () => {
  it("reports the failed chunk to the app error handler and keeps the search bar working", async () => {
    const errorHandler = vi.fn();
    const wrapper: any = mount(SearchBar, {
      global: {
        provide: { store },
        plugins: [i18n, router],
        stubs: { QueryEditor: true },
        config: { errorHandler },
      },
    });
    wrapper.vm.searchObj.data.query = 'SELECT * FROM "app_logs"';
    await flushPromises();

    wrapper.vm.openExplainDialog();
    await vi.waitFor(() =>
      expect(errorHandler.mock.calls.some((c) => c[2] === "async component loader")).toBe(true),
    );
    expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("closes the dialog state and gives focus back to the menu button when the chunk fails", async () => {
    const wrapper: any = mount(SearchBar, {
      attachTo: document.body,
      global: {
        provide: { store },
        plugins: [i18n, router],
        stubs: { QueryEditor: true },
        config: { errorHandler: vi.fn() },
      },
    });
    wrapper.vm.searchObj.data.query = 'SELECT * FROM "app_logs"';
    await flushPromises();

    wrapper.vm.openExplainDialog();
    expect(wrapper.vm.showExplainDialog).toBe(true);
    await vi.waitFor(() => expect(wrapper.vm.showExplainDialog).toBe(false));
    expect(document.activeElement?.getAttribute("data-test")).toBe(
      "logs-search-bar-more-options-btn",
    );
    expect(wrapper.vm.queryPlanMounted).toBe(false);
    // The next Explain downloads the chunk again.
    const tries = chunk.tries;
    wrapper.vm.openExplainDialog();
    await vi.waitFor(() => expect(chunk.tries).toBeGreaterThan(tries));
    wrapper.unmount();
  });

  it("shows one error for two clicks, and none after the user left the page", async () => {
    const errors = document.createElement("div");
    const wrapper: any = mount(SearchBar, {
      attachTo: document.body.appendChild(errors),
      global: {
        provide: { store },
        plugins: [i18n, router],
        stubs: { QueryEditor: true },
        config: { errorHandler: vi.fn() },
      },
    });
    wrapper.vm.searchObj.data.query = 'SELECT * FROM "app_logs"';
    await flushPromises();
    showErrorNotification.mockClear();

    wrapper.vm.openExplainDialog();
    wrapper.vm.openExplainDialog();
    await vi.waitFor(() => expect(wrapper.vm.queryPlanMounted).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(showErrorNotification).toHaveBeenCalledTimes(1);

    const tries = chunk.tries;
    wrapper.vm.openExplainDialog();
    wrapper.unmount();
    await vi.waitFor(() => expect(chunk.tries).toBeGreaterThan(tries));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(showErrorNotification).toHaveBeenCalledTimes(1);
  });
});
