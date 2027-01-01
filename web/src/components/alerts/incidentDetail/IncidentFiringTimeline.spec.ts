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

import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, type DOMWrapper, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import i18n from "@/locales";
import { raw } from "@/types/i18n";
import IncidentFiringTimeline from "./IncidentFiringTimeline.vue";
import type { FiringLane, FiringTimelineProps } from "./types";

const START = Date.parse("2025-12-09T16:00:00Z") * 1000;
const HOUR = 3_600_000_000;
const END = START + 10 * HOUR;

const lane = (key: string, hours: number[], kind: FiringLane["kind"] = "alert"): FiringLane => ({
  key,
  label: raw(key),
  kind,
  series: kind === "alert" ? 0 : undefined,
  marks: hours.map((hour) => ({
    id: `${key}-${hour}`,
    at: START + hour * HOUR,
    tip: raw(`${key} fired`),
  })),
});

let wrapper: VueWrapper;
const show = (props: Partial<FiringTimelineProps> = {}) => {
  wrapper = mount(IncidentFiringTimeline, {
    attachTo: document.body,
    props: {
      lanes: [lane("oom", [0, 5, 10]), lane("people", [6], "people")],
      start: START,
      end: END,
      zone: "UTC",
      ...props,
    },
    global: { plugins: [i18n] },
  });
  const plot = part("plot").element;
  vi.spyOn(plot, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 40));
  return wrapper;
};
const part = (name: string) => wrapper.find(`[data-test="incident-firing-timeline-${name}"]`);
const marks = () => wrapper.findAll('[data-test="incident-firing-timeline-mark"]');
// The mouse fields are read-only, so they are set when the event is made and not by `trigger`.
const mouse = async (target: DOMWrapper<Element>, type: string, init: MouseEventInit) => {
  target.element.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, ...init }));
  await nextTick();
};
const pointer = (type: string, clientX: number) => mouse(part("plot"), type, { clientX });

afterEach(() => wrapper.unmount());

