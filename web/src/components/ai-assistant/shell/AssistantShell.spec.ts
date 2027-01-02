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

import { QueryClient } from "@tanstack/vue-query";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed, defineComponent, inject, ref, shallowRef } from "vue";

import type { AssistantCapability, GateCode, Starter } from "@/composables/assistant";
import {
  assistantSessionSourceKey,
  leaveFullTabHandoff,
  takeFullTabHandoff,
  viewedChatSids,
} from "@/composables/assistant/pure";
import { toast } from "@/lib/feedback/Toast/useToast";
import { CREDIT_NOTICE_PREFIX } from "@/composables/assistant/useAssistantCredits";
import { MAX_CHIP_BYTES } from "@/composables/assistant";
import type { HistoryDeps } from "@/composables/assistant/useAssistantHistory";
import { usePaidOverageConsent } from "@/composables/usePaidOverageConsent";
import assistant from "@/services/assistant";
import { assistantKeys } from "@/services/assistant.querykeys";
import { raw } from "@/types/i18n";

import {
  fakeAssistant,
  fakeRouter,
  fakeVuex,
  hintBus,
  historyStubs,
  fakeRuns,
} from "../__tests__/fakeAssistant";
import AssistantShareControl from "../share/AssistantShareControl.vue";
import AssistantThreadHeader from "../thread/AssistantThreadHeader.vue";
import AssistantShell, {
  SHELL_ROUTE_CONTEXT,
  STEP_ANNOUNCE_MS,
  type AssistantShellProps,
  type ShellRouteState,
} from "./AssistantShell.vue";
import {
  closeLockedPanel,
  lockedPanelMoved,
  openLockedPanel,
  useLockedPanel,
} from "./shellHelpers";
import { setRuntimeHandle } from "@/composables/assistant/runtimeHandle";

import brandLocale from "@/locales/languages/en-US.json";
import {
  packDigestChip,
  PACK_DIGEST_CHIP_ID,
  resetDigestDismissalsForTests,
} from "@/components/ai-assistant/welcome/starterWelcome";

// The setup stubs ResizeObserver, so unstubAllGlobals drops it; messages measure with it.
const SETUP_RESIZE_OBSERVER = globalThis.ResizeObserver;
function unstubGlobals(): void {
  vi.unstubAllGlobals();
  globalThis.ResizeObserver = SETUP_RESIZE_OBSERVER;
}

const brandNames = brandLocale.brand;

const STARTER: Starter = {
  id: "s1",
  kind: "page",
  label: raw("Why did errors spike?"),
  prompt: "Why did errors spike?",
  chips: [],
  dataTest: "assistant-starter-0",
};

const { fake, starters, creditUsage } = vi.hoisted(() => ({
  fake: { current: null as any },
  starters: vi.fn(),
  creditUsage: { current: null as null | Record<string, unknown> },
}));

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantStore: () => fake.current.store,
  useAssistantHistory: () => fake.current.history,
  useAssistantCapability: () => fake.current.handle,
  useAssistantCredits: () => ({
    usage: computed(() => creditUsage.current),
    overage: computed(() => null),
    status: computed(() => (creditUsage.current ? "ready" : "error")),
    canManage: computed(() => true),
    refusal: computed(() => ({})),
    retry: vi.fn(),
  }),
  useAssistantStarters: (...args: unknown[]) => {
    starters(...args);
    return {
      starters: computed(() => [STARTER]),
      loading: computed(() => false),
      scope: computed(() => ({ org: "default", streamCount: 3, timeRange: null, canWrite: "yes" })),
    };
  },
}));
// Packs stay off unless a spec turns them on; the offer is a double that hands the shell a digest.
const packs = vi.hoisted(() => ({ enabled: false, digest: null as string | null }));
vi.mock("@/constants/starterPacks", () => ({
  get STARTER_PACKS_ENABLED() {
    return packs.enabled;
  },
}));
vi.mock("@/components/starterPacks/StarterPackCatalogGate.vue", async () => {
  const { defineComponent } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      setup:
        (_props, { slots }) =>
        () =>
          slots.default?.(),
    }),
  };
});
vi.mock("@/components/starterPacks/StarterPackOffer.vue", async () => {
  const { defineComponent, h, onBeforeUnmount } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      name: "StarterPackOffer",
      props: { org: String, variant: String, visible: Boolean },
      emits: ["digest"],
      setup(_props, { emit }) {
        emit("digest", packs.digest);
        onBeforeUnmount(() => emit("digest", null));
        return () => h("div", { "data-test": "assistant-pack-offer" });
      },
    }),
  };
});
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: vi.fn(),
}));
vi.mock("@/services/assistantAnalytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/assistantAnalytics")>()),
  trackAssistant: vi.fn(),
}));
const toolsets = vi.hoisted(() => ({ state: "enabled" as "enabled" | "locked" | "hidden" }));

// The memory panel ships with toolsets, an enterprise feature.
vi.mock("@/utils/enterpriseFeatures", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/enterpriseFeatures")>();
  return {
    ...actual,
    aiToolsetsState: () => toolsets.state,
    checkFeatureAccess: (key: Parameters<typeof actual.checkFeatureAccess>[0], ctx: any) =>
      key === "aiToolsets"
        ? { ...actual.checkFeatureAccess(key, ctx), allowed: true }
        : actual.checkFeatureAccess(key, ctx),
  };
});

function setup(
  props: Partial<AssistantShellProps> = {},
  gate: GateCode = "available",
  over: Partial<AssistantCapability> = {},
  routed?: ShellRouteState,
  historyDeps: Partial<HistoryDeps> = {},
  prepare?: (store: ReturnType<typeof fakeAssistant>["store"]) => void,
) {
  fake.current = fakeAssistant(gate, over, {}, 80, false, historyDeps);
  prepare?.(fake.current.store);
  const router = fakeRouter();
  const routeState = ref<ShellRouteState>(routed ?? "idle");
  const newChat = vi.fn();
  const wrapper = mount(AssistantShell, {
    props: { placement: "sidebar", ...props },
    slots: {
      transcript: '<div data-test="assistant-transcript">transcript</div>',
      composer: '<div data-test="assistant-composer">composer</div>',
    },
    global: {
      plugins: [router, fakeVuex()],
      provide: routed ? { [SHELL_ROUTE_CONTEXT as symbol]: { state: routeState, newChat } } : {},
    },
    attachTo: document.body,
  });
  return {
    wrapper,
    router,
    store: fake.current.store,
    capability: fake.current.capability,
    newChat,
    routeState,
  };
}

const root = (wrapper: any) => wrapper.get("[data-assistant-root]");

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  starters.mockClear();
});

afterEach(() => {
  document.body.innerHTML = "";
  closeLockedPanel();
});

describe("AssistantShell landmark", () => {
  it(`is an aside named ${brandNames.autobot} in the sidebar, masked for session replay`, () => {
    const el = root(setup().wrapper);
    expect(el.element.tagName).toBe("ASIDE");
    expect(el.attributes("aria-label")).toBe(`${brandNames.autobot}`);
    expect(el.attributes("data-dd-privacy")).toBe("mask");
    expect(el.attributes("data-test")).toBe("assistant-shell-sidebar");
    expect(el.attributes("data-placement")).toBe("sidebar");
  });

  it("is a named region in the full view and no landmark inside the sheet's dialog", () => {
    const full = root(setup({ placement: "full", density: "roomy" }).wrapper);
    expect(full.element.tagName).toBe("SECTION");
    expect(full.attributes("role")).toBe("region");
    expect(full.attributes("aria-label")).toBe(`${brandNames.autobot}`);
    document.body.innerHTML = "";
    const sheet = root(setup({ sheet: true }).wrapper);
    expect(sheet.element.tagName).toBe("DIV");
    expect(sheet.attributes("aria-label")).toBeUndefined();
  });
});

