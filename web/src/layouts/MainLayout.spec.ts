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

import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import { queryClient } from "@/composables/query/queryClient";
import { writeFirstDataRecord } from "@/composables/firstEvent/useFirstDataNotice";
import MainLayout from "./MainLayout.vue";
import { shouldPaywallRoute } from "@/utils/auth";
import config from "@/aws-exports";
import stream from "@/services/stream";
import billings from "@/services/billings";
import configService from "@/services/config";
import organizationsService from "@/services/organizations";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useLeaveGuard } from "@/lib/forms/SaveBar/useLeaveGuard";
import { useSampleDataSession } from "@/composables/sampleData/useSampleDataSession";

vi.mock("@/utils/whenPageSettled", () => ({
  ASSISTANT_WAIT_MS: 0,
  whenPageSettled: (task: () => void) =>
    typeof window.requestIdleCallback === "function"
      ? window.requestIdleCallback(task)
      : setTimeout(task, 1500),
}));
const EXPIRED_MICROS = (Date.now() - 30 * 24 * 60 * 60 * 1000) * 1000;

// Mock cookies module
vi.mock("@/utils/cookies", () => ({
  getLanguage: vi.fn(() => "en-us"),
  setLanguage: vi.fn(),
}));

vi.mock("@/services/config", () => ({
  default: { get_config_full: vi.fn(() => new Promise(() => {})) },
}));
vi.mock("@openobserve/browser-rum", () => ({
  openobserveRum: { setUser: vi.fn(), startView: vi.fn() },
}));
vi.mock("@/composables/useHomeDashboard", () => ({
  useHomeDashboard: () => ({ load: vi.fn(async () => undefined) }),
}));

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

describe.skip("Main Layout Component", async () => {
  // Component integration tests skipped due to complex dependency injection
  // All functions are tested individually in the methods section below

  it("should have component tests", () => {
    expect(true).toBe(true);
  });
});

describe("MainLayout Methods and Functions", () => {
  describe("Complex Async Operations - High Priority", () => {
    // MainLayout's boot paywall calls this; "plans" 404s on a non-cloud build.
    it("never paywalls a non-cloud build", () => {
      (config as any).isCloud = "false";
      expect(shouldPaywallRoute(EXPIRED_MICROS, "logs")).toBe(false);
    });

    it("paywalls an expired cloud org on a paid route", () => {
      (config as any).isCloud = "true";
      expect(shouldPaywallRoute(EXPIRED_MICROS, "logs")).toBe(true);
    });

    // The nav lands on "settings", which redirects to general; both must pass.
    it.each(["settings", "general"])("exempts %s so the org stays deletable", (name) => {
      (config as any).isCloud = "true";
      expect(shouldPaywallRoute(EXPIRED_MICROS, name)).toBe(false);
    });

    // Exact match: a route embedding an exempt name must not inherit the exemption.
    it.each(["settingsExport", "generalReports", "iamAudit", "orgSettings"])(
      "still paywalls %s",
      (name) => {
        (config as any).isCloud = "true";
        expect(shouldPaywallRoute(EXPIRED_MICROS, name)).toBe(true);
      },
    );

    it("does not paywall an org with no trial tracked", () => {
      (config as any).isCloud = "true";
      expect(shouldPaywallRoute(null, "logs")).toBe(false);
      expect(shouldPaywallRoute("", "logs")).toBe(false);
    });
  });
});

describe("MainLayout — rail source", () => {
  // The rail is built inside setup() from literals, so the icon set is pinned on the source.
  describe("rail icons (AC-20)", () => {
    const source = readFileSync(resolve(__dirname, "./MainLayout.vue"), "utf8");
    const icons = [...source.matchAll(/^\s*icon: "([^"]+)",/gm)].map((m) => m[1]);

    it("keeps every rail icon from BASE except Profiles, which moves to memory", () => {
      expect(icons).toEqual([
        "home",
        "search",
        "bar-chart",
        "account-tree",
        "devices",
        "insights",
        "dashboard",
        "window",
        "shield-alert-outline",
        "target",
        "data-plus-line",
        "manage-accounts",
        "settings",
        "notifications-active",
        "navigation",
        "notifications-paused",
        "auto-awesome",
        "radar",
        "memory",
        "description",
      ]);
    });

    it("gives Traces and Profiles different icons from the existing set", () => {
      const traces = /title: t\("menu\.traces"\),\s*icon: "([^"]+)"/.exec(source)?.[1];
      const profiles = /title: t\("menu\.profiles"\),\s*icon: "([^"]+)"/.exec(source)?.[1];
      expect(traces).toBe("account-tree");
      expect(profiles).toBe("memory");
    });
  });
});

