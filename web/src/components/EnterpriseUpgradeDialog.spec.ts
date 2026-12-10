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

import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { nextTick } from "vue";
import i18n from "@/locales";

// ── Mocks ─────────────────────────────────────────────────────────────────────

// Mock aws-exports so we can flip Cloud / Enterprise flags between tests.
vi.mock("@/aws-exports", () => ({
  default: {
    isCloud: "false",
    isEnterprise: "false",
  },
}));

// Mock license_server service.
const mockGetLicense = vi.fn();
vi.mock("@/services/license_server", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_license: (...args: any[]) => mockGetLicense(...args),
    },
  });
});

// Mock the lazy chart renderer so the component does not try to load echarts.
vi.mock("@/components/dashboards/panels/ChartRenderer.vue", () => ({
  default: {
    name: "ChartRenderer",
    template: '<div data-test-stub="chart-renderer"></div>',
    props: ["data"],
  },
}));

// Mock vue-router.
const mockRouterPush = vi.fn();
vi.mock("vue-router", () => ({
  useRouter: () => ({
    push: mockRouterPush,
    currentRoute: { value: { query: { org_identifier: "acme" } } },
  }),
}));

// Whether the user has the assistant; the composable's own rule is pinned in its spec.
const autobot = vi.hoisted(() => ({ available: false }));
vi.mock("@/composables/useAutobotAvailable", async () => {
  const { computed, reactive } = await import("vue");
  const state = reactive(autobot);
  return { useAutobotAvailable: () => computed(() => state.available) };
});

// Mock toast (exercised by navigateToLicense error path).
const mockNotify = vi.fn();
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockNotify(...args),
}));

import config from "@/aws-exports";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import EnterpriseUpgradeDialog from "@/components/EnterpriseUpgradeDialog.vue";
import enUS from "@/locales/languages/en-US.json";
import {
  ALL_FEATURE_KEYS,
  checkFeatureAccess,
  featureDocsUrl,
  offeredFeatureKeys,
} from "@/utils/enterpriseFeatures";

const OSS_CONTEXT = { isEnterprise: false, isCloud: false, rbac: true };

// ── Shared store fixture ──────────────────────────────────────────────────────

const buildStore = (overrides: Record<string, any> = {}) => ({
  state: {
    zoConfig: {
      ingestion_quota: 200,
      ingestion_quota_used: 12,
      meta_org: "default",
      ingestion_history: [],
      ...(overrides.zoConfig || {}),
    },
    organizations: overrides.organizations ?? [
      {
        identifier: "default",
        id: 1,
        name: "Default Org",
        ingest_threshold: 100,
        search_threshold: 100,
      },
    ],
    userInfo: { email: "vaidehi@openobserve.ai" },
    ...overrides,
  },
  dispatch: vi.fn().mockResolvedValue({}),
  commit: vi.fn(),
});

let mockStore = buildStore();

// A serialized LicenseResponse; evaluated_at 0 carries the backend's synthesised decision.
const licenseResponse = (
  ingestion: { typ: string; value: number },
  expired: boolean,
  evaluatedAt: number,
  limitTodayGb: number | null,
) => {
  const decision = {
    search_allowed: true,
    blocks: [],
    exceeded_days: 0,
    allowed_days: 3,
    limit_today_gb: limitTodayGb,
    used_today_gb: 0,
    waiver_ids_applied: [],
  };
  return {
    key: "anonymised-key",
    license: { limits: { Ingestion: ingestion } },
    installation_id: "inst_test",
    expired,
    ingestion_used: 0,
    ingestion_exceeded: 0,
    waivers: [],
    decision,
    base: decision,
    evaluated_at: evaluatedAt,
    env_key_active: false,
    env_key_in_use: false,
    can_update_license: true,
  };
};

vi.mock("vuex", async () => {
  const actual = await vi.importActual<typeof import("vuex")>("vuex");
  return {
    ...actual,
    useStore: () => mockStore,
  };
});

// ── Test mount helper ─────────────────────────────────────────────────────────

const createWrapper = (props: Record<string, any> = {}) =>
  mount(EnterpriseUpgradeDialog, {
    props: { modelValue: true, ...props },
    global: {
      plugins: [i18n],
      stubs: {
        ODialog: {
          name: "ODialog",
          template: '<div data-test-stub="o-dialog" v-if="open"><slot /></div>',
          props: ["open", "showClose", "width"],
          emits: ["update:open"],
        },
        OButton: {
          name: "OButton",
          template:
            '<button data-test-stub="o-button" :data-variant="variant" @click="$emit(\'click\')"><slot /><slot name="icon-right" /></button>',
          props: ["variant", "size", "disabled", "loading"],
          emits: ["click"],
        },
        OIcon: {
          template: '<i data-test-stub="OIcon" :data-name="name"></i>',
          props: ["name", "size"],
        },
      },
    },
  });

// ── windows.open spy ──────────────────────────────────────────────────────────

let openSpy: any;