describe("AssistantShell states", () => {
  it("performs no store write on mount", () => {
    fake.current = fakeAssistant();
    const before = JSON.stringify(fake.current.store.state);
    const wrapper = mount(AssistantShell, {
      props: { placement: "sidebar" },
      global: { plugins: [fakeRouter(), fakeVuex()] },
    });
    expect(JSON.stringify(fake.current.store.state)).toBe(before);
    wrapper.unmount();
  });

  it("hosts the inline gate on G2 with close and the full-view move, no composer or welcome", () => {
    openLockedPanel(null);
    const { wrapper } = setup({}, "no_permission");
    expect(root(wrapper).attributes("data-state")).toBe("gate");
    expect(wrapper.find('[data-gate="no_permission"][data-size="inline"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-shell-close"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-shell-open-in-full-view"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-composer"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-welcome"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-shell-title"]').exists()).toBe(false);
    expect(starters).not.toHaveBeenCalled();
  });

  it("keeps a chat and its draft on screen when access goes mid-session (D7 decision 1)", async () => {
    const { wrapper, store, capability } = setup();
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      messages: [{ role: "user", content: raw("why?") }],
    });
    store.setActive(sid);
    capability.value = { ...capability.value, gate: "no_permission" };
    await flushPromises();
    expect(root(wrapper).attributes("data-state")).toBe("conversation");
    expect(wrapper.find('[data-gate="no_permission"]').exists()).toBe(false);
  });

  it("shows a read-only role its own chat with no composer", async () => {
    const { wrapper, store, capability } = setup();
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      messages: [{ role: "user", content: raw("why?") }],
    });
    store.setActive(sid);
    capability.value = { ...capability.value, gate: "no_permission", canReadHistory: true };
    await flushPromises();
    expect(root(wrapper).attributes("data-state")).toBe("conversation");
    expect(wrapper.find('[data-test="assistant-composer"]').exists()).toBe(false);
  });

  it("opens the locked sidebar's full view in a new tab and closes the panel", async () => {
    openLockedPanel(null);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { wrapper, router } = setup({}, "no_permission");
    const before = router.currentRoute.value.fullPath;
    await wrapper.get('[data-test="assistant-shell-open-in-full-view"]').trigger("click");
    await flushPromises();
    expect(useLockedPanel().value).toBeNull();
    expect(open).toHaveBeenCalledWith(expect.stringContaining("/assistant"), "_blank");
    expect(router.currentRoute.value.fullPath).toBe(before);
    open.mockRestore();
  });

  it("moves the locked phone sheet to the full view's hero in this tab", async () => {
    openLockedPanel(null);
    const { wrapper, router } = setup({ sheet: true }, "no_permission");
    await wrapper.get('[data-test="assistant-shell-open-in-full-view"]').trigger("click");
    await flushPromises();
    expect(lockedPanelMoved()).toBe(true);
    expect(router.currentRoute.value.name).toBe("assistant");
  });

  it("clears the locked panel whatever × closes", async () => {
    const { wrapper, store } = setup();
    openLockedPanel(null);
    store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.open({ kind: "sidebar" }, { focus: "none" });
    await wrapper.get('[data-test="assistant-shell-close"]').trigger("click");
    expect(useLockedPanel().value).toBeNull();
    expect(store.state.shell.placement.kind).toBe("hidden");
  });

  it("says why when the user opens the locked sidebar", async () => {
    const { wrapper } = setup({}, "no_permission");
    openLockedPanel(null);
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-status-region"]').text()).toBe(
      `${brandNames.autobot} isn't available to your role.`,
    );
  });

  it("shows the transcript-shaped skeleton while a chat loads", () => {
    const { wrapper } = setup({ placement: "full" }, "available", {}, "loading");
    const loading = wrapper.get('[data-test="assistant-shell-loading"]');
    expect(
      loading.findAll('[data-test="assistant-transcript-skeleton-line"]').length,
    ).toBeGreaterThan(0);
    expect(loading.text()).toContain("Loading your chat…");
    expect(wrapper.find('[data-test="assistant-welcome"]').exists()).toBe(false);
  });

  it("offers a new chat when the routed chat isn't available", async () => {
    const { wrapper, newChat } = setup({ placement: "full" }, "available", {}, "not_found");
    const empty = wrapper.get('[data-test="assistant-shell-not-found"]');
    expect(empty.text()).toContain("This chat isn't available");
    await empty.get("button").trigger("click");
    expect(newChat).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-test="assistant-composer"]').exists()).toBe(false);
  });

  it("renders the context tray only inside the composer frame, never as a row of its own (D4 §3.1)", () => {
    const { wrapper } = setup();
    expect(root(wrapper).attributes("data-assistant-surface")).toBe("");
    expect(wrapper.find('[data-test="assistant-composer"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-context-tray"]').exists()).toBe(false);
  });

  it("opens the empty side panel and a window on the same starters as the full view", () => {
    for (const placement of ["sidebar", "window"] as const) {
      const { wrapper } = setup({ placement, sid: placement === "window" ? null : undefined });
      expect(root(wrapper).attributes("data-state")).toBe("empty");
      const welcome = wrapper.get('[data-test="assistant-welcome"]');
      expect(welcome.attributes("data-variant")).toBe("compact");
      expect(welcome.find('[data-test="assistant-starter-0"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="assistant-shell-empty"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="assistant-composer"]').exists()).toBe(true);
      wrapper.unmount();
      document.body.innerHTML = "";
    }
    expect(starters).toHaveBeenCalledTimes(2);
  });

  it("puts the first-chat block under the full page's centred composer, and none in a side panel", async () => {
    const full = setup({ placement: "full", density: "roomy" });
    await flushPromises();
    const lower = full.wrapper.get('[data-test="assistant-shell-lower"]');
    const below = full.wrapper.getComponent({ name: "AssistantNewChatBelow" });
    expect(lower.element.contains(below.element)).toBe(true);
    expect(
      lower.get('[data-test="assistant-composer"]').element.compareDocumentPosition(below.element) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const welcome = full.wrapper.get('[data-test="assistant-welcome"]');
    expect(welcome.find('[data-test^="assistant-starter-"]').exists()).toBe(false);
    full.wrapper.unmount();
    document.body.innerHTML = "";
    const side = setup({ placement: "sidebar" });
    await flushPromises();
    expect(side.wrapper.findComponent({ name: "AssistantNewChatBelow" }).exists()).toBe(false);
  });

  it("shows the welcome on the dock's empty chat and stages a starter without sending", async () => {
    const { wrapper, store } = setup({ placement: "docked" });
    expect(root(wrapper).attributes("data-state")).toBe("empty");
    expect(wrapper.find('[data-test="assistant-welcome"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-composer"]').exists()).toBe(true);
    const send = vi.spyOn(store, "send");
    await wrapper.get('[data-test="assistant-starter-0"]').trigger("click");
    const sid = store.state.shell.activeSid;
    expect(store.state.sessions[sid].composer.text).toBe("Why did errors spike?");
    expect(send).not.toHaveBeenCalled();
  });

  const MEMORY = '[data-test="ai-memory-panel-btn"]';

  it.each([
    ["the side panel", { placement: "sidebar" }],
    ["a phone's sheet", { placement: "sidebar", sheet: true }],
    ["the docked panel", { placement: "docked" }],
    ["a floating window", { placement: "window" }],
  ] as [string, Partial<AssistantShellProps>][])(
    "offers memory as a header button in %s, before a chat exists and in one, never in the chat's menu",
    async (_where, props) => {
      const { wrapper, store } = setup(props);
      const chrome = wrapper.get("[data-assistant-chrome]");
      expect(root(wrapper).attributes("data-state")).toBe("empty");
      expect(chrome.get(MEMORY).attributes("aria-label")).toBe(
        `${brandLocale.brand.autobot} Memory`,
      );
      await chrome.get(MEMORY).trigger("click");
      await flushPromises();
      expect(document.body.querySelector('[data-test="ai-memory-panel"]')).not.toBeNull();
      await chrome.get(MEMORY).trigger("click");
      const sid = store.createSession({
        origin: { entryKind: "header_button", objectKind: "none", container: "docked" },
      });
      store.state.sessions[sid].messages.push({ role: "user", content: raw("hi") });
      await flushPromises();
      expect(chrome.findAll(MEMORY)).toHaveLength(1);
      await chrome.get('[data-test="assistant-thread-more"]').trigger("click");
      await flushPromises();
      const menu = document.body.querySelector<HTMLElement>('[role="menu"]');
      expect(menu?.textContent).toContain("Rename");
      expect(menu?.textContent).not.toContain("Memory");
      wrapper.unmount();
    },
  );

  it("gives an empty chat no More menu, since memory no longer needs one", () => {
    const { wrapper } = setup({ placement: "docked" });
    expect(root(wrapper).attributes("data-state")).toBe("empty");
    expect(wrapper.find('[data-test="assistant-thread-more"]').exists()).toBe(false);
  });

  it("keeps memory within reach of a chat that could not be found, but not of a closed gate", () => {
    const missing = setup({ placement: "sidebar" }, "available", {}, "not_found");
    expect(missing.wrapper.findAll(MEMORY)).toHaveLength(1);
    missing.wrapper.unmount();
    const off = setup({ placement: "sidebar" }, "off_for_org");
    expect(root(off.wrapper).attributes("data-state")).toBe("gate");
    expect(off.wrapper.find(MEMORY).exists()).toBe(false);
  });

  it("returns focus to the memory button when Escape closes its panel", async () => {
    const { wrapper } = setup({ placement: "docked" });
    const button = wrapper.get<HTMLElement>(MEMORY);
    button.element.focus();
    await button.trigger("click");
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve));
    const panel = document.body.querySelector<HTMLElement>('[data-test="ai-memory-panel"]')!;
    expect(document.activeElement).toBe(panel);
    panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve));
    expect(document.body.querySelector('[data-test="ai-memory-panel"]')).toBeNull();
    expect(document.activeElement).toBe(button.element);
    wrapper.unmount();
  });

  it.each(["locked", "hidden"] as const)(
    "leaves memory out while the toolsets license is %s",
    (state) => {
      toolsets.state = state;
      try {
        expect(setup({ placement: "docked" }).wrapper.find(MEMORY).exists()).toBe(false);
      } finally {
        toolsets.state = "enabled";
      }
    },
  );

  it("renders the transcript slot once messages exist", async () => {
    const { wrapper, store } = setup();
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.state.sessions[sid].messages.push({ role: "user", content: raw("hi") });
    await flushPromises();
    expect(root(wrapper).attributes("data-state")).toBe("conversation");
    expect(wrapper.find('[data-test="assistant-transcript"]').exists()).toBe(true);
  });

  it("keeps a live composer with the unknown-role notice", () => {
    const { wrapper } = setup({}, "available", { canChat: "unknown" });
    expect(wrapper.get('[data-test="assistant-gate-unknown-notice"]').text()).toBe(
      `Your role may not include ${brandNames.autobot}. If sending fails, ask an admin.`,
    );
    expect(wrapper.find('[data-test="assistant-composer"]').exists()).toBe(true);
  });

  it("keeps the composer and offers Try again when the agent is down without B-06", async () => {
    const { wrapper, store } = setup({}, "unhealthy");
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    const retry = vi.spyOn(store, "retry").mockResolvedValue({ state: "done", saved: "local" });
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-shell-unhealthy-notice"]').text()).toContain(
      `${brandNames.autobot} isn't responding. Your last message wasn't answered.`,
    );
    expect(wrapper.find('[data-test="assistant-composer"]').exists()).toBe(true);
    await wrapper.get('[data-test="assistant-shell-unhealthy-notice-retry"]').trigger("click");
    expect(retry).toHaveBeenCalledWith(sid);
  });

  it("holds Try again under another tab's approval lock and says why when pressed", async () => {
    setRuntimeHandle({
      context: shallowRef(null),
      lifecycle: {
        signedOutElsewhere: computed(() => false),
        otherAccountSignedIn: computed(() => false),
        turnLock: () => "approval_elsewhere",
      },
    } as never);
    const { wrapper, store } = setup({}, "unhealthy");
    store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    const retry = vi.spyOn(store, "retry");
    await flushPromises();
    const button = wrapper.get('[data-test="assistant-shell-unhealthy-notice-retry"]');
    expect(button.attributes("aria-disabled")).toBe("true");
    await button.trigger("click");
    await flushPromises();
    expect(retry).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("Waiting for your approval in another tab");
    setRuntimeHandle(null);
  });

  it("swaps the composer for the gate only when B-06 reports the agent down", () => {
    const { wrapper } = setup({}, "unhealthy", { source: "capabilities" });
    expect(wrapper.find('[data-test="assistant-shell-unhealthy-notice"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-composer"]').exists()).toBe(false);
    expect(wrapper.find('[data-gate="unhealthy"][data-size="inline"]').exists()).toBe(true);
  });

  it("keeps the composer while the chat shows its own failure, so the outage is said once (#43)", async () => {
    const { wrapper, store } = setup({}, "unhealthy", { source: "capabilities" });
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.state.sessions[sid].messages.push({ role: "user", content: raw("why?"), turnId: "t1" });
    store.state.sessions[sid].turn = {
      state: "failed",
      error: {
        code: "agent_unavailable",
        phase: "post_admission",
        retryable: true,
        action: "retry",
      },
    };
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-composer"]').exists()).toBe(true);
    expect(wrapper.find('[data-gate="unhealthy"]').exists()).toBe(false);
  });

  it("keeps the composer while a Retry is queued or connecting, not only once it failed (#43)", async () => {
    const { wrapper, store } = setup({}, "unhealthy", { source: "capabilities" });
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.state.sessions[sid].messages.push({ role: "user", content: raw("why?"), turnId: "t1" });
    for (const state of ["queued", "connecting", "idle"] as const) {
      store.state.sessions[sid].turn = { state };
      await flushPromises();
      expect(wrapper.find('[data-test="assistant-composer"]').exists(), state).toBe(true);
      expect(wrapper.find('[data-gate="unhealthy"]').exists(), state).toBe(false);
    }
  });
});

