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

import { describe, expect, it, afterEach, vi } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { createStore } from "vuex";
import { createI18n } from "vue-i18n";
import CorrelationSettings from "./CorrelationSettings.vue";
import { queryClient } from "@/composables/query/queryClient";
import serviceStreamsService from "@/services/service_streams";
import { serviceStreamKeys } from "@/services/service_streams.querykeys";
import { onBeforeRouteLeave } from "vue-router";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { beginDraftSignOut, cancelDraftSignOut } from "@/utils/drafts/draftSession";

const identitySave = vi.hoisted(() => vi.fn());
const openImport = vi.hoisted(() => vi.fn());
const routerReplace = vi.hoisted(() => vi.fn());
const mockRoute = vi.hoisted(() => ({
  name: "correlationSettings",
  params: {} as Record<string, string>,
  query: {} as Record<string, string>,
}));

vi.mock("vue-router", async () => {
  const { reactive } = await import("vue");
  mockRoute.query = reactive(mockRoute.query);
  return {
    useRoute: () => mockRoute,
    useRouter: () => ({ push: vi.fn(), replace: routerReplace }),
    onBeforeRouteLeave: vi.fn(),
    onBeforeRouteUpdate: vi.fn(),
  };
});

vi.mock("@/services/service_streams", () => ({
  default: {
    getSemanticGroups: vi.fn().mockResolvedValue({ data: [] }),
    updateSemanticGroups: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock("@/components/settings/DiscoveredServices.vue", () => ({
  default: {
    name: "DiscoveredServices",
    template: '<div data-test="discovered-services" />',
    emits: ["navigate-to-configuration"],
  },
}));

vi.mock("@/aws-exports", async (original) => ({
  default: { ...(await original<{ default: object }>()).default, isEnterprise: "true" },
}));

vi.mock("@/components/settings/ServiceEnvVersionSettings.vue", () => ({
  default: {
    name: "ServiceEnvVersionSettings",
    template: '<div data-test="env-version-settings" />',
  },
}));

vi.mock("@/components/settings/ServiceIdentitySetup.vue", () => ({
  default: {
    name: "ServiceIdentitySetup",
    data: () => ({ isDirty: false, saving: false }),
    methods: { saveConfig: () => identitySave(), discardChanges: () => {} },
    template: '<div data-test="service-identity-setup" />',
    props: ["orgIdentifier", "semanticGroups"],
    emits: ["navigate-to-aliases", "navigate-to-services"],
  },
}));

vi.mock("@/components/alerts/SemanticFieldGroupsConfig.vue", () => ({
  default: {
    name: "SemanticFieldGroupsConfig",
    template: '<div data-test="semantic-field-groups-config" />',
    props: ["semanticFieldGroups", "scrollToGroupId"],
    emits: ["update:semanticFieldGroups"],
    setup(_props: unknown, { expose }: { expose: (_api: object) => void }) {
      expose({ openImport });
    },
  },
}));

vi.mock("@/components/common/AppTabs.vue", () => ({
  default: {
    name: "AppTabs",
    template: "<div><slot /></div>",
  },
}));

const mockStore = createStore({
  state: {
    selectedOrganization: { identifier: "test-org" },
    theme: "light",
  },
});

const mockI18n = createI18n({
  locale: "en",
  messages: {
    en: {
      settings: {
        correlation: {
          title: "Correlation Settings",
          subtitle: "Configure service correlation",
          discoveredServicesTab: "Discovered Services",
          serviceDiscoveryTab: "Service Discovery",
          fieldAliasesTab: "Field Aliases",
        },
      },
    },
  },
});

function mountComponent(store = mockStore) {
  return mount(CorrelationSettings, {
    global: {
      plugins: [mockI18n],
      provide: { store },
      stubs: {
        OTabs: {
          template: '<div class="o-tabs"><slot /></div>',
          props: ["modelValue", "dense"],
          emits: ["update:modelValue"],
        },
        OTab: {
          template:
            '<div class="o-tab" :data-test="`tab-${name}`" :data-name="name" :data-suffix="suffixIcon"><slot /></div>',
          props: ["name", "label", "noCaps", "icon", "suffixIcon"],
        },
        LicenseDeniedState: {
          name: "LicenseDeniedState",
          props: ["features"],
          template: '<div class="license-denied" :data-features="features.join(\',\')" />',
        },
      },
    },
  });
}

describe("CorrelationSettings", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  describe("license locks", () => {
    const storeWith = (features: Record<string, string>) =>
      createStore({ state: { ...mockStore.state, zoConfig: { features } } });
    const deniedFeatures = () =>
      wrapper.findAll(".license-denied").map((d) => d.attributes("data-features"));

    it("locks only the services and discovery tabs when correlation is locked", async () => {
      wrapper = mountComponent(storeWith({ correlation: "locked" }));
      await flushPromises();

      expect(deniedFeatures()).toEqual(["correlation", "correlation"]);
      expect(wrapper.find('[data-test="discovered-services"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="service-identity-setup"]').exists()).toBe(false);
      expect(wrapper.find('[data-name="services"]').attributes("data-suffix")).toBe("lock");
      expect(wrapper.find('[data-name="discovery"]').attributes("data-suffix")).toBe("lock");
      expect(wrapper.find('[data-name="field-aliases"]').attributes("data-suffix")).toBeUndefined();
      expect(serviceStreamsService.getSemanticGroups).toHaveBeenCalled();
    });

    it("locks the env-versions tab with the correlation denial when correlation is locked", async () => {
      wrapper = mountComponent(storeWith({ correlation: "locked" }));
      (wrapper.vm as any).activeTab = "env-versions";
      await flushPromises();

      expect(wrapper.find('[data-name="env-versions"]').attributes("data-suffix")).toBe("lock");
      expect(wrapper.find('[data-test="svcver-env-versions-license-denied"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="env-version-settings"]').exists()).toBe(false);
    });

    it("shows env-versions settings when correlation is enabled", async () => {
      wrapper = mountComponent(storeWith({ correlation: "enabled" }));
      (wrapper.vm as any).activeTab = "env-versions";
      await flushPromises();

      expect(wrapper.find('[data-name="env-versions"]').attributes("data-suffix")).toBeUndefined();
      expect(wrapper.find('[data-test="env-version-settings"]').exists()).toBe(true);
    });

    it("locks field aliases and skips semantic groups when alerts is locked", async () => {
      wrapper = mountComponent(storeWith({ alerts: "locked" }));
      await flushPromises();

      expect(deniedFeatures()).toEqual(["alerts"]);
      expect(wrapper.find('[data-test="semantic-field-groups-config"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="discovered-services"]').exists()).toBe(true);
      expect(wrapper.find('[data-name="field-aliases"]').attributes("data-suffix")).toBe("lock");
      expect(serviceStreamsService.getSemanticGroups).not.toHaveBeenCalled();
    });

    it("renders every tab unlocked when both features are enabled", async () => {
      wrapper = mountComponent(storeWith({ correlation: "enabled", alerts: "enabled" }));
      await flushPromises();

      expect(deniedFeatures()).toEqual([]);
      expect(wrapper.findAll("[data-suffix]")).toHaveLength(0);
    });
  });

  describe("initial render", () => {
    it("should render without errors", () => {
      wrapper = mountComponent();
      expect(wrapper.exists()).toBe(true);
    });

    it("should render the section (title is provided by the Settings shell)", () => {
      wrapper = mountComponent();
      expect(wrapper.find('[data-test="correlation-settings-tabs"]').exists()).toBe(true);
    });

    it("should default to services tab", () => {
      wrapper = mountComponent();
      expect(wrapper.vm.activeTab).toBe("services");
    });
  });

  describe("tab rendering", () => {
    it("should render Discovered Services tab", () => {
      wrapper = mountComponent();
      expect(wrapper.find('[data-name="services"]').exists()).toBe(true);
    });

    it("should render Service Discovery tab", () => {
      wrapper = mountComponent();
      expect(wrapper.find('[data-name="discovery"]').exists()).toBe(true);
    });

    it("should render Field Aliases tab", () => {
      wrapper = mountComponent();
      expect(wrapper.find('[data-name="field-aliases"]').exists()).toBe(true);
    });
  });

  describe("tab content switching", () => {
    it("should show DiscoveredServices when activeTab=services", async () => {
      wrapper = mountComponent();
      await flushPromises();
      expect(wrapper.find('[data-test="discovered-services"]').isVisible()).toBe(true);
      expect(wrapper.find('[data-test="service-identity-setup"]').isVisible()).toBe(false);
    });

    it("should show ServiceIdentitySetup when activeTab=discovery", async () => {
      wrapper = mountComponent();
      wrapper.vm.activeTab = "discovery";
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-test="service-identity-setup"]').isVisible()).toBe(true);
      expect(wrapper.find('[data-test="discovered-services"]').isVisible()).toBe(false);
    });

    it("should show SemanticFieldGroupsConfig when activeTab=field-aliases", async () => {
      wrapper = mountComponent();
      wrapper.vm.activeTab = "field-aliases";
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-test="semantic-field-groups-config"]').exists()).toBe(true);
    });
  });

  describe("onTabChange", () => {
    it("should update activeTab when tab changes", () => {
      wrapper = mountComponent();
      wrapper.vm.onTabChange("discovery");
      expect(wrapper.vm.activeTab).toBe("discovery");
    });

    it("should switch back to services tab", () => {
      wrapper = mountComponent();
      wrapper.vm.onTabChange("discovery");
      wrapper.vm.onTabChange("services");
      expect(wrapper.vm.activeTab).toBe("services");
    });
  });

  describe("tabs computed", () => {
    it("should have 3 tab entries", () => {
      wrapper = mountComponent();
      expect(wrapper.vm.tabs).toHaveLength(3);
    });

    it("should have correct tab values", () => {
      wrapper = mountComponent();
      const values = wrapper.vm.tabs.map((t: any) => t.value);
      expect(values).toContain("services");
      expect(values).toContain("discovery");
      expect(values).not.toContain("alert-correlation");
      expect(values).toContain("field-aliases");
    });
  });

  describe("store integration", () => {
    it("should pass orgId from store to ServiceIdentitySetup", async () => {
      wrapper = mountComponent();
      wrapper.vm.activeTab = "discovery";
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.store.state.selectedOrganization.identifier).toBe("test-org");
    });
  });

  // The groups are cached, and dimension analytics is computed from them, so a save expires the whole scope.
  describe("saving field aliases", () => {
    const scope = { queryKey: serviceStreamKeys.all("test-org") };

    it("expires the service-correlation cache after a successful save", async () => {
      const spy = vi.spyOn(queryClient, "invalidateQueries");
      wrapper = mountComponent();
      await flushPromises();
      (wrapper.vm as any).draftSemanticGroups = [{ display: "Host", group: "", fields: ["host"] }];
      await (wrapper.vm as any).saveSemanticGroups();

      expect(spy).toHaveBeenCalledWith(scope);
      spy.mockRestore();
    });

    it("leaves the cache alone when the save fails", async () => {
      vi.mocked(serviceStreamsService.updateSemanticGroups).mockRejectedValueOnce(
        new Error("boom"),
      );
      const spy = vi.spyOn(queryClient, "invalidateQueries");
      wrapper = mountComponent();
      await flushPromises();
      (wrapper.vm as any).draftSemanticGroups = [{ display: "Host", group: "", fields: ["host"] }];
      await (wrapper.vm as any).saveSemanticGroups();

      expect(spy).not.toHaveBeenCalledWith(scope);
      spy.mockRestore();
    });
  });

  // Before, leaving the Field Mappings tab asked to discard; one page bar now keeps both tabs' drafts.
  describe("page save bar", () => {
    it("keeps unsaved field mappings across a tab switch and saves them from the bar", async () => {
      wrapper = mountComponent();
      await flushPromises();
      const vm = wrapper.vm as any;
      expect(wrapper.find('[data-test="correlation-settings-save-bar"]').exists()).toBe(false);

      const draft = [{ display: "Host", group: "", fields: ["host"] }];
      vm.draftSemanticGroups = draft;
      await vm.onTabChange("services");
      expect(vm.draftSemanticGroups).toEqual(draft);
      expect(vm.changeCount).toBe(1);

      await wrapper.find('[data-test="correlation-semanticfieldgroup-save-btn"]').trigger("click");
      await flushPromises();
      expect(serviceStreamsService.updateSemanticGroups).toHaveBeenCalledWith("test-org", draft);
      expect(vm.changeCount).toBe(0);
    });
  });

  describe("page save bar with both tabs changed", () => {
    it("sends the field mappings Save was clicked on and keeps a later edit unsaved", async () => {
      wrapper = mountComponent();
      await flushPromises();
      const vm = wrapper.vm as any;
      let finishIdentity: (saved: boolean) => void = () => {};
      identitySave.mockReturnValue(new Promise<boolean>((resolve) => (finishIdentity = resolve)));
      wrapper.findComponent({ name: "ServiceIdentitySetup" }).vm.isDirty = true;
      const clicked = [{ display: "Host", group: "", fields: ["host"] }];
      vm.draftSemanticGroups = clicked;
      await flushPromises();
      expect(vm.changeCount).toBe(2);

      const saved = vm.savePage();
      vm.draftSemanticGroups = [{ display: "Host", group: "", fields: ["host", "hostname"] }];
      finishIdentity(true);
      await saved;
      await flushPromises();

      expect(serviceStreamsService.updateSemanticGroups).toHaveBeenCalledWith("test-org", clicked);
      expect(vm.isFieldAliasesDirty).toBe(true);
    });
  });

  describe("leaving with unsaved field aliases", () => {
    it("a forced sign-out offers only Discard, which cannot be dismissed", async () => {
      wrapper = mountComponent();
      await flushPromises();
      (wrapper.vm as unknown as { draftSemanticGroups: unknown[] }).draftSemanticGroups = [
        { display: "Host", group: "", fields: ["host"] },
      ];
      const guard = vi.mocked(onBeforeRouteLeave).mock.calls[0][0] as () => Promise<boolean>;
      const { currentDialog, handleConfirm } = useConfirmDialog();
      beginDraftSignOut({ forced: true });
      try {
        const leave = guard();
        await flushPromises();
        expect(currentDialog.value).toMatchObject({ confirmOnly: true });
        handleConfirm();
        expect(await leave).toBe(true);
      } finally {
        cancelDraftSignOut();
      }
    });
  });

  describe("Command K import pick", () => {
    const pick = (intent: string) =>
      Object.assign(mockRoute.query, { action: "import", palette_intent: intent });

    afterEach(() => {
      for (const key of Object.keys(mockRoute.query)) delete mockRoute.query[key];
      routerReplace.mockClear();
      openImport.mockClear();
    });

    it("opens the import drawer for a pick that arrives with the page, and drops the params", async () => {
      pick("a");
      wrapper = mountComponent();
      await flushPromises();
      expect(openImport).toHaveBeenCalledTimes(1);
      expect(routerReplace).toHaveBeenCalledWith({ query: {} });
    });

    it("opens the drawer again on a repeat pick made while the page is open", async () => {
      wrapper = mountComponent();
      await flushPromises();
      pick("a");
      await flushPromises();
      pick("b");
      await flushPromises();
      expect(openImport).toHaveBeenCalledTimes(2);
    });

    it("opens nothing while the alerts license locks the field aliases", async () => {
      pick("a");
      wrapper = mountComponent(
        createStore({
          state: { ...mockStore.state, zoConfig: { features: { alerts: "locked" } } },
        }),
      );
      await flushPromises();
      expect(openImport).not.toHaveBeenCalled();
    });

    it("opens nothing for a link without a nonce", async () => {
      Object.assign(mockRoute.query, { action: "import" });
      wrapper = mountComponent();
      await flushPromises();
      expect(openImport).not.toHaveBeenCalled();
    });
  });
});
