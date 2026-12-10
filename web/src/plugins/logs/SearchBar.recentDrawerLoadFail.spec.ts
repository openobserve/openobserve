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
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import SearchBar from "@/plugins/logs/SearchBar.vue";

const chunk = vi.hoisted(() => ({ tries: 0 }));
vi.mock("@/components/queryHistory/RecentSearchesDrawer.vue", () => {
  chunk.tries++;
  throw new Error("chunk failed");
});

describe("SearchBar - recent searches drawer that fails to load", () => {
  it("reports the failed chunk, keeps the search bar, and retries on the next open", async () => {
    const original = store.state.zoConfig.query_history_enabled;
    store.state.zoConfig.query_history_enabled = true;
    const errorHandler = vi.fn();
    const wrapper: any = mount(SearchBar, {
      global: {
        provide: { store },
        plugins: [i18n, router],
        stubs: { QueryEditor: true },
        config: { errorHandler },
      },
    });

    expect(wrapper.vm.openRecentSearches()).toBe(true);
    await vi.waitFor(() =>
      expect(errorHandler.mock.calls.some((c) => c[2] === "async component loader")).toBe(true),
    );
    await vi.waitFor(() => expect(wrapper.vm.recentDrawerMounted).toBe(false));
    expect(wrapper.find('[data-test="logs-search-bar-refresh-btn"]').exists()).toBe(true);

    const tries = chunk.tries;
    wrapper.vm.openRecentSearches();
    await vi.waitFor(() => expect(chunk.tries).toBeGreaterThan(tries));
    wrapper.unmount();
    store.state.zoConfig.query_history_enabled = original;
  });
});