describe("AssistantShell chrome and focus", () => {
  it("keeps one bar with the move group and close, on the query toolbars' row height in the sidebar", () => {
    const { wrapper } = setup();
    expect(wrapper.find('[data-test="assistant-shell-place-full"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-shell-place-window"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-shell-place-sidebar"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-density-switch"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-layout-button"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="assistant-shell-close"]').attributes("aria-label")).toBe(
      `Close ${brandNames.autobot}`,
    );
    expect(wrapper.get('[data-test="assistant-shell-chrome"]').classes()).toContain(
      "h-toolbar-row",
    );
    document.body.innerHTML = "";
    const sheet = setup({ sheet: true }).wrapper;
    expect(sheet.find('[data-test="assistant-shell-place-window"]').exists()).toBe(false);
    expect(sheet.get('[data-test="assistant-shell-chrome"]').classes()).toContain("h-11");
    document.body.innerHTML = "";
    const docked = setup({ placement: "docked" }).wrapper;
    expect(docked.find('[data-test="assistant-shell-close"]').exists()).toBe(true);
    expect(docked.get('[data-test="assistant-shell-chrome"]').classes()).toContain("h-10");
  });

  it("draws its controls as icons in the chat's corner when bare, and keeps the bar by default", async () => {
    const { wrapper, store } = setup({ placement: "full", bare: true });
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "full_view" },
    });
    store.state.sessions[sid].messages.push({ role: "user", content: raw("hi") });
    await flushPromises();
    const chrome = wrapper.get("[data-assistant-chrome]");
    expect(chrome.classes()).toEqual(expect.arrayContaining(["border-b", "border-border-subtle"]));
    expect(chrome.get('[data-test="assistant-thread-heading"]').attributes("aria-level")).toBe("1");
    expect(chrome.find('[data-test="assistant-thread-title-button"]').exists()).toBe(false);
    expect(chrome.find('[data-test="assistant-thread-more"]').exists()).toBe(true);
    expect(chrome.find('[data-test="assistant-context-sees"]').exists()).toBe(false);
    // Home's full page offers the same moves as every other header.
    expect(chrome.find('[data-test^="assistant-shell-place-"]').exists()).toBe(true);
    expect(chrome.find('[data-test="assistant-thread-new"]').exists()).toBe(true);
    expect(chrome.find('[data-test="assistant-open-as-button"]').exists()).toBe(false);
    expect(chrome.get('[data-test="assistant-thread-more"]').attributes("aria-label")).toBe(
      "More actions",
    );
    expect(wrapper.find('[data-test="assistant-transcript"]').exists()).toBe(true);
    document.body.innerHTML = "";
    const full = setup({ placement: "full" });
    const own = full.store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "full_view" },
    });
    full.store.state.sessions[own].messages.push({ role: "user", content: raw("hi") });
    await flushPromises();
    expect(full.wrapper.find('[data-test="assistant-thread-title-button"]').exists()).toBe(true);
    expect(full.wrapper.find('[data-test="assistant-thread-more"]').exists()).toBe(false);
    expect(full.wrapper.get('[data-test="assistant-shell-chrome"]').classes()).toContain(
      "border-b",
    );
  });

  it("gives a new full-page chat the draft its opener tab left for it, once", async () => {
    leaveFullTabHandoff({
      userOrgKey: "k1",
      target: null,
      text: "why 5xx?",
      chips: [],
      at: Date.now(),
    });
    const { store } = setup({ placement: "full" });
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "full_view" },
    });
    await flushPromises();
    expect(store.state.sessions[sid].composer.text).toBe("why 5xx?");
    expect(takeFullTabHandoff("k1", sid, true)).toBeNull();
  });

  it("holds the card its opener handed over, so the chat can be answered in this tab", async () => {
    const block = { id: "apr_1", tool: "CreateDowntime", expiresAt: Date.now() + 60_000 };
    let take: ReturnType<typeof vi.fn> | undefined;
    let sid = "";
    setup({ placement: "full" }, "available", {}, undefined, {}, (store) => {
      sid = store.createSession({
        origin: { entryKind: "header_button", objectKind: "none", container: "full_view" },
      });
      take = vi.spyOn(fake.current.history, "takeHandedCard").mockImplementation(() => {});
      leaveFullTabHandoff({
        userOrgKey: "k1",
        target: sid,
        text: "",
        chips: [],
        card: { turnId: "t1", block: block as never },
        at: Date.now(),
      });
    });
    await flushPromises();
    expect(take).toHaveBeenCalledWith(sid, "t1", block);
  });

  it("gives the new full-page chat its opener's photos and agent pick", async () => {
    const image = {
      id: "i1",
      data: "AAAA",
      mimeType: "image/png" as const,
      filename: "a.png",
      size: 3,
    };
    leaveFullTabHandoff({
      userOrgKey: "k1",
      target: null,
      text: "what is this?",
      chips: [],
      images: [image],
      agentId: "sre",
      at: Date.now(),
    });
    const { store } = setup({ placement: "full" });
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "full_view" },
    });
    await flushPromises();
    expect(store.state.sessions[sid].composer.images.map((i) => i.data)).toEqual(["AAAA"]);
    expect(store.state.sessions[sid].agentId).toBe("sre");
  });

  it("lifts the minimised chips above the full page's composer, and drops the lift on leaving", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly cb: () => void) {}
        observe(): void {
          this.cb();
        }
        disconnect(): void {}
      },
    );
    const { wrapper, store } = setup({ placement: "full" });
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "full_view" },
    });
    store.state.sessions[sid].messages.push({ role: "user", content: raw("hi") });
    await flushPromises();
    const lower = wrapper.get('[data-test="assistant-shell-lower"]').element as HTMLElement;
    Object.defineProperty(lower, "clientHeight", { configurable: true, value: 160 });
    lower.getBoundingClientRect = () => ({ top: window.innerHeight - 160 }) as DOMRect;
    window.dispatchEvent(new Event("resize"));
    expect(document.documentElement.style.getPropertyValue("--o-tray-lift")).toBe(
      String(160 / 16 + 0.5),
    );
    wrapper.unmount();
    expect(document.documentElement.style.getPropertyValue("--o-tray-lift")).toBe("");
    unstubGlobals();
  });

  it("leaves the full page by navigating, so it has no ×", () => {
    const { wrapper } = setup({ placement: "full" });
    expect(wrapper.find('[data-test="assistant-shell-place-sidebar"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-shell-place-full"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-shell-close"]').exists()).toBe(false);
  });

  it("closes through the store from ×, keeping the session", async () => {
    const { wrapper, store } = setup();
    store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.open({ kind: "sidebar" }, { focus: "none" });
    const sid = store.state.shell.activeSid;
    await wrapper.get('[data-test="assistant-shell-close"]').trigger("click");
    expect(store.state.shell.placement.kind).toBe("hidden");
    expect(store.state.sessions[sid]).toBeDefined();
  });

  it("moves focus into the visible container once on an explicit open and announces it", async () => {
    const { wrapper, store } = setup();
    store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.open({ kind: "sidebar" }, { focus: "composer" });
    await flushPromises();
    expect(document.activeElement).toBe(root(wrapper).element);
    expect(wrapper.get('[data-test="assistant-status-region"]').text()).toBe(
      `${brandNames.autobot} opened.`,
    );
  });

  it("says nothing on a silent open", async () => {
    const { wrapper, store } = setup();
    store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.open({ kind: "sidebar" }, { focus: "none" });
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-status-region"]').text()).toBe("");
  });

  it("speaks the store's turn announcements for the session it shows", async () => {
    const { wrapper, store } = setup();
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.open({ kind: "sidebar" }, { focus: "none" });
    store.announce(sid, "assistant.turn.done");
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-status-region"]').text()).toBe("Done");
  });
});

describe("AssistantShell mounted after the open", () => {
  const origin = { entryKind: "header_button", objectKind: "none", container: "sidebar" } as const;
  const mountShell = () =>
    mount(AssistantShell, {
      props: { placement: "sidebar" },
      global: { plugins: [fakeRouter(), fakeVuex()] },
      attachTo: document.body,
    });
  const pageButton = (name: string) => {
    const el = document.createElement("button");
    el.dataset.test = name;
    document.body.appendChild(el);
    return el;
  };
  const openFrom = (invoker: HTMLElement | null, focus: "composer" | "none" = "composer") => {
    invoker?.focus();
    fake.current!.store.open({ kind: "sidebar" }, { focus });
  };

  beforeEach(() => {
    fake.current = fakeAssistant();
    fake.current.store.createSession({ origin });
  });

  it("takes the focus an open asked for before the host loaded, and announces it", async () => {
    openFrom(pageButton("header"));
    const wrapper = mountShell();
    await flushPromises();
    expect(document.activeElement).toBe(
      wrapper.get('[data-test="assistant-composer-field"]').element,
    );
    expect(wrapper.get('[data-test="assistant-status-region"]').text()).toBe(
      `${brandNames.autobot} opened.`,
    );
  });

  it("leaves focus on a page control the reader moved to while the host loaded", async () => {
    openFrom(pageButton("header"));
    const other = pageButton("other");
    other.focus();
    const wrapper = mountShell();
    await flushPromises();
    expect(document.activeElement).toBe(other);
    expect(wrapper.get('[data-test="assistant-status-region"]').text()).toBe("");
  });

  it("retires a request it turned down, so a later remount never replays it", async () => {
    const header = pageButton("header");
    openFrom(header);
    pageButton("other").focus();
    const first = mountShell();
    await flushPromises();
    expect(first.get('[data-test="assistant-status-region"]').text()).toBe("");
    first.unmount();
    header.focus();
    const again = mountShell();
    await flushPromises();
    expect(document.activeElement).toBe(header);
    expect(again.get('[data-test="assistant-status-region"]').text()).toBe("");
  });

  it("retires a request turned down during the mount tick as well", async () => {
    const header = pageButton("header");
    openFrom(header);
    const first = mountShell();
    pageButton("other").focus();
    await flushPromises();
    first.unmount();
    header.focus();
    const again = mountShell();
    await flushPromises();
    expect(document.activeElement).toBe(header);
    expect(again.get('[data-test="assistant-status-region"]').text()).toBe("");
  });

  it("drops a request that a later silent open superseded", async () => {
    openFrom(null);
    openFrom(null, "none");
    const wrapper = mountShell();
    await flushPromises();
    expect(wrapper.element.contains(document.activeElement)).toBe(false);
    expect(wrapper.get('[data-test="assistant-status-region"]').text()).toBe("");
  });

  it("drops the request when focus moves away during the mount tick", async () => {
    const header = pageButton("header");
    openFrom(header);
    const other = pageButton("other");
    const wrapper = mountShell();
    other.focus();
    await flushPromises();
    expect(document.activeElement).toBe(other);
    expect(wrapper.get('[data-test="assistant-status-region"]').text()).toBe("");
  });

  it("never serves the same request again when the shell remounts", async () => {
    openFrom(null);
    mountShell().unmount();
    await flushPromises();
    const outside = pageButton("outside");
    outside.focus();
    const again = mountShell();
    await flushPromises();
    expect(document.activeElement).toBe(outside);
    expect(again.get('[data-test="assistant-status-region"]').text()).toBe("");
  });
});

