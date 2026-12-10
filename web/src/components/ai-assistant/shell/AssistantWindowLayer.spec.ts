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

import { config, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick } from "vue";

import { runEscapeLadder } from "@/composables/assistant";

import { fakeAssistant, fakeRouter, fakeVuex } from "../__tests__/fakeAssistant";
import AssistantWindowLayer from "./AssistantWindowLayer.vue";

// The setup stubs ResizeObserver, so unstubAllGlobals drops it; messages measure with it.
const SETUP_RESIZE_OBSERVER = globalThis.ResizeObserver;
function unstubGlobals(): void {
  vi.unstubAllGlobals();
  globalThis.ResizeObserver = SETUP_RESIZE_OBSERVER;
}

// setupTests stubs the shell for the layout specs; this spec renders the real one.
delete config.global.stubs.AssistantWindowLayer;

const { fake, lg, track, toast } = vi.hoisted(() => ({
  toast: vi.fn(),
  fake: { current: null as any },
  lg: { value: true },
  track: vi.fn(),
}));

vi.mock("@/composables/useBreakpoint", async () => {
  const { computed, reactive } = await import("vue");
  const state = reactive(lg);
  return {
    default: () => ({
      lgUp: computed(() => state.value),
      mdUp: computed(() => state.value),
      isMobile: computed(() => !state.value),
      isTablet: computed(() => false),
      isDesktop: computed(() => state.value),
    }),
  };
});
vi.mock("@/composables/assistant", async (importOriginal) => {
  const { computed } = await import("vue");
  const original = await importOriginal<typeof import("@/composables/assistant")>();
  return {
    ...original,
    useAssistantStore: () => fake.current.store,
    useAssistantHistory: () => fake.current.history,
    useAssistantCapability: () => fake.current.handle,
    useAssistantStarters: () => ({
      starters: computed(() => []),
      loading: computed(() => false),
      scope: computed(() => ({ org: "default", streamCount: 1, timeRange: null, canWrite: "yes" })),
    }),
  };
});
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));
vi.mock("@/services/assistantAnalytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/assistantAnalytics")>()),
  trackAssistant: track,
}));

const ORIGIN = { entryKind: "header_button", objectKind: "none", container: "window" } as const;

const newChat = () => fake.current.store.createSession({ origin: ORIGIN, detached: true });

const mounted: VueWrapper[] = [];

async function setup(path = "/logs") {
  const router = fakeRouter();
  await router.push(path);
  const wrapper = mount(
    defineComponent({
      setup: () => () =>
        h("div", [
          h("main", { "data-test": "main-content" }, [h("button", { id: "page" }, "page")]),
          h(AssistantWindowLayer),
        ]),
    }),
    { global: { plugins: [router, fakeVuex()] }, attachTo: document.body },
  );
  mounted.push(wrapper);
  await flushPromises();
  return { wrapper, router };
}

const windows = () => document.body.querySelectorAll('[data-test="assistant-window"]');

const tray = () => document.body.querySelector('[data-test="assistant-minimised-edge"]');

const unreadThread = () => {
  const sid = newChat();
  fake.current.store.state.sessions[sid].unread = true;
  return sid;
};

const status = () =>
  document.body.querySelector('[data-test="assistant-window-status"]')?.textContent ?? "";

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  lg.value = true;
  fake.current = fakeAssistant();
  vi.stubGlobal("CSS", { escape: (value: string) => value });
});

afterEach(() => {
  mounted.splice(0).forEach((wrapper) => wrapper.unmount());
  document.body.innerHTML = "";
  document.body.style.pointerEvents = "";
  Reflect.deleteProperty(document, "elementsFromPoint");
  unstubGlobals();
  track.mockClear();
});

