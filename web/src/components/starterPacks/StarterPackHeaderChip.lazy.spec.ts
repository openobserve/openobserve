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
import { flushPromises, mount } from "@vue/test-utils";
import { VueQueryPlugin } from "@tanstack/vue-query";
import { createStore } from "vuex";

import { queryClient } from "@/composables/query/queryClient";
import i18n from "@/locales";
import kv from "@/services/kv";
import organizations from "@/services/organizations";
import appStore from "@/stores";
import { useBrowserMatches } from "@/composables/starterPacks/useBrowserMatches";
import { useStarterPackPopup } from "@/composables/starterPacks/useStarterPackPopup";
import { loadCatalogFixture } from "@/test/unit/helpers/starterPacksCatalog";

vi.mock("vue-router", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/composables/query/readQuery", () => ({ readQuery: async () => [] }));
vi.mock("@/composables/starterPacks/useStarterPacks", () => ({
  useStarterPacks: () => ({
    installPack: vi.fn(),
    previewPack: async () => ({ items: [], names: {}, notIncluded: [] }),
    listInstalls: async () => [],
  }),
}));
vi.mock("@/composables/starterPacks/useFindMore", async () => {
  const { ref } = await import("vue");
  return { useFindMore: () => ({ result: ref(null), state: ref("idle"), check: vi.fn() }) };
});
vi.mock("@/composables/starterPacks/useStarterPackMatcher", async () => {
  const { ref } = await import("vue");
  return {
    useStarterPackMatcher: () => ({ clusters: ref([]), streams: ref([]), checkShared: vi.fn() }),
  };
});
// The drawer's chunk fails to load, as it does offline or after a deploy renamed it.
const drawerLoads = vi.hoisted(() => ({ count: 0 }));
vi.mock("./StarterPackDrawer.vue", () => {
  drawerLoads.count++;
  throw new Error("chunk load failed");
});

import StarterPackHeaderChip from "./StarterPackHeaderChip.vue";

loadCatalogFixture();

const ORG = "org";
const ME = "me@x.io";

describe("StarterPackHeaderChip when the drawer chunk fails to load", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    appStore.commit("setUserInfo", { email: ME });
    vi.spyOn(organizations, "get_organization_summary").mockResolvedValue({
      data: { alerts: { num_scheduled: 1, num_realtime: 0 }, total_dashboards: 1 },
    } as never);
    vi.spyOn(kv, "list").mockResolvedValue({ data: [] } as never);
    vi.spyOn(kv, "set").mockResolvedValue({ data: "" } as never);
  });
  afterEach(() => appStore.commit("setUserInfo", {}));

  it("reports the error and keeps the chip and the pack list working", async () => {
    useBrowserMatches(ORG).saveFull(
      {
        checkedAt: Date.now(),
        sources: [
          {
            id: "kubernetes",
            packId: "kubernetes",
            label: "kubernetes",
            streams: ["kube"],
            items: [],
          },
        ],
        dismissed: 0,
      },
      [],
    );
    const errorHandler = vi.fn();
    const wrapper = mount(StarterPackHeaderChip, {
      global: {
        plugins: [
          i18n,
          createStore({
            state: {
              selectedOrganization: { identifier: ORG },
              userInfo: { email: ME },
              alertLibrary: { manifest: null },
            },
          }),
          [VueQueryPlugin, { queryClient }],
        ],
        config: { errorHandler },
        stubs: {
          ODialog: { props: ["open"], template: '<div v-if="open"><slot /></div>' },
          OTooltip: { template: "<span><slot /></span>" },
        },
      },
    });
    await flushPromises();
    const popup = useStarterPackPopup(ORG);

    popup.openList();
    await flushPromises();
    expect(drawerLoads.count).toBeGreaterThan(0);
    popup.close();
    await flushPromises();

    popup.openPack("kubernetes");
    // The list pane also logs render errors from this spec's thin mocks, so look for the loader's.
    await vi.waitFor(() =>
      expect(errorHandler.mock.calls.map((call) => call[2])).toContain("async component loader"),
    );
    expect(popup.open.value).toBe(false);
    expect(wrapper.find('[data-test="starter-pack-popup"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="header-starter-packs-btn"]').exists()).toBe(true);

    popup.openList();
    await flushPromises();
    expect(wrapper.find('[data-test="starter-pack-list"]').exists()).toBe(true);
    wrapper.unmount();
  });
});