describe("AssistantShell rows ⑤–⑦ (WP-05)", () => {
  // A live composer left mounted keeps reacting to the next test's chat of the same id.
  const mounted: { unmount(): void }[] = [];
  afterEach(() => mounted.splice(0).forEach((wrapper) => wrapper.unmount()));

  function live(props: Partial<AssistantShellProps> = {}) {
    fake.current = fakeAssistant();
    const wrapper = mount(AssistantShell, {
      props: { placement: "sidebar", ...props },
      global: { plugins: [fakeRouter(), fakeVuex()] },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    return { wrapper, store: fake.current.store };
  }

  it("draws the tray in the composer only once something is in it, with no line under the composer", async () => {
    const { wrapper } = live();
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-context-tray"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-composer-root"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="assistant-context-disclosure"]').exists()).toBe(false);
  });

  it("sweeps the composer border once on the open that shows the panel, never on a mount already open", async () => {
    const { wrapper, store } = live();
    await flushPromises();
    const frame = () => wrapper.get('[data-test="assistant-composer-frame"]');
    expect(frame().classes()).not.toContain("assistant-sweep");
    store.close("close");
    await flushPromises();
    store.open({ kind: "sidebar" }, { focus: "none" });
    await flushPromises();
    expect(frame().classes()).toContain("assistant-sweep");
  });

  it("puts focus in the composer textbox at the end on an explicit open", async () => {
    const { wrapper, store } = live();
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.setDraft(sid, { text: "half" });
    store.open({ kind: "sidebar" }, { focus: "composer" });
    await flushPromises();
    const textarea = wrapper.get<HTMLTextAreaElement>(
      '[data-test="assistant-composer-field"]',
    ).element;
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(4);
  });

  it("keeps chat A's draft on New chat, says so, and moves it only on Bring it here (CT-06 AC 5, S7, V6)", async () => {
    const { wrapper, store } = live();
    const first = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.setDraft(first, { text: "keep me" });
    const vm = wrapper.vm as unknown as { $: { setupState: { newChat(): void } } };
    vm.$.setupState.newChat();
    await flushPromises();
    const next = store.state.shell.activeSid;
    expect(next).not.toBe(first);
    expect(wrapper.find('[data-notice="cleared"]').exists()).toBe(true);
    expect(store.state.sessions[first].composer.text).toBe("keep me");
    expect(store.state.sessions[next].composer.text).toBe("");
    const bring = wrapper.get('[data-test="assistant-composer-notice-bringDraft"]');
    await bring.trigger("click");
    expect(store.state.sessions[next].composer.text).toBe("keep me");
    expect(store.state.sessions[first].composer.text).toBe("");
  });

  it("ends the Bring it here offer on any edit in the new chat, so it never overwrites a choice (V6)", async () => {
    const { wrapper, store } = live();
    const first = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.setDraft(first, { text: "keep me", timeOverride: { from: 0, to: 1, period: "7d" } });
    const vm = wrapper.vm as unknown as { $: { setupState: { newChat(): void } } };
    vm.$.setupState.newChat();
    await flushPromises();
    const next = store.state.shell.activeSid!;
    expect(wrapper.find('[data-notice="cleared"]').exists()).toBe(true);
    store.setTimeOverride(next, { from: 0, to: 1, period: "1h" });
    await flushPromises();
    expect(wrapper.find('[data-notice="cleared"]').exists()).toBe(false);
    expect(store.state.sessions[next].composer.timeOverride?.period).toBe("1h");
  });
});

describe("WP-06 conversation wiring", () => {
  function live(
    turn: Record<string, unknown>,
    messages: unknown[] = [],
    before: (store: any) => void = () => undefined,
  ) {
    fake.current = fakeAssistant();
    const store = fake.current.store;
    before(store);
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.open({ kind: "sidebar" }, { sid, focus: "none" });
    store.state.sessions[sid].messages.push(...(messages as never[]));
    store.state.sessions[sid].turn = turn as never;
    const wrapper = mount(AssistantShell, {
      props: { placement: "sidebar" },
      slots: { composer: '<div data-test="assistant-composer">composer</div>' },
      global: {
        plugins: [
          fakeRouter([{ path: "/close-tab", name: "closeTab", component: {} }]),
          fakeVuex(),
        ],
      },
      attachTo: document.body,
    });
    return { wrapper, store, sid };
  }

  const MESSAGES = [
    { role: "user", content: raw("why 5xx?"), sentAt: 0, turnId: "t1" },
    {
      role: "assistant",
      content: raw("Because."),
      contentBlocks: [{ type: "text", text: "Because." }],
    },
  ];

  it("renders the transcript in ③ with no strip of its own between it and the composer", async () => {
    const { wrapper } = live({ state: "done", saved: "server" }, MESSAGES);
    await flushPromises();
    expect(wrapper.find('section[role="log"]').exists()).toBe(true);
    const transcript = wrapper.findComponent({ name: "AssistantTranscript" });
    transcript.vm.$emit("answer-visible", false);
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-status-strip"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-strip-go-to-answer"]').exists()).toBe(false);
  });

  it("leaves Jump to latest to the transcript's own pill once following stops (EB-11)", async () => {
    const { wrapper, store, sid } = live({ state: "responding.writing" }, MESSAGES);
    store.setFollow(sid, false);
    store.state.sessions[sid].ui.unseen = 2;
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-scroll-latest"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test$="jump-latest"]')).toHaveLength(1);
    await wrapper.get('[data-test="assistant-transcript-jump-latest"]').trigger("click");
    expect(store.state.sessions[sid].ui.follow).toBe(true);
  });

  it("renders a refusal above the composer, never in the log (`30` §4.2)", async () => {
    const error = { code: "turn_limit", phase: "pre_admission", retryable: true, action: "retry" };
    let retry!: ReturnType<typeof vi.fn>;
    const { wrapper, sid } = live({ state: "refused", error }, [], (store) => {
      retry = vi
        .spyOn(store, "retry")
        .mockResolvedValue({ state: "done", saved: "server" }) as never;
      vi.spyOn(store, "canRetry").mockReturnValue(true);
    });
    await flushPromises();
    const lower = wrapper.get('[data-test="assistant-shell-lower"]');
    const outcome = lower.get('[data-test="assistant-turn-outcome"]');
    expect(outcome.attributes("data-kind")).toBe("refused");
    expect(wrapper.find('section[role="log"] [data-test="assistant-turn-outcome"]').exists()).toBe(
      false,
    );
    await outcome.get('[data-test="assistant-turn-outcome-action"]').trigger("click");
    expect(retry).toHaveBeenCalledWith(sid);
  });

  it("names the action in the failure announcement (`95` §2.2)", async () => {
    const error = {
      code: "agent_unavailable",
      phase: "post_admission",
      retryable: true,
      action: "retry",
    };
    const { wrapper, store, sid } = live({ state: "failed", error }, MESSAGES);
    await flushPromises();
    store.announce(sid, "assistant.error.agent_unavailable.title");
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-status-region"]').text()).toBe(
      `Failed. ${brandNames.autobot} didn't respond. Nothing was changed. Retry available.`,
    );
  });

  const RATE_LIMITED = {
    code: "rate_limited",
    phase: "pre_admission",
    retryable: true,
    action: "retry",
    retryAfterMs: 30_000,
  };

  it("names the wait, not an available Retry, while retry_after runs (V5)", async () => {
    const { wrapper, store, sid } = live({ state: "refused", error: RATE_LIMITED });
    store.state.sessions[sid].turnMeta.endedAt = Date.now();
    await flushPromises();
    store.announce(sid, "assistant.error.rate_limited.titleTimed");
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-status-region"]').text()).toBe(
      "Not sent. The AI provider is limiting requests. Your message wasn't sent. Retry in 30 s.",
    );
  });

  it("leaves a counted refusal to the composer's own row", async () => {
    const { wrapper, store, sid } = live({ state: "refused", error: RATE_LIMITED });
    store.state.sessions[sid].turnMeta.endedAt = Date.now() - 10_000;
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-turn-outcome"]').exists()).toBe(false);
  });

  it("opens the running chats from a member's run-limit refusal", async () => {
    const { runs } = fakeRuns();
    setRuntimeHandle({
      context: shallowRef(null),
      runs,
      lifecycle: {
        signedOutElsewhere: computed(() => false),
        otherAccountSignedIn: computed(() => false),
        turnLock: () => null,
      },
    } as never);
    const refused = live({
      state: "refused",
      error: {
        code: "run_limit_member",
        phase: "pre_admission",
        retryable: false,
        action: "show_running",
        limit: 3,
      },
    });
    await flushPromises();
    const action = refused.wrapper.get('[data-test="assistant-turn-outcome-action"]');
    expect(action.text()).toBe("Show running chats");
    await action.trigger("click");
    await flushPromises();
    setRuntimeHandle(null);
    expect(refused.wrapper.find('[data-test="assistant-history"]').exists()).toBe(true);
  });

  it("keeps focus on Stop it when the cancel fails, and never takes focus the reader moved (V7)", async () => {
    const busy = {
      code: "turn_busy",
      phase: "pre_admission",
      retryable: false,
      action: "stop_it",
      turnId: "run-1",
    };
    const failed = live({ state: "refused", error: busy });
    vi.spyOn(failed.store, "cancelTurn").mockResolvedValue(false);
    await flushPromises();
    const button = failed.wrapper.get('[data-test="assistant-turn-outcome-action"]');
    (button.element as HTMLElement).focus();
    await button.trigger("click");
    await flushPromises();
    expect(document.activeElement).toBe(button.element);
    failed.wrapper.unmount();

    const moved = live({ state: "refused", error: busy });
    let settle!: (value: boolean) => void;
    vi.spyOn(moved.store, "cancelTurn").mockReturnValue(new Promise((r) => (settle = r)));
    await flushPromises();
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    const action = moved.wrapper.get('[data-test="assistant-turn-outcome-action"]');
    (action.element as HTMLElement).focus();
    await action.trigger("click");
    outside.focus();
    settle(true);
    await flushPromises();
    expect(document.activeElement).toBe(outside);
  });

  it("grows a half sheet when a new outcome lands, and hides Go to answer with no answer text (U12)", async () => {
    const { wrapper, store } = live(
      {
        state: "failed",
        error: { code: "unknown", phase: "post_admission", retryable: true, action: "retry" },
      },
      [
        { role: "user", content: raw("why?"), sentAt: 0, turnId: "t1" },
        {
          role: "assistant",
          content: raw(""),
          contentBlocks: [{ type: "turn_outcome", outcome: { kind: "failed", code: "unknown" } }],
        },
      ],
    );
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-strip-go-to-answer"]').exists()).toBe(false);
    await wrapper.setProps({ sheet: true });
    store.setSheetSnap("half");
    wrapper.findComponent({ name: "AssistantTranscript" }).vm.$emit("outcome-shown");
    await flushPromises();
    expect(store.state.shell.sheetSnap).toBe("full");
  });

  it("T-01-01: a half sheet that leaves the transcript under 240px grows to full", async () => {
    let notify: () => void = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          notify = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    const size = (el: Element, h: number, scroll = h) => {
      Object.defineProperty(el, "clientHeight", { configurable: true, value: h });
      Object.defineProperty(el, "scrollHeight", { configurable: true, value: scroll });
    };
    try {
      const { wrapper, store } = live({ state: "idle" }, []);
      await wrapper.setProps({ sheet: true });
      store.setSheetSnap("half");
      await flushPromises();
      const lower = wrapper.get('[data-test="assistant-shell-lower"]').element;
      // The first measure sees a roomy transcript and records the content height; the sheet then settles with the same content and a short transcript.
      size(lower, 230);
      size(lower.previousElementSibling as Element, 300);
      notify();
      await flushPromises();
      expect(store.state.shell.sheetSnap).toBe("half");
      size(lower.previousElementSibling as Element, 190);
      notify();
      await flushPromises();
      expect(store.state.shell.sheetSnap).toBe("full");
      expect(wrapper.get('[data-test="assistant-status-region"]').text()).not.toContain("Expanded");
      // A user who snaps back to half keeps it, though the transcript is still short.
      store.setSheetSnap("half");
      notify();
      await flushPromises();
      expect(store.state.shell.sheetSnap).toBe("half");
    } finally {
      unstubGlobals();
    }
  });

  it("keeps the failure line when a real failed turn grows the half sheet (W4)", async () => {
    const { wrapper, store, sid } = live({ state: "connecting" }, [
      { role: "user", content: raw("why 5xx?"), sentAt: 0, turnId: "t1" },
      {
        role: "assistant",
        content: raw("partial"),
        contentBlocks: [{ type: "text", text: "partial" }],
      },
    ]);
    await wrapper.setProps({ sheet: true });
    store.setSheetSnap("half");
    await flushPromises();
    const session = store.state.sessions[sid];
    session.messages[1].contentBlocks.push({
      type: "turn_outcome",
      outcome: { kind: "failed", code: "agent_unavailable" },
    });
    session.turn = {
      state: "failed",
      error: {
        code: "agent_unavailable",
        phase: "post_admission",
        retryable: true,
        action: "retry",
      },
    };
    store.announce(sid, "assistant.error.agent_unavailable.title");
    await flushPromises();
    expect(store.state.shell.sheetSnap).toBe("full");
    expect(wrapper.get('[data-test="assistant-status-region"]').text()).toMatch(/^Failed\. /);
  });

  it("says Not sent for a refusal (HT-10 AC 2)", async () => {
    const error = { code: "turn_limit", phase: "pre_admission", retryable: true, action: "retry" };
    const { wrapper, store, sid } = live({ state: "refused", error });
    await flushPromises();
    store.announce(sid, "assistant.error.turn_limit.title");
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-status-region"]').text()).toBe(
      "Not sent. Too many answers are running. Your message wasn't sent. Retry available.",
    );
  });

  it("speaks tool steps at most once per 3 s, the latest winning (`95` §2.2)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { wrapper, store, sid } = live({ state: "connecting" });
    await flushPromises();
    const region = () => wrapper.get('[data-test="assistant-status-region"]').text();
    store.announce(sid, "assistant.step.StreamList");
    await flushPromises();
    expect(region()).toBe("Listing streams");
    store.announce(sid, "assistant.step.SearchSQL", { stream: "a" });
    store.announce(sid, "assistant.step.SearchSQL", { stream: "b" });
    await flushPromises();
    expect(region()).toBe("Listing streams");
    vi.advanceTimersByTime(STEP_ANNOUNCE_MS);
    await flushPromises();
    expect(region()).toBe("Querying b");
    vi.useRealTimers();
  });

  it("opens the sign-in in a new tab with noopener and keeps this page (ERR-02)", async () => {
    const tab = { opener: window } as unknown as Window;
    const open = vi.spyOn(window, "open").mockReturnValue(tab);
    const error = {
      code: "session_expired",
      phase: "pre_admission",
      retryable: false,
      action: "sign_in",
    };
    const { wrapper } = live({ state: "refused", error });
    await flushPromises();
    await wrapper.get('[data-test="assistant-turn-outcome-action"]').trigger("click");
    expect(open).toHaveBeenCalledWith("/close-tab", "_blank");
    expect(tab.opener).toBeNull();
    expect(wrapper.find('[data-test="assistant-turn-outcome-popup-blocked"]').exists()).toBe(false);
    open.mockRestore();
  });

  it("offers Open here when the browser blocks the sign-in tab (`80` §1.7)", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const error = {
      code: "session_expired",
      phase: "pre_admission",
      retryable: false,
      action: "sign_in",
    };
    const { wrapper } = live({ state: "refused", error });
    await flushPromises();
    await wrapper.get('[data-test="assistant-turn-outcome-action"]').trigger("click");
    expect(wrapper.find('[data-test="assistant-turn-outcome-open-here"]').exists()).toBe(true);
    open.mockRestore();
  });

  it("counts its chat as viewed only while the transcript is on screen", async () => {
    const { wrapper, store } = live({ state: "done" }, MESSAGES);
    // Earlier shells in this file stay mounted on the same store, so this one shows its own chat.
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "window" },
      detached: true,
    });
    store.state.sessions[sid].messages.push(...(MESSAGES as never[]));
    await wrapper.setProps({ sid });
    await flushPromises();
    expect(viewedChatSids().has(sid)).toBe(true);
    await wrapper.setProps({ sheet: true });
    store.setSheetSnap("peek");
    await flushPromises();
    expect(viewedChatSids().has(sid)).toBe(false);
    store.setSheetSnap("half");
    await wrapper.setProps({ covered: true });
    expect(viewedChatSids().has(sid)).toBe(false);
    await wrapper.setProps({ covered: false });
    const vm = wrapper.vm as unknown as { $: { setupState: { chatsOpen: boolean } } };
    vm.$.setupState.chatsOpen = true;
    await flushPromises();
    expect(viewedChatSids().has(sid)).toBe(false);
    vm.$.setupState.chatsOpen = false;
    await flushPromises();
    expect(viewedChatSids().has(sid)).toBe(true);
    wrapper.unmount();
    expect(viewedChatSids().has(sid)).toBe(false);
  });
});

