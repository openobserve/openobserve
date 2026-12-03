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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";

import enUS from "@/locales/languages/en-US.json";
import { formatRelative } from "@/utils/formatters";

import AssistantMinimisedEdge from "./AssistantMinimisedEdge.vue";

const { rows } = vi.hoisted(() => ({ rows: { current: null as any } }));

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantHistory: () => ({ rows: rows.current }),
}));

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const PILLS = [{ sid: "s1", title: "Checkout errors", signal: "idle" as const }];

let wrapper: VueWrapper | null = null;

function setup() {
  wrapper = mount(AssistantMinimisedEdge, { props: { pills: PILLS }, attachTo: document.body });
  return wrapper;
}

const edge = () =>
  document.body.querySelector<HTMLElement>('[data-test="assistant-minimised-edge"]')!;
const tab = () =>
  document.body.querySelector<HTMLElement>('[data-test="assistant-minimised-focus"]')!;

const hover = (type: "pointerover" | "pointerout") =>
  tab().dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse" }));

function strings(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (!node || typeof node !== "object") return [];
  return Object.values(node).flatMap(strings);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  rows.current = ref([{ sid: "s1", updatedAt: NOW - 39 * 60_000 }]);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("AssistantMinimisedEdge", () => {
  it("keeps a panel the hover opened open when the tab is clicked later (#29)", async () => {
    setup();
    hover("pointerover");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(edge().hasAttribute("data-open")).toBe(true);
    tab().click();
    await flushPromises();
    expect(edge().hasAttribute("data-open")).toBe(true);
    expect(tab().getAttribute("aria-expanded")).toBe("true");
  });

  it("keeps a clicked-open panel open when the pointer leaves, and a second click closes it", async () => {
    setup();
    hover("pointerover");
    await vi.advanceTimersByTimeAsync(1_000);
    tab().click();
    hover("pointerout");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(edge().hasAttribute("data-open")).toBe(true);
    tab().click();
    await flushPromises();
    expect(edge().hasAttribute("data-open")).toBe(false);
  });

  it("still closes a panel the hover alone opened once the pointer leaves", async () => {
    setup();
    hover("pointerover");
    await vi.advanceTimersByTimeAsync(1_000);
    hover("pointerout");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(edge().hasAttribute("data-open")).toBe(false);
  });

  it("gives the resting tab a hit area of at least 44 by 24 px (#29)", () => {
    setup();
    const classes = tab().className.split(/\s+/);
    // 11 and 6 spacing steps are 2.75rem by 1.5rem, which is 44 by 24 px at the default root size.
    expect(classes).toContain("min-w-11!");
    expect(classes).toContain("before:h-6");
    expect(classes).toContain("before:inset-x-0");
  });

  it("says a chat's age with the same words as the Recent chats cards (#30)", () => {
    setup();
    const updated = NOW - 39 * 60_000;
    const row = document.body.querySelector('[data-test="assistant-tray-chip"]')!;
    expect(row.textContent).toContain(formatRelative(updated, NOW));
    expect(row.textContent).not.toContain("39 min ago");
  });

  it("spells minimize the US way in every en-US string (#30)", () => {
    expect(strings(enUS).filter((text) => /minimis/i.test(text))).toEqual([]);
  });
});
