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
//
// @vitest-environment jsdom
//

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, nextTick, reactive, type Component, type SetupContext } from "vue";

let mockIsEnterprise = "false";
let mockIsCloud = "false";
vi.mock("@/aws-exports", () => ({
  default: {
    get isEnterprise() {
      return mockIsEnterprise;
    },
    get isCloud() {
      return mockIsCloud;
    },
  },
}));

const mockState = reactive<{
  selectedOrganization: { identifier: string };
  zoConfig: Record<string, unknown>;
}>({ selectedOrganization: { identifier: "test-org" }, zoConfig: {} });
vi.mock("vuex", () => ({
  useStore: () => ({ state: mockState }),
}));

const mockRoute = reactive<{ name: string; query: Record<string, string>; meta: object }>({
  name: "aiLLMInsights",
  query: {},
  meta: {},
});
const mockPush = vi.fn(() => Promise.resolve());
vi.mock("vue-router", () => ({
  useRoute: () => mockRoute,
  useRouter: () => ({ push: mockPush }),
}));

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

const SectionRailStub = {
  props: ["groups", "activeKey", "title", "icon", "collapsible", "collapsed"],
  // Rendered item keys, because findComponent loses this stub once the page swaps out.
  template:
    '<div class="section-rail"><template v-for="g in groups" :key="g.label"><i v-for="item in g.items" :key="item.key" :data-rail-item="item.key" /></template><slot name="footer" :collapsed="collapsed" /></div>',
};

const OTabsStub = {
  name: "OTabs",
  props: ["modelValue", "align"],
  emits: ["change"],
  template: '<div data-test="tabs-stub"><slot /></div>',
};

const OTabStub = {
  props: ["name"],
  template: '<b :data-tab="name"><slot /></b>',
};

async function mountShell() {
  // Imported per test, after vi.resetModules, so each mount reads that test's edition flags.
  const Index = (await import("./Index.vue")).default;
  // The routed page draws the tabs the shell provides, under its title.
  const AiSectionTabs = (await import("@/enterprise/components/AIObservability/AiSectionTabs.vue"))
    .default;
  return mount(Index, {
    global: {
      stubs: {
        SectionRail: SectionRailStub,
        OTabs: OTabsStub,
        OTab: OTabStub,
        OPageLayout: { template: '<div><slot name="sidebar" /><slot /></div>' },
        OEmptyState: { template: "<div />" },
        OnlineEvalsDisabled: { template: '<div data-test="online-evals-disabled" />' },
        RouterView: {
          components: { AiSectionTabs },
          template: '<div data-test="router-view"><AiSectionTabs /></div>',
        },
      },
    },
  });
}

type Shell = VueWrapper;

interface RailItem {
  key: string;
  to: { name?: string; query?: Record<string, string> };
  locked?: boolean;
  lockedMessage?: unknown;
}

function groupsOf(wrapper: Shell) {
  return wrapper.findComponent(SectionRailStub).props("groups") as Array<{
    label: string;
    items: RailItem[];
  }>;
}

function itemsOf(wrapper: Shell) {
  return groupsOf(wrapper).flatMap((g) => g.items);
}

function item(wrapper: Shell, key: string) {
  return itemsOf(wrapper).find((i) => i.key === key)!;
}

function configureOf(wrapper: Shell) {
  return wrapper.find('[data-test="ai-secondary-nav-configure"]');
}

function configureKeysOf(wrapper: Shell) {
  return (wrapper.vm as any).$.setupState.configureItems.map((i: RailItem) => i.key);
}

function tabsOf(wrapper: Shell) {
  return wrapper.findAll("[data-tab]").map((tab) => tab.attributes("data-tab"));
}

function activeTabOf(wrapper: Shell) {
  return wrapper.findComponent(OTabsStub).props("modelValue");
}

const ALL_GROUP_LABELS = [
  "aiObservability.sections.monitor",
  "aiObservability.sections.evaluate",
  "aiObservability.sections.improve",
];

const MONITOR_KEYS = ["llmInsights", "sessions", "costUsage", "agents"];

const ALL_ITEM_KEYS = [
  ...MONITOR_KEYS,
  "evaluations",
  "scorers",
  "discovery",
  "queues",
  "experiments",
  "datasets",
  "prompts",
  "playground",
];

// Listed in the menu at the rail's foot, not as rail rows.
const CONFIGURE_KEYS = ["llmProviders", "agentMapping"];

// The first import transforms the shell's whole import graph; pay for it once, outside a test's timeout.
beforeAll(() => import("./Index.vue"), 30_000);

