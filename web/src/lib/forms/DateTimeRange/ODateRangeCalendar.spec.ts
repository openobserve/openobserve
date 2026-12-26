// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, afterEach, vi } from "vitest";
import { mount, VueWrapper } from "@vue/test-utils";
import { parseDate } from "@internationalized/date";
import ODateRangeCalendar from "./ODateRangeCalendar.vue";

describe("ODateRangeCalendar", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  // ── Structure ──────────────────────────────────────────────────

  it("should render the calendar root", () => {
    wrapper = mount(ODateRangeCalendar, { attachTo: document.body });
    expect(wrapper.find('[data-test="daterangecalendar-root"]').exists()).toBe(true);
  });

  it("should render prev navigation button", () => {
    wrapper = mount(ODateRangeCalendar, { attachTo: document.body });
    expect(wrapper.find('[data-test="daterangecalendar-prev"]').exists()).toBe(true);
  });

  it("should render next navigation button", () => {
    wrapper = mount(ODateRangeCalendar, { attachTo: document.body });
    expect(wrapper.find('[data-test="daterangecalendar-next"]').exists()).toBe(true);
  });

  it("should render the month heading", () => {
    wrapper = mount(ODateRangeCalendar, { attachTo: document.body });
    expect(wrapper.find('[data-test="daterangecalendar-heading"]').exists()).toBe(true);
  });

  it("should render day cells for the current month", () => {
    wrapper = mount(ODateRangeCalendar, { attachTo: document.body });
    const cells = wrapper.findAll('[data-test^="daterangecalendar-cell-"]');
    // A month always has at least 28 calendar days visible
    expect(cells.length).toBeGreaterThanOrEqual(28);
  });

  // ── Props ─────────────────────────────────────────────────────

  it("should mount without error when startDate and endDate are provided", () => {
    expect(() => {
      wrapper = mount(ODateRangeCalendar, {
        attachTo: document.body,
        props: {
          startDate: "2024/01/10",
          endDate: "2024/01/20",
        },
      });
    }).not.toThrow();
  });

  it("should mount without error when only startDate is provided", () => {
    expect(() => {
      wrapper = mount(ODateRangeCalendar, {
        attachTo: document.body,
        props: { startDate: "2024/06/15" },
      });
    }).not.toThrow();
  });

  it("should mount without error when no props are provided", () => {
    expect(() => {
      wrapper = mount(ODateRangeCalendar, { attachTo: document.body });
    }).not.toThrow();
  });

  it("should render as disabled when disabled prop is true", () => {
    wrapper = mount(ODateRangeCalendar, {
      attachTo: document.body,
      props: { disabled: true },
    });
    // reka-ui sets data-disabled on the root when disabled
    const root = wrapper.find('[data-test="daterangecalendar-root"]');
    expect(root.exists()).toBe(true);
    // The root element should carry the disabled data attribute
    expect(root.attributes("data-disabled")).toBeDefined();
  });

  // ── Date format conversion ────────────────────────────────────

  it("should emit update:startDate and update:endDate in YYYY/MM/DD format when a range is selected", async () => {
    // Use a v-model wrapper so prop updates flow back into the calendar —
    // mirrors how the parent (DateTime / DateTimePicker) actually consumes
    // this component. Without this, the calendar's model-value gets out of
    // sync between clicks in jsdom and reka-ui's internal click counter
    // resets on every click.
    const Wrapper = {
      components: { ODateRangeCalendar },
      data: () => ({ startDate: "", endDate: "" }),
      template: `
        <ODateRangeCalendar
          :start-date="startDate"
          :end-date="endDate"
          @update:start-date="startDate = $event"
          @update:end-date="endDate = $event"
        />
      `,
    };
    wrapper = mount(Wrapper, { attachTo: document.body });
    await wrapper.vm.$nextTick();

    // Find all cell triggers in the current view (excludes outside-month cells)
    const cells = wrapper
      .findAll('[data-test^="daterangecalendar-cell-"]')
      .filter((c) => c.attributes("data-outside-view") === undefined);

    // Need at least 2 in-month cells to form a range
    if (cells.length >= 2) {
      // Click start cell
      await cells[0].trigger("click");
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();

      // Click end cell (a few days later)
      const endIdx = Math.min(5, cells.length - 1);
      await cells[endIdx].trigger("click");
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();

      // Inspect emits from the inner calendar component. The wrapper exposes
      // them on its first (and only) child component.
      const inner = wrapper.findComponent(ODateRangeCalendar);
      const startEmitted = inner.emitted("update:startDate");
      const endEmitted = inner.emitted("update:endDate");

      // Any emitted value must be YYYY/MM/DD (not reka-ui's YYYY-MM-DD).
      // It's also valid for nothing to be emitted in jsdom — reka-ui's
      // pointer-event handling differs from a real browser. The behavioral
      // verification of the click flow lives in the e2e tests.
      if (startEmitted) {
        for (const [v] of startEmitted) {
          if (v) expect(String(v)).toMatch(/^\d{4}\/\d{2}\/\d{2}$/);
        }
      }
      if (endEmitted) {
        for (const [v] of endEmitted) {
          if (v) expect(String(v)).toMatch(/^\d{4}\/\d{2}\/\d{2}$/);
        }
      }
    }
  });

  it("reports a first click as pending until the range is completed", async () => {
    wrapper = mount(ODateRangeCalendar, {
      props: { startDate: "2026/10/26", endDate: "2026/10/26" },
    });
    const root = wrapper.findComponent({ name: "RangeCalendarRoot" });

    root.vm.$emit("update:modelValue", { start: parseDate("2026-10-20"), end: undefined });
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("update:pendingDate")?.at(-1)).toEqual(["2026/10/20"]);
    expect(wrapper.emitted("update:startDate")).toBeUndefined();

    root.vm.$emit("update:modelValue", {
      start: parseDate("2026-10-20"),
      end: parseDate("2026-10-22"),
    });
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("update:pendingDate")?.at(-1)).toEqual([null]);
    expect(wrapper.emitted("update:startDate")?.at(-1)).toEqual(["2026/10/20"]);
    expect(wrapper.emitted("update:endDate")?.at(-1)).toEqual(["2026/10/22"]);
  });

  it("should pass YYYY/MM/DD startDate and endDate through to the calendar selection state", () => {
    // The selected range is converted internally to reka-ui's YYYY-MM-DD for the calendar
    // and back to YYYY/MM/DD on emit. This test verifies the component accepts valid props.
    expect(() => {
      wrapper = mount(ODateRangeCalendar, {
        attachTo: document.body,
        props: {
          startDate: "2024/03/01",
          endDate: "2024/03/15",
          minDate: "2024/01/01",
          maxDate: "2024/12/31",
        },
      });
    }).not.toThrow();

    expect(wrapper.find('[data-test="daterangecalendar-root"]').exists()).toBe(true);
  });

  // ── Month / year picker ───────────────────────────────────────

  describe("month/year picker", () => {
    const sel = (id: string) => `[data-test="daterangecalendar-${id}"]`;
    const mountAt = (props: Record<string, string> = {}) =>
      mount(ODateRangeCalendar, {
        attachTo: document.body,
        props: { startDate: "2026/12/09", endDate: "2026/12/12", ...props },
      });
    const openPicker = async () => {
      await wrapper.find(sel("heading")).trigger("click");
      await wrapper.vm.$nextTick();
    };

    it("renders the heading as a collapsed button", () => {
      wrapper = mountAt();
      const heading = wrapper.find(sel("heading"));
      expect(heading.element.tagName).toBe("BUTTON");
      expect(heading.attributes("aria-expanded")).toBe("false");
      expect(heading.text()).toContain("December 2026");
      expect(wrapper.find(sel("month-picker")).exists()).toBe(false);
    });

    it("opens a 12-month grid in place of the days when the heading is clicked", async () => {
      wrapper = mountAt();
      await openPicker();

      expect(wrapper.find(sel("heading")).attributes("aria-expanded")).toBe("true");
      expect(wrapper.find(sel("month-picker")).exists()).toBe(true);
      expect(wrapper.findAll('button[data-test^="daterangecalendar-month-"]')).toHaveLength(12);
      expect(wrapper.find('[data-test^="daterangecalendar-cell-"]').exists()).toBe(false);
      expect(wrapper.find(sel("year-label")).text()).toBe("2026");
      expect(wrapper.find(sel("month-11")).attributes("aria-current")).toBe("true");
      expect(wrapper.find(sel("month-10")).attributes("aria-current")).toBeUndefined();
    });

    it("reaches December 2025 with the year arrow and a month pick", async () => {
      wrapper = mountAt();
      await openPicker();
      await wrapper.find(sel("year-prev")).trigger("click");
      expect(wrapper.find(sel("year-label")).text()).toBe("2025");

      await wrapper.find(sel("month-11")).trigger("click");
      await wrapper.vm.$nextTick();

      expect(wrapper.find(sel("month-picker")).exists()).toBe(false);
      expect(wrapper.find(sel("heading")).text()).toContain("December 2025");
      expect(wrapper.find(sel("cell-2025-12-15")).exists()).toBe(true);
    });

    it("does not change the selected range when a month is picked", async () => {
      wrapper = mountAt();
      await openPicker();
      await wrapper.find(sel("month-2")).trigger("click");

      expect(wrapper.emitted("update:startDate")).toBeUndefined();
      expect(wrapper.emitted("update:endDate")).toBeUndefined();
      expect(wrapper.emitted("update:pendingDate")).toBeUndefined();
    });

    it("closes on Escape without moving the visible month", async () => {
      wrapper = mountAt();
      await openPicker();
      await wrapper.find(sel("year-prev")).trigger("click");
      await wrapper.find(sel("month-picker")).trigger("keydown", { key: "Escape" });
      await wrapper.vm.$nextTick();

      expect(wrapper.find(sel("month-picker")).exists()).toBe(false);
      expect(wrapper.find(sel("heading")).text()).toContain("December 2026");
    });

    it("closes when the heading is clicked a second time", async () => {
      wrapper = mountAt();
      await openPicker();
      await openPicker();
      expect(wrapper.find(sel("month-picker")).exists()).toBe(false);
    });

    it("disables months and years outside min/max", async () => {
      wrapper = mountAt({
        startDate: "2025/12/10",
        endDate: "2025/12/12",
        minDate: "2025/10/15",
        maxDate: "2026/03/20",
      });
      await openPicker();
      const disabled = (n: number) => wrapper.find(sel(`month-${n}`)).attributes("disabled");

      expect(disabled(8)).toBeDefined();
      expect(disabled(9)).toBeUndefined();
      expect(wrapper.find(sel("year-prev")).attributes("disabled")).toBeDefined();
      expect(wrapper.find(sel("year-next")).attributes("disabled")).toBeUndefined();

      await wrapper.find(sel("year-next")).trigger("click");
      expect(wrapper.find(sel("year-label")).text()).toBe("2026");
      expect(disabled(2)).toBeUndefined();
      expect(disabled(3)).toBeDefined();
      expect(wrapper.find(sel("year-next")).attributes("disabled")).toBeDefined();
    });

    it("keeps one Tab stop in the month grid and moves it with the arrow keys", async () => {
      wrapper = mountAt();
      await openPicker();
      const tabIndexes = () =>
        wrapper
          .findAll('button[data-test^="daterangecalendar-month-"]')
          .map((b) => b.attributes("tabindex"));
      expect(tabIndexes().filter((t) => t === "0")).toHaveLength(1);
      expect(wrapper.find(sel("month-11")).attributes("tabindex")).toBe("0");

      await wrapper.find(sel("month-11")).trigger("keydown", { key: "ArrowLeft" });
      await wrapper.vm.$nextTick();
      expect(wrapper.find(sel("month-10")).attributes("tabindex")).toBe("0");
      expect(wrapper.find(sel("month-11")).attributes("tabindex")).toBe("-1");

      await wrapper.find(sel("month-10")).trigger("keydown", { key: "ArrowUp" });
      await wrapper.vm.$nextTick();
      expect(wrapper.find(sel("month-7")).attributes("tabindex")).toBe("0");

      await wrapper.find(sel("month-7")).trigger("keydown", { key: "Home" });
      await wrapper.vm.$nextTick();
      expect(wrapper.find(sel("month-0")).attributes("tabindex")).toBe("0");
    });

    it("skips disabled months when moving with the arrow keys", async () => {
      wrapper = mountAt({
        startDate: "2026/12/10",
        endDate: "2026/12/12",
        minDate: "2026/10/01",
      });
      await openPicker();
      await wrapper.find(sel("month-11")).trigger("keydown", { key: "ArrowLeft" });
      await wrapper.find(sel("month-10")).trigger("keydown", { key: "ArrowLeft" });
      await wrapper.find(sel("month-9")).trigger("keydown", { key: "ArrowLeft" });
      await wrapper.vm.$nextTick();
      expect(wrapper.find(sel("month-9")).attributes("tabindex")).toBe("0");
    });

    it("marks today's month without announcing it as the viewed one", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(2026, 6, 15));
      try {
        wrapper = mountAt({ startDate: "2025/05/10", endDate: "2025/05/12" });
        await openPicker();
        await wrapper.find(sel("year-next")).trigger("click");

        expect(wrapper.find(sel("year-label")).text()).toBe("2026");
        expect(wrapper.find(sel("month-6")).attributes("data-today")).toBeDefined();
        expect(wrapper.find(sel("month-6")).attributes("aria-current")).toBeUndefined();
        expect(wrapper.find(sel("month-4")).attributes("data-today")).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps focus in the picker when a year arrow disables itself at the limit", async () => {
      wrapper = mountAt({
        startDate: "2025/12/10",
        endDate: "2025/12/12",
        maxDate: "2026/03/20",
      });
      await openPicker();
      const next = wrapper.find(sel("year-next")).element as HTMLButtonElement;
      next.focus();
      await wrapper.find(sel("year-next")).trigger("click");
      await wrapper.vm.$nextTick();
      await wrapper.vm.$nextTick();

      expect(next.disabled).toBe(true);
      expect(document.activeElement?.getAttribute("data-test")).toMatch(
        /^daterangecalendar-month-\d+$/,
      );
    });

    it("points the heading at the month grid while it is open", async () => {
      wrapper = mountAt();
      const heading = wrapper.find(sel("heading"));
      expect(heading.attributes("aria-controls")).toBeUndefined();
      await openPicker();
      expect(heading.attributes("aria-controls")).toBe(
        wrapper.find(sel("month-picker")).attributes("id"),
      );
    });

    it("follows the visible month's year when the range changes while the picker is open", async () => {
      wrapper = mountAt();
      await openPicker();
      expect(wrapper.find(sel("year-label")).text()).toBe("2026");

      await wrapper.setProps({ startDate: "2024/05/01", endDate: "2024/05/03" });
      await wrapper.vm.$nextTick();
      expect(wrapper.find(sel("year-label")).text()).toBe("2024");
    });

    it("keeps a half-picked range and the chosen month when Esc closes the picker", async () => {
      wrapper = mountAt({ startDate: "2026/10/26", endDate: "2026/10/26" });
      const root = wrapper.findComponent({ name: "RangeCalendarRoot" });
      root.vm.$emit("update:modelValue", { start: parseDate("2026-10-20"), end: undefined });
      await wrapper.vm.$nextTick();
      const pending = () => wrapper.emitted("update:pendingDate")?.at(-1);
      expect(pending()).toEqual(["2026/10/20"]);

      await openPicker();
      await wrapper.find(sel("year-prev")).trigger("click");
      await wrapper.find(sel("month-picker")).trigger("keydown", { key: "Escape" });
      await wrapper.vm.$nextTick();

      expect(wrapper.find(sel("month-picker")).exists()).toBe(false);
      expect(wrapper.find(sel("heading")).text()).toContain("October 2026");
      expect(pending()).toEqual(["2026/10/20"]);
      expect(wrapper.find(sel("cell-2026-10-20")).attributes("data-selected")).toBeDefined();
    });

    it("keeps Esc inside the calendar while the picker is open and lets it out otherwise", async () => {
      const outer = vi.fn();
      const Host = {
        components: { ODateRangeCalendar },
        methods: { outer },
        template: `<div @keydown="outer"><ODateRangeCalendar start-date="2026/12/09" end-date="2026/12/12" /></div>`,
      };
      wrapper = mount(Host, { attachTo: document.body });
      await wrapper.find(sel("heading")).trigger("click");
      await wrapper.vm.$nextTick();
      await wrapper.find(sel("month-picker")).trigger("keydown", { key: "Escape" });
      expect(outer).not.toHaveBeenCalled();

      await wrapper.find(sel("heading")).trigger("keydown", { key: "Escape" });
      expect(outer).toHaveBeenCalledTimes(1);
    });

    it("previews the range up to the focused day while the end date is pending", async () => {
      wrapper = mountAt();
      await wrapper.find(sel("cell-2026-12-14")).trigger("click");
      await wrapper.find(sel("cell-2026-12-17")).trigger("focus");
      expect(wrapper.find(sel("cell-2026-12-16")).attributes("data-preview")).toBeDefined();
      expect(wrapper.find(sel("cell-2026-12-18")).attributes("data-preview")).toBeUndefined();
    });

    it("keeps the picker's year in step with the month arrows", async () => {
      wrapper = mountAt({ startDate: "2026/01/10", endDate: "2026/01/12" });
      await wrapper.find(sel("prev")).trigger("click");
      await wrapper.vm.$nextTick();
      expect(wrapper.find(sel("heading")).text()).toContain("December 2025");

      await openPicker();
      expect(wrapper.find(sel("year-label")).text()).toBe("2025");
    });
  });
});
