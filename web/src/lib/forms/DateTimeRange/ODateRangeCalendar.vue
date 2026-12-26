<script setup lang="ts">
// Copyright 2026 OpenObserve Inc.

import type { DateRangeCalendarProps, DateRangeCalendarEmits } from "./ODateRangeCalendar.types";
import { computed, nextTick, ref, shallowRef, useId, watch, type Ref } from "vue";
import {
  RangeCalendarRoot,
  RangeCalendarGrid,
  RangeCalendarGridBody,
  RangeCalendarGridHead,
  RangeCalendarGridRow,
  RangeCalendarHeadCell,
  RangeCalendarCell,
  RangeCalendarCellTrigger,
  RangeCalendarHeader,
  RangeCalendarHeading,
  RangeCalendarNext,
  RangeCalendarPrev,
} from "reka-ui";
import type { DateRange, DateValue } from "reka-ui";
import { CalendarDate, getLocalTimeZone, parseDate, today } from "@internationalized/date";
import { useI18nTyped } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";

const props = defineProps<DateRangeCalendarProps>();
const emit = defineEmits<DateRangeCalendarEmits>();
const { t } = useI18nTyped();

function tryParseDate(s: string) {
  try {
    return parseDate(s);
  } catch {
    return undefined;
  }
}

/** Convert YYYY/MM/DD → YYYY-MM-DD for reka-ui parseDate */
function toIso(s: string) {
  return s.replace(/\//g, "-");
}

/** Convert YYYY-MM-DD → YYYY/MM/DD for the internal date format */
function fromIso(s: string) {
  return s.replace(/-/g, "/");
}

// Internal calendar state. We do NOT commit to parent until both ends are
// picked, so the parent's startDate/endDate stay valid (avoiding "[object
// Object]" display artifacts from formatters that assume both are non-empty).
// Casts: ref() deep-unwraps DateValue's class type structurally, breaking DateValue params
const internalStart = ref<DateValue | undefined>(undefined) as Ref<DateValue | undefined>;
const internalEnd = ref<DateValue | undefined>(undefined) as Ref<DateValue | undefined>;
// Tracks the hovered cell while awaiting the second click — used to render
// the dashed preview range only between start and hover (not all valid-to-pick
// cells, which is what reka-ui's data-highlighted alone would give us).
const hoverDate = ref<DateValue | undefined>(undefined) as Ref<DateValue | undefined>;

// Resync internal state when parent provides new dates (initial load, external
// changes, or after a committed range round-trip).
// NOTE: use the array-of-getters form `[() => …, () => …]` rather than
// `() => [props.startDate, props.endDate]` — the latter returns a fresh array
// on every render and fires the watcher every tick, which would clobber the
// in-progress preview state.
watch(
  [() => props.startDate, () => props.endDate],
  ([newStart, newEnd]) => {
    internalStart.value = newStart ? tryParseDate(toIso(newStart)) : undefined;
    internalEnd.value = newEnd ? tryParseDate(toIso(newEnd)) : undefined;
    hoverDate.value = undefined;
  },
  { immediate: true },
);

const calendarRange = computed(
  (): DateRange =>
    ({
      start: internalStart.value,
      end: internalEnd.value,
    }) as DateRange,
);

const calendarMinDate = computed(() =>
  props.minDate ? tryParseDate(toIso(props.minDate)) : undefined,
);

const calendarMaxDate = computed(() =>
  props.maxDate ? tryParseDate(toIso(props.maxDate)) : undefined,
);

// The visible month is owned here so the month/year picker can move it; reka
// keeps it in step when the range changes from outside.
const visibleDate = shallowRef<DateValue>(internalStart.value ?? today(getLocalTimeZone()));
const pickerOpen = ref(false);
const pickerId = useId();
const pickerYear = ref(0);
const headingButton = ref<HTMLButtonElement | null>(null);
const monthButtons = ref<HTMLButtonElement[]>([]);
const NAV_BUTTON_CLASS =
  "rounded-default ring-offset-surface-base text-datepicker-icon hover:bg-datepicker-nav-hover-bg focus-visible:ring-datepicker-focus-ring flex size-7 items-center justify-center ring-offset-1 transition-[color,background-color,border-color,box-shadow] duration-150 outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-40 data-[disabled]:pointer-events-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40";
const MONTH_BUTTON_CLASS =
  "rounded-default ring-offset-surface-base text-datepicker-day-text hover:bg-datepicker-day-hover-bg focus-visible:ring-datepicker-focus-ring data-[selected]:bg-datepicker-day-selected-bg data-[selected]:text-datepicker-day-selected-text data-[today]:border-datepicker-day-today-border flex h-full cursor-pointer items-center justify-center text-sm ring-offset-1 transition-[color,background-color,border-color,box-shadow] duration-150 outline-none focus-visible:ring-2 data-[today]:border disabled:pointer-events-none disabled:cursor-not-allowed disabled:text-datepicker-day-disabled-text";
const MONTHS = Array.from({ length: 12 }, (_, i) => i);
const focusedMonth = ref(0);

const isPrevYearDisabled = computed(
  () => !!calendarMinDate.value && calendarMinDate.value.year >= pickerYear.value,
);
const isNextYearDisabled = computed(
  () => !!calendarMaxDate.value && calendarMaxDate.value.year <= pickerYear.value,
);

function isMonthDisabled(month: number): boolean {
  const first = new CalendarDate(pickerYear.value, month + 1, 1);
  const min = calendarMinDate.value;
  const max = calendarMaxDate.value;
  const last = first.add({ months: 1 }).subtract({ days: 1 });
  return (!!min && last.compare(min) < 0) || (!!max && first.compare(max) > 0);
}

function isCurrentMonth(month: number): boolean {
  const now = today(getLocalTimeZone());
  return now.year === pickerYear.value && now.month === month + 1;
}

function monthLabel(month: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { month: "short" }).format(
    new Date(pickerYear.value, month, 1),
  );
}

