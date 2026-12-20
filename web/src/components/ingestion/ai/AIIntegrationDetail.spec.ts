// Copyright 2026 OpenObserve Inc.

import { flushPromises, mount, VueWrapper } from "@vue/test-utils";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

const contentLoad = vi.hoisted(() => ({ run: (): Promise<void> => Promise.resolve() }));

vi.mock("@/composables/useIngestion", () => ({
  default: () => ({
    aiContent: "mock-ai-content",
    endpoint: { value: { url: "https://api.example.com" } },
  }),
}));

// Empty placement manifest → categories stay as defined in data.ts for these tests.
vi.mock("@/components/ingestion/ai/content/manifest", () => ({
  manifestIntegrations: [],
  manifestCategories: [],
}));

// Content is fetched at build time (no committed snapshot), so stub it here.
vi.mock("./content", async () => ({
  aiCardContentReady: (await import("vue")).ref(true),
  loadAICardContent: () => contentLoad.run(),
  getAICardRaw: (slug: string) => {
    if (slug === "agno" && mocks.raw) return mocks.raw;
    if (slug === "langchain") return "# LangChain\n\nbody";
    if (slug === "openai")
      return "# OpenAI — Data Sources UI panel content\n\n## Card metadata\n\n| Field | Value |\n|---|---|\n| Display name | OpenAI |\n";
    return undefined;
  },
}));

const mocks = vi.hoisted(() => ({ richFor: "" as string, ready: true, raw: "" }));

vi.mock("@/composables/useOrgCredential", async () => {
  const { computed } = await import("vue");
  return { useOrgCredential: () => ({ ready: computed(() => mocks.ready) }) };
});

vi.mock("./content/richCard/registry", () => ({
  getRichCardContent: (slug: string) =>
    slug === mocks.richFor ? { provider: { name: "Rich" }, steps: [], extras: {} } : undefined,
}));

import { createMemoryHistory, createRouter } from "vue-router";
import AIIntegrationDetail from "./AIIntegrationDetail.vue";
import store from "@/test/unit/helpers/store";
import { INSTRUMENT_SKILL_URL } from "./codingAgentPrompt";
import { PAGE_HEADING_OWNED_KEY } from "@/lib/core/PageHeader/pageHeading";
import { computed } from "vue";

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: "/", component: { template: "<div />" } }],
});

const CARD_STUB = {
  name: "AIIntegrationCard",
  template: '<div data-test="ai-integration-card-stub" />',
  props: ["content", "docUrl"],
};
const COPY_STUB = {
  name: "CredentialCodeBlock",
  template: '<div data-test="ai-integration-detail-copy-content"><slot /></div>',
  props: ["content"],
};