describe("AssistantShell message sources", () => {
  it("lets go of a dropped chat's transcript source (R2-03)", async () => {
    fake.current = fakeAssistant();
    let source!: NonNullable<ReturnType<typeof inject<(sid: string) => unknown>>>;
    const Probe = defineComponent({
      setup() {
        source = inject(assistantSessionSourceKey)!;
        return () => null;
      },
    });
    mount(AssistantShell, {
      props: { placement: "sidebar" },
      slots: { "chrome-start": Probe },
      global: { plugins: [fakeRouter(), fakeVuex()] },
      attachTo: document.body,
    });
    const { store } = fake.current;
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    await flushPromises();
    const first = source(sid);
    expect(source(sid)).toBe(first);
    store.dropSession(sid);
    await flushPromises();
    expect(source(sid)).not.toBe(first);
  });
});

describe("AssistantShell after a sign-out in another tab", () => {
  afterEach(() => setRuntimeHandle(null));

  it("shows the signed-out notice with Sign in, unannounced, and keeps Send off", async () => {
    const signedOut = ref(true);
    setRuntimeHandle({
      context: shallowRef(null),
      lifecycle: {
        signedOutElsewhere: computed(() => signedOut.value),
        otherAccountSignedIn: computed(() => false),
        turnLock: () => (signedOut.value ? "signed_out" : null),
      },
    } as never);
    const { wrapper } = setup();
    await flushPromises();
    const block = wrapper.get('[data-test="assistant-shell-signed-out-block"]');
    expect(block.text()).toContain("You signed out in another tab.");
    expect(block.attributes("role")).toBe("presentation");
    expect(wrapper.find('[data-test="assistant-shell-signed-out-sign-in"]').text()).toBe("Sign in");
    signedOut.value = false;
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-shell-signed-out-block"]').exists()).toBe(false);
  });

  it("asks for a reload when another account signed in, keeping this tab's chats locked", async () => {
    setRuntimeHandle({
      context: shallowRef(null),
      lifecycle: {
        signedOutElsewhere: computed(() => true),
        otherAccountSignedIn: computed(() => true),
        turnLock: () => "account_changed",
      },
    } as never);
    const { wrapper } = setup();
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-shell-signed-out-block"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="assistant-shell-other-account-block"]').text()).toContain(
      "Another account signed in.",
    );
    expect(wrapper.get('[data-test="assistant-shell-other-account-reload"]').text()).toBe("Reload");
  });

  it("leaves the stopped turn's own outcome to say it, without a second notice", async () => {
    setRuntimeHandle({
      context: shallowRef(null),
      lifecycle: {
        signedOutElsewhere: computed(() => true),
        otherAccountSignedIn: computed(() => false),
        turnLock: () => "signed_out",
      },
    } as never);
    const { wrapper, store } = setup();
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.state.sessions[sid].turn = {
      state: "failed",
      error: { code: "signed_out", phase: "post_admission", retryable: false, action: "sign_in" },
    };
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-shell-signed-out-block"]').exists()).toBe(false);
  });
});

