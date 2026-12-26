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
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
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

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast,
}));

import { useStarterPackPopup } from "@/composables/starterPacks/useStarterPackPopup";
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

enableAutoUnmount(afterEach);

// Without it a warm-up waits only for the idle moment, which these tests control.
Reflect.deleteProperty(globalThis, "PerformanceObserver");

describe("Header starter-pack chip loading", () => {
  let load: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    appStore.commit("setUserInfo", { email: "me@x.io" });
    load = vi.spyOn(starterPacksService, "catalog").mockResolvedValue({ data: catalog } as never);
  });
  afterEach(() => {
    appStore.commit("setUserInfo", {});
    load.mockRestore();
    toast.mockClear();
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

  it("waits for the page's own downloads, although the browser is idle, and not after an unmount", () => {
    const idle = vi.fn();
    vi.stubGlobal("requestIdleCallback", idle);
    vi.stubGlobal(
      "PerformanceObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.useFakeTimers();
    try {
      render().unmount();
      vi.advanceTimersByTime(20_000);
      expect(idle).not.toHaveBeenCalled();
      render();
      expect(idle).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1000);
      expect(idle).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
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

  it("says so when a Home button opens the popup that the failed chip would draw", async () => {
    const errorHandler = vi.fn();
    const header = render(errorHandler);
    await loadPackCatalog("test-org");
    await vi.waitFor(() => expect(errorHandler).toHaveBeenCalled());
    await vi.dynamicImportSettled();
    await flushPromises();
    expect(toast).not.toHaveBeenCalled();

    const popup = useStarterPackPopup("test-org");
    popup.openPack("kubernetes");
    await flushPromises();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    expect(popup.open.value).toBe(false);

    header.unmount();
    toast.mockClear();
    popup.openPack("kubernetes");
    await flushPromises();
    expect(toast).not.toHaveBeenCalled();
    popup.close();
  });

  it("fetches the chip on a timer in a browser without idle callbacks, and survives a failed download", async () => {
    const rejections: unknown[] = [];
    const onRejection = (error: unknown) => rejections.push(error);
    process.on("unhandledRejection", onRejection);
    vi.stubGlobal("requestIdleCallback", undefined);
    const timer = vi.spyOn(globalThis, "setTimeout");
    const loadsBefore = chipLoads.count;
    try {
      render();
      const timers = timer.mock.calls.filter(([, delay]) => delay === 1500);
      expect(timers.length).toBeGreaterThan(0);
      timers.forEach(([run]) => (run as () => void)());
      await vi.waitFor(() => expect(chipLoads.count).toBeGreaterThan(loadsBefore));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
      timer.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
