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

vi.mock("@/components/QueryPlanDialog.vue", () => {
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
});
