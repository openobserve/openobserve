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
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { computed } from "vue";

import { contextRegistry } from "@/composables/contextProviders/registry";
import OFile from "@/lib/forms/File/OFile.vue";
import { requestOverviewFocus } from "@/composables/goto/goToRequests";

import type { CapabilityAgent, ContextChip, GateCode, Starter } from "@/composables/assistant";
import { MAX_PROMPT_CHARS, readRecentMentions } from "@/composables/assistant";
import { raw } from "@/types/i18n";

import { fakeAssistant, fakeRouter, fakeVuex, fakeVoiceEngine } from "../__tests__/fakeAssistant";
import AssistantComposerPlusMenu, {
  type ComposerPlusAction,
} from "../composer/AssistantComposerPlusMenu.vue";
import { resetVoiceForTests, setVoiceOptIn } from "../composer/useAssistantVoice";
import AssistantAskAdminPopover from "../gate/AssistantAskAdminPopover.vue";
import AssistantLauncher, { launcherState } from "./AssistantLauncher.vue";
import AssistantLauncherAgent from "./AssistantLauncherAgent.vue";

import brandLocale from "@/locales/languages/en-US.json";

const brandNames = brandLocale.brand;

const ROSTER: CapabilityAgent[] = [
  { id: "o2-ai", pickable: true, available: true },
  { id: "sre", pickable: true, available: true },
];

const { fake, open, loading, mentionPick, startersRead, toastCall, credits, copied } = vi.hoisted(
  () => ({
    fake: { current: null as any },
    credits: {
      billingKnown: true,
      orgNames: new Map<string, string>(),
      refusal: {} as Record<string, unknown>,
      enabled: null as null | (() => boolean),
    },
    copied: vi.fn(),
    open: vi.fn(),
    loading: { value: false },
    mentionPick: { current: null as any },
    startersRead: vi.fn(),
    toastCall: vi.fn(),
  }),
);

vi.mock("@/utils/clipboard", () => ({ copyToClipboard: (text: string) => copied(text) }));

const STARTERS: Starter[] = [0, 1, 2, 3].map((i) => ({
  id: `s${i}`,
  kind: "page",
  label: raw(`Starter ${i}`),
  prompt: `Prompt ${i}`,
  chips: [],
  dataTest: `assistant-starter-${i}`,
}));

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantStore: () => fake.current.store,
  useAssistantHistory: () => fake.current.history,
  useAssistantCapability: () => fake.current.handle,
  openAssistant: (...args: unknown[]) => open(...args),
  hostOrgName: (id: string) => credits.orgNames.get(id) ?? id,
  useAssistantCredits: (_org: unknown, enabled: () => boolean) => {
    credits.enabled = enabled;
    return {
      refusal: computed(() => credits.refusal),
      billingKnown: computed(() => credits.billingKnown),
      usage: computed(() => null),
    };
  },
  useAssistantStarters: () => {
    startersRead();
    return {
      starters: computed(() => STARTERS),
      loading: computed(() => loading.value),
      scope: computed(() => ({ org: "default", streamCount: 3, timeRange: null, canWrite: "yes" })),
    };
  },
}));
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: (...args: unknown[]) => toastCall(...args),
}));
vi.mock("@/components/ai-assistant/context/AssistantMentionMenu.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      name: "AssistantMentionMenu",
      props: {
        open: null,
        query: null,
        org: null,
        listboxId: null,
        sid: null,
        hideAgents: Boolean,
      },
      setup(props, { expose }) {
        expose({
          current: () => mentionPick.current,
          move: () => undefined,
          choose: () => undefined,
        });
        return () =>
          props.open
            ? h("div", {
                "data-test": "assistant-mention-panel",
                "data-query": props.query,
                "data-hide-agents": String(props.hideAgents),
              })
            : null;
      },
    }),
  };
});
vi.mock("@/components/ai-assistant/gate/AssistantGateState.vue", () => ({
  default: {
    name: "GateStub",
    props: ["reason"],
    template: '<div data-test="assistant-gate-state" :data-gate="reason" />',
  },
}));

// Each mount registers a focus listener, so every launcher a case left behind is unmounted.
const mounted: { unmount(): void }[] = [];