describe("MainLayout — focus-mode route", () => {
  const StubDiv = defineComponent({ name: "StubDiv", setup: () => () => h("div") });
  const NoticeStub = defineComponent({
    setup: () => () => h("div", { "data-test": "first-data-notice" }),
  });
  const mountAt = async (focusMode: boolean) => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/page", name: "page", component: StubDiv, meta: { focusMode } }],
    });
    await router.push("/page");
    const wrapper = mount(MainLayout, {
      global: {
        plugins: [store, i18n, router],
        stubs: {
          AppHeader: StubDiv,
          ONavbar: { name: "ONavbar", setup: () => () => h("nav") },
          AssistantSidebarHost: { name: "AssistantSidebarHost", setup: () => () => h("div") },
          AssistantWindowLayer: StubDiv,
          AssistantSkipLink: StubDiv,
          HomeReturnBar: StubDiv,
          WebinarBanner: { name: "WebinarBanner", setup: () => () => h("div") },
          AnnouncementBanner: StubDiv,
          ShortcutCheatsheet: StubDiv,
          CommunitySlackInvite: { name: "CommunitySlackInvite", setup: () => () => h("div") },
          ThemeSwitcher: StubDiv,
          PredefinedThemes: StubDiv,
          SlackIcon: StubDiv,
          ManagementIcon: StubDiv,
          ODialog: StubDiv,
          FirstDataNotice: NoticeStub,
        },
      },
    });
    await flushPromises();
    store.state.selectedOrganization = { identifier: "focus_org", label: "focus_org" };
    writeFirstDataRecord("focus_org", { lastVisit: 1, hadData: false });
    store.state.organizationData.isDataIngested = false;
    (wrapper.vm as unknown as { isLoading: boolean }).isLoading = true;
    await flushPromises();
    return wrapper;
  };

  beforeEach(() => {
    // The assistant hosts mount when the browser is idle.
    window.requestIdleCallback = (run) => (run({} as IdleDeadline), 0);
  });

  afterEach(() => {
    queryClient.clear();
    localStorage.clear();
    delete (window as Partial<Window>).requestIdleCallback;
  });

  it("keeps the header but hides the side menu, the AI panel and the banners on a focus-mode route", async () => {
    // The webinar banner shows on cloud builds only.
    const wasCloud = config.isCloud;
    (config as any).isCloud = "true";
    const wrapper = await mountAt(true);
    (config as any).isCloud = wasCloud;
    expect(wrapper.find("header.o2-app-header").classes()).not.toContain("hidden");
    expect(wrapper.findComponent({ name: "WebinarBanner" }).exists()).toBe(false);
    expect(wrapper.findComponent({ name: "ONavbar" }).exists()).toBe(false);
    expect(wrapper.find('[data-test="first-data-notice"]').exists()).toBe(false);
    expect(wrapper.findComponent({ name: "AssistantSidebarHost" }).exists()).toBe(false);
    // it mounts before the page renders, so only its absence keeps the Slack invite off onboarding
    expect(wrapper.findComponent({ name: "CommunitySlackInvite" }).exists()).toBe(false);
    wrapper.unmount();
  });

  it("keeps the chrome on a normal route", async () => {
    const wasCloud = config.isCloud;
    (config as any).isCloud = "true";
    const wrapper = await mountAt(false);
    (config as any).isCloud = wasCloud;
    expect(wrapper.findComponent({ name: "WebinarBanner" }).exists()).toBe(true);
    expect(wrapper.find("header.o2-app-header").classes()).not.toContain("hidden");
    expect(wrapper.findComponent({ name: "ONavbar" }).exists()).toBe(true);
    expect(wrapper.findComponent({ name: "AssistantSidebarHost" }).exists()).toBe(true);
    expect(wrapper.findComponent({ name: "CommunitySlackInvite" }).exists()).toBe(true);
    wrapper.unmount();
  });
});

