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
import i18n from "@/locales";
import { loadPackCatalog } from "@/composables/starterPacks/usePackCatalog";
import starterPacksService from "@/services/starter_packs";
import appStore from "@/stores";
import catalog from "@/test/unit/fixtures/starterPacksCatalog.json";

const packs = vi.hoisted(() => ({ enabled: true }));
vi.mock("@/constants/starterPacks", () => ({
  get STARTER_PACKS_ENABLED() {
    return packs.enabled;
  },
}));
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  const yes = computed(() => true);
  return {
    default: () => ({
      isMobile: computed(() => false),
      isTablet: yes,
      isDesktop: yes,
      mdUp: yes,
      lgUp: yes,
    }),
  };
});
// The chip's chunk fails to load, as it does offline or after a deploy renamed it.
const chipLoads = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/components/starterPacks/StarterPackHeaderChip.vue", () => {
  chipLoads.count++;
  throw new Error("chunk load failed");
});

import Header from "./Header.vue";

const ORG = { identifier: "test-org", label: "Test Organization" };
const store = {
  state: {
    theme: "light",
    zoConfig: { custom_logo_text: "", custom_hide_menus: "", ai_enabled: false, version: "2.0.0" },
    organizationData: { quotaThresholdMsg: "" },
    selectedOrganization: ORG,
  },
};
const render = (errorHandler = vi.fn()) =>
  mount(Header, {
    props: {
      store,
      router: { replace: vi.fn(), push: vi.fn(), hasRoute: vi.fn(() => true) },
      config: { isEnterprise: "false", isCloud: "false" },
      user: { given_name: "John", email: "john@test.com" },
      slackIcon: {},
      zoBackendUrl: "http://localhost:5080",
      langList: [{ code: "en-us", label: "English" }],
      selectedLanguage: { code: "en-us", label: "English" },
      selectedOrg: ORG,
      userClickedOrg: ORG,
      organizations: [ORG],
    } as never,
    global: {
      plugins: [i18n],
      provide: { store },
      config: { errorHandler },
      stubs: { ThemeSwitcher: true, AssistantHeaderButton: true },
    },
  });

describe("Header starter-pack chip loading", () => {
  let load: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    appStore.commit("setUserInfo", { email: "me@x.io" });
    load = vi.spyOn(starterPacksService, "catalog").mockResolvedValue({ data: catalog } as never);
  });
  afterEach(() => {
    appStore.commit("setUserInfo", {});
    load.mockRestore();
  });

  it("does not load the chip before the pack catalog is ready", async () => {
    render();
    await flushPromises();
    expect(chipLoads.count).toBe(0);
  });

  it("fetches the chip once the browser is idle", async () => {
    const idle = vi.fn((cb: () => void) => cb());
    vi.stubGlobal("requestIdleCallback", idle);
    try {
      render();
      await flushPromises();
      expect(idle).toHaveBeenCalledTimes(1);
      expect(chipLoads.count).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fetches the pack code on idle even when the chip is off, because Home imports it", async () => {
    packs.enabled = false;
    const idle = vi.fn((cb: () => void) => cb());
    vi.stubGlobal("requestIdleCallback", idle);
    try {
      render();
      await flushPromises();
      expect(idle).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      packs.enabled = true;
    }
  });

  it("does not fetch the chip early when the user saves data", async () => {
    const idle = vi.fn((cb: () => void) => cb());
    vi.stubGlobal("requestIdleCallback", idle);
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: true },
    });
    try {
      render();
      await flushPromises();
      expect(idle).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      delete (navigator as any).connection;
    }
  });

  it("reports a failed chip chunk and keeps the header working", async () => {
    const errorHandler = vi.fn();
    const header = render(errorHandler);
    await loadPackCatalog("test-org");

    await vi.waitFor(() => expect(errorHandler).toHaveBeenCalled());
    expect(String(errorHandler.mock.calls[0][2])).toContain("async component loader");
    expect(header.find('[data-test="header-openobserve-logo"]').exists()).toBe(true);
  });
});
