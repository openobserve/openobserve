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

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import { useVersionCompareDrawer } from "@/enterprise/composables/useVersionCompareDrawer";

const loads = vi.hoisted(() => ({ host: 0 }));

vi.mock("@/services/config", () => ({
  default: { get_config_full: vi.fn(() => new Promise(() => {})) },
}));
vi.mock("@openobserve/browser-rum", () => ({
  openobserveRum: { setUser: vi.fn(), startView: vi.fn() },
}));
vi.mock(
  "@/enterprise/components/ServiceVersions/VersionCompareDrawerHost.vue",
  async (importOriginal) => {
    loads.host += 1;
    return importOriginal();
  },
);
vi.mock("@/enterprise/components/ServiceVersions/VersionCompareDrawer.vue", async () => {
  const { defineComponent: define, h: render } = await import("vue");
  return {
    __esModule: true,
    default: define({
      setup: () => () => render("div", { "data-test": "version-compare-drawer" }),
    }),
  };
});

import MainLayout from "./MainLayout.vue";

const StubDiv = defineComponent({ setup: () => () => h("div") });
// Stands in for every opener: each one calls the composable's open(), which writes the compare keys to the URL.
const OpenerPage = defineComponent({
  setup() {
    const drawer = useVersionCompareDrawer();
    return () =>
      h("button", {
        "data-test": "open-compare",
        onClick: () => drawer.open({ service: "checkout", where: "env=prod", a: "v1", b: "v2" }),
      });
  },
});

let wrapper: VueWrapper | undefined;

const mountAt = async (path: string) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/traces", name: "traces", component: OpenerPage }],
  });
  await router.push(path);
  wrapper = mount(MainLayout, {
    global: {
      plugins: [store, i18n, router],
      stubs: {
        AppHeader: StubDiv,
        ONavbar: StubDiv,
        AssistantSkipLink: StubDiv,
        HomeReturnBar: StubDiv,
        WebinarBanner: StubDiv,
        AnnouncementBanner: StubDiv,
        ShortcutCheatsheet: StubDiv,
        CommunitySlackInvite: StubDiv,
        ThemeSwitcher: StubDiv,
        PredefinedThemes: StubDiv,
        SlackIcon: StubDiv,
        ManagementIcon: StubDiv,
        ODialog: StubDiv,
        PaidOverageConsentDialog: StubDiv,
      },
    },
  });
  (wrapper.vm as unknown as { isLoading: boolean }).isLoading = true;
  await flushPromises();
  return { router, layout: wrapper };
};

const drawerShown = () => !!wrapper?.find('[data-test="version-compare-drawer"]').exists();

describe("MainLayout — version compare drawer host", () => {
  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
  });

  // First in the file, before any test loads the host module.
  it("does not load the host on a page with no compare link", async () => {
    await mountAt("/traces");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(loads.host).toBe(0);
    expect(drawerShown()).toBe(false);
  });

  it("opens the drawer when an opener asks before the host exists", async () => {
    const { router, layout } = await mountAt("/traces");
    await layout.find('[data-test="open-compare"]').trigger("click");
    await vi.waitFor(() => expect(drawerShown()).toBe(true));
    expect(router.currentRoute.value.query).toMatchObject({ cmp: "v1..v2", cmpSvc: "checkout" });
  });

  it("opens the drawer at once for a shared compare link", async () => {
    await mountAt("/traces?cmp=v1..v2&cmpSvc=checkout&cmpWhere=env%3Dprod");
    await vi.waitFor(() => expect(drawerShown()).toBe(true));
  });

  it("closes and opens again", async () => {
    const { router, layout } = await mountAt("/traces");
    await layout.find('[data-test="open-compare"]').trigger("click");
    await vi.waitFor(() => expect(drawerShown()).toBe(true));
    await router.replace({ query: {} });
    await flushPromises();
    expect(drawerShown()).toBe(false);
    await layout.find('[data-test="open-compare"]').trigger("click");
    await vi.waitFor(() => expect(drawerShown()).toBe(true));
  });
});
