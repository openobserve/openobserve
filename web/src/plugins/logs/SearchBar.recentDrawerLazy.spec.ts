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
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import SearchBar from "@/plugins/logs/SearchBar.vue";

const drawer = vi.hoisted(() => ({ loads: 0, mounts: 0, shows: [] as unknown[] }));
vi.mock("@/components/queryHistory/RecentSearchesDrawer.vue", () => {
  drawer.loads++;
  return {
    __esModule: true,
    default: {
      name: "RecentSearchesDrawer",
      props: ["source"],
      emits: ["restore"],
      mounted() {
        drawer.mounts++;
      },
      methods: {
        show(status: unknown) {
          drawer.shows.push(status);
        },
      },
      template: '<div data-test="recent-drawer-stub" />',
    },
  };
});

// Read before any test mounts the bar: a static import would already have loaded it.
const loadedWithBar = drawer.loads;

describe("SearchBar - recent searches drawer mounts on first open", () => {
  const original = store.state.zoConfig.query_history_enabled;
  let wrapper: any;

  beforeEach(() => {
    store.state.zoConfig.query_history_enabled = true;
    drawer.mounts = 0;
    drawer.shows = [];
    wrapper = mount(SearchBar, {
      global: { provide: { store }, plugins: [i18n, router], stubs: { QueryEditor: true } },
    });
  });

  afterEach(() => {
    wrapper.unmount();
    store.state.zoConfig.query_history_enabled = original;
  });

  it("does not load or mount the drawer with the search bar", async () => {
    await flushPromises();
    expect(loadedWithBar).toBe(0);
    expect(wrapper.find('[data-test="recent-drawer-stub"]').exists()).toBe(false);
  });

  it("opens the drawer with its filter on the first open, and reuses it after", async () => {
    expect(wrapper.vm.openRecentSearches("error")).toBe(true);
    await vi.waitFor(() => expect(drawer.shows).toEqual(["error"]));
    expect(wrapper.find('[data-test="recent-drawer-stub"]').exists()).toBe(true);

    expect(wrapper.vm.openRecentSearches()).toBe(true);
    expect(drawer.shows).toEqual(["error", null]);
    expect(drawer.mounts).toBe(1);
  });

  it("does nothing when recent searches are off", () => {
    store.state.zoConfig.query_history_enabled = false;
    expect(wrapper.vm.openRecentSearches()).toBe(false);
    expect(wrapper.vm.recentDrawerMounted).toBe(false);
  });
});
