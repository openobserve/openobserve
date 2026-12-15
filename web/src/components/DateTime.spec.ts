import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import DateTime from "@/components/DateTime.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { createRouter, createWebHistory } from "vue-router";

const mockRouter = createRouter({
  history: createWebHistory(),
  routes: [{ path: "/", component: { template: "<div>Home</div>" } }],
});

vi.mock("@/utils/zincutils", () => ({
  formatDateWithTimezone: vi.fn(() => "2023-01-01 10:00:00"),
  timestampToTimezoneDate: vi.fn(() => "2025/01/01"), // Use future date for optionsFn
  parseDateString: vi.fn(() => new Date("2023-01-01T10:00:00Z")),
  generateDurationLabel: vi.fn(() => "15m"),
  getCachedTimestamp: vi.fn(() => Date.now()),
  useLocalTimezone: vi.fn(() => "UTC"),
  getImageURL: vi.fn((path) => `/mocked/${path}`),
  convertToUtcTimestamp: vi.fn((dateStr) => new Date(dateStr).getTime() * 1000),
}));

vi.mock("@/utils/date", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/date")>()),
  generateDurationLabel: vi.fn(() => "15m"),
  formatDateWithTimezone: vi.fn(() => "2023-01-01 10:00:00"),
  subtractRelativeTime: vi.fn((endDate: Date) => {
    const result = new Date(endDate);
    result.setMinutes(result.getMinutes() - 15);
    return result;
  }),
}));

vi.mock("date-fns-tz", () => ({
  toZonedTime: vi.fn((date) => new Date(date)),
}));