function firstEnabledMonth(): number {
  return MONTHS.find((m) => !isMonthDisabled(m)) ?? 0;
}

// The one Tab stop of the grid; falls back when the remembered month is disabled in this year.
const tabStopMonth = computed(() =>
  isMonthDisabled(focusedMonth.value) ? firstEnabledMonth() : focusedMonth.value,
);

function focusMonth(month: number) {
  focusedMonth.value = month;
  nextTick(() => monthButtons.value.find((b) => b.dataset.month === String(month))?.focus());
}

function moveMonth(from: number, step: number) {
  for (let i = from + step; i >= 0 && i < 12; i += step) {
    if (!isMonthDisabled(i)) {
      focusMonth(i);
      return;
    }
  }
}

function handleMonthKeydown(e: KeyboardEvent) {
  const steps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -3, ArrowDown: 3 };
  if (e.key === "Home") moveMonth(-1, 1);
  else if (e.key === "End") moveMonth(12, -1);
  else if (e.key in steps) moveMonth(tabStopMonth.value, steps[e.key]);
  else return;
  e.preventDefault();
}

function togglePicker(date: DateValue) {
  if (pickerOpen.value) {
    closePicker();
    return;
  }
  pickerYear.value = date.year;
  pickerOpen.value = true;
  focusMonth(isMonthDisabled(date.month - 1) ? firstEnabledMonth() : date.month - 1);
}

function closePicker() {
  pickerOpen.value = false;
  nextTick(() => headingButton.value?.focus());
}

function stepYear(delta: number) {
  pickerYear.value += delta;
  nextTick(() => {
    const atEdge = delta < 0 ? isPrevYearDisabled.value : isNextYearDisabled.value;
    if (atEdge) focusMonth(tabStopMonth.value);
  });
}

function pickMonth(month: number) {
  visibleDate.value = visibleDate.value.set({ year: pickerYear.value, month: month + 1, day: 1 });
  closePicker();
}

function handleEscape(e: KeyboardEvent) {
  if (!pickerOpen.value) return;
  // Reka's own Esc listener on this element would drop a half-picked start day.
  e.stopImmediatePropagation();
  closePicker();
}

// A typed range or preset can move the visible month while the grid is open.
watch(visibleDate, (d) => {
  if (pickerOpen.value) pickerYear.value = d.year;
});

// "Awaiting second click" — start is picked but end isn't. While in this
// state, cells get a dashed-outline preview based on hover position.
const isAwaitingEndClick = computed(() => !!internalStart.value && !internalEnd.value);

function isCellInPreview(d: DateValue): boolean {
  if (!isAwaitingEndClick.value || !hoverDate.value || !internalStart.value) {
    return false;
  }
  const start = internalStart.value;
  const hover = hoverDate.value;
  const lo = hover.compare(start) < 0 ? hover : start;
  const hi = hover.compare(start) < 0 ? start : hover;
  return d.compare(lo) >= 0 && d.compare(hi) <= 0;
}

function handleCellMouseEnter(d: DateValue) {
  if (isAwaitingEndClick.value) {
    hoverDate.value = d;
  }
}