function setup(gate: GateCode = "available", history: Record<string, unknown> = {}) {
  fake.current = fakeAssistant(gate);
  fake.current.history = Object.assign(fake.current.history, history);
  const router = fakeRouter([
    { path: "/billings/plans", name: "plans", component: { render: () => null } },
  ]);
  const wrapper = mount(AssistantLauncher, {
    global: { plugins: [router, fakeVuex()] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return { wrapper, router, store: fake.current.store };
}

const input = (wrapper: ReturnType<typeof setup>["wrapper"]) => wrapper.get("textarea");

// The + menu's own spec covers its dropdown; here an item is picked as the menu reports it.
const plus = (wrapper: ReturnType<typeof setup>["wrapper"], action: ComposerPlusAction) =>
  wrapper.findComponent(AssistantComposerPlusMenu).vm.$emit("select", action);

function setupOn(
  props: Record<string, unknown>,
  routes: { path: string; name: string }[] = [],
): ReturnType<typeof setup> {
  fake.current = fakeAssistant("available");
  const router = fakeRouter(
    [
      { path: "/billings/plans", name: "plans" },
      { path: "/logs", name: "logs" },
      { path: "/home", name: "home" },
      ...routes,
    ].map((r) => ({ ...r, component: { render: () => null } })),
  );
  const wrapper = mount(AssistantLauncher, {
    props,
    global: {
      plugins: [router, fakeVuex()],
    },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return { wrapper, router, store: fake.current.store };
}

describe("AssistantLauncher", () => {
  afterEach(() => mounted.splice(0).forEach((wrapper) => wrapper.unmount()));

  beforeEach(() => {
    open.mockReset().mockResolvedValue({ ok: true });
    startersRead.mockReset();
    loading.value = false;
    document.body.innerHTML = "";
  });

  it("maps gates: skeleton while loading, nothing on G0/G1, the field marked locked on G2", () => {
    expect(launcherState("loading")).toBe("loading");
    expect(launcherState("not_entitled")).toBeNull();
    expect(launcherState("not_configured")).toBeNull();
    expect(launcherState("unhealthy")).toBe("ready");
    expect(setup("not_entitled").wrapper.find('[data-test="assistant-launcher"]').exists()).toBe(
      false,
    );
    const locked = setup("no_permission").wrapper;
    expect(locked.get('[data-test="assistant-launcher"]').attributes("data-state")).toBe("gate");
    expect(locked.find('[data-test="assistant-gate-state"]').exists()).toBe(false);
  });

  it("is one masked field named for the assistant, with no heading, starters or recent chats", () => {
    const { wrapper } = setup();
    const launcher = wrapper.get('[data-test="assistant-launcher"]');
    expect(launcher.attributes("data-dd-privacy")).toBe("mask");
    expect(launcher.attributes("aria-label")).toBe(`Ask ${brandNames.autobot}`);
    expect(launcher.find("h2").exists()).toBe(false);
    expect(input(wrapper).attributes("aria-label")).toBe(`Ask ${brandNames.autobot}`);
    expect(input(wrapper).attributes("maxlength")).toBe(String(MAX_PROMPT_CHARS));
    expect(wrapper.find('[data-test^="assistant-launcher-starter-"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-launcher-your-chats"]').exists()).toBe(false);
  });

  it("marks its agent, mic and Send for floating windows to keep clear of (#32)", () => {
    const { wrapper } = setup();
    const controls = wrapper.find("[data-assistant-keep-clear] [data-composer-controls]");
    expect(controls.exists()).toBe(true);
    expect(controls.find('[data-test="assistant-launcher-ask"]').exists()).toBe(true);
  });

  it("keeps a long paste whole and says so quietly only at the server's limit", async () => {
    const { wrapper } = setup();
    const send = () => wrapper.get('[data-test="assistant-launcher-ask"]');
    await input(wrapper).setValue("x".repeat(4_200));
    expect((input(wrapper).element as HTMLTextAreaElement).value).toHaveLength(4_200);
    expect(wrapper.text()).not.toContain("Message limit reached");
    expect(send().attributes("aria-disabled")).toBeUndefined();
    await input(wrapper).setValue("x".repeat(MAX_PROMPT_CHARS));
    expect(wrapper.text()).toContain("Message limit reached");
  });

  it("counts a draft near the limit and holds Ask past it, saying why (#3955)", async () => {
    const { wrapper } = setup();
    const send = () => wrapper.get('[data-test="assistant-launcher-ask"]');
    await input(wrapper).setValue("x".repeat(190_000));
    expect(wrapper.text()).toContain("190,000 of 200,000 characters");
    expect(send().attributes("aria-disabled")).toBeUndefined();
    (wrapper.vm as unknown as { fill(prompt: string): void }).fill(
      "x".repeat(MAX_PROMPT_CHARS + 3),
    );
    await flushPromises();
    expect(wrapper.text()).toContain("3 characters too long.");
    expect(send().attributes("aria-disabled")).toBe("true");
    const reason = wrapper.get(`[id="${send().attributes("aria-describedby")}"]`);
    expect(reason.text()).toBe("3 characters too long. Shorten it to send.");
  });

  it("keeps a draft past the limit on Enter, saying why, and asks nothing (#3955)", async () => {
    const { wrapper } = setup();
    const long = "x".repeat(MAX_PROMPT_CHARS + 3);
    (wrapper.vm as unknown as { fill(prompt: string): void }).fill(long);
    await flushPromises();
    await input(wrapper).trigger("keydown", { key: "Enter" });
    await input(wrapper).trigger("keydown", { key: "Enter", altKey: true });
    await flushPromises();
    expect(open).not.toHaveBeenCalled();
    expect((input(wrapper).element as HTMLTextAreaElement).value).toBe(long);
    expect(wrapper.get('[data-test="assistant-launcher-status"]').text()).toBe(
      "3 characters too long. Shorten it to send.",
    );
  });

  it("fills the field with an example prompt and focuses it, sending nothing", async () => {
    const { wrapper } = setupOn({});
    await flushPromises();
    (wrapper.vm as unknown as { fill(prompt: string): void }).fill("Help me write a query");
    await flushPromises();
    expect((input(wrapper).element as HTMLTextAreaElement).value).toBe("Help me write a query");
    expect(document.activeElement).toBe(input(wrapper).element);
    expect(open).not.toHaveBeenCalled();
  });

  it("replaces a filled chip that has the same id, so the ask carries its latest content", async () => {
    const { wrapper } = setupOn({});
    await flushPromises();
    const chip = (data: string) => ({
      id: "starter-pack-digest",
      kind: "pasted_text" as const,
      label: raw("Starter packs for your data"),
      data,
      sizeBytes: data.length,
      provenance: "attach" as const,
      sent: "serialized" as const,
    });
    const vm = wrapper.vm as unknown as {
      fill(prompt: string, agent?: string, chips?: unknown[]): void;
    };
    vm.fill("Which packs fit?", undefined, [chip("old")]);
    vm.fill("Which packs fit?", undefined, [chip("new")]);
    await flushPromises();
    await input(wrapper).trigger("keydown", { key: "Enter" });
    expect(open.mock.calls[0][0].payload.chips).toEqual([chip("new")]);
  });

  it("picks the agent an example is for along with its prompt, when that agent can answer", async () => {
    const { wrapper } = setupOn({});
    fake.current.capability.value = { ...fake.current.capability.value, agents: ROSTER };
    await flushPromises();
    const vm = wrapper.vm as unknown as { fill(prompt: string, agent?: string): void };
    vm.fill("Help me investigate an incident", "sre");
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-launcher-agent"]').attributes("data-agent")).toBe(
      "sre",
    );
    await input(wrapper).trigger("keydown", { key: "Enter" });
    expect(open.mock.calls[0][0]).toMatchObject({ agent: "sre" });
  });

  describe("@ mentions", () => {
    const chip = {
      id: "mention:stream:logs|ta_composer_logs",
      kind: "stream",
      label: raw("ta_composer_logs"),
      ref: { type: "stream", id: "ta_composer_logs", org: "default", streamType: "logs" },
      sizeBytes: 16,
      provenance: "mention",
      sent: "whitelist",
    };
    const field = (wrapper: ReturnType<typeof setup>["wrapper"]) =>
      input(wrapper).element as HTMLTextAreaElement;

    async function picked(text = "count errors in @ta_comp") {
      mentionPick.current = { id: chip.id, kind: "stream", label: chip.label, chip };
      const ctx = setupOn({});
      await flushPromises();
      field(ctx.wrapper).focus();
      await input(ctx.wrapper).setValue(text);
      await flushPromises();
      await input(ctx.wrapper).trigger("keydown", { key: "Enter" });
      await flushPromises();
      return ctx;
    }

    it("opens the composer's @ menu on Home and puts the picked stream in the text as a token", async () => {
      const { wrapper } = await picked();
      expect(open).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="assistant-mention-panel"]').exists()).toBe(false);
      expect(field(wrapper).value).toBe("count errors in @ta_composer_logs ");
      expect(field(wrapper).selectionStart).toBe(34);
      expect(
        wrapper.findAll('[data-test="assistant-mention-token"]').map((token) => token.text()),
      ).toEqual(["@ta_composer_logs"]);
      expect(wrapper.find('[data-test="assistant-launcher-chip-row"]').exists()).toBe(false);
      await input(wrapper).setValue("count errors in @ta_composer_logs today");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0].payload).toMatchObject({
        text: "count errors in @ta_composer_logs today",
        chips: [chip],
      });
    });

    // jsdom runs no default key action, so the browser's delete of the selection is done here.
    async function nativeDelete(wrapper: ReturnType<typeof setup>["wrapper"]) {
      field(wrapper).setRangeText("");
      await input(wrapper).trigger("input");
      await flushPromises();
    }

    it("removes the whole token and its chip on Backspace right after it", async () => {
      const { wrapper } = await picked("@ta_comp");
      field(wrapper).setSelectionRange(17, 17);
      await input(wrapper).trigger("keydown", { key: "Backspace" });
      expect([field(wrapper).selectionStart, field(wrapper).selectionEnd]).toEqual([0, 18]);
      await nativeDelete(wrapper);
      expect(field(wrapper).value).toBe("");
      expect(wrapper.get('[data-test="assistant-launcher-status"]').text()).toBe(
        "ta_composer_logs removed from context",
      );
      await input(wrapper).setValue("count errors");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0].payload).toMatchObject({ text: "count errors", chips: [] });
    });

    // jsdom has no undo stack, so the browser's own edit is played as the input event it fires.
    async function nativeEdit(
      wrapper: ReturnType<typeof setup>["wrapper"],
      value: string,
      inputType: "historyUndo" | "insertText",
    ) {
      field(wrapper).value = value;
      field(wrapper).setSelectionRange(value.length, value.length);
      field(wrapper).dispatchEvent(new InputEvent("input", { inputType, bubbles: true }));
      await flushPromises();
    }

    async function deletedToken() {
      const ctx = await picked("@ta_comp");
      field(ctx.wrapper).setSelectionRange(17, 17);
      await input(ctx.wrapper).trigger("keydown", { key: "Backspace" });
      await nativeDelete(ctx.wrapper);
      return ctx;
    }

    it("stages the chip again when an undo brings its deleted token back", async () => {
      const { wrapper } = await deletedToken();
      await nativeEdit(wrapper, "@ta_composer_logs ", "historyUndo");
      expect(wrapper.get('[data-test="assistant-launcher-status"]').text()).toBe(
        "ta_composer_logs added to context",
      );
      expect(wrapper.findAll('[data-test="assistant-mention-token"]')).toHaveLength(1);
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0].payload.chips).toEqual([{ ...chip, tokenAt: 0 }]);
    });

    it("never stages a deleted token's chip again when the same text is typed back", async () => {
      const { wrapper } = await deletedToken();
      await nativeEdit(wrapper, "@ta_composer_logs ", "insertText");
      expect(wrapper.find('[data-test="assistant-mention-token"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="assistant-launcher-status"]').text()).toBe(
        "ta_composer_logs removed from context",
      );
    });

    it("forgets a deleted token once the box takes its text from elsewhere, as a fill does", async () => {
      const { wrapper } = await deletedToken();
      (wrapper.vm as unknown as { fill(prompt: string): void }).fill("count errors");
      await flushPromises();
      await nativeEdit(wrapper, "@ta_composer_logs ", "historyUndo");
      expect(wrapper.find('[data-test="assistant-mention-token"]').exists()).toBe(false);
    });

    it("moves each token back by the blanks the sent line loses at its start", async () => {
      const { wrapper } = await picked("  why @ta_comp");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0].payload).toEqual({
        text: "why @ta_composer_logs",
        chips: [{ ...chip, tokenAt: 4 }],
      });
    });

    it("puts Add to context's @ after a token the caret sits inside, keeping the token whole", async () => {
      const { wrapper } = await picked();
      field(wrapper).setSelectionRange(20, 20);
      plus(wrapper, "context");
      await flushPromises();
      expect(field(wrapper).value).toBe("count errors in @ta_composer_logs @ ");
      expect(field(wrapper).selectionStart).toBe(35);
      expect(wrapper.findAll('[data-test="assistant-mention-token"]')).toHaveLength(1);
    });

    it("never unstages a starter's chip when its label is typed and then edited", async () => {
      const { wrapper } = setupOn({});
      await flushPromises();
      const starter = { ...chip, id: "starter-stream-ta_composer_logs" };
      const vm = wrapper.vm as unknown as {
        fill(prompt: string, agent?: string, chips?: unknown[]): void;
      };
      vm.fill("Summarise errors", undefined, [starter]);
      await flushPromises();
      await input(wrapper).setValue("Summarise errors in @ta_composer_logs");
      await input(wrapper).setValue("Summarise errors in @ta_composer_logs_");
      await flushPromises();
      expect(wrapper.find('[data-test="assistant-mention-token"]').exists()).toBe(false);
      await input(wrapper).trigger("keydown", { key: "Escape" });
      await input(wrapper).setValue("Summarise errors in ta_composer_logs");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0].payload.chips).toEqual([starter]);
    });

    it("unstages the chip when typing inside the token, keeping the characters as text", async () => {
      const { wrapper } = await picked();
      await input(wrapper).setValue("count errors in @ta_compXoser_logs ");
      await flushPromises();
      expect(wrapper.find('[data-test="assistant-mention-token"]').exists()).toBe(false);
      // The broken name is a query again, and the menu ends it once its words match nothing.
      wrapper.findComponent({ name: "AssistantMentionMenu" }).vm.$emit("close");
      await flushPromises();
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0].payload).toMatchObject({
        text: "count errors in @ta_compXoser_logs",
        chips: [],
      });
    });

    it("keeps images in the row and draws no chip for a mention", async () => {
      const { wrapper } = await picked();
      wrapper
        .findComponent(OFile)
        .vm.$emit("change", [new File([new Uint8Array(4)], "shot.png", { type: "image/png" })]);
      await vi.waitFor(() =>
        expect(wrapper.findAll('[data-test="assistant-launcher-image-chip"]')).toHaveLength(1),
      );
      expect(wrapper.findAll('[data-test="assistant-launcher-mention-chip"]')).toHaveLength(0);
      expect(wrapper.find('[data-test="assistant-context-more"]').exists()).toBe(false);
    });

    it("keeps a staged chip whose label a query spelled when the pick only shares its prefix", async () => {
      const longer = { ...chip, id: `${chip.id}_v2`, label: raw("ta_composer_logs_v2") };
      mentionPick.current = { id: longer.id, kind: "stream", label: longer.label, chip: longer };
      const { wrapper } = setupOn({});
      await flushPromises();
      // A starter's chip arrives without a token of its own.
      (
        wrapper.vm as unknown as { fill(prompt: string, agent?: string, chips?: unknown[]): void }
      ).fill("look at", undefined, [chip]);
      await flushPromises();
      await input(wrapper).setValue("look at @");
      await flushPromises();
      await input(wrapper).setValue("look at @ta_composer_logs");
      await flushPromises();
      await input(wrapper).trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(field(wrapper).value).toBe("look at @ta_composer_logs_v2 ");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0].payload).toMatchObject({ chips: [chip, longer] });
    });

    it("keeps the menu shut on a picked token, but open for a query that spells its label", async () => {
      const { wrapper } = await picked();
      await input(wrapper).setValue("count errors in @ta_composer_logs");
      await flushPromises();
      expect(wrapper.find('[data-test="assistant-mention-panel"]').exists()).toBe(false);
      await input(wrapper).setValue("count errors in @ta_composer_logs and @");
      await flushPromises();
      expect(wrapper.find('[data-test="assistant-mention-panel"]').exists()).toBe(true);
      await input(wrapper).setValue("count errors in @ta_composer_logs and @ta_composer_logs");
      await flushPromises();
      expect(wrapper.get('[data-test="assistant-mention-panel"]').attributes("data-query")).toBe(
        "ta_composer_logs",
      );
    });

    it("keeps the pick for the @ menu's Recent group", async () => {
      await picked();
      expect(readRecentMentions("k1")[0]).toEqual(chip);
    });

    it("puts the picked name over every word of a query typed with spaces", async () => {
      const { wrapper } = await picked("count errors in @ta comp");
      expect(field(wrapper).value).toBe("count errors in @ta_composer_logs ");
      expect(wrapper.findAll('[data-test="assistant-mention-token"]')).toHaveLength(1);
    });

    it("keeps a query of several words open until the menu finds nothing, then shut while it grows", async () => {
      const { wrapper } = setupOn({});
      await flushPromises();
      const panel = () => wrapper.find('[data-test="assistant-mention-panel"]');
      field(wrapper).focus();
      await input(wrapper).setValue("count errors in @ta comp");
      await flushPromises();
      expect(panel().attributes("data-query")).toBe("ta comp");
      wrapper.findComponent({ name: "AssistantMentionMenu" }).vm.$emit("close");
      await flushPromises();
      expect(panel().exists()).toBe(false);
      await input(wrapper).setValue("count errors in @ta comp today");
      await flushPromises();
      expect(panel().exists()).toBe(false);
      await input(wrapper).setValue("count errors in @ta co");
      await flushPromises();
      expect(panel().attributes("data-query")).toBe("ta co");
    });

    describe("a token's card", () => {
      const stream = (name: string, tokenAt: number) => ({
        ...chip,
        id: `mention:stream:logs:${name}`,
        label: raw(name),
        ref: { type: "stream", id: name, stream: name, org: "default", streamType: "logs" },
        tokenAt,
      });
      const popover = (test: string) =>
        document.body.querySelector<HTMLElement>(`[data-test="assistant-chip-${test}"]`);

      async function hovered(name: string) {
        const ctx = setupOn({});
        await flushPromises();
        (
          ctx.wrapper.vm as unknown as {
            fill(prompt: string, agent?: string, chips?: unknown[]): void;
          }
        ).fill("@alpha @beta now", undefined, [stream("alpha", 0), stream("beta", 7)]);
        await flushPromises();
        const token = ctx.wrapper.get(
          `[data-test="assistant-composer-token-layer"] [data-mention-chip="${stream(name, 0).id}"]`,
        );
        vi.spyOn(token.element, "getClientRects").mockReturnValue([
          { left: 10, right: 80, top: 0, bottom: 20 },
        ] as unknown as DOMRectList);
        field(ctx.wrapper).dispatchEvent(
          new MouseEvent("pointermove", { clientX: 20, clientY: 10 }),
        );
        await flushPromises();
        return ctx;
      }

      it("stays open while the pointer is on the card, and closes a moment after it leaves", async () => {
        const { wrapper } = await hovered("alpha");
        vi.useFakeTimers();
        const card = wrapper.findComponent({ name: "AssistantChipPopover" });
        card.vm.$emit("card-pointer", true);
        field(wrapper).dispatchEvent(new MouseEvent("pointerleave"));
        await vi.advanceTimersByTimeAsync(300);
        expect(popover("popover")).not.toBeNull();
        card.vm.$emit("card-pointer", false);
        await vi.advanceTimersByTimeAsync(300);
        expect(popover("popover")).toBeNull();
        vi.useRealTimers();
      });

      it("opens on the token under the pointer, and Remove takes only that token out of the line", async () => {
        const { wrapper } = await hovered("alpha");
        expect(popover("popover")).not.toBeNull();
        popover("remove")!.click();
        await flushPromises();
        expect(field(wrapper).value).toBe("@beta now");
        expect(popover("popover")).toBeNull();
        expect(
          wrapper.findAll('[data-test="assistant-mention-token"]').map((token) => token.text()),
        ).toEqual(["@beta"]);
        await input(wrapper).trigger("keydown", { key: "Enter" });
        expect(open.mock.calls[0][0].payload.chips).toEqual([stream("beta", 0)]);
      });

      it("opens the token's stream in Logs in a new tab, so the typed line stays", async () => {
        const opened = vi.spyOn(window, "open").mockReturnValue({} as Window);
        const { wrapper } = await hovered("beta");
        expect(popover("open-source")?.textContent).toContain("Open in Logs");
        popover("open-source")!.click();
        expect(opened).toHaveBeenCalledWith(expect.stringContaining("/logs?"), "_blank");
        expect(field(wrapper).value).toBe("@alpha @beta now");
        opened.mockRestore();
      });
    });

    it("judges an IME composition only at its end, never on an interim string", async () => {
      const { wrapper } = await picked();
      await input(wrapper).trigger("compositionstart");
      await input(wrapper).setValue("count errors in @ta_");
      await input(wrapper).setValue("count errors in @ta_composer_logs ");
      await input(wrapper).trigger("compositionend");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0].payload).toMatchObject({ chips: [chip] });
    });
  });

  describe("@ menu side", () => {
    const BELOW = "md:top-full!";
    const CHIP: ContextChip = {
      id: "mention:stream:logs:app",
      kind: "stream",
      label: raw("app"),
      ref: { type: "stream", id: "app", org: "default", streamType: "logs" },
      sizeBytes: 3,
      provenance: "mention",
      sent: "whitelist",
    };
    let rects: MockInstance<HTMLElement["getBoundingClientRect"]> | undefined;

    // At 1440×900 the issue measured Home's clip at 138 and the menu's top at 85, so the field starts at 409.
    // The textarea sits 8 under the field's top, or 48 once a chip row fills the strip above it.
    async function openAt(clipTop: number | null, fieldTop: number, chips: ContextChip[] = []) {
      const host = document.createElement("div");
      if (clipTop !== null) host.style.overflowY = "hidden";
      document.body.append(host);
      rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
      rects.mockImplementation(function (this: HTMLElement) {
        const strip = host.querySelector('[data-test="assistant-launcher-chip-row"]') ? 48 : 8;
        const top =
          this === host
            ? (clipTop ?? 0)
            : this.hasAttribute("data-assistant-keep-clear")
              ? fieldTop
              : this.tagName === "TEXTAREA"
                ? fieldTop + strip
                : 0;
        return {
          top,
          bottom: top,
          left: 0,
          right: 0,
          x: 0,
          y: top,
          width: 0,
          height: 0,
        } as DOMRect;
      });
      fake.current = fakeAssistant("available");
      const wrapper = mount(AssistantLauncher, {
        global: { plugins: [fakeRouter([]), fakeVuex()] },
        attachTo: host,
      });
      mounted.push(wrapper);
      await flushPromises();
      if (chips.length) {
        wrapper.vm.fill("why ", undefined, chips);
        await flushPromises();
        expect(wrapper.find('[data-test="assistant-launcher-chip-row"]').exists()).toBe(true);
      }
      await input(wrapper).setValue("why @default");
      await flushPromises();
      return wrapper.get('[data-test="assistant-mention-panel"]').classes();
    }

    afterEach(() => {
      rects?.mockRestore();
      document.documentElement.style.fontSize = "";
    });

    it("opens below when the clipping panel above the field has no room for it", async () => {
      expect(await openAt(138, 409)).toContain(BELOW);
    });

    it("opens above wherever the room above the field holds the menu, else below", async () => {
      expect(await openAt(null, 409)).not.toContain(BELOW);
      expect(await openAt(138, 520)).not.toContain(BELOW);
      expect(await openAt(null, 380)).not.toContain(BELOW);
      expect(await openAt(null, 300)).toContain(BELOW);
    });

    it("sizes the room in rem, so a larger browser font still opens the menu below", async () => {
      document.documentElement.style.fontSize = "20px";
      expect(await openAt(null, 380)).toContain(BELOW);
    });

    it("measures from the field's top, so a chip row above the textarea cannot overstate the room", async () => {
      expect(await openAt(138, 438, [CHIP])).toContain(BELOW);
    });
  });

  it("keeps an unmatched @query as text and lists context only in the @ menu", async () => {
    mentionPick.current = null;
    const { wrapper } = setupOn({});
    await flushPromises();
    await input(wrapper).setValue("@nothing");
    await flushPromises();
    expect(
      wrapper.get('[data-test="assistant-mention-panel"]').attributes("data-hide-agents"),
    ).toBe("true");
    await input(wrapper).trigger("keydown", { key: "Enter" });
    expect(open).not.toHaveBeenCalled();
    expect((input(wrapper).element as HTMLTextAreaElement).value).toBe("@nothing");
  });

  it("asks a sentence typed after an @ that lists nothing, instead of swallowing Enter", async () => {
    mentionPick.current = null;
    const { wrapper } = setupOn({});
    await flushPromises();
    await input(wrapper).setValue("@nothing why is it slow");
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-mention-panel"]').exists()).toBe(true);
    await input(wrapper).trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(open).toHaveBeenCalled();
  });

  it("opens the @ menu from + Add to context for every agent, the fixed one included", async () => {
    for (const props of [{}, { fixedAgent: "sre" }, { fixedAgent: "generate-query" }]) {
      const { wrapper } = setupOn(props);
      fake.current.capability.value = { ...fake.current.capability.value, agents: ROSTER };
      await flushPromises();
      await input(wrapper).setValue("why");
      plus(wrapper, "context");
      await flushPromises();
      expect((input(wrapper).element as HTMLTextAreaElement).value).toBe("why @");
      expect(wrapper.get('[data-test="assistant-mention-panel"]').attributes("data-query")).toBe(
        "",
      );
      wrapper.unmount();
    }
  });

  it("sends the agent picked on the agent chip with the new chat, then goes back to the default", async () => {
    const { wrapper } = setupOn({});
    fake.current.capability.value = { ...fake.current.capability.value, agents: ROSTER };
    await flushPromises();
    const agentChip = () => wrapper.get('[data-test="assistant-launcher-agent"]');
    expect(agentChip().attributes("data-agent")).toBe("o2-ai");
    wrapper.findComponent(AssistantLauncherAgent).vm.$emit("update:modelValue", "sre");
    await flushPromises();
    expect(agentChip().attributes("data-agent")).toBe("sre");
    await input(wrapper).setValue("why did checkout fail?");
    await input(wrapper).trigger("keydown", { key: "Enter" });
    expect(open.mock.calls[0][0]).toMatchObject({ agent: "sre" });
    await flushPromises();
    expect(agentChip().attributes("data-agent")).toBe("o2-ai");
    await input(wrapper).setValue("and now?");
    await input(wrapper).trigger("keydown", { key: "Enter" });
    expect(open.mock.calls[1][0]).not.toHaveProperty("agent");
  });

  it("sends every line to a fixed agent, whose menu offers no other agent, under the given hint", async () => {
    const { wrapper } = setupOn({
      fixedAgent: "sre",
      askPlaceholder: "Describe what went wrong",
    });
    fake.current.capability.value = { ...fake.current.capability.value, agents: ROSTER };
    await flushPromises();
    const agentChip = wrapper.get('[data-test="assistant-launcher-agent"]');
    expect(agentChip.attributes("data-agent")).toBe("sre");
    expect(agentChip.attributes("data-fixed")).toBeDefined();
    expect(input(wrapper).attributes("placeholder")).toBe("Describe what went wrong");
    for (const line of ["why did checkout fail?", "and now?"]) {
      await input(wrapper).setValue(line);
      await input(wrapper).trigger("keydown", { key: "Enter" });
      await flushPromises();
    }
    expect(open.mock.calls.map((call) => call[0].agent)).toEqual(["sre", "sre"]);
  });

  it("never sends a fixed agent's line to another agent when the org cannot reach it", async () => {
    const { wrapper } = setupOn({ fixedAgent: "sre" });
    fake.current.capability.value = {
      ...fake.current.capability.value,
      agents: [ROSTER[0], { id: "sre", pickable: true, available: false, reason: "disabled" }],
    };
    await flushPromises();
    expect(wrapper.find('[data-agent="sre"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("Turned off for this organization");
    await input(wrapper).setValue("why?");
    await input(wrapper).trigger("keydown", { key: "Enter" });
    expect(open).not.toHaveBeenCalled();
    expect(input(wrapper).element.value).toBe("why?");
    expect(wrapper.get('[data-test="assistant-launcher-ask"]').attributes("aria-disabled")).toBe(
      "true",
    );
  });

  it("holds a fixed agent's line when the roster does not list that agent", async () => {
    const { wrapper } = setupOn({ fixedAgent: "sre" });
    fake.current.capability.value = { ...fake.current.capability.value, agents: [ROSTER[0]] };
    await flushPromises();
    await input(wrapper).setValue("why?");
    await input(wrapper).trigger("keydown", { key: "Enter" });
    expect(open).not.toHaveBeenCalled();
    expect(input(wrapper).element.value).toBe("why?");
  });

  describe("with the AI credits used up", () => {
    const ask = (wrapper: ReturnType<typeof setup>["wrapper"]) =>
      wrapper.get('[data-test="assistant-launcher-ask"]');
    const notice = (wrapper: ReturnType<typeof setup>["wrapper"]) =>
      wrapper.get('[data-test="assistant-composer-notice"]');

    async function usedUp(refusal: Record<string, unknown> = {}, isAdmin = true) {
      credits.refusal = refusal;
      const ctx = setupOn({});
      fake.current.capability.value = {
        ...fake.current.capability.value,
        creditMode: "exhausted",
        isAdmin,
      };
      await flushPromises();
      return ctx;
    }

    beforeEach(() => copied.mockReset());

    it("keeps the box and the typed line, holds Send and says why", async () => {
      const { wrapper } = await usedUp();
      expect(notice(wrapper).attributes("data-notice")).toBe("credits");
      expect(wrapper.get('[data-test="assistant-composer-notice-title"]').text()).toBe(
        "AI credits used up",
      );
      await input(wrapper).setValue("why is checkout slow?");
      expect(ask(wrapper).attributes("aria-disabled")).toBe("true");
      const reason = wrapper.get(`[id="${ask(wrapper).attributes("aria-describedby")}"]`);
      expect(reason.text()).toBe("AI credits are used up for default.");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      await input(wrapper).trigger("keydown", { key: "Enter", altKey: true });
      await flushPromises();
      expect(open).not.toHaveBeenCalled();
      expect(input(wrapper).element.value).toBe("why is checkout slow?");
      expect(wrapper.get('[data-test="assistant-launcher-status"]').text()).toBe(
        "AI credits are used up for default.",
      );
    });

    it("names the org as the user knows it, never by its id", async () => {
      credits.orgNames.set("default", "Acme Store");
      const { wrapper } = await usedUp({ canManage: false }, false);
      expect(notice(wrapper).attributes("title")).toBe(
        "AI credits are used up for Acme Store. An admin of Acme Store can allow paid usage in Billing › Paid usage.",
      );
      credits.orgNames.clear();
    });

    it("sends the kept line once the org has credits again", async () => {
      const { wrapper } = await usedUp();
      await input(wrapper).setValue("why is checkout slow?");
      fake.current.capability.value = {
        ...fake.current.capability.value,
        creditMode: "pay_as_you_go",
      };
      await flushPromises();
      expect(wrapper.find('[data-test="assistant-composer-notice"]').exists()).toBe(false);
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0].payload.text).toBe("why is checkout slow?");
    });

    it("links an admin to the plans page, under the name their billing calls for", async () => {
      const opened = vi.spyOn(window, "open").mockReturnValue({} as Window);
      for (const [billingStatus, label] of [
        ["subscription_required", "View plans"],
        ["eligible", "Manage paid usage"],
      ]) {
        const { wrapper } = await usedUp({ canManage: true, billingStatus });
        const link = wrapper.get('[data-test="assistant-composer-notice-manageUsage"]');
        expect(link.text()).toBe(label);
        await link.trigger("click");
        expect(opened).toHaveBeenLastCalledWith(
          expect.stringContaining("/billings/plans?org_identifier=default"),
          "_blank",
        );
      }
      opened.mockRestore();
    });

    it("copies a contract customer's request for their account manager", async () => {
      const { wrapper } = await usedUp({
        canManage: true,
        billingStatus: "additional_credits_required",
      });
      const link = wrapper.get('[data-test="assistant-composer-notice-copyRequest"]');
      expect(link.text()).toBe("Copy request");
      await link.trigger("click");
      expect(copied).toHaveBeenCalledWith(
        expect.stringContaining("Please add AI credits for default"),
      );
      expect(notice(wrapper).attributes("title")).toBe(
        "AI credits are used up for default. Contact your account manager to add credits.",
      );
    });

    it("shows no link until the billing status is read, so its name never changes", async () => {
      credits.billingKnown = false;
      const { wrapper } = await usedUp();
      expect(wrapper.find('[data-test="assistant-composer-notice-title"]').exists()).toBe(true);
      expect(wrapper.find('[data-test^="assistant-composer-notice-manage"]').exists()).toBe(false);
      credits.billingKnown = true;
    });

    it("has a member ask the admins who can pay, and offers no billing link", async () => {
      const { wrapper } = await usedUp({ canManage: false, payer: "acme-billing" }, false);
      expect(wrapper.find('[data-test="assistant-composer-notice-manageUsage"]').exists()).toBe(
        false,
      );
      const trigger = wrapper.get('[data-test="assistant-launcher-ask-admin"]');
      expect(trigger.text()).toBe("Ask an admin");
      expect(wrapper.getComponent(AssistantAskAdminPopover).props()).toMatchObject({
        kind: "credits",
        org: "default",
        payer: "acme-billing",
      });
    });

    it("reads the billing status only then, so an org with credits sends nothing", async () => {
      setupOn({});
      await flushPromises();
      expect(credits.enabled?.()).toBe(false);
      await usedUp();
      expect(credits.enabled?.()).toBe(true);
    });
  });

  it("keeps a fixed agent's chats on the page with the sidebar open", async () => {
    const { wrapper, store } = setupOn({ fixedAgent: "sre" });
    fake.current.capability.value = { ...fake.current.capability.value, agents: ROSTER };
    store.state.shell.placement = { kind: "sidebar" };
    await flushPromises();
    await input(wrapper).setValue("why?");
    await input(wrapper).trigger("keydown", { key: "Enter" });
    expect(open.mock.calls[0][0]).toMatchObject({ agent: "sre", container: "full" });
  });

  it("keeps a typed line over a starter chip, sending nothing", async () => {
    const { wrapper } = setup();
    await input(wrapper).setValue("half a thought");
    (wrapper.vm as unknown as { send(p: string): void }).send("What can you do?");
    await flushPromises();
    expect(open).not.toHaveBeenCalled();
    expect((input(wrapper).element as HTMLTextAreaElement).value).toBe("half a thought");
  });

  it("sends the typed line on Enter as a new chat in the full view (HOME-01)", async () => {
    const { wrapper } = setup();
    await input(wrapper).setValue("why 5xx?");
    await input(wrapper).trigger("keydown", { key: "Enter" });
    expect(open).toHaveBeenCalledWith({
      entryKind: "home_launcher",
      entryVerb: "ask",
      objectKind: "none",
      intent: "send",
      thread: "new",
      container: "full",
      payload: { text: "why 5xx?", chips: [] },
    });
    expect((input(wrapper).element as HTMLInputElement).value).toBe("");
  });

  it("keeps the text on Escape and draws no clear button in the bar (HOME-03, round 1 X-20)", async () => {
    const { wrapper } = setup();
    await input(wrapper).setValue("keep me");
    (input(wrapper).element as HTMLInputElement).focus();
    await input(wrapper).trigger("keydown", { key: "Escape" });
    expect((input(wrapper).element as HTMLInputElement).value).toBe("keep me");
    expect(document.activeElement).not.toBe(input(wrapper).element);
    expect(wrapper.find('[data-test="assistant-launcher-clear"]').exists()).toBe(false);
  });

  it("draws no time chip and sends no range of its own, so the agent picks the window", async () => {
    const { wrapper } = setup();
    expect(wrapper.find('[data-test="assistant-context-chip-time"]').exists()).toBe(false);
    await input(wrapper).setValue("why?");
    await input(wrapper).trigger("keydown", { key: "Enter" });
    expect(open.mock.calls[0][0].payload).not.toHaveProperty("timeOverride");
  });

  it("is the composer everywhere else is: + left, agent mic Send right, 28 px square controls, no (i)", async () => {
    const { wrapper } = setup();
    fake.current.capability.value = { ...fake.current.capability.value, agents: ROSTER };
    await flushPromises();
    const field = wrapper.get('[data-test="assistant-composer-frame"]');
    expect(field.find('[data-test="assistant-composer-strip"]').exists()).toBe(false);
    const left = field.get('[data-test="assistant-composer-bar-left"]');
    const ids = (node: typeof left) =>
      node
        .findAll(
          '[data-test="assistant-composer-plus"], [data-test="assistant-context-chip-time"], [data-test="assistant-launcher-agent"], [data-test="assistant-dictate"], [data-test="assistant-launcher-ask"]',
        )
        .map((n) => n.attributes("data-test"));
    expect(ids(left)).toEqual(["assistant-composer-plus"]);
    const right = field.get('[data-test="assistant-composer-bar-right"]');
    expect(ids(right)[0]).toBe("assistant-launcher-agent");
    expect(ids(right).at(-1)).toBe("assistant-launcher-ask");
    expect(wrapper.findComponent(AssistantComposerPlusMenu).props("actions")).toEqual([
      "context",
      "attach",
      "connectors",
    ]);
    const ask = right.get('[data-test="assistant-launcher-ask"]');
    expect(ask.classes()).not.toContain("rounded-full");
    expect(ask.classes()).toEqual(
      expect.arrayContaining([
        "aria-disabled:bg-surface-subtle!",
        "aria-disabled:text-text-secondary!",
      ]),
    );
    expect(left.get('[data-test="assistant-composer-plus"]').attributes("data-size")).toBe("sm");
    expect(ask.attributes("data-size")).toBe("sm");
    expect(wrapper.find('[data-test="assistant-composer-corner"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-context-sees"]').exists()).toBe(false);
  });

  it("gives Home's field the same plain frame as every other composer", async () => {
    const { wrapper } = setupOn({});
    const home = wrapper.get('[data-test="assistant-composer-frame"] > div').classes();
    expect(home).toContain("[&>div]:focus-within:ring-1");
    expect(home.some((c) => /glow|gradient|shadow/.test(c))).toBe(false);
    expect(
      wrapper
        .get('[data-test="assistant-composer-bar"]')
        .classes()
        .some((c) => c.startsWith("border")),
    ).toBe(false);
    expect(input(wrapper).classes()).toContain("placeholder:text-text-secondary");
  });

  it("shows one plain hint that never types itself", async () => {
    vi.useFakeTimers();
    try {
      const { wrapper } = setupOn({});
      const shown = () => input(wrapper).attributes("placeholder") ?? "";
      expect(shown()).toBe("Ask anything · @ to add context");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(shown()).toBe("Ask anything · @ to add context");
      expect(input(wrapper).attributes("aria-label")).toBe(`Ask ${brandNames.autobot}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("turns Ask on only with text or an image, and says why it is off while it stays reachable", async () => {
    const { wrapper } = setup();
    const ask = () => wrapper.get('[data-test="assistant-launcher-ask"]');
    expect(ask().attributes("disabled")).toBeUndefined();
    expect(ask().attributes("aria-disabled")).toBe("true");
    const reason = wrapper.get(`[id="${ask().attributes("aria-describedby")}"]`);
    expect(reason.text()).toBe("Type a question or attach an image to ask");
    await input(wrapper).setValue("why?");
    expect(ask().attributes("aria-disabled")).toBeUndefined();
  });

  it("picks the agent named in `agent=` once the roster can answer, then drops the key", async () => {
    const { wrapper, router } = setupOn({});
    await router.replace({ name: "home", query: { period: "7d", agent: "sre" } });
    await flushPromises();
    expect(router.currentRoute.value.query).toHaveProperty("agent", "sre");
    fake.current.capability.value = { ...fake.current.capability.value, agents: ROSTER };
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-launcher-agent"]').attributes("data-agent")).toBe(
      "sre",
    );
    expect(router.currentRoute.value).toMatchObject({ name: "home", query: { period: "7d" } });
    expect(router.currentRoute.value.query).not.toHaveProperty("agent");
  });

  it("does nothing on an empty Enter on Home but say why, and keeps Home's URL", async () => {
    const { wrapper, router } = setupOn({});
    await router.replace({ name: "home", query: { period: "7d" } });
    await flushPromises();
    await input(wrapper).trigger("keydown", { key: "Enter" });
    await input(wrapper).trigger("keydown", { key: "Enter", shiftKey: true });
    await flushPromises();
    expect(open).not.toHaveBeenCalled();
    expect(router.currentRoute.value).toMatchObject({ name: "home", query: { period: "7d" } });
    expect(wrapper.get('[data-test="assistant-launcher-status"]').text()).toBe(
      "Type a question or attach an image to ask",
    );
  });

  describe("Attach Image", () => {
    const png = (name: string, size = 10) =>
      new File([new Uint8Array(size)], name, { type: "image/png" });
    const pick = (wrapper: ReturnType<typeof setup>["wrapper"], files: File[]) =>
      wrapper.findComponent(OFile).vm.$emit("change", files);
    const thumbs = (wrapper: ReturnType<typeof setup>["wrapper"]) =>
      wrapper.findAll('[data-test="assistant-launcher-image-chip"]');

    beforeEach(() => toastCall.mockReset());

    it("opens the picker from + and shows the pick as a removable thumbnail chip in a row above the field", async () => {
      const click = vi
        .spyOn(HTMLInputElement.prototype, "click")
        .mockImplementation(() => undefined);
      const { wrapper } = setupOn({});
      await flushPromises();
      plus(wrapper, "attach");
      expect(click).toHaveBeenCalled();
      click.mockRestore();
      pick(wrapper, [png("shot.png")]);
      await vi.waitFor(() => expect(thumbs(wrapper)).toHaveLength(1));
      const left = wrapper.get('[data-test="assistant-composer-bar-left"]');
      const row = wrapper.get('[data-test="assistant-launcher-chip-row"]');
      const frame = wrapper.get('[data-test="assistant-composer-frame"]');
      expect(left.find('[data-test="assistant-launcher-chips"]').exists()).toBe(false);
      // The photo sits inside the box it rides with, above the text.
      expect(frame.element.contains(row.element)).toBe(true);
      expect(row.classes()).not.toContain("absolute");
      expect(row.element.compareDocumentPosition(wrapper.get("textarea").element)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
      const chip = row.get('[data-test="assistant-launcher-image-chip"]');
      expect(chip.get('[data-test="assistant-context-chip-button"]').attributes("aria-label")).toBe(
        "shot.png, 10 B",
      );
      const thumb = chip.get('[data-test="assistant-context-chip-thumb"]');
      expect(thumb.attributes("src")).toBe("data:image/png;base64,AAAAAAAAAAAAAA==");
      expect(thumb.classes()).toContain("rounded-default");
      expect(wrapper.find('[data-test="assistant-composer-strip"]').exists()).toBe(false);
      await chip.get('[data-test="assistant-context-chip-remove"]').trigger("click");
      expect(thumbs(wrapper)).toHaveLength(0);
    });

    it("moves focus to the next chip, then to the box, as chips are removed, and says each removal", async () => {
      const { wrapper } = setupOn({});
      await flushPromises();
      pick(wrapper, [png("a.png"), png("b.png")]);
      await vi.waitFor(() => expect(thumbs(wrapper)).toHaveLength(2));
      const status = () => wrapper.get('[data-test="assistant-launcher-status"]');
      expect(status().attributes("role")).toBe("status");
      await thumbs(wrapper)[0].get('[data-test="assistant-context-chip-remove"]').trigger("click");
      await flushPromises();
      expect(thumbs(wrapper)).toHaveLength(1);
      expect(document.activeElement).toBe(
        thumbs(wrapper)[0].get('[data-test="assistant-context-chip-button"]').element,
      );
      expect(status().text()).toBe("a.png removed from context");
      await thumbs(wrapper)[0].get('[data-test="assistant-context-chip-remove"]').trigger("click");
      await flushPromises();
      expect(document.activeElement).toBe(input(wrapper).element);
      expect(status().text()).toBe("b.png removed from context");
    });

    it("hands the images to the new chat with the line on Enter, and sends images alone", async () => {
      const { wrapper } = setupOn({});
      await flushPromises();
      pick(wrapper, [png("a.png"), png("b.png", 20)]);
      const names = () =>
        wrapper
          .findAll(
            '[data-test="assistant-launcher-chips"] [data-test="assistant-context-chip-button"]',
          )
          .map((button) => button.attributes("aria-label"));
      await vi.waitFor(() => expect(names().join(" ")).toContain("b.png"));
      await input(wrapper).setValue("what is this?");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0]).toMatchObject({
        intent: "send",
        payload: { text: "what is this?" },
      });
      expect(open.mock.calls[0][0].payload.images).toEqual([
        expect.objectContaining({
          filename: "a.png",
          mimeType: "image/png",
          size: 10,
          data: "AAAAAAAAAAAAAA==",
        }),
        expect.objectContaining({ filename: "b.png", mimeType: "image/png", size: 20 }),
      ]);
      expect(thumbs(wrapper)).toHaveLength(0);
      pick(wrapper, [png("d.png")]);
      await vi.waitFor(() => expect(thumbs(wrapper)).toHaveLength(1));
      expect(
        wrapper.get('[data-test="assistant-launcher-ask"]').attributes("aria-disabled"),
      ).toBeUndefined();
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[1][0].payload).toMatchObject({
        text: "",
        images: [expect.objectContaining({ filename: "d.png" })],
      });
    });

    it("refuses with the composer's lines: a fifth image, a wrong type and an image over the size cap", async () => {
      const { wrapper } = setupOn({});
      await flushPromises();
      pick(
        wrapper,
        ["1", "2", "3", "4", "5"].map((n) => png(`${n}.png`)),
      );
      await vi.waitFor(() => expect(toastCall).toHaveBeenCalledTimes(1));
      expect(toastCall.mock.calls[0][0].message).toMatch(/^5\.png wasn't added\. Up to 4 images/);
      pick(wrapper, [new File([new Uint8Array(4)], "a.gif", { type: "image/gif" })]);
      await vi.waitFor(() => expect(toastCall).toHaveBeenCalledTimes(2));
      expect(toastCall.mock.calls[1][0].message).toBe("Only PNG and JPEG images can be attached");
      const big = png("big.png", 3 * 1024 * 1024);
      wrapper.findComponent(OFile).vm.$emit("rejected", [{ file: big, reason: "too large" }]);
      expect(toastCall.mock.calls[2][0].message).toMatch(/^big\.png is .+ Up to 4 images/);
      await input(wrapper).setValue("why?");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(
        open.mock.calls[0][0].payload.images.map((i: { filename: string }) => i.filename),
      ).toEqual(["1.png", "2.png", "3.png", "4.png"]);
    });
  });

  describe("on the Overview", () => {
    afterEach(() => contextRegistry.cleanup());

    const HOME_PAGE = {
      currentPage: "home",
      page: "home_overview",
      org_id: "default",
      overviewIncidents: [
        { id: "inc-7", title: "Checkout errors", severity: "P1", status: "open", alert_count: 3 },
      ],
      overviewServices: [],
    };

    it("stays visible with the dock open, with no starters or recent chats", async () => {
      const { wrapper, store } = setupOn({});
      store.state.shell.placement = { kind: "sidebar" };
      await flushPromises();
      expect(wrapper.find('[data-test="assistant-launcher"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="assistant-launcher-your-chats"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="assistant-launcher-suggestions"]').exists()).toBe(false);
    });

    it("draws the agent first on the right, as quiet text with no box", async () => {
      const { wrapper } = setupOn({});
      fake.current.capability.value = { ...fake.current.capability.value, agents: ROSTER };
      await flushPromises();
      const right = wrapper.get('[data-test="assistant-composer-bar-right"]');
      expect(right.findAll("[data-test]")[0].attributes("data-test")).toBe(
        "assistant-launcher-agent",
      );
      const classes = wrapper.get('[data-test="assistant-launcher-agent"]').classes();
      expect(classes).toContain("text-text-secondary!");
      expect(classes.some((name) => /^(border-(?!0)|bg-surface)/.test(name))).toBe(false);
      expect(wrapper.find('[data-test="assistant-agent-pill"]').exists()).toBe(false);
    });

    it("reads no starters, so their load never holds the field", () => {
      loading.value = true;
      const { wrapper } = setupOn({});
      expect(startersRead).not.toHaveBeenCalled();
      expect(wrapper.get('[data-test="assistant-launcher"]').attributes("data-state")).toBe(
        "ready",
      );
      expect(wrapper.find('[data-test="assistant-launcher-loading"]').exists()).toBe(false);
    });

    it("always starts a new chat on the page, even while the sidebar is open", async () => {
      const { wrapper, store } = setupOn({});
      store.state.shell.placement = { kind: "sidebar" };
      await flushPromises();
      await input(wrapper).setValue("why 5xx?");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({ thread: "new", container: "full", intent: "send" }),
      );
    });

    it("shows no page chip in the Ask box even with alert and incident rows", async () => {
      contextRegistry.register("home", {
        getContext: () =>
          ({
            ...HOME_PAGE,
            overviewAlerts: [{ id: "a-1", name: "High 5xx", state: "firing" }],
          }) as never,
      });
      contextRegistry.setActive("home");
      const { wrapper } = setupOn({});
      await flushPromises();
      expect(wrapper.find('[data-test="assistant-launcher-page-chip"]').exists()).toBe(false);
      expect(wrapper.find('[data-state="ghost"]').exists()).toBe(false);
      await input(wrapper).setValue("why?");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0].payload).toEqual({ text: "why?", chips: [] });
    });

    it("sends Enter's line and its @ chips as a new chat in the full view", async () => {
      const chip = {
        id: "mention:stream:logs|checkout",
        kind: "stream",
        label: raw("checkout"),
        ref: { type: "stream", id: "checkout", org: "default", streamType: "logs" },
        sizeBytes: 8,
        provenance: "mention",
        sent: "whitelist",
      };
      mentionPick.current = { id: chip.id, kind: "stream", label: chip.label, chip };
      const { wrapper } = setupOn({});
      await flushPromises();
      await input(wrapper).setValue("@check");
      await flushPromises();
      await input(wrapper).trigger("keydown", { key: "Enter" });
      await input(wrapper).setValue("@checkout why 5xx?");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith({
        entryKind: "home_launcher",
        entryVerb: "ask",
        objectKind: "none",
        intent: "send",
        thread: "new",
        container: "full",
        payload: { text: "@checkout why 5xx?", chips: [{ ...chip, tokenAt: 0 }] },
      });
    });

    it("opens no results list or Ask row while typing when the assistant is usable", async () => {
      const { wrapper } = setupOn({});
      await flushPromises();
      await input(wrapper).setValue("logs");
      await flushPromises();
      expect(wrapper.find('[role="listbox"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain("Ask:");
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0]).toMatchObject({ payload: { text: "logs" } });
    });

    it("asks on Enter when nothing is arrowed onto", async () => {
      const { wrapper } = setupOn({});
      await flushPromises();
      await input(wrapper).setValue("why is checkout failing");
      await flushPromises();
      await input(wrapper).trigger("keydown", { key: "Enter" });
      expect(open.mock.calls[0][0]).toMatchObject({ payload: { text: "why is checkout failing" } });
    });

    it("answers the ⌘K focus request while it can take a question", async () => {
      expect(requestOverviewFocus()).toBe(false);
      const { wrapper } = setupOn({});
      await flushPromises();
      expect(requestOverviewFocus()).toBe(true);
      expect(document.activeElement).toBe(input(wrapper).element);
      mounted.splice(0).forEach((w) => w.unmount());
      expect(requestOverviewFocus()).toBe(false);
    });

    it("clears and focuses the field once on focus=ask, then drops the key", async () => {
      const { wrapper, router } = setupOn({});
      await router.replace({ name: "home", query: { focus: "ask", row: "incident:7" } });
      await flushPromises();
      expect(document.activeElement).toBe(input(wrapper).element);
      expect(router.currentRoute.value.query).toEqual({ row: "incident:7" });
    });
  });
});

describe("AssistantLauncher: dictation", () => {
  beforeEach(() => {
    open.mockReset().mockResolvedValue({ ok: true, sid: "new-chat" });
    document.body.innerHTML = "";
  });
  afterEach(() => {
    mounted.splice(0).forEach((wrapper) => wrapper.unmount());
    resetVoiceForTests();
  });

  it("has no auto-open switch, keeps the agent while dictating and shows the live block", async () => {
    const engine = fakeVoiceEngine();
    resetVoiceForTests(engine);
    localStorage.setItem("o2.assistant.hints:k1", JSON.stringify({ dictate: true }));
    const { wrapper } = setup();
    setVoiceOptIn("k1", true);
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-composer-auto-navigation"]').exists()).toBe(false);
    await wrapper.get('[data-test="assistant-dictate"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-dictate-wave"]').exists()).toBe(false);
    engine.handlers!.onStart();
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-launcher-agent"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="assistant-dictate-wave"]').text()).toContain("Listening");
    expect(wrapper.get('[data-test="assistant-composer-frame"]').attributes("data-listening")).toBe(
      "",
    );
  });

  it("lets Send take a line that is still only interim dictation, as Enter does", async () => {
    const engine = fakeVoiceEngine();
    resetVoiceForTests(engine);
    localStorage.setItem("o2.assistant.hints:k1", JSON.stringify({ dictate: true }));
    const { wrapper } = setup();
    setVoiceOptIn("k1", true);
    await flushPromises();
    const send = () => wrapper.get('[data-test="assistant-launcher-ask"]');
    expect(send().attributes("aria-disabled")).toBe("true");
    await wrapper.get('[data-test="assistant-dictate"]').trigger("click");
    await flushPromises();
    engine.handlers!.onStart();
    engine.handlers!.onResults([{ index: 0, text: "cart fail", final: false }]);
    await flushPromises();
    expect(send().attributes("aria-disabled")).toBeUndefined();
  });
});