describe("AIIntegrationDetail", () => {
  let wrapper: VueWrapper;

  const mountDetail = (
    props: { categorySlug: string; integrationSlug: string } = {
      categorySlug: "frameworks",
      integrationSlug: "agno",
    },
  ) =>
    mount(AIIntegrationDetail, {
      props,
      global: {
        plugins: [store, router],
        stubs: { AIIntegrationCard: CARD_STUB, CredentialCodeBlock: COPY_STUB },
      },
    });

  // The card tests below read the step-by-step guide; the default prompt tab has its own block.
  beforeEach(async () => {
    await router.push({ path: "/", query: { tab: "steps" } });
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  describe("content load failure", () => {
    it("falls back to the legacy snippet instead of a blank page", async () => {
      const content = await import("./content");
      (content.aiCardContentReady as any).value = false;
      contentLoad.run = () => Promise.reject(new Error("chunk failed"));
      wrapper = mountDetail({ categorySlug: "frameworks", integrationSlug: "agno" });
      await flushPromises();
      expect(wrapper.find('[data-test="ai-integration-detail-skeleton"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="ai-integration-detail-copy-content"]').exists()).toBe(true);
      (content.aiCardContentReady as any).value = true;
      contentLoad.run = () => Promise.resolve();
    });

    it("shows a skeleton while content is loading", async () => {
      const content = await import("./content");
      (content.aiCardContentReady as any).value = false;
      contentLoad.run = () => new Promise<void>(() => {});
      wrapper = mountDetail({ categorySlug: "frameworks", integrationSlug: "agno" });
      await flushPromises();
      expect(wrapper.find('[data-test="ai-integration-detail-skeleton"]').exists()).toBe(true);
      (content.aiCardContentReady as any).value = true;
      contentLoad.run = () => Promise.resolve();
    });
  });

  describe("legacy fallback (integration without rich content)", () => {
    beforeEach(() => {
      wrapper = mountDetail({
        categorySlug: "frameworks",
        integrationSlug: "agno",
      });
    });

    it("mounts successfully", () => {
      expect(wrapper.exists()).toBe(true);
    });

    it("renders the legacy CredentialCodeBlock snippet", () => {
      expect(wrapper.find('[data-test="ai-integration-detail-copy-content"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="ai-integration-card-stub"]').exists()).toBe(false);
    });

    it("renders the documentation link", () => {
      const link = wrapper.find("a");
      expect(link.attributes("href")).toBe(
        "https://openobserve.ai/docs/integration/ai/frameworks/agno/",
      );
      expect(link.attributes("target")).toBe("_blank");
    });
  });

  describe("rich card (integration with bundled content)", () => {
    it("renders AIIntegrationCard for a direct-slug match (langchain)", () => {
      wrapper = mountDetail({
        categorySlug: "frameworks",
        integrationSlug: "langchain",
      });
      expect(wrapper.find('[data-test="ai-integration-card-stub"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="ai-integration-detail-copy-content"]').exists()).toBe(false);
    });

    it("resolves content via contentSlug alias (openai-python → openai)", () => {
      wrapper = mountDetail({
        categorySlug: "model-providers",
        integrationSlug: "openai-python",
      });
      const card = wrapper.findComponent(CARD_STUB);
      expect(card.exists()).toBe(true);
      expect(card.props("content")).toContain("OpenAI");
    });
  });

  describe("when integration is not found", () => {
    it("shows the select prompt", () => {
      wrapper = mountDetail({
        categorySlug: "nonexistent",
        integrationSlug: "nonexistent",
      });
      expect(wrapper.find("a").exists()).toBe(false);
      expect(wrapper.text()).toContain("Select an integration to view details.");
    });
  });

  describe("setup tabs", () => {
    const agentTab = '[data-test="ai-integration-tab-coding-agent"]';
    const stepsTab = '[data-test="ai-integration-tab-step-by-step"]';
    const agentPanel = '[data-test="ai-coding-agent-setup"]';

    beforeEach(async () => {
      await router.push({ path: "/", query: {} });
    });

    it("opens on the coding-agent prompt by default", async () => {
      wrapper = mountDetail({ categorySlug: "frameworks", integrationSlug: "langchain" });
      await flushPromises();
      expect(wrapper.find(agentPanel).exists()).toBe(true);
      expect(wrapper.find('[data-test="ai-integration-card-stub"]').exists()).toBe(false);
    });

    it("switches to the step-by-step card when its tab is clicked", async () => {
      wrapper = mountDetail({ categorySlug: "frameworks", integrationSlug: "langchain" });
      await wrapper.find(stepsTab).trigger("mousedown", { button: 0 });
      await wrapper.find(stepsTab).trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="ai-integration-card-stub"]').exists()).toBe(true);
      expect(wrapper.find(agentPanel).exists()).toBe(false);
    });

    it("preselects the step-by-step card from ?tab=steps", async () => {
      await router.push({ path: "/", query: { tab: "steps" } });
      wrapper = mountDetail({ categorySlug: "frameworks", integrationSlug: "langchain" });
      await flushPromises();
      expect(wrapper.find('[data-test="ai-integration-card-stub"]').exists()).toBe(true);
      expect(wrapper.find(agentPanel).exists()).toBe(false);
    });

    it("preselects the coding-agent tab from ?tab=agent and names the org and stream", async () => {
      await router.push({ path: "/", query: { tab: "agent" } });
      wrapper = mountDetail({ categorySlug: "frameworks", integrationSlug: "langchain" });
      await flushPromises();
      const prompt = wrapper.findComponent({ name: "OCodeBlock" }).props("code") as string;
      const org = store.state.selectedOrganization.identifier;
      expect(prompt).toContain(INSTRUMENT_SKILL_URL);
      expect(prompt).toContain(`org ${org}, stream default.`);
    });

    it("follows a later ?tab change on the same integration", async () => {
      wrapper = mountDetail({ categorySlug: "frameworks", integrationSlug: "langchain" });
      await flushPromises();
      expect(wrapper.find(agentPanel).exists()).toBe(true);
      await router.push({ path: "/", query: { tab: "steps" } });
      await flushPromises();
      expect(wrapper.find(agentPanel).exists()).toBe(false);
    });

    it("writes the chosen tab to ?tab and keeps the other query params", async () => {
      await router.push({ path: "/", query: { org_identifier: "acme" } });
      wrapper = mountDetail({ categorySlug: "frameworks", integrationSlug: "langchain" });
      await wrapper.find(stepsTab).trigger("mousedown", { button: 0 });
      await wrapper.find(stepsTab).trigger("click");
      await flushPromises();
      expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme", tab: "steps" });
      expect(wrapper.find(agentPanel).exists()).toBe(false);

      await wrapper.find(agentTab).trigger("mousedown", { button: 0 });
      await wrapper.find(agentTab).trigger("click");
      await flushPromises();
      expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme", tab: "agent" });
      expect(wrapper.find(agentPanel).exists()).toBe(true);
    });

    it("leaves the next route's query alone when navigation drops ?tab=agent", async () => {
      await router.push({ path: "/", query: { tab: "agent" } });
      wrapper = mountDetail({ categorySlug: "frameworks", integrationSlug: "langchain" });
      await flushPromises();
      await router.push({ path: "/", query: { org_identifier: "acme" } });
      await flushPromises();
      expect(router.currentRoute.value.query).toEqual({ org_identifier: "acme" });
    });

    it("leaves the URL alone when the page opens on the default tab", async () => {
      wrapper = mountDetail({ categorySlug: "frameworks", integrationSlug: "langchain" });
      await flushPromises();
      expect(router.currentRoute.value.query).toEqual({});
    });
  });

  describe("ingest token state of the rich card", () => {
    const mountRich = (ready: boolean, passcode: string, raw = "curl {token}") => {
      mocks.richFor = "agno";
      mocks.raw = raw;
      mocks.ready = ready;
      store.state.organizationData = {
        ...store.state.organizationData,
        organizationPasscode: passcode,
      };
      wrapper = mount(AIIntegrationDetail, {
        props: { categorySlug: "frameworks", integrationSlug: "agno" },
        global: {
          plugins: [store, router],
          stubs: {
            AIRichSetupCard: {
              name: "AIRichSetupCard",
              props: ["tokenState"],
              template: "<div />",
            },
          },
        },
      });
      return wrapper.findComponent({ name: "AIRichSetupCard" });
    };
    const banner = () => wrapper.find('[data-test="ai-integration-detail-passcode-unavailable"]');

    afterEach(() => {
      mocks.richFor = "";
      mocks.raw = "";
      mocks.ready = true;
    });

    it("is loading until the credential read settles", () => {
      expect(mountRich(false, "").props("tokenState")).toBe("loading");
      expect(banner().exists()).toBe(false);
    });

    it("is ready with a passcode", () => {
      expect(mountRich(true, "pass").props("tokenState")).toBe("ready");
      expect(banner().exists()).toBe(false);
    });

    it("shows no banner when the card content has no token placeholder", () => {
      expect(mountRich(true, "", "no placeholder here").props("tokenState")).toBe("unavailable");
      expect(banner().exists()).toBe(false);
    });

    it("is unavailable without a passcode and shows the warning banner", () => {
      expect(mountRich(true, "").props("tokenState")).toBe("unavailable");
      expect(banner().exists()).toBe(true);
    });

    it("hands the same state to the coding-agent tab", async () => {
      await router.push({ path: "/", query: { tab: "agent" } });
      mountRich(false, "");
      await flushPromises();
      expect(wrapper.findComponent({ name: "CodingAgentSetup" }).props("tokenState")).toBe(
        "loading",
      );
      await router.push({ path: "/" });
    });
  });

  describe("provider heading", () => {
    const heading = () => wrapper.find('h1[data-test="ai-integration-detail-title"]');
    const mountAgno = (tab: string, hostTitled = false) => {
      mocks.richFor = "agno";
      mocks.raw = "curl {token}";
      return router.push({ path: "/", query: { tab } }).then(() => {
        wrapper = mount(AIIntegrationDetail, {
          props: { categorySlug: "frameworks", integrationSlug: "agno" },
          global: {
            plugins: [store, router],
            provide: { [PAGE_HEADING_OWNED_KEY]: computed(() => hostTitled) },
            stubs: { AIRichSetupCard: { name: "AIRichSetupCard", template: "<div />" } },
          },
        });
        return flushPromises();
      });
    };

    afterEach(() => {
      mocks.richFor = "";
      mocks.raw = "";
      store.state.organizationData.organizationPasscodeForbidden = false;
    });

    it("names the provider on the coding-agent tab of a page without a title", async () => {
      await mountAgno("agent");
      expect(heading().text()).toBe("Rich");
    });

    it("leaves the name to the rich card's hero on the step-by-step tab", async () => {
      await mountAgno("steps");
      expect(heading().exists()).toBe(false);
    });

    it("names the provider while a forbidden passcode replaces the card with a banner", async () => {
      store.state.organizationData.organizationPasscodeForbidden = true;
      await mountAgno("steps");
      expect(wrapper.find('[data-test="ai-integration-detail-passcode-forbidden"]').exists()).toBe(
        true,
      );
      expect(heading().text()).toBe("Rich");
    });

    it("adds no heading under a page that already has a title", async () => {
      await mountAgno("agent", true);
      expect(heading().exists()).toBe(false);
    });
  });
});
