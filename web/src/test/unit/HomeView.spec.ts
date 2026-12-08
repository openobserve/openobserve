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

import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { gt } from "@/types/i18n";
import { mount, flushPromises } from "@vue/test-utils";
import HomeView from "../../views/HomeView.vue";
import store from "./helpers/store";
import i18n from "@/locales";
import { nextTick } from "vue";
import { useHomeDashboard } from "@/composables/useHomeDashboard";
import { queryClient } from "@/composables/query/queryClient";
import { settingKeys } from "@/services/settings.querykeys";
import { readHome, resetPrefsForTests } from "@/composables/assistant/prefs";

vi.mock("../../aws-exports", () => ({
  default: {
    isCloud: "false",
    isEnterprise: "false",
  },
}));

vi.mock("@/services/settings", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      listSettings: vi.fn(),
      setOrgSetting: vi.fn(),
      deleteOrgSetting: vi.fn().mockResolvedValue({}),
    },
  });
});

const toastSpy = vi.fn();
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => toastSpy(...args),
}));

import settingsService from "@/services/settings";

// The signed-in user+org key is known at once, so Home's saved tab state applies on the first flush.
vi.mock("@/composables/assistant", async () => {
  const { computed, reactive } = await import("vue");
  const prefs = await import("@/composables/assistant/prefs");
  return {
    assistantStore: { state: reactive({ userOrgKey: "k1" }) },
    useAssistantCapability: () => ({ gate: computed(() => "available") }),
    migrateHome: prefs.migrateHome,
    writeHome: prefs.writeHome,
    openAssistant: vi.fn(),
    legacyRelayArgs: (value: unknown) => value,
  };
});

const { mockRouter, mockRoute } = vi.hoisted(() => ({
  mockRouter: {
    push: vi.fn(),
    replace: vi.fn().mockResolvedValue(undefined),
    resolve: vi.fn(),
  },
  mockRoute: { name: "home", path: "/home", query: {}, params: {} },
}));

// HomeView reads the route through useRoute(), which `global.mocks` does not reach.
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRoute: () => mockRoute,
  useRouter: () => mockRouter,
}));

