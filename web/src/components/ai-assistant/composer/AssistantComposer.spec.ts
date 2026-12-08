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

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { h, nextTick } from "vue";

import OIcon from "@/lib/core/Icon/OIcon.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";

import type { ContextChip, PendingApproval } from "@/composables/assistant";
import { MAX_PROMPT_CHARS, readRecentMentions } from "@/composables/assistant";
import { contextRegistry } from "@/composables/contextProviders/registry";
import { registerAssistantFocusTarget, runEscapeLadder } from "@/composables/assistant/shortcuts";
import { trackAssistant } from "@/services/assistantAnalytics";
import assistantService from "@/services/assistant";
import { raw } from "@/types/i18n";

import { fakeAssistant, fakeRouter, fakeVuex, fakeVoiceEngine } from "../__tests__/fakeAssistant";
import AssistantContextTray from "../context/AssistantContextTray.vue";
import { queryClient } from "@/composables/query/queryClient";
import type { ResourceSearchParams } from "@/ts/interfaces/resources";
import AssistantComposer, {
  ESC_STOP_WINDOW_MS,
  PREFILL_CHOICE_CHARS,
  type AssistantComposerProps,
} from "./AssistantComposer.vue";
import AssistantComposerPlusMenu, {
  type ComposerPlusAction,
} from "./AssistantComposerPlusMenu.vue";
import { composerUi, noteCap, noteDraftCleared, resetComposerUiForTests } from "./composerUi";
import { queuedOf, resetComposerQueueForTests } from "./useComposerQueue";
import { SILENCE_MS, resetVoiceForTests, setVoiceOptIn } from "./useAssistantVoice";

import brandLocale from "@/locales/languages/en-US.json";

const brandNames = brandLocale.brand;

const { fake, breakpoint, mentionCatalog } = vi.hoisted(() => ({
  fake: { current: null as any, member: false },
  breakpoint: { md: true },
  mentionCatalog: { streams: [] as string[], pending: false },
}));

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantStore: () => fake.current.store,
  useAssistantCapability: () => fake.current.handle,
}));
vi.mock("@/composables/useBreakpoint", async (importOriginal) => {
  const { computed } = await import("vue");
  const real = (await importOriginal<typeof import("@/composables/useBreakpoint")>()).default;
  return { default: () => ({ ...real(), mdUp: computed(() => breakpoint.md) }) };
});
// The `@` menu searches resources; the catalog holds log streams only.
vi.mock("@/services/resources", () => ({
  default: {
    search: vi.fn(async (_org: string, params: ResourceSearchParams) => {
      if (mentionCatalog.pending) return new Promise(() => {});
      const words = params.q.toLowerCase().split(/\s+/).filter(Boolean);
      const names = mentionCatalog.streams.filter((name) => words.every((w) => name.includes(w)));
      return {
        hits: names.map((name) => ({
          type: "stream",
          id: `logs/${name}`,
          name,
          route_ref: { stream_type: "logs", stream_name: name },
        })),
        sources: (params.types ?? []).map((type) => ({
          type,
          status: "complete",
          has_more: false,
        })),
        took_ms: 1,
      };
    }),
  },
}));
vi.mock("@/services/assistantAnalytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/assistantAnalytics")>()),
  trackAssistant: vi.fn(),
}));

const ROW: ContextChip = {
  id: "row-1",
  kind: "log_row",
  label: raw("Log row · cart · 13:57"),
  data: { level: "error" },
  sizeBytes: 17,
  provenance: "door",
  sent: "serialized",
};

const mounted: VueWrapper[] = [];

const NOTICE = '[data-test="assistant-composer-notice"]';

const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING;

function setup(
  props: Partial<AssistantComposerProps> = {},
  withSession = true,
  slots: Record<string, string> = {},
) {
  fake.current = fakeAssistant();
  if (fake.member)
    fake.current.capability.value = { ...fake.current.capability.value, isAdmin: false };
  const store = fake.current.store;
  const sid = withSession
    ? store.createSession({
        origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      })
    : null;
  const send = vi.spyOn(store, "send").mockResolvedValue({ state: "done", saved: "server" });
  const host = document.createElement("div");
  host.setAttribute("data-assistant-root", "");
  host.innerHTML =
    '<span data-assistant-chip><button data-test="assistant-context-chip-button">chip</button><button data-test="assistant-context-chip-remove">x</button></span><div></div>';
  document.body.appendChild(host);
  const wrapper = mount(AssistantComposer, {
    props: { sid, ...props },
    slots,
    global: { plugins: [fakeRouter(), fakeVuex()] },
    attachTo: host.lastElementChild as HTMLElement,
  });
  mounted.push(wrapper);
  const textarea = () => wrapper.get<HTMLTextAreaElement>('[data-test="assistant-composer-field"]');
  const status = () => wrapper.get('[data-test="assistant-composer-status"]').text();
  return { wrapper, store, sid: sid!, send, textarea, status, host };
}

async function answered(store: ReturnType<typeof setup>["store"], sid: string): Promise<void> {
  store.state.sessions[sid].messages.push({ role: "assistant", content: "Done" });
  await flushPromises();
}

function seedMentionGroups(streams = ["checkout"]): void {
  queryClient.clear();
  mentionCatalog.streams = streams;
  mentionCatalog.pending = false;
}

// The `@` menu's search waits out a 200 ms debounce before it answers.
async function settleMention(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 210));
  await flushPromises();
}

const dictationChord = () =>
  new KeyboardEvent("keydown", {
    key: "D",
    ctrlKey: true,
    shiftKey: true,
    bubbles: true,
    cancelable: true,
  });

async function type(textarea: ReturnType<ReturnType<typeof setup>["textarea"]>, value: string) {
  await textarea.setValue(value);
  await flushPromises();
}

// The + menu's own spec covers its dropdown; here an item is picked as the menu reports it.
function plus(wrapper: VueWrapper, action: ComposerPlusAction): void {
  wrapper.findComponent(AssistantComposerPlusMenu).vm.$emit("select", action);
}

beforeEach(() => {
  breakpoint.md = true;
  fake.member = false;
  mentionCatalog.streams = [];
  mentionCatalog.pending = false;
  sessionStorage.clear();
  localStorage.clear();
  resetComposerUiForTests();
  resetComposerQueueForTests();
  vi.mocked(trackAssistant).mockClear();
});

afterEach(() => {
  // A live composer over a wiped body would throw inside the next flush and fail an unrelated test.
  for (const wrapper of mounted.splice(0)) if (wrapper.exists()) wrapper.unmount();
  document.body.innerHTML = "";
});

describe("names and regions (CT-08)", () => {
  it("names the textbox, masks the composer and owns one polite status region", () => {
    const { wrapper, textarea } = setup();
    expect(textarea().attributes("aria-label")).toBe(`Message ${brandNames.autobot}`);
    expect(textarea().attributes("aria-multiline")).toBe("true");
    expect(textarea().attributes("aria-placeholder")).toBe(textarea().attributes("placeholder"));
    expect(textarea().attributes("data-assistant-composer")).toBe("");
    expect(wrapper.get('[data-test="assistant-composer-root"]').attributes("data-dd-privacy")).toBe(
      "mask",
    );
    const region = wrapper.get('[data-test="assistant-composer-status"]');
    expect(region.attributes()).toMatchObject({ role: "status", "aria-live": "polite" });
  });

  it("starts one line tall and takes a tap anywhere on the box that is not a control", async () => {
    const { wrapper, textarea } = setup();
    expect(textarea().classes()).toEqual(expect.arrayContaining(["min-h-6", "max-h-36!"]));
    expect(textarea().classes()).not.toContain("max-md:min-h-11");
    const box = textarea().element.parentElement!;
    box.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flushPromises();
    expect(document.activeElement).toBe(textarea().element);
    (document.activeElement as HTMLElement).blur();
    await wrapper.get('[data-test="assistant-composer-plus"]').trigger("click");
    expect(document.activeElement).not.toBe(textarea().element);
  });

  it("holds the server's prompt limit and says so quietly once it is reached", async () => {
    const { wrapper, store, sid, textarea } = setup();
    const send = () => wrapper.get('[data-test="assistant-send"]');
    expect(textarea().attributes("maxlength")).toBe(String(MAX_PROMPT_CHARS));
    store.setDraft(sid, { text: "x".repeat(4_200) });
    await flushPromises();
    expect(wrapper.find('[data-notice="cap"]').exists()).toBe(false);
    store.setDraft(sid, { text: "x".repeat(MAX_PROMPT_CHARS) });
    await flushPromises();
    expect(wrapper.get('[data-notice="cap"]').text()).toContain("Message limit reached");
    expect(send().attributes("aria-disabled")).toBeUndefined();
  });

  it("counts a draft near the limit and holds Send past it, saying why (#3955)", async () => {
    const { wrapper, store, sid } = setup();
    const send = () => wrapper.get('[data-test="assistant-send"]');
    store.setDraft(sid, { text: "x".repeat(33_000) });
    await flushPromises();
    expect(wrapper.find('[data-notice="count"]').exists()).toBe(false);
    store.setDraft(sid, { text: "x".repeat(185_000) });
    await flushPromises();
    expect(wrapper.get('[data-notice="count"]').text()).toContain("185,000 of 200,000 characters");
    expect(send().attributes("aria-disabled")).toBeUndefined();
    // A paste into a full draft is written by script, past the textarea's maxlength.
    store.setDraft(sid, { text: "x".repeat(MAX_PROMPT_CHARS + 12) });
    await flushPromises();
    expect(wrapper.get('[data-notice="cap"]').text()).toContain("12 characters too long.");
    expect(send().attributes("aria-disabled")).toBe("true");
    const reason = wrapper.get(`[id="${send().attributes("aria-describedby")}"]`);
    expect(reason.text()).toBe("12 characters too long. Shorten it to send.");
  });

  it("keeps a draft past the limit on Enter, saying why, and sends nothing (#3955)", async () => {
    const { textarea, store, sid, send, status } = setup();
    const long = "x".repeat(MAX_PROMPT_CHARS + 12);
    store.setDraft(sid, { text: long });
    await flushPromises();
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(send).not.toHaveBeenCalled();
    expect(store.state.sessions[sid].composer.text).toBe(long);
    expect(status()).toContain("12 characters too long. Shorten it to send.");
  });

  it("asks anything and teaches @ in an empty chat, with no count (K4)", () => {
    const { textarea } = setup();
    expect(textarea().attributes("placeholder")).toBe("Ask anything · @ to add context");
  });

  it("asks for a follow-up once the chat has a turn", async () => {
    const { textarea, store, sid } = setup();
    await answered(store, sid);
    expect(textarea().attributes("placeholder")).toBe("Ask a follow-up · @ to add context");
  });

  it("names the chosen agent while it is not the default, and says the switch once", async () => {
    const { wrapper, textarea, store, sid } = setup();
    store.state.sessions[sid].nextAgentId = "sre";
    await flushPromises();
    expect(textarea().attributes("placeholder")).toBe(
      `Ask ${brandNames.autoInvestigate} · @ to add context`,
    );
    expect(textarea().attributes("aria-label")).toBe(`Message ${brandNames.autoInvestigate}`);
    expect(wrapper.get(NOTICE).attributes("title")).toBe(
      `${brandNames.autoInvestigate} answers from now on. Earlier answers stay.`,
    );
  });
});