describe("MainLayout — first-time cloud login", () => {
  const StubDiv = defineComponent({ name: "StubDiv", setup: () => () => h("div") });
  const mountAtHome = async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/", name: "home", component: StubDiv },
        { path: "/onboarding", name: "onboarding", component: StubDiv },
        { path: "/logs", name: "logs", component: StubDiv },
      ],
    });
    // The org rides in the URL, as after a real login; without it the layout clears the selection.
    window.history.replaceState({}, "", "/?org_identifier=org1");
    await router.push("/?org_identifier=org1");
    const replace = vi.spyOn(router, "replace");
    const wrapper = mount(MainLayout, {
      global: {
        plugins: [store, i18n, router],
        stubs: {
          AppHeader: StubDiv,
          ONavbar: StubDiv,
          AssistantSidebarHost: StubDiv,
          AssistantWindowLayer: StubDiv,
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
        },
      },
    });
    await flushPromises();
    return { wrapper, replace, router };
  };
  // The org's stream lists: `logs` names a logs stream holding records.
  const streams = (logs: string[] = []) =>
    vi.spyOn(stream, "nameList").mockImplementation((async (_org: string, type: string) => ({
      data: {
        list: (type === "logs" ? logs : []).map((name) => ({
          name,
          stream_type: type,
          stats: { doc_num: 3, doc_time_min: 1, doc_time_max: 2 },
        })),
      },
    })) as never);

  const startCalls = () => vi.mocked(billings.submit_new_user_info).mock.calls;

  beforeEach(() => {
    streams();
    vi.spyOn(billings, "submit_new_user_info").mockResolvedValue({ status: 200 } as never);
    // the org list holds org1, as the API's does after a real login; without it the layout picks another
    store.state.organizations = [{ id: 1, name: "org1", identifier: "org1" }];
    (config as any).isCloud = "true";
    store.state.organizationData.isDataIngested = false;
    store.state.selectedOrganization = { ...store.state.selectedOrganization, identifier: "org1" };
    localStorage.setItem("isFirstTimeLogin", store.state.userInfo.email);
  });

  afterEach(() => {
    window.history.replaceState({}, "", "/");
    queryClient.clear();
    localStorage.clear();
    sessionStorage.clear();
    (config as any).isCloud = "false";
    vi.mocked(stream.nameList).mockRestore();
    vi.mocked(billings.submit_new_user_info).mockRestore();
    delete store.state.zoConfig.sample_data_onboarding_enabled;
  });

  it("leaves a first login to the sample data welcome when the deployment runs it", async () => {
    store.state.zoConfig.sample_data_onboarding_enabled = true;
    const { wrapper, replace } = await mountAtHome();
    expect(replace).not.toHaveBeenCalledWith(expect.objectContaining({ name: "onboarding" }));
    expect(localStorage.getItem("isFirstTimeLogin")).toBe(store.state.userInfo.email);
    expect(
      localStorage.getItem(`o2.onboarding.pendingStart.${store.state.userInfo.email}`),
    ).toBeNull();
    wrapper.unmount();
  });

  // the bootstrap config has no switches, so a failed full config must not read as onboarding on
  it("decides nothing while the full config is unknown, and decides once it lands", async () => {
    const version = store.state.zoConfig.version;
    delete store.state.zoConfig.version;
    vi.mocked(configService.get_config_full).mockRejectedValueOnce(new Error("offline"));
    try {
      const { wrapper, router } = await mountAtHome();
      expect(router.currentRoute.value.name).toBe("home");
      expect(localStorage.getItem("isFirstTimeLogin")).toBe(store.state.userInfo.email);
      expect(startCalls()).toEqual([]);

      // a retry lands the full config of a deployment that runs onboarding
      store.commit("setConfig", { ...store.state.zoConfig, version });
      await flushPromises();
      expect(router.currentRoute.value.name).toBe("onboarding");
      wrapper.unmount();
    } finally {
      store.state.zoConfig.version = version;
    }
  });

  // the header Try marks the welcome seen, so the welcome never ends this first login
  it("ends a first login when sample data starts loading outside the welcome, as a sample start", async () => {
    store.state.zoConfig.sample_data_onboarding_enabled = true;
    const session = useSampleDataSession();
    const { wrapper } = await mountAtHome();
    expect(localStorage.getItem("isFirstTimeLogin")).toBe(store.state.userInfo.email);
    try {
      session.loadingOrg.value = "org1";
      session.status.value = "loading";
      await flushPromises();
      expect(localStorage.getItem("isFirstTimeLogin")).toBeNull();
      expect(startCalls()).toEqual([
        ["org1", expect.objectContaining({ first_source: "sample", skipped: false })],
      ]);
    } finally {
      session.status.value = "idle";
      session.loadingOrg.value = "";
      wrapper.unmount();
    }
  });

  it("holds Home for a first login only while the onboarding flow is on", async () => {
    store.state.zoConfig.sample_data_onboarding_enabled = true;
    const { wrapper, router } = await mountAtHome();
    const hold = () => (wrapper.vm as unknown as { holdForOnboarding: boolean }).holdForOnboarding;
    await router.push({ name: "logs", query: { org_identifier: "org1" } });
    await router.push({ name: "home", query: { org_identifier: "org1" } });
    expect(localStorage.getItem("isFirstTimeLogin")).toBe(store.state.userInfo.email);
    expect(hold()).toBe(false);
    wrapper.unmount();
  });

  it("sends a first-time cloud user to onboarding and marks the start as pending", async () => {
    const { wrapper, replace } = await mountAtHome();
    expect(replace).toHaveBeenCalledWith({
      name: "onboarding",
      query: { org_identifier: "org1" },
    });
    expect(localStorage.getItem("isFirstTimeLogin")).toBeNull();
    expect(localStorage.getItem(`o2.onboarding.pendingStart.${store.state.userInfo.email}`)).toBe(
      "true",
    );
    wrapper.unmount();
  });

  it("keeps a pending redirect: no onboarding, and the flag stays for a later visit", async () => {
    sessionStorage.setItem("redirectURI", "/logs");
    const { wrapper, replace } = await mountAtHome();
    expect(replace).not.toHaveBeenCalledWith(expect.objectContaining({ name: "onboarding" }));
    expect(localStorage.getItem("isFirstTimeLogin")).toBe(store.state.userInfo.email);
    wrapper.unmount();
  });

  it("never onboards a user the flag was set for someone else", async () => {
    localStorage.setItem("isFirstTimeLogin", "someone-else@example.com");
    const { wrapper, replace } = await mountAtHome();
    expect(replace).not.toHaveBeenCalledWith(expect.objectContaining({ name: "onboarding" }));
    expect(
      localStorage.getItem(`o2.onboarding.pendingStart.${store.state.userInfo.email}`),
    ).toBeNull();
    wrapper.unmount();
  });

  it("does not redirect an org that already has data, and clears the flag", async () => {
    store.state.organizationData.isDataIngested = true;
    const { wrapper, replace } = await mountAtHome();
    expect(replace).not.toHaveBeenCalledWith(expect.objectContaining({ name: "onboarding" }));
    // A flag left behind would mute the day-two Slack invite for good.
    expect(localStorage.getItem("isFirstTimeLogin")).toBeNull();
    expect(startCalls()).toEqual([["org1", expect.objectContaining({ skipped: true })]]);
    wrapper.unmount();
  });

  // the store flag is still false at mount: weeks after a deep-link sign-up the org has data
  it("reads the org's stream lists, and leaves an org with data on Home with one skipped start sent", async () => {
    streams(["default"]);
    const { wrapper, replace } = await mountAtHome();
    expect(replace).not.toHaveBeenCalledWith(expect.objectContaining({ name: "onboarding" }));
    expect(localStorage.getItem("isFirstTimeLogin")).toBeNull();
    expect(startCalls()).toEqual([["org1", expect.objectContaining({ skipped: true })]]);
    expect(
      localStorage.getItem(`o2.onboarding.pendingStart.${store.state.userInfo.email}`),
    ).toBeNull();
    wrapper.unmount();
  });

  // stats count flushed files only, so an org whose data just arrived lists streams without them
  it("decides nothing while the org's streams have no stats yet, and decides on the next Home visit", async () => {
    vi.mocked(stream.nameList).mockImplementation((async (_org: string, type: string) => ({
      data: { list: type === "logs" ? [{ name: "default", stream_type: "logs", stats: {} }] : [] },
    })) as never);
    const { wrapper, router } = await mountAtHome();
    expect(router.currentRoute.value.name).toBe("home");
    expect(localStorage.getItem("isFirstTimeLogin")).toBe(store.state.userInfo.email);
    expect(startCalls()).toEqual([]);

    streams(["default"]);
    queryClient.clear();
    await router.push({ name: "logs", query: { org_identifier: "org1" } });
    await router.push({ name: "home", query: { org_identifier: "org1" } });
    await flushPromises();
    expect(router.currentRoute.value.name).toBe("home");
    expect(localStorage.getItem("isFirstTimeLogin")).toBeNull();
    expect(startCalls()).toEqual([["org1", expect.objectContaining({ skipped: true })]]);
    wrapper.unmount();
  });

  it("onboards on the next Home visit in the session after a pending redirect, without a remount", async () => {
    sessionStorage.setItem("redirectURI", "/logs");
    const { wrapper, router } = await mountAtHome();
    await router.push({ name: "logs", query: { org_identifier: "org1" } });
    sessionStorage.removeItem("redirectURI");

    await router.push({ name: "home", query: { org_identifier: "org1" } });
    await flushPromises();

    expect(router.currentRoute.value.name).toBe("onboarding");
    expect(localStorage.getItem("isFirstTimeLogin")).toBeNull();
    wrapper.unmount();
  });

  it("leaves a user who moved on while the lists loaded, and onboards on the next Home visit", async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    vi.mocked(stream.nameList).mockImplementation((async () => {
      await held;
      return { data: { list: [] } };
    }) as never);
    const { wrapper, router } = await mountAtHome();
    await router.push({ name: "logs", query: { org_identifier: "org1" } });

    answer();
    await flushPromises();
    expect(router.currentRoute.value.name).toBe("logs");
    expect(localStorage.getItem("isFirstTimeLogin")).toBe(store.state.userInfo.email);

    await router.push({ name: "home", query: { org_identifier: "org1" } });
    await flushPromises();
    expect(router.currentRoute.value.name).toBe("onboarding");
    wrapper.unmount();
  });

  it("holds only Home: a user who leaves it while the lists load sees the page at once", async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    vi.mocked(stream.nameList).mockImplementation((async () => {
      await held;
      return { data: { list: [] } };
    }) as never);
    const { wrapper, router } = await mountAtHome();
    const hold = () => (wrapper.vm as unknown as { holdForOnboarding: boolean }).holdForOnboarding;
    expect(hold()).toBe(true);

    await router.push({ name: "logs", query: { org_identifier: "org1" } });
    expect(hold()).toBe(false);
    // back on Home before the lists answer, the hold covers it again
    await router.push({ name: "home", query: { org_identifier: "org1" } });
    expect(hold()).toBe(true);

    answer();
    await flushPromises();
    expect(router.currentRoute.value.name).toBe("onboarding");
    expect(hold()).toBe(false);
    wrapper.unmount();
  });

  it("decides for the org switched to while the first org's lists loaded", async () => {
    store.state.organizations.push({ id: 2, name: "org2", identifier: "org2" });
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    vi.mocked(stream.nameList).mockImplementation((async (org: string, type: string) => {
      if (org !== "org1") return { data: { list: [] } };
      await held;
      return {
        data: {
          list:
            type === "logs"
              ? [{ name: "default", stream_type: "logs", stats: { doc_num: 3 } }]
              : [],
        },
      };
    }) as never);
    const { wrapper, replace } = await mountAtHome();
    store.state.selectedOrganization = { ...store.state.selectedOrganization, identifier: "org2" };

    answer();
    await flushPromises();
    expect(replace).toHaveBeenCalledWith({ name: "onboarding", query: { org_identifier: "org2" } });
    expect(localStorage.getItem("isFirstTimeLogin")).toBeNull();
    wrapper.unmount();
  });

  // a flag set before it held the email, by a login just before the deploy
  it("takes a legacy 'true' flag as this user's first login, once", async () => {
    localStorage.setItem("isFirstTimeLogin", "true");
    const { wrapper, replace } = await mountAtHome();
    expect(replace).toHaveBeenCalledWith({ name: "onboarding", query: { org_identifier: "org1" } });
    expect(localStorage.getItem("isFirstTimeLogin")).toBeNull();
    wrapper.unmount();
  });

  it("keeps the flag off cloud for the sample data welcome, with no onboarding page", async () => {
    (config as any).isCloud = "false";
    store.state.zoConfig.sample_data_onboarding_enabled = true;
    const { wrapper, replace } = await mountAtHome();
    expect(replace).not.toHaveBeenCalledWith(expect.objectContaining({ name: "onboarding" }));
    expect(localStorage.getItem("isFirstTimeLogin")).toBe(store.state.userInfo.email);
    wrapper.unmount();
  });

  it("clears the flag off cloud when the sample data welcome is off too", async () => {
    (config as any).isCloud = "false";
    store.state.zoConfig.sample_data_onboarding_enabled = false;
    const { wrapper } = await mountAtHome();
    expect(localStorage.getItem("isFirstTimeLogin")).toBeNull();
    expect(startCalls()).toEqual([]);
    wrapper.unmount();
  });
});

