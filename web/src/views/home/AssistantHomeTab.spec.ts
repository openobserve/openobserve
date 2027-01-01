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
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, nextTick, reactive } from "vue";

import i18n from "@/locales";
import enUS from "@/locales/languages/en-US.json";
import store from "@/test/unit/helpers/store";

import {
  CAPABILITY_CARDS,
  INVESTIGATE_CARDS,
} from "@/components/ai-assistant/welcome/welcomeContent";

import AssistantHomeTab from "./AssistantHomeTab.vue";

const mocks = vi.hoisted(() => ({
  state: { value: "ai" as string },
  offReason: { value: null as string | null },
  historyOnly: { value: false },
  lgUp: { value: true },
  query: {} as Record<string, string>,
  runtimeRead: vi.fn(),
  listOrgRcaRuns: vi.fn(),
  railMounted: vi.fn(),
  focusAsk: vi.fn(),
  fill: vi.fn(),
  agent: { value: null as string | null },
  send: vi.fn(),
  push: vi.fn(() => Promise.resolve()),
}));

vi.mock("./useAgentHomeState", async () => {
  const { computed, reactive: live } = await import("vue");
  const state = live(mocks.state);
  const off = live(mocks.offReason);
  const historyOnly = live(mocks.historyOnly);
  return {
    useAgentHomeState: () => ({
      state: computed(() => state.value),
      offReason: computed(() => off.value),
      historyOnly: computed(() => historyOnly.value),
    }),
  };
});
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed, reactive: live } = await import("vue");
  const lg = live(mocks.lgUp);
  return { default: () => ({ lgUp: computed(() => lg.value) }) };
});
vi.mock("@/composables/assistant", () => ({
  byteSize: (text: string) => text.length,
  useAssistantRuns: () => {
    mocks.runtimeRead();
    return { rows: { value: [] }, active: { value: 0 }, cap: { value: 3 } };
  },
}));
// Packs stay off unless a spec turns them on; the offer is a double whose button asks with a chip.
const packs = vi.hoisted(() => ({ enabled: false }));
vi.mock("@/constants/starterPacks", () => ({
  get STARTER_PACKS_ENABLED() {
    return packs.enabled;
  },
}));
vi.mock("@/components/starterPacks/StarterPackCatalogGate.vue", () => ({
  __esModule: true,
  default: { name: "StarterPackCatalogGate", props: ["org"], template: "<div><slot /></div>" },
}));
vi.mock("@/components/starterPacks/StarterPackOffer.vue", () => ({
  __esModule: true,
  default: {
    name: "StarterPackOffer",
    props: ["org", "variant"],
    emits: ["ask", "digest"],
    template:
      "<button data-test=\"pack-offer-stub\" :data-variant=\"variant\" @click=\"$emit('ask', 'Which packs?', { id: 'starter-pack-digest' })\" />",
  },
}));
vi.mock("@/services/rca_runs_org", () => ({ listOrgRcaRuns: mocks.listOrgRcaRuns }));
vi.mock("vue-router", () => ({
  useRoute: () => ({ query: mocks.query }),
  useRouter: () => ({ push: mocks.push }),
}));
vi.mock("@/components/ai-assistant/welcome/AssistantLauncher.vue", () => ({
  default: {
    name: "AssistantLauncher",
    props: ["pageRange", "fixedAgent", "askPlaceholder"],
    data: () => ({ agent: mocks.agent.value }),
    methods: {
      focusAsk: () => mocks.focusAsk(),
      fill: (...args: unknown[]) => mocks.fill(...args),
      send: (prompt: string) => mocks.send(prompt),
    },
    template:
      '<div data-test="launcher-stub" :data-agent="fixedAgent" :data-placeholder="askPlaceholder" />',
  },
}));
vi.mock("@/components/ai-assistant/welcome/AssistantNewChatBelow.vue", () => ({
  default: {
    name: "AssistantNewChatBelow",
    emits: ["ask", "open-chat"],
    template: '<div data-test="new-chat-below-stub" />',
  },
}));
vi.mock("./AgentHomeAskNote.vue", () => ({
  default: {
    name: "AgentHomeAskNote",
    props: ["reason"],
    template: '<p data-test="ask-note-stub" :data-reason="reason" />',
  },
}));
// The async rail reads `default` only off a module namespace.
vi.mock("./HomeChatsRail.vue", () => ({
  __esModule: true,
  default: {
    name: "HomeChatsRail",
    mounted: () => mocks.railMounted(),
    props: { investigations: Boolean },
    template: '<div data-test="chats-rail-stub" :data-investigations="String(investigations)" />',
  },
}));