describe("DateTime Component", () => {
  let wrapper: any = null;

  beforeEach(() => {
    store.state.timezone = "UTC";
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  const createWrapper = (props = {}) => {
    return mount(DateTime, {
      props: {
        modelValue: {
          tab: "relative",
          relative: {
            period: { label: "Last 15 minutes", value: "15m" },
            value: 15,
            type: "minutes",
          },
          startDate: "",
          endDate: "",
          startTime: "",
          endTime: "",
        },
        ...props,
      },
      global: {
        plugins: [i18n, mockRouter],
        provide: {
          store,
        },
        stubs: {},
      },
    });
  };

  it("opens its picker on mount only when asked to", async () => {
    wrapper = createWrapper();
    await flushPromises();
    expect(wrapper.vm.menuOpen).toBe(false);
    wrapper.unmount();
    wrapper = createWrapper({ defaultOpen: true });
    await flushPromises();
    expect(wrapper.vm.menuOpen).toBe(true);
  });

  describe("Function Coverage Tests", () => {
    it("should test setRelativeDate function", () => {
      wrapper = createWrapper();

      // Test setRelativeDate
      wrapper.vm.setRelativeDate("m", 30);

      expect(wrapper.vm.selectedType).toBe("relative");
      expect(wrapper.vm.relativePeriod).toBe("m");
      expect(wrapper.vm.relativeValue).toBe(30);
    });

    it("keeps a custom value over the restriction as typed", () => {
      wrapper = createWrapper({
        queryRangeRestrictionInHour: 24,
        autoApply: false,
      });

      wrapper.vm.selectedType = "relative";
      wrapper.vm.relativePeriod = "h";
      wrapper.vm.customDraft = 48;

      wrapper.vm.commitCustom(false);

      expect(wrapper.vm.relativeValue).toBe(48);
    });

    it("should test setRelativeTime function", () => {
      wrapper = createWrapper();

      // Test valid period string
      wrapper.vm.setRelativeTime("30m");
      expect(wrapper.vm.relativePeriod).toBe("m");
      expect(wrapper.vm.relativeValue).toBe(30);

      // Test different period
      wrapper.vm.setRelativeTime("2h");
      expect(wrapper.vm.relativePeriod).toBe("h");
      expect(wrapper.vm.relativeValue).toBe(2);
    });

    it("should test saveDate function", async () => {
      wrapper = createWrapper();
      store.state.savedViewFlag = false;

      wrapper.vm.saveDate("relative");
      await wrapper.vm.$nextTick();

      // Should emit date change
      expect(wrapper.emitted("on:date-change")).toBeTruthy();
    });

    it("should stamp userChangedValue=true on a direct (user-initiated) saveDate", async () => {
      wrapper = createWrapper();
      // Let the mount-time programmatic flag reset back to user-initiated.
      await wrapper.vm.$nextTick();
      store.state.savedViewFlag = false;

      wrapper.vm.saveDate("relative");
      await wrapper.vm.$nextTick();

      const events = wrapper.emitted("on:date-change");
      expect(events).toBeTruthy();
      const lastPayload = events[events.length - 1][0];
      expect(lastPayload.userChangedValue).toBe(true);
    });

    it("should stamp userChangedValue=false on the mount replay", async () => {
      // The picker replays its resolved window from its own `onMounted`. Nobody
      // picked it, so it must be tagged programmatic: a parent that fetches on
      // date-change ALSO fetches from its own `onMounted` (child mount hooks run
      // first), so a `true` here doubles every request on first paint.
      store.state.savedViewFlag = false;
      wrapper = createWrapper();
      await wrapper.vm.$nextTick();

      const events = wrapper.emitted("on:date-change");
      expect(events).toBeTruthy();
      // The FIRST emit is the mount replay — later ones may be user-initiated.
      expect(events[0][0].userChangedValue).toBe(false);
    });

    it("should stamp userChangedValue=false when a programmatic setter precedes the emit", async () => {
      wrapper = createWrapper();
      await wrapper.vm.$nextTick();
      store.state.savedViewFlag = false;

      // setAbsoluteTime marks the change programmatic; the immediately-following
      // saveDate runs before the nextTick reset, so it must be tagged false.
      wrapper.vm.setAbsoluteTime(Date.now() * 1000 - 3_600_000_000, Date.now() * 1000);
      wrapper.vm.saveDate("absolute");
      await wrapper.vm.$nextTick();

      const events = wrapper.emitted("on:date-change");
      expect(events).toBeTruthy();
      const lastPayload = events[events.length - 1][0];
      expect(lastPayload.userChangedValue).toBe(false);
    });

    it("should test getPeriodLabel computed property", () => {
      wrapper = createWrapper();

      wrapper.vm.relativePeriod = "m";
      expect(wrapper.vm.getPeriodLabel).toBe("Minutes");

      wrapper.vm.relativePeriod = "h";
      expect(wrapper.vm.getPeriodLabel).toBe("Hours");

      wrapper.vm.relativePeriod = "d";
      expect(wrapper.vm.getPeriodLabel).toBe("Days");
    });

    it("should test getConsumableDateTime function for relative type", () => {
      wrapper = createWrapper();

      wrapper.vm.selectedType = "relative";
      wrapper.vm.relativePeriod = "m";
      wrapper.vm.relativeValue = 15;

      const result = wrapper.vm.getConsumableDateTime();

      expect(result).toHaveProperty("startTime");
      expect(result).toHaveProperty("endTime");
      expect(result).toHaveProperty("relativeTimePeriod");
      expect(result.relativeTimePeriod).toBe("15m");
    });

    it("should test getConsumableDateTime function for absolute type", () => {
      wrapper = createWrapper();

      wrapper.vm.selectedType = "absolute";
      wrapper.vm.selectedDate = {
        from: "2023/01/01",
        to: "2023/01/01",
      };
      wrapper.vm.selectedTime = {
        startTime: "10:00:00",
        endTime: "12:00:00",
      };

      const result = wrapper.vm.getConsumableDateTime();

      expect(result).toHaveProperty("startTime");
      expect(result).toHaveProperty("endTime");
      expect(result).toHaveProperty("selectedDate");
      expect(result).toHaveProperty("selectedTime");
    });

    it("should test setSavedDate function with relative type", () => {
      wrapper = createWrapper();

      const dateobj = {
        type: "relative",
        relativeTimePeriod: "30m",
      };

      wrapper.vm.setSavedDate(dateobj);

      expect(wrapper.vm.selectedType).toBe("relative");
      expect(wrapper.vm.relativePeriod).toBe("m");
      expect(wrapper.vm.relativeValue).toBe(30);
    });

    it("should test setSavedDate function with absolute type", () => {
      wrapper = createWrapper();

      const dateobj = {
        type: "absolute",
        selectedDate: { from: "2023/01/01", to: "2023/01/01" },
        selectedTime: { startTime: "10:00:00", endTime: "12:00:00" },
      };

      wrapper.vm.setSavedDate(dateobj);

      expect(wrapper.vm.selectedType).toBe("absolute");
      expect(wrapper.vm.selectedDate).toEqual(dateobj.selectedDate);
      expect(wrapper.vm.selectedTime).toEqual(dateobj.selectedTime);
    });

    it("should test getDisplayValue computed property for relative type", () => {
      wrapper = createWrapper();

      wrapper.vm.selectedType = "relative";
      wrapper.vm.relativeValue = 15;
      wrapper.vm.relativePeriod = "m";

      expect(wrapper.vm.getDisplayValue).toBe("Past 15 Minutes");
    });

    it("should test getDisplayValue computed property for absolute type", () => {
      wrapper = createWrapper();

      wrapper.vm.selectedType = "absolute";
      wrapper.vm.selectedDate = {
        from: "2023/01/01",
        to: "2023/01/01",
      };
      wrapper.vm.selectedTime = {
        startTime: "10:00:00",
        endTime: "12:00:00",
      };

      const displayValue = wrapper.vm.getDisplayValue;
      expect(displayValue).toContain("2023/01/01");
      expect(displayValue).toContain("10:00:00");
      expect(displayValue).toContain("12:00:00");
    });

    it("should test optionsFn function", () => {
      wrapper = createWrapper();

      // Test valid date
      const result1 = wrapper.vm.optionsFn("2023/01/15");
      expect(result1).toBe(true);

      // Test date too far in past
      const result2 = wrapper.vm.optionsFn("1990/01/01");
      expect(result2).toBe(false);
    });

    it("should test optionsFn with disableRelative and minDate", () => {
      wrapper = createWrapper({
        disableRelative: true,
        minDate: "2023/01/01",
      });

      // Test date after minDate
      const result1 = wrapper.vm.optionsFn("2023/06/15");
      expect(result1).toBe(true);

      // Test date before minDate
      const result2 = wrapper.vm.optionsFn("2022/12/31");
      expect(result2).toBe(false);
    });

    // C8: a forward-looking caller lifts the cap; every other caller keeps today.
    it("caps the calendar at today unless a later max date is passed", () => {
      // "Today" is the mocked timestampToTimezoneDate above.
      wrapper = createWrapper({ disableRelative: true });
      expect(wrapper.vm.calendarMaxDate).toBe("2025/01/01");
      wrapper.unmount();

      wrapper = createWrapper({ disableRelative: true, maxDate: "2099/01/01" });
      expect(wrapper.vm.calendarMaxDate).toBe("2099/01/01");
      wrapper.unmount();

      wrapper = createWrapper({
        disableRelative: true,
        minDate: "2023/01/01",
        maxDate: "2099/01/01",
      });
      expect(wrapper.vm.optionsFn("2098/06/15")).toBe(true);
      expect(wrapper.vm.optionsFn("2099/01/02")).toBe(false);
    });

    it("should test computeRelativePeriod function", () => {
      wrapper = createWrapper({
        queryRangeRestrictionInHour: 48,
      });

      wrapper.vm.selectedType = "relative";
      wrapper.vm.computeRelativePeriod();

      expect(wrapper.vm.relativePeriodsMaxValue.s).toBe(48 * 3600);
      expect(wrapper.vm.relativePeriodsMaxValue.m).toBe(48 * 60);
      expect(wrapper.vm.relativePeriodsMaxValue.h).toBe(48);
      expect(wrapper.vm.relativePeriodsMaxValue.w).toBe(-1);
    });

    it("should test onTimezoneChange function", async () => {
      wrapper = createWrapper();

      wrapper.vm.timezone = "America/New_York";
      await wrapper.vm.onTimezoneChange();

      expect(wrapper.emitted("on:timezone-change")).toBeTruthy();
    });

    it("should test onTimezoneChange with browser time", async () => {
      wrapper = createWrapper();

      wrapper.vm.timezone = "browser time (utc)";
      await wrapper.vm.onTimezoneChange();

      expect(wrapper.emitted("on:timezone-change")).toBeTruthy();
    });

    it("should test refresh function", async () => {
      wrapper = createWrapper();
      store.state.savedViewFlag = false;

      wrapper.vm.refresh();
      await wrapper.vm.$nextTick();

      // Should call saveDate
      expect(wrapper.emitted("on:date-change")).toBeTruthy();
    });

    it("should test date validation through getConsumableDateTime", () => {
      wrapper = createWrapper();

      wrapper.vm.selectedType = "absolute";
      wrapper.vm.selectedDate = {
        from: "invalid",
        to: "invalid",
      };
      wrapper.vm.selectedTime = {
        startTime: "invalid",
        endTime: "invalid",
      };

      // Should handle invalid dates gracefully
      const result = wrapper.vm.getConsumableDateTime();
      expect(result).toBeDefined();
    });

    it("should test week conversion in getConsumableDateTime", () => {
      wrapper = createWrapper();

      wrapper.vm.selectedType = "relative";
      wrapper.vm.relativePeriod = "w";
      wrapper.vm.relativeValue = 2;

      const result = wrapper.vm.getConsumableDateTime();

      expect(result).toHaveProperty("startTime");
      expect(result).toHaveProperty("endTime");
      expect(result).toHaveProperty("relativeTimePeriod");
      expect(result.relativeTimePeriod).toBe("2w");
    });

    it("should test computeRelativePeriod with restrictions", () => {
      wrapper = createWrapper({
        queryRangeRestrictionInHour: 168, // 1 week
      });

      wrapper.vm.selectedType = "relative";
      wrapper.vm.relativePeriod = "w";
      wrapper.vm.relativeValue = 5;

      wrapper.vm.computeRelativePeriod();

      // Should compute appropriate restrictions
      expect(wrapper.vm.relativePeriodsMaxValue).toBeDefined();
      expect(wrapper.vm.relativePeriodsSelect).toBeDefined();
    });

    it("should commit a custom value with no restriction", async () => {
      wrapper = createWrapper({
        queryRangeRestrictionInHour: 0,
        autoApply: true,
      });
      store.state.savedViewFlag = false;

      wrapper.vm.selectedType = "relative";
      wrapper.vm.relativePeriod = "h";
      wrapper.vm.customDraft = 48;

      wrapper.vm.commitCustom(false);
      await wrapper.vm.$nextTick();

      // Should not be limited when no restriction
      expect(wrapper.vm.relativeValue).toBe(48);
      expect(wrapper.emitted("on:date-change")).toBeTruthy();
    });

    it("should cap a huge custom value at the per-unit maximum", async () => {
      wrapper = createWrapper({ queryRangeRestrictionInHour: 0, autoApply: true });
      store.state.savedViewFlag = false;
      wrapper.vm.selectedType = "relative";
      wrapper.vm.relativePeriod = "m";
      wrapper.vm.customDraft = 40000000000000000000;

      wrapper.vm.commitCustom(false);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.relativeValue).toBe(5_256_000);
    });

    it("should re-cap the custom value when the unit changes", async () => {
      wrapper = createWrapper({ queryRangeRestrictionInHour: 0, autoApply: true });
      store.state.savedViewFlag = false;
      wrapper.vm.selectedType = "relative";
      wrapper.vm.customDraft = 5000;
      wrapper.vm.relativePeriod = "M";

      wrapper.vm.commitCustom(false);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.relativeValue).toBe(120);
    });

    it.each([0, -5, 2.7])(
      "should clamp custom value %s to a whole number of at least 1",
      async (typed) => {
        wrapper = createWrapper({ queryRangeRestrictionInHour: 0, autoApply: true });
        store.state.savedViewFlag = false;
        wrapper.vm.selectedType = "relative";
        wrapper.vm.relativePeriod = "m";
        wrapper.vm.customDraft = typed;

        wrapper.vm.commitCustom(false);
        await wrapper.vm.$nextTick();

        expect(wrapper.vm.relativeValue).toBe(Math.max(1, Math.trunc(typed)));
      },
    );

    it("should not apply an emptied custom value and restore the last applied one on blur", async () => {
      wrapper = createWrapper({ queryRangeRestrictionInHour: 0, autoApply: true });
      store.state.savedViewFlag = false;
      wrapper.vm.selectedType = "relative";
      wrapper.vm.relativePeriod = "m";
      wrapper.vm.relativeValue = 30;
      wrapper.vm.onCustomValueFocus();
      wrapper.vm.customDraft = 45;
      wrapper.vm.commitCustom(false);
      const emittedBefore = wrapper.emitted("on:date-change")?.length ?? 0;

      wrapper.vm.customDraft = "";
      await wrapper.vm.$nextTick();

      expect(wrapper.emitted("on:date-change")?.length ?? 0).toBe(emittedBefore);
      expect(wrapper.vm.getDisplayValue).toContain("45");
      expect(wrapper.vm.getDisplayValue).not.toContain("NaN");

      wrapper.vm.onCustomValueBlur();
      expect(wrapper.vm.customDraft).toBe(45);
      expect(wrapper.vm.relativeValue).toBe(45);
    });

    it("should test setRelativeDate with autoApply", async () => {
      wrapper = createWrapper({ autoApply: true });
      store.state.savedViewFlag = false;

      wrapper.vm.setRelativeDate("h", 2);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.selectedType).toBe("relative");
      expect(wrapper.vm.relativePeriod).toBe("h");
      expect(wrapper.vm.relativeValue).toBe(2);
      expect(wrapper.emitted("on:date-change")).toBeTruthy();
    });

    it("should shift the range forward across midnight with shiftTimeRange('next')", () => {
      wrapper = createWrapper();
      store.state.savedViewFlag = false;

      wrapper.vm.selectedType = "absolute";
      wrapper.vm.selectedDate = { from: "2026/09/07", to: "2026/09/07" };
      wrapper.vm.selectedTime = { startTime: "22:00:00", endTime: "23:00:00" };

      wrapper.vm.shiftTimeRange("next");

      // The window advances by its own duration (1h); the end must roll into the
      // next day rather than wrapping back to "00:00:00" on the same date.
      expect(wrapper.vm.selectedDate).toEqual({ from: "2026/09/07", to: "2026/09/08" });
      expect(wrapper.vm.selectedTime).toEqual({ startTime: "23:00:00", endTime: "00:00:00" });
      expect(wrapper.vm.selectedType).toBe("absolute");
    });

    it("should shift the range backward across midnight with shiftTimeRange('prev')", () => {
      wrapper = createWrapper();
      store.state.savedViewFlag = false;

      wrapper.vm.selectedType = "absolute";
      wrapper.vm.selectedDate = { from: "2026/09/08", to: "2026/09/08" };
      wrapper.vm.selectedTime = { startTime: "00:00:00", endTime: "01:00:00" };

      wrapper.vm.shiftTimeRange("prev");

      expect(wrapper.vm.selectedDate).toEqual({ from: "2026/09/07", to: "2026/09/08" });
      expect(wrapper.vm.selectedTime).toEqual({ startTime: "23:00:00", endTime: "00:00:00" });
      expect(wrapper.vm.selectedType).toBe("absolute");
    });

    it("should shift the range forward within the same day", () => {
      wrapper = createWrapper();
      store.state.savedViewFlag = false;

      wrapper.vm.selectedType = "absolute";
      wrapper.vm.selectedDate = { from: "2026/09/07", to: "2026/09/07" };
      wrapper.vm.selectedTime = { startTime: "10:00:00", endTime: "11:00:00" };

      wrapper.vm.shiftTimeRange("next");

      expect(wrapper.vm.selectedDate).toEqual({ from: "2026/09/07", to: "2026/09/07" });
      expect(wrapper.vm.selectedTime).toEqual({ startTime: "11:00:00", endTime: "12:00:00" });
    });

    it("should promote a relative picker to absolute after shifting", () => {
      wrapper = createWrapper();
      store.state.savedViewFlag = false;

      wrapper.vm.selectedType = "relative";
      wrapper.vm.relativePeriod = "h";
      wrapper.vm.relativeValue = 1;

      wrapper.vm.shiftTimeRange("prev");

      // A relative picker carries no concrete window, so shifting must resolve it
      // to an explicit absolute range instead of silently keeping Relative active.
      expect(wrapper.vm.selectedType).toBe("absolute");
      expect(wrapper.vm.selectedDate.from).toBeDefined();
      expect(wrapper.vm.selectedDate.to).toBeDefined();
      expect(wrapper.vm.selectedTime.startTime).toBeDefined();
      expect(wrapper.vm.selectedTime.endTime).toBeDefined();
    });

    it("should emit a user-driven date change when shifting without autoApply", async () => {
      wrapper = createWrapper({ autoApply: false });
      // Let the mount-time programmatic flag reset back to user-initiated.
      await wrapper.vm.$nextTick();
      store.state.savedViewFlag = false;

      wrapper.vm.selectedType = "absolute";
      wrapper.vm.selectedDate = { from: "2026/09/07", to: "2026/09/07" };
      wrapper.vm.selectedTime = { startTime: "10:00:00", endTime: "11:00:00" };

      wrapper.vm.shiftTimeRange("next");
      await wrapper.vm.$nextTick();

      const events = wrapper.emitted("on:date-change");
      expect(events).toBeTruthy();
      const lastPayload = events[events.length - 1][0];
      expect(lastPayload.userChangedValue).toBe(true);
    });

    describe("forward shift never enters the future", () => {
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-09-10T12:00:00Z"));
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("should cap a forward shift at now and keep the window duration", () => {
        wrapper = createWrapper();
        store.state.savedViewFlag = false;

        wrapper.vm.selectedType = "absolute";
        wrapper.vm.selectedDate = { from: "2026/09/10", to: "2026/09/10" };
        wrapper.vm.selectedTime = { startTime: "10:30:00", endTime: "11:30:00" };

        wrapper.vm.shiftTimeRange("next");

        expect(wrapper.vm.selectedDate).toEqual({ from: "2026/09/10", to: "2026/09/10" });
        expect(wrapper.vm.selectedTime).toEqual({ startTime: "11:00:00", endTime: "12:00:00" });
      });

      it("should not shift a relative window forward", () => {
        wrapper = createWrapper();
        store.state.savedViewFlag = false;

        wrapper.vm.selectedType = "relative";
        wrapper.vm.relativePeriod = "h";
        wrapper.vm.relativeValue = 1;

        wrapper.vm.shiftTimeRange("next");

        expect(wrapper.vm.selectedType).toBe("relative");
        expect(wrapper.vm.isNextShiftDisabled()).toBe(true);
      });

      it("should not shift an absolute window that already ends at now", () => {
        wrapper = createWrapper();
        store.state.savedViewFlag = false;

        wrapper.vm.selectedType = "absolute";
        wrapper.vm.selectedDate = { from: "2026/09/10", to: "2026/09/10" };
        wrapper.vm.selectedTime = { startTime: "11:00:00", endTime: "12:00:00" };

        wrapper.vm.shiftTimeRange("next");

        expect(wrapper.vm.selectedTime).toEqual({ startTime: "11:00:00", endTime: "12:00:00" });
        expect(wrapper.vm.isNextShiftDisabled()).toBe(true);
      });

      it("should keep the next button enabled while the window ends in the past", async () => {
        wrapper = createWrapper();
        store.state.savedViewFlag = false;

        wrapper.vm.selectedType = "absolute";
        wrapper.vm.selectedDate = { from: "2026/09/09", to: "2026/09/09" };
        wrapper.vm.selectedTime = { startTime: "10:00:00", endTime: "11:00:00" };
        await wrapper.vm.$nextTick();

        expect(wrapper.vm.isNextShiftDisabled()).toBe(false);
        expect(
          wrapper.find('[data-test="date-time-next-btn"]').attributes("disabled"),
        ).toBeUndefined();
      });

      // F2: a caller that lifts the calendar cap lifts the › cap with it, up to the end of maxDate.
      it("should shift forward past now up to the end of maxDate", () => {
        wrapper = createWrapper({ disableRelative: true, maxDate: "2026/09/11" });
        store.state.savedViewFlag = false;

        wrapper.vm.selectedType = "absolute";
        wrapper.vm.selectedDate = { from: "2026/09/10", to: "2026/09/10" };
        wrapper.vm.selectedTime = { startTime: "11:00:00", endTime: "12:00:00" };
        expect(wrapper.vm.isNextShiftDisabled()).toBe(false);

        wrapper.vm.shiftTimeRange("next");
        expect(wrapper.vm.selectedTime).toEqual({ startTime: "12:00:00", endTime: "13:00:00" });

        wrapper.vm.selectedDate = { from: "2026/09/11", to: "2026/09/11" };
        wrapper.vm.selectedTime = { startTime: "23:00:00", endTime: "23:59:59" };
        expect(wrapper.vm.isNextShiftDisabled()).toBe(true);
      });

      it("should still shift backward from a window that ends at now", () => {
        wrapper = createWrapper();
        store.state.savedViewFlag = false;

        wrapper.vm.selectedType = "absolute";
        wrapper.vm.selectedDate = { from: "2026/09/10", to: "2026/09/10" };
        wrapper.vm.selectedTime = { startTime: "11:00:00", endTime: "12:00:00" };

        wrapper.vm.shiftTimeRange("prev");

        expect(wrapper.vm.selectedTime).toEqual({ startTime: "10:00:00", endTime: "11:00:00" });
      });
    });
  });

  describe("disablePrevShift", () => {
    const prev = (w: any) =>
      w
        .findAllComponents({ name: "OButton" })
        .find((b: any) => b.attributes("data-test") === "date-time-prev-btn");

    it("leaves ‹ on by default, as every existing picker has it", () => {
      wrapper = createWrapper();
      expect(prev(wrapper).props("disabled")).toBeFalsy();
    });

    it("turns ‹ off when the parent asks", () => {
      wrapper = createWrapper({ disablePrevShift: true });
      expect(prev(wrapper).props("disabled")).toBe(true);
    });
  });

  it("keeps its panel shown when the trigger sits inside the top collision inset", () => {
    wrapper = createWrapper();
    const popover = wrapper.findComponent({ name: "OPopover" });
    expect(popover.props("collisionPadding")).toMatchObject({ top: 48 });
    expect(popover.props("hideWhenDetached")).toBe(false);
    expect(popover.props("closeOnScroll")).toBe(true);
  });

  describe("hideSeconds", () => {
    const units = (list: Array<{ value: string }>) => list.map((period) => period.value);

    it("offers Seconds by default, as every existing picker has it", () => {
      wrapper = createWrapper();
      expect(units(wrapper.vm.relativePeriods)).toEqual(["s", "m", "h", "d", "w", "M"]);
      expect(units(wrapper.vm.relativePeriodsSelect)).toEqual(["s", "m", "h", "d", "w", "M"]);
    });

    it("drops Seconds from the rows and the custom unit when the parent asks", () => {
      wrapper = createWrapper({ hideSeconds: true });
      expect(units(wrapper.vm.relativePeriods)).toEqual(["m", "h", "d", "w", "M"]);
      expect(units(wrapper.vm.relativePeriodsSelect)).toEqual(["m", "h", "d", "w", "M"]);
    });
  });
});

