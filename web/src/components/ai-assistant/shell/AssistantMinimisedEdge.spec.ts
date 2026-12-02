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

import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";

import AssistantMinimisedEdge from "./AssistantMinimisedEdge.vue";
import type { ThreadPill } from "./threadsBar";

const { landed, rows } = vi.hoisted(() => ({
  landed: { value: true },
  rows: { value: [] as any },
}));

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantHistory: () => ({ rows: ref(rows.value) }),
}));
vi.mock("./minimiseMotion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./minimiseMotion")>()),
  pulseTab: () => landed.value,
}));

const LONG = "build a dashboard with the checkout latency by region";

const pill = (sid: string, title: string): ThreadPill =>
  ({ sid, title, signal: "idle" }) as ThreadPill;

const mounted: VueWrapper[] = [];

function setup(pills: ThreadPill[]) {
  const wrapper = mount(AssistantMinimisedEdge, {
    props: { pills },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

const q = (id: string) => document.body.querySelector<HTMLElement>(`[data-test="${id}"]`);
const title = () => q("assistant-minimised-title")!;
const expanded = () => title().hasAttribute("data-expanded");

async function minimise(wrapper: VueWrapper, pills: ThreadPill[]) {
  await wrapper.setProps({ pills });
  await nextTick();
  await nextTick();
}

beforeEach(() => {
  vi.useFakeTimers();
  landed.value = true;
  rows.value = [];
});

afterEach(() => {
  mounted.splice(0).forEach((wrapper) => wrapper.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("AssistantMinimisedEdge tray tab", () => {
  it("sits fully inside the viewport with an inset, never flush with the bottom", () => {
    setup([pill("a", "one")]);
    const nav = q("assistant-minimised-edge")!;
    expect(nav.className).toContain("bottom-2");
    expect(nav.className).not.toMatch(/(^|\s)bottom-0(\s|$)/);
    expect(q("assistant-minimised-focus")!.className).not.toMatch(/translate-y/);
  });

  it("expands with the truncated title after a minimise lands, then collapses after 4s", async () => {
    const wrapper = setup([]);
    await minimise(wrapper, [pill("a", LONG)]);
    expect(expanded()).toBe(true);
    expect(title().textContent).toBe("build a dashboard with t…");
    vi.advanceTimersByTime(3900);
    await nextTick();
    expect(expanded()).toBe(true);
    vi.advanceTimersByTime(200);
    await nextTick();
    expect(expanded()).toBe(false);
    expect(q("assistant-minimised-count")!.textContent).toBe("1");
  });

  it("announces a chat again when it is minimised after the tray emptied", async () => {
    const wrapper = setup([]);
    await minimise(wrapper, [pill("a", "one")]);
    vi.advanceTimersByTime(4100);
    await nextTick();
    expect(expanded()).toBe(false);
    await minimise(wrapper, []);
    await minimise(wrapper, [pill("a", "one")]);
    expect(expanded()).toBe(true);
    expect(title().textContent).toBe("one");
  });

  it("does not expand for a chat that was already minimised on load", async () => {
    landed.value = false;
    const wrapper = setup([]);
    await minimise(wrapper, [pill("a", LONG)]);
    expect(expanded()).toBe(false);
  });

  it("swaps without a width transition under reduced motion", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const wrapper = setup([]);
    await minimise(wrapper, [pill("a", "short")]);
    expect(expanded()).toBe(true);
    expect(title().className).toContain("motion-reduce:transition-none");
    vi.advanceTimersByTime(4100);
    await nextTick();
    expect(expanded()).toBe(false);
  });

  it("expands on hover for a lone chat and folds on leave", async () => {
    setup([pill("a", "short")]);
    expect(expanded()).toBe(false);
    const nav = q("assistant-minimised-edge")!;
    nav.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    await nextTick();
    expect(expanded()).toBe(true);
    expect(title().textContent).toBe("short");
    nav.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }));
    await nextTick();
    expect(expanded()).toBe(false);
  });

  it("leaves the listing to the panel when several chats are minimised", async () => {
    setup([pill("a", "one"), pill("b", "two")]);
    q("assistant-minimised-edge")!.dispatchEvent(
      new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }),
    );
    await nextTick();
    expect(expanded()).toBe(false);
    vi.advanceTimersByTime(200);
    await nextTick();
    expect(q("assistant-minimised-edge")!.hasAttribute("data-open")).toBe(true);
    expect(document.body.querySelectorAll('[data-test="assistant-tray-chip"]')).toHaveLength(2);
  });

  it("keeps the tab focusable and named for screen readers", () => {
    setup([pill("a", "one")]);
    const tab = q("assistant-minimised-focus")!;
    expect(tab.tagName).toBe("BUTTON");
    expect(tab.getAttribute("aria-label")).toBeTruthy();
    expect(title().getAttribute("aria-hidden")).toBe("true");
  });
});