beforeEach(() => {
  // Reset feature flags to Open Source by default for each test.
  (config as any).isCloud = "false";
  (config as any).isEnterprise = "false";

  mockStore = buildStore();
  autobot.available = false;
  mockGetLicense.mockReset();
  mockRouterPush.mockReset();
  mockNotify.mockReset();

  localStorage.clear();
  useHideEnterpriseFeatures().setHidden(false);

  openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("EnterpriseUpgradeDialog", () => {
  describe("Mounting & component identity", () => {
    it("mounts successfully when modelValue is true", () => {
      const wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
      expect(wrapper.find('[data-test-stub="o-dialog"]').exists()).toBe(true);
    });

    it("hides dialog content when modelValue is false", () => {
      const wrapper = createWrapper({ modelValue: false });
      expect(wrapper.find('[data-test-stub="o-dialog"]').exists()).toBe(false);
    });

    it("has the correct component name", () => {
      const wrapper = createWrapper();
      expect(wrapper.vm.$options.name).toBe("EnterpriseUpgradeDialog");
    });

    it("syncs showDialog when the modelValue prop changes", async () => {
      const wrapper = createWrapper({ modelValue: false });
      await wrapper.setProps({ modelValue: true });
      expect((wrapper.vm as any).showDialog).toBe(true);

      await wrapper.setProps({ modelValue: false });
      expect((wrapper.vm as any).showDialog).toBe(false);
    });
  });

  describe("dialogConfig — Open Source variant (default)", () => {
    it("renders the open source hero title and offer text", () => {
      const wrapper = createWrapper();
      const cfg = (wrapper.vm as any).dialogConfig;
      expect(cfg.heroTitle).toBeTruthy();
      expect(cfg.primaryButtonText).toBeTruthy();
      expect(cfg.showPrimaryButton).toBe(true);
      // No special flags
      expect(cfg.isCloudLayout).toBeFalsy();
      expect(cfg.showContactSales).toBeFalsy();
      expect(cfg.isLicensed).toBeFalsy();
      expect(cfg.showLicenseNote).toBeFalsy();
    });

    it("shows the hero panel for non-Cloud layouts", () => {
      const wrapper = createWrapper();
      expect(wrapper.find(".hero-panel").exists()).toBe(true);
      expect(wrapper.find(".cloud-layout").exists()).toBe(false);
    });

    it("shows the standard 2-column features list (not cloud 3-column)", () => {
      const wrapper = createWrapper();
      expect(wrapper.find('[data-test="enterprise-upgrade-features-list-cloud"]').exists()).toBe(
        false,
      );
      expect(wrapper.find('[data-test="enterprise-upgrade-features-list-standard"]').exists()).toBe(
        true,
      );
    });
  });

  describe("dialogConfig — Cloud variant", () => {
    beforeEach(() => {
      (config as any).isCloud = "true";
      (config as any).isEnterprise = "true"; // Cloud has both true
    });

    it("marks dialog as cloud layout", () => {
      const wrapper = createWrapper();
      const cfg = (wrapper.vm as any).dialogConfig;
      expect(cfg.isCloudLayout).toBe(true);
      expect(cfg.badgeIcon).toBe("bolt");
      expect(cfg.primaryButtonIcon).toBe("support-agent");
      expect(cfg.showPrimaryButton).toBe(true);
    });

    it("words the offer for a Cloud customer, with no download or own-environment claim", () => {
      const cfg = (createWrapper().vm as any).dialogConfig;
      for (const text of [cfg.offerText, cfg.badgeText, cfg.primaryButtonText]) {
        expect(text.toLowerCase()).not.toContain("download");
        expect(text.toLowerCase()).not.toContain("your own environment");
      }
      expect(cfg.primaryButtonText).toBe("Contact us");
    });

    it("hides the hero panel and shows the cloud 3-column layout", () => {
      const wrapper = createWrapper();
      expect(wrapper.find(".hero-panel").exists()).toBe(false);
      expect(wrapper.find(".cloud-layout").exists()).toBe(true);
      expect(wrapper.find('[data-test="enterprise-upgrade-features-list-cloud"]').exists()).toBe(
        true,
      );
    });
  });

  describe("dialogConfig — Enterprise without license", () => {
    beforeEach(() => {
      (config as any).isEnterprise = "true";
      (config as any).isCloud = "false";
      mockStore = buildStore({
        zoConfig: {
          license_expiry: 0, // hasLicense === false
          ingestion_quota: 250,
          ingestion_quota_used: 80,
          ingestion_history: [],
          meta_org: "default",
        },
      });
    });

    it("flags showLicenseNote, showPrimaryButton and showUsageIndicator", () => {
      const wrapper = createWrapper();
      const cfg = (wrapper.vm as any).dialogConfig;
      expect(cfg.showLicenseNote).toBe(true);
      expect(cfg.showPrimaryButton).toBe(true);
      expect(cfg.showUsageIndicator).toBe(true);
      expect(cfg.badgeIcon).toBe("data_usage");
      expect(cfg.primaryButtonIcon).toBe("key");
      expect(cfg.usagePercentage).toBe(80);
    });

    it("falls back to default quota (50) when zoConfig.ingestion_quota is undefined", () => {
      mockStore = buildStore({
        zoConfig: {
          license_expiry: 0,
          // no ingestion_quota
          meta_org: "default",
          ingestion_history: [],
        },
      });
      const wrapper = createWrapper();
      const cfg = (wrapper.vm as any).dialogConfig;
      // Just assert that badgeText contains the fallback quota value
      expect(cfg.badgeText).toContain("50");
    });

    it("respects an explicit quota of 0 via nullish coalescing", () => {
      mockStore = buildStore({
        zoConfig: {
          license_expiry: 0,
          ingestion_quota: 0,
          meta_org: "default",
          ingestion_history: [],
        },
      });
      const wrapper = createWrapper();
      const cfg = (wrapper.vm as any).dialogConfig;
      expect(cfg.badgeText).toContain("0");
    });
  });

  describe("dialogConfig — Enterprise with license", () => {
    beforeEach(() => {
      (config as any).isEnterprise = "true";
      (config as any).isCloud = "false";
      mockStore = buildStore({
        zoConfig: {
          license_expiry: 1893456000,
          ingestion_quota: 200,
          ingestion_quota_used: 5,
          meta_org: "default",
          ingestion_history: [],
        },
      });
      mockGetLicense.mockResolvedValue({
        data: {
          license: { limits: { Ingestion: { value: 500, typ: "Limited" } } },
          ingestion_used: 42,
        },
      });
    });

    it("flags isLicensed, showContactSales and showUsageIndicator", () => {
      const wrapper = createWrapper();
      const cfg = (wrapper.vm as any).dialogConfig;
      expect(cfg.isLicensed).toBe(true);
      expect(cfg.showContactSales).toBe(true);
      expect(cfg.showUsageIndicator).toBe(true);
      expect(cfg.badgeIcon).toBe("verified");
      expect(cfg.primaryButtonIcon).toBe("key");
    });

    it("fetches license data when the dialog becomes visible", async () => {
      const wrapper = createWrapper({ modelValue: false });
      expect(mockGetLicense).not.toHaveBeenCalled();

      await wrapper.setProps({ modelValue: true });
      await flushPromises();

      expect(mockGetLicense).toHaveBeenCalledTimes(1);
      expect((wrapper.vm as any).licenseData).toEqual({
        license: { limits: { Ingestion: { value: 500, typ: "Limited" } } },
        ingestion_used: 42,
      });
      expect((wrapper.vm as any).isLoadingLicense).toBe(false);
    });

    it("badges the limit in force, not the licensed one, once a key has expired", async () => {
      mockGetLicense.mockResolvedValueOnce({
        data: {
          license: { limits: { Ingestion: { value: 200, typ: "PerDayCount" } } },
          decision: { limit_today_gb: 50 },
          evaluated_at: 1,
          ingestion_used: 0,
        },
      });
      const wrapper = createWrapper({ modelValue: false });
      await wrapper.setProps({ modelValue: true });
      await flushPromises();

      expect((wrapper.vm as any).dialogConfig.badgeText).toContain("50");
    });

    it("badges the free limit on an expired Unlimited key before the decision is evaluated", async () => {
      mockGetLicense.mockResolvedValueOnce({
        data: licenseResponse({ typ: "Unlimited", value: 0 }, true, 0, null),
      });
      const wrapper = createWrapper({ modelValue: false });
      await wrapper.setProps({ modelValue: true });
      await flushPromises();

      expect((wrapper.vm as any).dialogConfig.badgeText).toContain("50");
    });

    it("uses unlimited badge text when no ingestion limit is set in license", async () => {
      mockGetLicense.mockResolvedValueOnce({
        data: {
          license: { limits: { Ingestion: { value: 0, typ: "Unlimited" } } },
          ingestion_used: 0,
        },
      });
      // Open the dialog after mount so the showDialog watcher fires fetchLicenseData.
      const wrapper = createWrapper({ modelValue: false });
      await wrapper.setProps({ modelValue: true });
      await flushPromises();

      const cfg = (wrapper.vm as any).dialogConfig;
      // Unlimited text is loaded from locale, just ensure it is non-empty and
      // does not embed a numeric limit.
      expect(cfg.badgeText).toBeTruthy();
      expect((wrapper.vm as any).isIngestionUnlimited).toBe(true);
    });

    it("falls back to default license data when the API call fails", async () => {
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockGetLicense.mockRejectedValueOnce(new Error("boom"));

      const wrapper = createWrapper({ modelValue: false });
      await wrapper.setProps({ modelValue: true });
      await flushPromises();

      expect(consoleSpy).toHaveBeenCalled();
      expect((wrapper.vm as any).licenseData).toEqual({
        license: { limits: { Ingestion: { typ: "Unlimited", value: 0 } } },
        ingestion_used: 0,
      });
      expect((wrapper.vm as any).isLoadingLicense).toBe(false);
    });
  });

  describe("Feature lists", () => {
    it("exposes coreFeatures and one enterprise entry per feature the edition offers", () => {
      const wrapper = createWrapper();
      const vm = wrapper.vm as any;
      expect(Array.isArray(vm.coreFeatures)).toBe(true);
      expect(vm.coreFeatures.length).toBe(11);
      expect(Array.isArray(vm.enterpriseFeatures)).toBe(true);
      expect(vm.enterpriseFeatures.map((f: any) => f.key)).toEqual(offeredFeatureKeys(OSS_CONTEXT));
      expect(vm.enterpriseFeatures.length).toBe(ALL_FEATURE_KEYS.length);
    });

    it("also lists a feature the build already allows, marked as not locked", () => {
      const features = (createWrapper().vm as any).enterpriseFeatures;
      expect(features.find((f: any) => f.key === "nodes")?.locked).toBe(false);
      expect(features.find((f: any) => f.key === "incidents")?.locked).toBe(true);
    });

    it("renders one feature-list-item per enterprise feature in Open Source layout", () => {
      const wrapper = createWrapper();
      const items = wrapper.findAll('[data-test="enterprise-upgrade-feature-item"]');
      expect(items.length).toBe(offeredFeatureKeys(OSS_CONTEXT).length);
    });

    it("renders core + enterprise features for the Cloud layout", () => {
      (config as any).isCloud = "true";
      (config as any).isEnterprise = "false";
      const wrapper = createWrapper();
      const items = wrapper.findAll('[data-test="enterprise-upgrade-feature-item"]');
      // Cloud renders 11 core + every feature it offers, included or not.
      const cloud = { isEnterprise: false, isCloud: true, rbac: true };
      expect(items.length).toBe(11 + offeredFeatureKeys(cloud).length);
      expect(offeredFeatureKeys(cloud)).not.toContain("cipherKeys");
    });
  });

  describe("openDocsLink", () => {
    it("opens the generic docs URL for Open Source", () => {
      const wrapper = createWrapper();
      (wrapper.vm as any).openDocsLink();
      expect(openSpy).toHaveBeenCalledWith("https://o2.ws/ent_install_guide", "_blank");
    });

    it("opens the license guide for Enterprise without license", () => {
      (config as any).isEnterprise = "true";
      mockStore = buildStore({ zoConfig: { license_expiry: 0 } });
      const wrapper = createWrapper();
      (wrapper.vm as any).openDocsLink();
      expect(openSpy).toHaveBeenCalledWith("https://o2.ws/license_guide", "_blank");
    });

    it("opens the enterprise installation guide for Cloud", () => {
      (config as any).isEnterprise = "true";
      (config as any).isCloud = "true";
      const wrapper = createWrapper();
      (wrapper.vm as any).openDocsLink();
      expect(openSpy).toHaveBeenCalledWith("https://o2.ws/ent_install_guide", "_blank");
    });

    it("opens the default docs URL when Enterprise has a license", () => {
      (config as any).isEnterprise = "true";
      mockStore = buildStore({
        zoConfig: { license_expiry: 1893456000 },
      });
      mockGetLicense.mockResolvedValue({
        data: { license: { limits: { Ingestion: { value: 1 } } }, ingestion_used: 0 },
      });
      const wrapper = createWrapper();
      (wrapper.vm as any).openDocsLink();
      expect(openSpy).toHaveBeenCalledWith("https://openobserve.ai/docs/", "_blank");
    });
  });

  describe("Standalone helpers", () => {
    it("openDownloadPage opens the download URL", () => {
      const wrapper = createWrapper();
      (wrapper.vm as any).openDownloadPage();
      expect(openSpy).toHaveBeenCalledWith("https://o2.ws/download_resources", "_blank");
    });

    it("contactSales opens the contact us URL", () => {
      const wrapper = createWrapper();
      (wrapper.vm as any).contactSales();
      expect(openSpy).toHaveBeenCalledWith("https://o2.ws/contact_us", "_blank");
    });

    it("clicking a locked feature opens its in-product page and closes the dialog", async () => {
      openSpy.mockClear();
      const wrapper = createWrapper();
      const keys = offeredFeatureKeys(OSS_CONTEXT);
      const index = keys.findIndex(
        (key) => !!featureDocsUrl(key) && !checkFeatureAccess(key, OSS_CONTEXT).allowed,
      );
      expect(index).toBeGreaterThanOrEqual(0);
      const items = wrapper.findAll('[data-test="enterprise-upgrade-feature-item"]');
      await items[index].trigger("click");
      expect(openSpy).not.toHaveBeenCalled();
      expect(mockRouterPush).toHaveBeenCalledWith({
        name: "enterpriseFeatureLocked",
        query: { feature: keys[index], org_identifier: "acme", source: "dialog" },
      });
      expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([false]);
    });

    it("clicking a feature the build allows opens its docs in a new tab and keeps the dialog", async () => {
      openSpy.mockClear();
      const wrapper = createWrapper();
      const keys = offeredFeatureKeys(OSS_CONTEXT);
      const index = keys.indexOf("nodes");
      expect(checkFeatureAccess("nodes", OSS_CONTEXT).allowed).toBe(true);
      const items = wrapper.findAll('[data-test="enterprise-upgrade-feature-item"]');
      expect(
        items[index].find('[data-test="enterprise-upgrade-feature-external-link"]').exists(),
      ).toBe(true);
      await items[index].trigger("click");
      expect(openSpy).toHaveBeenCalledWith(featureDocsUrl("nodes"), "_blank");
      expect(mockRouterPush).not.toHaveBeenCalled();
    });

    it("clicking an allowed feature without a docs page opens its in-product page", async () => {
      (config as any).isEnterprise = "true";
      openSpy.mockClear();
      const wrapper = createWrapper();
      const context = { isEnterprise: true, isCloud: false, rbac: true };
      const keys = offeredFeatureKeys(context);
      expect(featureDocsUrl("passwordPolicy")).toBeUndefined();
      const items = wrapper.findAll('[data-test="enterprise-upgrade-feature-item"]');
      await items[keys.indexOf("passwordPolicy")].trigger("click");
      expect(openSpy).not.toHaveBeenCalled();
      expect(mockRouterPush).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "enterpriseFeatureLocked",
          query: expect.objectContaining({ feature: "passwordPolicy", source: "dialog" }),
        }),
      );
    });

    it("sends every locked row to its in-product page", async () => {
      openSpy.mockClear();
      const wrapper = createWrapper();
      const keys = offeredFeatureKeys(OSS_CONTEXT);
      const items = wrapper.findAll('[data-test="enterprise-upgrade-feature-item"]');
      for (const [index, key] of keys.entries()) {
        if (checkFeatureAccess(key, OSS_CONTEXT).allowed) continue;
        mockRouterPush.mockClear();
        await items[index].trigger("click");
        expect(mockRouterPush).toHaveBeenCalledWith(
          expect.objectContaining({
            name: "enterpriseFeatureLocked",
            query: expect.objectContaining({ feature: key, source: "dialog" }),
          }),
        );
      }
      expect(openSpy).not.toHaveBeenCalled();
    });

    it("renders each feature row as an OButton row so the keyboard can open it", () => {
      const wrapper = createWrapper();
      const rows = wrapper.findAll('[data-test="enterprise-upgrade-feature-item"]');
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.element.tagName).toBe("BUTTON");
        expect(row.attributes("data-variant")).toBe("row");
      }
    });

    it.each([
      ["standard", "false"],
      ["cloud", "true"],
    ])("lists every offered feature in the %s layout on an Enterprise build", (_, cloud) => {
      (config as any).isEnterprise = "true";
      (config as any).isCloud = cloud;
      const wrapper = createWrapper();
      const context = { isEnterprise: true, isCloud: cloud === "true", rbac: true };
      expect(wrapper.find('[data-test="enterprise-upgrade-features-empty"]').exists()).toBe(false);
      expect(wrapper.findAll('[data-test="enterprise-upgrade-feature-item"]').length).toBe(
        (cloud === "true" ? 11 : 0) + offeredFeatureKeys(context).length,
      );
    });

    const autobotCard = (wrapper: ReturnType<typeof createWrapper>) =>
      wrapper
        .findAll('[data-test="enterprise-upgrade-feature-item"]')
        .find((item) =>
          item
            .get('[data-test="enterprise-upgrade-feature-name"]')
            .text()
            .startsWith(enUS.brand.askAutobot),
        )!;

    it("opens Home's assistant tab in the app from the assistant card when the user has it", async () => {
      (config as any).isEnterprise = "true";
      mockStore = buildStore({
        zoConfig: { license_expiry: 1893456000 },
        selectedOrganization: { identifier: "acme" },
      });
      autobot.available = true;
      const wrapper = createWrapper();
      const card = autobotCard(wrapper);
      expect(card.find('[data-test="enterprise-upgrade-feature-external-link"]').exists()).toBe(
        false,
      );
      openSpy.mockClear();
      await card.trigger("click");
      expect(openSpy).not.toHaveBeenCalled();
      expect(mockRouterPush).toHaveBeenCalledWith({
        name: "home",
        query: { org_identifier: "acme", home_tab: "ai" },
      });
      expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual([false]);
    });

    it("sends the assistant card to its in-product page when the user does not have the assistant", async () => {
      const wrapper = createWrapper();
      const card = autobotCard(wrapper);
      expect(card.find('[data-test="enterprise-upgrade-feature-external-link"]').exists()).toBe(
        false,
      );
      openSpy.mockClear();
      await card.trigger("click");
      expect(openSpy).not.toHaveBeenCalled();
      expect(mockRouterPush).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "enterpriseFeatureLocked",
          query: expect.objectContaining({ feature: "aiAssistant", source: "dialog" }),
        }),
      );
    });

    it("getProgressColor returns red for >= 80, orange for 60-79, green for < 60", () => {
      const wrapper = createWrapper();
      const vm = wrapper.vm as any;
      expect(vm.getProgressColor(95)).toBe("red");
      expect(vm.getProgressColor(80)).toBe("red");
      expect(vm.getProgressColor(75)).toBe("orange");
      expect(vm.getProgressColor(60)).toBe("orange");
      expect(vm.getProgressColor(40)).toBe("green");
      expect(vm.getProgressColor(0)).toBe("green");
    });
  });

  describe("handlePrimaryButtonClick", () => {
    it("opens the download page for Open Source", () => {
      const wrapper = createWrapper();
      (wrapper.vm as any).handlePrimaryButtonClick();
      expect(openSpy).toHaveBeenCalledWith("https://o2.ws/download_resources", "_blank");
    });

    it("opens the contact page for Cloud, not a download", () => {
      (config as any).isCloud = "true";
      (config as any).isEnterprise = "true";
      const wrapper = createWrapper();
      (wrapper.vm as any).handlePrimaryButtonClick();
      expect(openSpy).toHaveBeenCalledWith("https://o2.ws/contact_us", "_blank");
    });

    it("navigates to the license page for Enterprise without license", () => {
      (config as any).isEnterprise = "true";
      mockStore = buildStore({ zoConfig: { license_expiry: 0, meta_org: "default" } });
      const wrapper = createWrapper();
      (wrapper.vm as any).handlePrimaryButtonClick();
      expect(mockRouterPush).toHaveBeenCalledWith({
        name: "license",
        query: { org_identifier: "default" },
      });
    });

    it("navigates to the license page for Enterprise with license", () => {
      (config as any).isEnterprise = "true";
      mockStore = buildStore({
        zoConfig: { license_expiry: 1893456000, meta_org: "default" },
      });
      mockGetLicense.mockResolvedValue({
        data: { license: { limits: { Ingestion: { value: 1 } } }, ingestion_used: 0 },
      });
      const wrapper = createWrapper();
      (wrapper.vm as any).handlePrimaryButtonClick();
      expect(mockRouterPush).toHaveBeenCalledWith({
        name: "license",
        query: { org_identifier: "default" },
      });
    });
  });

  describe("navigateToLicense", () => {
    beforeEach(() => {
      (config as any).isEnterprise = "true";
    });

    it("dispatches setSelectedOrganization, emits update:modelValue=false, and pushes router", () => {
      mockStore = buildStore({
        zoConfig: { license_expiry: 0, meta_org: "default" },
      });
      const wrapper = createWrapper();

      (wrapper.vm as any).navigateToLicense();

      expect(mockStore.dispatch).toHaveBeenCalledWith(
        "setSelectedOrganization",
        expect.objectContaining({
          identifier: "default",
          id: 1,
          label: "Default Org",
        }),
      );

      const events = wrapper.emitted("update:modelValue");
      expect(events).toBeTruthy();
      expect(events![events!.length - 1]).toEqual([false]);

      expect(mockRouterPush).toHaveBeenCalledWith({
        name: "license",
        query: { org_identifier: "default" },
      });
      expect(mockNotify).not.toHaveBeenCalled();
    });

    it("shows a negative notification when the meta org is not accessible", () => {
      mockStore = buildStore({
        zoConfig: { license_expiry: 0, meta_org: "other_meta" },
        organizations: [{ identifier: "default", id: 1, name: "Default Org" }],
      });
      const wrapper = createWrapper();

      (wrapper.vm as any).navigateToLicense();

      expect(mockRouterPush).not.toHaveBeenCalled();
      expect(mockNotify).toHaveBeenCalledTimes(1);
      const arg = mockNotify.mock.calls[0][0];
      expect(arg).toMatchObject({ variant: "error" });
    });

    it("handles a missing organizations array without crashing", () => {
      mockStore = buildStore({
        zoConfig: { license_expiry: 0, meta_org: "default" },
        organizations: undefined,
      });
      const wrapper = createWrapper();
      expect(() => (wrapper.vm as any).navigateToLicense()).not.toThrow();
      expect(mockNotify).toHaveBeenCalled();
    });
  });

  describe("Dialog close behaviour", () => {
    it("emits update:modelValue=false when onDialogHide is invoked", () => {
      const wrapper = createWrapper();
      (wrapper.vm as any).onDialogHide();
      const events = wrapper.emitted("update:modelValue");
      expect(events).toBeTruthy();
      expect(events![events!.length - 1]).toEqual([false]);
    });

    it("emits update:modelValue=false when showDialog flips to false", async () => {
      const wrapper = createWrapper();
      (wrapper.vm as any).showDialog = false;
      await nextTick();
      const events = wrapper.emitted("update:modelValue");
      expect(events).toBeTruthy();
      expect(events![events!.length - 1]).toEqual([false]);
    });

    it("does not emit update:modelValue when showDialog flips to true", async () => {
      const wrapper = createWrapper({ modelValue: false });
      (wrapper.vm as any).showDialog = true;
      await nextTick();
      expect(wrapper.emitted("update:modelValue")).toBeFalsy();
    });
  });

  describe("Hide Enterprise features switch", () => {
    const SWITCH = '[data-test="enterprise-upgrade-hide-features"]';
    const SWITCH_CONTROL = '[data-test="enterprise-upgrade-hide-features-btn"]';

    it("is offered on an Open Source build, off by default", () => {
      const wrapper = createWrapper();
      expect(wrapper.find(SWITCH).exists()).toBe(true);
      expect(wrapper.text()).toContain(enUS.enterpriseFeature.hideOnDevice);
      expect(wrapper.text()).toContain(enUS.enterpriseFeature.hideOnDeviceHelp);
      expect(useHideEnterpriseFeatures().hidden.value).toBe(false);
    });

    it("hides the features and closes the dialog when turned on", async () => {
      const wrapper = createWrapper();
      await wrapper.find(SWITCH).trigger("click");
      expect(useHideEnterpriseFeatures().hidden.value).toBe(true);
      expect(localStorage.getItem("o2_hide_enterprise_features")).toBe("true");
      expect((wrapper.vm as any).showDialog).toBe(false);
      const events = wrapper.emitted("update:modelValue");
      expect(events![events!.length - 1]).toEqual([false]);
    });

    it("tells the user how to undo it when turned on", async () => {
      const wrapper = createWrapper();
      await wrapper.find(SWITCH).trigger("click");
      expect(mockNotify).toHaveBeenCalledTimes(1);
      expect(mockNotify.mock.calls[0][0]).toMatchObject({
        variant: "info",
        message: enUS.toastMessages.enterpriseFeatures.hiddenToast,
      });
    });

    it("offers an Undo action that turns the features back on", async () => {
      const wrapper = createWrapper();
      await wrapper.find(SWITCH).trigger("click");
      const { action } = mockNotify.mock.calls[0][0];
      expect(action.label).toBe(enUS.toastMessages.enterpriseFeatures.undoHide);
      expect(useHideEnterpriseFeatures().hidden.value).toBe(true);
      action.handler();
      expect(useHideEnterpriseFeatures().hidden.value).toBe(false);
    });

    it("is still offered once the features are hidden, and shows the switch on", () => {
      useHideEnterpriseFeatures().setHidden(true);
      const wrapper = createWrapper();
      expect(wrapper.find(SWITCH).exists()).toBe(true);
      expect(wrapper.find(SWITCH_CONTROL).attributes("aria-checked")).toBe("true");
    });

    it("shows the switch off while the features are shown", () => {
      const wrapper = createWrapper();
      expect(wrapper.find(SWITCH_CONTROL).attributes("aria-checked")).toBe("false");
    });

    it("shows the features again and keeps the dialog open when turned off", async () => {
      useHideEnterpriseFeatures().setHidden(true);
      const wrapper = createWrapper();
      await wrapper.find(SWITCH).trigger("click");
      expect(useHideEnterpriseFeatures().hidden.value).toBe(false);
      expect(localStorage.getItem("o2_hide_enterprise_features")).not.toBe("true");
      expect((wrapper.vm as any).showDialog).toBe(true);
      expect(wrapper.emitted("update:modelValue")).toBeUndefined();
      expect(wrapper.find(SWITCH_CONTROL).attributes("aria-checked")).toBe("false");
    });

    it("tells the user the features are shown again when turned off, with no Undo", async () => {
      useHideEnterpriseFeatures().setHidden(true);
      const wrapper = createWrapper();
      await wrapper.find(SWITCH).trigger("click");
      expect(mockNotify).toHaveBeenCalledTimes(1);
      expect(mockNotify.mock.calls[0][0]).toMatchObject({
        variant: "info",
        message: enUS.toastMessages.enterpriseFeatures.nowShown,
      });
      expect(mockNotify.mock.calls[0][0].action).toBeUndefined();
    });

    it("fires one toast per toggle when turned on then off", async () => {
      const wrapper = createWrapper();
      await wrapper.find(SWITCH).trigger("click");
      await wrapper.setProps({ modelValue: false });
      await wrapper.setProps({ modelValue: true });
      await wrapper.find(SWITCH).trigger("click");
      expect(mockNotify).toHaveBeenCalledTimes(2);
      expect(mockNotify.mock.calls[1][0].message).toBe(
        enUS.toastMessages.enterpriseFeatures.nowShown,
      );
      expect(useHideEnterpriseFeatures().hidden.value).toBe(false);
    });

    it.each([
      ["Enterprise", "true", "false"],
      ["Cloud", "true", "true"],
    ])("is not offered on %s", (_name, isEnterprise, isCloud) => {
      (config as any).isEnterprise = isEnterprise;
      (config as any).isCloud = isCloud;
      const wrapper = createWrapper();
      expect(wrapper.find(SWITCH).exists()).toBe(false);
      expect(wrapper.text()).not.toContain(enUS.enterpriseFeature.hideOnDevice);
    });
  });

  describe("Loading skeleton branches", () => {
    beforeEach(() => {
      (config as any).isEnterprise = "true";
      mockStore = buildStore({
        zoConfig: {
          license_expiry: 1893456000,
          meta_org: "default",
          ingestion_history: [],
        },
      });
    });

    it("renders skeletons while license data is loading", async () => {
      // Pending promise — never resolves during the test.
      mockGetLicense.mockReturnValue(new Promise(() => {}));
      const wrapper = createWrapper({ modelValue: false });
      await wrapper.setProps({ modelValue: true });
      await nextTick();
      expect((wrapper.vm as any).isLoadingLicense).toBe(true);
      const usageSkeleton = wrapper.find(
        '[data-test="enterprise-upgrade-usage-indicator-skeleton"]',
      );
      const offerBadgeSkeleton = wrapper.find(
        '[data-test="enterprise-upgrade-offer-badge-skeleton"]',
      );
      const chartSkeleton = wrapper.find('[data-test="enterprise-upgrade-chart-skeleton"]');
      // At least one skeleton variant should be present while loading.
      expect(usageSkeleton.exists() || offerBadgeSkeleton.exists() || chartSkeleton.exists()).toBe(
        true,
      );
    });

    it("does not render skeletons after data has loaded", async () => {
      mockGetLicense.mockResolvedValue({
        data: {
          license: { limits: { Ingestion: { value: 100, typ: "Limited" } } },
          ingestion_used: 10,
        },
      });
      const wrapper = createWrapper({ modelValue: false });
      await wrapper.setProps({ modelValue: true });
      await flushPromises();
      expect((wrapper.vm as any).isLoadingLicense).toBe(false);
    });
  });

  describe("Chart data generation", () => {
    beforeEach(() => {
      (config as any).isEnterprise = "true";
    });

    it("leaves chartData null when there is no ingestion history", async () => {
      mockStore = buildStore({
        zoConfig: {
          license_expiry: 1893456000,
          meta_org: "default",
          ingestion_history: [],
        },
      });
      mockGetLicense.mockResolvedValue({
        data: {
          license: { limits: { Ingestion: { value: 100 } } },
          ingestion_used: 5,
        },
      });
      const wrapper = createWrapper();
      await flushPromises();
      expect((wrapper.vm as any).chartData).toBeNull();
    });

    it("generates echarts-shaped chart data when ingestion history exists", async () => {
      mockStore = buildStore({
        zoConfig: {
          license_expiry: 1893456000,
          meta_org: "default",
          ingestion_history: [
            { ts: "2026-05-01T00:00:00", value: 100 },
            { ts: "2026-05-02T00:00:00", value: 200 },
          ],
        },
      });
      mockGetLicense.mockResolvedValue({
        data: {
          license: { limits: { Ingestion: { value: 100, typ: "Limited" } } },
          ingestion_used: 10,
        },
      });
      const wrapper = createWrapper({ modelValue: false });
      await wrapper.setProps({ modelValue: true });
      await flushPromises();

      const chart = (wrapper.vm as any).chartData;
      expect(chart).toBeTruthy();
      expect(chart.options.xAxis.data).toEqual(["1", "2"]);
      expect(chart.options.series[0].type).toBe("bar");
      expect(chart.options.series[0].data.length).toBe(2);
      // dashboardRenderKey should have been bumped at least once.
      expect((wrapper.vm as any).dashboardRenderKey).toBeGreaterThan(0);
    });

    describe("limit line", () => {
      const openWithHistory = async (zoConfig: Record<string, unknown>) => {
        mockStore = buildStore({
          zoConfig: {
            meta_org: "default",
            ingestion_history: [{ ts: "2026-05-01T00:00:00", value: 2048 }],
            ...zoConfig,
          },
        });
        const wrapper = createWrapper({ modelValue: false });
        await wrapper.setProps({ modelValue: true });
        await flushPromises();
        return wrapper.vm as any;
      };

      it.each([
        ["an expired 200 GB key, evaluated", { typ: "PerDayCount", value: 200 }, 1, 50],
        ["an expired 200 GB key, not evaluated", { typ: "PerDayCount", value: 200 }, 0, null],
        ["an expired Unlimited key, evaluated", { typ: "Unlimited", value: 0 }, 1, 50],
        ["an expired Unlimited key, not evaluated", { typ: "Unlimited", value: 0 }, 0, null],
      ])("agrees with the badge's 50 for %s", async (_name, ingestion, evaluatedAt, limit) => {
        mockGetLicense.mockResolvedValueOnce({
          data: licenseResponse(ingestion, true, evaluatedAt, limit),
        });

        const vm = await openWithHistory({ license_expiry: 1893456000 });

        expect(vm.dialogConfig.badgeText).toContain("50");
        expect(vm.chartData.options.series[0].markLine.data[0].yAxis).toBe(50);
        expect(vm.isIngestionUnlimited).toBe(false);
      });

      it("draws a live 200 GB key at its own limit", async () => {
        mockGetLicense.mockResolvedValueOnce({
          data: licenseResponse({ typ: "PerDayCount", value: 200 }, false, 1, 200),
        });

        const vm = await openWithHistory({ license_expiry: 1893456000 });

        expect(vm.chartData.options.series[0].markLine.data[0].yAxis).toBe(200);
      });

      it("reads a live Unlimited key as unlimited, with no line", async () => {
        mockGetLicense.mockResolvedValueOnce({
          data: licenseResponse({ typ: "Unlimited", value: 0 }, false, 1, null),
        });

        const vm = await openWithHistory({ license_expiry: 1893456000 });

        expect(vm.isIngestionUnlimited).toBe(true);
        expect(vm.chartData.options.series[0].markLine).toBeUndefined();
      });

      it("keeps the 100 fallback when no license is loaded", async () => {
        const vm = await openWithHistory({ license_expiry: 0 });

        expect(vm.chartData.options.series[0].markLine.data[0].yAxis).toBe(100);
      });
    });
  });

  describe("isIngestionUnlimited computed", () => {
    it("is false when there is no license data", () => {
      const wrapper = createWrapper();
      expect((wrapper.vm as any).isIngestionUnlimited).toBe(false);
    });

    it("is true when license declares typ === 'Unlimited'", () => {
      const wrapper = createWrapper();
      (wrapper.vm as any).licenseData = {
        license: { limits: { Ingestion: { typ: "Unlimited", value: 0 } } },
      };
      expect((wrapper.vm as any).isIngestionUnlimited).toBe(true);
    });
  });
});