describe("AssistantShell decision cards", () => {
  const ORIGIN = { entryKind: "header_button", objectKind: "none", container: "sidebar" } as const;
  const DELETE = {
    type: "confirmation_required",
    tool: "o2_delete",
    message: "Delete?",
    args: { items: [{ resource_type: "alert", name: "checkout-latency-old", id: "a1" }] },
  };

  async function mountWithCard(
    card: "approval" | "consent" | "none" = "approval",
    open = true,
    capability: Partial<AssistantCapability> = {},
  ) {
    localStorage.clear();
    sessionStorage.clear();
    fake.current = fakeAssistant("available", capability);
    const store = fake.current.store;
    const { approvalOf } = await import("@/composables/assistant/reducer");
    const approval = { ...approvalOf(DELETE), id: "t1:1" };
    const sid = store.createSession({
      origin: ORIGIN,
      thread: "new",
      messages: [
        { role: "user", content: raw("clean up"), turnId: "t1" },
        {
          role: "assistant",
          content: raw(""),
          turnId: "t1",
          contentBlocks: [{ type: "approval", approval }],
        },
      ],
    });
    if (card === "approval")
      store.state.sessions[sid].pendingApproval = {
        ...approval,
        sessionId: sid,
        turnId: "t1",
        askedIn: "here",
        expiresAt: Date.now() + 25_000,
      };
    if (card === "consent") store.state.sessions[sid].turn = { state: "awaiting_consent" };
    if (open) store.open({ kind: "sidebar" }, { sid, focus: "none" });
    const wrapper = mount(AssistantShell, {
      props: { placement: "sidebar" },
      slots: { composer: '<div data-test="assistant-composer">composer</div>' },
      global: { plugins: [fakeRouter(), fakeVuex()] },
      attachTo: document.body,
    });
    await flushPromises();
    return { wrapper, store, sid };
  }

  afterEach(() => setRuntimeHandle(null));

  it("renders the pending card in the visible container, and nowhere while hidden", async () => {
    const shown = await mountWithCard();
    expect(shown.wrapper.find('[data-test="assistant-approval-card"]').exists()).toBe(true);
    shown.wrapper.unmount();
    const hidden = await mountWithCard("approval", false);
    expect(hidden.store.state.shell.placement.kind).toBe("hidden");
    expect(hidden.wrapper.find('[data-test="assistant-approval-card"]').exists()).toBe(false);
  });

  it("shows no approval card in an AutoResolve run's read-only chat", async () => {
    const { wrapper, store, sid } = await mountWithCard();
    expect(wrapper.find('[data-test="assistant-approval-card"]').exists()).toBe(true);
    store.state.sessions[sid].record.autoresolve = { runId: "run-1" };
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-approval-card"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("gates the card on a server without split budgets, and lets it through with them", async () => {
    const older = await mountWithCard();
    expect(older.wrapper.find('[data-test="assistant-approval-gated"]').exists()).toBe(true);
    expect(older.wrapper.find('[data-test="assistant-approval-approve"]').exists()).toBe(false);
    older.wrapper.unmount();
    const newer = await mountWithCard("approval", true, { approvalExtendBudgets: true });
    expect(newer.wrapper.find('[data-test="assistant-approval-gated"]').exists()).toBe(false);
    expect(newer.wrapper.find('[data-test="assistant-approval-approve"]').exists()).toBe(true);
  });

  it("posts the card's decision through the store, and Reply puts the composer in reply mode", async () => {
    const { wrapper, store, sid } = await mountWithCard();
    const decide = vi.spyOn(store, "decideApproval").mockResolvedValue({} as never);
    wrapper
      .get('[data-test="assistant-approval-deny"]')
      .element.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await flushPromises();
    expect(decide).toHaveBeenCalledWith(sid, { approved: false, reason: "deny" }, "t1:1");
    await wrapper.get('[data-test="assistant-approval-more"]').trigger("click");
    await flushPromises();
    document.body
      .querySelector<HTMLElement>('[data-test="assistant-approval-reply"]')!
      .dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await flushPromises();
    expect(store.state.sessions[sid].composer).toMatchObject({
      mode: "reply",
      replyApprovalId: "t1:1",
    });
  });

  const CARD = '[data-test="assistant-approval-card"]';

  // The card's own observer; `seen(false)` scrolls the card out of the transcript's view.
  function observeCard(): { seen: (visible: boolean) => void } {
    const watched = new Map<Element, IntersectionObserverCallback>();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private readonly cb: IntersectionObserverCallback) {}
        observe = (el: Element) => watched.set(el, this.cb);
        disconnect = () => undefined;
      },
    );
    return {
      seen: (visible) => {
        const [, callback] =
          [...watched].find(([el]) => el.matches(CARD) || !!el.querySelector(CARD)) ?? [];
        callback?.(
          [{ isIntersecting: visible } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      },
    };
  }

  it("offers no Review in the strip when the card scrolls away; the composer's Go to request leads there", async () => {
    const card = observeCard();
    const { wrapper } = await mountWithCard();
    card.seen(false);
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-strip-review"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-sticky-status"]').exists()).toBe(false);
    card.seen(true);
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-strip-review"]').exists()).toBe(false);
    unstubGlobals();
  });

  it("leads back from a request reached from another chat, under its record alone", async () => {
    const { wrapper, store, sid } = await mountWithCard();
    const other = store.createSession({ origin: ORIGIN, thread: "new" });
    store.state.sessions[other].title = "p95 by route";
    store.setActive(other);
    await flushPromises();
    store.setActive(sid);
    await flushPromises();
    const decide = vi.spyOn(store, "openSession").mockResolvedValue(other);
    const session = store.state.sessions[sid];
    const id = session.pendingApproval!.id;
    session.pendingApproval = null;
    session.messages[1].contentBlocks!.push({
      type: "approval_result",
      resolved: { id, approved: false },
    });
    await flushPromises();
    const back = wrapper.get('[data-test="assistant-approval-result-back"]');
    expect(back.text()).toBe("Back to p95 by route");
    expect(document.activeElement?.hasAttribute("data-approval-back")).toBe(false);
    await back.trigger("click");
    await flushPromises();
    expect(decide).toHaveBeenCalledWith({ sid: other }, { focus: true });
  });

  it("shows the waiting line with Stop where another tab holds the card", async () => {
    const stopElsewhere = vi.fn(async () => undefined);
    setRuntimeHandle({
      context: shallowRef(null),
      lifecycle: {
        signedOutElsewhere: computed(() => false),
        otherAccountSignedIn: computed(() => false),
        turnLock: () => "approval_elsewhere",
        stopElsewhere,
      },
    } as never);
    const { wrapper, sid } = await mountWithCard("none");
    expect(wrapper.find('[data-test="assistant-approval-card"]').exists()).toBe(false);
    await wrapper.get('[data-test="assistant-approval-result-stop"]').trigger("click");
    expect(stopElsewhere).toHaveBeenCalledWith(sid);
  });

  it("says so when Stop on another tab's turn could not cancel it (R3)", async () => {
    setRuntimeHandle({
      context: shallowRef(null),
      lifecycle: {
        signedOutElsewhere: computed(() => false),
        otherAccountSignedIn: computed(() => false),
        turnLock: () => "approval_elsewhere",
        stopElsewhere: vi.fn(async () => false),
      },
    } as never);
    const { wrapper } = await mountWithCard("none");
    await wrapper.get('[data-test="assistant-approval-result-stop"]').trigger("click");
    await flushPromises();
    expect(toast).toHaveBeenCalledWith({
      variant: "error",
      message: "Couldn't stop the other answer. Try again.",
    });
  });

  it("shows the shared paid-usage prompt inline while the turn waits, and Cancel declines it", async () => {
    const { wrapper } = await mountWithCard("consent");
    const answer = usePaidOverageConsent().promptForConsent(
      "default",
      "ai_credits",
      {
        feature: "ai_credits",
        organization: { org_id: "default", enabled: false, can_manage: true },
        payer: null,
        effective: false,
        billing_status: "eligible",
      },
      undefined,
      "chat",
    );
    await flushPromises();
    expect(wrapper.find('[data-test="o2-ai-paid-usage-consent"]').exists()).toBe(true);
    await wrapper.get('[data-test="o2-ai-paid-usage-consent-cancel"]').trigger("click");
    await expect(answer).resolves.toBe(false);
    await flushPromises();
    expect(wrapper.find('[data-test="o2-ai-paid-usage-consent"]').exists()).toBe(false);
  });

  it("clears the declined-consent note on the first keystroke after it", async () => {
    const { wrapper, store, sid } = await mountWithCard("none");
    const session = store.state.sessions[sid];
    session.composer.text = "why?";
    session.turn = {
      state: "refused",
      error: { code: "consent_declined", phase: "pre_admission", retryable: false, action: "none" },
    };
    await flushPromises();
    const note = () => wrapper.findAll('[data-test="assistant-turn-outcome"]');
    expect(note()).toHaveLength(1);
    store.setDraft(sid, { text: "why?!" });
    await flushPromises();
    expect(note()).toHaveLength(0);
  });

  it("leaves the card the old chat waits on pending when a new chat starts (PO A12)", async () => {
    const { wrapper, store, sid } = await mountWithCard();
    const decide = vi.spyOn(store, "decideApproval").mockResolvedValue({} as never);
    (wrapper.vm as unknown as { $: { setupState: { newChat(): void } } }).$.setupState.newChat();
    await flushPromises();
    expect(decide).not.toHaveBeenCalled();
    expect(store.state.sessions[sid].pendingApproval).not.toBeNull();
    expect(store.state.shell.activeSid).not.toBe(sid);
  });
});