const mountTab = (props: { noData?: boolean } = {}) =>
  mount(AssistantHomeTab, { props, global: { plugins: [i18n, store] } });

const set = (target: { value: unknown }, value: unknown) => (reactive(target).value = value);

describe("AssistantHomeTab", () => {
  beforeEach(() => {
    set(mocks.state, "ai");
    set(mocks.offReason, null);
    set(mocks.historyOnly, false);
    set(mocks.lgUp, true);
    mocks.query = {};
    mocks.runtimeRead.mockReset();
    mocks.listOrgRcaRuns.mockReset();
    mocks.railMounted.mockReset();
    mocks.focusAsk.mockReset();
    mocks.fill.mockReset();
    mocks.agent.value = null;
    mocks.send.mockReset();
    mocks.push.mockClear();
    localStorage.clear();
    store.state.currentuser.role = "admin";
  });

  it("with the agent on, shows the greeting, then the Ask box, in one centred column", async () => {
    const wrapper = mountTab();
    await flushPromises();
    expect(wrapper.find('[data-test="launcher-stub"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="ask-note-stub"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="agent-home-greeting-answers"]').exists()).toBe(false);
    const main = wrapper.get('[data-test="assistant-home-main"]').element;
    expect(main).toBeTruthy();
    expect(wrapper.findAll('[data-test="launcher-stub"]')).toHaveLength(1);
    expect(wrapper.get('[data-test="assistant-home-main"]').classes()).toEqual(
      expect.arrayContaining(["mx-auto", "max-w-5xl"]),
    );
    for (const gone of [
      "assistant-home-aside",
      "assistant-home-threads",
      "agent-home-brief-me",
      "agent-home-since",
    ]) {
      expect(wrapper.find(`[data-test="${gone}"]`).exists()).toBe(false);
    }
  });

  it("in an org with no data, keeps the whole home and adds one note under the Ask box that opens the data sources", async () => {
    const wrapper = mountTab({ noData: true });
    await flushPromises();
    const note = wrapper.get('[data-test="agent-home-no-data-note"]');
    expect(wrapper.get('[data-test="launcher-stub"]').element.nextElementSibling).toBe(
      note.element,
    );
    expect(note.element.nextElementSibling).toBe(
      wrapper.get('[data-test="assistant-capability-cards"]').element.parentElement,
    );
    expect(note.classes()).toEqual(expect.arrayContaining(["mx-auto", "w-full", "max-w-174"]));
    expect(note.text()).toContain("No data yet");
    expect(wrapper.findComponent({ name: "AssistantNewChatBelow" }).exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-home-chats"]').exists()).toBe(true);
    await note.get('[data-test="agent-home-no-data-sources"]').trigger("click");
    expect(mocks.push).toHaveBeenCalledWith({
      name: "recommended",
      query: { org_identifier: store.state.selectedOrganization.identifier },
    });
  });

  it("draws no data note for an org with data", async () => {
    const wrapper = mountTab();
    await flushPromises();
    expect(wrapper.find('[data-test="agent-home-no-data-note"]').exists()).toBe(false);
  });

  it("hands the Ask box no range of its own, so it asks over the window its chip shows", async () => {
    for (const query of [{}, { period: "7d" }, { from: "1500", to: "2500" }]) {
      mocks.query = query;
      const wrapper = mountTab();
      await flushPromises();
      expect(
        wrapper.getComponent({ name: "AssistantLauncher" }).props("pageRange"),
      ).toBeUndefined();
    }
  });

  it("puts the capability cards, then the first-chat starter under the Ask box, with no chat search dialog", async () => {
    const wrapper = mountTab();
    await flushPromises();
    const below = wrapper.getComponent({ name: "AssistantNewChatBelow" });
    expect(below.classes()).toEqual(expect.arrayContaining(["mx-auto", "max-w-174"]));
    // The cards share a cell with the hidden other set, so the cell is what sits in the column.
    const cell = wrapper.get('[data-test="assistant-capability-cards"]').element.parentElement;
    expect(wrapper.get('[data-test="launcher-stub"]').element.nextElementSibling).toBe(cell);
    expect(cell?.nextElementSibling).toBe(below.element);
    const reserve = wrapper.get('[data-test="assistant-capability-cards-reserve"]');
    expect(reserve.classes()).toContain("invisible");
    expect(reserve.attributes("aria-hidden")).toBe("true");
    expect(wrapper.findComponent({ name: "AssistantChatSearch" }).exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-home-examples"]').exists()).toBe(false);
    below.vm.$emit("ask", "What can you do?");
    expect(mocks.send).toHaveBeenCalledWith("What can you do?");
  });

  it("offers nothing under the box while the gate loads or when the agent cannot answer", async () => {
    for (const [state, reason] of [
      ["loading", null],
      ["budget", null],
      ["noai", "off_for_org"],
    ] as const) {
      set(mocks.state, state);
      set(mocks.offReason, reason);
      const wrapper = mountTab();
      await flushPromises();
      expect(wrapper.findComponent({ name: "AssistantNewChatBelow" }).exists()).toBe(false);
      wrapper.unmount();
    }
  });

  it("asks the Ask box to take focus on mount", async () => {
    mountTab();
    await flushPromises();
    expect(mocks.focusAsk).toHaveBeenCalledTimes(1);
  });

  it("asks nothing to focus when the agent is off", async () => {
    set(mocks.offReason, "off");
    mountTab();
    await flushPromises();
    expect(mocks.focusAsk).not.toHaveBeenCalled();
  });

  it("on a wide screen with the agent on, lists the chats in a see-through left rail beside the column, mounted once", async () => {
    const wrapper = mountTab();
    await vi.waitFor(() => expect(mocks.railMounted).toHaveBeenCalled());
    const rail = wrapper.get('[data-test="assistant-home-chats"]');
    expect(rail.element.tagName).toBe("ASIDE");
    expect(rail.attributes("aria-label")).toBe("Chats");
    expect(rail.classes()).toEqual(
      expect.arrayContaining([
        "w-64",
        "shrink-0",
        "h-full",
        "border-e",
        "border-border-subtle",
        "bg-surface-base/40",
      ]),
    );
    expect(rail.classes()).not.toContain("bg-surface-panel");
    expect(rail.classes()).not.toContain("border-border-default");
    expect(rail.element.parentElement?.classList.contains("flex")).toBe(true);
    expect(rail.element.nextElementSibling).toBe(
      wrapper.get('[data-test="assistant-home-tab"]').element,
    );
    expect(rail.find('[data-test="chats-rail-stub"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="assistant-home-tab"]').classes()).toEqual(
      expect.arrayContaining(["flex-1", "overflow-y-auto"]),
    );
    expect(mocks.railMounted).toHaveBeenCalledTimes(1);
  });

  it("keeps the chats rail with the credits used up, so past chats stay readable", async () => {
    set(mocks.state, "budget");
    const wrapper = mountTab();
    await vi.waitFor(() => expect(mocks.railMounted).toHaveBeenCalledTimes(1));
    expect(wrapper.find('[data-test="chats-rail-stub"]').exists()).toBe(true);
  });

  it("lists a read-only role's chats beside the note, with no Ask box", async () => {
    set(mocks.state, "noai");
    set(mocks.offReason, "no_permission");
    set(mocks.historyOnly, true);
    const wrapper = mountTab();
    await vi.waitFor(() => expect(mocks.railMounted).toHaveBeenCalledTimes(1));
    expect(wrapper.find('[data-test="ask-note-stub"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="launcher-stub"]').exists()).toBe(false);
  });

  it("draws no chats rail and reads no chats on a phone, with no agent, on Open Source or while the gate loads", async () => {
    const cases: [state: string, wide: boolean][] = [
      ["ai", false],
      ["noai", true],
      ["oss", true],
      ["loading", true],
    ];
    for (const [state, wide] of cases) {
      set(mocks.state, state);
      set(mocks.lgUp, wide);
      const wrapper = mountTab();
      await flushPromises();
      expect(wrapper.find('[data-test="assistant-home-chats"]').exists()).toBe(false);
      wrapper.unmount();
    }
    expect(mocks.railMounted).not.toHaveBeenCalled();
  });

  it("keeps the Ask box in flow right under the greeting, centred in the page, on every screen size", async () => {
    for (const wide of [true, false]) {
      set(mocks.lgUp, wide);
      const wrapper = mountTab();
      await flushPromises();
      const main = wrapper.get('[data-test="assistant-home-main"]');
      expect(main.classes()).toEqual(
        expect.arrayContaining(["flex", "flex-col", "justify-center-safe", "max-md:justify-start"]),
      );
      const ask = wrapper.get('[data-test="launcher-stub"]');
      expect(ask.element.previousElementSibling?.getAttribute("data-test")).toBe(
        "assistant-home-hero",
      );
      expect(ask.classes()).toEqual(expect.arrayContaining(["mx-auto", "w-full", "max-w-174"]));
      for (const pinned of ["sticky", "bottom-0", "mt-auto", "z-10", "from-surface-base"]) {
        expect(ask.classes()).not.toContain(pinned);
      }
      expect(wrapper.get('[data-test="assistant-home-tab"]').classes()).not.toContain(
        "max-md:pb-0",
      );
      wrapper.unmount();
    }
  });

  it("holds the Ask box in a scroller in both modes, so an @ menu the launcher opens below stays reachable", async () => {
    for (const props of [{}, { investigate: true }]) {
      const wrapper = mount(AssistantHomeTab, { props, global: { plugins: [i18n, store] } });
      await flushPromises();
      const scroller = wrapper
        .get('[data-test="launcher-stub"]')
        .element.closest('[data-test="assistant-home-tab"], [data-test="auto-investigate"]');
      expect(scroller?.classList.contains("overflow-y-auto")).toBe(true);
      wrapper.unmount();
    }
  });

  it("with credits used up, keeps the Ask box and offers nothing that asks a question", async () => {
    packs.enabled = true;
    set(mocks.state, "budget");
    const wrapper = mountTab();
    await flushPromises();
    expect(wrapper.find('[data-test="launcher-stub"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="ask-note-stub"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-capability-cards"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="pack-offer-stub"]').exists()).toBe(false);
    packs.enabled = false;
  });

  it("with no agent, swaps the Ask box for the reason", async () => {
    set(mocks.state, "noai");
    set(mocks.offReason, "off_for_org");
    const wrapper = mountTab();
    await flushPromises();
    expect(wrapper.get('[data-test="ask-note-stub"]').attributes("data-reason")).toBe(
      "off_for_org",
    );
  });

  it("on Open Source, reads no assistant runtime", async () => {
    set(mocks.state, "oss");
    set(mocks.offReason, "oss");
    const wrapper = mountTab();
    await flushPromises();
    expect(mocks.runtimeRead).not.toHaveBeenCalled();
    expect(wrapper.get('[data-test="ask-note-stub"]').attributes("data-reason")).toBe("oss");
  });

  it("reads no RCA runs on load", async () => {
    mountTab();
    await flushPromises();
    expect(mocks.listOrgRcaRuns).not.toHaveBeenCalled();
  });

  it("draws no Needs Attention section, no Needs you list and no Problems", async () => {
    for (const offReason of [null, "off_for_org"]) {
      set(mocks.offReason, offReason);
      const wrapper = mountTab();
      await flushPromises();
      expect(wrapper.find('[data-test^="home-attention"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain("Needs Attention");
      expect(wrapper.text()).not.toContain("Needs you");
      wrapper.unmount();
    }
    const wrapper = mountTab();
    await flushPromises();
    expect(wrapper.find('[data-test="agent-home-greeting-need-you"]').exists()).toBe(false);
  });

  it("draws no health strip: no chips and no pages line, the greeting flows into the Ask box", async () => {
    const wrapper = mountTab();
    await flushPromises();
    expect(wrapper.find('[data-test^="home-health"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Page In Range");
    const main = wrapper.get('[data-test="assistant-home-main"]').element;
    const order = [...main.querySelectorAll("[data-test]")]
      .map((el) => el.getAttribute("data-test"))
      .filter((id) => ["agent-home-greeting", "launcher-stub"].includes(id ?? ""));
    expect(order).toEqual(["agent-home-greeting", "launcher-stub"]);
  });

  it("offers four capability cards that fill the Ask box with their prompt and agent, and no dashboards section", async () => {
    const wrapper = mountTab();
    await flushPromises();
    const cards = wrapper.findAll(
      '[data-test="assistant-capability-cards"] [data-test^="assistant-capability-"][type="button"]',
    );
    expect(cards.map((card) => card.attributes("data-test"))).toEqual([
      "assistant-capability-query",
      "assistant-capability-incident",
      "assistant-capability-dashboard",
      "assistant-capability-alert",
    ]);
    await cards[1].trigger("click");
    expect(mocks.fill).toHaveBeenCalledWith("Help me investigate an incident", "sre");
    expect(wrapper.find('[data-test="agent-home-dashboards"]').exists()).toBe(false);
    set(mocks.offReason, "budget");
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-capability-cards"]').exists()).toBe(false);
  });

  it("shows the investigate cards while the launcher has the SRE agent picked, and Home's otherwise", async () => {
    mocks.agent.value = "sre";
    const wrapper = mountTab();
    await flushPromises();
    const ids = () =>
      wrapper
        .findAll(
          '[data-test="assistant-capability-cards"] [data-test^="assistant-capability-"][type="button"]',
        )
        .map((card) => card.attributes("data-test"));
    const hint = () => wrapper.get('[data-test="launcher-stub"]').attributes("data-placeholder");
    expect(ids()).toEqual(INVESTIGATE_CARDS.map((card) => `assistant-capability-${card.id}`));
    const tagline = () => wrapper.get('[data-test="assistant-home-tagline"]').text();
    const greeting = () => wrapper.get('[data-test="agent-home-greeting"]').text();
    const homeGreeting = greeting();
    expect(hint()).toBeTruthy();
    expect(tagline()).toContain(`I'm ${enUS.brand.autoInvestigate}. I can trace an alert`);
    await wrapper.getComponent({ name: "AssistantLauncher" }).setData({ agent: "o2-ai" });
    expect(ids()).toEqual(CAPABILITY_CARDS.map((card) => `assistant-capability-${card.id}`));
    expect(hint()).toBeUndefined();
    expect(tagline()).toContain("I can write your");
    expect(greeting()).toBe(homeGreeting);
  });

  it("in investigate mode fixes the agent, lists investigations, shows investigate cards and no packs or recent chats", async () => {
    packs.enabled = true;
    set(mocks.historyOnly, true);
    set(mocks.state, "noai");
    const off = mountTab();
    await flushPromises();
    expect(off.find('[data-test="assistant-home-chats"]').exists()).toBe(true);
    off.unmount();
    set(mocks.historyOnly, false);
    set(mocks.state, "ai");
    const wrapper = mount(AssistantHomeTab, {
      props: { investigate: true },
      global: { plugins: [i18n, store] },
    });
    await flushPromises();
    const rail = wrapper.get('[data-test="auto-investigate-chats"]');
    expect(rail.attributes("aria-label")).toBe(enUS.assistant.history.filter.investigations);
    expect(wrapper.get('[data-test="chats-rail-stub"]').attributes("data-investigations")).toBe(
      "true",
    );
    const launcher = wrapper.get('[data-test="launcher-stub"]');
    expect(launcher.attributes("data-agent")).toBe("sre");
    expect(launcher.attributes("data-placeholder")).toBe(enUS.autoInvestigate.placeholder);
    const ids = wrapper
      .findAll(
        '[data-test="assistant-capability-cards"] [data-test^="assistant-capability-"][type="button"]',
      )
      .map((card) => card.attributes("data-test"));
    expect(ids).toEqual(INVESTIGATE_CARDS.map((card) => `assistant-capability-${card.id}`));
    expect(wrapper.find('[data-test="pack-offer-stub"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="new-chat-below-stub"]').exists()).toBe(false);
    packs.enabled = false;
  });

  it("in investigate mode a slot replaces the main column and the rail is told a thread is open", async () => {
    const wrapper = mount(AssistantHomeTab, {
      props: { investigate: true },
      slots: { default: '<div data-test="slot-thread" />' },
      global: { plugins: [i18n, store] },
    });
    await flushPromises();
    expect(wrapper.find('[data-test="slot-thread"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="auto-investigate"]').exists()).toBe(false);
    expect(wrapper.element.classList).toContain("overflow-hidden");
  });

  it("draws a soft brand glow and halo behind the hero, a tagline with the language chips, and no dot grid", async () => {
    const wrapper = mountTab();
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-home-main"]').classes()).toContain("isolate");
    for (const glow of ["assistant-home-hero-glow", "assistant-home-hero-halo"]) {
      const layer = wrapper.get(`[data-test="${glow}"]`);
      expect(layer.attributes("aria-hidden")).toBe("true");
      expect(layer.classes()).toEqual(expect.arrayContaining(["-z-1", "pointer-events-none"]));
    }
    const tagline = wrapper.get('[data-test="assistant-home-tagline"]');
    expect(tagline.findAll("code").map((chip) => chip.text())).toEqual(["SQL", "VRL", "PromQL"]);
    expect(tagline.get('[data-test="assistant-home-tagline-product"]').classes()).toEqual(
      expect.arrayContaining(["bg-gradient-brand-ribbon", "bg-clip-text", "text-transparent"]),
    );
    expect(wrapper.find(".bg-dot-grid").exists()).toBe(false);
  });

  it("plays the staggered entrance on mount only, never under reduced motion, and not again after a kept-alive return", async () => {
    const Host = defineComponent({
      components: { AssistantHomeTab },
      data: () => ({ shown: true }),
      template: "<KeepAlive><AssistantHomeTab v-if='shown' /></KeepAlive>",
    });
    const host = mount(Host, { global: { plugins: [i18n, store] } });
    await flushPromises();
    const greeting = () => host.get('[data-test="assistant-home-hero"]').classes();
    expect(greeting()).toContain("motion-safe:animate-[assistant-fade-up_0.5s_ease-out_both]");
    expect(greeting().join(" ")).not.toMatch(/(^|\s)animate-/);
    host.vm.shown = false;
    await nextTick();
    host.vm.shown = true;
    await nextTick();
    expect(greeting().join(" ")).not.toContain("animate-");
  });

  it("swaps the investigate card for the starter packs card while packs are offered", async () => {
    packs.enabled = true;
    try {
      const wrapper = mountTab();
      await flushPromises();
      const ids = () =>
        wrapper
          .findAll(
            '[data-test="assistant-capability-cards"] [data-test^="assistant-capability-"][type="button"]',
          )
          .map((card) => card.attributes("data-test"));
      const offer = wrapper.getComponent({ name: "StarterPackOffer" });
      offer.vm.$emit("digest", "Starter packs for your data: Hosts");
      await nextTick();
      expect(ids()).toEqual(
        ["starter", "query", "dashboard", "alert"].map((id) => `assistant-capability-${id}`),
      );
      await wrapper.get('[data-test="assistant-capability-starter"]').trigger("click");
      expect(mocks.fill).toHaveBeenLastCalledWith(
        "Which starter packs fit my data, and what will each one create?",
        undefined,
        [
          expect.objectContaining({
            id: "starter-pack-digest",
            data: "Starter packs for your data: Hosts",
          }),
        ],
      );
      offer.vm.$emit("digest", null);
      await nextTick();
      expect(ids()).toEqual(CAPABILITY_CARDS.map((card) => `assistant-capability-${card.id}`));
    } finally {
      packs.enabled = false;
    }
  });

  it("hands the pack question and its digest chip to the Ask box", async () => {
    packs.enabled = true;
    try {
      const wrapper = mountTab();
      await flushPromises();
      const offer = wrapper.get('[data-test="pack-offer-stub"]');
      expect(offer.attributes("data-variant")).toBe("roomy");
      await offer.trigger("click");
      expect(mocks.fill).toHaveBeenCalledWith("Which packs?", undefined, [
        { id: "starter-pack-digest" },
      ]);
    } finally {
      packs.enabled = false;
    }
  });
});