beforeEach(() => {
  vi.resetModules();
  mockPush.mockClear();
  mockIsEnterprise = "false";
  mockIsCloud = "false";
  mockState.zoConfig = {};
  mockRoute.name = "aiLLMInsights";
  mockRoute.query = {};
  mockRoute.meta = {};
});

describe("AIObservabilityShell — OSS builds (isEnterprise and isCloud both false)", () => {
  const OSS_ITEM_KEYS = ["llmInsights", "sessions", "costUsage"];

  it("lists only the Monitor sections OSS serves", async () => {
    const wrapper = await mountShell();
    expect(groupsOf(wrapper).map((g) => g.label)).toEqual(["aiObservability.sections.monitor"]);
    expect(itemsOf(wrapper).map((i) => i.key)).toEqual(OSS_ITEM_KEYS);
  });

  it("leaves the sections OSS serves for real unlocked", async () => {
    const wrapper = await mountShell();
    for (const key of OSS_ITEM_KEYS) {
      expect(item(wrapper, key).locked, key).toBeFalsy();
    }
  });

  it("drops every Enterprise-only item and the Configure menu instead of locking them", async () => {
    const wrapper = await mountShell();
    const keys = itemsOf(wrapper).map((i) => i.key);
    for (const key of [...ALL_ITEM_KEYS, ...CONFIGURE_KEYS].filter(
      (k) => !OSS_ITEM_KEYS.includes(k),
    )) {
      expect(keys, key).not.toContain(key);
    }
    expect(itemsOf(wrapper).some((i) => i.locked)).toBe(false);
    expect(configureOf(wrapper).exists()).toBe(false);
  });

  it("points each tabbed item at its first tab's route", async () => {
    const wrapper = await mountShell();
    expect(item(wrapper, "llmInsights").to.name).toBe("aiLLMInsights");
    expect(item(wrapper, "costUsage").to.name).toBe("aiUsers");
  });

  it("keeps the OSS sections when online evaluations are off, since that flag does not apply here", async () => {
    mockState.zoConfig = { online_evals_enabled: false };
    const wrapper = await mountShell();
    expect(itemsOf(wrapper).map((i) => i.key)).toEqual(OSS_ITEM_KEYS);
  });
});

