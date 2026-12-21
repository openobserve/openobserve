import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { flushPromises, mount, VueWrapper } from "@vue/test-utils";
import { createStore } from "vuex";
import { createI18n } from "vue-i18n";
import enUS from "@/locales/languages/en-US.json";
import { createRouter, createWebHistory } from "vue-router";
import { nextTick } from "vue";
import AWSIndividualServices from "./AWSIndividualServices.vue";

vi.mock("../../../aws-exports", () => ({
  default: { API_ENDPOINT: "http://localhost:5080", region: "us-east-1" },
}));

vi.mock("@/utils/zincutils", () => ({
  getEndPoint: vi.fn(() => ({
    url: "http://localhost:5080",
    host: "localhost",
    port: "5080",
    protocol: "http",
    tls: false,
  })),
  getIngestionURL: vi.fn(() => "http://localhost:5080"),
}));

vi.mock("@/utils/awsIntegrations", () => ({
  awsIntegrations: [
    {
      id: "cloudwatch-logs",
      name: "CloudWatchLogs",
      displayName: "CloudWatch Logs",
      descriptionKey: "ingestion.integrations.aws.cloudwatch-logs.description",
      category: "logs",
      cloudFormationTemplate: "https://example.com/cloudwatch.yaml",
      hasDashboard: true,
    },
    {
      id: "s3-events",
      name: "S3Events",
      displayName: "S3 Events",
      descriptionKey: "ingestion.integrations.aws.s3.description",
      category: "logs",
      cloudFormationTemplate: "https://example.com/s3.yaml",
      hasDashboard: false,
    },
    {
      id: "vpc-flow",
      name: "VPCFlow",
      displayName: "VPC Flow Logs",
      descriptionKey: "ingestion.integrations.aws.vpc-flow-logs.description",
      category: "networking",
      hasDashboard: false,
    },
    {
      id: "guardduty",
      name: "GuardDuty",
      displayName: "GuardDuty",
      descriptionKey: "ingestion.integrations.aws.waf.description",
      category: "security",
      cloudFormationTemplate: "https://example.com/guardduty.yaml",
      hasDashboard: true,
    },
  ],
  generateCloudFormationURL: vi.fn(() => "https://console.aws.amazon.com/cloudformation"),
}));

vi.mock("@/services/product_analytics", () => ({
  default: { track: vi.fn() },
}));

vi.mock("./AWSIntegrationTile.vue", () => ({
  default: {
    name: "AWSIntegrationTile",
    template: '<div class="aws-tile" :data-id="integration.id">{{ integration.displayName }}</div>',
    props: ["integration"],
  },
}));

const mockStore = createStore({
  state: {
    selectedOrganization: { identifier: "test-org" },
    userInfo: { email: "test@example.com" },
    organizationData: { organizationPasscode: "test-passcode" },
  },
});

// Real locale messages: the component renders t() keys, and several
// assertions below check the resulting English text.
const mockI18n = createI18n({ locale: "en", messages: { en: enUS } });
const mockRouter = createRouter({
  history: createWebHistory(),
  routes: [{ path: "/", component: { template: "<div>Home</div>" } }],
});