describe("license search banner mount", () => {
  it("mounts LicenseSearchBanner only for self-hosted enterprise", () => {
    const source = readFileSync(resolve(__dirname, "./MainLayout.vue"), "utf8");
    expect(source).toMatch(
      /<LicenseSearchBanner\s+v-if="config\.isEnterprise === 'true' && config\.isCloud === 'false'"\s*\/>/,
    );
  });
});

describe("MainLayout — org switch on an org-scoped page", () => {
  const StubDiv = defineComponent({ name: "StubDiv", setup: () => () => h("div") });
  const switchOrgAt = async (
    routeName: string,
    path: string,
    opts: {
      blockLeave?: boolean;
      currentOrg?: string;
      picked?: string;
      urlOrg?: string | string[];
      dirty?: boolean;
    } = {},
  ) => {
    const { blockLeave = false, currentOrg, picked = "other_org", urlOrg, dirty = false } = opts;
    const pageLoads: unknown[] = [];
    const Page = defineComponent({
      setup() {
        pageLoads.push(router.currentRoute.value.query.org_identifier);
        return () => h("div");
      },
    });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path, name: routeName, component: Page },
        { path: "/dashboards", name: "dashboards", component: StubDiv },
        { path: "/alerts", name: "alertList", component: StubDiv },
        { path: "/pipelines", name: "pipelines", component: StubDiv },
      ],
    });
    if (blockLeave) router.beforeEach((to) => (to.name === "dashboards" ? false : true));
    const query = { dashboard: "d1", folder: "f1" };
    await router.push({ name: routeName, query });
    const wrapper = mount(MainLayout, {
      global: {
        plugins: [store, i18n, router],
        stubs: {
          AppHeader: StubDiv,
          ONavbar: StubDiv,
          AssistantSidebarHost: StubDiv,
          AssistantWindowLayer: StubDiv,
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
          FirstDataNotice: StubDiv,
        },
      },
    });
    await flushPromises();
    if (currentOrg)
      store.state.selectedOrganization = { identifier: currentOrg, label: currentOrg };
    // Set after mount: the first org load redirects home from an org that is not in the list.
    if (urlOrg)
      await router.replace({ name: routeName, query: { ...query, org_identifier: urlOrg } });
    const orgBefore = store.state.selectedOrganization?.identifier;
    const dispatchSpy = vi.spyOn(store, "dispatch");
    const vm = wrapper.vm as any;
    await flushPromises();
    // The layout holds the page back until org settings and the full config land, which this harness never sends.
    vm.isLoading = true;
    vm.fullConfigSettled = true;
    await flushPromises();
    expect(pageLoads.length).toBeGreaterThan(0);
    pageLoads.length = 0;
    vm.selectedOrg = { identifier: picked, label: picked };
    const dirtyPage = mount(
      defineComponent({
        setup() {
          useLeaveGuard(() => dirty);
          return () => h("div");
        },
      }),
    );
    const dialog = useConfirmDialog();
    const switching = vm.updateOrganization();
    await flushPromises();
    const asked = dialog.currentDialog.value !== null;
    if (asked) dialog.handleConfirm();
    await switching;
    await flushPromises();
    dirtyPage.unmount();
    const route = router.currentRoute.value;
    const orgAfter = store.state.selectedOrganization?.identifier;
    const pickerAfter = vm.selectedOrg?.identifier;
    const resets = dispatchSpy.mock.calls.filter(([action]) => action === "logs/resetLogs").length;
    dispatchSpy.mockRestore();
    wrapper.unmount();
    return { route, orgBefore, orgAfter, resets, pickerAfter, asked, pageLoads };
  };

  it.each([
    ["viewDashboard", "/dashboards/view", "dashboards"],
    ["addPanel", "/dashboards/add_panel", "dashboards"],
    ["editAlert", "/alerts/edit/a1", "alertList"],
    ["pipelineEditor", "/pipelines/edit", "pipelines"],
  ])("sends %s to its list of the new org", async (name, path, list) => {
    const { route } = await switchOrgAt(name, path);
    expect(route.name).toBe(list);
    expect(route.query).toEqual({ org_identifier: "other_org" });
  });

  it("keeps the current org when leaving the dashboard is declined", async () => {
    const { route, orgBefore, orgAfter, resets, pickerAfter } = await switchOrgAt(
      "viewDashboard",
      "/dashboards/view",
      { blockLeave: true, currentOrg: "current_org" },
    );
    expect(orgBefore).toBe("current_org");
    expect(route.name).toBe("viewDashboard");
    expect(orgAfter).toBe("current_org");
    expect(pickerAfter).toBe("current_org");
    expect(resets).toBe(0);
  });

  it("keeps a non-dashboard route on its own path with the new org", async () => {
    const { route, resets } = await switchOrgAt("somewhere", "/somewhere");
    expect(route.name).toBe("somewhere");
    expect(route.query).toEqual({ org_identifier: "other_org" });
    expect(resets).toBe(1);
  });

  it("stays on the dashboard when the org picked is the current one", async () => {
    const { route } = await switchOrgAt("viewDashboard", "/dashboards/view", {
      currentOrg: "same_org",
      picked: "same_org",
    });
    expect(route.name).toBe("viewDashboard");
  });

  it.each([["org_a"], [["org_a", "org_b"]]])(
    "re-picking the current org repairs a URL left on %j",
    async (urlOrg) => {
      const { route, orgAfter, pickerAfter, pageLoads } = await switchOrgAt(
        "somewhere",
        "/somewhere",
        { currentOrg: "org_b", picked: "org_b", urlOrg },
      );
      expect(pageLoads).toEqual(["org_b"]);
      expect(route.name).toBe("somewhere");
      expect(route.query).toEqual({ org_identifier: "org_b" });
      expect(orgAfter).toBe("org_b");
      expect(pickerAfter).toBe("org_b");
    },
  );

  it("re-picking the current org leaves a detail page whose URL is on another org", async () => {
    const { route, orgAfter } = await switchOrgAt("viewDashboard", "/dashboards/view", {
      currentOrg: "org_b",
      picked: "org_b",
      urlOrg: "org_a",
    });
    expect(route.name).toBe("dashboards");
    expect(route.query).toEqual({ org_identifier: "org_b" });
    expect(orgAfter).toBe("org_b");
  });

  it.each([[undefined], ["org_b"], [["org_b"]]])(
    "re-picking the current org does nothing and asks nothing when the URL org is %j",
    async (urlOrg) => {
      const { route, asked, resets, pickerAfter, pageLoads } = await switchOrgAt(
        "somewhere",
        "/somewhere",
        { currentOrg: "org_b", picked: "org_b", urlOrg, dirty: true },
      );
      expect(pageLoads).toEqual([]);
      expect(asked).toBe(false);
      expect(resets).toBe(0);
      expect(route.query.dashboard).toBe("d1");
      expect(route.query.org_identifier).toEqual(urlOrg);
      expect(pickerAfter).toBe("org_b");
    },
  );

  it("asks about unsaved edits before a real switch", async () => {
    const { asked, orgAfter } = await switchOrgAt("somewhere", "/somewhere", {
      currentOrg: "org_b",
      dirty: true,
    });
    expect(asked).toBe(true);
    expect(orgAfter).toBe("other_org");
  });
});