describe("AssistantWindowLayer", () => {
  it("renders one window per open chat, each with its own chat, and a chip for the minimised one", async () => {
    const { store } = fake.current;
    const [a, b, c] = [newChat(), newChat(), newChat()];
    for (const sid of [a, b, c]) store.floatChat(sid, { focus: "none" });
    await setup();
    expect(windows()).toHaveLength(2);
    const shown = [...windows()].map((w) => (w as HTMLElement).dataset.assistantWindow);
    expect(shown.sort()).toEqual([b, c].sort());
    const chips = document.body.querySelectorAll<HTMLElement>('[data-test="assistant-tray-chip"]');
    expect([...chips].map((chip) => chip.dataset.sid)).toEqual([a]);
  });

  it("moves the minimised chats' tab off a window that is moved over it", async () => {
    Object.assign(document, { elementsFromPoint: () => [] });
    const { store } = fake.current;
    const [a, b] = [newChat(), newChat()];
    for (const sid of [a, b]) store.floatChat(sid, { focus: "none" });
    store.minimiseWindow(a, "button");
    await setup();
    const [vw, vh] = [window.innerWidth, window.innerHeight];
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;
    const edge = tray() as HTMLElement;
    const moved = () => Number(edge.style.getPropertyValue("--assistant-edge-shift") || 0);
    edge.getBoundingClientRect = () => rect(vw - 152 - moved(), vh - 32, 56, 24);
    const win = windows()[0] as HTMLElement;
    win.getBoundingClientRect = () => rect(vw - 456, vh - 584, 448, 576);
    store.setWindowGeometry(b, { ...store.windowOf(b)!.geometry, dxRem: 0.5, dyRem: 0.5 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(edge.style.getPropertyValue("--assistant-edge-shift")).toBe("368");
  });

  it("keeps an open window up over the full view, and shows none below lg", async () => {
    const { store } = fake.current;
    const sid = newChat();
    store.floatChat(sid, { focus: "none" });
    await setup("/?thread=");
    expect(windows()).toHaveLength(1);
    expect(store.windowOf(sid)?.state).toBe("open");
    mounted.splice(0).forEach((wrapper) => wrapper.unmount());
    store.minimiseWindow(sid, "button");
    lg.value = false;
    await setup();
    expect(windows()).toHaveLength(0);
    expect(tray()).not.toBeNull();
  });

  it("opens a chat on the full view behind a window, and takes only that chat out of its window", async () => {
    const { store } = fake.current;
    const [a, b] = [newChat(), newChat()];
    store.floatChat(a, { focus: "none" });
    store.floatChat(b, { focus: "none" });
    store.open({ kind: "full" }, { sid: b, focus: "none" });
    await setup(`/?thread=${b}`);
    const shown = [...windows()].map((el) => (el as HTMLElement).dataset.assistantWindow);
    expect(shown).toEqual([a]);
    expect(store.windowOf(b)).toBeNull();
    expect(store.state.shell.activeSid).toBe(b);
  });

  it("keeps minimised chips on the full thread view, all but the chat on screen", async () => {
    const { store } = fake.current;
    const [a, b] = [newChat(), newChat()];
    for (const sid of [a, b]) {
      store.floatChat(sid, { focus: "none" });
      store.minimiseWindow(sid, "button");
    }
    store.restoreWindow(b, { focus: "none" });
    store.open({ kind: "full" }, { sid: b, focus: "none" });
    const { router } = await setup(`/?thread=${b}`);
    const chips = [
      ...document.body.querySelectorAll<HTMLElement>('[data-test="assistant-tray-chip"]'),
    ];
    expect(chips.map((chip) => chip.dataset.sid)).toEqual([a]);
    expect(windows()).toHaveLength(0);
    chips[0].querySelector<HTMLElement>('[data-test="assistant-tray-chip-restore"]')!.click();
    await flushPromises();
    expect(router.currentRoute.value.query.thread).toBe(a);
    expect(store.state.shell.activeSid).toBe(a);
  });

  it("keeps the chips up when focus lands on a large page area, and steps aside only for a control they hide", async () => {
    const { store } = fake.current;
    const sid = newChat();
    store.floatChat(sid, { focus: "none" });
    store.minimiseWindow(sid, "button");
    unreadThread();
    await setup();
    const bar = document.body.querySelector<HTMLElement>('[data-test="threads-bar"]')!;
    bar.getBoundingClientRect = () =>
      ({ left: 900, right: 1000, top: 900, bottom: 940 }) as DOMRect;
    const main = document.querySelector<HTMLElement>("main")!;
    main.getBoundingClientRect = () => ({ left: 0, right: 1200, top: 0, bottom: 1000 }) as DOMRect;
    vi.spyOn(main, "matches").mockReturnValue(true);
    main.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flushPromises();
    expect(bar.style.display).not.toBe("none");
    const page = document.getElementById("page")!;
    page.getBoundingClientRect = () =>
      ({ left: 920, right: 980, top: 905, bottom: 935 }) as DOMRect;
    vi.spyOn(page, "matches").mockReturnValue(true);
    page.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flushPromises();
    expect(bar.style.display).toBe("none");
  });

  it("puts focus on a minimised window's chip when nothing on the page sent it there", async () => {
    const { store } = fake.current;
    const sid = newChat();
    store.floatChat(sid, { focus: "none" });
    await setup();
    const el = windows()[0] as HTMLElement;
    el.addEventListener("keydown", (e) => runEscapeLadder(e as KeyboardEvent), { once: true });
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(document.activeElement?.getAttribute("data-test")).toBe("assistant-minimised-focus");
    expect(store.windowOf(sid)?.state).toBe("minimised");
  });

  it("flies the window into the tab first, hides it once the flight lands, and focuses the tab", async () => {
    const { store } = fake.current;
    const sid = newChat();
    store.floatChat(sid, { focus: "none" });
    let land!: () => void;
    const animate = vi.fn(() => ({
      finished: new Promise<void>((resolve) => (land = resolve)),
      cancel: vi.fn(),
      finish: vi.fn(),
    }));
    HTMLElement.prototype.animate = animate as never;
    try {
      await setup();
      document.body.querySelector<HTMLElement>('[data-test="assistant-window-minimise"]')!.click();
      await flushPromises();
      expect(animate).toHaveBeenCalled();
      expect(store.windowOf(sid)?.state).not.toBe("minimised");
      land();
      await flushPromises();
      expect(store.windowOf(sid)?.state).toBe("minimised");
      expect(document.activeElement?.getAttribute("data-test")).toBe("assistant-minimised-focus");
    } finally {
      delete (HTMLElement.prototype as { animate?: unknown }).animate;
    }
  });

  it("minimises on Escape from inside a window (rung g) and reports the reason", async () => {
    const { store } = fake.current;
    const sid = newChat();
    store.floatChat(sid, { focus: "none" });
    await setup();
    const el = windows()[0] as HTMLElement;
    let handled = false;
    el.addEventListener("keydown", (e) => (handled = runEscapeLadder(e as KeyboardEvent)), {
      once: true,
    });
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(handled).toBe(true);
    await flushPromises();
    expect(store.windowOf(sid)?.state).toBe("minimised");
    expect(track).toHaveBeenCalledWith("ai_window_minimised", { reason: "escape" });
    expect(windows()).toHaveLength(0);
    expect(tray()).not.toBeNull();
  });

  it("leaves Escape outside a window to the other rungs", async () => {
    const { store } = fake.current;
    const sid = newChat();
    store.floatChat(sid, { focus: "none" });
    await setup();
    const page = document.getElementById("page")!;
    page.addEventListener("keydown", (e) => runEscapeLadder(e as KeyboardEvent), { once: true });
    page.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(store.windowOf(sid)?.state).toBe("open");
  });

  it("speaks a move through its own status region", async () => {
    const { store } = fake.current;
    const sid = newChat();
    await setup();
    store.floatChat(sid, { focus: "none" });
    await flushPromises();
    expect(status()).toContain("is now a floating window.");
  });

  it("goes inert under a modal scrim", async () => {
    const { store } = fake.current;
    store.floatChat(newChat(), { focus: "none" });
    await setup();
    document.body.style.pointerEvents = "none";
    await flushPromises();
    await nextTick();
    expect(
      document.body.querySelector('[data-test="assistant-window-layer"]')!.hasAttribute("inert"),
    ).toBe(true);
  });

  it("leaves the sheet's bottom inset alone when its tray comes and goes (R2-02)", async () => {
    const { store } = fake.current;
    const sid = newChat();
    store.floatChat(sid, { focus: "none" });
    await setup();
    const style = document.documentElement.style;
    style.setProperty("--o-assistant-inset-bottom", "320");
    store.minimiseWindow(sid, "button");
    await flushPromises();
    expect(style.getPropertyValue("--o-assistant-inset-bottom")).toBe("320");
    store.closeWindow(sid);
    await flushPromises();
    expect(style.getPropertyValue("--o-assistant-inset-bottom")).toBe("320");
    style.removeProperty("--o-assistant-inset-bottom");
  });

  it("collapses a window that fully covers a keyboard-focused page control, and undoes it (SC 2.4.11)", async () => {
    const { store } = fake.current;
    const sid = newChat();
    store.floatChat(sid, { focus: "none" });
    await setup();
    const el = windows()[0] as HTMLElement;
    const page = document.getElementById("page")!;
    el.getBoundingClientRect = () => ({ left: 0, right: 500, top: 0, bottom: 500 }) as DOMRect;
    page.getBoundingClientRect = () =>
      ({ left: 100, right: 200, top: 300, bottom: 340 }) as DOMRect;
    vi.spyOn(page, "matches").mockReturnValue(true);
    page.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flushPromises();
    expect(el.hasAttribute("data-collapsed")).toBe(true);
    document.body.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flushPromises();
    expect(el.hasAttribute("data-collapsed")).toBe(false);
  });

  it("keeps every minimised chat on screen as its own chip while a window or the sidebar is open", async () => {
    const { store } = fake.current;
    const [a, b] = [newChat(), newChat()];
    for (const sid of [a, b]) {
      store.floatChat(sid, { focus: "none" });
      store.minimiseWindow(sid, "button");
    }
    store.floatChat(newChat(), { focus: "none" });
    await setup();
    const bar = () => document.body.querySelector<HTMLElement>('[data-test="threads-bar"]');
    const chips = () =>
      [...document.body.querySelectorAll<HTMLElement>('[data-test="assistant-tray-chip"]')].map(
        (chip) => chip.dataset.sid,
      );
    expect(bar()?.style.display).not.toBe("none");
    expect(chips()).toEqual([a, b]);
    store.open({ kind: "sidebar" }, { focus: "none" });
    await flushPromises();
    expect(bar()?.style.display).not.toBe("none");
    expect(chips()).toEqual([a, b]);
  });

  it("opens New chat from a window in a new window and keeps the old chat as a chip", async () => {
    const { store } = fake.current;
    const old = newChat();
    store.state.sessions[old].messages.push({ role: "user", content: "hi" } as never);
    store.floatChat(old, { focus: "none" });
    await setup();
    document.body.querySelector<HTMLElement>('[data-test="assistant-thread-new"]')?.click();
    await flushPromises();
    const shown = [...windows()].map((w) => (w as HTMLElement).dataset.assistantWindow);
    expect(shown).toHaveLength(1);
    expect(shown[0]).not.toBe(old);
    expect(store.windowOf(old)?.state).toBe("minimised");
    const chip = document.body.querySelector<HTMLElement>('[data-test="assistant-tray-chip"]');
    expect(chip?.dataset.sid).toBe(old);
  });

  it("keeps the Threads bar shown while a keyboard user is on the minimised tab", async () => {
    const { store } = fake.current;
    const sid = newChat();
    store.floatChat(sid, { focus: "none" });
    store.minimiseWindow(sid, "button");
    unreadThread();
    await setup();
    const bar = document.body.querySelector<HTMLElement>('[data-test="threads-bar"]')!;
    const toggle = document.body.querySelector<HTMLElement>(
      '[data-test="assistant-minimised-focus"]',
    )!;
    const box = { left: 0, right: 500, top: 0, bottom: 500 } as DOMRect;
    bar.getBoundingClientRect = () => box;
    toggle.getBoundingClientRect = () => box;
    vi.spyOn(toggle, "matches").mockReturnValue(true);
    toggle.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await flushPromises();
    expect(bar.style.display).not.toBe("none");
  });

  it("returns focus to the page control it came from after the last window minimises", async () => {
    const { store } = fake.current;
    const sid = newChat();
    store.floatChat(sid, { focus: "none" });
    await setup();
    const page = document.getElementById("page")!;
    page.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    const minimise = document.body.querySelector<HTMLElement>(
      '[data-test="assistant-window-minimise"]',
    )!;
    minimise.focus();
    minimise.click();
    await flushPromises();
    expect(document.activeElement).toBe(page);
  });

  it("hides a window closed mid-answer, and its toast offers Stop", async () => {
    const { store } = fake.current;
    const sid = newChat();
    store.state.sessions[sid].title = "Cart errors" as never;
    store.state.sessions[sid].turn = { state: "responding.writing" } as never;
    store.floatChat(sid, { focus: "none" });
    await setup();
    toast.mockClear();
    document.body.querySelector<HTMLElement>('[data-test="assistant-window-close"]')?.click();
    await flushPromises();
    expect(windows()).toHaveLength(0);
    expect(store.state.sessions[sid].turn.state).toBe("responding.writing");
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Cart errors is still answering",
        action: expect.objectContaining({ label: "Stop" }),
      }),
    );
  });

  it("raises no toast for a finished chat, nor for one that waits on a decision", async () => {
    const { store } = fake.current;
    const sid = newChat();
    store.state.sessions[sid].turn = { state: "done" } as never;
    store.floatChat(sid, { focus: "none" });
    await setup();
    toast.mockClear();
    document.body.querySelector<HTMLElement>('[data-test="assistant-window-close"]')?.click();
    await flushPromises();
    expect(toast).not.toHaveBeenCalled();
  });
});