describe("DateTime host setter review fixes", () => {
  let wrapper: any = null;
  const micros = (iso: string) => Date.parse(iso) * 1000;

  const create = (props: Record<string, unknown> = {}, attachTo?: HTMLElement) =>
    mount(DateTime, {
      props,
      attachTo,
      global: { plugins: [i18n, mockRouter], provide: { store } },
    });

  const shortcutTooltips = () =>
    wrapper
      .findAllComponents({ name: "OTooltip" })
      .filter((c: any) => c.props("shortcutId") === "timeRangeOpen");

  beforeEach(() => {
    store.state.timezone = "UTC";
    store.state.savedViewFlag = false;
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = "";
  });

  it("keeps a one-microsecond trace window on mount and after a host update", async () => {
    const start = micros("2026-01-01T01:00:00Z") + 123456;
    wrapper = create({
      autoApply: true,
      preserveAbsolutePrecision: true,
      defaultType: "absolute",
      defaultAbsoluteTime: { startTime: start, endTime: start + 1 },
    });
    await flushPromises();
    expect(wrapper.vm.appliedRange).toEqual({ startUs: start, endUs: start + 1 });
    wrapper.vm.setAbsoluteTime(start + 2, start + 3);
    wrapper.vm.setDateType("absolute");
    await flushPromises();
    expect(wrapper.vm.appliedRange).toEqual({ startUs: start + 2, endUs: start + 3 });
    expect(wrapper.vm.getConsumableDateTime()).toMatchObject({
      startTime: start + 2,
      endTime: start + 3,
    });
  });

  it("keeps a typed range's exact µs when the host echoes it back", async () => {
    wrapper = create({ autoApply: true });
    await flushPromises();
    const start = micros("2026-01-01T01:00:00Z") + 250_000;
    const end = start + 3_600_000_000;
    wrapper.vm.commitTypedReading({ kind: "absolute", startUs: start, endUs: end, notes: [] });
    await flushPromises();
    wrapper.vm.setAbsoluteTime(start, end);
    await flushPromises();

    const range = wrapper.vm.getConsumableDateTime();
    expect(range.startTime).toBe(start);
    expect(range.endTime).toBe(end);
  });

  it("advertises the t shortcut only on a picker it can open", async () => {
    wrapper = create({ hideRangeInput: true });
    await flushPromises();
    expect(shortcutTooltips()).toHaveLength(0);
    wrapper.unmount();

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    wrapper = create({}, dialog);
    await flushPromises();
    expect(shortcutTooltips()).toHaveLength(0);
    wrapper.unmount();

    wrapper = create({}, document.body);
    await flushPromises();
    expect(shortcutTooltips()).toHaveLength(1);
  });

  it("emits a host switch to absolute even when its range fails the gate", async () => {
    wrapper = create({ autoApply: true, queryRangeRestrictionInHour: 1 });
    await flushPromises();
    wrapper.vm.setAbsoluteTime(micros("2026-01-01T00:00:00Z"), micros("2026-01-01T03:00:00Z"));
    await flushPromises();
    wrapper.vm.setDateType("absolute");
    await flushPromises();

    const events = wrapper.emitted("on:date-change") as unknown[][];
    expect(events.at(-1)![0]).toMatchObject({
      valueType: "absolute",
      startTime: micros("2026-01-01T00:00:00Z"),
      endTime: micros("2026-01-01T03:00:00Z"),
      userChangedValue: false,
    });
  });
});