describe("AssistantShell history states", () => {
  const open = (store: ReturnType<typeof setup>["store"]) => {
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    store.state.sessions[sid].messages.push({ role: "user", content: raw("q") });
    store.open({ kind: "sidebar" }, { focus: "none" });
    return sid;
  };

  it("renders the thread header as the chrome row, the shell's controls at its end", async () => {
    const { wrapper, store } = setup();
    open(store);
    await flushPromises();
    const header = wrapper.get('[data-test="assistant-thread-header"]');
    expect(header.find('[data-test="assistant-shell-close"]').exists()).toBe(true);
    expect(header.find('[data-test="assistant-thread-title-button"]').exists()).toBe(true);
  });

  it("orders the bar title, +, Open as, close, with + unavailable in an empty chat", async () => {
    const { wrapper, store } = setup();
    const sid = open(store);
    store.state.sessions[sid].messages.length = 0;
    await flushPromises();
    const order = () =>
      wrapper
        .get('[data-test="assistant-thread-header"]')
        .findAll("[data-test]")
        .map((el) => el.attributes("data-test"))
        .filter((id) =>
          /^assistant-(thread-(title-button|new)|shell-place-(full|window)|shell-close)$/.test(
            id ?? "",
          ),
        );
    expect(order()).toEqual([
      "assistant-thread-title-button",
      "assistant-thread-new",
      "assistant-shell-place-full",
      "assistant-shell-place-window",
      "assistant-shell-close",
    ]);
    const add = () => wrapper.get('[data-test="assistant-thread-new"]').attributes("aria-disabled");
    expect(add()).toBe("true");
    store.state.sessions[sid].messages.push({ role: "user", content: raw("q") });
    await flushPromises();
    expect(order()).toEqual([
      "assistant-thread-title-button",
      "assistant-thread-new",
      "assistant-shell-place-full",
      "assistant-shell-place-window",
      "assistant-shell-close",
    ]);
    expect(add()).toBeUndefined();
  });

  it("reaches Floating window from the bar's own button", async () => {
    fake.current = fakeAssistant();
    const { store } = fake.current;
    open(store);
    const sid = store.state.shell.activeSid;
    const wrapper = mount(AssistantShell, {
      props: { placement: "sidebar" },
      global: {
        plugins: [fakeRouter(), fakeVuex()],
        stubs: { ...historyStubs, ODropdownGroup: { template: "<div><slot /></div>" } },
      },
      attachTo: document.body,
    });
    await flushPromises();
    await wrapper.get('[data-test="assistant-shell-place-window"]').trigger("click");
    await flushPromises();
    expect(store.windowOf(sid)).toMatchObject({ state: "open" });
    expect(store.state.shell.placement.kind).toBe("hidden");
  });

  it("minimises the side panel's chat into the tray from Minimise, between the moves and ×", async () => {
    const { wrapper, store } = setup();
    const sid = open(store);
    const tab = document.body.appendChild(document.createElement("button"));
    tab.setAttribute("data-test", "assistant-minimised-focus");
    await flushPromises();
    const controls = wrapper
      .get('[data-test="assistant-thread-header"]')
      .findAll("[data-test]")
      .map((el) => el.attributes("data-test"))
      .filter((id) => /^assistant-shell-(place-(full|window)|minimise|close)$/.test(id ?? ""));
    expect(controls).toEqual([
      "assistant-shell-place-full",
      "assistant-shell-place-window",
      "assistant-shell-minimise",
      "assistant-shell-close",
    ]);
    expect(wrapper.get('[data-test="assistant-shell-minimise"]').attributes("aria-label")).toBe(
      "Minimize to tray",
    );
    await wrapper.get('[data-test="assistant-shell-minimise"]').trigger("click");
    await flushPromises();
    expect(store.state.shell.placement.kind).toBe("hidden");
    expect(store.windowOf(sid)?.state).toBe("minimised");
    expect(store.state.shell.trayOrder).toEqual([sid]);
    expect(document.activeElement).toBe(tab);
  });

  it("offers Minimise in the side panel only once its chat has something to keep, never in the sheet", async () => {
    const empty = setup();
    const sid = open(empty.store);
    empty.store.state.sessions[sid].messages.length = 0;
    await flushPromises();
    expect(empty.wrapper.find('[data-test="assistant-shell-minimise"]').exists()).toBe(false);
    empty.wrapper.unmount();
    const sheet = setup({ sheet: true });
    open(sheet.store);
    await flushPromises();
    expect(sheet.wrapper.find('[data-test="assistant-shell-minimise"]').exists()).toBe(false);
  });

  it("still minimises a full-page chat and starts the page over", async () => {
    const { wrapper, store } = setup({ placement: "full" });
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "full_view" },
    });
    store.state.sessions[sid].messages.push({ role: "user", content: raw("q") });
    store.open({ kind: "full" }, { focus: "none" });
    await flushPromises();
    await wrapper.get('[data-test="assistant-shell-minimise"]').trigger("click");
    await flushPromises();
    expect(store.state.shell.placement.kind).toBe("full");
    expect(store.state.shell.activeSid).not.toBe(sid);
    expect(store.windowOf(sid)?.state).toBe("minimised");
  });

  function mountMenus(props: Partial<AssistantShellProps> = {}) {
    fake.current = fakeAssistant();
    const { store } = fake.current;
    const sid = open(store);
    store.state.sessions[sid].messages.push({
      role: "assistant",
      content: raw("a"),
      contentBlocks: [{ type: "text", text: "a" }],
    });
    const wrapper = mount(AssistantShell, {
      props: { placement: "sidebar", ...props },
      global: {
        plugins: [fakeRouter([{ path: "/ai", name: "assistant", component: {} }]), fakeVuex()],
        stubs: { ...historyStubs, ODropdownGroup: { template: "<div><slot /></div>" } },
      },
      attachTo: document.body,
    });
    return { wrapper, store, sid };
  }

  it("opens quick share once the More menu has handed focus back, and Esc returns it to More", async () => {
    const { wrapper } = mountMenus();
    await flushPromises();
    const more = wrapper.get('[data-test="assistant-thread-more"]').element as HTMLElement;
    const outside = document.body.appendChild(document.createElement("button"));
    outside.focus();
    await wrapper.get('[data-test="assistant-thread-more"]').trigger("click");
    await wrapper.get('[data-test="assistant-thread-menu-share"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-share-quick"]').exists()).toBe(false);
    more.focus();
    await flushPromises();
    const quick = wrapper.get('[data-test="assistant-share-quick"]');
    await quick.trigger("keydown", { key: "Escape" });
    wrapper
      .findAllComponents(AssistantShareControl)
      .find((c) => c.props("variant") === "quick")
      ?.vm.$emit("update:open", false);
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-share-quick"]').exists()).toBe(false);
    expect(document.activeElement).toBe(more);
  });

  it("draws no logo in the panel's or the sheet's bar and keeps what it sees out of the bar and the title menu", async () => {
    const sheet = mountMenus({ sheet: true });
    await flushPromises();
    expect(sheet.wrapper.find('[data-test="assistant-thread-logo"]').exists()).toBe(false);
    sheet.wrapper.unmount();
    const { wrapper } = mountMenus();
    await flushPromises();
    const chrome = wrapper.get('[data-test="assistant-shell-chrome"]');
    expect(chrome.find('[data-test="assistant-thread-logo"]').exists()).toBe(false);
    expect(chrome.classes()).toContain("ps-3");
    expect(chrome.find('[data-test="assistant-context-sees"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-thread-menu-sees"]').exists()).toBe(false);
  });

  it("puts the sheet's only move, Full page, straight into its title menu", async () => {
    const { wrapper } = mountMenus({ sheet: true });
    await flushPromises();
    expect(wrapper.findAll('[data-test="assistant-shell-place-full"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="assistant-title-menu-layout"]').exists()).toBe(false);
  });

  it("shows the chat it is given and leaves the primary container's alone in a window", async () => {
    const { wrapper, store } = setup({ placement: "window", sid: "" });
    const pinned = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    const own = store.createSession({
      origin: { entryKind: "thread_new", objectKind: "none", container: "window" },
      detached: true,
    });
    store.state.sessions[own].messages.push({ role: "user", content: raw("q") });
    store.floatChat(own, { focus: "none" });
    await wrapper.setProps({ sid: own });
    await flushPromises();
    expect(root(wrapper).attributes("data-sid")).toBe(own);
    expect(store.state.shell.activeSid).toBe(pinned);
    expect(wrapper.find('[data-test="assistant-shell-close"]').exists()).toBe(false);
  });

  it("swaps the chat for All chats and back, keeping the chat mounted (D5 §3.2)", async () => {
    const { wrapper, store } = setup();
    open(store);
    await flushPromises();
    wrapper.getComponent(AssistantThreadHeader).vm.openChats();
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-history"]').attributes("data-mode")).toBe("panel");
    const body = wrapper.get('[data-test="assistant-shell-body"]');
    expect((body.element as HTMLElement).style.display).toBe("none");
    expect(wrapper.find('[data-test="assistant-shell-lower"]').exists()).toBe(true);
    await wrapper.get('[data-test="assistant-chats-back"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-history"]').exists()).toBe(false);
    expect((body.element as HTMLElement).style.display).toBe("");
    expect(document.activeElement).toBe(
      wrapper.get('[data-test="assistant-thread-title-button"]').element,
    );
  });

  it("follows a turn another tab runs with its status line and Stop", async () => {
    const { wrapper, store } = setup();
    const sid = open(store);
    store.state.sessions[sid].turn = { state: "responding.writing" } as never;
    store.state.sessions[sid].turnMeta.ownedByThisTab = false;
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-shell-elsewhere-status"]').text()).toBe(
      "Answering in another session",
    );
    expect(wrapper.find('[data-test="assistant-shell-elsewhere-stop"]').exists()).toBe(true);
  });

  it("says another session answers a chat another login runs, never Reconnecting (#3955)", async () => {
    const sid = "0190ffff-0000-7000-8000-00000003955a";
    vi.spyOn(assistant, "listChats").mockResolvedValue({ chats: [] });
    vi.spyOn(assistant, "getChat").mockResolvedValue({
      session_id: sid,
      title: "Why 5xx?",
      created_at: 1,
      updated_at: 1,
      last_committed_seq: 1,
      active_turn: true,
      active_turn_id: "t9",
      turns: [{ turn_id: "t9", user: { text: "why 5xx?" }, frames: [], status: "running" }],
    } as never);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(assistantKeys.activeChats("default"), {
      chats: [
        {
          session_id: sid,
          title: "Why 5xx?",
          created_at: 1,
          updated_at: 1,
          active_turn: true,
          active_turn_id: "t9",
          active_turn_client_id: "other-login",
        },
      ],
    });
    const { wrapper, store } = setup({}, "available", { persistence: true }, undefined, {
      queryClient,
    });
    await fake.current.history.open({ sid });
    store.setActive(sid);
    store.open({ kind: "sidebar" }, { focus: "none" });
    await flushPromises();
    expect(store.state.sessions[sid].turnMeta.ownedByThisTab).toBe(false);
    expect(wrapper.get('[data-test="assistant-shell-elsewhere-status"]').text()).toBe(
      "Still answering in another session",
    );
    fake.current.history.dispose();
  });

  it("mounts on a chat another tab is running with no card yet, as right after a reload", async () => {
    const errors: unknown[] = [];
    const { wrapper } = setup({}, "available", {}, undefined, {}, (store) => {
      const sid = open(store);
      store.state.sessions[sid].turn = { state: "responding.writing" } as never;
      store.state.sessions[sid].turnMeta.ownedByThisTab = false;
      vi.spyOn(fake.current.history, "elsewhere").mockReturnValue({
        mode: "polling",
        approval: true,
        turnId: "t1",
      });
    });
    wrapper.vm.$.appContext.config.errorHandler = (err) => void errors.push(err);
    await flushPromises();
    expect(errors).toEqual([]);
    expect(wrapper.find('[data-test="assistant-shell-elsewhere-status"]').exists()).toBe(true);
  });

  it("reads a run this tab started before a reload as its own, in one place only (B1)", async () => {
    const { wrapper, store } = setup();
    const sid = open(store);
    vi.spyOn(fake.current.history, "elsewhere").mockReturnValue({
      mode: "polling",
      evidence: false,
      approval: false,
      turnId: "t",
      ownedHere: true,
    });
    store.state.sessions[sid].turn = { state: "responding.writing" } as never;
    store.state.sessions[sid].turnMeta.ownedByThisTab = false;
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-shell-elsewhere-status"]').text()).toBe(
      "Still answering",
    );
    expect(wrapper.text()).not.toContain("another tab");
    expect(wrapper.find('[data-test="assistant-sticky-status"]').exists()).toBe(false);
  });

  it("says Reconnecting, never another tab, until a live owner shows (PO B3)", async () => {
    const { wrapper, store } = setup();
    const sid = open(store);
    const elsewhere = vi.spyOn(fake.current.history, "elsewhere");
    elsewhere.mockReturnValue({ mode: "polling", evidence: false, approval: false, turnId: "t" });
    store.state.sessions[sid].turn = { state: "responding.writing" } as never;
    store.state.sessions[sid].turnMeta.ownedByThisTab = false;
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-shell-elsewhere-status"]').text()).toBe(
      "Reconnecting",
    );
  });

  it("says history is unavailable with Retry while the cached transcript stays", async () => {
    const { wrapper, store } = setup();
    const sid = open(store);
    store.state.sessions[sid].record.historyUnavailable = true;
    await flushPromises();
    const row = wrapper.get('[data-test="assistant-shell-history-unavailable"]');
    expect(row.text()).toContain("History unavailable");
    expect(row.attributes("data-tone")).toBe("failed");
    expect(row.classes().join(" ")).not.toMatch(/bg-banner|border/);
    expect(
      wrapper
        .get('[data-test="assistant-shell-history-unavailable-retry"]')
        .attributes("aria-label"),
    ).toBe("Retry");
    expect(wrapper.find('[data-test="assistant-transcript"]').exists()).toBe(true);
  });

  it("shows an AutoResolve run's chat read-only: no composer or Stop, a link to the run instead", async () => {
    const { wrapper, store, router } = setup();
    const sid = open(store);
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    store.state.sessions[sid].record.autoresolve = { runId: "run-1" };
    store.state.sessions[sid].turn = { state: "responding.writing" } as never;
    store.state.sessions[sid].turnMeta.ownedByThisTab = false;
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-composer"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-shell-elsewhere-stop"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="assistant-shell-autoresolve"]').text()).toContain(
      "AutoResolve run",
    );
    await wrapper.get('[data-test="assistant-shell-autoresolve-open"]').trigger("click");
    expect(push).toHaveBeenCalledWith({
      name: "autoresolveRun",
      params: { id: "run-1" },
      query: { org_identifier: store.state.sessions[sid].org },
    });
    store.state.sessions[sid].record.autoresolve = { runId: null };
    await flushPromises();
    await wrapper.get('[data-test="assistant-shell-autoresolve-open"]').trigger("click");
    expect(push).toHaveBeenLastCalledWith({
      name: "autoresolve",
      query: { org_identifier: store.state.sessions[sid].org, tab: "runs" },
    });
  });

  it("shows no credit notice or meter, whatever the usage, once history is back (no credits-used numbers)", async () => {
    creditUsage.current = { mode: "free", credits_used: 90, credits_limit: 100 };
    const { wrapper, store } = setup({}, "available", { edition: "cloud" });
    const sid = open(store);
    store.state.sessions[sid].record.historyUnavailable = true;
    await flushPromises();
    const row = wrapper.get('[data-test="assistant-shell-notice-row"]');
    expect(row.find('[data-test="assistant-shell-history-unavailable"]').exists()).toBe(true);
    store.state.sessions[sid].record.historyUnavailable = false;
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-credit-notice"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="assistant-credit-meter"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("90");
    creditUsage.current = null;
  });

  it("shows the low-credit notice in the composer on Cloud, and Dismiss keeps it closed", async () => {
    creditUsage.current = { mode: "free", credits_used: 72, credits_limit: 100 };
    fake.current = fakeAssistant("available", { edition: "cloud" }, {}, 80, false, {});
    const store = fake.current.store;
    // The real composer, not the slot stub: the notice lives in its strip.
    const wrapper = mount(AssistantShell, {
      props: { placement: "sidebar" },
      slots: { transcript: "<div />" },
      global: { plugins: [fakeRouter(), fakeVuex()] },
      attachTo: document.body,
    });
    open(store);
    await flushPromises();
    expect(wrapper.get('[data-notice="creditsLow"]').text()).toContain(
      "70% of included AI credits",
    );
    await wrapper.get('[data-test="assistant-composer-notice-dismissCredits"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-notice="creditsLow"]').exists()).toBe(false);
    expect(Object.keys(localStorage).some((key) => key.startsWith(CREDIT_NOTICE_PREFIX))).toBe(
      true,
    );
    creditUsage.current = null;
    wrapper.unmount();
  });

  it("replaces the body when another tab deletes the open chat, and writes nothing back", async () => {
    const hints = hintBus();
    const { wrapper, store } = setup({}, "available", {}, undefined, { hints: hints as never });
    const sid = open(store);
    await flushPromises();
    hints.fire({ type: "history_changed", sid, op: "delete" });
    await flushPromises();
    expect(root(wrapper).attributes("data-state")).toBe("deleted_elsewhere");
    expect(wrapper.get('[data-test="assistant-shell-deleted"]').text()).toContain(
      "This chat was deleted in another tab",
    );
    expect(store.state.sessions[sid]).toBeUndefined();
    await fake.current.history.save(sid);
    expect(fake.current.db.rows.size).toBe(0);
  });

  it("speaks one history outcome once, from the visible shell only", async () => {
    const { wrapper, store } = setup();
    open(store);
    const second = mount(AssistantShell, {
      props: { placement: "sidebar" },
      global: { plugins: [fakeRouter(), fakeVuex()] },
      attachTo: document.body,
    });
    await flushPromises();
    fake.current.history.announceText(raw("Chat deleted"));
    await flushPromises();
    const spoken = [wrapper, second].map((shell) =>
      shell.get('[data-test="assistant-status-region"]').text(),
    );
    expect(spoken.filter((text) => text === "Chat deleted")).toHaveLength(1);
    second.unmount();
  });

  it("says a chat opened from the list was deleted elsewhere, but never over a transcript", async () => {
    const { wrapper, store } = setup();
    store.open({ kind: "sidebar" }, { focus: "none" });
    await flushPromises();
    const notice = fake.current.history.deletedNotice as { value: unknown };
    notice.value = { sid: "gone", via: "server", opening: true };
    await flushPromises();
    expect(root(wrapper).attributes("data-state")).toBe("deleted_elsewhere");
    expect(wrapper.get('[data-test="assistant-shell-deleted"]').text()).toContain(
      "This chat was deleted elsewhere",
    );
    await wrapper.get('[data-test="assistant-shell-deleted"] button').trigger("click");
    open(store);
    await flushPromises();
    notice.value = { sid: "gone-too", via: "server", opening: true };
    await flushPromises();
    expect(root(wrapper).attributes("data-state")).toBe("conversation");
  });
});