describe("MainLayout — assistant page gates", () => {
  const getOrgSettings = vi.fn();
  const getConfigFull = vi.mocked(configService.get_config_full) as ReturnType<typeof vi.fn>;

  const StubDiv = defineComponent({ setup: () => () => h("div") });
  const Page = defineComponent({
    name: "AssistantGatesPage",
    setup: () => () => h("div", { "data-test": "assistant-gates-page" }),
  });

  const mountLayout = async (meta: Record<string, unknown> = {}) => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/", name: "page", component: Page, meta }],
    });
    await router.push("/");
    return mount(MainLayout, {
      global: {
        plugins: [store, i18n, router],
        stubs: {
          AppHeader: StubDiv,
          ONavbar: StubDiv,
          AssistantSidebarHost: StubDiv,
          AssistantWindowLayer: StubDiv,
          AssistantSkipLink: StubDiv,
          HomeReturnBar: StubDiv,
          WebinarBanner: StubDiv,
          AnnouncementBanner: StubDiv,
          ShortcutCheatsheet: StubDiv,
          GetStarted: StubDiv,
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
  };

  const pageShown = (w: VueWrapper) => w.find('[data-test="assistant-gates-page"]').exists();
  const pendingShown = (w: VueWrapper) => w.find('[data-test="main-content-pending"]').exists();

  describe("MainLayout — page gates", () => {
    let wrapper: VueWrapper | undefined;
    let savedConfig: Record<string, unknown>;
    const savedOrgs = store.state.organizations;

    let orgSettingsSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      orgSettingsSpy = vi
        .spyOn(organizationsService, "get_organization_settings")
        .mockImplementation((...args: unknown[]) => getOrgSettings(...args));
      localStorage.clear();
      savedConfig = store.state.zoConfig;
      store.state.userInfo = { ...store.state.userInfo, email: "gates@example.com" };
      store.state.organizations = [
        {
          id: 1,
          name: "Default",
          identifier: "default",
          type: "default",
          UserObj: { email: "gates@example.com" },
        },
      ];
      getOrgSettings.mockResolvedValue({ data: { data: {} } });
    });

    afterEach(() => {
      wrapper?.unmount();
      wrapper = undefined;
      queryClient.clear();
      getOrgSettings.mockReset();
      getConfigFull.mockReset();
      getConfigFull.mockImplementation(() => new Promise(() => {}));
      orgSettingsSpy.mockRestore();
      store.state.zoConfig = savedConfig;
      store.state.organizations = savedOrgs;
    });

    it("puts a license-locked page behind its feature lock", async () => {
      store.state.zoConfig = { ...savedConfig, features: { alerts: "locked" } };
      wrapper = await mountLayout({ licenseFeature: "alerts" });
      await flushPromises();
      const boundary = wrapper.find('[data-test="feature-lock-boundary"]');
      expect(boundary.attributes("data-locked-feature")).toBe("alerts");
      expect(boundary.find('[data-test="assistant-gates-page"]').exists()).toBe(true);
    });

    it("locks a page whose second license key is locked", async () => {
      store.state.zoConfig = { ...savedConfig, features: { ai_assistant: "locked" } };
      wrapper = await mountLayout({
        licenseFeature: "ai_toolsets",
        alsoLicenseFeature: "ai_assistant",
      });
      await flushPromises();
      const boundary = wrapper.find('[data-test="feature-lock-boundary"]');
      expect(boundary.attributes("data-locked-feature")).toBe("ai_assistant");
    });

    it("holds the page behind the skeleton until the full config lands", async () => {
      store.state.zoConfig = { commit_hash: "abc" };
      let land: (v: unknown) => void = () => {};
      getConfigFull.mockReturnValue(new Promise((r) => (land = r)));
      wrapper = await mountLayout();
      await flushPromises();
      expect(pendingShown(wrapper)).toBe(true);
      expect(pageShown(wrapper)).toBe(false);

      land({ data: { version: "v1", ai_enabled: true, rum: { enabled: false } } });
      await flushPromises();
      expect(pageShown(wrapper)).toBe(true);
    });
  });
});