describe("HomeView.vue", () => {
  let wrapper: any;

  beforeEach(() => {
    vi.clearAllMocks();

    store.state.selectedOrganization = {
      label: "Test Organization",
      id: 159,
      identifier: "test-org",
      user_email: "test@example.com",
      subscription_type: "premium",
    };
    store.state.theme = "dark";
    store.state.zoConfig = { ai_enabled: false };

    localStorage.clear();
    resetPrefsForTests();
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
    vi.clearAllTimers();
    localStorage.clear();
  });

  const createWrapper = () => {
    return mount(HomeView, {
      global: {
        plugins: [i18n, store],
        mocks: {
          $router: mockRouter,
          $route: mockRoute,
        },
        stubs: {
          "router-link": {
            template: "<a><slot /></a>",
            props: ["to"],
          },
          OIcon: {
            template: '<span class="OIcon-stub"></span>',
            props: ["name", "size"],
          },
          OButton: {
            template: '<button class="o-button-stub" @click="$emit(\'click\')"><slot /></button>',
            props: ["variant", "size", "ariaLabel", "title"],
          },
          OverviewTab: {
            template: '<div data-test="overview-tab">OverviewTab</div>',
          },
          UsageTab: {
            template: '<div data-test="usage-tab">UsageTab</div>',
          },
          PinnedDashboardTab: {
            name: "PinnedDashboardTab",
            template: "<div />",
            props: ["dashboardId", "folderId"],
          },
        },
      },
    });
  };

  // ── Component Initialization ─────────────────────────────────────────────

  describe("Component Initialization", () => {
    it("should render the component successfully", () => {
      wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
    });

    it("should have correct component name", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.$options.name).toBe("PageHome");
    });

    it("should access store correctly", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.store).toBe(store);
    });

    it("should initialize i18n translation function", () => {
      wrapper = createWrapper();
      expect(typeof wrapper.vm.t).toBe("function");
    });

    it("should initialize with default tabs", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.tabOrder).toBeDefined();
      expect(wrapper.vm.tabOrder.length).toBeGreaterThan(0);
    });

    it("should set activeHomeTab from the saved tab", async () => {
      localStorage.setItem("o2_home_active_tab", "usage");
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.activeHomeTab).toBe("usage");
    });
  });

  // ── Tab Management ───────────────────────────────────────────────────────

  describe("Tab Management", () => {
    it("should have tabOrder with at least usage tab for non-enterprise", () => {
      wrapper = createWrapper();
      const ids = wrapper.vm.tabOrder.map((t: any) => t.id);
      expect(ids).toContain("usage");
    });

    it("should have activeHomeTab defaulting to first tab", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.activeHomeTab).toBe(wrapper.vm.tabOrder[0].id);
    });

    it("should persist active tab to the user's prefs on change", async () => {
      wrapper = createWrapper();
      await flushPromises();
      const initialTab = wrapper.vm.activeHomeTab;
      const tabs = wrapper.vm.tabOrder.map((t: any) => t.id);
      const otherTab = tabs.find((id: string) => id !== initialTab);
      if (otherTab) {
        wrapper.vm.activeHomeTab = otherTab;
        await nextTick();
        expect(readHome("k1").active).toBe(otherTab);
      }
    });

    it("puts a late AI tab first and keeps the saved tab while the config loads", async () => {
      const cfg = vi.mocked((await import("../../aws-exports")).default);
      const previous = cfg.isEnterprise;
      cfg.isEnterprise = "true";
      onTestFinished(() => {
        cfg.isEnterprise = previous;
      });
      localStorage.setItem("o2_home_active_tab", "ai");
      store.state.zoConfig = {};
      wrapper = createWrapper();
      await flushPromises();

      store.state.zoConfig = { version: "v1", ai_enabled: true };
      await flushPromises();

      expect(wrapper.vm.tabOrder.map((tab: { id: string }) => tab.id)).toEqual([
        "ai",
        "overview",
        "usage",
      ]);
      expect(readHome("k1").active).toBe("ai");
    });

    it("should restore the saved tab order", async () => {
      localStorage.setItem("o2_home_tab_order", JSON.stringify(["usage", "overview"]));
      wrapper = createWrapper();
      await flushPromises();
      const ids = wrapper.vm.tabOrder.map((t: any) => t.id);
      expect(ids[0]).toBe("usage");
    });
  });

  // ── Tab Rendering ────────────────────────────────────────────────────────

  describe("Tab Rendering", () => {
    it("should render OverviewTab when overview tab is active", async () => {
      wrapper = createWrapper();
      // Set isEnterprise so overview tab exists
      vi.mocked((await import("../../aws-exports")).default).isEnterprise = "true";
      // Re-create wrapper with enterprise config
      wrapper.unmount();
      wrapper = createWrapper();
      await flushPromises();
      // Find overview in tabOrder
      const overviewTab = wrapper.vm.tabOrder.find((t: any) => t.id === "overview");
      if (overviewTab) {
        wrapper.vm.activeHomeTab = "overview";
        await nextTick();
        expect(wrapper.find('[data-test="overview-tab"]').exists()).toBe(true);
      }
    });

    it("should render UsageTab when usage tab is active", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.activeHomeTab = "usage";
      await nextTick();
      expect(wrapper.find('[data-test="usage-tab"]').exists()).toBe(true);
    });

    it("should show tab bar when multiple tabs exist", async () => {
      // Mock config to have multiple tabs
      vi.mocked((await import("../../aws-exports")).default).isEnterprise = "true";
      wrapper.unmount();
      wrapper = createWrapper();
      await nextTick();

      if (wrapper.vm.tabOrder.length > 1) {
        expect(wrapper.find('[data-test="home-tab-bar"]').exists()).toBe(true);
      }
    });

    it("should hide tab bar when only one tab exists", () => {
      wrapper = createWrapper();
      if (wrapper.vm.tabOrder.length <= 1) {
        expect(wrapper.find('[data-test="home-tab-bar"]').exists()).toBe(false);
      }
    });
  });

  // ── Reorder ──────────────────────────────────────────────────────────────
  // Drag mechanics now live in the shared OTabs component, which reports moves
  // via its `reorder` event. HomeView only applies the move + persists it.

  describe("Tab Reorder", () => {
    const seed = () => [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
      { id: "c", label: "C" },
    ];

    it("moves a tab after the target when before=false, and persists", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.tabOrder = seed();
      wrapper.vm.onTabReorder({ from: "a", to: "b", before: false });
      const newOrder = wrapper.vm.tabOrder.map((t: any) => t.id);
      expect(newOrder).toEqual(["b", "a", "c"]);
      expect(readHome("k1").order).toEqual(["b", "a", "c"]);
    });

    it("inserts a tab before the target when before=true", () => {
      wrapper = createWrapper();
      wrapper.vm.tabOrder = seed();
      wrapper.vm.onTabReorder({ from: "c", to: "a", before: true });
      expect(wrapper.vm.tabOrder.map((t: any) => t.id)).toEqual(["c", "a", "b"]);
    });

    it("ignores a reorder onto the same tab", () => {
      wrapper = createWrapper();
      wrapper.vm.tabOrder = seed();
      wrapper.vm.onTabReorder({ from: "a", to: "a", before: true });
      expect(wrapper.vm.tabOrder.map((t: any) => t.id)).toEqual(["a", "b", "c"]);
    });
  });

  // ── Navigation and Routing ───────────────────────────────────────────────

  describe("Navigation and Routing", () => {
    it("should have router available", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.$router).toBeDefined();
    });

    it("should have route available", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.$route).toBeDefined();
    });
  });
});