describe("AIObservabilityShell — enterprise/cloud builds with online evaluations on", () => {
  beforeEach(() => {
    mockState.zoConfig = { version: "v1", online_evals_enabled: true };
  });

  it("shows every group and every item, all unlocked, when isEnterprise is true", async () => {
    mockIsEnterprise = "true";
    const wrapper = await mountShell();
    const groups = groupsOf(wrapper);
    expect(groups.map((g) => g.label)).toEqual(ALL_GROUP_LABELS);
    expect(groups[0].items.map((i) => i.key)).toEqual(MONITOR_KEYS);
    expect(itemsOf(wrapper).map((i) => i.key)).toEqual(ALL_ITEM_KEYS);
    expect(configureKeysOf(wrapper)).toEqual(CONFIGURE_KEYS);
    expect(itemsOf(wrapper).every((i) => !i.locked)).toBe(true);
  });

  it("shows every group and every item, all unlocked, when isCloud is true, even with isEnterprise false", async () => {
    mockIsCloud = "true";
    const wrapper = await mountShell();
    const groups = groupsOf(wrapper);
    expect(groups).toHaveLength(3);
    expect(groups[0].items.map((i) => i.key)).toEqual(MONITOR_KEYS);
    expect(itemsOf(wrapper).every((i) => !i.locked)).toBe(true);
  });

  it("renders the page on an evaluation route", async () => {
    mockIsEnterprise = "true";
    mockRoute.name = "aiDatasets";
    mockRoute.meta = { requiresOnlineEvals: true };
    const wrapper = await mountShell();
    expect(wrapper.find('[data-test="router-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="online-evals-disabled"]').exists()).toBe(false);
  });

  it("keeps the Configure pages out of the rail rows and lights their menu on one of them", async () => {
    mockIsEnterprise = "true";
    mockRoute.name = "genAiAgentMapping";
    const wrapper = await mountShell();
    const keys = itemsOf(wrapper).map((i) => i.key);
    for (const key of CONFIGURE_KEYS) expect(keys, key).not.toContain(key);
    expect(configureOf(wrapper).attributes("aria-current")).toBe("true");

    mockRoute.name = "aiDatasets";
    await nextTick();
    expect(configureOf(wrapper).attributes("aria-current")).toBeUndefined();
  });

  it("opens a Configure page from the menu under its Settings route name, keeping the org", async () => {
    mockIsEnterprise = "true";
    const wrapper = await mountShell();
    await configureOf(wrapper).trigger("click");
    await vi.waitFor(() =>
      expect(document.querySelector('[data-test="ai-secondary-nav-agent-mapping"]')).toBeTruthy(),
    );
    document
      .querySelector<HTMLElement>('[data-test="ai-secondary-nav-agent-mapping"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
    expect(mockPush).toHaveBeenCalledWith({
      name: "genAiAgentMapping",
      query: { org_identifier: "test-org" },
    });
    wrapper.unmount();
  });

  it("lists model pricing in Configure only while its flag is on", async () => {
    mockState.zoConfig = { ...mockState.zoConfig, model_pricing_enabled: true };
    mockIsEnterprise = "true";
    const wrapper = await mountShell();
    expect(configureKeysOf(wrapper)).toEqual(["llmProviders", "modelPricing", "agentMapping"]);
  });

  it("lists Playground beside Prompts and lights it on its page", async () => {
    mockIsEnterprise = "true";
    mockRoute.name = "aiPlayground";
    const wrapper = await mountShell();
    expect(wrapper.findComponent(SectionRailStub).props("activeKey")).toBe("playground");
    expect(item(wrapper, "playground").to.name).toBe("aiPlayground");
    expect(wrapper.find('[data-test="ai-section-tabs"]').exists()).toBe(false);
  });
});

describe("AIObservabilityShell — tabs of a rail item", () => {
  beforeEach(() => {
    mockIsEnterprise = "true";
    mockState.zoConfig = { version: "v1", online_evals_enabled: true };
  });

  it.each([
    ["aiAgentBehavior", {}, "agents", "agentBehavior", ["agentGraph", "agentBehavior"]],
    ["aiBudgets", {}, "costUsage", "budgets", ["users", "budgets"]],
    ["aiRemoteTaskDetail", {}, "experiments", "remoteTasks", ["experiments", "remoteTasks"]],
    ["aiEvaluations", { tab: "scorers" }, "scorers", "scorers", ["scorers", "scoreConfigs"]],
    [
      "aiEvaluations",
      { tab: "scoreConfigs" },
      "scorers",
      "scoreConfigs",
      ["scorers", "scoreConfigs"],
    ],
    ["aiEvaluations", {}, "evaluations", "quality", ["quality", "jobs"]],
  ])("on %s %o lights rail item %s and tab %s", async (name, query, railKey, tab, tabs) => {
    mockRoute.name = name;
    mockRoute.query = query as Record<string, string>;
    const wrapper = await mountShell();
    expect(wrapper.findComponent(SectionRailStub).props("activeKey")).toBe(railKey);
    expect(tabsOf(wrapper)).toEqual(tabs);
    expect(activeTabOf(wrapper)).toBe(tab);
  });

  // Every tab of a rail item carries that item's header, as Alerts keeps "Alerts".
  it.each(["aiUsers", "aiBudgets"])("keeps Cost & Usage's header on %s", async (name) => {
    mockRoute.name = name;
    const wrapper = await mountShell();
    expect((wrapper.vm as any).$.setupState.activeItemHeader).toEqual({
      title: "aiObservability.nav.costUsage",
      icon: "paid",
    });
  });

  it("draws no tab strip for a rail item of its own", async () => {
    mockRoute.name = "aiQueueDetail";
    const wrapper = await mountShell();
    expect(wrapper.findComponent(SectionRailStub).props("activeKey")).toBe("queues");
    expect(wrapper.find('[data-test="ai-section-tabs"]').exists()).toBe(false);
  });

  it("opens another tab on its own route, keeping the org", async () => {
    mockRoute.name = "aiEvaluations";
    mockRoute.query = { tab: "scorers" };
    const wrapper = await mountShell();
    wrapper.findComponent(OTabsStub).vm.$emit("change", "scoreConfigs");
    expect(mockPush).toHaveBeenCalledWith({
      name: "aiEvaluations",
      query: { org_identifier: "test-org", tab: "scoreConfigs" },
    });
  });

  it("does not navigate when the active tab is picked again", async () => {
    mockRoute.name = "aiAgentGraph";
    const wrapper = await mountShell();
    wrapper.findComponent(OTabsStub).vm.$emit("change", "agentGraph");
    expect(mockPush).not.toHaveBeenCalled();
  });
});

// O2_EVAL_ENABLED=false: evaluation sections leave the rail and deep links show the disabled state.
describe("AIObservabilityShell — enterprise/cloud builds with online evaluations off", () => {
  beforeEach(() => {
    mockIsEnterprise = "true";
    mockState.zoConfig = { version: "v1", online_evals_enabled: false };
  });

  it("lists only Monitor and Prompts — the sections whose APIs do not need evaluations", async () => {
    const wrapper = await mountShell();
    expect(groupsOf(wrapper).map((g) => g.label)).toEqual([
      "aiObservability.sections.monitor",
      "aiObservability.sections.improve",
    ]);
    expect(itemsOf(wrapper).map((i) => i.key)).toEqual([...MONITOR_KEYS, "prompts"]);
  });

  it("drops Playground, leaving Prompts as it is", async () => {
    mockRoute.name = "aiPrompts";
    const wrapper = await mountShell();
    expect(wrapper.findComponent(SectionRailStub).props("activeKey")).toBe("prompts");
    expect(itemsOf(wrapper).map((i) => i.key)).not.toContain("playground");
  });

  it("renders the disabled state instead of the page on a deep link to an evaluation route", async () => {
    mockRoute.name = "aiEvaluations";
    mockRoute.query = { tab: "scorers" };
    mockRoute.meta = { requiresOnlineEvals: true };
    const wrapper = await mountShell();
    expect(wrapper.find('[data-test="online-evals-disabled"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="router-view"]').exists()).toBe(false);
    // The rail item stays lit even though the rail no longer lists it.
    expect(wrapper.findComponent(SectionRailStub).props("activeKey")).toBe("scorers");
  });

  it("swaps the page for the disabled state and drops the sections when /config turns evaluations off", async () => {
    mockState.zoConfig = { version: "v1", online_evals_enabled: true };
    mockRoute.name = "aiExperiments";
    mockRoute.meta = { requiresOnlineEvals: true };
    const wrapper = await mountShell();
    expect(wrapper.find('[data-test="router-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-rail-item="experiments"]').exists()).toBe(true);
    expect(tabsOf(wrapper)).toEqual(["experiments", "remoteTasks"]);

    mockState.zoConfig = { version: "v1", online_evals_enabled: false };
    await nextTick();
    expect(wrapper.find('[data-test="online-evals-disabled"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="router-view"]').exists()).toBe(false);
    expect(wrapper.find('[data-rail-item="prompts"]').exists()).toBe(true);
    expect(wrapper.find('[data-rail-item="experiments"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="ai-section-tabs"]').exists()).toBe(false);
  });
});

describe("AIObservabilityShell — Explain questions from the routed page", () => {
  async function mountWithPage(page: Component) {
    // Imported per test like mountShell, after vi.resetModules.
    const Index = (await import("./Index.vue")).default;
    return mount(Index, {
      global: {
        stubs: {
          SectionRail: SectionRailStub,
          OPageLayout: { template: '<div><slot name="sidebar" /><slot /></div>' },
          RouterView: {
            setup:
              (_: unknown, { slots }: SetupContext) =>
              () =>
                slots.default?.({ Component: h(page) }),
          },
        },
      },
    });
  }

  it("forwards a page's question to the main layout", async () => {
    const AskingPage = defineComponent({
      emits: ["sendToAiChat"],
      template: `<button data-test="ask" @click="$emit('sendToAiChat', 'why?', true)" />`,
    });
    const wrapper = await mountWithPage(AskingPage);
    await wrapper.find('[data-test="ask"]').trigger("click");
    expect(wrapper.emitted("sendToAiChat")).toEqual([["why?", true]]);
  });

  it("passes no listener to a fragment-root page that does not ask, so Vue does not warn", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const FragmentPage = defineComponent({ template: "<i data-test='a' /><i />" });
    const wrapper = await mountWithPage(FragmentPage);
    expect(wrapper.find('[data-test="a"]').exists()).toBe(true);
    expect(warn.mock.calls.flat().join(" ")).not.toMatch(/Extraneous non-emits event listeners/);
    warn.mockRestore();
  });
});

describe("AIObservabilityShell — section rail on a tablet", () => {
  const original = window.matchMedia;
  afterEach(() => {
    window.matchMedia = original;
    window.localStorage.clear();
  });

  const atWidth = (px: number) => {
    window.matchMedia = vi.fn((query: string) => {
      const rem = Number(/min-width:\s*([\d.]+)rem/.exec(query)?.[1] ?? 0);
      return {
        matches: px >= rem * 16,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    });
  };
  const railCollapsed = (wrapper: Shell) =>
    wrapper.findComponent(SectionRailStub).props("collapsed");

  it("folds the rail to its icons on a tablet and lets the toggle open it without remembering", async () => {
    atWidth(800);
    const wrapper = await mountShell();
    expect(railCollapsed(wrapper)).toBe(true);

    wrapper.findComponent(SectionRailStub).vm.$emit("update:collapsed", false);
    await nextTick();
    expect(railCollapsed(wrapper)).toBe(false);
    expect(window.localStorage.getItem("o2-ai-rail-collapsed")).toBeNull();
  });

  it("keeps the remembered open rail on a desktop", async () => {
    atWidth(1440);
    const wrapper = await mountShell();
    expect(railCollapsed(wrapper)).toBe(false);
  });
});