describe("IncidentFiringTimeline", () => {
  it("draws one lane per row with every mark, and says what each mark is", () => {
    show();
    expect(wrapper.findAll('[data-test="incident-firing-timeline-lane"]')).toHaveLength(2);
    expect(marks()).toHaveLength(4);
    expect(marks()[1].attributes("aria-label")).toBe("oom fired, Dec 9, 21:00:00 UTC");
    expect(part("axis").text()).toContain("18:00");
  });

  it("colours a people mark by how it went, the worst of those too close to tell apart", () => {
    const [people] = [lane("people", [1, 1.001, 4, 7], "people")];
    people.marks[0].tone = "good";
    people.marks[1].tone = "bad";
    people.marks[2].tone = "good";
    show({ lanes: [people] });
    expect(marks().map((mark) => mark.classes().find((name) => name.startsWith("bg-")))).toEqual([
      "bg-status-error-text",
      "bg-status-success-text",
      "bg-status-info-text",
    ]);
  });

  it("draws thousands of firings as a bounded number of marks that keep the count", () => {
    const many = lane(
      "oom",
      Array.from({ length: 5000 }, (_, i) => i / 500),
    );
    show({ lanes: [many] });
    expect(marks().length).toBeLessThanOrEqual(200);
    const total = marks().reduce((sum, mark) => sum + Number(mark.attributes("data-count")), 0);
    expect(total).toBe(5000);
    expect(marks()[0].attributes("aria-label")).toMatch(/^oom: \d+ together, /);
  });

  it("shows the time and the firings near the pointer, and says so when there are none", async () => {
    show();
    await pointer("pointermove", 500);
    expect(part("tip").text()).toContain("Dec 9, 21:00:00 UTC");
    expect(part("tip").text()).toContain("oom fired");
    expect(wrapper.emitted("hover")).toEqual([["oom-5"]]);

    await pointer("pointermove", 300);
    expect(part("tip").text()).toContain("Nothing happened here");
    expect(wrapper.emitted("hover")).toEqual([["oom-5"], [null]]);

    await pointer("pointerleave", 300);
    expect(part("tip").exists()).toBe(false);
  });

  it("has one tab stop, and arrow keys move between marks with the same box", async () => {
    show();
    expect(marks().filter((mark) => mark.attributes("tabindex") === "0")).toHaveLength(1);
    (marks()[0].element as HTMLElement).focus();
    await marks()[0].trigger("keydown", { key: "ArrowRight" });
    expect(document.activeElement).toBe(marks()[1].element);
    expect(part("tip").text()).toContain("Dec 9, 21:00:00 UTC");
    await marks()[1].trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(marks()[3].element);
    expect(marks()[3].attributes("tabindex")).toBe("0");
  });

  it("opens a mark on click", async () => {
    show();
    await marks()[1].trigger("click");
    expect(wrapper.emitted("select")).toEqual([["oom-5"]]);
  });

  it("flags the active mark with its time", () => {
    show({ activeMark: "oom-5" });
    expect(part("flag").text()).toBe("Dec 9, 21:00 UTC");
    expect(marks()[1].attributes("aria-current")).toBe("true");
  });

  it("keeps a line above the dates for the flag, also while its lane is folded away", () => {
    show();
    expect(part("axis").classes()).not.toContain("mt-5");
    for (const activeMark of ["oom-5", "not-drawn"]) {
      show({ activeMark });
      expect(part("axis").classes()).toContain("mt-5");
    }
  });

  it("offers no range without `brush`", async () => {
    show();
    await pointer("pointerdown", 100);
    await pointer("pointermove", 600);
    await pointer("pointerup", 600);
    expect(wrapper.emitted("update:selection")).toBeUndefined();
    expect(part("edge-start").exists()).toBe(false);
  });

  it("picks the dragged range, in either direction, and does not open the mark under it", async () => {
    show({ brush: true });
    await pointer("pointerdown", 500);
    await pointer("pointermove", 200);
    expect(part("range").exists()).toBe(true);
    await pointer("pointerup", 200);
    expect(wrapper.emitted("update:selection")).toEqual([
      [{ start: START + 2 * HOUR, end: START + 5 * HOUR }],
    ]);
    await mouse(marks()[0], "click", { detail: 1 });
    expect(wrapper.emitted("select")).toBeUndefined();
  });

  it("takes a press without a drag as a click", async () => {
    show({ brush: true });
    await pointer("pointerdown", 500);
    await pointer("pointermove", 502);
    await pointer("pointerup", 502);
    expect(wrapper.emitted("update:selection")).toBeUndefined();
  });

  it("moves an edge by drag and by key", async () => {
    show({ brush: true, selection: { start: START + 2 * HOUR, end: START + 5 * HOUR } });
    await part("edge-end").trigger("keydown", { key: "PageUp" });
    await mouse(part("edge-end"), "pointerdown", { clientX: 500 });
    await pointer("pointermove", 800);
    await pointer("pointerup", 800);
    expect(wrapper.emitted("update:selection")).toEqual([
      [{ start: START + 2 * HOUR, end: START + 6 * HOUR }],
      [{ start: START + 2 * HOUR, end: START + 8 * HOUR }],
    ]);
    expect(part("edge-end").attributes("aria-valuetext")).toBe("Dec 9, 21:00 UTC");
  });

  it("says the range and clears it by button or Esc, which then stays on the page", async () => {
    show({ brush: true, selection: { start: START, end: START + 5 * HOUR } });
    expect(part("range-text").text()).toBe("Dec 9, 16:00 – 21:00 UTC");
    await part("clear").trigger("click");
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    marks()[0].element.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(wrapper.emitted("update:selection")).toEqual([[null], [null]]);

    await wrapper.setProps({ selection: null });
    const next = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    marks()[0].element.dispatchEvent(next);
    expect(next.defaultPrevented).toBe(false);
  });
});
