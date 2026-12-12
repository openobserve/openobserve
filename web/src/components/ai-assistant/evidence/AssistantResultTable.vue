<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<template>
  <div ref="root" class="relative w-full min-w-0" :data-test="dataTest">
    <OTable
      :data="tableRows"
      :columns="tableColumns"
      row-key="__row"
      pagination="none"
      sorting="none"
      :default-columns="false"
      :show-global-filter="false"
      :frame="false"
      :scroll-label="label"
      horizontal-scroll
      dense
      :row-height="fit ? FIT_ROW_HEIGHT : undefined"
      :max-height="fit ? undefined : '20rem'"
      :fill-height="!fit"
    />
    <div
      v-if="cutEnd"
      aria-hidden="true"
      :class="[
        'pointer-events-none absolute inset-y-0 end-0 z-30 bg-linear-to-l to-transparent rtl:bg-linear-to-r',
        fit ? 'from-surface-panel w-6' : 'from-border-strong w-3',
      ]"
      data-test="assistant-result-table-fade"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { raw, type I18nText } from "@/types/i18n";
import { formatCount, formatOrgTime } from "@/utils/formatters";

// `_timestamp`, `first_seen`, `start_time` and the like hold epoch values the reader cannot read raw.
const TIME_KEY = /timestamp|_seen$|time/i;
const EPOCH = /^\d{13,17}$/;

// An ISO time is a time in any column; one with no zone is UTC, as a histogram bucket arrives.
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(Z|[+-]\d{2}:\d{2})?$/;

const NUMBER = /^-?\d+(\.\d+)?$/;

const WHOLE = /^-?\d+$/;

// A number naming something is no count to group: year 2026, port 8080, code 10002.
const IDENTIFIER_KEY = /(?:^|[^a-z\d])(?:id|port|year|code|status|pid|uid)$/i;
// camelCase names split into words too, so `userId` and `httpStatus` read as `user_Id` and `http_Status`.
const isIdentifierKey = (key: string) =>
  IDENTIFIER_KEY.test(key.replace(/([a-z\d])([A-Z])/g, "$1_$2"));

// Text columns cut at this width with an ellipsis; a count is sized to its longest value, never cut.
const TEXT_WIDTH = 160;
const DIGIT_WIDTH = 9;
const CELL_PADDING = 32;
const HEADER_CHAR_WIDTH = 7;

// Row height in px, as OTable's prop takes it: the Logs results table's dense rows plus room for a tooltip trigger.
const FIT_ROW_HEIGHT = 24;

const props = defineProps<{
  rows: Record<string, string>[];
  /** Column order; the first row's keys when absent. */
  columns?: string[];
  /** A readable name per column key; a key without one shows as itself. */
  headers?: Record<string, I18nText>;
  label: I18nText;
  dataTest: string;
  /** Moves the last count column first once the rows scroll. */
  countFirst?: boolean;
  /** Compact rows that grow to their content, scrolling only sideways; for a narrow pane. */
  fit?: boolean;
  /** Shows a raw value in the unit its column holds; values go as sent without it. */
  format?: (key: string, value: string | undefined) => string;
  /** Digit-groups the whole numbers of a count column, as the answer's prose writes them. */
  groupCounts?: boolean;
}>();

const root = ref<HTMLElement | null>(null);
const overflowing = ref(false);
const cutEnd = ref(false);
let scroller: HTMLElement | null = null;
let sizes: ResizeObserver | null = null;

const keys = computed(() => {
  const all = props.columns?.length
    ? props.columns
    : Array.from(new Set(props.rows.flatMap((row) => Object.keys(row)))).slice(0, 20);
  return all;
});

const numeric = computed(
  () =>
    new Set(
      keys.value.filter((key) => {
        const values = props.rows.map((row) => row[key]).filter((value) => value);
        return (
          timeOf(key, values[0]) === null &&
          values.length > 0 &&
          values.every((v) => NUMBER.test(v))
        );
      }),
    ),
);

