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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CapabilityAgent } from "@/composables/assistant";
import { raw } from "@/types/i18n";

import { composerLayoutKey, composerUi } from "@/components/ai-assistant/composer/composerUi";
import { computed } from "vue";

import { fakeAssistant, fakeVuex } from "../__tests__/fakeAssistant";
import AssistantAgentPicker from "./AssistantAgentPicker.vue";

import brandLocale from "@/locales/languages/en-US.json";

const brandNames = brandLocale.brand;

const { fake, breakpoint } = vi.hoisted(() => ({
  fake: { current: null as any },
  breakpoint: { mobile: false },
}));

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantStore: () => fake.current.store,
  useAssistantCapability: () => fake.current.handle,
  useAssistantPlacement: () => ({ container: { value: "sidebar" } }),
}));

vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  return { default: () => ({ mdUp: computed(() => !breakpoint.mobile) }) };
});

vi.mock("@/components/ai-assistant/gate/AssistantAskAdminPopover.vue", () => ({
  __esModule: true,
  default: {
    name: "AskAdminStub",
    props: ["kind", "agent"],
    template: '<div data-test="ask-admin-stub" :data-kind="kind"><slot name="trigger" /></div>',
  },
}));

const ROSTER: CapabilityAgent[] = [
  { id: "o2-ai", pickable: true, available: true },
  { id: "sre", pickable: true, available: true, readOnly: true },
  { id: "generate-query", pickable: true, available: true },
];

const stubs = {
  ODropdown: { template: '<div><slot name="trigger" /><slot /></div>' },
  ODropdownGroup: {
    props: ["label"],
    template: '<div>{{ label }}<slot name="label-action" /><slot /></div>',
  },
  ODropdownItem: {
    props: ["description"],
    emits: ["select"],
    template:
      '<div @click="$emit(\'select\')"><slot name="icon-left" /><slot /><p>{{ description }}</p><slot name="icon-right" /></div>',
  },
};

function setup(
  roster: CapabilityAgent[] = ROSTER,
  messages = false,
  agentIconOnly = false,
  narrow = agentIconOnly,
) {
  fake.current = fakeAssistant("available", { agents: roster });
  const { store } = fake.current;
  store.syncCapability({ ...store.state.capability, agents: roster });
  const sid = store.createSession({
    origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
  });
  if (messages) store.state.sessions[sid].messages.push({ role: "user", content: raw("q") });
  const wrapper = mount(AssistantAgentPicker, {
    props: { sid },
    global: {
      plugins: [fakeVuex()],
      stubs,
      provide: {
        [composerLayoutKey as symbol]: computed(() => ({
          narrow,
          tight: false,
          wide: false,
          agentIconOnly,
        })),
      },
    },
    attachTo: document.body,
  });
  return { wrapper, sid, store };
}

const trigger = (w: ReturnType<typeof mount>) => w.get('[data-test="assistant-agent-picker"]');
const option = (w: ReturnType<typeof mount>, id: string) =>
  w.get(`[data-test="assistant-agent-option-${id}"]`);