describe("AssistantShell starter packs", () => {
  const DIGEST = "Starter packs for your data: Kubernetes\n\nPack: Kubernetes (id: kubernetes)";
  const ComposerStub = defineComponent({
    name: "AssistantComposer",
    props: { sid: { type: String, default: null }, sendChips: { type: Array, default: () => [] } },
    emits: ["remove-send-chip"],
    template: '<div data-test="assistant-composer" />',
  });

  beforeEach(() => {
    packs.enabled = true;
    packs.digest = DIGEST;
    resetDigestDismissalsForTests();
  });
  afterEach(() => {
    packs.enabled = false;
    packs.digest = null;
  });

  // The real shell composer slot, with the composer itself a double that shows what it was handed.
  const mountPanel = (props: Partial<AssistantShellProps> = {}) => {
    fake.current = fakeAssistant("available", {}, {}, 80, false, {});
    const wrapper = mount(AssistantShell, {
      props: { placement: "sidebar", ...props },
      slots: { transcript: '<div data-test="assistant-transcript">transcript</div>' },
      global: { plugins: [fakeRouter(), fakeVuex()], stubs: { AssistantComposer: ComposerStub } },
      attachTo: document.body,
    });
    return { wrapper, store: fake.current.store };
  };
  const sendChips = (wrapper: any) =>
    wrapper.getComponent({ name: "AssistantComposer" }).props("sendChips") as {
      id: string;
      data: string;
    }[];
  const newChat = (store: any) =>
    store.createSession({
      origin: { entryKind: "empty_state", objectKind: "none", container: "sidebar" },
    });

  it("tells the pack offer whether its host is on screen, which a page is by default (B1)", async () => {
    const { wrapper } = mountPanel();
    await flushPromises();
    const offer = () => wrapper.getComponent({ name: "StarterPackOffer" });
    expect(offer().props("visible")).toBe(true);
    await wrapper.setProps({ onScreen: false });
    expect(offer().props("visible")).toBe(false);
  });

  it("offers packs between the greeting and the starters, with the pack question first", async () => {
    const { wrapper } = mountPanel();
    await flushPromises();
    const welcome = wrapper.get('[data-test="assistant-welcome"]');
    expect(welcome.find('[data-test="assistant-pack-offer"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="assistant-starter-0"]').text()).toBe(
      "Which starter packs fit my data, and what will each one create?",
    );
    expect(wrapper.get('[data-test="assistant-starter-1"]').text()).toBe("Why did errors spike?");
  });

  it("shows the digest by the composer before any chat exists, and keeps the chat's draft empty", async () => {
    const { wrapper, store } = mountPanel();
    await flushPromises();
    expect(sendChips(wrapper).map((chip) => chip.data)).toEqual([DIGEST]);
    const sid = newChat(store);
    await flushPromises();
    expect(store.state.shell.activeSid).toBe(sid);
    expect(sendChips(wrapper)).toHaveLength(1);
    expect(store.state.sessions[sid].composer.chips).toEqual([]);
    expect(store.state.sessions[sid].composer.text).toBe("");
  });

  it("drops the digest from a chat once removed there, and offers it again in the next new chat", async () => {
    const { wrapper, store } = mountPanel();
    await flushPromises();
    const first = newChat(store);
    await flushPromises();
    wrapper.getComponent({ name: "AssistantComposer" }).vm.$emit("remove-send-chip", "x");
    await flushPromises();
    expect(sendChips(wrapper)).toEqual([]);
    // An empty chat is reused by New chat, so the first one is given a message before the next opens.
    store.state.sessions[first].messages.push({ role: "user", content: "hi" });
    const second = newChat(store);
    await flushPromises();
    expect(second).not.toBe(first);
    expect(store.state.shell.activeSid).toBe(second);
    expect(sendChips(wrapper)).toHaveLength(1);
  });

  it("keeps a removal made before the chat existed for the chat that then starts", async () => {
    const { wrapper, store } = mountPanel();
    await flushPromises();
    wrapper.getComponent({ name: "AssistantComposer" }).vm.$emit("remove-send-chip", "x");
    await flushPromises();
    newChat(store);
    await flushPromises();
    expect(sendChips(wrapper)).toEqual([]);
  });

  it("drops the digest for a chat once its staged digest chip is removed", async () => {
    const { wrapper, store } = mountPanel();
    await flushPromises();
    const sid = newChat(store);
    store.stage(sid, { text: "q", chips: [packDigestChip(DIGEST)], mode: "replace" });
    await flushPromises();
    expect(sendChips(wrapper)).toEqual([]);
    store.removeChip(sid, PACK_DIGEST_CHIP_ID);
    await flushPromises();
    expect(sendChips(wrapper)).toEqual([]);
  });

  it("keeps offering the digest after a refused send takes its chip back", async () => {
    const { wrapper, store } = mountPanel();
    await flushPromises();
    const sid = newChat(store);
    await flushPromises();
    store.addChip(sid, packDigestChip(DIGEST));
    await flushPromises();
    store.removeChip(sid, PACK_DIGEST_CHIP_ID);
    wrapper.getComponent({ name: "AssistantComposer" }).vm.$emit("send-chips-withdrawn", sid);
    await flushPromises();
    expect(sendChips(wrapper)).toHaveLength(1);
  });

  it("does not offer a digest the draft has no room for", async () => {
    const { wrapper, store } = mountPanel();
    await flushPromises();
    const sid = newChat(store);
    store.state.sessions[sid].composer.chips.push({
      ...packDigestChip("x"),
      id: "big",
      kind: "query",
      sizeBytes: MAX_CHIP_BYTES - 10,
    });
    await flushPromises();
    expect(sendChips(wrapper)).toEqual([]);
  });

  it("forgets a removal made before any chat once the welcome goes", async () => {
    const { wrapper } = mountPanel();
    await flushPromises();
    const composer = () => wrapper.getComponent({ name: "AssistantComposer" });
    composer().vm.$emit("remove-send-chip", "x");
    await flushPromises();
    expect(sendChips(wrapper)).toEqual([]);
    const offer = wrapper.findComponent({ name: "StarterPackOffer" });
    offer.vm.$emit("digest", null);
    await flushPromises();
    offer.vm.$emit("digest", DIGEST);
    await flushPromises();
    expect(sendChips(wrapper)).toHaveLength(1);
  });

  it("offers no packs in a chat an editor opened about its object", async () => {
    const { wrapper, store } = mountPanel();
    await flushPromises();
    store.createSession({
      origin: { entryKind: "editor_toggle", objectKind: "function", container: "sidebar" },
    });
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-pack-offer"]').exists()).toBe(false);
    expect(sendChips(wrapper)).toEqual([]);
  });

  it("stages the pack question with its digest chip and sends nothing", async () => {
    const { wrapper, store } = setup();
    await flushPromises();
    const send = vi.spyOn(store, "send");
    await wrapper.get('[data-test="assistant-starter-0"]').trigger("click");
    await flushPromises();
    const sid = store.state.shell.activeSid;
    expect(store.state.sessions[sid].composer.text).toBe(
      "Which starter packs fit my data, and what will each one create?",
    );
    expect(
      store.state.sessions[sid].composer.chips.filter(
        (chip: { id: string }) => chip.id === PACK_DIGEST_CHIP_ID,
      ),
    ).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["an editor dock", { placement: "docked" as const }],
    ["a chat window", { placement: "window" as const, sid: "w1" }],
    ["the full page", { placement: "full" as const, density: "roomy" as const }],
  ])("offers no packs in %s", async (_where, props) => {
    const { wrapper } = setup(props);
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-pack-offer"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Which starter packs fit my data");
  });

  it("keeps today's welcome when packs are not offered", async () => {
    packs.digest = null;
    const { wrapper } = mountPanel();
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-starter-0"]').text()).toBe("Why did errors spike?");
    expect(sendChips(wrapper)).toEqual([]);
  });
});