// Once the rows scroll, the last count moves first so it stays in view; the first text column takes the slack.
const countKey = computed(() =>
  props.countFirst && overflowing.value && keys.value.length > 1
    ? ([...keys.value].reverse().find((key) => numeric.value.has(key)) ?? null)
    : null,
);
const shownKeys = computed(() => {
  const count = countKey.value;
  return count ? [count, ...keys.value.filter((key) => key !== count)] : keys.value;
});
const fillKey = computed(() => keys.value.find((key) => !numeric.value.has(key)) ?? null);

// Row values are untrusted text; the table renders them as text nodes, never as HTML.
const tableRows = computed(() =>
  props.rows.map((row, index) => ({ ...row, __row: String(index) })),
);

const tableColumns = computed<OTableColumnDef[]>(() =>
  shownKeys.value.map((key) => ({
    id: key,
    header: props.headers?.[key] ?? raw(key),
    accessorFn: (row: Record<string, string>) => cellOf(key, row[key]),
    size: numeric.value.has(key) ? countWidth(key) : Math.max(TEXT_WIDTH, headerWidth(key)),
    minSize: numeric.value.has(key) ? countWidth(key) : headerWidth(key),
    meta: {
      cellOverflowTooltip: true,
      ...(key === fillKey.value && { autoWidth: true, fillRemaining: true }),
      ...(numeric.value.has(key) && { align: "right" }),
    },
  })),
);

onMounted(() => {
  scroller =
    root.value?.querySelector<HTMLElement>('[data-test="o2-table-scroll-container"]') ?? null;
  scroller?.addEventListener("scroll", measure, { passive: true });
  if (scroller && typeof ResizeObserver !== "undefined") {
    sizes = new ResizeObserver(measure);
    sizes.observe(scroller);
    if (scroller.firstElementChild) sizes.observe(scroller.firstElementChild);
  }
  measure();
});

onBeforeUnmount(() => {
  scroller?.removeEventListener("scroll", measure);
  sizes?.disconnect();
});

function measure(): void {
  if (!scroller) return;
  const hidden = scroller.scrollWidth - scroller.clientWidth;
  overflowing.value = hidden > 1;
  cutEnd.value = hidden > 1 && Math.abs(scroller.scrollLeft) < hidden - 1;
}

function countWidth(key: string): number {
  const digits = Math.max(...props.rows.map((row) => cellOf(key, row[key]).length));
  return Math.max(digits * DIGIT_WIDTH + CELL_PADDING, headerWidth(key));
}

// A column is never narrower than its header, so a name like `body_object_note` reads whole.
function headerWidth(key: string): number {
  const label = String(props.headers?.[key] ?? key);
  return label.length * HEADER_CHAR_WIDTH + CELL_PADDING;
}

// Epoch ms of a time value, or null; a number is a time only under a time-named key.
function timeOf(key: string, value: string | undefined): number | null {
  if (!value) return null;
  const iso = ISO_TIME.exec(value);
  if (iso) {
    const ms = Date.parse(iso[1] ? value : `${value}Z`);
    return Number.isNaN(ms) ? null : ms;
  }
  if (!TIME_KEY.test(key) || !EPOCH.test(value)) return null;
  const n = Number(value);
  return n > 1e14 ? Math.round(n / 1000) : n;
}

// Search times are microseconds or ISO; the org zone formats them like the Logs table beside the panel.
function cellOf(key: string, value: string | undefined): string {
  if (value === undefined) return "";
  const time = timeOf(key, value);
  if (time !== null) return formatOrgTime(time, { precision: "second", absolute: true });
  if (props.format) return props.format(key, value);
  // A count past 2^53 would print other digits, so it stays as sent.
  const n = Number(value);
  const count = numeric.value.has(key) && !isIdentifierKey(key);
  return props.groupCounts && count && WHOLE.test(value) && Number.isSafeInteger(n)
    ? formatCount(n)
    : value;
}
</script>
