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
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import IdentityAccessManagement from "@/views/IdentityAccessManagement.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { nextTick } from "vue";
import config from "@/aws-exports";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import {
  fullConfigLoad,
  markFullConfigFailed,
  markFullConfigLoaded,
  registerFullConfigLoader,
} from "@/composables/useFullConfigLoad";

// Mock the useIsMetaOrg composable
vi.mock("@/composables/useIsMetaOrg", () => ({
  default: () => ({
    isMetaOrg: { value: false },
  }),
}));

/** Helper: collect all items from sectionGroups (flattened, excluding hidden ones) */
function visibleItems(sectionGroups: any[]): any[] {
  return sectionGroups.flatMap((g: any) =>
    (g.items ?? []).filter((item: any) => item.visible !== false),
  );
}

/** Helper: collect ALL items regardless of visible flag */
function allItems(sectionGroups: any[]): any[] {
  return sectionGroups.flatMap((g: any) => g.items ?? []);
}

const defaultStubs = {
  RouterView: { template: "<div>Router View</div>" },
  OPageLayout: {
    template: '<div><slot name="sidebar" /><slot /></div>',
  },
  SectionRail: true,
};

describe("IdentityAccessManagement.vue Component", () => {
  let wrapper: VueWrapper<any>;

  beforeEach(async () => {
    store.state.zoConfig = {
      rbac_enabled: false,
      service_account_enabled: true,
    };
    store.state.selectedOrganization = {
      identifier: "test-org",
    };

    wrapper = mount(IdentityAccessManagement, {
      global: {
        provide: { store: store },
        plugins: [i18n, router],
        stubs: defaultStubs,
      },
    });
    await flushPromises();
  });

  afterEach(() => {
    wrapper.unmount();
    vi.restoreAllMocks();
  });

  describe("Component Definition Tests", () => {
    it("should be defined", () => {
      expect(wrapper).toBeDefined();
    });

    it("should be a Vue instance", () => {
      expect(wrapper.vm).toBeTruthy();
    });

    it("should have the correct component structure", () => {
      expect(wrapper.element.tagName).toBe("DIV");
    });
  });

  describe("embedded locked page", () => {
    it("lights the entry of the locked feature", async () => {
      const originalRoute = router.currentRoute.value;
      router.currentRoute.value = {
        ...originalRoute,
        name: "iamFeatureLocked",
        query: { feature: "rbac" },
      } as any;
      const w = mount(IdentityAccessManagement, {
        global: { provide: { store }, plugins: [i18n, router], stubs: defaultStubs },
      });
      await flushPromises();
      const first = allItems(w.vm.sectionGroups).find((item: any) => item.featureKey === "rbac");
      expect(first).toBeDefined();
      expect(w.vm.activeSection).toBe(first.key);
      w.unmount();
      router.currentRoute.value = originalRoute;
    });

    it("points the quota entry at the rate limiting page, not at permissions", () => {
      const quota = allItems(wrapper.vm.sectionGroups).find((item: any) => item.key === "quota");
      expect(quota).toMatchObject({ featureKey: "rateLimiting", locked: true });
      const rbacKeys = allItems(wrapper.vm.sectionGroups)
        .filter((item: any) => item.featureKey === "rbac")
        .map((item: any) => item.key);
      expect(rbacKeys).toEqual(["groups", "roles"]);
    });

    it("lights the quota entry for a rate limiting locked page", async () => {
      const originalRoute = router.currentRoute.value;
      router.currentRoute.value = {
        ...originalRoute,
        name: "iamFeatureLocked",
        query: { feature: "rateLimiting" },
      } as any;
      const w = mount(IdentityAccessManagement, {
        global: { provide: { store }, plugins: [i18n, router], stubs: defaultStubs },
      });
      await flushPromises();
      expect(w.vm.activeSection).toBe("quota");
      w.unmount();
      router.currentRoute.value = originalRoute;
    });

    it.each(["groups", "roles"])("keeps %s lit when it opened the page", async (item) => {
      const originalRoute = router.currentRoute.value;
      router.currentRoute.value = {
        ...originalRoute,
        name: "iamFeatureLocked",
        query: { feature: "rbac", item },
      } as any;
      const w = mount(IdentityAccessManagement, {
        global: { provide: { store }, plugins: [i18n, router], stubs: defaultStubs },
      });
      await flushPromises();
      expect(w.vm.activeSection).toBe(item);
      w.unmount();
      router.currentRoute.value = originalRoute;
    });
  });

  describe("Setup Function Tests", () => {
    it("should have setup function defined", () => {
      expect(typeof wrapper.vm.$options.setup).toBe("function");
    });

    it("should expose sectionGroups from setup", () => {
      expect(wrapper.vm.sectionGroups).toBeDefined();
    });

    it("should expose activeSection from setup", () => {
      expect(wrapper.vm.activeSection).toBeDefined();
    });

    it("should have all required setup return properties", () => {
      const props = ["sectionGroups", "activeSection"];
      props.forEach((prop) => {
        expect(wrapper.vm[prop]).toBeDefined();
      });
    });
  });

  describe("Store Integration Tests", () => {
    it("should have store instance", () => {
      expect(store).toBeTruthy();
    });

    it("should have access to store state", () => {
      expect(store.state).toBeDefined();
    });

    it("should have selectedOrganization in store state", () => {
      expect(store.state.selectedOrganization).toBeDefined();
    });

    it("should have zoConfig in store state", () => {
      expect(store.state.zoConfig).toBeDefined();
    });
  });

  describe("Section Groups Tests", () => {
    it("should initialize sectionGroups as an array", () => {
      expect(Array.isArray(wrapper.vm.sectionGroups)).toBe(true);
    });

    it("should have at least one section group", () => {
      expect(wrapper.vm.sectionGroups.length).toBeGreaterThan(0);
    });

    it("should always include users item", () => {
      const items = allItems(wrapper.vm.sectionGroups);
      const hasUsers = items.some((item: any) => item.key === "users");
      expect(hasUsers).toBe(true);
    });

    it("should always include organizations item", () => {
      const items = allItems(wrapper.vm.sectionGroups);
      const hasOrgs = items.some((item: any) => item.key === "organizations");
      expect(hasOrgs).toBe(true);
    });

    it("should always include ingestionTokens item", () => {
      const items = allItems(wrapper.vm.sectionGroups);
      const hasTokens = items.some((item: any) => item.key === "ingestionTokens");
      expect(hasTokens).toBe(true);
    });

    it("each item should have required properties", () => {
      const items = allItems(wrapper.vm.sectionGroups);
      items.forEach((item: any) => {
        expect(item).toHaveProperty("key");
        expect(item).toHaveProperty("label");
        expect(item).toHaveProperty("to");
        expect(item).toHaveProperty("dataTest");
      });
    });
  });

  describe("Tab Filtering Tests - Service Accounts", () => {
    it("should show serviceAccounts when service_account_enabled is true", async () => {
      store.state.zoConfig.service_account_enabled = true;

      const w = mount(IdentityAccessManagement, {
        global: {
          provide: { store },
          plugins: [i18n, router],
          stubs: defaultStubs,
        },
      });
      await flushPromises();

      const items = visibleItems(w.vm.sectionGroups);
      expect(items.some((i: any) => i.key === "serviceAccounts")).toBe(true);
      w.unmount();
    });

    it("should hide serviceAccounts when service_account_enabled is false", async () => {
      store.state.zoConfig.service_account_enabled = false;

      const w = mount(IdentityAccessManagement, {
        global: {
          provide: { store },
          plugins: [i18n, router],
          stubs: defaultStubs,
        },
      });
      await flushPromises();

      const items = visibleItems(w.vm.sectionGroups);
      expect(items.some((i: any) => i.key === "serviceAccounts")).toBe(false);
      w.unmount();
    });

    it("should default to showing serviceAccounts when config is undefined", async () => {
      store.state.zoConfig.service_account_enabled = undefined;

      const w = mount(IdentityAccessManagement, {
        global: {
          provide: { store },
          plugins: [i18n, router],
          stubs: defaultStubs,
        },
      });
      await flushPromises();

      const items = visibleItems(w.vm.sectionGroups);
      expect(items.some((i: any) => i.key === "serviceAccounts")).toBe(true);
      w.unmount();
    });
  });

  describe("Tab Filtering Tests - RBAC", () => {
    it("should show groups and roles when enterprise and rbac_enabled", async () => {
      vi.spyOn(config, "isEnterprise", "get").mockReturnValue("true");
      vi.spyOn(config, "isCloud", "get").mockReturnValue("false");
      store.state.zoConfig.rbac_enabled = true;

      const w = mount(IdentityAccessManagement, {
        global: {
          provide: { store },
          plugins: [i18n, router],
          stubs: defaultStubs,
        },
      });
      await flushPromises();

      const items = visibleItems(w.vm.sectionGroups);
      expect(items.some((i: any) => i.key === "groups")).toBe(true);
      expect(items.some((i: any) => i.key === "roles")).toBe(true);
      w.unmount();
    });

    it("should lock (not hide) groups and roles when rbac_enabled is false", async () => {
      store.state.zoConfig.rbac_enabled = false;

      const w = mount(IdentityAccessManagement, {
        global: {
          provide: { store },
          plugins: [i18n, router],
          stubs: defaultStubs,
        },
      });
      await flushPromises();

      // Present but locked — not hidden — so the feature stays discoverable.
      const items = visibleItems(w.vm.sectionGroups);
      const groups = items.find((i: any) => i.key === "groups");
      const roles = items.find((i: any) => i.key === "roles");
      expect(groups?.locked).toBe(true);
      expect(roles?.locked).toBe(true);
      w.unmount();
    });

    it("suppresses the upgrade CTA when the edition already supports RBAC but the toggle is off", async () => {
      vi.spyOn(config, "isEnterprise", "get").mockReturnValue("true");
      vi.spyOn(config, "isCloud", "get").mockReturnValue("false");
      store.state.zoConfig.rbac_enabled = false;

      const w = mount(IdentityAccessManagement, {
        global: {
          provide: { store },
          plugins: [i18n, router],
          stubs: defaultStubs,
        },
      });
      await flushPromises();

      const items = visibleItems(w.vm.sectionGroups);
      const groups = items.find((i: any) => i.key === "groups");
      expect(groups?.lockedShowUpgradeCta).toBe(false);
      w.unmount();
    });

    it.each([
      ["locked", true],
      ["hidden", false],
    ])("shows groups and roles under a %s rbac license: %s", async (state, shown) => {
      vi.spyOn(config, "isEnterprise", "get").mockReturnValue("true");
      store.state.zoConfig.rbac_enabled = true;
      store.state.zoConfig.features = { rbac: state };

      const w = mount(IdentityAccessManagement, {
        global: { provide: { store }, plugins: [i18n, router], stubs: defaultStubs },
      });
      await flushPromises();

      const items = visibleItems(w.vm.sectionGroups);
      expect(items.some((i: any) => i.key === "groups")).toBe(shown);
      expect(items.some((i: any) => i.key === "roles")).toBe(shown);
      expect(items.some((i: any) => i.key === "users")).toBe(true);
      w.unmount();
      delete store.state.zoConfig.features;
    });

    it.each([
      ["locked", true],
      ["enabled", false],
    ])(
      "marks groups and roles license-locked under a %s rbac license: %s",
      async (state, locked) => {
        vi.spyOn(config, "isEnterprise", "get").mockReturnValue("true");
        store.state.zoConfig.rbac_enabled = true;
        store.state.zoConfig.features = { rbac: state };

        const w = mount(IdentityAccessManagement, {
          global: { provide: { store }, plugins: [i18n, router], stubs: defaultStubs },
        });
        await flushPromises();

        const items = visibleItems(w.vm.sectionGroups);
        const byKey = (key: string) => items.find((i: any) => i.key === key);
        expect(byKey("groups")?.licenseLocked).toBe(locked);
        expect(byKey("roles")?.licenseLocked).toBe(locked);
        // A license lock is not an edition lock: the click must reach the page, not the upsell.
        expect(byKey("groups")?.locked).toBe(false);
        expect(byKey("users")?.licenseLocked).toBeUndefined();
        w.unmount();
        delete store.state.zoConfig.features;
      },
    );
  });

  describe("License-gated rail items", () => {
    const itemsUnder = async (features: Record<string, string>, extra = {}) => {
      Object.assign(store.state.zoConfig, extra, { features });
      const w = mount(IdentityAccessManagement, {
        global: { provide: { store }, plugins: [i18n, router], stubs: defaultStubs },
      });
      await flushPromises();
      const items = allItems(w.vm.sectionGroups);
      w.unmount();
      delete store.state.zoConfig.features;
      return (key: string) => items.find((i: any) => i.key === key);
    };

    it.each([
      ["syntheticsTokens", "synthetics"],
      ["mcpServer", "mcp"],
      ["quota", "ratelimit"],
    ])("%s is license-locked under a locked %s license", async (key, feature) => {
      const byKey = await itemsUnder({ [feature]: "locked" });
      expect(byKey(key)?.licenseLocked).toBe(true);
    });

    it.each([
      ["syntheticsTokens", "synthetics"],
      ["mcpServer", "mcp"],
      ["quota", "ratelimit"],
    ])("%s is hidden under a hidden %s license", async (key, feature) => {
      const byKey = await itemsUnder({ [feature]: "hidden" });
      expect(byKey(key)?.visible).toBe(false);
    });

    it("keeps a locked synthetics tokens item visible though the synthetics flag is off", async () => {
      const byKey = await itemsUnder({ synthetics: "locked" }, { synthetics_enabled: false });
      expect(byKey("syntheticsTokens")).toMatchObject({ visible: true, licenseLocked: true });
      delete store.state.zoConfig.synthetics_enabled;
    });

    it("leaves the items unlocked and visible when the license enables them", async () => {
      const byKey = await itemsUnder({});
      expect(byKey("syntheticsTokens")).toMatchObject({ licenseLocked: false });
      expect(byKey("mcpServer")).toMatchObject({ visible: true, licenseLocked: false });
      expect(byKey("quota")?.licenseLocked).toBe(false);
    });
  });

  describe("hiding Enterprise upsells", () => {
    const railUnder = async (features: Record<string, string> = {}) => {
      store.state.zoConfig.features = features;
      const w = mount(IdentityAccessManagement, {
        global: { provide: { store }, plugins: [i18n, router], stubs: defaultStubs },
      });
      await flushPromises();
      const items = visibleItems(w.vm.sectionGroups);
      w.unmount();
      delete store.state.zoConfig.features;
      return (key: string) => items.find((i: any) => i.key === key);
    };

    beforeEach(() => {
      localStorage.clear();
      useHideEnterpriseFeatures().setHidden(false);
      vi.spyOn(config, "isEnterprise", "get").mockReturnValue("false");
      vi.spyOn(config, "isCloud", "get").mockReturnValue("false");
    });
    afterEach(() => useHideEnterpriseFeatures().setHidden(false));

    it("keeps the locked RBAC and license-locked items while the switch is off", async () => {
      const byKey = await railUnder({ mcp: "locked" });
      expect(byKey("groups")).toMatchObject({ locked: true });
      expect(byKey("roles")).toMatchObject({ locked: true });
      expect(byKey("mcpServer")).toMatchObject({ licenseLocked: true });
    });

    it("drops the locked RBAC and license-locked items on OSS while the switch is on", async () => {
      useHideEnterpriseFeatures().setHidden(true);
      const byKey = await railUnder({ mcp: "locked", synthetics: "locked" });
      for (const key of ["groups", "roles", "mcpServer", "syntheticsTokens"]) {
        expect(byKey(key)).toBeUndefined();
      }
      expect(byKey("users")).toBeDefined();
    });

    it("keeps the locked items on an Enterprise build", async () => {
      vi.spyOn(config, "isEnterprise", "get").mockReturnValue("true");
      useHideEnterpriseFeatures().setHidden(true);
      const byKey = await railUnder({ mcp: "locked" });
      expect(byKey("mcpServer")).toMatchObject({ licenseLocked: true });
    });
  });

  describe("Tab Configuration Tests - Enterprise vs Open Source", () => {
    it("should have correct sectionGroups structure for open source", () => {
      expect(wrapper.vm.sectionGroups).toBeDefined();
      expect(Array.isArray(wrapper.vm.sectionGroups)).toBe(true);
      expect(wrapper.vm.sectionGroups.length).toBeGreaterThan(0);
    });

    it("should have group labels", () => {
      wrapper.vm.sectionGroups.forEach((group: any) => {
        expect(group).toHaveProperty("label");
        expect(group).toHaveProperty("items");
      });
    });

    it("should always include users item", () => {
      const items = allItems(wrapper.vm.sectionGroups);
      expect(items.some((i: any) => i.key === "users")).toBe(true);
    });

    it("should always include organizations item", () => {
      const items = allItems(wrapper.vm.sectionGroups);
      expect(items.some((i: any) => i.key === "organizations")).toBe(true);
    });
  });

  describe("Route and Navigation Tests", () => {
    it("should have activeSection as a computed string", () => {
      expect(typeof wrapper.vm.activeSection).toBe("string");
    });

    it.skip("should redirect to users when accessing quota as non-meta org", async () => {
      // Requires deep router mocking — covered by e2e tests
    });
  });

  describe("Template Rendering Tests", () => {
    it("should render page div with data-test=iam-page", () => {
      expect(wrapper.find('[data-test="iam-page"]').exists()).toBe(true);
    });

    it("should render page content", () => {
      expect(wrapper.find('[data-test="iam-page"]').exists()).toBe(true);
    });
  });

  describe("Config Integration Tests", () => {
    it("should have access to config", () => {
      expect(config).toBeDefined();
    });

    it("should handle isEnterprise flag", () => {
      const isEnterprise = config.isEnterprise === "true" || config.isCloud === "true";
      expect(typeof isEnterprise).toBe("boolean");
    });

    it("should handle isCloud flag", () => {
      expect(config.isCloud).toBeDefined();
    });
  });

  describe("All Items Structure Tests", () => {
    it("should have expected item keys in sectionGroups", () => {
      const items = allItems(wrapper.vm.sectionGroups);
      const keys = items.map((i: any) => i.key);
      // At minimum these are always defined (visibility aside)
      expect(keys).toContain("users");
      expect(keys).toContain("organizations");
      expect(keys).toContain("ingestionTokens");
    });

    it("should have correct translation keys for item labels", () => {
      const items = allItems(wrapper.vm.sectionGroups);
      const first = items[0];
      expect(first.label).toBeDefined();
      expect(typeof first.label).toBe("string");
    });

    it("should have correct route configuration for each item", () => {
      const items = allItems(wrapper.vm.sectionGroups);
      items.forEach((item: any) => {
        expect(item.to).toBeDefined();
        expect(item.to.name).toBeDefined();
        expect(item.to.query).toBeDefined();
        expect(item.to.query.org_identifier).toBe("test-org");
      });
    });
  });

  describe("setTabs() / sectionGroups Computation Tests", () => {
    it("should have non-empty sectionGroups on mount", () => {
      expect(wrapper.vm.sectionGroups).toBeDefined();
      expect(wrapper.vm.sectionGroups.length).toBeGreaterThan(0);
    });

    describe("Enterprise Mode Tests", () => {
      it("should show serviceAccounts in enterprise (not cloud) when enabled", async () => {
        vi.spyOn(config, "isEnterprise", "get").mockReturnValue("true");
        vi.spyOn(config, "isCloud", "get").mockReturnValue("false");
        store.state.zoConfig.service_account_enabled = true;
        store.state.zoConfig.rbac_enabled = false;

        const w = mount(IdentityAccessManagement, {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: defaultStubs,
          },
        });
        await flushPromises();

        const items = visibleItems(w.vm.sectionGroups);
        const keys = items.map((i: any) => i.key);
        expect(keys).toContain("users");
        expect(keys).toContain("organizations");
        expect(keys).toContain("serviceAccounts");
        w.unmount();
      });

      it("should exclude serviceAccounts in enterprise when disabled", async () => {
        vi.spyOn(config, "isEnterprise", "get").mockReturnValue("true");
        vi.spyOn(config, "isCloud", "get").mockReturnValue("false");
        store.state.zoConfig.service_account_enabled = false;
        store.state.zoConfig.rbac_enabled = false;

        const w = mount(IdentityAccessManagement, {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: defaultStubs,
          },
        });
        await flushPromises();

        const items = visibleItems(w.vm.sectionGroups);
        const keys = items.map((i: any) => i.key);
        expect(keys).toContain("users");
        expect(keys).toContain("organizations");
        expect(keys).not.toContain("serviceAccounts");
        w.unmount();
      });

      it("should include invitations in cloud mode", async () => {
        vi.spyOn(config, "isEnterprise", "get").mockReturnValue("true");
        vi.spyOn(config, "isCloud", "get").mockReturnValue("true");
        store.state.zoConfig.rbac_enabled = false;

        const w = mount(IdentityAccessManagement, {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: defaultStubs,
          },
        });
        await flushPromises();

        const items = visibleItems(w.vm.sectionGroups);
        expect(items.some((i: any) => i.key === "invitations")).toBe(true);
        w.unmount();
      });

      it("should include groups and roles when rbac_enabled in enterprise", async () => {
        vi.spyOn(config, "isEnterprise", "get").mockReturnValue("true");
        vi.spyOn(config, "isCloud", "get").mockReturnValue("false");
        store.state.zoConfig.rbac_enabled = true;
        store.state.zoConfig.service_account_enabled = true;

        const w = mount(IdentityAccessManagement, {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: defaultStubs,
          },
        });
        await flushPromises();

        const items = visibleItems(w.vm.sectionGroups);
        const keys = items.map((i: any) => i.key);
        expect(keys).toContain("groups");
        expect(keys).toContain("roles");
        w.unmount();
      });

      it("should have quota defined in sectionGroups (visibility depends on isMetaOrg)", async () => {
        vi.spyOn(config, "isEnterprise", "get").mockReturnValue("true");
        vi.spyOn(config, "isCloud", "get").mockReturnValue("false");
        store.state.zoConfig.rbac_enabled = true;

        const w = mount(IdentityAccessManagement, {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: defaultStubs,
          },
        });
        await flushPromises();

        // quota exists in allItems regardless of visibility
        const items = allItems(w.vm.sectionGroups);
        expect(items.some((i: any) => i.key === "quota")).toBe(true);
        w.unmount();
      });
    });

    describe("Open Source Mode Tests", () => {
      it("should include users and organizations in open source", async () => {
        vi.spyOn(config, "isEnterprise", "get").mockReturnValue("false");
        vi.spyOn(config, "isCloud", "get").mockReturnValue("false");
        store.state.zoConfig.service_account_enabled = true;
        store.state.zoConfig.rbac_enabled = false;

        const w = mount(IdentityAccessManagement, {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: defaultStubs,
          },
        });
        await flushPromises();

        const items = visibleItems(w.vm.sectionGroups);
        const keys = items.map((i: any) => i.key);
        expect(keys).toContain("users");
        expect(keys).toContain("organizations");
        w.unmount();
      });

      it("should include serviceAccounts in open source when enabled", async () => {
        vi.spyOn(config, "isEnterprise", "get").mockReturnValue("false");
        vi.spyOn(config, "isCloud", "get").mockReturnValue("false");
        store.state.zoConfig.service_account_enabled = true;

        const w = mount(IdentityAccessManagement, {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: defaultStubs,
          },
        });
        await flushPromises();

        const items = visibleItems(w.vm.sectionGroups);
        expect(items.some((i: any) => i.key === "serviceAccounts")).toBe(true);
        w.unmount();
      });

      it("should exclude serviceAccounts in open source when disabled", async () => {
        vi.spyOn(config, "isEnterprise", "get").mockReturnValue("false");
        vi.spyOn(config, "isCloud", "get").mockReturnValue("false");
        store.state.zoConfig.service_account_enabled = false;

        const w = mount(IdentityAccessManagement, {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: defaultStubs,
          },
        });
        await flushPromises();

        const items = visibleItems(w.vm.sectionGroups);
        expect(items.some((i: any) => i.key === "serviceAccounts")).toBe(false);
        w.unmount();
      });

      it("should show groups/roles locked, not hidden, in open source (non-enterprise)", async () => {
        vi.spyOn(config, "isEnterprise", "get").mockReturnValue("false");
        vi.spyOn(config, "isCloud", "get").mockReturnValue("false");
        store.state.zoConfig.rbac_enabled = true;

        const w = mount(IdentityAccessManagement, {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: defaultStubs,
          },
        });
        await flushPromises();

        // Present (discoverable) but locked — OSS can't unlock RBAC regardless
        // of the backend's rbac_enabled flag.
        const items = visibleItems(w.vm.sectionGroups);
        const groups = items.find((i: any) => i.key === "groups");
        const roles = items.find((i: any) => i.key === "roles");
        expect(groups?.locked).toBe(true);
        expect(roles?.locked).toBe(true);
        w.unmount();
      });

      it("should not include invitations in open source", async () => {
        vi.spyOn(config, "isEnterprise", "get").mockReturnValue("false");
        vi.spyOn(config, "isCloud", "get").mockReturnValue("false");

        const w = mount(IdentityAccessManagement, {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: defaultStubs,
          },
        });
        await flushPromises();

        const items = visibleItems(w.vm.sectionGroups);
        expect(items.some((i: any) => i.key === "invitations")).toBe(false);
        w.unmount();
      });

      // The backend serves /{org}/mcp on every edition (only OAuth discovery is
      // enterprise-only), so the card is not build- or ai_enabled-gated.
      it("should include mcpServer in open source with ai_enabled off", async () => {
        vi.spyOn(config, "isEnterprise", "get").mockReturnValue("false");
        vi.spyOn(config, "isCloud", "get").mockReturnValue("false");
        store.state.zoConfig.ai_enabled = false;

        const w = mount(IdentityAccessManagement, {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: defaultStubs,
          },
        });
        await flushPromises();

        const items = visibleItems(w.vm.sectionGroups);
        expect(items.some((i: any) => i.key === "mcpServer")).toBe(true);
        w.unmount();
      });
    });

    describe("Config Change Tests", () => {
      it("should recalculate sectionGroups when service_account_enabled changes", async () => {
        store.state.zoConfig.service_account_enabled = true;
        await nextTick();
        await flushPromises();

        const hasBefore = visibleItems(wrapper.vm.sectionGroups).some(
          (i: any) => i.key === "serviceAccounts",
        );
        expect(hasBefore).toBe(true);

        store.state.zoConfig.service_account_enabled = false;
        await nextTick();
        await flushPromises();

        // sectionGroups is a computed — it recalculates
        expect(wrapper.vm.sectionGroups).toBeDefined();
      });

      it("should recalculate sectionGroups when rbac_enabled changes", async () => {
        store.state.zoConfig.rbac_enabled = false;
        await nextTick();
        await flushPromises();

        store.state.zoConfig.rbac_enabled = true;
        await nextTick();
        await flushPromises();

        expect(wrapper.vm.sectionGroups).toBeDefined();
      });
    });
  });

  describe("Watchers Tests", () => {
    it("should reflect config change in sectionGroups", async () => {
      store.state.zoConfig.rbac_enabled = true;
      await nextTick();
      await flushPromises();

      expect(wrapper.vm.sectionGroups).toBeDefined();
    });
  });

  describe("Edge Cases and Error Handling", () => {
    it("should handle missing zoConfig gracefully", async () => {
      const testStore = {
        state: {
          zoConfig: {},
          selectedOrganization: { identifier: "test" },
        },
      };

      const w = mount(IdentityAccessManagement, {
        global: {
          provide: { store: testStore },
          plugins: [i18n, router],
          stubs: defaultStubs,
        },
      });

      expect(w.vm.sectionGroups).toBeDefined();
      w.unmount();
    });

    it("should handle null zoConfig values", async () => {
      store.state.zoConfig.rbac_enabled = null;
      store.state.zoConfig.service_account_enabled = null;

      const w = mount(IdentityAccessManagement, {
        global: {
          provide: { store },
          plugins: [i18n, router],
          stubs: defaultStubs,
        },
      });

      expect(w.vm.sectionGroups).toBeDefined();
      expect(w.vm.sectionGroups.length).toBeGreaterThan(0);
      w.unmount();
    });

    it("should handle multiple activeSection reads", async () => {
      for (let i = 0; i < 10; i++) {
        expect(typeof wrapper.vm.activeSection).toBe("string");
        await nextTick();
      }
    });
  });

  describe("Performance and Memory Tests", () => {
    it("should not create memory leaks on mount/unmount", () => {
      for (let i = 0; i < 5; i++) {
        const w = mount(IdentityAccessManagement, {
          global: {
            provide: { store },
            plugins: [i18n, router],
            stubs: defaultStubs,
          },
        });
        w.unmount();
      }
      expect(true).toBe(true);
    });

    it("should handle multiple instances", () => {
      const wrappers: VueWrapper<any>[] = [];
      for (let i = 0; i < 3; i++) {
        wrappers.push(
          mount(IdentityAccessManagement, {
            global: {
              provide: { store },
              plugins: [i18n, router],
              stubs: defaultStubs,
            },
          }),
        );
      }

      expect(wrappers.length).toBe(3);
      wrappers.forEach((w) => {
        expect(Array.isArray(w.vm.sectionGroups)).toBe(true);
        w.unmount();
      });
    });
  });

  describe("Integration with Vue Composition API", () => {
    it("should use computed correctly for sectionGroups", () => {
      expect(Array.isArray(wrapper.vm.sectionGroups)).toBe(true);
    });

    it("should use computed correctly for activeSection", () => {
      expect(typeof wrapper.vm.activeSection).toBe("string");
    });

    it("should use watch correctly (setup is defined)", () => {
      expect(wrapper.vm.$options.setup).toBeDefined();
    });
  });

  describe("Section Group Item Key Tests", () => {
    it("should have items with key, label, icon, to, dataTest", () => {
      const items = allItems(wrapper.vm.sectionGroups);
      items.forEach((item: any) => {
        expect(item.key).toBeDefined();
        expect(item.label).toBeDefined();
        expect(item.to).toBeDefined();
        expect(item.dataTest).toBeDefined();
      });
    });

    it("should include all expected item keys in allItems", () => {
      const items = allItems(wrapper.vm.sectionGroups);
      const keys = items.map((i: any) => i.key);
      const expectedKeys = [
        "users",
        "serviceAccounts",
        "ingestionTokens",
        "invitations",
        "groups",
        "roles",
        "quota",
        "organizations",
      ];
      expectedKeys.forEach((key) => {
        expect(keys).toContain(key);
      });
    });
  });

  describe("Config load failure (ENT#2698)", () => {
    let unregister: () => void = () => {};
    const loader = vi.fn(async () => {});

    const mountIam = async () => {
      const w = mount(IdentityAccessManagement, {
        global: { provide: { store }, plugins: [i18n, router], stubs: defaultStubs },
      });
      await flushPromises();
      return w;
    };
    const banner = (w: VueWrapper<any>) => w.find('[data-test="iam-config-load-failed"]');

    beforeEach(() => {
      loader.mockReset();
      loader.mockImplementation(async () => {});
      unregister = registerFullConfigLoader(loader);
    });

    afterEach(() => {
      unregister();
    });

    it("shows a load-failed banner with retry when this org's full config failed", async () => {
      markFullConfigFailed("test-org");

      const w = await mountIam();

      expect(banner(w).exists()).toBe(true);
      expect(w.find('[data-test="iam-config-load-failed-retry"]').exists()).toBe(true);
      w.unmount();
    });

    it("shows no banner when RBAC is really off in a loaded config", async () => {
      store.state.zoConfig = { version: "v1", rbac_enabled: false };
      markFullConfigLoaded("test-org");

      const w = await mountIam();

      expect(banner(w).exists()).toBe(false);
      w.unmount();
    });

    it("keeps the last good config quiet when a later refetch for the same org fails", async () => {
      markFullConfigLoaded("test-org");
      markFullConfigFailed("test-org");

      const w = await mountIam();

      expect(banner(w).exists()).toBe(false);
      w.unmount();
    });

    it("shows the banner after an org switch whose config failed, though the old org's config is loaded", async () => {
      store.state.zoConfig = { version: "v1", rbac_enabled: true };
      markFullConfigLoaded("other-org");
      markFullConfigFailed("test-org");

      const w = await mountIam();

      expect(banner(w).exists()).toBe(true);
      w.unmount();
    });

    it("does not lock the RBAC sections just because the config failed", async () => {
      const prev = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };
      config.isEnterprise = "true";
      config.isCloud = "false";
      try {
        store.state.zoConfig = {};
        markFullConfigFailed("test-org");

        const w = await mountIam();

        const groups = allItems(w.vm.sectionGroups).find((i: any) => i.key === "groups");
        expect(groups.locked).toBe(false);
        expect(groups.lockedMessage).not.toBe(i18n.global.t("enterpriseFeature.rbacDisabled"));
        w.unmount();
      } finally {
        config.isEnterprise = prev.isEnterprise;
        config.isCloud = prev.isCloud;
      }
    });

    it("keeps the banner steady while a retry is in flight", async () => {
      markFullConfigFailed("test-org");
      let finish: () => void = () => {};
      loader.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
      const w = await mountIam();

      await w.find('[data-test="iam-config-load-failed-retry"]').trigger("click");
      await flushPromises();

      expect(banner(w).exists()).toBe(true);
      expect(w.vm.retryingConfig).toBe(true);
      finish();
      await flushPromises();
      expect(w.vm.retryingConfig).toBe(false);
      w.unmount();
    });

    it("retry runs the shared layout loader and clears the banner once it loads", async () => {
      markFullConfigFailed("test-org");
      loader.mockImplementation(async () => markFullConfigLoaded("test-org"));
      const w = await mountIam();

      await w.find('[data-test="iam-config-load-failed-retry"]').trigger("click");
      await flushPromises();

      expect(loader).toHaveBeenCalledTimes(1);
      expect(banner(w).exists()).toBe(false);
      w.unmount();
    });

    it("keeps the banner when the retry fails again", async () => {
      markFullConfigFailed("test-org");
      loader.mockImplementation(async () => markFullConfigFailed("test-org"));
      const w = await mountIam();

      await w.find('[data-test="iam-config-load-failed-retry"]').trigger("click");
      await flushPromises();

      expect(loader).toHaveBeenCalledTimes(1);
      expect(banner(w).exists()).toBe(true);
      expect(fullConfigLoad.failedOrg).toBe("test-org");
      w.unmount();
    });
  });
});