describe("HomeView org home dashboard tab", () => {
  let wrapper: any;

  beforeEach(() => {
    vi.clearAllMocks();
    store.state.selectedOrganization = {
      label: "Test Organization",
      id: 159,
      identifier: "test-org",
      user_email: "test@example.com",
      subscription_type: "premium",
    };
    store.state.theme = "dark";
    store.state.zoConfig = { ai_enabled: false };
    localStorage.clear();
    resetPrefsForTests();
    useHomeDashboard(gt).homeDashboards.value = [];
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
    vi.clearAllTimers();
    localStorage.clear();
    useHomeDashboard(gt).homeDashboards.value = [];
    queryClient.clear();
  });

  const createWrapper = () => {
    return mount(HomeView, {
      global: {
        plugins: [i18n, store],
        mocks: {
          $router: mockRouter,
          $route: mockRoute,
        },
        stubs: {
          "router-link": {
            template: "<a><slot /></a>",
            props: ["to"],
          },
          OIcon: {
            template: '<span class="OIcon-stub"></span>',
            props: ["name", "size"],
          },
          OButton: {
            template: '<button class="o-button-stub" @click="$emit(\'click\')"><slot /></button>',
            props: ["variant", "size", "ariaLabel", "title"],
          },
          OverviewTab: {
            template: '<div data-test="overview-tab">OverviewTab</div>',
          },
          UsageTab: {
            template: '<div data-test="usage-tab">UsageTab</div>',
          },
          PinnedDashboardTab: {
            name: "PinnedDashboardTab",
            template: "<div />",
            props: ["dashboardId", "folderId"],
          },
        },
      },
    });
  };

  it("renders one tab for the home dashboard after the static tabs", async () => {
    useHomeDashboard(gt).homeDashboards.value = [
      {
        dashboardId: "abc",
        folderId: "default",
        label: "Payments Health",
      },
    ];
    wrapper = createWrapper();
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-test="home-tab-dash:default:abc"]').exists()).toBe(true);
  });

  it("renders no dashboard tab when nothing is pinned", async () => {
    useHomeDashboard(gt).homeDashboards.value = [];
    wrapper = createWrapper();
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-test^="home-tab-dash:"]').exists()).toBe(false);
  });

  it("renders PinnedDashboardTab when the dash: tab is active", async () => {
    useHomeDashboard(gt).homeDashboards.value = [
      {
        dashboardId: "abc",
        folderId: "default",
        label: "Payments Health",
      },
    ];
    wrapper = createWrapper();
    wrapper.vm.activeHomeTab = "dash:default:abc";
    await flushPromises();
    expect(wrapper.findComponent({ name: "PinnedDashboardTab" }).exists()).toBe(true);
  });

  const pinsAnswer = (pins: unknown) => ({ data: { home_dashboards: { setting_value: pins } } });
  const pinIn = (folderId: string, dashboardId = "abc") =>
    pinsAnswer([{ dashboardId, folderId, label: "X" }]);

  it("clears the home dashboard and falls back to first tab when a fresh read confirms the pin", async () => {
    const hd = useHomeDashboard(gt);
    hd.homeDashboards.value = [
      { dashboardId: "abc", folderId: "default", label: "Payments Health" },
    ];
    (settingsService.listSettings as any).mockResolvedValue(pinIn("default"));
    wrapper = createWrapper();
    wrapper.vm.activeHomeTab = "dash:default:abc";
    await flushPromises();
    wrapper.findComponent({ name: "PinnedDashboardTab" }).vm.$emit("unavailable", "abc", "default");
    await flushPromises();
    expect(hd.homeDashboards.value).toEqual([]);
    expect(wrapper.vm.activeHomeTab).not.toBe("dash:default:abc");
  });

  it("toasts when the pinned dashboard is reported unavailable", async () => {
    useHomeDashboard(gt).homeDashboards.value = [
      {
        dashboardId: "abc",
        folderId: "default",
        label: "Payments Health",
      },
    ];
    (settingsService.listSettings as any).mockResolvedValue(pinIn("default"));
    wrapper = createWrapper();
    wrapper.vm.activeHomeTab = "dash:default:abc";
    await flushPromises();
    toastSpy.mockClear();
    wrapper.findComponent({ name: "PinnedDashboardTab" }).vm.$emit("unavailable", "abc", "default");
    await flushPromises();
    expect(toastSpy).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
  });

  it("re-reads the pins when the pinned tab is activated", async () => {
    (settingsService.listSettings as any).mockClear();
    (settingsService.listSettings as any).mockResolvedValue(pinIn("A"));
    useHomeDashboard(gt).homeDashboards.value = [{ dashboardId: "abc", folderId: "B", label: "X" }];
    wrapper = createWrapper();
    wrapper.vm.activeHomeTab = "dash:B:abc";
    await flushPromises();
    expect(settingsService.listSettings).toHaveBeenCalledWith("test-org", undefined, "ui");
  });

  it("re-reads the pin in the background on each switch without holding the tab back", async () => {
    const pin = { dashboardId: "abc", folderId: "A", label: "X" };
    queryClient.setQueryData(settingKeys.category("test-org", "ui"), pinsAnswer([pin]).data);
    useHomeDashboard(gt).homeDashboards.value = [{ ...pin }];
    (settingsService.listSettings as any).mockResolvedValue(pinIn("A"));
    wrapper = createWrapper();
    await flushPromises();
    (settingsService.listSettings as any).mockClear();
    for (let i = 0; i < 3; i++) {
      wrapper.vm.activeHomeTab = "overview";
      await flushPromises();
      wrapper.vm.activeHomeTab = "dash:A:abc";
      await nextTick();
      expect(wrapper.findComponent({ name: "PinnedDashboardTab" }).exists()).toBe(true);
      await flushPromises();
    }
    expect(settingsService.listSettings).toHaveBeenCalledTimes(3);
  });

  it("drops a pin cleared on another device when Home is revisited on another tab", async () => {
    useHomeDashboard(gt).homeDashboards.value = [{ dashboardId: "abc", folderId: "A", label: "X" }];
    (settingsService.listSettings as any).mockResolvedValue({ data: {} });
    wrapper = createWrapper();
    await flushPromises();

    expect(wrapper.vm.activeHomeTab).toBe("overview");
    expect(wrapper.find('[data-test^="home-tab-dash:"]').exists()).toBe(false);
  });

  it("ignores a late failure from the tab of the folder the pin moved out of", async () => {
    const pin = { dashboardId: "abc", folderId: "A", label: "X" };
    useHomeDashboard(gt).homeDashboards.value = [{ ...pin }];
    (settingsService.listSettings as any).mockResolvedValue(pinIn("A"));
    wrapper = createWrapper();
    wrapper.vm.activeHomeTab = "dash:A:abc";
    await flushPromises();
    toastSpy.mockClear();

    wrapper.findComponent({ name: "PinnedDashboardTab" }).vm.$emit("unavailable", "abc", "B");
    await flushPromises();

    expect(useHomeDashboard(gt).homeDashboards.value[0]?.folderId).toBe("A");
    expect(wrapper.vm.activeHomeTab).toBe("dash:A:abc");
    expect(settingsService.setOrgSetting).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("follows a pin moved elsewhere when the cached folder fails, instead of deleting it", async () => {
    const stale = { dashboardId: "abc", folderId: "B", label: "X" };
    queryClient.setQueryData(settingKeys.category("test-org", "ui"), pinsAnswer([stale]).data);
    (settingsService.listSettings as any).mockResolvedValue(pinIn("A"));
    useHomeDashboard(gt).homeDashboards.value = [{ ...stale }];
    wrapper = createWrapper();
    wrapper.vm.activeHomeTab = "dash:B:abc";
    await flushPromises();
    toastSpy.mockClear();

    wrapper.findComponent({ name: "PinnedDashboardTab" }).vm.$emit("unavailable", "abc", "B");
    await flushPromises();

    expect(useHomeDashboard(gt).homeDashboards.value[0]?.folderId).toBe("A");
    expect(wrapper.vm.activeHomeTab).toBe("dash:A:abc");
    expect(wrapper.findComponent({ name: "PinnedDashboardTab" }).props("folderId")).toBe("A");
    expect(settingsService.setOrgSetting).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("leaves the pinned tab without deleting anything when the pin was cleared elsewhere", async () => {
    const pin = { dashboardId: "abc", folderId: "A", label: "X" };
    useHomeDashboard(gt).homeDashboards.value = [{ ...pin }];
    (settingsService.listSettings as any).mockResolvedValue({ data: {} });
    wrapper = createWrapper();
    wrapper.vm.activeHomeTab = "dash:A:abc";
    await flushPromises();

    expect(useHomeDashboard(gt).homeDashboards.value).toEqual([]);
    expect(wrapper.vm.activeHomeTab).toBe("overview");
    expect(wrapper.findComponent({ name: "PinnedDashboardTab" }).exists()).toBe(false);
    expect(settingsService.setOrgSetting).not.toHaveBeenCalled();
  });

  it("leaves the pinned tab when the pin was replaced by another dashboard elsewhere", async () => {
    useHomeDashboard(gt).homeDashboards.value = [{ dashboardId: "abc", folderId: "A", label: "X" }];
    (settingsService.listSettings as any).mockResolvedValue(pinIn("A", "xyz"));
    wrapper = createWrapper();
    wrapper.vm.activeHomeTab = "dash:A:abc";
    await flushPromises();

    expect(wrapper.vm.activeHomeTab).toBe("overview");
    expect(wrapper.find('[data-test="home-tab-dash:A:xyz"]').exists()).toBe(true);
  });

  describe("a saved pinned tab restored on mount", () => {
    const loadPin = async (folderId: string) => {
      queryClient.clear();
      (settingsService.listSettings as any).mockResolvedValueOnce(pinIn(folderId));
      await useHomeDashboard(gt).load("test-org");
    };

    it("opens the pin's current folder after the dashboard moved", async () => {
      await loadPin("A");
      (settingsService.listSettings as any).mockResolvedValue(pinIn("A"));
      localStorage.setItem("o2_home_active_tab", "dash:B:abc");
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.vm.activeHomeTab).toBe("dash:A:abc");
      expect(wrapper.findComponent({ name: "PinnedDashboardTab" }).props("folderId")).toBe("A");
    });

    it("recovers from an out-of-band move once the stale folder fails, keeping the pin", async () => {
      await loadPin("B");
      let answer: (v: unknown) => void = () => {};
      (settingsService.listSettings as any).mockReturnValue(new Promise((r) => (answer = r)));
      localStorage.setItem("o2_home_active_tab", "dash:B:abc");
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.activeHomeTab).toBe("dash:B:abc");

      wrapper.findComponent({ name: "PinnedDashboardTab" }).vm.$emit("unavailable", "abc", "B");
      answer(pinIn("A"));
      await flushPromises();

      expect(wrapper.vm.activeHomeTab).toBe("dash:A:abc");
      expect(useHomeDashboard(gt).homeDashboards.value[0]?.folderId).toBe("A");
      expect(settingsService.setOrgSetting).not.toHaveBeenCalled();
    });
  });

  it("does NOT toast when the pin is closed deliberately via the ×", async () => {
    const hd = useHomeDashboard(gt);
    hd.homeDashboards.value = [
      {
        dashboardId: "abc",
        folderId: "default",
        label: "Payments Health",
      },
    ];
    wrapper = createWrapper();
    wrapper.vm.activeHomeTab = "usage";
    await wrapper.vm.$nextTick();
    toastSpy.mockClear();
    await wrapper.find('[data-test="home-tab-close-dash:default:abc"]').trigger("click");
    await wrapper.vm.$nextTick();
    expect(hd.homeDashboards.value).toEqual([]);
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it("clicking the × removes home without activating the dashboard tab", async () => {
    // Regression guard: reka-ui TabsTrigger selects a tab on mousedown/pointerdown,
    // so the × must stop those (not just click) or closing would first activate
    // the tab it's about to remove. Start focused on a DIFFERENT tab so a
    // spurious activation would show up in activeHomeTab.
    const hd = useHomeDashboard(gt);
    hd.homeDashboards.value = [
      {
        dashboardId: "abc",
        folderId: "default",
        label: "Payments Health",
      },
    ];
    wrapper = createWrapper();
    wrapper.vm.activeHomeTab = "usage";
    await wrapper.vm.$nextTick();

    const closeBtn = wrapper.find('[data-test="home-tab-close-dash:default:abc"]');
    expect(closeBtn.exists()).toBe(true);
    await closeBtn.trigger("click");
    await wrapper.vm.$nextTick();

    expect(hd.homeDashboards.value).toEqual([]);
    // Never flipped to the dashboard tab on the way out.
    expect(wrapper.vm.activeHomeTab).toBe("usage");
  });

  describe("while the home dashboard is still loading", () => {
    const PINNED = { dashboardId: "abc", folderId: "default", label: "Payments Health" };
    let answer: (v: unknown) => void = () => {};

    const startPendingLoad = async () => {
      queryClient.clear();
      (settingsService.listSettings as any).mockResolvedValueOnce({ data: {} });
      await useHomeDashboard(gt).load("another-org");
      (settingsService.listSettings as any).mockReturnValueOnce(new Promise((r) => (answer = r)));
      void useHomeDashboard(gt).load("test-org");
    };

    afterEach(() => queryClient.clear());

    it("keeps a saved pinned tab selected and shows a skeleton until the pin arrives", async () => {
      localStorage.setItem("o2_home_active_tab", "dash:default:abc");
      await startPendingLoad();
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.activeHomeTab).toBe("dash:default:abc");
      expect(wrapper.find('[data-test="home-view-skeleton-streams-header"]').exists()).toBe(true);
      expect(wrapper.findComponent({ name: "PinnedDashboardTab" }).exists()).toBe(false);
      expect(wrapper.find('[data-test="overview-tab"]').exists()).toBe(false);

      answer(pinsAnswer([PINNED]));
      await flushPromises();
      expect(wrapper.vm.activeHomeTab).toBe("dash:default:abc");
      expect(wrapper.findComponent({ name: "PinnedDashboardTab" }).exists()).toBe(true);
    });

    it("opens the pin's new folder when the pending pin arrives moved", async () => {
      localStorage.setItem("o2_home_active_tab", "dash:old:abc");
      await startPendingLoad();
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.activeHomeTab).toBe("dash:old:abc");

      answer(pinsAnswer([PINNED]));
      await flushPromises();
      expect(wrapper.vm.activeHomeTab).toBe("dash:default:abc");
      expect(wrapper.findComponent({ name: "PinnedDashboardTab" }).props("folderId")).toBe(
        "default",
      );
    });

    it("falls back to the first tab once the org turns out to have no pin", async () => {
      localStorage.setItem("o2_home_active_tab", "dash:default:abc");
      await startPendingLoad();
      wrapper = createWrapper();
      await flushPromises();
      answer({ data: {} });
      await flushPromises();
      expect(wrapper.vm.activeHomeTab).toBe("overview");
      expect(wrapper.find('[data-test="overview-tab"]').exists()).toBe(true);
    });

    it("puts a late pinned tab at its saved position", async () => {
      localStorage.setItem(
        "o2_home_tab_order",
        JSON.stringify(["dash:default:abc", "overview", "usage"]),
      );
      await startPendingLoad();
      wrapper = createWrapper();
      await flushPromises();
      answer(pinsAnswer([PINNED]));
      await flushPromises();
      expect(wrapper.vm.tabOrder.map((t: any) => t.id)).toEqual([
        "dash:default:abc",
        "overview",
        "usage",
      ]);
    });
  });
  describe("several pinned dashboards", () => {
    // The mocked settings API answers from `stored`, so later tests must not inherit it.
    afterEach(() => {
      (settingsService.listSettings as any).mockReset();
      (settingsService.setOrgSetting as any).mockReset();
    });

    let stored: unknown;
    const serve = (value: unknown) => {
      stored = value;
      (settingsService.listSettings as any).mockImplementation(async () => pinsAnswer(stored));
      (settingsService.setOrgSetting as any).mockImplementation(
        async (_org: string, _key: string, next: unknown) => {
          stored = next;
          return {};
        },
      );
    };
    const A = { dashboardId: "a", folderId: "default", label: "A" };
    const B = { dashboardId: "b", folderId: "f2", label: "B" };

    it("renders one closable tab per pinned dashboard, in pin order", async () => {
      serve([]);
      const hd = useHomeDashboard(gt);
      await hd.load("test-org", true);
      await hd.pinHomeDashboard("test-org", A);
      await hd.pinHomeDashboard("test-org", B);
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.tabOrder.map((tab: any) => tab.id)).toEqual([
        "overview",
        "usage",
        "dash:default:a",
        "dash:f2:b",
      ]);
      expect(wrapper.find('[data-test="home-tab-close-dash:default:a"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="home-tab-close-dash:f2:b"]').exists()).toBe(true);
    });

    it("closing one pinned tab unpins only that dashboard", async () => {
      serve([A, B]);
      await useHomeDashboard(gt).load("test-org", true);
      wrapper = createWrapper();
      wrapper.vm.activeHomeTab = "dash:f2:b";
      await flushPromises();
      await wrapper.find('[data-test="home-tab-close-dash:default:a"]').trigger("click");
      await flushPromises();
      expect(stored).toEqual([B]);
      expect(wrapper.find('[data-test="home-tab-dash:default:a"]').exists()).toBe(false);
      expect(wrapper.vm.activeHomeTab).toBe("dash:f2:b");
    });

    it("drops only the pin whose dashboard is gone", async () => {
      serve([A, B]);
      await useHomeDashboard(gt).load("test-org", true);
      wrapper = createWrapper();
      wrapper.vm.activeHomeTab = "dash:default:a";
      await flushPromises();
      wrapper.findComponent({ name: "PinnedDashboardTab" }).vm.$emit("unavailable", "a", "default");
      await flushPromises();
      expect(stored).toEqual([B]);
      expect(wrapper.find('[data-test="home-tab-dash:f2:b"]').exists()).toBe(true);
      expect(wrapper.vm.activeHomeTab).toBe("overview");
    });

    it("a viewer who may not save drops a deleted dashboard's pin for good, with no permission error", async () => {
      // An id no other test pins: once its unpin is refused, this session keeps it hidden.
      const gone = { dashboardId: "deleted", folderId: "default", label: "Deleted" };
      serve([gone, B]);
      (settingsService.setOrgSetting as any).mockRejectedValue({ response: { status: 403 } });
      await useHomeDashboard(gt).load("test-org", true);
      wrapper = createWrapper();
      wrapper.vm.activeHomeTab = "dash:default:deleted";
      await flushPromises();
      toastSpy.mockClear();

      wrapper
        .findComponent({ name: "PinnedDashboardTab" })
        .vm.$emit("unavailable", "deleted", "default");
      await flushPromises();

      expect(settingsService.setOrgSetting).toHaveBeenCalledWith(
        "test-org",
        "home_dashboards",
        [B],
        "ui",
        undefined,
        { silentForbidden: true },
      );
      expect(stored).toEqual([gone, B]);
      expect(wrapper.find('[data-test="home-tab-dash:default:deleted"]').exists()).toBe(false);
      expect(wrapper.vm.activeHomeTab).toBe("overview");
      expect(toastSpy).toHaveBeenCalledTimes(1);
      expect(toastSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringMatching(/permission/i) }),
      );

      await useHomeDashboard(gt).load("test-org", true);
      await flushPromises();
      expect(wrapper.find('[data-test="home-tab-dash:default:deleted"]').exists()).toBe(false);
    });

    it("checks a second pinned tab reported unavailable while the first is still being checked", async () => {
      serve([A, B]);
      await useHomeDashboard(gt).load("test-org", true);
      wrapper = createWrapper();
      wrapper.vm.activeHomeTab = "dash:default:a";
      await flushPromises();
      let release: () => void = () => {};
      const held = new Promise<void>((r) => (release = r));
      (settingsService.listSettings as any).mockImplementation(async () => {
        await held;
        return pinsAnswer(stored);
      });

      wrapper.findComponent({ name: "PinnedDashboardTab" }).vm.$emit("unavailable", "a", "default");
      wrapper.vm.activeHomeTab = "dash:f2:b";
      await flushPromises();
      wrapper.findComponent({ name: "PinnedDashboardTab" }).vm.$emit("unavailable", "b", "f2");
      release();
      await flushPromises();

      expect(stored).toEqual([A]);
      expect(wrapper.find('[data-test="home-tab-dash:f2:b"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="home-tab-dash:default:a"]').exists()).toBe(true);
    });

    it("opens a saved pinned tab, other than the first pin, in its pin's current folder", async () => {
      serve([A, { ...B, folderId: "moved" }]);
      await useHomeDashboard(gt).load("test-org", true);
      localStorage.setItem("o2_home_active_tab", "dash:f2:b");
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.activeHomeTab).toBe("dash:moved:b");
    });

    it("keeps a moved pin at its saved place in the tab order", async () => {
      serve([A, { ...B, folderId: "moved" }]);
      await useHomeDashboard(gt).load("test-org", true);
      localStorage.setItem(
        "o2_home_tab_order",
        JSON.stringify(["dash:f2:b", "overview", "usage", "dash:default:a"]),
      );
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.tabOrder.map((tab: any) => tab.id)).toEqual([
        "dash:moved:b",
        "overview",
        "usage",
        "dash:default:a",
      ]);
    });
  });
});