beforeEach(() => {
  breakpoint.mobile = false;
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("AssistantAgentPicker", () => {
  it("keeps the agent's name in a narrow composer that still has room for it", () => {
    const { wrapper } = setup(ROSTER, false, false, true);
    expect(trigger(wrapper).text()).toContain(brandNames.autobot);
    expect(trigger(wrapper).attributes("aria-label")).toBeUndefined();
  });

  it("cuts the name at 12 characters without room, naming the agent in its label and tooltip", () => {
    const wide = trigger(setup().wrapper);
    expect(wide.text()).toContain(`${brandNames.autobot}`);
    expect(wide.attributes("aria-label")).toBeUndefined();
    document.body.innerHTML = "";
    const { wrapper } = setup(ROSTER, false, true);
    expect(trigger(wrapper).find(".max-w-\\[12ch\\]").exists()).toBe(true);
    expect(trigger(wrapper).attributes("aria-label")).toBe(`${brandNames.autobot}`);
    expect(wrapper.findComponent({ name: "OTooltip" }).props("content")).toBe(
      `${brandNames.autobot}`,
    );
  });

  it("shows a plain pill with no menu without a choice to offer", () => {
    for (const roster of [[], [ROSTER[0]]]) {
      const { wrapper } = setup(roster);
      expect(wrapper.find('[data-test="assistant-agent-picker"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="assistant-agent-pill"]').text()).toBe(
        `${brandNames.autobot}`,
      );
    }
  });

  it("is quiet text and a chevron naming the agent, lists one radio row per agent, and checks the current one", () => {
    const { wrapper } = setup();
    expect(trigger(wrapper).text()).toBe(`${brandNames.autobot}`);
    expect(trigger(wrapper).attributes("data-o2-variant")).toBe("ghost-neutral");
    expect(trigger(wrapper).classes()).toContain("text-text-secondary!");
    expect(
      trigger(wrapper)
        .classes()
        .some((name) => /^bg-surface/.test(name)),
    ).toBe(false);
    expect(wrapper.find('[data-test="assistant-composer-auto-navigation"]').exists()).toBe(false);
    expect(trigger(wrapper).classes()).not.toContain("opacity-60");
    expect(wrapper.text()).toContain("Agent");
    expect(wrapper.findAll('[role="menuitemradio"]')).toHaveLength(3);
    expect(option(wrapper, "o2-ai").attributes("aria-checked")).toBe("true");
    expect(option(wrapper, "sre").attributes("aria-checked")).toBe("false");
    expect(
      option(wrapper, "o2-ai").find('[data-test="assistant-agent-option-checked"]').exists(),
    ).toBe(true);
    expect(
      option(wrapper, "sre").find('[data-test="assistant-agent-option-checked"]').exists(),
    ).toBe(false);
  });

  it("says what each agent is for under its name, and nothing under the default agent", () => {
    const { wrapper } = setup();
    const clause = (id: string) =>
      option(wrapper, id).find('[data-test="assistant-agent-option-clause"]');
    expect(clause("o2-ai").exists()).toBe(false);
    expect(clause("sre").text()).toBe("Finds causes · Read-only");
    expect(clause("generate-query").text()).toBe("Writes queries");
  });

  it("says a policy every agent shares once in the header, and no row repeats it", () => {
    const shared = ROSTER.map((agent) => ({ ...agent, readOnly: true }));
    const { wrapper } = setup(shared);
    expect(wrapper.get('[data-test="assistant-agent-shared-policy"]').text()).toBe("Read-only");
    expect(option(wrapper, "generate-query").text()).not.toContain("Read-only");
    expect(option(wrapper, "generate-query").text()).toContain("Writes queries");
    expect(setup().wrapper.find('[data-test="assistant-agent-shared-policy"]').exists()).toBe(
      false,
    );
  });

  it("sets a new chat's agent without sending, and announces it", async () => {
    const { wrapper, store, sid } = setup();
    const send = vi.spyOn(store, "send");
    await option(wrapper, "sre").trigger("click");
    expect(store.state.sessions[sid].agentId).toBe("sre");
    expect(send).not.toHaveBeenCalled();
    expect(option(wrapper, "sre").attributes("aria-checked")).toBe("true");
    expect(trigger(wrapper).attributes("data-pending")).toBeUndefined();
    expect(composerUi(sid).status?.text).toBe(`${brandNames.autobotInvestigate} will answer.`);
  });

  it("marks a pending switch on a chat with turns, and the current agent takes it away", async () => {
    const { wrapper, store, sid } = setup(ROSTER, true);
    await option(wrapper, "sre").trigger("click");
    expect(trigger(wrapper).attributes("data-pending")).toBe("");
    expect(store.state.sessions[sid].messages.some((m: any) => m.handoffFrom)).toBe(false);
    await option(wrapper, "o2-ai").trigger("click");
    expect(trigger(wrapper).attributes("data-pending")).toBeUndefined();
  });

  it("locks a row with its reason, offers Ask an admin for a role, and reads the reason on Enter", async () => {
    const roster: CapabilityAgent[] = [
      ROSTER[0],
      { id: "sre", pickable: true, available: false, reason: "unreachable" },
      { id: "generate-query", pickable: true, available: false, reason: "role" },
    ];
    const { wrapper, store, sid } = setup(roster);
    expect(option(wrapper, "generate-query").text()).toContain("Not available");
    expect(wrapper.get('[data-test="ask-admin-stub"]').attributes("data-kind")).toBe(
      "agent_access",
    );
    expect(option(wrapper, "sre").text()).toContain("Not reachable right now");
    await option(wrapper, "generate-query").trigger("click");
    expect(store.state.sessions[sid].agentId).toBeUndefined();
    expect(composerUi(sid).status?.text).toBe("Not available · Ask an admin");
  });

  it("marks an agent a send refused, until the capability is re-read", async () => {
    const { wrapper, store } = setup();
    store.noteAgentRefused("sre", "agent_disabled");
    await flushPromises();
    expect(option(wrapper, "sre").text()).toContain("Turned off");
  });
});