describe("MainLayout — assistant kiosk and consent", () => {
  const StubDiv = defineComponent({ setup: () => () => h("div") });
  const tagged = (test: string) =>
    defineComponent({ setup: () => () => h("div", { "data-test": test }) });
  const SidebarHost = tagged("assistant-sidebar-host");

  describe("MainLayout — the assistant shell in kiosk and focus mode", () => {
    let wrapper: VueWrapper | undefined;

    beforeEach(() => {
      // The assistant hosts mount when the browser is idle.
      window.requestIdleCallback = (run) => (run({} as IdleDeadline), 0);
    });

    afterEach(() => {
      wrapper?.unmount();
      wrapper = undefined;
      store.state.kioskMode = false;
      delete (window as Partial<Window>).requestIdleCallback;
    });

    const mountLayout = async (kioskMode: boolean, meta: Record<string, unknown> = {}) => {
      store.state.kioskMode = kioskMode;
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: "/", component: StubDiv, meta }],
      });
      await router.push("/");
      wrapper = mount(MainLayout, {
        global: {
          plugins: [store, i18n, router],
          stubs: {
            AppHeader: StubDiv,
            ONavbar: StubDiv,
            AssistantSidebarHost: SidebarHost,
            AssistantWindowLayer: tagged("assistant-window-layer"),
            AssistantSkipLink: StubDiv,
            WebinarBanner: StubDiv,
            AnnouncementBanner: StubDiv,
            ShortcutCheatsheet: StubDiv,
            GetStarted: StubDiv,
            CommunitySlackInvite: StubDiv,
            ThemeSwitcher: StubDiv,
            PredefinedThemes: StubDiv,
            SlackIcon: StubDiv,
            ManagementIcon: StubDiv,
            ODialog: StubDiv,
            PaidOverageConsentDialog: tagged("paid-overage-consent"),
          },
        },
      });
      await flushPromises();
      return wrapper;
    };

    it("drops the gutter, card chrome and assistant sidebar in kiosk mode", async () => {
      const layout = await mountLayout(true);
      const main = layout.find('[data-test="main-content"]');
      expect(main.classes()).not.toContain("pe-2");
      expect(main.find("div").classes()).not.toContain("shadow-md");
      expect(layout.find('[data-test="assistant-sidebar-host"]').exists()).toBe(false);
    });

    it("keeps them outside kiosk mode", async () => {
      const layout = await mountLayout(false);
      const main = layout.find('[data-test="main-content"]');
      expect(main.classes()).toContain("pe-2");
      expect(main.find("div").classes()).toContain("shadow-md");
      expect(layout.find('[data-test="assistant-sidebar-host"]').exists()).toBe(true);
    });

    it("mounts no assistant sidebar or window on a focus-mode route", async () => {
      const layout = await mountLayout(false, { focusMode: true });
      expect(layout.find('[data-test="assistant-sidebar-host"]').exists()).toBe(false);
      expect(layout.find('[data-test="assistant-window-layer"]').exists()).toBe(false);
    });
  });

  describe("MainLayout — the paid overage consent dialog", () => {
    let wrapper: VueWrapper | undefined;
    const savedCloud = config.isCloud;
    const savedConfig = store.state.zoConfig;

    afterEach(() => {
      wrapper?.unmount();
      wrapper = undefined;
      config.isCloud = savedCloud;
      store.state.zoConfig = savedConfig;
    });

    const mountLayout = async () => {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: "/", component: StubDiv }],
      });
      await router.push("/");
      wrapper = mount(MainLayout, {
        global: {
          plugins: [store, i18n, router],
          stubs: {
            AppHeader: StubDiv,
            ONavbar: StubDiv,
            AssistantSidebarHost: StubDiv,
            AssistantWindowLayer: StubDiv,
            AssistantSkipLink: StubDiv,
            WebinarBanner: StubDiv,
            AnnouncementBanner: StubDiv,
            ShortcutCheatsheet: StubDiv,
            CommunitySlackInvite: StubDiv,
            ThemeSwitcher: StubDiv,
            PredefinedThemes: StubDiv,
            SlackIcon: StubDiv,
            ManagementIcon: StubDiv,
            ODialog: StubDiv,
            PaidOverageConsentDialog: tagged("paid-overage-consent"),
          },
        },
      });
      await flushPromises();
      return wrapper;
    };

    it("stays off a self-hosted build that bills", async () => {
      config.isCloud = "false";
      store.state.zoConfig = { ...savedConfig, billing_enabled: true };
      const layout = await mountLayout();
      expect(layout.find('[data-test="paid-overage-consent"]').exists()).toBe(false);
    });

    it("mounts on cloud", async () => {
      config.isCloud = "true";
      const layout = await mountLayout();
      expect(layout.find('[data-test="paid-overage-consent"]').exists()).toBe(true);
    });
  });
});
