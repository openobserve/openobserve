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

import { mount } from "@vue/test-utils";
import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import SettingsIndex from "./index.vue";
import type { SectionHubGroup } from "@/components/common/SectionHub.vue";
import i18n from "@/locales";
import { createRouter, createWebHistory } from "vue-router";
import buildFlags from "@/aws-exports";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import {
  fullConfigLoad,
  markFullConfigFailed,
  markFullConfigLoaded,
} from "@/composables/useFullConfigLoad";

// Mock external dependencies
vi.mock("@/aws-exports", () => ({
  default: {
    isEnterprise: "true",
    isCloud: "true",
  },
}));

const mockIsMetaOrg = vi.hoisted(() => ({ value: true }));

vi.mock("@/composables/useIsMetaOrg", () => ({
  default: () => ({
    isMetaOrg: mockIsMetaOrg,
  }),
}));

vi.mock("@/utils/zincutils", () => ({
  getImageURL: vi.fn((path) => `mocked-${path}`),
}));

// Mock Vuex store
const mockStore = {
  state: {
    theme: "light",
    selectedOrganization: {
      identifier: "test-org",
    },
    organizationData: {
      organizationSettings: {
        org_storage_enabled: false,
      },
    },
    zoConfig: {
      service_streams_enabled: true,
    } as Record<string, boolean>,
  },
};

// Create a real router instance for proper injection
const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/", name: "settings", component: SettingsIndex },
    { path: "/nodes", name: "nodes", component: SettingsIndex },
    { path: "/general", name: "general", component: SettingsIndex },
    { path: "/synthetics-locations", name: "syntheticsLocations", component: SettingsIndex },
  ],
});

// Mock the router methods we need to test
const mockRouterPush = vi.fn();
router.push = mockRouterPush;

const createWrapper = (props = {}, options = {}) => {
  return mount(SettingsIndex, {
    props: {
      ...props,
    },
    global: {
      plugins: [i18n, router],
      mocks: {
        $store: mockStore,
      },
      provide: {
        store: mockStore,
      },
      stubs: {
        OPageLayout: {
          template: `<div data-test-stub="page-layout">
            <slot name="sidebar"></slot>
            <slot></slot>
          </div>`,
          props: ["sidebarWidth"],
        },
        SectionRail: {
          template: `<div data-test-stub="section-rail"></div>`,
          props: ["groups", "activeKey", "title"],
        },
        OPageHeader: {
          template: `<div data-test-stub="app-page-header">
            <slot name="title"></slot>
          </div>`,
          props: ["title", "subtitle", "icon", "class"],
        },
        ConstrainedPage: {
          template: `<div data-test-stub="constrained-page"><slot></slot></div>`,
          props: ["size", "class"],
        },
        RouterView: {
          template: "<div data-test-stub='router-view'></div>",
          props: ["title"],
        },
      },
    },
    attachTo: document.body,
    ...options,
  });
};

