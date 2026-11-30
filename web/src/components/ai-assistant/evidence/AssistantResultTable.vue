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
  <div ref="root" class="relative min-w-0" :data-test="dataTest">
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
      max-height="20rem"
    />
    <div
      v-if="cutEnd"
      aria-hidden="true"
      class="from-border-strong pointer-events-none absolute inset-y-0 end-0 z-30 w-3 bg-linear-to-l to-transparent rtl:bg-linear-to-r"
      data-test="assistant-result-table-fade"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { raw, type I18nText } from "@/types/i18n";
import { formatOrgTime } from "@/utils/formatters";

const TIME_COLUMNS: ReadonlySet<string> = new Set(["_timestamp", "timestamp"]);

const NUMBER = /^-?\d+(\.\d+)?$/;

// Text columns cut at this width with an ellipsis; a count is sized to its longest value, never cut.
const TEXT_WIDTH = 160;
const DIGIT_WIDTH = 9;
const CELL_PADDING = 32;

const props = defineProps<{
  rows: Record<string, string>[];
  /** Column order; the first row's keys when absent. */
  columns?: string[];
  /** A readable name per column key; a key without one shows as itself. */
  headers?: Record<string, I18nText>;
  label: I18nText;
  dataTest: string;
  /** Moves the last count column first once the rows scroll; only the walkthrough pane asks. */
  countFirst?: boolean;
}>();

const root = ref<HTMLElement | null>(null);
const overflowing = ref(false);
const cutEnd = ref(false);
let scroller: HTMLElement | null = null;
let sizes: ResizeObserver | null = null;

const keys = computed(() =>
  props.columns?.length
    ? props.columns
    : Array.from(new Set(props.rows.flatMap((row) => Object.keys(row)))).slice(0, 20),
);

const numeric = computed(
  () =>
    new Set(
      keys.value.filter((key) => {
        const values = props.rows.map((row) => row[key]).filter((value) => value);
        return values.length > 0 && values.every((value) => NUMBER.test(value));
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
    size: numeric.value.has(key) ? countWidth(key) : TEXT_WIDTH,
    minSize: numeric.value.has(key) ? countWidth(key) : TEXT_WIDTH * 0.75,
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
  const digits = Math.max(key.length, ...props.rows.map((row) => row[key]?.length ?? 0));
  return digits * DIGIT_WIDTH + CELL_PADDING;
}

// Search times are microseconds; the org zone formats them like the Logs table beside the panel.
function cellOf(key: string, value: string | undefined): string {
  if (value === undefined) return "";
  if (!TIME_COLUMNS.has(key) || !/^\d{13,17}$/.test(value)) return value;
  const n = Number(value);
  const ms = n > 1e14 ? Math.round(n / 1000) : n;
  return formatOrgTime(ms, { precision: "second", absolute: true });
}
</script>
