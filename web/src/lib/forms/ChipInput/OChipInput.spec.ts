// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, nextTick, ref, type Component } from "vue";
import OChipInput from "./OChipInput.vue";
import { raw } from "@/types/i18n";

let wrapper: VueWrapper | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const suggestions = [
  { key: "a", label: raw("a") },
  { key: "b", label: raw("b") },
];

function mountInput(props: Record<string, unknown> = {}, slots: Record<string, unknown> = {}) {
  wrapper = mount(OChipInput, {
    attachTo: document.body,
    props: { modelValue: "", open: false, suggestions, dataTest: "ci", ...props },
    slots,
  });
  return wrapper;
}

const caret = () => document.querySelector<HTMLInputElement>('[data-test="ci-input"]')!;

async function key(name: string, init: KeyboardEventInit = {}) {
  caret().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, ...init }));
  await flushPromises();
}

describe("OChipInput", () => {
  it("lets the default slot place the caret among its chips", async () => {
    const before = ref(true);
    const Host = defineComponent({
      setup() {
        return () =>
          h(
            OChipInput,
            { modelValue: "", open: false, suggestions, inlineCaret: true, dataTest: "ci" },
            {
              default: ({ caret: Caret }: { caret: Component }) => [
                before.value ? h(Caret, { grow: false }) : null,
                h("span", { "data-test": "chip" }, "chip"),
                before.value ? null : h(Caret),
              ],
            },
          );
      },
    });
    wrapper = mount(Host, { attachTo: document.body });
    await flushPromises();
    const place = () => caret().closest("[data-o-chip-caret]")!;
    expect(place().nextElementSibling?.getAttribute("data-test")).toBe("chip");
    expect(caret().classList).toContain("field-sizing-content");
    const input = caret();
    input.focus();
    before.value = false;
    await flushPromises();
    // The same input moved after the chip and kept the focus.
    expect(caret()).toBe(input);
    expect(place().previousElementSibling?.getAttribute("data-test")).toBe("chip");
    expect(document.activeElement).toBe(input);
    expect(caret().classList).toContain("flex-1");
  });

  it("lets a resting caret narrow to nothing so it never widens a full line", async () => {
    const Host = defineComponent({
      setup() {
        return () =>
          h(
            OChipInput,
            { modelValue: "", open: false, suggestions, inlineCaret: true, dataTest: "ci" },
            { default: ({ caret: Caret }: { caret: Component }) => [h(Caret, { shrink: true })] },
          );
      },
    });
    wrapper = mount(Host, { attachTo: document.body });
    await flushPromises();
    expect(caret().classList).toContain("min-w-0");
    expect(caret().classList).not.toContain("min-w-24");
  });

  it("moves the caret with Left and Right only while nothing is typed", async () => {
    const input = mountInput();
    await key("ArrowLeft");
    await key("ArrowRight");
    expect(input.emitted("caret-move")).toEqual([[-1], [1]]);
    await input.setProps({ modelValue: "le" });
    await key("ArrowLeft");
    expect(input.emitted("caret-move")).toHaveLength(2);
  });

  it("emits delete-empty on Delete at an empty caret", async () => {
    const input = mountInput({ open: true });
    await key("Delete");
    expect(input.emitted("delete-empty")).toHaveLength(1);
  });

  it("applies with Ctrl or Cmd + Enter while the list is shut, so only a plain Enter submits", async () => {
    const input = mountInput();
    await key("Enter", { ctrlKey: true });
    await key("Enter", { metaKey: true });
    expect(input.emitted("apply")).toHaveLength(2);
    expect(input.emitted("enter")).toBeUndefined();
    await key("Enter");
    expect(input.emitted("enter")).toHaveLength(1);
  });

  it("applies with Ctrl or Cmd + Enter instead of picking the highlighted row", async () => {
    const input = mountInput({ open: true, multiple: true });
    await key("Enter", { ctrlKey: true });
    await key("Enter", { metaKey: true });
    expect(input.emitted("apply")).toHaveLength(2);
    expect(input.emitted("select")).toBeUndefined();
  });

  it("applies on Enter after rows were ticked with the mouse instead of unticking the hovered one", async () => {
    const input = mountInput({
      open: true,
      multiple: true,
      suggestions: [
        { key: "a", label: raw("a"), selected: true },
        { key: "b", label: raw("b"), selected: true },
      ],
    });
    await flushPromises();
    const row = document.querySelector<HTMLElement>('[data-test="ci-suggest-item-b"]')!;
    row.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
    row.click();
    await key("Enter");
    expect(input.emitted("select")!.map(([k]) => k)).toEqual(["b"]);
    expect(input.emitted("apply")).toHaveLength(1);
  });

  it("still ticks the hovered row on Enter when nothing is ticked yet", async () => {
    const input = mountInput({ open: true, multiple: true });
    await flushPromises();
    document
      .querySelector<HTMLElement>('[data-test="ci-suggest-item-b"]')!
      .dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
    await key("Enter");
    expect(input.emitted("select")!.map(([k]) => k)).toEqual(["b"]);
    expect(input.emitted("apply")).toBeUndefined();
  });

  it("keeps Enter on a row picked with the arrow keys as a tick, even with other rows ticked", async () => {
    const input = mountInput({
      open: true,
      multiple: true,
      suggestions: [
        { key: "a", label: raw("a"), selected: true },
        { key: "b", label: raw("b") },
      ],
    });
    await key("ArrowDown");
    await key("Enter");
    expect(input.emitted("select")!.map(([k]) => k)).toEqual(["b"]);
    expect(input.emitted("apply")).toBeUndefined();
  });

  it("ticks the highlighted row with Space in a multi-select and keeps it highlighted", async () => {
    const input = mountInput({ open: true, multiple: true });
    await key("ArrowDown");
    await key(" ");
    await input.setProps({ autoHighlight: false });
    await key(" ");
    expect(input.emitted("select")!.map(([key]) => key)).toEqual(["b", "b"]);
  });

  it("lets a comma be typed unless the input is a multi-select", async () => {
    const input = mountInput({ open: true });
    const typed = new KeyboardEvent("keydown", { key: ",", bubbles: true, cancelable: true });
    caret().dispatchEvent(typed);
    await flushPromises();
    expect(typed.defaultPrevented).toBe(false);
    expect(input.emitted("separator")).toBeUndefined();
    await input.setProps({ multiple: true });
    const split = new KeyboardEvent("keydown", { key: ",", bubbles: true, cancelable: true });
    caret().dispatchEvent(split);
    await flushPromises();
    expect(split.defaultPrevented).toBe(true);
    expect(input.emitted("separator")).toEqual([[","]]);
  });

  it("lets a comma be typed into the list's search box", async () => {
    const input = mountInput({ open: true, searchInList: true });
    await flushPromises();
    const search = document.querySelector<HTMLInputElement>('[data-test="ci-search"]')!;
    const typed = new KeyboardEvent("keydown", { key: ",", bubbles: true, cancelable: true });
    search.dispatchEvent(typed);
    expect(typed.defaultPrevented).toBe(false);
    expect(input.emitted("separator")).toBeUndefined();
  });

  it("heads a section once and rules it off from the rows after it", async () => {
    mountInput({
      open: true,
      suggestions: [
        { key: "r1", label: "one", section: "Recent" },
        { key: "r2", label: "two", section: "Recent" },
        { key: "f", label: "field" },
      ],
    });
    await nextTick();
    const list = document.body.querySelector('[role="listbox"]')!;
    const presentation = list.querySelectorAll('[role="presentation"]');
    expect(presentation).toHaveLength(2);
    expect(presentation[0].textContent).toContain("Recent");
    expect(presentation[0].nextElementSibling!.textContent).toContain("one");
    expect(presentation[1].nextElementSibling!.textContent).toContain("field");
  });

  it("passes the pick's modifiers along", async () => {
    const input = mountInput({ open: true });
    await key("Enter", { shiftKey: true });
    expect((input.emitted("select")![0][1] as KeyboardEvent).shiftKey).toBe(true);
  });

  it("keeps the typed character when typing opens the list", async () => {
    const input = mountInput();
    const select = vi.spyOn(HTMLInputElement.prototype, "select");
    caret().value = "l";
    caret().dispatchEvent(new Event("input"));
    await input.setProps({ open: true, modelValue: "l" });
    await flushPromises();
    expect(select).not.toHaveBeenCalled();
  });

  it("caps the field at maxRows lines of chips and scrolls inside it", async () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    });
    // Four lines of 24px chips, one every 30px: tops at 0, 30, 60, 90.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const line = Number(this.dataset.line ?? -1);
      const top = line < 0 ? 0 : line * 30;
      return { top, bottom: top + 24, height: line < 0 ? 0 : 24, width: 10 } as DOMRect;
    });
    const chips = () => [0, 1, 2, 3].map((line) => h("span", { "data-line": line }, "x"));
    const input = mountInput({ maxRows: 3 }, { default: chips });
    window.dispatchEvent(new Event("resize"));
    await flushPromises();
    const lines = input.find("[data-o-chip-lines]");
    // jsdom loads no stylesheet, so with no row gap the cap ends where the fourth line starts.
    expect(lines.attributes("style")).toContain("max-height: 90px");
    expect(lines.classes()).toContain("overflow-y-auto");
    vi.unstubAllGlobals();
  });

  it("lifts and restores the cap when maxRows changes after mount", async () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const line = Number(this.dataset.line ?? -1);
      const top = line < 0 ? 0 : line * 30;
      return { top, bottom: top + 24, height: line < 0 ? 0 : 24, width: 10 } as DOMRect;
    });
    const chips = () => [0, 1, 2, 3].map((line) => h("span", { "data-line": line }, "x"));
    const input = mountInput({ maxRows: 3 }, { default: chips });
    await flushPromises();
    const lines = () => input.find("[data-o-chip-lines]");
    expect(lines().attributes("style")).toContain("max-height: 90px");
    await input.setProps({ maxRows: 0 });
    await flushPromises();
    expect(lines().attributes("style") ?? "").not.toContain("max-height");
    await input.setProps({ maxRows: 3 });
    await flushPromises();
    expect(lines().attributes("style")).toContain("max-height: 90px");
    vi.unstubAllGlobals();
  });

  describe("sideways scrolling", () => {
    // The lines box shows x 100..400 of chips laid out 1000px wide.
    function layout(rects: Record<string, [number, number]>) {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
        this: HTMLElement,
      ) {
        const [left, right] = this.hasAttribute("data-o-chip-lines")
          ? [100, 400]
          : (rects[this.dataset.chip ?? ""] ?? [0, 0]);
        return { left, right, top: 0, bottom: 20, width: right - left, height: 20 } as DOMRect;
      });
    }
    const chipSlot = () =>
      ["near", "far", "behind", "wide"].map((name) => h("button", { "data-chip": name }, name));
    const chip = (name: string) => document.querySelector<HTMLElement>(`[data-chip="${name}"]`)!;
    function scroller(scrollLeft: number) {
      const lines = document.querySelector<HTMLElement>("[data-o-chip-lines]")!;
      Object.defineProperty(lines, "scrollWidth", { value: 1000, configurable: true });
      Object.defineProperty(lines, "clientWidth", { value: 300, configurable: true });
      lines.scrollLeft = scrollLeft;
      return lines;
    }

    it("lets the chips scroll sideways inside the field", () => {
      mountInput();
      expect(document.querySelector("[data-o-chip-lines]")!.classList).toContain("overflow-x-auto");
    });

    it("scrolls a chip that takes focus past either edge to the nearest edge", () => {
      layout({ near: [150, 200], far: [450, 520], behind: [40, 90] });
      mountInput({}, { default: chipSlot });
      const lines = scroller(200);
      chip("near").focus();
      expect(lines.scrollLeft).toBe(200);
      chip("far").focus();
      expect(lines.scrollLeft).toBe(320);
      chip("behind").focus();
      expect(lines.scrollLeft).toBe(260);
    });

    it("lines up a chip wider than the field with its start", () => {
      layout({ wide: [380, 900] });
      mountInput({}, { default: chipSlot });
      const lines = scroller(0);
      chip("wide").focus();
      expect(lines.scrollLeft).toBe(280);
    });

    it("leaves a field with nothing to scroll alone", () => {
      layout({ far: [450, 520] });
      mountInput({}, { default: chipSlot });
      const lines = scroller(0);
      Object.defineProperty(lines, "scrollWidth", { value: 300, configurable: true });
      chip("far").focus();
      expect(lines.scrollLeft).toBe(0);
    });

    it("does not scroll a chip the pointer pressed, so the click lands on it", () => {
      layout({ far: [390, 520] });
      mountInput({}, { default: chipSlot });
      const lines = scroller(0);
      chip("far").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      chip("far").focus();
      expect(lines.scrollLeft).toBe(0);
    });

    it("brings the part the list anchors to into view", async () => {
      layout({ far: [450, 520] });
      const input = mountInput({}, { default: chipSlot });
      await flushPromises();
      const lines = scroller(0);
      await input.setProps({ anchor: chip("far"), open: true, searchInList: true });
      await flushPromises();
      expect(lines.scrollLeft).toBe(120);
    });
  });
});