describe("AWSIndividualServices.vue", () => {
  let wrapper: VueWrapper;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  const createWrapper = (props = {}) => {
    return mount(AWSIndividualServices, {
      props,
      global: {
        plugins: [mockI18n, mockRouter],
        provide: { store: mockStore },
      },
    });
  };

  describe("Component Rendering", () => {
    it("should mount without errors", () => {
      wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
    });

    it("should unmount without errors", () => {
      wrapper = createWrapper();
      expect(() => wrapper.unmount()).not.toThrow();
    });

    it("should render search input", () => {
      wrapper = createWrapper();
      const searchInput = wrapper.find('[data-test="aws-integration-search"]');
      expect(searchInput.exists()).toBe(true);
    });

    it("should render category tabs", () => {
      wrapper = createWrapper();
      const tabs = wrapper.find('[data-test="aws-integration-category-tabs"]');
      expect(tabs.exists()).toBe(true);
    });

    it("should render All Services tab", () => {
      wrapper = createWrapper();
      expect(wrapper.text()).toContain("All Services");
    });

    it("should render integration tiles", () => {
      wrapper = createWrapper();
      const tiles = wrapper.findAll(".aws-tile");
      expect(tiles.length).toBe(4);
    });
  });

  describe("Component Identity", () => {
    it("should have correct component name", () => {
      wrapper = createWrapper();
      expect(wrapper.vm.$options.name).toBe("AWSIndividualServices");
    });
  });

  describe("Props", () => {
    it("should accept initialSearch prop", () => {
      wrapper = createWrapper({ initialSearch: "S3" });
      expect(wrapper.props("initialSearch")).toBe("S3");
    });

    it("should initialize searchQuery from initialSearch prop", () => {
      wrapper = createWrapper({ initialSearch: "S3" });
      const vm = wrapper.vm as any;
      expect(vm.searchQuery).toBe("S3");
    });
  });

  describe("search param from Command K", () => {
    it("opens already filtered to the picked tile", async () => {
      await mockRouter.push({ path: "/", query: { search: "S3 Events" } });
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      expect(vm.filteredIntegrations.map((tile: any) => tile.id)).toEqual(["s3-events"]);
    });

    it("re-filters when another tile is picked while the page is open, and clears on removal", async () => {
      await mockRouter.push({ path: "/", query: { search: "S3 Events" } });
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      await mockRouter.push({ path: "/", query: { search: "GuardDuty" } });
      await nextTick();
      expect(vm.filteredIntegrations.map((tile: any) => tile.id)).toEqual(["guardduty"]);
      await mockRouter.push({ path: "/", query: {} });
      await nextTick();
      expect(vm.filteredIntegrations).toHaveLength(4);
    });
  });

  describe("first arrival from Command K", () => {
    it("applies the search once and drops palette_intent from the URL", async () => {
      await mockRouter.push({ path: "/", query: { search: "S3 Events", palette_intent: "a-1" } });
      wrapper = createWrapper();
      await flushPromises();
      const vm = wrapper.vm as any;
      expect(vm.filteredIntegrations.map((tile: any) => tile.id)).toEqual(["s3-events"]);
      expect(mockRouter.currentRoute.value.query).toEqual({ search: "S3 Events" });
    });

    it("keeps initialSearch when the URL carries no search", async () => {
      await mockRouter.push({ path: "/", query: {} });
      wrapper = createWrapper({ initialSearch: "guard" });
      await flushPromises();
      expect((wrapper.vm as any).searchQuery).toBe("guard");
    });
  });

  describe("repeat pick of the same tile", () => {
    it("filters to the tile again after the search box was edited by hand", async () => {
      await mockRouter.push({ path: "/", query: { search: "S3 Events", palette_intent: "a-1" } });
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      vm.searchQuery = "guard";
      await nextTick();
      expect(vm.filteredIntegrations.map((tile: any) => tile.id)).toEqual(["guardduty"]);
      await mockRouter.push({ path: "/", query: { search: "S3 Events", palette_intent: "a-2" } });
      await flushPromises();
      expect(vm.filteredIntegrations.map((tile: any) => tile.id)).toEqual(["s3-events"]);
      expect(mockRouter.currentRoute.value.query.palette_intent).toBeUndefined();
    });
  });

  describe("filteredIntegrations Computed", () => {
    it("should return all integrations when no filter", () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      expect(vm.filteredIntegrations.length).toBe(4);
    });

    it("should filter by displayName search query", async () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      vm.searchQuery = "CloudWatch";
      await nextTick();
      expect(vm.filteredIntegrations.length).toBe(1);
    });

    it("should filter by category networking", async () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      vm.activeCategory = "networking";
      await nextTick();
      expect(vm.filteredIntegrations.length).toBe(1);
      expect(vm.filteredIntegrations[0].category).toBe("networking");
    });

    it("should combine search and category filter", async () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      vm.activeCategory = "logs";
      vm.searchQuery = "S3";
      await nextTick();
      expect(vm.filteredIntegrations.length).toBe(1);
      expect(vm.filteredIntegrations[0].displayName).toBe("S3 Events");
    });

    it("should return empty when search has no matches", async () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      vm.searchQuery = "xyz-no-match";
      await nextTick();
      expect(vm.filteredIntegrations.length).toBe(0);
    });

    it("should sort alphabetically by displayName", () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      const names = vm.filteredIntegrations.map((i: any) => i.displayName);
      const sorted = [...names].sort();
      expect(names).toEqual(sorted);
    });
  });

  describe("searchQuery and activeCategory State", () => {
    it("should default searchQuery to empty string", () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      expect(vm.searchQuery).toBe("");
    });

    it('should default activeCategory to "all"', () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      expect(vm.activeCategory).toBe("all");
    });

    it("should update searchQuery reactively", async () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      vm.searchQuery = "GuardDuty";
      await nextTick();
      expect(vm.filteredIntegrations.length).toBe(1);
    });
  });

  describe("Empty State", () => {
    it("should show empty state when no integrations match", async () => {
      wrapper = createWrapper();
      const vm = wrapper.vm as any;
      vm.searchQuery = "zzz-nomatch";
      await nextTick();
      expect(wrapper.text()).toContain("No integrations found");
    });
  });
});