function handleRangeChange(value: DateRange | undefined) {
  if (!value) return;
  let start = value.start;
  let end = value.end;

  // Auto-swap when user picks end-before-start (e.g., clicked May 15 first,
  // then May 10) — they're picking a range in reverse direction.
  if (start && end && end.compare(start) < 0) {
    [start, end] = [end, start];
  }

  internalStart.value = start;
  internalEnd.value = end;
  // Reset hover state on any click — it's stale by definition.
  hoverDate.value = undefined;

  // Only commit to parent when we have a complete range. While only start is
  // picked, we keep the parent's old (valid) range in place so the trigger's
  // display string doesn't break.
  if (start && end) {
    emit("update:startDate", fromIso(start.toString()));
    emit("update:endDate", fromIso(end.toString()));
  }
  emit("update:pendingDate", start && !end ? fromIso(start.toString()) : null);
}
</script>

<template>
  <RangeCalendarRoot
    v-model:placeholder="visibleDate"
    :model-value="calendarRange"
    :min-value="calendarMinDate"
    :max-value="calendarMaxDate"
    :disabled="disabled"
    week-start-on="0"
    :class="['o-range-cal', isAwaitingEndClick ? 'o-range-cal--awaiting' : 'o-range-cal--complete']"
    data-test="daterangecalendar-root"
    @update:model-value="handleRangeChange"
    @keydown.esc="handleEscape"
  >
    <template #default="{ weekDays, grid, date, locale }">
      <RangeCalendarHeader class="mb-3 flex items-center justify-between">
        <button
          v-if="pickerOpen"
          type="button"
          :class="NAV_BUTTON_CLASS"
          :disabled="disabled || isPrevYearDisabled"
          :aria-label="t('components.dateTimeRange.previousYear')"
          data-test="daterangecalendar-year-prev"
          @click="stepYear(-1)"
        >
          <OIcon name="chevron-left" size="sm" />
        </button>
        <RangeCalendarPrev v-else :class="NAV_BUTTON_CLASS" data-test="daterangecalendar-prev">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 16 16"
            fill="currentColor"
            class="size-4"
            aria-hidden="true"
          >
            <path
              fill-rule="evenodd"
              d="M9.78 4.22a.75.75 0 0 1 0 1.06L7.06 8l2.72 2.72a.75.75 0 1 1-1.06 1.06L5.47 8.53a.75.75 0 0 1 0-1.06l3.25-3.25a.75.75 0 0 1 1.06 0Z"
              clip-rule="evenodd"
            />
          </svg>
        </RangeCalendarPrev>
        <button
          ref="headingButton"
          type="button"
          :disabled="disabled"
          :aria-expanded="pickerOpen"
          :aria-controls="pickerOpen ? pickerId : undefined"
          class="rounded-default text-datepicker-heading-text hover:bg-datepicker-nav-hover-bg focus-visible:ring-datepicker-focus-ring aria-expanded:bg-datepicker-nav-hover-bg flex cursor-pointer items-center gap-1 px-2 py-1 text-sm font-medium transition-[color,background-color,box-shadow] duration-150 outline-none focus-visible:ring-2 disabled:cursor-not-allowed"
          data-test="daterangecalendar-heading"
          @click="togglePicker(date)"
        >
          <span v-if="pickerOpen" data-test="daterangecalendar-year-label">{{ pickerYear }}</span>
          <RangeCalendarHeading v-else as="span" />
          <OIcon
            name="expand-more"
            size="xs"
            :class="['size-3.5 transition-transform duration-150', pickerOpen && 'rotate-180']"
          />
        </button>
        <button
          v-if="pickerOpen"
          type="button"
          :class="NAV_BUTTON_CLASS"
          :disabled="disabled || isNextYearDisabled"
          :aria-label="t('components.dateTimeRange.nextYear')"
          data-test="daterangecalendar-year-next"
          @click="stepYear(1)"
        >
          <OIcon name="chevron-right" size="sm" />
        </button>
        <RangeCalendarNext v-else :class="NAV_BUTTON_CLASS" data-test="daterangecalendar-next">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 16 16"
            fill="currentColor"
            class="size-4"
            aria-hidden="true"
          >
            <path
              fill-rule="evenodd"
              d="M6.22 4.22a.75.75 0 0 1 1.06 0l3.25 3.25a.75.75 0 0 1 0 1.06L7.28 11.78a.75.75 0 0 1-1.06-1.06L9.44 8 6.22 4.78a.75.75 0 0 1 0-1.06Z"
              clip-rule="evenodd"
            />
          </svg>
        </RangeCalendarNext>
      </RangeCalendarHeader>

      <div
        v-if="pickerOpen"
        class="grid h-60 w-62 grid-cols-3 grid-rows-4 gap-2"
        :id="pickerId"
        role="group"
        :aria-label="String(pickerYear)"
        data-test="daterangecalendar-month-picker"
      >
        <button
          v-for="m in MONTHS"
          :key="m"
          ref="monthButtons"
          type="button"
          :class="MONTH_BUTTON_CLASS"
          :disabled="disabled || isMonthDisabled(m)"
          :data-selected="date.year === pickerYear && date.month === m + 1 ? '' : undefined"
          :aria-current="date.year === pickerYear && date.month === m + 1 ? 'true' : undefined"
          :tabindex="m === tabStopMonth ? 0 : -1"
          :data-month="m"
          :data-today="isCurrentMonth(m) ? '' : undefined"
          :data-test="`daterangecalendar-month-${m}`"
          @click="pickMonth(m)"
          @keydown="handleMonthKeydown"
        >
          {{ monthLabel(m, locale) }}
        </button>
      </div>

      <RangeCalendarGrid v-for="month in pickerOpen ? [] : grid" :key="month.value.toString()">
        <RangeCalendarGridHead>
          <RangeCalendarGridRow class="mb-1 flex gap-1">
            <RangeCalendarHeadCell
              v-for="day in weekDays"
              :key="day"
              class="text-datepicker-weekday-text flex h-6 w-8 items-center justify-center text-xs font-medium"
              >{{ day }}</RangeCalendarHeadCell
            >
          </RangeCalendarGridRow>
        </RangeCalendarGridHead>
        <RangeCalendarGridBody>
          <RangeCalendarGridRow
            v-for="(weekDates, idx) in month.rows"
            :key="idx"
            class="mb-1 flex gap-1"
          >
            <RangeCalendarCell v-for="d in weekDates" :key="d.toString()" :date="d">
              <RangeCalendarCellTrigger
                :day="d"
                :month="month.value"
                :data-test="`daterangecalendar-cell-${d.toString()}`"
                :data-preview="isCellInPreview(d) ? '' : undefined"
                @mouseenter="handleCellMouseEnter(d)"
                @focus="handleCellMouseEnter(d)"
                class="rounded-default ring-offset-surface-base text-datepicker-day-text hover:bg-datepicker-day-hover-bg focus-visible:ring-datepicker-focus-ring data-selected:bg-datepicker-day-selected-bg data-selected:text-datepicker-day-selected-text data-today:border-datepicker-day-today-border data-outside-view:text-datepicker-day-outside-text data-unavailable:text-datepicker-day-disabled-text data-disabled:text-datepicker-day-disabled-text data-highlighted:bg-datepicker-day-range-bg data-highlighted:text-datepicker-day-range-text data-selection-start:bg-datepicker-day-selected-bg data-selection-start:text-datepicker-day-selected-text data-selection-end:bg-datepicker-day-selected-bg data-selection-end:text-datepicker-day-selected-text flex size-8 cursor-pointer items-center justify-center text-xs ring-offset-1 transition-[color,background-color,border-color,box-shadow] duration-150 outline-none focus-visible:ring-2 data-disabled:pointer-events-none data-disabled:cursor-not-allowed data-today:border data-unavailable:pointer-events-none data-unavailable:cursor-not-allowed"
                >{{ d.day }}</RangeCalendarCellTrigger
              >
            </RangeCalendarCell>
          </RangeCalendarGridRow>
        </RangeCalendarGridBody>
      </RangeCalendarGrid>
    </template>
  </RangeCalendarRoot>
</template>

<style scoped>
/* keep(lib-override:reka-ui): while awaiting the second click, reka flags every
   still-pickable cell with [data-highlighted] (start → max-date), washing out
   the future calendar. Strip that and paint only our own [data-preview] cells
   (set between start and hover). The :not([data-selected]) guards keep the
   chosen start cell's solid background. Targets reka-generated cell DOM state,
   so the selectors need :deep. */
.o-range-cal--awaiting :deep([data-highlighted]:not([data-selected])) {
  background-color: transparent;
  color: inherit;
}
.o-range-cal--awaiting :deep([data-preview]:not([data-selected])) {
  background-color: var(--color-datepicker-day-range-bg);
  color: var(--color-datepicker-day-range-text);
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: the 1-device-pixel dashed focus outline must not scale with text or it smears at fractional zoom */
  outline: 1px dashed currentColor;
  outline-offset: -0.125rem;
}
</style>