describe("rows (§1, S1)", () => {
  function wide(): void {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly changed: () => void) {}
        observe = () => this.changed();
        disconnect = () => undefined;
      },
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
      width: 960,
    } as DOMRect);
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(940);
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("draws one frame: chips, then text, then the bar, with no rule between them", async () => {
    wide();
    const { wrapper, textarea, store, sid } = setup();
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-composer-strip"]').exists()).toBe(false);
    store.addChip(sid, ROW);
    await flushPromises();
    const frame = textarea().element.closest(".border")!;
    const strip = wrapper.get('[data-test="assistant-composer-strip"]').element;
    const bar = wrapper.get('[data-test="assistant-composer-bar"]').element;
    expect(frame.contains(bar)).toBe(true);
    expect(frame.contains(strip)).toBe(true);
    expect(strip.compareDocumentPosition(textarea().element) & FOLLOWING).toBeTruthy();
    // One line at rest; it still grows to six before it scrolls.
    expect(textarea().classes()).toEqual(expect.arrayContaining(["min-h-6", "max-h-36!"]));
    expect(textarea().element.compareDocumentPosition(bar) & FOLLOWING).toBeTruthy();
    const classes = wrapper.get('[data-test="assistant-composer"]').classes();
    expect(classes).toContain("[&>div]:rounded-surface");
    expect(classes).toEqual(
      expect.arrayContaining([
        "[&>div]:focus-within:border-input-border-focus",
        "[&>div]:focus-within:ring-1",
        "[&>div]:motion-reduce:transition-none",
      ]),
    );
    expect(classes).not.toContain("[&>div]:focus-within:ring-3");
    expect([...bar.classList].some((name) => name.startsWith("border"))).toBe(false);
  });

  it("never moves the bar or a shown strip on a keystroke, a new line or a notice (F2)", async () => {
    wide();
    const { wrapper, textarea, store, sid } = setup();
    store.addChip(sid, ROW);
    await flushPromises();
    const bar = () => wrapper.get('[data-test="assistant-composer-bar"]');
    const strip = () => wrapper.get('[data-test="assistant-composer-strip"]');
    const before = [bar().element, strip().element];
    const classes = [bar().classes().join(" "), strip().classes().join(" ")];
    await type(textarea(), "one\ntwo and a much longer second line than the frame holds");
    noteCap(sid, raw("Up to 4 images, 2 MB each"));
    await flushPromises();
    expect(wrapper.find(NOTICE).exists()).toBe(true);
    expect([bar().element, strip().element]).toEqual(before);
    expect([bar().classes().join(" "), strip().classes().join(" ")]).toEqual(classes);
    expect(strip().classes()).toEqual(expect.arrayContaining(["min-h-7", "overflow-hidden"]));
    // B-composer-11: on touch the strip is as tall as a chip's hit area, so nothing it holds is clipped.
    expect(strip().classes()).toEqual(
      expect.arrayContaining(["max-md:min-h-11", "pointer-coarse:min-h-11"]),
    );
  });

  it("keeps one slot order: + on the left, agent mic Send on the right, on one line", async () => {
    resetVoiceForTests(fakeVoiceEngine());
    const { wrapper } = setup();
    await flushPromises();
    const left = wrapper.get('[data-test="assistant-composer-bar-left"]');
    const right = wrapper.get('[data-test="assistant-composer-bar-right"]');
    const ids = (node: typeof left) =>
      node
        .findAll(
          '[data-test="assistant-composer-plus"], [data-test="assistant-context-chip-time"], [data-test="assistant-agent-pill"], [data-test="assistant-agent-picker"], [data-test="assistant-dictate"], [data-test="assistant-send"]',
        )
        .map((n) => n.attributes("data-test"));
    expect(ids(left)).toEqual(["assistant-composer-plus"]);
    expect(ids(right)).toEqual(["assistant-agent-pill", "assistant-dictate", "assistant-send"]);
    expect(wrapper.get('[data-test="assistant-composer-bar"]').classes()).toContain("flex-nowrap");
    expect(wrapper.findComponent(AssistantComposerPlusMenu).props("actions")).toEqual([
      "context",
      "attach",
      "connectors",
    ]);
    expect(wrapper.find('[data-test="assistant-composer-corner"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-context-chip-time"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-mention-button"]').exists()).toBe(false);
    resetVoiceForTests();
  });

  it("advertises no default context: no (i) and no end padding reserved for one", async () => {
    const { wrapper, store, sid, textarea } = setup();
    expect(wrapper.find('[data-test="assistant-context-sees"]').exists()).toBe(false);
    expect(textarea().classes()).not.toContain("pe-8!");
    store.addChip(sid, ROW);
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-context-sees"]').exists()).toBe(false);
  });

  it("draws the tray inside the frame, above the text", async () => {
    fake.current = fakeAssistant();
    const wrapper = mount(AssistantComposer, {
      props: { sid: null },
      slots: { chips: '<div data-test="tray-stub">tray</div>' },
      global: { plugins: [fakeRouter(), fakeVuex()] },
    });
    mounted.push(wrapper);
    const store = fake.current.store;
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    await wrapper.setProps({ sid });
    store.addChip(sid, ROW);
    await flushPromises();
    const strip = wrapper.get('[data-test="assistant-composer-strip"]');
    const frame = wrapper.get('[data-test="assistant-composer-frame"]').element;
    expect(strip.find('[data-test="tray-stub"]').exists()).toBe(true);
    expect(frame.contains(strip.element)).toBe(true);
    expect(
      strip.element.compareDocumentPosition(frame.querySelector("textarea")!) & FOLLOWING,
    ).toBeTruthy();
  });

  it("plays the border sweep only on an opening, with L1's sweep utility", async () => {
    const { wrapper } = setup();
    const frame = () => wrapper.get('[data-test="assistant-composer-frame"]');
    expect(frame().classes()).not.toContain("assistant-sweep");
    await wrapper.setProps({ opening: true });
    expect(frame().classes()).toContain("assistant-sweep");
  });

  it("plays no sweep under reduced motion", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
    }));
    try {
      const { wrapper } = setup({ opening: true });
      expect(wrapper.get('[data-test="assistant-composer-frame"]').classes()).not.toContain(
        "assistant-sweep",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("refused sends (§1)", () => {
  const refuse = (store: ReturnType<typeof setup>["store"], sid: string, error: object) => {
    const session = store.state.sessions[sid];
    session.turn = { state: "refused", error } as never;
    session.turnMeta.endedAt = Date.now();
  };
  // An `offline` refusal is only ever made while the browser says it is offline.
  const goOffline = () => {
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    onTestFinished(() => onLine.mockRestore());
    return onLine;
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts a busy refusal down, keeps the draft, and turns Send on at 0", async () => {
    vi.useFakeTimers();
    const { wrapper, store, sid } = setup();
    store.setDraft(sid, { text: "why?" });
    refuse(store, sid, { code: "turn_limit", retryAfterMs: 2_000 });
    await vi.advanceTimersByTimeAsync(0);
    const row = () => wrapper.find(NOTICE);
    expect(row().attributes("title")).toBe(`${brandNames.autobot} is busy. Send again in 2 s.`);
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-disabled")).toBe("true");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(row().exists()).toBe(false);
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-disabled")).toBeUndefined();
  });

  it("says Run limit reached in the strip, with the shipped sentence in title=, and hands Show running chats to the shell", async () => {
    const { wrapper, store, sid } = setup();
    store.setDraft(sid, { text: "why?" });
    refuse(store, sid, { code: "run_limit_member", limit: 3 });
    await flushPromises();
    const notice = wrapper.get('[data-notice="runLimit"]');
    expect(notice.attributes("title")).toBe("3 chats are running. Your message wasn't sent.");
    expect(wrapper.get('[data-test="assistant-composer-notice-title"]').text()).toBe(
      "Run limit reached",
    );
    await wrapper.get('[data-test="assistant-composer-notice-showRunning"]').trigger("click");
    expect(wrapper.emitted("show-running")).toHaveLength(1);
    expect(wrapper.get("textarea").element.value).toBe("why?");
  });

  it("says the org is busy with a Retry that retries the refused turn", async () => {
    const { wrapper, store, sid } = setup();
    const retry = vi.spyOn(store, "retry").mockResolvedValue(undefined as never);
    refuse(store, sid, { code: "run_limit_org" });
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-composer-notice-title"]').text()).toBe(
      `${brandNames.autobot} is busy for your organization`,
    );
    await wrapper.get('[data-test="assistant-composer-notice-retry"]').trigger("click");
    expect(retry).toHaveBeenCalledWith(sid);
  });

  it("keeps the draft, locks Send and the mic, and says why when access is lost mid-session", async () => {
    const { wrapper, store, sid, send } = setup({ accessLost: true });
    store.setDraft(sid, { text: "Why did cart start returning 503?" });
    await flushPromises();
    expect(wrapper.get(NOTICE).attributes("title")).toBe(
      "You can read your chats. Starting or continuing one needs AI access.",
    );
    expect(wrapper.get('[data-test="assistant-composer-ask-admin"]').classes()).toEqual(
      expect.arrayContaining(["max-md:min-h-11!", "pointer-coarse:min-h-11!"]),
    );
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-disabled")).toBe("true");
    expect(wrapper.get("textarea").element.value).toBe("Why did cart start returning 503?");
    await wrapper.get("textarea").trigger("keydown", { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
  });

  it("says the message wasn't sent when the service isn't reachable; Send is the retry", async () => {
    const { wrapper, store, sid } = setup();
    store.setDraft(sid, { text: "why?" });
    refuse(store, sid, { code: "unreachable" });
    await flushPromises();
    expect(wrapper.get(NOTICE).attributes("title")).toBe(
      `${brandNames.autobot} isn't reachable right now. Your message wasn't sent.`,
    );
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-disabled")).toBeUndefined();
  });

  it("keeps the unreachable title a whole sentence and offers Try again, which resends", async () => {
    const { wrapper, store, sid } = setup();
    store.setDraft(sid, { text: "why?" });
    refuse(store, sid, { code: "unreachable" });
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-composer-notice-title"]').text()).toBe(
      `${brandNames.autobot} isn't reachable right now.`,
    );
    const retry = vi.spyOn(store, "retry").mockResolvedValue({ state: "done" } as never);
    await wrapper.get('[data-test="assistant-composer-notice-retry"]').trigger("click");
    expect(retry).toHaveBeenCalledWith(sid);
  });

  it("puts offline and an unsent message above the low-credit warning", async () => {
    goOffline();
    const usage = { mode: "free" as const, credits_used: 95, credits_limit: 100 };
    const { wrapper, store, sid } = setup({ lowCredits: { threshold: 90, usage } });
    store.setDraft(sid, { text: "why?" });
    refuse(store, sid, { code: "unreachable" });
    await flushPromises();
    expect(wrapper.get(NOTICE).attributes("data-notice")).toBe("unreachable");
    refuse(store, sid, { code: "offline" });
    await flushPromises();
    expect(wrapper.get(NOTICE).attributes("data-notice")).toBe("offline");
  });

  it("says the browser is offline, not that the agent is unreachable, when an offline send bounced", async () => {
    goOffline();
    const { wrapper, store, sid } = setup();
    store.setDraft(sid, { text: "why?" });
    refuse(store, sid, { code: "offline" });
    await flushPromises();
    expect(wrapper.get(NOTICE).attributes("title")).toBe("You're offline. Draft kept.");
  });

  it("drops the offline strip once the browser is back online, keeping the draft (#3955)", async () => {
    const onLine = goOffline();
    const { wrapper, store, sid } = setup();
    store.setDraft(sid, { text: "why?" });
    refuse(store, sid, { code: "offline" });
    await flushPromises();
    expect(wrapper.get(NOTICE).attributes("data-notice")).toBe("offline");
    onLine.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await flushPromises();
    expect(wrapper.find(NOTICE).exists()).toBe(false);
    expect(store.state.sessions[sid].composer.text).toBe("why?");
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-disabled")).toBeUndefined();
  });

  it("opens with no offline strip when the connection came back while it was closed", async () => {
    const { wrapper, store, sid } = setup();
    store.setDraft(sid, { text: "why?" });
    refuse(store, sid, { code: "offline" });
    await flushPromises();
    expect(wrapper.find(NOTICE).exists()).toBe(false);
  });

  it("keeps the first chip in the strip with no saved-with-chat note (B-composer-6)", async () => {
    const { wrapper, store, sid } = setup();
    localStorage.removeItem("o2.assistant.hints:k1");
    store.addChip(sid, ROW);
    await flushPromises();
    expect(wrapper.find(NOTICE).exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-composer-strip"]').text()).not.toContain(
      "Attachments are saved",
    );
  });
});

describe("states (`40` §1.3)", () => {
  it("is empty with Send aria-disabled and a reason, then a draft with Send enabled (CT-09 AC 6)", async () => {
    const { wrapper, textarea } = setup();
    expect(wrapper.get('[data-test="assistant-composer"]').attributes("data-state")).toBe("empty");
    const sendButton = () => wrapper.get('[data-test="assistant-send"]');
    expect(sendButton().attributes("aria-disabled")).toBe("true");
    await type(textarea(), "why?");
    expect(wrapper.get('[data-test="assistant-composer"]').attributes("data-state")).toBe("draft");
    expect(sendButton().attributes("aria-disabled")).toBeUndefined();
  });

  it("counts a chip alone as a message", async () => {
    const { wrapper, store, sid } = setup();
    store.addChip(sid, ROW);
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-disabled")).toBeUndefined();
  });

  it("puts Stop in the Send slot while running and keeps the draft editable (CT-09 AC 4–5)", async () => {
    const { wrapper, store, sid, textarea } = setup();
    const stop = vi.spyOn(store, "stop").mockResolvedValue();
    store.state.sessions[sid].turn = { state: "connecting" } as never;
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-send"]').exists()).toBe(false);
    expect(textarea().attributes("readonly")).toBeUndefined();
    await type(textarea(), "next one");
    await wrapper.get('[data-test="assistant-stop"]').trigger("click");
    expect(stop).toHaveBeenCalledWith(sid);
    expect(store.state.sessions[sid].composer.text).toBe("next one");
    await flushPromises();
    expect(document.activeElement).toBe(textarea().element);
  });

  it("holds Send with the reason while a retry_after counts down (U16)", async () => {
    const reason = raw("Wait for the Retry countdown to end.");
    const { wrapper, textarea, send } = setup({ cooldownReason: reason });
    await type(textarea(), "again");
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-disabled")).toBe("true");
    await textarea().trigger("keydown", { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    await wrapper.setProps({ cooldownReason: undefined });
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-disabled")).toBeUndefined();
  });

  it("says why when a lock lands between render and click, keeps the draft, and sends once it lifts", async () => {
    const { wrapper, store, sid, textarea, send, status } = setup();
    let lock: "approval_elsewhere" | null = "approval_elsewhere";
    vi.spyOn(store, "turnLockOf").mockImplementation(() => lock);
    send.mockResolvedValueOnce({
      state: "refused",
      error: {
        code: "approval_elsewhere",
        phase: "pre_admission",
        retryable: false,
        action: "none",
      },
    });
    await type(textarea(), "why 5xx?");
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    const line = "Waiting for your approval in another tab";
    expect(wrapper.get(NOTICE).attributes("title")).toBe(line);
    expect(status()).toContain(line);
    expect(store.state.sessions[sid].composer.text).toBe("why 5xx?");
    lock = null;
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("is inert under an approval card: the same box, every control off, the kept draft muted (K7)", async () => {
    const { wrapper, store, sid, textarea } = setup();
    store.setDraft(sid, { text: "kept" });
    store.state.sessions[sid].pendingApproval = { id: "c1" } as PendingApproval;
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-composer"]').attributes("data-state")).toBe("inert");
    expect(textarea().attributes("readonly")).toBeDefined();
    expect(textarea().attributes("aria-disabled")).toBe("true");
    expect(textarea().attributes("tabindex")).toBe("-1");
    expect(textarea().attributes("placeholder")).toBe("");
    expect(textarea().element.value).toBe("kept");
    expect(textarea().classes()).toContain("text-text-muted!");
    expect(wrapper.get('[data-notice="inert"]').text()).toContain("Decide above to continue");
    for (const id of ["assistant-composer-plus", "assistant-send"])
      expect(wrapper.get(`[data-test="${id}"]`).attributes("aria-disabled")).toBe("true");
    const agent = wrapper.get('[data-test="assistant-agent-pill"]');
    expect(agent.text()).toBe(`${brandNames.autobot}`);
    expect(agent.classes()).toContain("text-text-body");
    expect(wrapper.find('[data-test="assistant-composer-notice-goToRequest"]').exists()).toBe(
      false,
    );
  });

  it("shows a disabled Send, not Stop, while the inert turn waits on the card (K7)", async () => {
    const { wrapper, store, sid } = setup();
    const session = store.state.sessions[sid];
    session.pendingApproval = { id: "c1" } as PendingApproval;
    session.turn = { state: "awaiting_approval", callId: "c1" };
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-stop"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-disabled")).toBe("true");
  });

  it("states the decline above the frame in reply mode, with no context controls (CT-07 AC 4)", async () => {
    const { wrapper, store, sid, textarea } = setup();
    store.state.sessions[sid].pendingApproval = { id: "c1" } as PendingApproval;
    store.startReply(sid, "c1");
    await flushPromises();
    expect(textarea().attributes("placeholder")).toBe(`Reply to ${brandNames.autobot}`);
    expect(textarea().attributes("readonly")).toBeUndefined();
    expect(wrapper.get('[data-notice="reply"]').attributes("title")).toContain(
      "Reply declines the request",
    );
    expect(wrapper.findComponent(AssistantComposerPlusMenu).props("actions")).toEqual([]);
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-label")).toBe("Send reply");
  });

  it("answers the card with Enter in reply mode, the turn still running, chips left staged", async () => {
    const { store, sid, textarea } = setup();
    const session = store.state.sessions[sid];
    session.pendingApproval = { id: "c1" } as PendingApproval;
    session.turn = { state: "awaiting_approval", callId: "c1" };
    store.setDraft(sid, { text: "and check cart too" });
    store.startReply(sid, "c1");
    const decide = vi.spyOn(store, "decideApproval").mockImplementation(async () => {
      session.pendingApproval = null;
      return {} as never;
    });
    const send = vi.spyOn(store, "send");
    await flushPromises();
    expect(textarea().element.value).toBe("");
    await textarea().trigger("keydown", { key: "Enter" });
    expect(decide).not.toHaveBeenCalled();
    await type(textarea(), "use staging");
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(decide).toHaveBeenCalledWith(
      sid,
      { approved: false, reason: "reply", reply: "use staging" },
      "c1",
    );
    expect(send).not.toHaveBeenCalled();
    expect(session.composer.text).toBe("and check cart too");
    expect(session.composer.mode).toBe("compose");
  });

  it("keeps Send, never Stop, in reply mode while the turn waits on the card", async () => {
    const { wrapper, store, sid, textarea } = setup();
    const session = store.state.sessions[sid];
    session.pendingApproval = { id: "c1" } as PendingApproval;
    session.turn = { state: "awaiting_approval", callId: "c1" };
    const stop = vi.spyOn(store, "stop").mockResolvedValue();
    const decide = vi.spyOn(store, "decideApproval").mockImplementation(async () => {
      session.pendingApproval = null;
      return {} as never;
    });
    store.startReply(sid, "c1");
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-stop"]').exists()).toBe(false);
    await type(textarea(), "use staging");
    await wrapper.get('[data-test="assistant-send"]').trigger("click");
    await flushPromises();
    expect(decide).toHaveBeenCalledWith(
      sid,
      { approved: false, reason: "reply", reply: "use staging" },
      "c1",
    );
    expect(stop).not.toHaveBeenCalled();
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-stop"]').exists()).toBe(true);
  });

  it("keeps a refused reply in the box and says why", async () => {
    const { store, sid, textarea, wrapper } = setup();
    const session = store.state.sessions[sid];
    session.pendingApproval = { id: "c1" } as PendingApproval;
    store.startReply(sid, "c1");
    vi.spyOn(store, "decideApproval").mockResolvedValue({} as never);
    await flushPromises();
    await type(textarea(), "use staging");
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(session.composer).toMatchObject({ mode: "reply", text: "use staging" });
    expect(wrapper.get('[data-test="assistant-composer-status"]').text()).toBe(
      "Your reply wasn't sent. This request can't be answered from this page.",
    );
  });

  it("words the composer for a question's own answer", async () => {
    const { store, sid, wrapper } = setup();
    store.state.sessions[sid].pendingApproval = { id: "q1", kind: "question" } as PendingApproval;
    store.startReply(sid, "q1");
    store.setDraft(sid, { text: "staging" });
    await flushPromises();
    expect(wrapper.get('[data-notice="reply"]').attributes("title")).toContain(
      "Answering the question above",
    );
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-label")).toBe(
      "Send answer",
    );
  });

  it("returns focus to Reply on Cancel", async () => {
    const { store, sid, wrapper } = setup();
    const shell = document.createElement("div");
    shell.setAttribute("data-assistant-root", "");
    document.body.append(shell);
    shell.append(wrapper.element);
    store.state.sessions[sid].pendingApproval = { id: "c1" } as PendingApproval;
    store.startReply(sid, "c1");
    await flushPromises();
    const reply = document.createElement("button");
    reply.setAttribute("data-test", "assistant-approval-reply");
    shell.append(reply);
    await wrapper.get('[data-test="assistant-composer-notice-replyCancel"]').trigger("click");
    await flushPromises();
    expect(document.activeElement).toBe(reply);
  });

  it("leaves Reply with Cancel or Escape, the draft back and nothing sent", async () => {
    const { store, sid, textarea, wrapper } = setup();
    const session = store.state.sessions[sid];
    session.pendingApproval = { id: "c1" } as PendingApproval;
    store.setDraft(sid, { text: "my draft" });
    store.startReply(sid, "c1");
    const decide = vi.spyOn(store, "decideApproval");
    await flushPromises();
    await wrapper.get('[data-test="assistant-composer-notice-replyCancel"]').trigger("click");
    expect(session.composer).toMatchObject({ mode: "compose", text: "my draft" });
    store.startReply(sid, "c1");
    await flushPromises();
    const escape = new KeyboardEvent("keydown", { key: "Escape" });
    Object.defineProperty(escape, "target", { value: textarea().element });
    expect(runEscapeLadder(escape)).toBe(true);
    expect(session.composer).toMatchObject({ mode: "compose", text: "my draft" });
    expect(decide).not.toHaveBeenCalled();
  });

  it("says once that drafts will not survive a reload when storage is blocked (ERR-14)", async () => {
    const { wrapper, store, sid } = setup();
    store.drafts.storageBlocked.value = true;
    await flushPromises();
    expect(wrapper.get('[data-notice="storage"]').attributes("title")).toBe(
      "Drafts won't be kept if you reload this page.",
    );
    store.addChip(sid, ROW);
    await flushPromises();
    expect(wrapper.find('[data-notice="storage"]').exists()).toBe(false);
    const hint = wrapper.get('[data-test="assistant-composer-storage-hint"]');
    expect(hint.text()).toBe("Drafts won't be kept if you reload this page.");
    const describedBy = wrapper.get("textarea").attributes("aria-describedby") ?? "";
    expect(describedBy.split(" ")).toContain(hint.get(".sr-only").attributes("id"));
  });
});

describe("keys (`40` §1.4, CT-09)", () => {
  it("sends a starter prompt at once through the same Send path when the box is empty", async () => {
    const { wrapper, store, sid, send } = setup();
    await (wrapper.vm as unknown as { sendPrompt(p: string): Promise<void> }).sendPrompt(
      "What can you do?",
    );
    await flushPromises();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(sid);
    expect(store.state.sessions[sid].composer.text).toBe("What can you do?");
  });

  it("keeps a typed draft over a starter prompt, never sending or discarding it", async () => {
    const { wrapper, store, sid, send, textarea } = setup();
    await type(textarea(), "half a thought");
    await (wrapper.vm as unknown as { sendPrompt(p: string): Promise<void> }).sendPrompt(
      "What can you do?",
    );
    await flushPromises();
    expect(send).not.toHaveBeenCalled();
    expect(store.state.sessions[sid].composer.text).toBe("half a thought");
  });

  it("sends once per draft on Enter, however often Enter repeats", async () => {
    const { send, textarea, sid } = setup();
    await type(textarea(), "why?");
    await textarea().trigger("keydown", { key: "Enter" });
    await textarea().trigger("keydown", { key: "Enter" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(sid);
  });

  it("shows the host's send chips in full and adds them to the message only when it is sent", async () => {
    const chip = {
      id: "starter-pack-digest",
      kind: "pasted_text" as const,
      label: raw("Starter packs for your data"),
      data: "Starter packs for your data: Kubernetes",
      sizeBytes: 40,
      provenance: "attach" as const,
      sent: "serialized" as const,
    };
    const { wrapper, store, send, textarea, sid } = setup({ sendChips: [chip] });
    await flushPromises();
    const shown = wrapper.get('[data-test="assistant-composer-send-chip"]');
    expect(shown.text()).toBe("Starter packs for your data");
    expect(store.state.sessions[sid].composer.chips).toEqual([]);
    await shown.get('[data-test="assistant-context-chip-remove"]').trigger("click");
    expect(wrapper.emitted("remove-send-chip")).toEqual([["starter-pack-digest"]]);
    // An accepted send becomes a message; the sent draft is what the engine reads.
    let sentChips: string[] = [];
    send.mockImplementation(async (id: string) => {
      sentChips = store.state.sessions[id].composer.chips.map((held) => held.id);
      store.state.sessions[id].messages.push({ role: "user", content: raw("which packs?") });
      return { state: "done", saved: "server" } as never;
    });
    await type(textarea(), "which packs?");
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(send).toHaveBeenCalledWith(sid);
    expect(sentChips).toEqual(["starter-pack-digest"]);
    expect(wrapper.emitted("send-chips-withdrawn")).toBeUndefined();
  });

  it("takes the send chips back out of the draft when the send is refused", async () => {
    const chip = {
      id: "starter-pack-digest",
      kind: "pasted_text" as const,
      label: raw("Starter packs for your data"),
      data: "Starter packs for your data: Kubernetes",
      sizeBytes: 40,
      provenance: "attach" as const,
      sent: "serialized" as const,
    };
    const { wrapper, store, send, textarea, sid } = setup({ sendChips: [chip] });
    send.mockResolvedValue({ state: "refused" } as never);
    await type(textarea(), "which packs?");
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(store.state.sessions[sid].composer.chips).toEqual([]);
    expect(store.state.sessions[sid].composer.text).toBe("which packs?");
    expect(wrapper.emitted("send-chips-withdrawn")).toEqual([[sid]]);
  });

  it("ignores Enter while an IME composes, and Shift+Enter is a newline (CT-09 AC 1, 3)", async () => {
    const { send, textarea } = setup();
    await type(textarea(), "にほん");
    await textarea().trigger("keydown", { key: "Enter", isComposing: true });
    await textarea().trigger("keydown", { key: "Enter", keyCode: 229 });
    await textarea().trigger("keydown", { key: "Enter", shiftKey: true });
    expect(send).not.toHaveBeenCalled();
    await textarea().trigger("keydown", { key: "Enter" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("queues each Enter while answering as a numbered row, Edit and Remove on each (CT-09 AC 4, F1 AC 1)", async () => {
    const { wrapper, send, store, sid, textarea, status } = setup();
    store.state.sessions[sid].turn = { state: "responding" } as never;
    await type(textarea(), "next");
    expect(wrapper.get('[data-notice="answering"]').attributes("title")).toBe(
      "Answer running · Enter queues",
    );
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(send).not.toHaveBeenCalled();
    expect(store.state.sessions[sid].composer.text).toBe("");
    expect(status()).toBe("1 queued");
    await type(textarea(), "and another");
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(status()).toBe("2 queued");
    const rows = wrapper.findAll('[data-test="assistant-composer-queue-item"]');
    expect(rows.map((row) => row.text())).toEqual(["next", "and another"]);
    expect(wrapper.get('[data-test="assistant-composer-queue-header"]').text()).toBe("Queued · 2");
    expect(wrapper.get('[data-test="assistant-composer-queue"]').attributes("aria-label")).toBe(
      "Queued · sent when this answer finishes",
    );
    expect(wrapper.find('[data-test="assistant-composer-queue-send"]').exists()).toBe(false);
    await wrapper.findAll('[data-test="assistant-composer-queue-remove"]')[0]!.trigger("click");
    expect(queuedOf(sid).map((item) => item.text)).toEqual(["and another"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("Edit with text in the field swaps it with the queued message, never joining them (B-composer-12)", async () => {
    const { wrapper, store, sid, textarea, send } = setup();
    store.state.sessions[sid].turn = { state: "responding" } as never;
    await type(textarea(), "AAA first queued");
    await textarea().trigger("keydown", { key: "Enter" });
    await type(textarea(), "BBB second");
    await flushPromises();
    await wrapper.get('[data-test="assistant-composer-queue-edit"]').trigger("click");
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("AAA first queued");
    expect(queuedOf(sid).map((item) => item.text)).toEqual(["BBB second"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("a sixth Enter leaves the text in the field and says the queue is full (D11)", async () => {
    const { wrapper, store, sid, textarea } = setup();
    store.state.sessions[sid].turn = { state: "responding" } as never;
    for (const text of ["1", "2", "3", "4", "5", "6"]) {
      await type(textarea(), text);
      await textarea().trigger("keydown", { key: "Enter" });
    }
    await flushPromises();
    expect(queuedOf(sid)).toHaveLength(5);
    expect(store.state.sessions[sid].composer.text).toBe("6");
    expect(wrapper.get('[data-notice="blocked"]').attributes("title")).toMatch(/holds 5 messages/);
  });

  it("recalls with ↑ from the first line, announces it, and ↓ brings the draft back (CT-11 AC 1)", async () => {
    localStorage.setItem(
      "o2.assistant.recall:k1",
      JSON.stringify([{ text: "older prompt", chips: [], at: 1 }]),
    );
    const { textarea, store, sid, status } = setup();
    await type(textarea(), "half a thought");
    textarea().element.setSelectionRange(0, 0);
    await textarea().trigger("keydown", { key: "ArrowUp" });
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("older prompt");
    expect(status()).toBe("Recalled prompt 1 of 1");
    await textarea().trigger("keydown", { key: "ArrowDown" });
    expect(store.state.sessions[sid].composer.text).toBe("half a thought");
  });

  it("moves the caret instead of recalling from line 2 (CT-11 AC 4)", async () => {
    localStorage.setItem(
      "o2.assistant.recall:k1",
      JSON.stringify([{ text: "older", chips: [], at: 1 }]),
    );
    const { textarea, store, sid } = setup();
    await type(textarea(), "line one\nline two");
    const end = textarea().element.value.length;
    textarea().element.setSelectionRange(end, end);
    await textarea().trigger("keydown", { key: "ArrowUp" });
    expect(store.state.sessions[sid].composer.text).toBe("line one\nline two");
  });

  it("focuses the last removable chip on Backspace in an empty textbox, removing nothing (CT-08 AC 5)", async () => {
    const { textarea, host } = setup();
    await textarea().trigger("keydown", { key: "Backspace" });
    expect(document.activeElement).toBe(
      host.querySelector('[data-test="assistant-context-chip-button"]'),
    );
  });

  it("types an @ at the caret from the + menu's Add to context, and opens the mention menu", async () => {
    const { wrapper, textarea } = setup();
    await type(textarea(), "look at");
    wrapper.findComponent(AssistantComposerPlusMenu).vm.$emit("select", "context");
    await flushPromises();
    expect(textarea().element.value).toBe("look at @");
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
  });

  it("opens the mention menu only at a word boundary (CT-05 AC 1, 7)", async () => {
    const { textarea } = setup();
    await type(textarea(), "ops@acme.com");
    expect(textarea().attributes("aria-controls")).toBeUndefined();
    textarea().element.focus();
    await type(textarea(), "look at @che");
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    expect(textarea().attributes("aria-expanded")).toBeUndefined();
    expect(document.activeElement).toBe(textarea().element);
    await textarea().trigger("keydown", { key: "Escape" });
    expect(textarea().attributes("aria-controls")).toBeUndefined();
    expect(textarea().element.value).toBe("look at @che");
  });

  it("keeps the menu open across a space while the words match, and a pick replaces every word", async () => {
    seedMentionGroups(["checkout-api"]);
    const { wrapper, textarea, store, sid } = setup();
    textarea().element.focus();
    await type(textarea(), "why @checkout ap");
    await settleMention();
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    expect(wrapper.findComponent({ name: "AssistantMentionMenu" }).props("query")).toBe(
      "checkout ap",
    );
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("why @checkout-api ");
    expect(store.state.sessions[sid].composer.chips.map((c: ContextChip) => c.label)).toEqual([
      "checkout-api",
    ]);
  });

  it("closes once the words match nothing, stays shut as they grow, and Enter sends them", async () => {
    seedMentionGroups();
    const { textarea, send } = setup();
    textarea().element.focus();
    await type(textarea(), "why @checkout is");
    await settleMention();
    expect(textarea().attributes("aria-controls")).toBeUndefined();
    await type(textarea(), "why @checkout is down");
    await settleMention();
    expect(textarea().attributes("aria-controls")).toBeUndefined();
    await type(textarea(), "why @checkout ");
    await settleMention();
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    await type(textarea(), "why @checkout is down");
    await settleMention();
    expect(textarea().attributes("aria-controls")).toBeUndefined();
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends a sentence typed after an @ while its search still answers, instead of swallowing Enter", async () => {
    seedMentionGroups();
    mentionCatalog.pending = true;
    const { textarea, send } = setup();
    textarea().element.focus();
    await type(textarea(), "@checkout why is it slow");
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps the menu shut after Escape while the words after the @ grow", async () => {
    seedMentionGroups();
    const { textarea } = setup();
    textarea().element.focus();
    await type(textarea(), "@foo");
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    await textarea().trigger("keydown", { key: "Escape" });
    await type(textarea(), "@foo bar baz");
    expect(textarea().attributes("aria-controls")).toBeUndefined();
  });

  it("forgets words that matched nothing once they are sent, so the same words later open the menu", async () => {
    seedMentionGroups();
    const { textarea, store, sid } = setup();
    textarea().element.focus();
    await type(textarea(), "why @checkout is");
    await settleMention();
    expect(textarea().attributes("aria-controls")).toBeUndefined();
    store.state.sessions[sid].composer.text = "";
    await type(textarea(), "");
    seedMentionGroups(["checkout-issues"]);
    await type(textarea(), "why @checkout is");
    await settleMention();
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
  });

  it("moves to the first and last option on Home and End, keeping the menu open", async () => {
    seedMentionGroups(["checkout", "payments", "search"]);
    const { textarea } = setup();
    textarea().element.focus();
    await type(textarea(), "@");
    await settleMention();
    const first = textarea().attributes("aria-activedescendant");
    expect(first).toBeTruthy();
    await textarea().trigger("keydown", { key: "End" });
    await flushPromises();
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    const last = textarea().attributes("aria-activedescendant");
    expect(last).toBeTruthy();
    expect(last).not.toBe(first);
    await textarea().trigger("keydown", { key: "Home" });
    await flushPromises();
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    expect(textarea().attributes("aria-activedescendant")).toBe(first);
  });

  it("never sends a message that is only @", async () => {
    const { wrapper, textarea, send } = setup();
    textarea().element.focus();
    await type(textarea(), " @ ");
    await textarea().trigger("keydown", { key: "Escape" });
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-disabled")).toBe("true");
    await textarea().trigger("keydown", { key: "Enter" });
    await wrapper.get('[data-test="assistant-send"]').trigger("click");
    await flushPromises();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("inline mention tokens", () => {
  const field = (textarea: ReturnType<ReturnType<typeof setup>["textarea"]>) =>
    textarea.element as HTMLTextAreaElement;

  async function picked(text = "what is on @che") {
    seedMentionGroups();
    const ctx = setup();
    field(ctx.textarea()).focus();
    await type(ctx.textarea(), text);
    await settleMention();
    await ctx.textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    return ctx;
  }

  // jsdom runs no default key action, so the browser's delete of the selection is done here.
  async function nativeDelete(textarea: ReturnType<ReturnType<typeof setup>["textarea"]>) {
    field(textarea).setRangeText("");
    await textarea.trigger("input");
    await flushPromises();
  }

  it("puts `@label ` where the query was, stages the chip and lands the caret after the space", async () => {
    const { textarea, store, sid, wrapper } = await picked();
    expect(store.state.sessions[sid].composer.text).toBe("what is on @checkout ");
    expect(field(textarea()).selectionStart).toBe(21);
    const chips = store.state.sessions[sid].composer.chips;
    expect(chips.map((c: ContextChip) => [c.kind, c.label, c.provenance])).toEqual([
      ["stream", "checkout", "mention"],
    ]);
    expect(vi.mocked(trackAssistant)).toHaveBeenCalledWith("ai_context_changed", {
      action: "mention",
      kind: "stream",
      count: 1,
      bytes: 8,
    });
    expect(wrapper.find('[data-test="assistant-mention-menu"]').exists()).toBe(false);
  });

  it("lists this page's stream first, and keeps the pick for the Recent group of every chat", async () => {
    seedMentionGroups();
    contextRegistry.register("logs", {
      getContext: () => ({
        currentPage: "logs",
        selectedStreams: ["checkout"],
        streamType: "logs",
      }),
    });
    contextRegistry.setActive("logs");
    try {
      const { textarea, store, sid } = setup();
      await flushPromises();
      field(textarea()).focus();
      await type(textarea(), "why @");
      const first = document.body.querySelector('[role="group"]');
      expect(first?.getAttribute("data-test")).toBe("assistant-mention-group-page");
      await textarea().trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(store.state.sessions[sid].composer.text).toBe("why @checkout ");
      expect(readRecentMentions("k1").map((chip) => chip.id)).toEqual([
        "mention:stream:logs:checkout",
      ]);
    } finally {
      contextRegistry.cleanup();
      await flushPromises();
    }
  });

  it("draws the token behind its text and no strip for a mention alone", async () => {
    const { wrapper } = await picked();
    const tokens = wrapper.findAll('[data-test="assistant-mention-token"]');
    expect(tokens.map((token) => token.text())).toEqual(["@checkout"]);
    const underlay = wrapper.get('[data-test="assistant-composer-token-layer"]');
    expect(underlay.attributes("aria-hidden")).toBe("true");
    expect(underlay.text()).toBe("what is on @checkout");
    expect(wrapper.find('[data-test="assistant-composer-strip"]').exists()).toBe(false);
  });

  it("draws the text itself once a token is in it, with the kind's icon over the @", async () => {
    const { wrapper, textarea } = await picked();
    const layer = wrapper.get('[data-test="assistant-composer-token-layer"]');
    expect(layer.attributes("data-draws-text")).toBe("");
    expect(layer.classes()).toContain("text-input-text");
    expect(field(textarea()).className).toContain("text-transparent!");
    const icon = wrapper
      .findAllComponents(OIcon)
      .find((c) => c.attributes("data-test") === "assistant-mention-token-icon");
    expect(icon?.props("name")).toBe("storage");
    await type(textarea(), "what is on ");
    expect(layer.attributes("data-draws-text")).toBeUndefined();
    expect(field(textarea()).className).not.toContain("text-transparent!");
  });

  describe("the card of a token", () => {
    afterEach(() => vi.useRealTimers());

    it("keeps the tray mounted but unseen while only tokens are staged, since it draws the card", async () => {
      seedMentionGroups();
      const ctx = setup({}, true, { chips: '<div data-test="tray-stub">tray</div>' });
      expect(ctx.wrapper.find('[data-test="tray-stub"]').exists()).toBe(false);
      field(ctx.textarea()).focus();
      await type(ctx.textarea(), "what is on @che");
      await settleMention();
      await ctx.textarea().trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(ctx.wrapper.find('[data-test="assistant-composer-strip"]').exists()).toBe(false);
      const tray = ctx.wrapper.get('[data-test="tray-stub"]');
      expect(tray.element.closest(".hidden")).not.toBeNull();
    });

    it("still opens a token's card while a notice holds the strip and only tokens are staged", async () => {
      fake.current = fakeAssistant();
      const store = fake.current.store;
      const sid = store.createSession({
        origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      });
      const wrapper = mount(AssistantComposer, {
        props: { sid },
        slots: { chips: () => h(AssistantContextTray, { sid }) },
        global: { plugins: [fakeRouter(), fakeVuex()] },
        attachTo: document.body,
      });
      mounted.push(wrapper);
      store.state.sessions[sid].messages.push(
        { role: "user", content: raw("why on @checkout?") },
        { role: "assistant", content: raw("Because") },
      );
      const token: ContextChip = {
        id: "mention-checkout",
        kind: "stream",
        label: raw("checkout"),
        sizeBytes: 8,
        provenance: "mention",
        sent: "whitelist",
        tokenAt: 7,
      };
      store.startEdit(sid, { text: "why on @checkout?", chips: [token], images: [], from: 1 });
      await flushPromises();
      expect(wrapper.get(NOTICE).attributes("data-notice")).toBe("edit");
      expect(wrapper.findAllComponents(AssistantContextTray)).toHaveLength(1);
      const anchor = wrapper.get(
        '[data-test="assistant-composer-token-layer"] [data-mention-chip]',
      );
      composerUi(sid).tokenCard = { chipId: token.id, anchor: anchor.element };
      await flushPromises();
      expect(document.body.querySelector('[data-test="assistant-chip-popover"]')).not.toBeNull();
    });

    it("opens while the pointer is on the token, and closes a moment after it leaves", async () => {
      const { wrapper, textarea, store, sid } = await picked();
      vi.useFakeTimers();
      const token = wrapper.get('[data-test="assistant-composer-token-layer"] [data-mention-chip]');
      vi.spyOn(token.element, "getClientRects").mockReturnValue([
        { left: 10, right: 80, top: 0, bottom: 20 },
      ] as unknown as DOMRectList);
      field(textarea()).dispatchEvent(new MouseEvent("pointermove", { clientX: 20, clientY: 10 }));
      const chipId = store.state.sessions[sid].composer.chips[0].id;
      expect(composerUi(sid).tokenCard).toEqual({ chipId, anchor: token.element });
      field(textarea()).dispatchEvent(new MouseEvent("pointerleave"));
      expect(composerUi(sid).tokenCard).not.toBeNull();
      vi.advanceTimersByTime(300);
      expect(composerUi(sid).tokenCard).toBeNull();
    });

    it("stays open while the pointer is on the card itself, and closes a moment after it leaves", async () => {
      const { wrapper, textarea, sid } = await picked();
      vi.useFakeTimers();
      const token = wrapper.get('[data-test="assistant-composer-token-layer"] [data-mention-chip]');
      vi.spyOn(token.element, "getClientRects").mockReturnValue([
        { left: 10, right: 80, top: 0, bottom: 20 },
      ] as unknown as DOMRectList);
      field(textarea()).dispatchEvent(new MouseEvent("pointermove", { clientX: 20, clientY: 10 }));
      composerUi(sid).tokenCardHovered = true;
      await nextTick();
      field(textarea()).dispatchEvent(new MouseEvent("pointerleave"));
      vi.advanceTimersByTime(300);
      expect(composerUi(sid).tokenCard).not.toBeNull();
      composerUi(sid).tokenCardHovered = false;
      await nextTick();
      vi.advanceTimersByTime(300);
      expect(composerUi(sid).tokenCard).toBeNull();
    });

    it("keeps the card on its token while text is typed before it", async () => {
      const { wrapper, textarea, sid } = await picked();
      const token = () =>
        wrapper.get('[data-test="assistant-composer-token-layer"] [data-mention-chip]').element;
      vi.spyOn(token(), "getClientRects").mockReturnValue([
        { left: 10, right: 80, top: 0, bottom: 20 },
      ] as unknown as DOMRectList);
      field(textarea()).dispatchEvent(new MouseEvent("pointermove", { clientX: 20, clientY: 10 }));
      expect(composerUi(sid).tokenCard?.anchor).toBe(token());
      field(textarea()).setRangeText("so ", 0, 0, "end");
      await textarea().trigger("input");
      await flushPromises();
      expect(field(textarea()).value).toBe("so what is on @checkout ");
      expect(composerUi(sid).tokenCard?.anchor).toBe(token());
      expect(composerUi(sid).tokenCard?.anchor.isConnected).toBe(true);
    });

    it("opens with the caret on the token, and closes when the caret moves off it", async () => {
      const { textarea, store, sid } = await picked();
      vi.useFakeTimers();
      field(textarea()).setSelectionRange(15, 15);
      document.dispatchEvent(new Event("selectionchange"));
      expect(composerUi(sid).tokenCard?.chipId).toBe(
        store.state.sessions[sid].composer.chips[0].id,
      );
      field(textarea()).setSelectionRange(21, 21);
      document.dispatchEvent(new Event("selectionchange"));
      vi.advanceTimersByTime(300);
      expect(composerUi(sid).tokenCard).toBeNull();
    });
  });

  it("keeps the next token and its chip when Remove on a token's card takes the one before it", async () => {
    fake.current = fakeAssistant();
    const store = fake.current.store;
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    const wrapper = mount(AssistantComposer, {
      props: { sid },
      slots: { chips: () => h(AssistantContextTray, { sid }) },
      global: { plugins: [fakeRouter(), fakeVuex()] },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    const named = (id: string, tokenAt: number): ContextChip => ({
      id,
      kind: "panel",
      label: raw(id),
      sizeBytes: id.length,
      provenance: "mention",
      sent: "whitelist",
      tokenAt,
    });
    store.addChip(sid, named("alpha", 0));
    store.addChip(sid, named("beta", 7));
    store.setDraft(sid, { text: "@alpha @beta now" });
    await flushPromises();
    const alpha = wrapper.get(
      '[data-test="assistant-composer-token-layer"] [data-mention-chip="alpha"]',
    );
    composerUi(sid).tokenCard = { chipId: "alpha", anchor: alpha.element };
    await flushPromises();
    document.body.querySelector<HTMLElement>('[data-test="assistant-chip-remove"]')!.click();
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("@beta now");
    const chips = store.state.sessions[sid].composer.chips;
    expect(chips.map((c: ContextChip) => [c.id, c.tokenAt])).toEqual([["beta", 0]]);
    const tokens = wrapper.findAll('[data-test="assistant-mention-token"]');
    expect(tokens.map((token) => token.text())).toEqual(["@beta"]);
  });

  it("keeps an edited message's token when Edit swaps in the same mention at the same place", async () => {
    const { store, sid } = await picked();
    store.state.sessions[sid].messages.push(
      { role: "user", content: raw("what is on @checkout?") },
      { role: "assistant", content: raw("Because") },
    );
    const owned: ContextChip = {
      id: "mention-owned",
      kind: "stream",
      label: raw("checkout"),
      sizeBytes: 8,
      provenance: "mention",
      sent: "whitelist",
      tokenAt: 11,
    };
    store.startEdit(sid, { text: "what is on @checkout?", chips: [owned], images: [], from: 1 });
    await flushPromises();
    const composer = store.state.sessions[sid].composer;
    expect(composer.text).toBe("what is on @checkout?");
    expect(composer.chips.map((chip: ContextChip) => chip.id)).toEqual(["mention-owned"]);
  });

  it("takes a token out of the text when its chip is removed outside the text", async () => {
    const { store, sid, textarea } = await picked();
    await type(textarea(), "what is on @checkout now");
    store.removeChip(sid, store.state.sessions[sid].composer.chips[0].id);
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("what is on now");
  });

  it("scrolls the token layer with the field past the row cap", async () => {
    const { wrapper, textarea } = await picked();
    const layer = wrapper.get('[data-test="assistant-composer-token-layer"]').element;
    let layerTop = 0;
    Object.defineProperty(layer, "scrollTop", {
      get: () => layerTop,
      set: (value: number) => {
        layerTop = value;
      },
    });
    Object.defineProperty(field(textarea()), "scrollTop", { get: () => 48 });
    field(textarea()).dispatchEvent(new Event("scroll"));
    expect(layerTop).toBe(48);
  });

  it("removes the whole token, the space the pick put after it and its chip on Backspace", async () => {
    const { textarea, store, sid, status } = await picked();
    field(textarea()).setSelectionRange(20, 20);
    await textarea().trigger("keydown", { key: "Backspace" });
    expect([field(textarea()).selectionStart, field(textarea()).selectionEnd]).toEqual([11, 21]);
    await nativeDelete(textarea());
    expect(store.state.sessions[sid].composer.text).toBe("what is on ");
    expect(store.state.sessions[sid].composer.chips).toEqual([]);
    expect(status()).toBe("checkout removed from context");
  });

  it("removes the whole token on Delete right before it", async () => {
    const { textarea, store, sid } = await picked("@che");
    field(textarea()).setSelectionRange(0, 0);
    await textarea().trigger("keydown", { key: "Delete" });
    expect([field(textarea()).selectionStart, field(textarea()).selectionEnd]).toEqual([0, 10]);
    await nativeDelete(textarea());
    expect(store.state.sessions[sid].composer.text).toBe("");
    expect(store.state.sessions[sid].composer.chips).toEqual([]);
  });

  // jsdom has no undo stack, so the browser's own edit is played as the input event it fires.
  async function nativeEdit(
    textarea: ReturnType<ReturnType<typeof setup>["textarea"]>,
    value: string,
    inputType: "historyUndo" | "insertText",
  ) {
    field(textarea).value = value;
    field(textarea).setSelectionRange(value.length, value.length);
    field(textarea).dispatchEvent(new InputEvent("input", { inputType, bubbles: true }));
    await flushPromises();
  }

  async function deletedToken() {
    const ctx = await picked();
    field(ctx.textarea()).setSelectionRange(20, 20);
    await ctx.textarea().trigger("keydown", { key: "Backspace" });
    await nativeDelete(ctx.textarea());
    expect(ctx.store.state.sessions[ctx.sid].composer.chips).toEqual([]);
    return ctx;
  }

  it("stages the chip again when an undo brings its deleted token back", async () => {
    const { textarea, store, sid, status, wrapper } = await deletedToken();
    await nativeEdit(textarea(), "what is on @checkout ", "historyUndo");
    const chips = store.state.sessions[sid].composer.chips;
    expect(chips.map((c: ContextChip) => [c.label, c.tokenAt])).toEqual([["checkout", 11]]);
    expect(status()).toBe("checkout added to context");
    expect(wrapper.findAll('[data-test="assistant-mention-token"]')).toHaveLength(1);
  });

  it("never stages a deleted token's chip again when the same text is typed back", async () => {
    const { textarea, store, sid, status } = await deletedToken();
    await nativeEdit(textarea(), "what is on @checkout ", "insertText");
    expect(store.state.sessions[sid].composer.chips).toEqual([]);
    expect(status()).toBe("checkout removed from context");
  });

  it("forgets a deleted token once the field takes its text from elsewhere, as a send does", async () => {
    const { textarea, store, sid } = await deletedToken();
    store.setDraft(sid, { text: "" });
    await flushPromises();
    await nativeEdit(textarea(), "what is on @checkout ", "historyUndo");
    expect(store.state.sessions[sid].composer.chips).toEqual([]);
  });

  it("deletes one character of an open query that spells a staged label", async () => {
    const { textarea } = await picked();
    await type(textarea(), "what is on @checkout and @checkout");
    field(textarea()).setSelectionRange(34, 34);
    await textarea().trigger("keydown", { key: "Backspace" });
    expect([field(textarea()).selectionStart, field(textarea()).selectionEnd]).toEqual([34, 34]);
  });

  it("removes the chip whose token was deleted when two chips share a label", async () => {
    const { textarea, store, sid } = setup();
    const named = (id: string, kind: ContextChip["kind"], tokenAt: number): ContextChip => ({
      id,
      kind,
      label: raw("default"),
      sizeBytes: 7,
      provenance: "mention",
      sent: "whitelist",
      tokenAt,
    });
    store.addChip(sid, named("logs", "stream", 0));
    store.addChip(sid, named("board", "panel", 13));
    store.setDraft(sid, { text: "@default and @default " });
    await flushPromises();
    field(textarea()).focus();
    field(textarea()).setSelectionRange(21, 21);
    await textarea().trigger("keydown", { key: "Backspace" });
    await nativeDelete(textarea());
    expect(store.state.sessions[sid].composer.text).toBe("@default and ");
    expect(store.state.sessions[sid].composer.chips.map((c: ContextChip) => c.id)).toEqual([
      "logs",
    ]);
  });

  it("leaves no token for a pick of an item a door already put in context", async () => {
    seedMentionGroups();
    const { textarea, store, sid, wrapper } = setup();
    const door: ContextChip = {
      id: "door-stream",
      kind: "stream",
      label: raw("checkout"),
      ref: {
        type: "stream",
        id: "checkout",
        org: "default",
        stream: "checkout",
        streamType: "logs",
      },
      sizeBytes: 8,
      provenance: "door",
      sent: "whitelist",
    };
    store.addChip(sid, door);
    field(textarea()).focus();
    await type(textarea(), "what is on @che");
    await settleMention();
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("what is on ");
    expect(store.state.sessions[sid].composer.chips.map((c: ContextChip) => c.id)).toEqual([
      "door-stream",
    ]);
    expect(wrapper.find('[data-test="assistant-mention-token"]').exists()).toBe(false);
  });

  it("puts Add to context's @ after a token the caret sits inside, keeping the token whole", async () => {
    const { textarea, store, sid, wrapper } = await picked();
    field(textarea()).setSelectionRange(15, 15);
    plus(wrapper, "context");
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("what is on @checkout @ ");
    expect(store.state.sessions[sid].composer.chips).toHaveLength(1);
    expect(field(textarea()).selectionStart).toBe(22);
  });

  it("unstages the chip when typing inside the token, keeping the characters as text", async () => {
    const { textarea, store, sid, wrapper } = await picked();
    await type(textarea(), "what is on @chexckout ");
    expect(store.state.sessions[sid].composer.text).toBe("what is on @chexckout ");
    expect(store.state.sessions[sid].composer.chips).toEqual([]);
    expect(wrapper.find('[data-test="assistant-mention-token"]').exists()).toBe(false);
  });

  it("keeps the menu shut while the caret sits on a picked token", async () => {
    const { textarea } = await picked();
    field(textarea()).setSelectionRange(20, 20);
    await textarea().trigger("click");
    expect(textarea().attributes("aria-controls")).toBeUndefined();
  });

  it("keeps a typed query open when it spells a staged label, so a namesake can be picked", async () => {
    const { textarea, wrapper } = await picked();
    await type(textarea(), "what is on @checkout and @");
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    await type(textarea(), "what is on @checkout and @checkout");
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    expect(wrapper.findComponent({ name: "AssistantMentionMenu" }).props("query")).toBe("checkout");
  });

  it("never unstages a starter's chip when its label is typed and then edited", async () => {
    const { textarea, store, sid, wrapper, status } = setup();
    store.addChip(sid, {
      id: "starter-stream-checkout",
      kind: "stream",
      label: raw("checkout"),
      sizeBytes: 8,
      provenance: "mention",
      sent: "whitelist",
    });
    field(textarea()).focus();
    await type(textarea(), "look at @checkout");
    expect(wrapper.find('[data-test="assistant-mention-token"]').exists()).toBe(false);
    await type(textarea(), "look at @checkout_");
    await type(textarea(), "look at @check");
    expect(store.state.sessions[sid].composer.chips.map((c: ContextChip) => c.id)).toEqual([
      "starter-stream-checkout",
    ]);
    expect(status()).not.toBe("checkout removed from context");
  });

  describe("a pick over a query that spells a staged label", () => {
    // A chip staged without a token of its own, as a Home starter's stream is.
    const tokenless = (label: string): ContextChip => ({
      id: `starter-${label}`,
      kind: "panel",
      label: raw(label),
      sizeBytes: label.length,
      provenance: "mention",
      sent: "whitelist",
    });
    const labels = (chips: ContextChip[]) => chips.map((chip) => String(chip.label));

    it("keeps that chip when the picked label only shares the query's prefix", async () => {
      seedMentionGroups(["checkout_v2"]);
      const { textarea, store, sid, status } = setup();
      store.addChip(sid, tokenless("checkout"));
      field(textarea()).focus();
      await type(textarea(), "look at @");
      await type(textarea(), "look at @checkout");
      await settleMention();
      await textarea().trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(store.state.sessions[sid].composer.text).toBe("look at @checkout_v2 ");
      expect(labels(store.state.sessions[sid].composer.chips)).toEqual(["checkout", "checkout_v2"]);
      expect(status()).toBe("checkout_v2 added to context");
    });

    it("keeps that chip when an agent pick takes the query out", async () => {
      seedMentionGroups();
      fake.current = fakeAssistant("available", {
        agents: [
          { id: "o2-ai", pickable: true, available: true },
          { id: "sre", pickable: true, available: true },
        ],
      });
      const store = fake.current.store;
      const sid = store.createSession({
        origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      });
      store.addChip(sid, tokenless("sre"));
      const wrapper = mount(AssistantComposer, {
        props: { sid },
        global: { plugins: [fakeRouter(), fakeVuex()] },
        attachTo: document.body,
      });
      mounted.push(wrapper);
      const textarea = wrapper.get<HTMLTextAreaElement>('[data-test="assistant-composer-field"]');
      textarea.element.focus();
      await type(textarea, "why @");
      await type(textarea, "why @sre");
      await textarea.trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(store.state.sessions[sid].agentId).toBe("sre");
      expect(store.state.sessions[sid].composer.text).toBe("why ");
      expect(labels(store.state.sessions[sid].composer.chips)).toEqual(["sre"]);
    });
  });

  it("judges an IME composition only at its end, never on an interim string", async () => {
    const { textarea, store, sid } = await picked();
    await textarea().trigger("compositionstart");
    await type(textarea(), "what is on @che");
    expect(store.state.sessions[sid].composer.chips).toHaveLength(1);
    await type(textarea(), "what is on @checkout ");
    await textarea().trigger("compositionend");
    expect(store.state.sessions[sid].composer.chips).toHaveLength(1);
    await textarea().trigger("compositionstart");
    await type(textarea(), "what is on 結帳 ");
    expect(store.state.sessions[sid].composer.chips).toHaveLength(1);
    await textarea().trigger("compositionend");
    expect(store.state.sessions[sid].composer.chips).toEqual([]);
  });

  it("keeps the chip when an IME composition started inside its token is cancelled", async () => {
    const { textarea, store, sid } = await picked();
    field(textarea()).setSelectionRange(15, 15);
    await textarea().trigger("compositionstart");
    await type(textarea(), "what is on @che結ckout ");
    await type(textarea(), "what is on @checkout ");
    field(textarea()).setSelectionRange(15, 15);
    await textarea().trigger("compositionend");
    const chips = store.state.sessions[sid].composer.chips;
    expect(chips.map((c: ContextChip) => [c.label, c.tokenAt])).toEqual([["checkout", 11]]);
  });

  it("sends the text with its token as typed, and the chip as context", async () => {
    const { textarea, store, sid, send } = await picked();
    await type(textarea(), "what is on @checkout now?");
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.state.sessions[sid].composer.text).toBe("what is on @checkout now?");
    expect(store.state.sessions[sid].composer.chips).toHaveLength(1);
  });
});

describe("agent mention in a floating chat (MULTI-AGENT-02)", () => {
  it("changes the chat it was typed in, leaving the active sidebar chat alone", async () => {
    seedMentionGroups();
    fake.current = fakeAssistant("available", {
      agents: [
        { id: "o2-ai", pickable: true, available: true },
        { id: "sre", pickable: true, available: true },
      ],
    });
    const store = fake.current.store;
    const sidebar = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    const floating = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "window" },
      detached: true,
    });
    store.floatChat(floating, { focus: "none" });
    expect(store.state.shell.activeSid).toBe(sidebar);
    const wrapper = mount(AssistantComposer, {
      props: { sid: floating },
      global: { plugins: [fakeRouter(), fakeVuex()] },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    const field = wrapper.get<HTMLTextAreaElement>('[data-test="assistant-composer-field"]');
    field.element.focus();
    await type(field, "why @sre");
    await field.trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(store.state.sessions[floating].agentId).toBe("sre");
    expect(store.state.sessions[sidebar].agentId).toBeUndefined();
  });
});

describe("prefill (IW-06, `70` §5)", () => {
  it("asks Replace · Append · Cancel over a long draft, and Cancel keeps it", async () => {
    const { wrapper, textarea, store, sid } = setup();
    const long = "x".repeat(PREFILL_CHOICE_CHARS + 1);
    await type(textarea(), long);
    (wrapper.vm as unknown as { prefill(p: { text: string; chips: ContextChip[] }): void }).prefill(
      { text: "starter", chips: [] },
    );
    await flushPromises();
    expect(wrapper.find('[data-notice="prefill"]').exists()).toBe(true);
    await wrapper.get('[data-test="assistant-composer-notice-prefillCancel"]').trigger("click");
    expect(store.state.sessions[sid].composer.text).toBe(long);
    (wrapper.vm as unknown as { prefill(p: { text: string; chips: ContextChip[] }): void }).prefill(
      { text: "starter", chips: [] },
    );
    await flushPromises();
    await wrapper.get('[data-test="assistant-composer-notice-prefillAppend"]').trigger("click");
    expect(store.state.sessions[sid].composer.text).toBe(`${long}\nstarter`);
  });

  it("cancels the prefill choice on Escape inside it, through ladder rung c (`10` §6.3)", async () => {
    const { wrapper, textarea, store, sid } = setup();
    const long = "y".repeat(PREFILL_CHOICE_CHARS + 1);
    await type(textarea(), long);
    (wrapper.vm as unknown as { prefill(p: { text: string; chips: ContextChip[] }): void }).prefill(
      { text: "starter", chips: [] },
    );
    await flushPromises();
    const replace = wrapper.get('[data-test="assistant-composer-notice-prefillReplace"]')
      .element as HTMLElement;
    const handled = runEscapeLadder(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(handled).toBe(false);
    const event = new KeyboardEvent("keydown", { key: "Escape" });
    Object.defineProperty(event, "target", { value: replace });
    expect(runEscapeLadder(event)).toBe(true);
    await flushPromises();
    expect(wrapper.find('[data-notice="prefill"]').exists()).toBe(false);
    expect(store.state.sessions[sid].composer.text).toBe(long);
    expect(document.activeElement).toBe(textarea().element);
  });
});

describe("Escape while an answer runs (rung c2)", () => {
  const escapeFrom = (target: Element) => {
    const event = new KeyboardEvent("keydown", { key: "Escape" });
    Object.defineProperty(event, "target", { value: target });
    return runEscapeLadder(event);
  };

  afterEach(() => vi.useRealTimers());

  it("warns on the first Escape and stops on the second", async () => {
    const { wrapper, store, sid, textarea } = setup();
    const stop = vi.spyOn(store, "stop").mockResolvedValue();
    store.state.sessions[sid].turn = { state: "responding" } as never;
    await flushPromises();
    expect(escapeFrom(textarea().element)).toBe(true);
    await flushPromises();
    expect(stop).not.toHaveBeenCalled();
    expect(wrapper.get('[data-notice="blocked"]').attributes("title")).toBe(
      "Press Esc again to stop",
    );
    expect(escapeFrom(textarea().element)).toBe(true);
    expect(stop).toHaveBeenCalledWith(sid);
  });

  it("forgets the first Escape after the window, so the next one only warns again", async () => {
    vi.useFakeTimers();
    const { wrapper, store, sid, textarea } = setup();
    const stop = vi.spyOn(store, "stop").mockResolvedValue();
    store.state.sessions[sid].turn = { state: "responding" } as never;
    await flushPromises();
    escapeFrom(textarea().element);
    await vi.advanceTimersByTimeAsync(ESC_STOP_WINDOW_MS);
    expect(wrapper.find('[data-notice="blocked"]').exists()).toBe(false);
    escapeFrom(textarea().element);
    expect(stop).not.toHaveBeenCalled();
  });

  it("leaves Escape to the rest of the ladder when no answer runs or the key came from elsewhere", async () => {
    const { store, sid, textarea } = setup();
    expect(escapeFrom(textarea().element)).toBe(false);
    store.state.sessions[sid].turn = { state: "responding" } as never;
    await flushPromises();
    expect(escapeFrom(document.body)).toBe(false);
  });
});

describe("drafts (CT-06)", () => {
  it("announces a restored draft once and names the images a reload dropped (AC 3)", async () => {
    fake.current = null;
    const { wrapper, store, sid, status } = setup();
    vi.spyOn(store, "takeRestoredDraft").mockReturnValueOnce({ imageCount: 2 });
    await wrapper.setProps({ sid: null });
    await wrapper.setProps({ sid });
    await flushPromises();
    expect(status()).toBe("Draft restored");
    expect(wrapper.get(NOTICE).attributes("title")).toBe("2 images weren't kept across the reload");
  });

  it("shows New chat's Draft cleared with an Undo for 10 s that restores into the new chat (AC 5)", async () => {
    const { wrapper, store, sid } = setup();
    const undo = vi.spyOn(store, "undoClear");
    noteDraftCleared(sid, { token: "t1", at: Date.now() });
    await flushPromises();
    expect(wrapper.get('[data-notice="cleared"]').attributes("title")).toContain("Draft cleared");
    await wrapper.get('[data-test="assistant-composer-notice-undo"]').trigger("click");
    expect(undo).toHaveBeenCalledWith(sid, "t1");
    expect(composerUi(sid).cleared).toBeNull();
    expect(trackAssistant).toHaveBeenCalledWith("ai_composer_cleared", {
      reason: "new_chat",
      undone: true,
    });
  });

  it("clears the old org's draft on an org switch, without an Undo (AC 6, D21)", async () => {
    const { wrapper, store, sid, textarea } = setup();
    await type(textarea(), "org A draft");
    store.setIdentity({ userOrgKey: "k2", org: "other" });
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("");
    expect(wrapper.get('[data-notice="cleared"]').attributes("title")).toBe(
      "Draft from default cleared",
    );
    expect(wrapper.find('[data-test="assistant-composer-undo"]').exists()).toBe(false);
    expect(textarea().element.value).toBe("");
  });
});

describe("images (CT-10)", () => {
  const png = (name: string, size = 10) =>
    new File([new Uint8Array(size)], name, { type: "image/png" });

  it("names pasted shots uniquely (AC 1)", async () => {
    const { textarea, store, sid } = setup();
    for (let i = 0; i < 2; i++) {
      await textarea().trigger("paste", {
        clipboardData: { files: [png("image.png")], getData: () => "" },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await flushPromises();
    const names = store.state.sessions[sid].composer.images.map(
      (i: { filename: string }) => i.filename,
    );
    expect(names).toEqual(["pasted-image-1.png", "pasted-image-2.png"]);
  });

  it("states the type cap where the control is, never as a toast (AC 5)", async () => {
    const { textarea, sid } = setup();
    const gif = new File([new Uint8Array(4)], "a.gif", { type: "image/gif" });
    await textarea().trigger("paste", { clipboardData: { files: [gif], getData: () => "" } });
    await flushPromises();
    expect(composerUi(sid).cap?.text).toBe("Only PNG and JPEG images can be attached");
    expect(trackAssistant).toHaveBeenCalledWith("ai_composer_cap_hit", { cap: "type" });
  });
});

describe("boards 04–06: inert field, error row, Stop and Send (S3, S4, S6, S7)", () => {
  class FakeObserver {
    static last: FakeObserver | null = null;
    readonly targets: Element[] = [];
    constructor(private readonly changed: IntersectionObserverCallback) {
      FakeObserver.last = this;
    }
    observe = (target: Element) => void this.targets.push(target);
    disconnect = () => undefined;
    fire(shown: boolean): void {
      this.changed(
        this.targets.map((target) => ({ target, isIntersecting: shown })) as never,
        this as never,
      );
    }
  }

  const PICKABLE = [
    { id: "o2-ai", pickable: true, available: true },
    { id: "sre", pickable: true, available: true },
  ];

  function withCard(host: HTMLElement): void {
    const card = document.createElement("div");
    card.setAttribute("data-test", "assistant-approval-card");
    host.prepend(card);
  }

  afterEach(() => {
    FakeObserver.last = null;
    vi.unstubAllGlobals();
  });

  it("says Decide above to continue in the strip with the pause glyph, for an approval and for consent", async () => {
    const { wrapper, store, sid } = setup();
    const inert = () => wrapper.find('[data-notice="inert"]');
    expect(inert().exists()).toBe(false);
    store.state.sessions[sid].pendingApproval = { id: "c1" } as PendingApproval;
    await flushPromises();
    expect(inert().findComponent(OIcon).props("name")).toBe("pause");
    expect(inert().attributes("title")).toBe("Decide above to continue");
    store.state.sessions[sid].pendingApproval = null;
    store.state.sessions[sid].turn = { state: "awaiting_consent" };
    await flushPromises();
    expect(inert().exists()).toBe(true);
    store.state.sessions[sid].turn = { state: "idle" };
    await flushPromises();
    expect(inert().exists()).toBe(false);
  });

  it("reads Answer above to continue under a question card, and says it on Enter", async () => {
    const { wrapper, store, sid, textarea, status } = setup();
    store.state.sessions[sid].pendingApproval = { id: "q1", kind: "question" } as PendingApproval;
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-composer"]').attributes("data-state")).toBe("inert");
    expect(wrapper.get('[data-notice="inert"]').attributes("title")).toBe(
      "Answer above to continue",
    );
    await textarea().trigger("keydown", { key: "Enter" });
    expect(status()).toBe("Answer above to continue");
  });

  it("offers Go to request only while the card is out of view, and it focuses the card", async () => {
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    const { wrapper, store, sid, host } = setup();
    withCard(host);
    store.state.sessions[sid].pendingApproval = { id: "c1" } as PendingApproval;
    await flushPromises();
    const goTo = () => wrapper.find('[data-test="assistant-composer-notice-goToRequest"]');
    expect(FakeObserver.last?.targets).toHaveLength(1);
    FakeObserver.last!.fire(true);
    await flushPromises();
    expect(goTo().exists()).toBe(false);
    FakeObserver.last!.fire(false);
    await flushPromises();
    expect(goTo().text()).toBe("Go to request");
    expect(goTo().classes()).toEqual(
      expect.arrayContaining(["max-md:min-h-11!", "pointer-coarse:min-h-11!"]),
    );
    const focusCard = vi.fn(() => true);
    const off = registerAssistantFocusTarget("card", focusCard);
    await goTo().trigger("click");
    off();
    expect(focusCard).toHaveBeenCalledTimes(1);
  });

  it("shows a refusal as one strip line, never a banner, with the full sentence in title=", async () => {
    const { wrapper, store, sid } = setup();
    store.setDraft(sid, { text: "why?" });
    store.state.sessions[sid].turn = { state: "refused", error: { code: "unreachable" } } as never;
    store.state.sessions[sid].turnMeta.endedAt = Date.now();
    await flushPromises();
    const row = wrapper.get(NOTICE);
    expect(row.findComponent(OIcon).props("name")).toBe("warning");
    expect(row.classes().join(" ")).not.toMatch(/bg-|border/);
    expect(row.text().length).toBeGreaterThan(0);
    expect(wrapper.findAllComponents(OBanner)).toHaveLength(0);
  });

  it("makes Stop and Send the 28 px square of every bar control", async () => {
    const { wrapper, store, sid } = setup();
    expect(wrapper.get('[data-test="assistant-send"]').attributes("data-size")).toBe("sm");
    store.state.sessions[sid].turn = { state: "connecting" } as never;
    await flushPromises();
    const stop = wrapper.get('[data-test="assistant-stop"]');
    expect(stop.attributes("data-size")).toBe("sm");
    expect(stop.classes()).toEqual(expect.arrayContaining(["h-7", "w-7", "rounded-default"]));
    expect(stop.classes()).not.toContain("rounded-full");
    expect(wrapper.find('[data-test="assistant-send"]').exists()).toBe(false);
    expect(stop.element.parentElement!.getAttribute("data-test")).toBe(
      "assistant-composer-bar-right",
    );
  });

  it("keeps Send one square icon and names the agent, a reply or an answer in its label", async () => {
    const { wrapper, store, sid } = setup();
    fake.current.capability.value = { ...fake.current.capability.value, agents: PICKABLE };
    await flushPromises();
    const send = () => wrapper.get('[data-test="assistant-send"]');
    expect(send().attributes("aria-label")).toBe("Send message");
    expect(send().classes()).toEqual(expect.arrayContaining(["h-7", "rounded-default"]));
    expect(send().classes()).not.toContain("rounded-full");
    store.state.sessions[sid].nextAgentId = "sre";
    await flushPromises();
    expect(send().attributes("aria-label")).toBe(`Send to ${brandNames.autoInvestigate}`);
    expect(wrapper.get('[data-test="assistant-agent-picker"]').text()).toBe(
      `${brandNames.autoInvestigate}`,
    );
    store.state.sessions[sid].nextAgentId = null as never;
    store.state.sessions[sid].pendingApproval = { id: "c1" } as PendingApproval;
    store.startReply(sid, "c1");
    await flushPromises();
    expect(send().attributes("aria-label")).toBe("Send reply");
    store.state.sessions[sid].pendingApproval = { id: "c1", kind: "question" } as PendingApproval;
    await flushPromises();
    expect(send().attributes("aria-label")).toBe("Send answer");
  });
});

describe("one frame, the + menu and long pastes (D4 §3.1, §3.6, §3.9)", () => {
  const long = Array.from({ length: 25 }, (_, i) => `line ${i}`).join("\n");
  const paste = (textarea: ReturnType<ReturnType<typeof setup>["textarea"]>, text: string) =>
    textarea.trigger("paste", { clipboardData: { files: [], getData: () => text } });

  it("holds the text and the controls inside the one bordered frame", () => {
    const { wrapper, textarea } = setup();
    const frame = textarea().element.closest(".border")!;
    expect(frame.className).toContain("border");
    expect(frame.querySelector('[data-test="assistant-composer-bar"]')).not.toBeNull();
    expect(frame.querySelector('[data-test="assistant-composer-plus"]')).not.toBeNull();
    expect(frame.querySelector('[data-test="assistant-send"]')).not.toBeNull();
    expect(wrapper.find('[data-test="assistant-composer-hints"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-add-context"]').exists()).toBe(false);
  });

  it("opens the file picker from the + menu's Photo", async () => {
    const { wrapper } = setup();
    expect(wrapper.get('[data-test="assistant-composer-plus"]').attributes("aria-label")).toBe(
      "Add to message",
    );
    const click = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    plus(wrapper, "attach");
    expect(click).toHaveBeenCalledTimes(1);
    expect((click.mock.contexts[0] as HTMLInputElement).type).toBe("file");
    click.mockRestore();
  });

  it("keeps the agent on the right as quiet text and a chevron, with no box and no auto-open switch", async () => {
    const { wrapper } = setup();
    const picker = wrapper.get('[data-test="assistant-agent-pill"]');
    expect(picker.text()).toBe(`${brandNames.autobot}`);
    expect(picker.classes()).toContain("text-text-secondary");
    expect(picker.classes().some((name) => /^(border|bg-surface)/.test(name))).toBe(false);
    expect(wrapper.find('[data-test="assistant-composer-auto-navigation"]').exists()).toBe(false);
    expect(
      wrapper.get('[data-test="assistant-composer-bar-right"]').element.contains(picker.element),
    ).toBe(true);
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-label")).toBe(
      "Send message",
    );
  });

  it("turns a long paste into a Pasted text chip and offers it back as text until the next edit", async () => {
    const { wrapper, textarea, store, sid } = setup();
    await type(textarea(), "see ");
    textarea().element.setSelectionRange(4, 4);
    await paste(textarea(), long);
    await flushPromises();
    const chips = () => store.state.sessions[sid].composer.chips as ContextChip[];
    expect(chips().map((chip) => [chip.kind, chip.label, chip.data])).toEqual([
      ["pasted_text", "Pasted text · 25 lines", long],
    ]);
    expect(store.state.sessions[sid].composer.text).toBe("see ");
    expect(wrapper.get(NOTICE).attributes("title")).toBe("Long paste attached as text.");
    expect(wrapper.get('[data-test="assistant-composer-notice-title"]').text()).toBe(
      "Pasted 25 lines",
    );
    await wrapper.get('[data-test="assistant-composer-notice-pasteInline"]').trigger("click");
    await flushPromises();
    expect(chips()).toEqual([]);
    expect(store.state.sessions[sid].composer.text).toBe(`see ${long}`);
    await paste(textarea(), long);
    await flushPromises();
    await type(textarea(), "edited");
    expect(wrapper.find('[data-test="assistant-composer-notice-pasteInline"]').exists()).toBe(
      false,
    );
    expect(chips()).toHaveLength(1);
  });

  it("leaves a short paste, and one over the attached-data cap, to the textbox", async () => {
    const { textarea, store, sid } = setup();
    await paste(textarea(), "a\nb\nc");
    await paste(textarea(), "x".repeat(40 * 1024));
    await flushPromises();
    expect(store.state.sessions[sid].composer.chips).toEqual([]);
    expect(trackAssistant).toHaveBeenCalledWith("ai_composer_cap_hit", { cap: "bytes" });
  });

  it("keeps the pasted text chip in the stored draft (D4 §3.11)", async () => {
    vi.useFakeTimers();
    const { textarea, store, sid } = setup();
    await paste(textarea(), long);
    await vi.advanceTimersByTimeAsync(1_000);
    const stored = store.drafts.read(store.state.userOrgKey, sid);
    expect(stored?.chips.map((chip: ContextChip) => [chip.kind, chip.data])).toEqual([
      ["pasted_text", long],
    ]);
    vi.useRealTimers();
  });
});

describe("focusInput", () => {
  it("puts the caret at the end (CT-08 AC 9)", async () => {
    const { wrapper, textarea } = setup();
    await type(textarea(), "hello");
    (wrapper.vm as unknown as { focusInput(caret?: "end" | number): void }).focusInput("end");
    expect(document.activeElement).toBe(textarea().element);
    expect(textarea().element.selectionStart).toBe(5);
  });

  it("starts a chat on the first keystroke when there is none, never on mount", async () => {
    const { store, textarea } = setup({}, false);
    expect(Object.keys(store.state.sessions)).toEqual([]);
    await type(textarea(), "h");
    expect(
      Object.values(store.state.sessions).map(
        (s: { composer: { text: string } }) => s.composer.text,
      ),
    ).toEqual(["h"]);
  });
});

describe("round 2 (U7–U9, U12, U16, U18–U19, F5, F8)", () => {
  it("is the credits-out composer: strip notice, Send held, draft kept, image and mic on (K7)", async () => {
    const { wrapper, store, sid, textarea, send, status } = setup();
    store.setDraft(sid, { text: "Which checkout pods restarted?" });
    store.state.capability.creditMode = "exhausted";
    await flushPromises();
    const notice = () => wrapper.get('[data-notice="credits"]');
    expect(wrapper.get('[data-test="assistant-composer-notice-title"]').text()).toBe(
      "AI credits used up",
    );
    expect(notice().attributes("title")).toBe("AI credits are used up for default.");
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-disabled")).toBe("true");
    expect(
      wrapper.get('[data-test="assistant-composer-plus"]').attributes("aria-disabled"),
    ).toBeUndefined();
    await textarea().trigger("keydown", { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    expect(status()).toBe("AI credits are used up for default.");
    expect(textarea().element.value).toBe("Which checkout pods restarted?");
    store.state.capability.creditMode = undefined;
    store.state.sessions[sid].turn = {
      state: "refused",
      error: {
        code: "credits_exhausted",
        phase: "pre_admission",
        retryable: false,
        action: "none",
      },
    } as never;
    await flushPromises();
    expect(notice().attributes("title")).toBe(
      "AI credits are used up for default. Your message wasn't sent.",
    );
  });

  it.each([70, 90] as const)(
    "shows the %s percent low-credit notice with the per-chat cost, Plans and Dismiss",
    async (threshold) => {
      const { wrapper } = setup();
      wrapper.vm.$router.addRoute({
        path: "/plans",
        name: "plans",
        component: { render: () => null },
      });
      const usage = {
        mode: "free" as const,
        credits_used: threshold,
        credits_limit: 100,
        costs: { chat: 1, incident: 5 },
      };
      await wrapper.setProps({ lowCredits: { threshold, usage } });
      const notice = wrapper.get('[data-notice="creditsLow"]');
      expect(notice.text()).toContain(`${threshold}% of included AI credits`);
      expect(notice.attributes("title")).toBe(
        `${threshold}% of included AI credits used · they don't renew. A message uses 1 credit. Incident analysis uses 5 from the same credits.`,
      );
      expect(wrapper.get('[data-test="assistant-composer-notice-manageUsage"]').text()).toBe(
        "Plans",
      );
      await wrapper.get('[data-test="assistant-composer-notice-dismissCredits"]').trigger("click");
      expect(wrapper.emitted("low-credits")).toEqual([["dismiss"]]);
      await wrapper.setProps({ lowCredits: null });
      expect(wrapper.find('[data-notice="creditsLow"]').exists()).toBe(false);
    },
  );

  it("lets the used-up notice win over the low-credit one", async () => {
    const { wrapper, store } = setup({
      lowCredits: { threshold: 90, usage: { mode: "free", credits_used: 95, credits_limit: 100 } },
    });
    store.state.capability.creditMode = "exhausted";
    await flushPromises();
    expect(wrapper.find('[data-notice="credits"]').exists()).toBe(true);
    expect(wrapper.find('[data-notice="creditsLow"]').exists()).toBe(false);
    store.state.capability.creditMode = undefined;
  });

  it("keeps the used-up credits line while the chat's history is unavailable", async () => {
    const { wrapper, store, sid } = setup();
    store.state.capability.creditMode = "exhausted";
    store.state.sessions[sid].record.historyUnavailable = true;
    await flushPromises();
    expect(wrapper.get(NOTICE).attributes("title")).toContain("AI credits are used up for");
    store.state.capability.creditMode = undefined;
  });

  it("sends the queued message when the answer ends, and drops the held reason (U8)", async () => {
    const { wrapper, store, sid, textarea, send } = setup();
    const resend = vi.spyOn(store, "resend").mockResolvedValue(undefined as never);
    const sent: string[] = [];
    send.mockImplementation(async (id) => {
      sent.push(store.state.sessions[id].composer.text);
      store.setDraft(id, { text: "" });
      return { state: "done", saved: "server" };
    });
    store.state.sessions[sid].turn = { state: "responding" } as never;
    await type(textarea(), "next");
    await textarea().trigger("keydown", { key: "Enter" });
    await textarea().trigger("keydown", { key: "Enter" });
    store.state.sessions[sid].turn = { state: "done", saved: "server" };
    await flushPromises();
    expect(sent).toEqual(["next"]);
    expect(resend).not.toHaveBeenCalled();
    expect(store.state.sessions[sid].composer.text).toBe("");
    expect(wrapper.find('[data-test="assistant-composer-queue"]').exists()).toBe(false);
    expect(wrapper.find('[data-notice="blocked"]').exists()).toBe(false);
  });

  it("Q1: a queued message keeps its staged chip and time window, and the next draft does not inherit the chip", async () => {
    const { store, sid, textarea, send } = setup();
    const window = { from: 1_700_000_000_000_000, to: 1_700_000_900_000_000 };
    const sent: { text: string; chips: string[]; timeOverride: unknown }[] = [];
    send.mockImplementation(async (id) => {
      const { text, chips, timeOverride } = store.state.sessions[id].composer;
      sent.push({ text, chips: chips.map((chip) => chip.id), timeOverride });
      return { state: "done", saved: "server" };
    });
    store.state.sessions[sid].turn = { state: "responding" } as never;
    store.addChip(sid, ROW);
    store.setDraft(sid, { timeOverride: window });
    await type(textarea(), "why this row?");
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(store.state.sessions[sid].composer.chips.map((chip) => chip.id)).not.toContain("row-1");
    expect(queuedOf(sid)[0]?.snapshot.chips.map((chip) => chip.id)).toContain("row-1");
    store.state.sessions[sid].turn = { state: "done", saved: "server" };
    await flushPromises();
    expect(sent).toEqual([
      { text: "why this row?", chips: expect.arrayContaining(["row-1"]), timeOverride: window },
    ]);
  });

  it("Q3: a queued message is held instead of sending while the chat's access is lost", async () => {
    const { store, sid, textarea, send, wrapper } = setup();
    store.state.sessions[sid].turn = { state: "responding" } as never;
    await type(textarea(), "next");
    await textarea().trigger("keydown", { key: "Enter" });
    await wrapper.setProps({ accessLost: true });
    store.state.sessions[sid].turn = { state: "done", saved: "server" };
    await flushPromises();
    expect(send).not.toHaveBeenCalled();
    expect(queuedOf(sid)).toMatchObject([{ text: "next", held: true }]);
  });

  it("E1: after a stop the queue is held with Send n, and Send goes as one message (F1 AC 3)", async () => {
    const { wrapper, store, sid, textarea, send } = setup();
    const sent: string[] = [];
    send.mockImplementation(async (id) => {
      sent.push(store.state.sessions[id].composer.text);
      return { state: "done", saved: "server" };
    });
    store.state.sessions[sid].turn = { state: "responding" } as never;
    for (const text of ["draft an alert", "keep it to 6 h"]) {
      await type(textarea(), text);
      await textarea().trigger("keydown", { key: "Enter" });
    }
    store.state.sessions[sid].turn = { state: "stopped", steps: 1, partial: true } as never;
    await flushPromises();
    expect(send).not.toHaveBeenCalled();
    expect(wrapper.get('[data-test="assistant-composer-queue-header"]').text()).toBe("Held · 2");
    await wrapper.get('[data-test="assistant-composer-queue-send"]').trigger("click");
    await flushPromises();
    expect(sent).toEqual(["draft an alert\n\nkeep it to 6 h"]);
  });

  describe("Send now on a queued row sends it into the running answer (F1)", () => {
    const running = (store: ReturnType<typeof setup>["store"], sid: string) => {
      store.state.sessions[sid].turn = { state: "responding" } as never;
      store.state.sessions[sid].turnMeta.serverTurnId = "0199e7b2-6f0c-7a3e-a1b2-c3d4e5f60718";
    };
    type Setup = ReturnType<typeof setup>;
    const queueText = async ({ textarea }: Setup, text: string) => {
      await type(textarea(), text);
      await textarea().trigger("keydown", { key: "Enter" });
      await flushPromises();
    };
    const sendNowButtons = ({ wrapper }: Setup) =>
      wrapper.findAll('[data-test="assistant-composer-queue-send-now"]');
    const sendNow = async (setupResult: Setup, index = -1) => {
      await sendNowButtons(setupResult).at(index)!.trigger("click");
      await flushPromises();
    };

    it("AC 4: posts the row into the running turn and takes it off the queue", async () => {
      const steer = vi
        .spyOn(assistantService, "steerTurn")
        .mockResolvedValue({ steer_id: "stg_a", delivered_at: 1 });
      const ctx = setup();
      running(ctx.store, ctx.sid);
      await queueText(ctx, "  also check the deploy ");
      await sendNow(ctx);
      expect(steer).toHaveBeenCalledWith(
        ctx.store.state.sessions[ctx.sid].org,
        ctx.sid,
        "0199e7b2-6f0c-7a3e-a1b2-c3d4e5f60718",
        "also check the deploy",
        expect.stringMatching(/^stg_[0-9A-Za-z]{27}$/),
      );
      expect(queuedOf(ctx.sid)).toEqual([]);
      expect(ctx.send).not.toHaveBeenCalled();
    });

    it("sends only the row it is on", async () => {
      const steer = vi
        .spyOn(assistantService, "steerTurn")
        .mockResolvedValue({ steer_id: "stg_a", delivered_at: 1 });
      steer.mockClear();
      const ctx = setup();
      running(ctx.store, ctx.sid);
      await queueText(ctx, "first");
      await queueText(ctx, "second");
      await sendNow(ctx, 1);
      expect(steer.mock.calls[0]![3]).toBe("second");
      expect(queuedOf(ctx.sid).map((item) => item.text)).toEqual(["first"]);
    });

    it("E4: a refused injection goes first in the queue and says so", async () => {
      vi.spyOn(assistantService, "steerTurn").mockRejectedValue({ response: { status: 409 } });
      const ctx = setup();
      running(ctx.store, ctx.sid);
      await queueText(ctx, "queued first");
      await queueText(ctx, "injected");
      await sendNow(ctx, 1);
      expect(queuedOf(ctx.sid).map((item) => item.text)).toEqual(["injected", "queued first"]);
      expect(queuedOf(ctx.sid)[0]?.held).toBeUndefined();
      expect(ctx.status()).toMatch(/Queued instead/);
    });

    it("E8: the flood limit puts the text in the field", async () => {
      vi.spyOn(assistantService, "steerTurn").mockRejectedValue({ response: { status: 429 } });
      const ctx = setup();
      running(ctx.store, ctx.sid);
      await queueText(ctx, "again");
      await sendNow(ctx);
      expect(ctx.store.state.sessions[ctx.sid].composer.text).toBe("again");
      expect(queuedOf(ctx.sid)).toEqual([]);
    });

    it("E8: text typed while the refused message was posting stays after it", async () => {
      let refuse!: (error: unknown) => void;
      vi.spyOn(assistantService, "steerTurn").mockReturnValue(
        new Promise((_, reject) => (refuse = reject)),
      );
      const ctx = setup();
      running(ctx.store, ctx.sid);
      await queueText(ctx, "again");
      await sendNow(ctx);
      await type(ctx.textarea(), "typed since");
      refuse({ response: { status: 429 } });
      await flushPromises();
      expect(ctx.store.state.sessions[ctx.sid].composer.text).toBe("again\n\ntyped since");
    });

    it("AC 6: a message no step read goes first in the queue, held once the answer ended", async () => {
      const steer = vi.spyOn(assistantService, "steerTurn").mockResolvedValue({
        steer_id: "stg_a",
        delivered_at: 1,
      });
      steer.mockClear();
      const ctx = setup();
      const { store, sid } = ctx;
      running(store, sid);
      await queueText(ctx, "too late");
      await sendNow(ctx);
      const steerId = steer.mock.calls[0]![4];
      store.state.sessions[sid].messages.push({
        role: "assistant",
        content: raw(""),
        contentBlocks: [
          { type: "steer", steer: { id: steerId, text: "too late", state: "unread" } },
        ],
      } as never);
      store.state.sessions[sid].turn = { state: "done", saved: "server" };
      await flushPromises();
      expect(queuedOf(sid)).toMatchObject([{ text: "too late", held: true, steerIds: [steerId] }]);
    });

    it("E4: a timed-out post queues the text with the steer id it was posted under", async () => {
      const steer = vi
        .spyOn(assistantService, "steerTurn")
        .mockRejectedValue({ response: { status: 503 } });
      steer.mockClear();
      const ctx = setup();
      running(ctx.store, ctx.sid);
      await queueText(ctx, "maybe delivered");
      await sendNow(ctx);
      expect(queuedOf(ctx.sid)).toMatchObject([
        { text: "maybe delivered", steerIds: [steer.mock.calls[0]![4]] },
      ]);
    });

    it("E4: Send now re-posts a handed-back message under its first steer id", async () => {
      const steer = vi
        .spyOn(assistantService, "steerTurn")
        .mockRejectedValue({ response: { status: 503 } });
      steer.mockClear();
      const ctx = setup();
      running(ctx.store, ctx.sid);
      await queueText(ctx, "maybe delivered");
      await sendNow(ctx);
      const first = steer.mock.calls[0]![4];
      await sendNow(ctx);
      expect(steer.mock.calls[1]![4]).toBe(first);
      expect(queuedOf(ctx.sid)).toMatchObject([{ text: "maybe delivered", steerIds: [first] }]);
    });

    it("keeps the page chips and time window with a refused message", async () => {
      vi.spyOn(assistantService, "steerTurn").mockRejectedValue({ response: { status: 503 } });
      const ctx = setup();
      running(ctx.store, ctx.sid);
      const page = { ...ROW, id: "page-1", provenance: "page" as const };
      const window = { from: 1, to: 2, period: "15m" };
      Object.assign(ctx.store.state.sessions[ctx.sid].composer, {
        chips: [page],
        timeOverride: window,
      });
      await queueText(ctx, "injected");
      await sendNow(ctx);
      expect(queuedOf(ctx.sid)).toMatchObject([
        { text: "injected", snapshot: { chips: [page], timeOverride: window } },
      ]);
    });

    it("E6: a 200 in a tab that does not own the answer shows the message at once", async () => {
      vi.spyOn(assistantService, "steerTurn").mockResolvedValue({ steer_id: "x", delivered_at: 1 });
      const ctx = setup();
      const { store, sid } = ctx;
      running(store, sid);
      await queueText(ctx, "from the other tab");
      store.state.sessions[sid].turnMeta.ownedByThisTab = false;
      store.state.sessions[sid].messages.push({
        role: "assistant",
        content: raw(""),
        contentBlocks: [],
      } as never);
      await flushPromises();
      await sendNow(ctx);
      expect(store.state.sessions[sid].messages.at(-1)?.contentBlocks).toMatchObject([
        { type: "steer", steer: { text: "from the other tab", state: "sent" } },
      ]);
    });

    it("E2: a card waiting in another tab hides Send now", async () => {
      const ctx = setup();
      running(ctx.store, ctx.sid);
      await queueText(ctx, "not now");
      expect(sendNowButtons(ctx)).toHaveLength(1);
      await ctx.wrapper.setProps({ approvalElsewhere: true });
      expect(sendNowButtons(ctx)).toHaveLength(0);
    });

    it("a row with an image only waits: no Send now", async () => {
      const ctx = setup();
      running(ctx.store, ctx.sid);
      ctx.store.state.sessions[ctx.sid].composer.images = [
        { data: "AAAA", mimeType: "image/png", filename: "a.png", size: 4 },
      ];
      await type(ctx.textarea(), "look at this");
      expect(ctx.wrapper.get('[data-notice="answering"]').attributes("title")).toBe(
        "Answer running · Enter queues",
      );
      await ctx.textarea().trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(queuedOf(ctx.sid).map((item) => item.text)).toEqual(["look at this"]);
      expect(sendNowButtons(ctx)).toHaveLength(0);
    });

    it("AC 7: a held queue with no running answer has Send n, not Send now", async () => {
      const ctx = setup();
      running(ctx.store, ctx.sid);
      await queueText(ctx, "later");
      ctx.store.state.sessions[ctx.sid].turn = {
        state: "stopped",
        steps: 1,
        partial: true,
      } as never;
      await flushPromises();
      expect(sendNowButtons(ctx)).toHaveLength(0);
      expect(ctx.wrapper.find('[data-test="assistant-composer-queue-send"]').exists()).toBe(true);
    });
  });

  describe("⌘/Ctrl+Enter is a new line", () => {
    const running = (store: ReturnType<typeof setup>["store"], sid: string) => {
      store.state.sessions[sid].turn = { state: "responding" } as never;
    };
    const caretAt = (textarea: HTMLTextAreaElement, at: number) =>
      textarea.setSelectionRange(at, at);

    it("inserts a new line at the caret, keeping the draft in step, and never sends", async () => {
      const steer = vi.spyOn(assistantService, "steerTurn");
      steer.mockClear();
      const { store, sid, textarea, send } = setup();
      await type(textarea(), "firstsecond");
      caretAt(textarea().element as HTMLTextAreaElement, 5);
      await textarea().trigger("keydown", { key: "Enter", ctrlKey: true });
      await flushPromises();
      expect(store.state.sessions[sid].composer.text).toBe("first\nsecond");
      expect((textarea().element as HTMLTextAreaElement).selectionStart).toBe(6);
      expect(send).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
    });

    it("replaces a selection, and wins over an open mention menu", async () => {
      const { store, sid, textarea, wrapper } = setup();
      await type(textarea(), "check @");
      await flushPromises();
      expect(wrapper.find('[data-test="assistant-mention-menu"]').exists()).toBe(true);
      (textarea().element as HTMLTextAreaElement).setSelectionRange(0, 6);
      await textarea().trigger("keydown", { key: "Enter", ctrlKey: true });
      await flushPromises();
      expect(store.state.sessions[sid].composer.text).toBe("\n@");
    });

    it("on macOS only ⌘ Enter is a new line; Ctrl Enter there is a plain Enter", async () => {
      const platform = Object.getOwnPropertyDescriptor(Navigator.prototype, "platform");
      Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
      try {
        const { store, sid, textarea } = setup();
        running(store, sid);
        await type(textarea(), "queued by ctrl");
        await textarea().trigger("keydown", { key: "Enter", ctrlKey: true });
        await flushPromises();
        expect(queuedOf(sid).map((item) => item.text)).toEqual(["queued by ctrl"]);
        await type(textarea(), "line");
        await textarea().trigger("keydown", { key: "Enter", metaKey: true });
        await flushPromises();
        expect(store.state.sessions[sid].composer.text).toBe("line\n");
      } finally {
        delete (navigator as { platform?: string }).platform;
        if (platform) Object.defineProperty(Navigator.prototype, "platform", platform);
      }
    });

    it("elsewhere ⌘ Enter is a plain Enter", async () => {
      const { store, sid, textarea } = setup();
      running(store, sid);
      await type(textarea(), "queued by cmd");
      await textarea().trigger("keydown", { key: "Enter", metaKey: true });
      await flushPromises();
      expect(queuedOf(sid).map((item) => item.text)).toEqual(["queued by cmd"]);
    });
  });

  it("Edit takes the queued message back into the field", async () => {
    const { wrapper, store, sid, textarea, send } = setup();
    store.state.sessions[sid].turn = { state: "responding" } as never;
    await type(textarea(), "next");
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    await wrapper.get('[data-test="assistant-composer-queue-edit"]').trigger("click");
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("next");
    store.state.sessions[sid].turn = { state: "done", saved: "server" };
    await flushPromises();
    expect(send).not.toHaveBeenCalled();
  });

  it("ends the Undo offer on the first keystroke in the new chat, so Undo never replaces new work (U9)", async () => {
    const { wrapper, sid, textarea } = setup();
    noteDraftCleared(sid, { token: "t1", at: Date.now() });
    await flushPromises();
    expect(wrapper.find('[data-notice="cleared"]').exists()).toBe(true);
    await type(textarea(), "a new question");
    expect(wrapper.find('[data-notice="cleared"]').exists()).toBe(false);
  });

  it("gives the informative placeholder secondary-text contrast (U16)", () => {
    const { textarea } = setup();
    expect(textarea().classes()).toContain("placeholder:text-text-secondary");
  });

  it("says why an empty Enter does nothing, once per run (U18)", async () => {
    const { textarea, status } = setup();
    await textarea().trigger("keydown", { key: "Enter" });
    expect(status()).toBe("Type a message or add context to send");
  });

  it("moves focus to Append when the prefill choice appears (U19)", async () => {
    const { wrapper, textarea } = setup();
    await type(textarea(), "w".repeat(PREFILL_CHOICE_CHARS + 1));
    (wrapper.vm as unknown as { prefill(p: { text: string; chips: ContextChip[] }): void }).prefill(
      { text: "s", chips: [] },
    );
    await flushPromises();
    expect(document.activeElement).toBe(
      wrapper.get('[data-test="assistant-composer-notice-prefillAppend"]').element,
    );
  });

  it("speaks the mention result count once the query settles (U7)", async () => {
    seedMentionGroups();
    vi.useFakeTimers();
    const { textarea, status } = setup();
    textarea().element.focus();
    await type(textarea(), "@");
    await vi.advanceTimersByTimeAsync(400);
    expect(status()).toBe("");
    await vi.advanceTimersByTimeAsync(400);
    expect(status()).toMatch(/^\d+ suggestions?\. Up and Down to choose, Enter to add\.$/);
    vi.useRealTimers();
  });

  it("keeps the mention menu open on an Escape that ends an IME composition (U17)", async () => {
    const { textarea } = setup();
    textarea().element.focus();
    await type(textarea(), "look at @ch");
    await textarea().trigger("keydown", { key: "Escape", isComposing: true });
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    await textarea().trigger("keydown", { key: "Escape" });
    expect(textarea().attributes("aria-controls")).toBeUndefined();
  });

  it("offers Add to context, Photo and Connectors in the + menu, on touch too, since recent prompts live in history (D3)", async () => {
    localStorage.setItem(
      "o2.assistant.recall:k1",
      JSON.stringify([{ text: "earlier question", chips: [], at: 1 }]),
    );
    breakpoint.md = false;
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("coarse") }));
    const { wrapper } = setup();
    vi.unstubAllGlobals();
    await flushPromises();
    expect(wrapper.findComponent(AssistantComposerPlusMenu).props("actions")).toEqual([
      "context",
      "attach",
      "connectors",
    ]);
  });

  it("closes the mention menu when the textbox loses focus (V2)", async () => {
    const { textarea } = setup();
    textarea().element.focus();
    await type(textarea(), "look at @ch");
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    await textarea().trigger("blur");
    expect(textarea().attributes("aria-controls")).toBeUndefined();
  });

  it("keeps the menu in place while a press is down, so the pressed control does not move (V2)", async () => {
    const { textarea } = setup();
    textarea().element.focus();
    await type(textarea(), "look at @ch");
    document.dispatchEvent(new Event("pointerdown"));
    await textarea().trigger("blur");
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    document.dispatchEvent(new Event("pointerup"));
    window.dispatchEvent(new Event("pointerup"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await flushPromises();
    expect(textarea().attributes("aria-controls")).toBeUndefined();
  });

  it("follows the caret: a click before the @ closes the menu (V2)", async () => {
    const { textarea } = setup();
    textarea().element.focus();
    await type(textarea(), "hello @da");
    textarea().element.setSelectionRange(2, 2);
    await textarea().trigger("click");
    expect(textarea().attributes("aria-controls")).toBeUndefined();
  });

  it("never edits the draft when Enter picks with the caret before the @ (V2)", async () => {
    const { textarea, store, sid } = setup();
    textarea().element.focus();
    await type(textarea(), "hello @");
    textarea().element.setSelectionRange(2, 2);
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("hello @");
  });

  it("waits for loading groups before it speaks the count (V3)", async () => {
    seedMentionGroups();
    mentionCatalog.pending = true;
    vi.useFakeTimers();
    const { textarea, status } = setup();
    textarea().element.focus();
    await type(textarea(), "@");
    await vi.advanceTimersByTimeAsync(500);
    expect(status()).toBe("");
    vi.useRealTimers();
  });

  it("speaks a swallowed Enter's reason once, not again when the debounce fires (V3)", async () => {
    seedMentionGroups();
    vi.useFakeTimers();
    const { textarea, sid } = setup();
    textarea().element.focus();
    await type(textarea(), "@zzzzqqq");
    await vi.advanceTimersByTimeAsync(500);
    await type(textarea(), "@zzzzqqqx");
    await textarea().trigger("keydown", { key: "Enter" });
    const seq = composerUi(sid).status?.seq;
    await vi.advanceTimersByTimeAsync(500);
    expect(composerUi(sid).status?.seq).toBe(seq);
    vi.useRealTimers();
  });

  it("shows Bring it here when a notice without an action is replaced by a New chat notice (V6)", async () => {
    const { wrapper, store, sid } = setup();
    const other = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.setActive(sid);
    noteDraftCleared(sid, { token: null, org: "acme", at: Date.now() });
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-composer-notice-undo"]').exists()).toBe(false);
    noteDraftCleared(sid, { token: null, from: other, at: Date.now() + 1 });
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-composer-notice-bringDraft"]').text()).toBe(
      "Bring it here",
    );
  });

  it("lets Enter send untouched after a caret move the menu never saw (W1)", async () => {
    const { textarea, store, sid, send } = setup();
    textarea().element.focus();
    await type(textarea(), "check @da logs");
    textarea().element.setSelectionRange(9, 9);
    await textarea().trigger("click");
    expect(textarea().attributes("aria-controls")).toMatch(/^assistant-mention-/);
    textarea().element.setSelectionRange(14, 14);
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(textarea().attributes("aria-controls")).toBeUndefined();
    expect(store.state.sessions[sid].composer.chips).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.state.sessions[sid].composer.text).toBe("check @da logs");
  });

  it("replaces the whole @ token when the caret is inside it (W1)", async () => {
    seedMentionGroups();
    const { textarea, store, sid } = setup();
    textarea().element.focus();
    await type(textarea(), "look @che more");
    textarea().element.setSelectionRange(8, 8);
    await textarea().trigger("click");
    await settleMention();
    await textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("look @checkout more");
    expect(store.state.sessions[sid].composer.chips.map((c: ContextChip) => c.kind)).toEqual([
      "stream",
    ]);
  });

  it("defers the blur close only for an open menu and drops it on pointercancel (F11)", async () => {
    const { textarea } = setup();
    const add = vi.spyOn(window, "addEventListener");
    textarea().element.focus();
    await type(textarea(), "plain text");
    document.dispatchEvent(new Event("pointerdown"));
    await textarea().trigger("blur");
    expect(add.mock.calls.filter(([name]) => name === "pointerup")).toHaveLength(0);
    textarea().element.focus();
    await type(textarea(), "look at @ch");
    await textarea().trigger("blur");
    await textarea().trigger("blur");
    expect(add.mock.calls.filter(([name]) => name === "pointercancel")).toHaveLength(2);
    window.dispatchEvent(new Event("pointercancel"));
    document.dispatchEvent(new Event("pointercancel"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await flushPromises();
    expect(textarea().attributes("aria-controls")).toBeUndefined();
    const remove = vi.spyOn(window, "removeEventListener");
    window.dispatchEvent(new Event("pointerup"));
    expect(remove).not.toHaveBeenCalled();
    add.mockRestore();
    remove.mockRestore();
  });

  it("clears the old org's draft even when no composer is visible (F8)", async () => {
    const { store, sid, textarea, wrapper } = setup({ visible: false });
    await type(textarea(), "org A draft");
    store.setIdentity({ userOrgKey: "k2", org: "other" });
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("");
    wrapper.unmount();
  });
});

describe("WP-06: Go to answer and the stalled Stop", () => {
  it("sends Ctrl+↑ or ⌘↑ to the latest answer only from the first line, never while composing (X-28)", async () => {
    const { registerAssistantFocusTarget, resetAssistantShortcutsForTests } =
      await import("@/composables/assistant/shortcuts");
    resetAssistantShortcutsForTests();
    const answer = vi.fn(() => true);
    const off = registerAssistantFocusTarget("answer", answer);
    const { textarea } = setup();
    await type(textarea(), "line one\nline two");
    const el = textarea().element;
    el.setSelectionRange(el.value.length, el.value.length);
    await textarea().trigger("keydown", { key: "ArrowUp", ctrlKey: true });
    expect(answer).not.toHaveBeenCalled();
    el.setSelectionRange(3, 3);
    await textarea().trigger("keydown", { key: "ArrowUp", ctrlKey: true, isComposing: true });
    expect(answer).not.toHaveBeenCalled();
    await textarea().trigger("keydown", { key: "ArrowUp", metaKey: true });
    expect(answer).toHaveBeenCalledTimes(1);
    await textarea().trigger("keydown", { key: "ArrowUp", ctrlKey: true });
    expect(answer).toHaveBeenCalledTimes(2);
    off();
  });

  it("keeps Stop the same control in the Send slot after 30 s without a frame (HT-01 AC 3)", async () => {
    vi.useFakeTimers({ now: 100_000 });
    try {
      const { wrapper, store, sid } = setup();
      const session = store.state.sessions[sid];
      session.turn = { state: "running_tool", tool: "SearchSQL", target: "default", callId: "c1" };
      session.turnMeta.startedAt = 100_000;
      session.turnMeta.lastFrameAt = 100_000;
      await flushPromises();
      const stop = () => wrapper.get('[data-test="assistant-stop"]');
      const before = [stop().element, stop().attributes("class")];
      await vi.advanceTimersByTimeAsync(31_000);
      expect([stop().element, stop().attributes("class")]).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("dictation (WP-48)", () => {
  let engine: ReturnType<typeof fakeVoiceEngine>;

  const mic = (wrapper: ReturnType<typeof setup>["wrapper"]) =>
    wrapper.get('[data-test="assistant-dictate"]');
  const helper = (wrapper: ReturnType<typeof setup>["wrapper"]) => wrapper.find(NOTICE);

  function voiceSetup(props: Partial<AssistantComposerProps> = {}) {
    localStorage.setItem("o2.assistant.hints:k1", JSON.stringify({ dictate: true }));
    const ctx = setup(props);
    setVoiceOptIn("k1", true);
    return ctx;
  }

  async function listen(ctx: ReturnType<typeof setup>) {
    await flushPromises();
    await mic(ctx.wrapper).trigger("click");
    await flushPromises();
    engine.handlers!.onStart();
    await flushPromises();
  }

  beforeEach(() => {
    engine = fakeVoiceEngine();
    resetVoiceForTests(engine);
  });

  afterEach(() => {
    resetVoiceForTests();
    vi.useRealTimers();
  });

  it("renders the mic for everyone with no opt-in step (D2)", async () => {
    fake.member = true;
    const { wrapper } = setup();
    await flushPromises();
    expect(mic(wrapper).attributes("aria-label")).toBe("Dictate");
    expect(mic(wrapper).attributes("aria-pressed")).toBe("false");
    expect(mic(wrapper).attributes("data-phase")).toBe("idle");
  });

  it("keeps the mic, off and with its reason, where an admin turned dictation off; no Turn on", async () => {
    const { wrapper } = setup();
    setVoiceOptIn("k1", false);
    await flushPromises();
    expect(mic(wrapper).attributes("data-phase")).toBe("off");
    expect(mic(wrapper).attributes("aria-disabled")).toBe("true");
    await mic(wrapper).trigger("click");
    await flushPromises();
    expect(engine.handlers).toBeNull();
    expect(wrapper.find('[data-test="assistant-composer-notice-turnOn"]').exists()).toBe(false);
  });

  it("renders the mic on Cloud by default", async () => {
    const { wrapper } = setup();
    fake.current.capability.value.edition = "cloud";
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-dictate"]').exists()).toBe(true);
  });

  it("renders no mic in a browser that cannot dictate", async () => {
    engine.isAvailable = false;
    const { wrapper } = voiceSetup();
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-dictate"]').exists()).toBe(false);
  });

  it("renders no mic for an admin in a browser that cannot dictate", async () => {
    engine.isAvailable = false;
    const { wrapper } = setup();
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-dictate"]').exists()).toBe(false);
  });

  it("renders no mic on a touch device below md (decision 21)", async () => {
    breakpoint.md = false;
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const { wrapper } = voiceSetup();
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-dictate"]').exists()).toBe(false);
    vi.unstubAllGlobals();
  });

  it("starts the first dictation at once with no primer, and keeps the plain placeholder", async () => {
    const ctx = setup();
    setVoiceOptIn("k1", true);
    await listen(ctx);
    expect(document.body.querySelector('[data-test="assistant-dictate-primer"]')).toBeNull();
    expect(ctx.textarea().attributes("placeholder")).toBe("Ask anything · @ to add context");
    expect(JSON.parse(localStorage.getItem("o2.assistant.hints:k1")!).dictate).toBe(true);
    await mic(ctx.wrapper).trigger("click");
    await flushPromises();
    expect(ctx.textarea().attributes("placeholder")).toBe("Ask anything · @ to add context");
    await listen(ctx);
    expect(ctx.textarea().attributes("placeholder")).toBe("Ask anything · @ to add context");
  });

  it("goes straight to the browser prompt, says so with a Cancel, and Cancel stops it", async () => {
    engine.holdPrompt = true;
    const ctx = voiceSetup();
    await flushPromises();
    await mic(ctx.wrapper).trigger("click");
    await flushPromises();
    expect(ctx.wrapper.get('[data-notice="voice"]').attributes("title")).toBe(
      "Allow the microphone in the browser prompt.",
    );
    expect(mic(ctx.wrapper).attributes("data-phase")).toBe("requesting");
    expect(mic(ctx.wrapper).attributes("aria-busy")).toBe("true");
    expect(ctx.status()).toBe("Waiting for permission");
    await ctx.wrapper.get('[data-test="assistant-composer-notice-voiceCancel"]').trigger("click");
    await flushPromises();
    expect(ctx.wrapper.find('[data-notice="voice"]').exists()).toBe(false);
    expect(ctx.status()).toBe("Dictation cancelled.");
  });

  it("adds the one-line privacy note the first time only (D2)", async () => {
    engine.holdPrompt = true;
    const ctx = setup();
    localStorage.removeItem("o2.assistant.hints:k1");
    await flushPromises();
    await mic(ctx.wrapper).trigger("click");
    await flushPromises();
    expect(ctx.wrapper.get('[data-test="assistant-composer-notice-title"]').text()).toBe(
      "Your browser may send audio to its vendor.",
    );
  });

  it("shows an unmissable live block and border while listening; the agent, mic and Send stay", async () => {
    const ctx = voiceSetup();
    await listen(ctx);
    expect(mic(ctx.wrapper).attributes("aria-pressed")).toBe("true");
    expect(mic(ctx.wrapper).attributes("aria-label")).toBe("Dictate");
    const wave = ctx.wrapper.get('[data-test="assistant-dictate-wave"]');
    expect(wave.findAll(".assistant-wave")).toHaveLength(14);
    expect(wave.get('[data-test="assistant-dictate-elapsed"]').text()).toBe("0:00");
    // In a narrow bar the meter gives way first; the word is never cut.
    expect(wave.get('[data-test="assistant-dictate-label"]').classes()).toEqual(
      expect.arrayContaining(["shrink-0", "whitespace-nowrap"]),
    );
    expect(wave.get('[data-test="assistant-dictate-label"]').classes()).not.toContain("truncate");
    expect(wave.get('[data-test="assistant-dictate-meter"]').classes()).toContain("shrink");
    const left = ctx.wrapper.get('[data-test="assistant-composer-bar-left"]');
    expect(left.element.contains(wave.element)).toBe(true);
    expect(wave.classes()).toContain("bg-status-error-bg");
    expect(wave.text()).toContain("Listening");
    expect(wave.get('[data-test="assistant-dictate-live-dot"]').classes()).toContain(
      "motion-safe:animate-pulse",
    );
    expect(
      ctx.wrapper.get('[data-test="assistant-composer-frame"]').attributes("data-listening"),
    ).toBe("");
    const right = ctx.wrapper.get('[data-test="assistant-composer-bar-right"]');
    expect(right.find('[data-test="assistant-agent-pill"]').exists()).toBe(true);
    expect(mic(ctx.wrapper).classes()).not.toContain("rounded-full");
    expect(helper(ctx.wrapper).exists()).toBe(false);
    expect(ctx.status()).toBe("Listening. Enter sends; Escape or the mic stops.");
    expect(ctx.wrapper.get('[data-test="assistant-composer"]').attributes("data-state")).toBe(
      "listening",
    );
  });

  it("shows the tail in the box but never in the draft, and stays quiet per word", async () => {
    const ctx = voiceSetup();
    await type(ctx.textarea(), "why");
    await listen(ctx);
    const said = ctx.status();

    engine.handlers!.onResults([{ index: 0, text: "cart fail", final: false }]);
    await flushPromises();

    expect(ctx.textarea().element.value).toBe("why cart fail");
    expect(ctx.store.state.sessions[ctx.sid].composer.text).toBe("why");
    expect(ctx.wrapper.get('[data-test="assistant-dictate-tail"]').text()).toContain("cart fail");
    expect(ctx.status()).toBe(said);
  });

  it("takes a typed edit of the tail as settled, as shown", async () => {
    const ctx = voiceSetup();
    await listen(ctx);
    engine.handlers!.onResults([{ index: 0, text: "cart", final: false }]);
    await flushPromises();

    await type(ctx.textarea(), "carts");
    engine.handlers!.onResults([{ index: 0, text: "cart failed", final: true }]);
    await flushPromises();

    expect(ctx.store.state.sessions[ctx.sid].composer.text).toBe("carts");
  });

  it("makes Enter stop dictation, keep the words and send them (F05)", async () => {
    const ctx = voiceSetup();
    await listen(ctx);
    engine.handlers!.onResults([{ index: 0, text: "two words", final: false }]);
    await flushPromises();
    await ctx.textarea().trigger("keydown", { key: "Enter" });
    await flushPromises();
    expect(ctx.send).toHaveBeenCalledTimes(1);
    expect(mic(ctx.wrapper).attributes("aria-pressed")).toBe("false");
  });

  it("keeps the draft when the words Send settles take it past the limit", async () => {
    const ctx = voiceSetup();
    ctx.store.setDraft(ctx.sid, { text: "x".repeat(MAX_PROMPT_CHARS - 4) });
    await listen(ctx);
    engine.handlers!.onResults([{ index: 0, text: "two words", final: false }]);
    await flushPromises();
    await ctx.wrapper.get('[data-test="assistant-send"]').trigger("click");
    await flushPromises();
    expect(ctx.send).not.toHaveBeenCalled();
    expect(ctx.store.state.sessions[ctx.sid].composer.text.length).toBeGreaterThan(
      MAX_PROMPT_CHARS,
    );
    expect(mic(ctx.wrapper).attributes("aria-pressed")).toBe("false");
  });

  it("makes Shift+Enter a new line, never a send", async () => {
    const ctx = voiceSetup();
    await type(ctx.textarea(), "one");
    await ctx.textarea().trigger("keydown", { key: "Enter", shiftKey: true });
    expect(ctx.send).not.toHaveBeenCalled();
  });

  it("makes Send settle first even from an empty draft", async () => {
    const ctx = voiceSetup();
    await listen(ctx);
    await ctx.wrapper.get('[data-test="assistant-send"]').trigger("click");
    await flushPromises();
    expect(ctx.send).not.toHaveBeenCalled();
    expect(mic(ctx.wrapper).attributes("aria-pressed")).toBe("false");
  });

  it("stops on Escape through rung a2, ahead of the container rungs", async () => {
    const ctx = voiceSetup();
    await listen(ctx);
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
    Object.defineProperty(event, "target", { value: ctx.textarea().element });

    expect(runEscapeLadder(event)).toBe(true);
    await flushPromises();

    expect(ctx.status()).toBe("Dictation stopped. 0 words added.");
    expect(runEscapeLadder(event)).toBe(false);
  });

  it("settles in the original chat when the visible chat changes", async () => {
    const ctx = voiceSetup();
    await type(ctx.textarea(), "start");
    await listen(ctx);
    engine.handlers!.onResults([{ index: 0, text: "for chat one", final: false }]);
    await flushPromises();
    const other = ctx.store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });

    await ctx.wrapper.setProps({ sid: other });
    await flushPromises();

    expect(other).not.toBe(ctx.sid);
    expect(ctx.store.state.sessions[ctx.sid].composer.text).toBe("start for chat one");
    expect(ctx.store.state.sessions[other].composer.text).toBe("");
    expect(mic(ctx.wrapper).attributes("aria-pressed")).toBe("false");
  });

  it("stops when a card arrives; the inert frame keeps the mic, crossed and off", async () => {
    const ctx = voiceSetup();
    await listen(ctx);
    ctx.store.state.sessions[ctx.sid].turn = { state: "awaiting_consent" };
    await flushPromises();
    expect(ctx.wrapper.get('[data-test="assistant-composer"]').attributes("data-state")).toBe(
      "inert",
    );
    expect(mic(ctx.wrapper).attributes("aria-disabled")).toBe("true");
    expect(engine.abort).toHaveBeenCalled();
  });

  it("stops when the composer is hidden, and on unmount", async () => {
    const ctx = voiceSetup();
    await listen(ctx);
    await ctx.wrapper.setProps({ visible: false });
    await flushPromises();
    expect(engine.abort).toHaveBeenCalledTimes(1);

    await ctx.wrapper.setProps({ visible: true });
    await listen(ctx);
    ctx.wrapper.unmount();
    expect(engine.abort).toHaveBeenCalledTimes(2);
  });

  it("settles before ↑ recalls", async () => {
    const ctx = voiceSetup();
    await listen(ctx);
    engine.handlers!.onResults([{ index: 0, text: "kept", final: false }]);
    await flushPromises();
    await ctx.textarea().trigger("keydown", { key: "ArrowUp" });
    await flushPromises();
    expect(ctx.store.state.sessions[ctx.sid].composer.text).toBe("kept");
    expect(mic(ctx.wrapper).attributes("aria-pressed")).toBe("false");
  });

  it("shows the blocked mic with How to allow it, and leaves typed text alone", async () => {
    engine.rejectMic = Object.assign(new Error("no"), { name: "NotAllowedError" });
    const ctx = voiceSetup();
    await type(ctx.textarea(), "typed");
    await flushPromises();
    await mic(ctx.wrapper).trigger("click");
    await flushPromises();

    expect(helper(ctx.wrapper).attributes("title")).toBe(
      "Microphone access is blocked for this site.",
    );
    expect(ctx.wrapper.get('[data-test="assistant-composer-notice-title"]').text()).toBe(
      "Microphone blocked",
    );
    expect(ctx.status()).toBe("Microphone access is blocked for this site.");
    expect(mic(ctx.wrapper).attributes("aria-disabled")).toBe("true");
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await ctx.wrapper.get('[data-test="assistant-composer-notice-micHelp"]').trigger("click");
    expect(open.mock.calls[0]?.[0]).toMatch(/^https:\/\/support\.google\.com\//);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    open.mockRestore();
    expect(ctx.store.state.sessions[ctx.sid].composer.text).toBe("typed");
  });

  it("offers Retry for an unreachable service, naming the vendor", async () => {
    const ctx = voiceSetup();
    await listen(ctx);
    engine.handlers!.onError("network");
    await flushPromises();
    expect(helper(ctx.wrapper).attributes("title")).toBe("Couldn't reach Google's speech service.");
    await ctx.wrapper.get('[data-test="assistant-composer-notice-voiceRetry"]').trigger("click");
    await flushPromises();
    expect(helper(ctx.wrapper).exists() && helper(ctx.wrapper).attributes("title")).not.toBe(
      "Couldn't reach Google's speech service.",
    );
    expect(mic(ctx.wrapper).attributes("data-phase")).not.toBe("idle");
  });

  it("keeps a disabled mic with the reason once the browser proved silent (B58)", async () => {
    vi.useFakeTimers();
    const ctx = voiceSetup();
    await vi.advanceTimersByTimeAsync(0);
    await mic(ctx.wrapper).trigger("click");
    await vi.advanceTimersByTimeAsync(0);
    engine.handlers!.onStart();
    engine.meter.db = -30;
    await vi.advanceTimersByTimeAsync(SILENCE_MS);
    const line = "Your browser didn't turn speech into text. Reload to try again.";
    expect(helper(ctx.wrapper).attributes("title")).toBe(line);
    expect(mic(ctx.wrapper).attributes("aria-disabled")).toBe("true");
  });

  it("turns the mic off offline unless the engine runs on the device", async () => {
    const ctx = voiceSetup();
    await flushPromises();
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    await flushPromises();
    expect(mic(ctx.wrapper).attributes("aria-disabled")).toBe("true");
    expect(helper(ctx.wrapper).attributes("title")).toBe("You're offline. Draft kept.");
    online.mockRestore();
    window.dispatchEvent(new Event("online"));
  });

  it("starts dictating on the chord in the focused box, and stops on the next press", async () => {
    const ctx = voiceSetup();
    await flushPromises();
    ctx.textarea().element.focus();
    document.dispatchEvent(dictationChord());
    await flushPromises();
    engine.handlers!.onStart();
    await flushPromises();
    expect(ctx.wrapper.find('[data-test="assistant-dictate-wave"]').exists()).toBe(true);
    expect(mic(ctx.wrapper).attributes("aria-pressed")).toBe("true");
    document.dispatchEvent(new KeyboardEvent("keyup", { key: "D" }));
    await flushPromises();
    expect(mic(ctx.wrapper).attributes("aria-pressed")).toBe("true");
    document.dispatchEvent(dictationChord());
    await flushPromises();
    expect(mic(ctx.wrapper).attributes("aria-pressed")).toBe("false");
  });

  it("leaves Ctrl+I to the open chord: it never dictates", async () => {
    const ctx = voiceSetup();
    await flushPromises();
    vi.useFakeTimers();
    ctx.textarea().element.focus();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "i", ctrlKey: true }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(engine.handlers).toBeNull();
  });

  it("takes the chord in a held composer to the waiting request and starts nothing", async () => {
    const ctx = voiceSetup();
    ctx.store.state.sessions[ctx.sid].pendingApproval = { id: "c1" } as PendingApproval;
    await flushPromises();
    const focusCard = vi.fn(() => true);
    const off = registerAssistantFocusTarget("card", focusCard);
    ctx.textarea().element.focus();
    document.dispatchEvent(dictationChord());
    off();
    expect(focusCard).toHaveBeenCalled();
    expect(engine.handlers).toBeNull();
  });

  it("does not dictate on the chord while a card holds the composer", async () => {
    const ctx = voiceSetup();
    ctx.store.state.sessions[ctx.sid].turn = { state: "awaiting_consent" };
    await flushPromises();
    ctx.textarea().element.focus();
    document.dispatchEvent(dictationChord());
    await flushPromises();
    expect(engine.handlers).toBeNull();
  });

  it("does not start while an IME is composing", async () => {
    const ctx = voiceSetup();
    await flushPromises();
    ctx.textarea().element.dispatchEvent(new Event("compositionstart"));
    await mic(ctx.wrapper).trigger("click");
    await flushPromises();
    expect(engine.handlers).toBeNull();
  });

  it("keeps focus on a keyboard press and returns it to the box after a pointer press", async () => {
    const ctx = voiceSetup();
    await flushPromises();
    const button = mic(ctx.wrapper).element as HTMLElement;
    button.focus();
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    await flushPromises();
    expect(document.activeElement).toBe(button);
    engine.handlers!.onStart();
    await flushPromises();
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await flushPromises();
    expect(document.activeElement).toBe(ctx.textarea().element);
  });
});

describe("issue 17506: hidden chips, edit and resend, queue by mouse", () => {
  const TIME: ContextChip = {
    id: "time-1",
    kind: "time",
    label: raw("Last 15 minutes"),
    sizeBytes: 0,
    provenance: "mention",
    sent: "whitelist",
  };

  function withTray() {
    fake.current = fakeAssistant();
    const store = fake.current.store;
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    const wrapper = mount(AssistantComposer, {
      props: { sid },
      slots: { chips: () => h(AssistantContextTray, { sid }) },
      global: { plugins: [fakeRouter(), fakeVuex()] },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    return { wrapper, store, sid };
  }

  it("#1: keeps a door's chip visible and removable under the In: chat notice, and a second click adds nothing", async () => {
    const { wrapper, store, sid } = withTray();
    const session = store.state.sessions[sid];
    session.title = raw("Checkout errors");
    session.messages.push(
      { role: "user", content: raw("why?") },
      { role: "assistant", content: raw("Because") },
    );
    session.turnMeta.startedAt = Date.now();
    store.stage(sid, { chips: [ROW], mode: "append" });
    store.stage(sid, { chips: [ROW], mode: "append" });
    await flushPromises();
    expect(wrapper.get(NOTICE).attributes("data-notice")).toBe("thread");
    const chips = wrapper.get('[data-test="assistant-composer-strip-chips"]');
    expect(chips.findAll('[data-test="assistant-context-chip-log_row"]')).toHaveLength(1);
    expect(
      wrapper.get(NOTICE).element.compareDocumentPosition(chips.element) & FOLLOWING,
    ).toBeTruthy();
    await chips.get('[data-test="assistant-context-chip-remove"]').trigger("click");
    await flushPromises();
    expect(store.state.sessions[sid].composer.chips).toEqual([]);
  });

  it("#18: keeps Send off on an empty box whose only staged chip is the hidden time", async () => {
    const { wrapper, store, sid } = setup();
    store.addChip(sid, TIME);
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-composer-strip"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="assistant-send"]').attributes("aria-disabled")).toBe("true");
    expect(wrapper.get('[data-test="assistant-composer"]').attributes("data-state")).toBe("empty");
  });

  describe("#2: Edit and resend", () => {
    async function editing() {
      const ctx = setup();
      const { store, sid, textarea } = ctx;
      store.state.sessions[sid].messages.push(
        { role: "user", content: raw("why 5xx?") },
        { role: "assistant", content: raw("Because") },
      );
      await type(textarea(), "my draft");
      store.addChip(sid, ROW);
      store.startEdit(sid, { text: "why 5xx?", chips: [], images: [], from: 1 });
      await flushPromises();
      return ctx;
    }

    it("says which message is being edited, with a Cancel that brings the draft back", async () => {
      const { wrapper, store, sid } = await editing();
      expect(store.state.sessions[sid].composer.text).toBe("why 5xx?");
      expect(store.state.sessions[sid].composer.chips).toEqual([]);
      expect(wrapper.get(NOTICE).attributes("data-notice")).toBe("edit");
      expect(wrapper.get('[data-test="assistant-composer-notice-title"]').text()).toBe(
        "Editing message 1",
      );
      await wrapper.get('[data-test="assistant-composer-notice-editCancel"]').trigger("click");
      await flushPromises();
      expect(store.state.sessions[sid].composer.text).toBe("my draft");
      expect(store.state.sessions[sid].composer.chips.map((chip) => chip.id)).toEqual(["row-1"]);
      expect(store.state.sessions[sid].composer.editing).toBeUndefined();
      expect(wrapper.find(NOTICE).exists()).toBe(false);
    });

    it("sends through editResend with its source, then brings the draft back", async () => {
      const { wrapper, store, sid, textarea, send } = await editing();
      const editResend = vi.spyOn(store, "editResend");
      await type(textarea(), "why 5xx on checkout?");
      await wrapper.get('[data-test="assistant-send"]').trigger("click");
      await flushPromises();
      expect(send).not.toHaveBeenCalled();
      expect(editResend).toHaveBeenCalledWith(sid, {
        text: "why 5xx on checkout?",
        chips: [],
        images: [],
        editedFrom: 1,
      });
      expect(store.state.sessions[sid].composer.text).toBe("my draft");
      expect(store.state.sessions[sid].composer.editing).toBeUndefined();
    });

    it("leaves edit mode on Escape, as Cancel does", async () => {
      const { store, sid, textarea } = await editing();
      const escape = new KeyboardEvent("keydown", { key: "Escape" });
      Object.defineProperty(escape, "target", { value: textarea().element });
      expect(runEscapeLadder(escape)).toBe(true);
      await flushPromises();
      expect(store.state.sessions[sid].composer.text).toBe("my draft");
    });
  });

  describe("#6: queue by mouse while an answer runs", () => {
    const running = (store: ReturnType<typeof setup>["store"], sid: string) => {
      store.state.sessions[sid].turn = { state: "responding" } as never;
      store.state.sessions[sid].turnMeta.serverTurnId = "0199e7b2-6f0c-7a3e-a1b2-c3d4e5f60718";
    };

    it("puts a Queue button beside Stop once the box holds text, and it queues", async () => {
      const { wrapper, store, sid, textarea, send } = setup();
      running(store, sid);
      await flushPromises();
      expect(wrapper.find('[data-test="assistant-queue"]').exists()).toBe(false);
      await type(textarea(), "next");
      const queue = wrapper.get('[data-test="assistant-queue"]');
      expect(queue.attributes("aria-label")).toBe("Queue message");
      expect(
        queue.element.compareDocumentPosition(wrapper.get('[data-test="assistant-stop"]').element) &
          FOLLOWING,
      ).toBeTruthy();
      await queue.trigger("click");
      await flushPromises();
      expect(queuedOf(sid).map((item) => item.text)).toEqual(["next"]);
      expect(send).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="assistant-queue"]').exists()).toBe(false);
      expect(document.activeElement).toBe(textarea().element);
    });

    it("queues a message with an attachment too, which waits for the answer to end", async () => {
      const { wrapper, store, sid, textarea } = setup();
      running(store, sid);
      store.addChip(sid, ROW);
      await type(textarea(), "look at this");
      await wrapper.get('[data-test="assistant-queue"]').trigger("click");
      await flushPromises();
      expect(queuedOf(sid).map((item) => item.text)).toEqual(["look at this"]);
    });
  });
});