describe("SettingsIndex", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockStore.state.theme = "light";
    mockStore.state.selectedOrganization = { identifier: "test-org" };
    mockStore.state.zoConfig = { service_streams_enabled: true };
    mockIsMetaOrg.value = true;
    mockRouterPush.mockClear();
    fullConfigLoad.failedOrg = "";
    markFullConfigLoaded("test-org");

    // Set up router state
    await router.push("/");
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("Component mounting", () => {
    it("should mount successfully", () => {
      const wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
    });

    it("should render the settings page layout", () => {
      const wrapper = createWrapper();
      const layout = wrapper.find('[data-test-stub="page-layout"]');
      expect(layout.exists()).toBe(true);
    });

    it("should render the section rail in the sidebar", () => {
      const wrapper = createWrapper();
      const rail = wrapper.find('[data-test-stub="section-rail"]');
      expect(rail.exists()).toBe(true);
    });

    it("should render the router view", () => {
      const wrapper = createWrapper();
      const routerView = wrapper.find('[data-test-stub="router-view"]');
      expect(routerView.exists()).toBe(true);
    });
  });

  describe("Settings items configuration", () => {
    const getAllItems = (wrapper: any): any[] => {
      const groups = wrapper.vm.sectionGroups as any[];
      return groups.flatMap((g: any) => g.items ?? []);
    };

    it("should include general settings item", () => {
      const wrapper = createWrapper();
      const items = getAllItems(wrapper);
      expect(items.some((i: any) => i.key === "general")).toBe(true);
    });

    it("should include organization settings item", () => {
      const wrapper = createWrapper();
      const items = getAllItems(wrapper);
      expect(items.some((i: any) => i.key === "organization")).toBe(true);
    });

    // Notification Destinations and Templates moved to Reliability
    // (/alerts/destinations, /alerts/templates) — they are alerting
    // configuration, not deployment configuration. Settings keeps only
    // Pipeline Destinations.
    it("should not include alert-destinations or alert-templates items", () => {
      const wrapper = createWrapper();
      const items = getAllItems(wrapper);
      expect(items.some((i: any) => i.dataTest === "alert-destinations-tab")).toBe(false);
      expect(items.some((i: any) => i.dataTest === "alert-templates-tab")).toBe(false);
    });

    it("should still include pipeline-destinations item", () => {
      const wrapper = createWrapper();
      const items = getAllItems(wrapper);
      expect(items.some((i: any) => i.dataTest === "pipeline-destinations-tab")).toBe(true);
    });

    it("lists no LLM Providers or Agent Mapping item, even with evaluations on", () => {
      mockStore.state.zoConfig = { service_streams_enabled: true, online_evals_enabled: true };
      const items = getAllItems(createWrapper());
      expect(items.some((i: any) => i.key === "llm_providers")).toBe(false);
      expect(items.some((i: any) => i.key === "gen_ai_agent_mapping")).toBe(false);
    });

    it("lists Telephony with the page's icon, gated on enterprise and on-call", () => {
      const telephony = () => getAllItems(createWrapper()).find((i: any) => i.key === "telephony");
      expect(telephony()).toMatchObject({
        icon: "call",
        group: "Destinations",
        dataTest: "telephony-settings-tab",
        to: { name: "telephonySettings", query: { org_identifier: "test-org" } },
        visible: true,
      });
      mockStore.state.zoConfig = { service_streams_enabled: true, oncall_enabled: false } as any;
      expect(telephony().visible).toBe(false);
    });

    it("should include synthetics_locations item with correct properties", () => {
      const wrapper = createWrapper();
      const items = getAllItems(wrapper);
      const item = items.find((i: any) => i.key === "synthetics_locations");
      expect(item).toBeDefined();
      expect(item.dataTest).toBe("synthetics-locations-tab");
      expect(item.group).toBe("Synthetics");
      expect(item.visible).toBe(true);
    });

    it("should include enterprise items when isEnterprise is true", () => {
      const wrapper = createWrapper();
      const items = getAllItems(wrapper);
      const regexItem = items.find((i: any) => i.dataTest === "regex-patterns-tab");
      const pipelineItem = items.find((i: any) => i.dataTest === "pipeline-destinations-tab");

      // Always present now — unlocked (not just "visible") when isEnterprise=true.
      expect(regexItem?.locked).toBe(false);
      expect(pipelineItem?.locked).toBe(false);
    });

    it("should include meta org items when isMetaOrg is true and enterprise", () => {
      const wrapper = createWrapper();
      const items = getAllItems(wrapper);
      const queryItem = items.find((i: any) => i.key === "queryManagement");
      const nodesItem = items.find((i: any) => i.dataTest === "nodes-tab");
      const domainItem = items.find((i: any) => i.dataTest === "domain-management-tab");
      const orgManagementItem = items.find(
        (i: any) => i.dataTest === "organization-management-tab",
      );
      const syntheticsItem = items.find((i: any) => i.key === "synthetics_locations");
      const userManagementItem = items.find((i: any) => i.dataTest === "user-management-tab");

      expect(queryItem?.visible).toBe(true);
      expect(nodesItem?.visible).toBe(true);
      expect(domainItem?.visible).toBe(true);
      expect(orgManagementItem?.visible).toBe(true);
      expect(syntheticsItem?.visible).toBe(true);
      expect(userManagementItem?.visible).toBe(true);
    });

    describe("license-gated items", () => {
      const byKeyUnder = (zoConfig: Record<string, unknown>) => {
        mockStore.state.zoConfig = { service_streams_enabled: true, ...zoConfig } as any;
        const items = getAllItems(createWrapper());
        return (key: string) => items.find((i: any) => i.key === key);
      };

      it.each([
        ["synthetics_locations", "synthetics"],
        ["queryManagement", "query_management"],
        ["storageSettings", "byob"],
      ])("marks %s license-locked under a locked %s license", (key, feature) => {
        const byKey = byKeyUnder({ features: { [feature]: "locked" } });
        expect(byKey(key)?.licenseLocked).toBe(true);
      });

      it("locks Correlation only when the alerts feature it also runs on is locked", () => {
        const only = byKeyUnder({ features: { correlation: "locked" } });
        expect(only("correlation_settings")?.licenseLocked).toBe(false);
        const both = byKeyUnder({ features: { correlation: "locked", alerts: "locked" } });
        expect(both("correlation_settings")?.licenseLocked).toBe(true);
      });

      it.each(["ai_toolsets", "ai_memory"])(
        "places %s in the assistant group, locked or hidden with either AI license",
        (key) => {
          expect(byKeyUnder({ is_org_admin: true })(key)).toMatchObject({
            visible: true,
            locked: false,
            licenseLocked: false,
            group: "Assistant",
          });
          for (const feature of ["ai_toolsets", "ai_assistant"]) {
            expect(
              byKeyUnder({ is_org_admin: true, features: { [feature]: "locked" } })(key),
            ).toMatchObject({
              visible: true,
              licenseLocked: true,
            });
            expect(
              byKeyUnder({ is_org_admin: true, features: { [feature]: "hidden" } })(key)?.visible,
            ).toBe(false);
          }
        },
      );

      it("lists only AI Toolsets and AI Memory in the Assistant group", () => {
        mockStore.state.zoConfig = { service_streams_enabled: true, is_org_admin: true } as any;
        const keys = getAllItems(createWrapper())
          .filter((i: any) => i.group === "Assistant")
          .map((i: any) => i.key);
        expect(keys).toEqual(["ai_toolsets", "ai_memory"]);
      });

      it.each(["ai_toolsets", "ai_memory"])(
        "shows %s to members and admins whether RBAC is on or off",
        (key) => {
          for (const rbac_enabled of [true, false, undefined])
            for (const is_org_admin of [true, false, undefined])
              expect(byKeyUnder({ rbac_enabled, is_org_admin })(key)?.visible).toBe(true);
          expect(
            byKeyUnder({ is_org_admin: false, features: { ai_toolsets: "hidden" } })(key)?.visible,
          ).toBe(false);
        },
      );

      it("routes AI Toolsets and AI Memory to their own pages", () => {
        const byKey = byKeyUnder({});
        expect(byKey("ai_toolsets")?.to).toMatchObject({ name: "aiToolsets" });
        expect(byKey("ai_memory")?.to).toMatchObject({ name: "aiMemory" });
      });

      it("keeps Telephony visible and locked under a locked oncall license", () => {
        const byKey = byKeyUnder({ oncall_enabled: false, features: { oncall: "locked" } });
        expect(byKey("telephony")).toMatchObject({ visible: true, licenseLocked: true });
      });

      it.each([
        ["synthetics_locations", "synthetics"],
        ["queryManagement", "query_management"],
        ["storageSettings", "byob"],
        ["correlation_settings", "correlation"],
      ])("hides %s under a hidden %s license", (key, feature) => {
        const byKey = byKeyUnder({ features: { [feature]: "hidden" } });
        expect(byKey(key)?.visible).toBe(false);
      });

      it("keeps locked synthetics locations and correlation visible though their flags are off", () => {
        const byKey = byKeyUnder({
          synthetics_enabled: false,
          service_streams_enabled: false,
          features: { synthetics: "locked", correlation: "locked", alerts: "locked" },
        });
        expect(byKey("synthetics_locations")).toMatchObject({ visible: true, licenseLocked: true });
        expect(byKey("correlation_settings")).toMatchObject({ visible: true, licenseLocked: true });
      });

      it("leaves every item unlocked when the license enables it", () => {
        const byKey = byKeyUnder({});
        for (const key of [
          "synthetics_locations",
          "queryManagement",
          "storageSettings",
          "correlation_settings",
          "telephony",
        ]) {
          expect(byKey(key)?.licenseLocked).toBe(false);
        }
        expect(byKey("synthetics_locations")?.visible).toBe(true);
        expect(byKey("queryManagement")?.visible).toBe(true);
        expect(byKey("correlation_settings")?.visible).toBe(true);
      });
    });
  });

  describe("Router integration", () => {
    it("should map syntheticsLocations route to synthetics_locations tab", () => {
      // Save the original route reference so we can restore it after the test
      // (router.push is mocked and won't reset currentRoute on its own).
      const originalRoute = router.currentRoute.value;
      router.currentRoute.value = {
        ...router.currentRoute.value,
        name: "syntheticsLocations",
        path: "/synthetics-locations",
      } as any;
      const wrapper = createWrapper();
      expect(wrapper.vm.settingsTab).toBe("synthetics_locations");
      // Restore the original route to avoid cross-test contamination
      router.currentRoute.value = originalRoute;
    });
  });

  it("lights the entry of the locked feature on the embedded locked page", () => {
    const originalRoute = router.currentRoute.value;
    router.currentRoute.value = {
      ...router.currentRoute.value,
      name: "settingsFeatureLocked",
      query: { feature: "passwordPolicy" },
    } as any;
    expect(createWrapper().vm.activeSection).toBe("password_policy");
    router.currentRoute.value = originalRoute;
  });

  it("leaves the header to the locked page for a form-style section", () => {
    const originalRoute = router.currentRoute.value;
    router.currentRoute.value = {
      ...router.currentRoute.value,
      name: "settingsFeatureLocked",
      query: { feature: "passwordPolicy" },
    } as any;
    expect(createWrapper().vm.isConstrainedSection).toBe(false);
    router.currentRoute.value = originalRoute;
  });

  it("maps the telephonySettings route to the telephony section", () => {
    const originalRoute = router.currentRoute.value;
    router.currentRoute.value = {
      ...router.currentRoute.value,
      name: "telephonySettings",
      path: "/telephony",
    } as any;
    expect(createWrapper().vm.settingsTab).toBe("telephony");
    router.currentRoute.value = originalRoute;
  });

  describe("Section groups", () => {
    it("should build section groups from settings items", () => {
      const wrapper = createWrapper();
      const groups = wrapper.vm.sectionGroups as any[];
      expect(groups.length).toBeGreaterThan(0);
    });

    it("should contain a GENERAL group", () => {
      const wrapper = createWrapper();
      const groups = wrapper.vm.sectionGroups as any[];
      const generalGroup = groups.find((g: any) => g.label === "General");
      expect(generalGroup).toBeDefined();
    });

    it("should contain a Destinations group holding Pipeline Destinations, then Telephony", () => {
      const wrapper = createWrapper();
      const groups = wrapper.vm.sectionGroups as any[];
      const destGroup = groups.find((g: any) => g.label === "Destinations");
      expect(destGroup).toBeDefined();
      expect(destGroup.items.map((i: any) => i.key)).toEqual([
        "pipeline_destinations",
        "telephony",
      ]);
    });

    it("AC-12.5 puts the Integrations group with Slack right after Destinations", () => {
      mockStore.state.zoConfig = { service_streams_enabled: true, slack_enabled: true } as any;
      const wrapper = createWrapper();
      const labels = (wrapper.vm.sectionGroups as any[]).map((g: any) => g.label);
      expect(labels.indexOf("Integrations")).toBe(labels.indexOf("Destinations") + 1);
    });

    it("names the org in page subtitles when it was selected without a label", () => {
      mockStore.state.selectedOrganization = { identifier: "test-org" };
      (mockStore.state as any).organizations = [{ identifier: "test-org", name: "Acme" }];
      const wrapper = createWrapper();
      expect((wrapper.vm.pageSubtitles as Record<string, string>).general).toContain("Acme");
      delete (mockStore.state as any).organizations;
    });

    it("gives the Slack section a page subtitle like its siblings", () => {
      mockStore.state.zoConfig = { service_streams_enabled: true, slack_enabled: true };
      const wrapper = createWrapper();
      const items = (wrapper.vm.sectionGroups as SectionHubGroup[]).flatMap((g) => g.items);
      expect(items.find((i) => i.key === "slack")?.description).toBeTruthy();
    });

    it("AC-1.4 shows no Slack rail item on Cloud while Slack is disabled", () => {
      mockStore.state.zoConfig = {
        service_streams_enabled: true,
        slack_enabled: false,
        slack_disabled_reason: "flag",
      } as any;
      const wrapper = createWrapper();
      const items = (wrapper.vm.sectionGroups as any[]).flatMap((g: any) => g.items);
      expect(items.find((i: any) => i.key === "slack")?.visible).toBe(false);
    });

    it("should contain a Synthetics group", () => {
      const wrapper = createWrapper();
      const groups = wrapper.vm.sectionGroups as any[];
      const syntheticsGroup = groups.find((g: any) => g.label === "Synthetics");
      expect(syntheticsGroup).toBeDefined();
    });

    it("should place Synthetics group between Operations and Account", () => {
      const wrapper = createWrapper();
      const groups = wrapper.vm.sectionGroups as any[];
      const labels = groups.map((g: any) => g.label);
      const operationsIdx = labels.indexOf("Operations");
      const syntheticsIdx = labels.indexOf("Synthetics");
      const accountIdx = labels.indexOf("Account");
      expect(operationsIdx).not.toBe(-1);
      expect(syntheticsIdx).not.toBe(-1);
      expect(accountIdx).not.toBe(-1);
      expect(syntheticsIdx).toBeGreaterThan(operationsIdx);
      expect(syntheticsIdx).toBeLessThan(accountIdx);
    });
  });

  describe("Conditional rendering", () => {
    const getAllItems = (wrapper: any): any[] => {
      const groups = wrapper.vm.sectionGroups as any[];
      return groups.flatMap((g: any) => g.items ?? []);
    };

    it("should mark enterprise-only items as locked (not hidden) in a true OSS build", async () => {
      const config = await import("@/aws-exports");
      vi.mocked(config.default).isEnterprise = "false";
      // Not just "not enterprise" — this batch doesn't exist on Cloud at all
      // (see the next test), so OSS means neither flag is set.
      vi.mocked(config.default).isCloud = "false";

      const wrapper = createWrapper();
      const items = getAllItems(wrapper);
      const pipelineItem = items.find((i: any) => i.dataTest === "pipeline-destinations-tab");
      const regexItem = items.find((i: any) => i.dataTest === "regex-patterns-tab");

      // Present but locked — not hidden — in OSS, so the feature stays discoverable.
      expect(pipelineItem?.visible).not.toBe(false);
      expect(regexItem?.visible).not.toBe(false);
      expect(pipelineItem?.locked).toBe(true);
      expect(regexItem?.locked).toBe(true);
    });

    describe("hiding Enterprise upsells", () => {
      const setEdition = async (isEnterprise: string, isCloud: string) => {
        const config = (await import("@/aws-exports")).default;
        vi.mocked(config).isEnterprise = isEnterprise;
        vi.mocked(config).isCloud = isCloud;
      };
      const keysUnder = (zoConfig: Record<string, unknown> = {}) => {
        mockStore.state.zoConfig = { service_streams_enabled: true, ...zoConfig } as any;
        return getAllItems(createWrapper())
          .filter((i: any) => i.visible !== false)
          .map((i: any) => i.key);
      };
      const LOCKED_KEYS = [
        "pipeline_destinations",
        "regex_patterns",
        "queryManagement",
        "license",
        "storageSettings",
      ];

      beforeEach(() => {
        localStorage.clear();
        useHideEnterpriseFeatures().setHidden(false);
      });
      afterEach(async () => {
        useHideEnterpriseFeatures().setHidden(false);
        await setEdition("true", "true");
      });

      it("keeps the locked items while the switch is off", async () => {
        await setEdition("false", "false");
        const keys = keysUnder({ features: { synthetics: "locked" } });
        for (const key of [...LOCKED_KEYS, "synthetics_locations"]) expect(keys).toContain(key);
      });

      it("drops every Enterprise-locked and license-locked item on OSS while the switch is on", async () => {
        await setEdition("false", "false");
        useHideEnterpriseFeatures().setHidden(true);
        const keys = keysUnder({ features: { synthetics: "locked", byob: "locked" } });
        for (const key of [...LOCKED_KEYS, "synthetics_locations"]) expect(keys).not.toContain(key);
        expect(keys).toContain("general");
      });

      it("keeps the items on an Enterprise build", async () => {
        await setEdition("true", "false");
        useHideEnterpriseFeatures().setHidden(true);
        const keys = keysUnder({ features: { synthetics: "locked" } });
        expect(keys).toContain("synthetics_locations");
        expect(keys).toContain("license");
      });
    });

    // Cloud never offers this batch at all — not even locked — because a
    // Cloud customer can't "upgrade" into self-hosted node/license/cipher-key
    // management. Pure cloud (isEnterprise=false, isCloud=true) must hide it.
    it("should hide (not lock) enterprise-only items in a pure cloud build", async () => {
      const config = await import("@/aws-exports");
      vi.mocked(config.default).isEnterprise = "false";
      vi.mocked(config.default).isCloud = "true";

      const wrapper = createWrapper();
      const items = getAllItems(wrapper);
      const cipherItem = items.find((i: any) => i.dataTest === "management-cipher-key-tab");
      const nodesItem = items.find((i: any) => i.dataTest === "nodes-tab");
      const pipelineItem = items.find((i: any) => i.dataTest === "pipeline-destinations-tab");

      expect(cipherItem?.visible).toBe(false);
      expect(nodesItem?.visible).toBe(false);
      expect(pipelineItem?.visible).toBe(false);
    });

    it("lists AI Toolsets and AI Memory as entries, with no assistant settings page", () => {
      mockStore.state.zoConfig = { service_streams_enabled: true, is_org_admin: true } as any;
      const keys = getAllItems(createWrapper()).map((i: any) => i.key);
      expect(keys).toContain("ai_toolsets");
      expect(keys).toContain("ai_memory");
      expect(keys).not.toContain("assistant");
    });

    it("hides AI Toolsets and AI Memory in a pure Cloud build", async () => {
      const config = await import("@/aws-exports");
      vi.mocked(config.default).isEnterprise = "false";
      vi.mocked(config.default).isCloud = "true";
      const items = getAllItems(createWrapper());
      for (const key of ["ai_toolsets", "ai_memory"])
        expect(items.find((i: any) => i.key === key)?.visible).toBe(false);
    });

    // Synthetics ships in OSS: the locations hub card stays visible on an OSS
    // build (meta org + the backend flag are the only gates).
    it("should keep synthetics_locations visible when not enterprise", async () => {
      const config = await import("@/aws-exports");
      vi.mocked(config.default).isEnterprise = "false";

      const wrapper = createWrapper();
      const items = getAllItems(wrapper);
      const syntheticsItem = items.find((i: any) => i.key === "synthetics_locations");

      expect(syntheticsItem?.visible).toBe(true);
    });

    it("should mark cloud-only items as not visible when not cloud", async () => {
      const config = await import("@/aws-exports");
      vi.mocked(config.default).isCloud = "false";

      const wrapper = createWrapper();
      const items = getAllItems(wrapper);
      const orgManagementItem = items.find(
        (i: any) => i.dataTest === "organization-management-tab",
      );
      expect(orgManagementItem?.visible).toBe(false);
      const userManagementItem = items.find((i: any) => i.dataTest === "user-management-tab");
      expect(userManagementItem?.visible).toBe(false);
    });
  });

  describe("Active section computation", () => {
    it("should initialize settingsTab to general on settings route", async () => {
      await router.push("/");
      const wrapper = createWrapper();
      expect(wrapper.vm.settingsTab).toBe("general");
    });
  });

  describe("Edge cases", () => {
    it("should handle missing organization identifier", () => {
      mockStore.state.selectedOrganization = { identifier: undefined };
      const wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
    });

    it("should handle different router routes", async () => {
      await router.push("/nodes");
      const wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
    });

    // The guard is meta-org + the backend flag, NOT the build type: synthetics
    // ships in OSS, and its public location registry is the only venue an OSS
    // deployment has.
    const onSyntheticsLocationsRoute = (run: () => void) => {
      const originalRoute = router.currentRoute.value;
      router.currentRoute.value = {
        ...router.currentRoute.value,
        name: "syntheticsLocations",
        path: "/synthetics-locations",
      } as any;
      try {
        run();
      } finally {
        // Restore the original route to avoid cross-test contamination
        router.currentRoute.value = originalRoute;
      }
    };

    it("should redirect syntheticsLocations to general when synthetics is disabled", async () => {
      mockStore.state.zoConfig = {
        meta_org: "some-meta-org",
        service_streams_enabled: true,
        synthetics_enabled: false,
      };

      const awsConfig = await import("@/aws-exports");
      vi.mocked(awsConfig.default).isEnterprise = "false";

      onSyntheticsLocationsRoute(() => {
        createWrapper();

        expect(mockRouterPush).toHaveBeenCalledWith(
          expect.objectContaining({
            path: "/settings/general",
            query: { org_identifier: "test-org" },
          }),
        );
      });
    });

    const onRoute = (name: string, run: () => void) => {
      const originalRoute = router.currentRoute.value;
      router.currentRoute.value = { ...router.currentRoute.value, name, path: `/${name}` } as any;
      try {
        run();
      } finally {
        router.currentRoute.value = originalRoute;
      }
    };

    it.each([
      ["an org admin without RBAC", { rbac_enabled: false, is_org_admin: true }],
      ["an org admin with RBAC", { rbac_enabled: true, is_org_admin: true }],
      ["a member without RBAC", { rbac_enabled: false, is_org_admin: false }],
      ["a member with RBAC", { rbac_enabled: true, is_org_admin: false }],
      ["a user whose role is not loaded yet", {}],
    ])("keeps %s on the AI settings pages", async (_who, flag) => {
      mockStore.state.zoConfig = { service_streams_enabled: true, ...flag } as any;
      for (const name of ["aiToolsets", "aiMemory"]) {
        onRoute(name, () => {
          createWrapper();
          expect(mockRouterPush).not.toHaveBeenCalledWith(
            expect.objectContaining({ path: "/settings/general" }),
          );
        });
      }
    });

    it("keeps a member on the AI settings pages when the org config failed to load", async () => {
      fullConfigLoad.loadedOrg = "";
      markFullConfigFailed("test-org");
      mockStore.state.zoConfig = { service_streams_enabled: true, is_org_admin: false } as any;
      for (const name of ["aiToolsets", "aiMemory"]) {
        onRoute(name, () => {
          createWrapper();
          expect(mockRouterPush).not.toHaveBeenCalledWith(
            expect.objectContaining({ path: "/settings/general" }),
          );
        });
      }
    });

    const onQueryManagementRoute = (run: () => void) => {
      const originalRoute = router.currentRoute.value;
      router.currentRoute.value = {
        ...router.currentRoute.value,
        name: "query_management",
        path: "/query_management",
      } as any;
      try {
        run();
      } finally {
        router.currentRoute.value = originalRoute;
      }
    };

    it("should redirect query_management to general after switching to a non-meta org", async () => {
      mockStore.state.zoConfig = { meta_org: "_meta", service_streams_enabled: true };
      mockIsMetaOrg.value = false;

      const awsConfig = await import("@/aws-exports");
      vi.mocked(awsConfig.default).isEnterprise = "true";

      onQueryManagementRoute(() => {
        createWrapper();

        expect(mockRouterPush).toHaveBeenCalledWith(
          expect.objectContaining({
            path: "/settings/general",
            query: { org_identifier: "test-org" },
          }),
        );
      });
    });

    it("should NOT redirect query_management inside the meta org", async () => {
      mockStore.state.zoConfig = { meta_org: "_meta", service_streams_enabled: true };
      mockIsMetaOrg.value = true;

      const awsConfig = await import("@/aws-exports");
      vi.mocked(awsConfig.default).isEnterprise = "true";

      onQueryManagementRoute(() => {
        createWrapper();

        expect(mockRouterPush).not.toHaveBeenCalledWith(
          expect.objectContaining({ path: "/settings/general" }),
        );
      });
    });

    it.each(["announcementBanners", "announcementBannerEditor"])(
      "should redirect %s to general outside the meta org",
      async (name) => {
        mockStore.state.zoConfig = { meta_org: "_meta", service_streams_enabled: true };
        mockIsMetaOrg.value = false;

        const awsConfig = await import("@/aws-exports");
        vi.mocked(awsConfig.default).isEnterprise = "true";

        const originalRoute = router.currentRoute.value;
        router.currentRoute.value = { ...originalRoute, name } as any;
        try {
          createWrapper();
          expect(mockRouterPush).toHaveBeenCalledWith(
            expect.objectContaining({ path: "/settings/general" }),
          );
        } finally {
          router.currentRoute.value = originalRoute;
        }
      },
    );

    it("should NOT redirect syntheticsLocations on an OSS build with synthetics on", async () => {
      mockStore.state.zoConfig = {
        meta_org: "some-meta-org",
        service_streams_enabled: true,
        synthetics_enabled: true,
      };

      const awsConfig = await import("@/aws-exports");
      vi.mocked(awsConfig.default).isEnterprise = "false";

      onSyntheticsLocationsRoute(() => {
        createWrapper();

        expect(mockRouterPush).not.toHaveBeenCalledWith(
          expect.objectContaining({ path: "/settings/general" }),
        );
      });
    });
  });

  describe("Cipher Keys entry", () => {
    const cipherItem = () =>
      (createWrapper().vm.sectionGroups as any[])
        .flatMap((g: any) => g.items ?? [])
        .find((i: any) => i.dataTest === "management-cipher-key-tab");

    const setBuild = (isEnterprise: string, isCloud: string) => {
      buildFlags.isEnterprise = isEnterprise;
      buildFlags.isCloud = isCloud;
    };

    it("shows the tab, unlocked, on enterprise when /config turns cipher keys on", () => {
      setBuild("true", "false");
      mockStore.state.zoConfig = { service_streams_enabled: true, cipher_keys_enabled: true };
      expect(cipherItem()).toMatchObject({ visible: true, group: "Access & Security" });
      expect(cipherItem().locked).toBeUndefined();
    });

    it.each([[{ cipher_keys_enabled: false }], [{}]])(
      "hides the tab, never locks it, on enterprise when /config is %j",
      (flag) => {
        setBuild("true", "false");
        mockStore.state.zoConfig = { service_streams_enabled: true, ...flag } as any;
        expect(cipherItem().visible).toBe(false);
        expect(cipherItem().locked).toBeUndefined();
      },
    );

    it.each([
      ["OSS", "false", "false"],
      ["pure cloud", "false", "true"],
    ])("hides the tab, never locks it, on %s even when /config says true", (_, e, c) => {
      setBuild(e, c);
      mockStore.state.zoConfig = { service_streams_enabled: true, cipher_keys_enabled: true };
      expect(cipherItem().visible).toBe(false);
      expect(cipherItem().locked).toBeUndefined();
    });
  });
});
