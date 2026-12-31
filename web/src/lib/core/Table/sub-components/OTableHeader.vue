<!-- Copyright 2026 OpenObserve Inc. -->

<script setup lang="ts">
import type { HeaderGroup, Table } from "@tanstack/vue-table";
import { FlexRender } from "@tanstack/vue-table";
import { computed, inject, reactive, useId } from "vue";
import type { I18nText } from "@/types/i18n";
import { raw, useI18nTyped } from "@/types/i18n";
import { VueDraggableNext as VueDraggable } from "vue-draggable-next";
import OTableSelectCheckbox from "./OTableSelectCheckbox.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { isElementTruncated, readElementText } from "@/lib/overlay/Tooltip/useIsTruncated";
import { PIVOT_TABLE_TOTAL_COLUMN_WIDTH } from "@/utils/dashboard/constants";
import type { OTableColumnMeta } from "../OTable.types";
import { TABLE_CHECKBOX_COL_SIZE as TABLE_CHECKBOX_COL_WIDTH } from "../OTable.types";

const { t } = useI18nTyped();
const props = defineProps<{
  headerGroups: HeaderGroup<any>[];
  table: Table<any>;
  columnOrder: string[];
  selectionMultiple?: boolean;
  /** Render the header select-all checkbox. The `th` is kept either way so the
   *  body's selection gutter stays aligned. */
  showSelectAll?: boolean;
  isAllSelected?: boolean;
  isIndeterminate?: boolean;
  expansionEnabled?: boolean;
  enableRowReorder?: boolean;
  /** Cells are wrapping — the fill column must then be allowed to shrink. */
  wrap?: boolean;
  enableColumnReorder?: boolean;
  /** Column id locked to slot 0 — not draggable, and normalised back if a drop
   *  would displace it. */
  pinnedFirstColumn?: string;
  enableColumnResize?: boolean;
  isResizing?: boolean;
  sortingEnabled?: boolean;
  sortBy?: string;
  sortOrder?: string;
  sortFieldMap?: Record<string, string>;
  getSortIcon?: (columnId: string) => "asc" | "desc" | "none";
  sortDisabled?: boolean;
  sortDisabledReason?: I18nText;
  stickyHeader?: boolean;
  bordered?: boolean;
  pivotHeaderLevels?: any[];
  pivotRowColumns?: any[];
  stickyColTotals?: boolean;
  dense?: boolean;
  compact?: boolean;
  /** Show the per-column value-filter dropdown on filterable columns. */
  enableColumnFilter?: boolean;
  /** Show the per-column "format this column" icon on formattable columns. */
  enableColumnFormat?: boolean;
}>();

// ── Per-column value filter ─────────────────────────────────────
// Filter state lives in the TanStack instance (column.getFilterValue /
// setFilterValue); this only supplies the UI and each panel's search box.
const colFilterSearch = reactive<Record<string, string>>({});

function columnUniqueValues(colId: string): any[] {
  const col = props.table.getColumn(colId);
  if (!col) return [];
  const seen = new Set<any>();
  // Pre-filtered rows: the option list must not collapse as filters get applied.
  for (const row of props.table.getPreFilteredRowModel().rows) {
    const val = row.getValue(colId);
    if (val !== null && val !== undefined && val !== "") seen.add(val);
  }
  return Array.from(seen).sort((a, b) =>
    typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b)),
  );
}

function filterDisplayValue(colId: string, rawVal: any): string {
  const fmt = (props.table.getColumn(colId)?.columnDef?.meta as any)?.format;
  if (fmt) {
    const f = fmt(rawVal);
    return f != null ? String(f) : String(rawVal ?? "");
  }
  return String(rawVal ?? "");
}

function filteredUniqueValues(colId: string): any[] {
  const all = columnUniqueValues(colId);
  const q = (colFilterSearch[colId] ?? "").trim().toLowerCase();
  if (!q) return all;
  return all.filter((v) => filterDisplayValue(colId, v).toLowerCase().includes(q));
}

function colFilterValues(colId: string): any[] {
  return (props.table.getColumn(colId)?.getFilterValue() as any[]) ?? [];
}

function isColFiltered(colId: string): boolean {
  return colFilterValues(colId).length > 0;
}

function toggleColFilterValue(colId: string, rawVal: any): void {
  const col = props.table.getColumn(colId);
  if (!col) return;
  const current = colFilterValues(colId);
  const idx = current.indexOf(rawVal);
  const next = idx === -1 ? [...current, rawVal] : current.filter((_, i) => i !== idx);
  col.setFilterValue(next.length ? next : undefined);
}

function clearColFilter(colId: string): void {
  props.table.getColumn(colId)?.setFilterValue(undefined);
}

const emit = defineEmits<{
  "toggle-all-rows": [];
  sort: [columnId: string];
  "update:columnOrder": [order: string[]];
  "drag-start": [event: any];
  "drag-end": [];
  "resize-start": [];
  /** Per-column close ("x"). Emits the column definition so the consumer can
   *  drop the field - distinct from hiding it. */
  "close-column": [column: any];
  /** Per-column format icon click. Emits the column id. */
  "format-column": [columnId: string];
}>();

// Notify the parent BEFORE the resize begins so it can freeze any flex columns
// synchronously (write their current widths into column sizing). This must run
// before TanStack captures the drag start state, otherwise the flex column
// would keep absorbing — shrinking — as the dragged column grows.
function startResize(header: any, event: MouseEvent | TouchEvent) {
  emit("resize-start");
  header.getResizeHandler()?.(event);
}

const KEY_RESIZE_STEP = 16;

function resizeByKey(header: any, event: KeyboardEvent) {
  if (!event.shiftKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
  event.preventDefault();
  emit("resize-start");
  const { id, columnDef } = header.column;
  const next = header.column.getSize() + (event.key === "ArrowRight" ? 1 : -1) * KEY_RESIZE_STEP;
  const width = Math.min(Math.max(next, columnDef.minSize ?? 0), columnDef.maxSize ?? Infinity);
  props.table.setColumnSizing((sizes: Record<string, number>) => ({ ...sizes, [id]: width }));
}

/** The keyboard route for the mouse-only resize handle, carried by the header's sort button. */
function keyResizeAttrs(header: any) {
  if (!header.column.getCanResize()) return {};
  return {
    "aria-keyshortcuts": "Shift+ArrowLeft Shift+ArrowRight",
    onKeydown: (event: KeyboardEvent) => resizeByKey(header, event),
  };
}

/** A column without a sort button has only its resize handle to carry the keys. */
function resizeHandleAttrs(header: any) {
  const { header: label, meta, minSize, maxSize } = header.column.columnDef;
  if (meta?.sortable) return {};
  return {
    ...keyResizeAttrs(header),
    role: "separator",
    tabindex: 0,
    "aria-orientation": "vertical",
    "aria-label": typeof label === "string" && label ? label : header.column.id,
    "aria-valuenow": Math.round(header.column.getSize()),
    "aria-valuemin": minSize ?? 0,
    "aria-valuemax": maxSize,
  };
}

const horizontalScroll = inject<{ value: boolean } | null>("o2TableHorizontalScroll", null);
const boundedFillTable = inject<{ value: boolean } | null>("o2TableBoundedFill", null);
const leftGutter = inject<{ value: number } | null>("o2TableLeftGutter", null);
const leftGutterPx = computed(() => leftGutter?.value ?? 0);
const hasLeftGutter = computed(() => leftGutterPx.value > 0);

function handleSort(columnId: string, toggleHandler?: (event: Event) => void, event?: MouseEvent) {
  const meta = props.table.getColumn(columnId)?.columnDef?.meta as any;
  if (!meta?.sortable || props.sortDisabled) return;
  emit("sort", columnId);
  if (event) toggleHandler?.(event);
}

// Clicks on the checkbox itself are stopped by OCheckbox, so this only sees misses on the cell padding.
function onSelectAllCellClick() {
  if (props.showSelectAll === false) return;
  emit("toggle-all-rows");
}

function handleDragStart(event: any) {
  emit("drag-start", event);
}

function handleDragEnd() {
  emit("drag-end");
}

// ── Column drag-reorder model ───────────────────────────────────
// vue-draggable-next resolves drop positions straight off `$el.children`, so the
// list it sorts must line up 1:1 with the <tr>'s cells. Two things break that
// when `columnOrder` is passed directly:
//   1. the leading gutter <th>s (expand / select / row-drag) are real children
//      but not columns, so every index is shifted right by their count;
//   2. hidden columns live in `columnOrder` but render no <th>.
// So we hand it a list built from what is actually rendered, padded with a
// sentinel per gutter cell, then translate the result back on update.
const GUTTER_SENTINEL = "__o2-gutter-";

const gutterIds = computed(() => {
  const ids: string[] = [];
  // Order must match the gutter <th>s in the template below.
  if (props.expansionEnabled) ids.push(`${GUTTER_SENTINEL}expand`);
  if (props.selectionMultiple) ids.push(`${GUTTER_SENTINEL}select`);
  if (props.enableRowReorder) ids.push(`${GUTTER_SENTINEL}row-drag`);
  return ids;
});

const renderedColumnIds = computed(() =>
  props.headerGroups.flatMap((group) => group.headers.map((header) => header.id)),
);

const draggableOrder = computed(() => [...gutterIds.value, ...renderedColumnIds.value]);

// The pinned column can't be picked up (Sortable `filter` below), but another
// column can still be dropped in front of it — pull it back to slot 0.
function pinFirst(order: string[]): string[] {
  const pinned = props.pinnedFirstColumn;
  if (!pinned || order[0] === pinned || !order.includes(pinned)) return order;
  return [pinned, ...order.filter((id) => id !== pinned)];
}

function handleDraggableUpdate(next: string[]): void {
  const reordered = next.filter((id) => !id.startsWith(GUTTER_SENTINEL));
  // Splice the new visible order back into the full order, leaving hidden
  // columns parked where they are.
  const visible = new Set(reordered);
  let cursor = 0;
  const fullOrder = props.columnOrder.map((id) => (visible.has(id) ? reordered[cursor++] : id));
  // A rendered column missing from `columnOrder` (order not yet synced) would be
  // dropped by the map above — fall back to the visible order in that case.
  emit("update:columnOrder", pinFirst(cursor === reordered.length ? fullOrder : reordered));
}

// Mirrors `isSizeClamped` in OTableBodyCell — keep the two in step.
function sizeClamped(header: any): boolean {
  const meta = header.column.columnDef.meta as any;
  return (
    !!boundedFillTable?.value &&
    !props.wrap &&
    !meta?.autoWidth &&
    !meta?.fixedWidth &&
    !meta?.isAction
  );
}

function headerPin(header: any): false | "left" | "right" {
  return header.column.getIsPinned?.() ?? false;
}

function isAutoWidthColumn(header: any): boolean {
  return (header.column.columnDef.meta as any)?.autoWidth === true;
}

// A fillRemaining column stretches past its content, so a growing label would
// strand the close button at the cell's far right instead of beside the label.
function isFillRemainingColumn(header: any): boolean {
  return (header.column.columnDef.meta as any)?.fillRemaining === true;
}

// Mirrors the autoWidth branch of OTableBodyCell's `cellStyle`.
function autoWidthHeaderStyle(header: any): Record<string, string> {
  const style: Record<string, string> = {};
  const min = header.column.columnDef.minSize;
  if (min && !props.wrap) style.minWidth = `${min}px`;
  const meta = header.column.columnDef.meta as any;
  if (meta?.fillRemaining && horizontalScroll?.value && !props.wrap) style.maxWidth = "0";
  return style;
}

function headerAlignClass(header: any): string {
  const align = (header.column.columnDef.meta as any)?.align;
  if (align === "center") return "text-center justify-center";
  if (align === "right") return "text-right justify-end";
  return "";
}

const headerIdPrefix = useId();

// A component header may hold its own controls, which must not be nested inside the sort button.
function isPlainLabelHeader(header: any): boolean {
  const content = header.column.columnDef.header;
  return (
    header.isPlaceholder || content === undefined || content === null || typeof content === "string"
  );
}

function headerLabelId(header: any): string {
  return `${headerIdPrefix}-th-${header.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

function headerAriaSort(header: any): "ascending" | "descending" | "none" | undefined {
  if (!props.sortingEnabled || !(header.column.columnDef.meta as any)?.sortable) return undefined;
  const direction = props.getSortIcon?.(header.id);
  if (direction === "asc") return "ascending";
  if (direction === "desc") return "descending";
  return "none";
}

function headerPaddingClass(header: any): string {
  const m = header.column.columnDef.meta as any;
  if (m?.spacer) return "px-0"; // the invisible spacer must be able to reach 0 width
  return m?.compactPadding ? "px-1" : "px-2";
}

function headerSizeVar(header: any): string {
  return `var(--header-${header.id.replace(/[^a-zA-Z0-9]/g, "-")}-size)`;
}

// ── Header sub-label / tooltip ──────────────────────────────────
// A column whose label is plain English can carry the technical name it stands
// for on a second, quieter line ("Slow calls" over "p95"), plus a tooltip
// saying what the number actually measures.

function headerSubLabel(header: any): I18nText | undefined {
  return (
    (header.column.columnDef.meta as OTableColumnMeta | undefined)?.headerSubLabel || undefined
  );
}

function headerTooltip(header: any): I18nText | undefined {
  return (header.column.columnDef.meta as OTableColumnMeta | undefined)?.headerTooltip || undefined;
}

// The help bubble covers the whole <th>, so a second bubble on the cut label would open on top of it.
function labelTooltip(header: any): false | undefined {
  return headerTooltip(header) ? false : undefined;
}

// Filled on hover or focus, before the help bubble's delay ends, so the bubble can lead with a cut name.
const cutHeaderNames = reactive<Record<string, { name: string; subLabel: string }>>({});

function noteCutHeaderName(header: any, event: Event) {
  if (!headerTooltip(header)) return;
  const th = event.currentTarget as HTMLElement;
  const name = th.querySelector("[data-o2-th-label]");
  const subLabel = th.querySelector("[data-o2-th-sublabel]");
  if (!isElementTruncated(name) && !isElementTruncated(subLabel)) {
    delete cutHeaderNames[header.id];
    return;
  }
  cutHeaderNames[header.id] = {
    name: name ? readElementText(name) : "",
    subLabel: subLabel ? readElementText(subLabel) : "",
  };
}

// Stacking the label turns the row into a COLUMN, where the main axis is
// vertical — so the horizontal alignment `headerAlignClass` expresses as
// `justify-*` has to be restated on the cross axis as `items-*`, or a
// right-aligned numeric header would stack flush left.
function headerStackAlignClass(header: any): string {
  const align = (header.column.columnDef.meta as any)?.align;
  if (align === "center") return "text-center items-center";
  if (align === "right") return "text-right items-end";
  return "items-start";
}

// ── Pivot helpers ───────────────────────────────────────────────

function getPivotRowColStyle(colId: string): Record<string, any> {
  const col = props.table.getColumn(colId);
  // Only sticky when the column is genuinely pinned left, or the header would
  // misalign with the non-sticky body cells on horizontal scroll.
  if (!col || col.getIsPinned?.() !== "left") return {};
  const leftOffset = col.getStart("left");
  return {
    position: "sticky",
    left: `${leftOffset}px`,
    zIndex: 12,
    boxShadow: leftOffset > 0 ? "var(--shadow-sticky-left)" : "none",
    backgroundColor: "var(--color-table-header-bg)",
  };
}

function getPivotTotalHeaderStyle(cell: any): Record<string, any> {
  if (!props.stickyColTotals || !cell._isTotalHeader) return {};
  const rightOffset = (cell._totalColRightIndex ?? 0) * PIVOT_TABLE_TOTAL_COLUMN_WIDTH;
  const width = cell.colspan
    ? cell.colspan * PIVOT_TABLE_TOTAL_COLUMN_WIDTH
    : PIVOT_TABLE_TOTAL_COLUMN_WIDTH;
  return {
    position: "sticky",
    right: `${rightOffset}px`,
    top: 0,
    zIndex: 11,
    width: `${width}px`,
    minWidth: `${width}px`,
    maxWidth: `${width}px`,
    backgroundColor: "var(--color-table-header-bg)",
    // Same separator the pinned/actions columns use; the body and grand-total
    // cells carry it too, so the whole column reads as one shadowed column.
    boxShadow: "var(--shadow-sticky-right)",
  };
}

// Single-level pivots render the standard header, not the multi-row pivot one,
// so the sticky total column has to be positioned here too - otherwise its body
// column stays pinned while the header scrolls away.
function getStandardStickyTotalStyle(header: any): Record<string, any> {
  const m = header.column.columnDef.meta as any;
  if (!props.stickyColTotals || !m?._isTotalColumn) return {};
  const rightOffset = (m._totalColRightIndex ?? 0) * PIVOT_TABLE_TOTAL_COLUMN_WIDTH;
  return {
    position: "sticky",
    right: `${rightOffset}px`,
    zIndex: 20,
    width: `${PIVOT_TABLE_TOTAL_COLUMN_WIDTH}px`,
    minWidth: `${PIVOT_TABLE_TOTAL_COLUMN_WIDTH}px`,
    maxWidth: `${PIVOT_TABLE_TOTAL_COLUMN_WIDTH}px`,
    backgroundColor: "var(--color-table-header-bg)",
    boxShadow: "var(--shadow-sticky-right)",
  };
}
</script>

<template>
  <!-- ── Pivot multi-level headers (dashboard only) ───────────── -->
  <thead
    v-if="pivotHeaderLevels && pivotHeaderLevels.length > 0"
    class="sticky top-0 z-10"
    data-test="o2-table-pivot-header"
  >
    <!-- bg on the <tr> as well as each <th>: in the border-separate mode pivots
         force, the row-group background doesn't paint, so seams and rowspan gaps
         would let body rows show through the sticky header. -->
    <tr
      v-for="(level, levelIdx) in pivotHeaderLevels"
      :key="'pivot-hl-' + levelIdx"
      class="bg-table-header-bg h-7"
    >
      <!-- Row-field column headers: first row only, rowspan all levels. Raw
           pivot row-field columns carry `name`/`field` but no `id`, so key, sort
           and style must all use `name`. -->
      <th
        v-for="col in levelIdx === 0 ? pivotRowColumns : []"
        :key="'pivot-rh-' + (col.name ?? col.id)"
        :rowspan="pivotHeaderLevels.length"
        :data-test="`o2-table-pivot-th-${col.name ?? col.id}`"
        class="o2-pivot-rowfield-th text-secondary bg-table-header-bg border-table-header-border cursor-pointer border-b px-2 text-left text-xs font-medium"
        :style="getPivotRowColStyle(col.name ?? col.id)"
        @click="handleSort(col.name ?? col.id)"
      >
        <div class="flex items-center gap-1">
          <FlexRender v-if="col.header" :render="col.header" :props="{}" />
          <span v-else>{{ col.label ?? col.name ?? col.id }}</span>
          <OIcon
            v-if="getSortIcon?.(col.name ?? col.id) === 'asc'"
            name="arrow-upward"
            size="sm"
            class="text-table-sort-icon-active"
          />
          <OIcon
            v-else-if="getSortIcon?.(col.name ?? col.id) === 'desc'"
            name="arrow-downward"
            size="sm"
            class="text-table-sort-icon-active"
          />
          <OIcon v-else name="unfold-more" size="sm" class="opacity-40" />
        </div>
      </th>

      <!-- Pivot group / value headers -->
      <th
        v-for="(cell, cellIdx) in level.cells"
        :key="'pivot-c-' + levelIdx + '-' + cellIdx"
        :colspan="cell.colspan"
        :rowspan="cell.rowspan || 1"
        :data-test="`o2-table-pivot-th-${levelIdx}-${cellIdx}`"
        class="bg-table-header-bg px-2"
        :class="[
          level.isLeaf
            ? 'pivot-value-header text-secondary text-xs font-medium'
            : 'pivot-group-header text-secondary text-center text-xs font-medium',
          {
            // Bottom divider on the cells along the header's bottom edge, since
            // the <thead> border-b doesn't paint in border-separate mode. Uses
            // the directional border-b color so it doesn't clash with border-s.
            'border-b-table-header-border border-b': level.isLeaf || cell._isTotalHeader,
          },
          {
            'cursor-pointer': cell._sortColumn,
          },
        ]"
        :style="stickyColTotals && cell._isTotalHeader ? getPivotTotalHeaderStyle(cell) : {}"
        @click="cell._sortColumn && handleSort(cell._sortColumn)"
      >
        <!-- Truncate the label so an unbreakable group value can't overflow its
             fixed-width colspan and overlap neighbouring headers. -->
        <div
          :class="[
            'flex min-w-0 items-center gap-1 overflow-hidden',
            level.isLeaf ? 'justify-start' : 'justify-center',
          ]"
        >
          <OTruncatedText>{{ cell.label }}</OTruncatedText>
          <OIcon
            v-if="level.isLeaf && cell._sortColumn && getSortIcon?.(cell._sortColumn) === 'asc'"
            name="arrow-upward"
            size="sm"
            class="text-table-sort-icon-active shrink-0"
          />
          <OIcon
            v-else-if="
              level.isLeaf && cell._sortColumn && getSortIcon?.(cell._sortColumn) === 'desc'
            "
            name="arrow-downward"
            size="sm"
            class="text-table-sort-icon-active shrink-0"
          />
          <OIcon
            v-else-if="level.isLeaf && cell._sortColumn"
            name="unfold-more"
            size="sm"
            class="shrink-0 opacity-40"
          />
        </div>
      </th>
    </tr>
  </thead>

  <!-- ── Standard TanStack headers (non-pivot) ─────────────────── -->
  <thead
    v-else
    v-for="headerGroup in headerGroups"
    :key="headerGroup.id"
    :class="[
      'bg-table-header-bg',
      'border-table-header-border border-b',
      stickyHeader ? 'sticky top-0 z-10' : '',
    ]"
    data-test="o2-table-header"
  >
    <!-- Drag-reorder wrapper -->
    <VueDraggable
      v-if="enableColumnReorder"
      :model-value="draggableOrder"
      :element="'table'"
      :animation="200"
      :sort="!isResizing"
      handle=".table-head"
      filter=".o2-table-th-pinned-first"
      tag="tr"
      :class="['bg-table-header-bg', columnOrder.length > 1 ? 'cursor-move' : '']"
      :style="{
        minWidth: '100%',
      }"
      @start="handleDragStart"
      @end="handleDragEnd"
      @update:model-value="handleDraggableUpdate"
    >
      <!-- Expand placeholder -->
      <th
        v-if="expansionEnabled"
        :class="[
          'border-table-header-border w-6 max-w-6 min-w-6 border-b px-0',
          hasLeftGutter ? 'bg-table-header-bg sticky left-0 z-20' : '',
        ]"
        data-test="o2-table-th-expand"
      />

      <!-- Selection checkbox header -->
      <th
        v-if="selectionMultiple"
        :class="[
          'border-table-header-border border-b text-left',
          showSelectAll !== false ? 'cursor-pointer' : '',
        ]"
        :style="{
          width: TABLE_CHECKBOX_COL_WIDTH + 'px',
          minWidth: TABLE_CHECKBOX_COL_WIDTH + 'px',
          maxWidth: TABLE_CHECKBOX_COL_WIDTH + 'px',
          paddingLeft: 'var(--spacing-table-edge)',
        }"
        data-test="o2-table-th-select"
        @click="onSelectAllCellClick"
      >
        <OTableSelectCheckbox
          v-if="showSelectAll !== false"
          :model-value="isAllSelected ?? false"
          :indeterminate="isIndeterminate ?? false"
          row-id="all"
          :label="t('components.table.selectAllRows')"
          @update:model-value="emit('toggle-all-rows')"
        />
      </th>

      <!-- Drag handle placeholder column -->
      <th
        v-if="enableRowReorder"
        class="border-table-header-border w-4 min-w-4 border-b px-0"
        data-test="o2-table-th-drag"
        aria-hidden="true"
      />

      <!-- Column headers -->
      <!-- eslint-disable local/no-hardcoded-px -- optical effect, not layout — the pinned-column edge shadow would bloom if it scaled with text -->
      <th
        v-for="header in headerGroup.headers"
        :key="header.id"
        :colspan="header.colSpan"
        :rowspan="header.rowSpan"
        :data-test="`o2-table-th-${header.id}`"
        @mouseenter="noteCutHeaderName(header, $event)"
        @focusin="noteCutHeaderName(header, $event)"
        :aria-sort="headerAriaSort(header)"
        :class="[
          `${headerPaddingClass(header)} text-table-header-text relative text-left text-xs font-medium select-none`,
          'table-head',
          compact ? 'h-6' : dense ? 'h-8' : 'h-9',
          'border-table-header-border border-b',
          'group',
          // Sortable's `filter` selector — this header can't start a drag, so it
          // must not advertise the move cursor the draggable <tr> sets either.
          header.id === pinnedFirstColumn ? 'o2-table-th-pinned-first cursor-default' : '',
          headerPin(header) ? 'bg-table-header-bg' : '',
          (header.column.columnDef.meta as any)?.headerClass ?? '',
        ]"
        :style="{
          ...(isAutoWidthColumn(header)
            ? autoWidthHeaderStyle(header)
            : (header.column.columnDef.meta as any)?.fixedWidth
              ? {
                  width: headerSizeVar(header),
                  minWidth: headerSizeVar(header),
                  maxWidth: headerSizeVar(header),
                }
              : horizontalScroll?.value
                ? sizeClamped(header)
                  ? {
                      width: headerSizeVar(header),
                      minWidth: headerSizeVar(header),
                      maxWidth: headerSizeVar(header),
                    }
                  : wrap
                    ? { width: headerSizeVar(header), minWidth: headerSizeVar(header) }
                    : { width: headerSizeVar(header) }
                : { width: headerSizeVar(header), maxWidth: headerSizeVar(header) }),
          ...(headerPin(header) === 'left'
            ? {
                position: 'sticky',
                left: `${(header.column.getStart?.('left') ?? 0) + leftGutterPx}px`,
                zIndex: 20,
                boxShadow: 'var(--shadow-sticky-left)',
              }
            : {}),
          ...(headerPin(header) === 'right'
            ? {
                position: 'sticky',
                right: `${header.column.getAfter?.('right') ?? 0}px`,
                zIndex: 20,
                boxShadow: 'var(--shadow-sticky-right)',
              }
            : {}),
          // Sticky pivot total column in single-level pivots (last, so it wins).
          ...getStandardStickyTotalStyle(header),
        }"
      >
        <!-- eslint-enable local/no-hardcoded-px -->
        <!-- Child-mode tooltip on the <th> itself: placed first so it has no
             previous sibling and anchors to its parent cell, giving the whole
             header a hover target rather than just the label text. -->
        <OTooltip
          v-if="headerTooltip(header)"
          side="top"
          :data-test="`o2-table-th-tooltip-${header.id}`"
        >
          <template #content>
            <span
              v-if="cutHeaderNames[header.id]?.name"
              class="block font-semibold"
              data-test="o2-table-th-tooltip-name"
              >{{ cutHeaderNames[header.id].name }}</span
            >
            <span
              v-if="cutHeaderNames[header.id]?.subLabel"
              class="text-text-secondary block"
              data-test="o2-table-th-tooltip-sublabel"
              >{{ cutHeaderNames[header.id].subLabel }}</span
            >
            {{ headerTooltip(header) }}
          </template>
        </OTooltip>
        <div
          :class="[
            'flex h-full min-w-0 items-center gap-1 overflow-hidden',
            headerAlignClass(header),
          ]"
        >
          <!-- Sortable header -->
          <!-- Only while sorting is off: a tooltip trigger on the button mutes the header help bubble. -->
          <template
            v-if="(header.column.columnDef.meta as any)?.sortable && isPlainLabelHeader(header)"
          >
            <button
              type="button"
              :class="[
                'rounded-default focus-visible:ring-focus-ring-accent flex min-w-0 items-center gap-1 text-start focus-visible:ring-2 focus-visible:outline-none',
                sortDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
                isFillRemainingColumn(header) ? 'flex-none' : 'flex-1',
                headerAlignClass(header),
              ]"
              data-test="o2-table-th-sort-trigger"
              v-bind="keyResizeAttrs(header)"
              :aria-disabled="sortDisabled ? 'true' : undefined"
              @click="
                (e: MouseEvent) => handleSort(header.id, header.column.getToggleSortingHandler(), e)
              "
            >
              <span
                class="flex min-w-0 shrink flex-col justify-center"
                :class="headerSubLabel(header) ? ['gap-px', headerStackAlignClass(header)] : ''"
              >
                <OTruncatedText
                  class="w-full leading-tight"
                  data-o2-th-label
                  :tooltip="labelTooltip(header)"
                >
                  <FlexRender
                    v-if="!header.isPlaceholder"
                    :render="header.column.columnDef.header"
                    :props="header.getContext()"
                  />
                </OTruncatedText>
                <OTruncatedText
                  v-if="headerSubLabel(header)"
                  class="text-text-secondary text-2xs w-full leading-tight font-normal normal-case"
                  data-o2-th-sublabel
                  :data-test="`o2-table-th-sublabel-${header.id}`"
                  :tooltip="labelTooltip(header)"
                >
                  {{ headerSubLabel(header) }}
                </OTruncatedText>
              </span>
              <span
                v-if="sortingEnabled && (header.column.columnDef.meta as any)?.sortable"
                class="flex shrink-0 items-center"
              >
                <OIcon
                  v-if="getSortIcon?.(header.id) === 'asc'"
                  name="arrow-upward"
                  size="sm"
                  class="text-table-sort-icon-active"
                  data-test="o2-table-sort-icon-active"
                  data-test-sort-direction="asc"
                />
                <OIcon
                  v-else-if="getSortIcon?.(header.id) === 'desc'"
                  name="arrow-downward"
                  size="sm"
                  class="text-table-sort-icon-active"
                  data-test="o2-table-sort-icon-active"
                  data-test-sort-direction="desc"
                />
                <OIcon
                  v-else
                  name="unfold-more"
                  size="sm"
                  class="opacity-40"
                  data-test="o2-table-sort-icon-inactive"
                  data-test-sort-direction="none"
                />
              </span>
            </button>
            <OTooltip
              v-if="sortDisabled && sortDisabledReason"
              :content="sortDisabledReason"
              side="top"
            />
          </template>

          <!-- A button must not nest interactive content, so a component header sorts from a sibling button -->
          <template v-else-if="(header.column.columnDef.meta as any)?.sortable">
            <div
              :id="headerLabelId(header)"
              :class="[
                'flex min-w-0 flex-col justify-center',
                isFillRemainingColumn(header) ? 'flex-none' : 'flex-1',
                headerSubLabel(header)
                  ? ['gap-px', headerStackAlignClass(header)]
                  : headerAlignClass(header),
              ]"
              data-test="o2-table-th-custom-header"
            >
              <OTruncatedText
                class="w-full leading-tight"
                data-o2-th-label
                :tooltip="labelTooltip(header)"
              >
                <FlexRender :render="header.column.columnDef.header" :props="header.getContext()" />
              </OTruncatedText>
              <OTruncatedText
                v-if="headerSubLabel(header)"
                class="text-text-secondary text-2xs w-full leading-tight font-normal normal-case"
                data-o2-th-sublabel
                :data-test="`o2-table-th-sublabel-${header.id}`"
                :tooltip="labelTooltip(header)"
              >
                {{ headerSubLabel(header) }}
              </OTruncatedText>
            </div>
            <template v-if="sortingEnabled">
              <button
                type="button"
                :class="[
                  'rounded-default focus-visible:ring-focus-ring-accent flex shrink-0 items-center focus-visible:ring-2 focus-visible:outline-none',
                  sortDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
                ]"
                data-test="o2-table-th-sort-trigger"
                v-bind="keyResizeAttrs(header)"
                :aria-labelledby="headerLabelId(header)"
                :aria-disabled="sortDisabled ? 'true' : undefined"
                @click="
                  (e: MouseEvent) =>
                    handleSort(header.id, header.column.getToggleSortingHandler(), e)
                "
              >
                <OIcon
                  v-if="getSortIcon?.(header.id) === 'asc'"
                  name="arrow-upward"
                  size="sm"
                  class="text-table-sort-icon-active"
                  data-test="o2-table-sort-icon-active"
                  data-test-sort-direction="asc"
                />
                <OIcon
                  v-else-if="getSortIcon?.(header.id) === 'desc'"
                  name="arrow-downward"
                  size="sm"
                  class="text-table-sort-icon-active"
                  data-test="o2-table-sort-icon-active"
                  data-test-sort-direction="desc"
                />
                <OIcon
                  v-else
                  name="unfold-more"
                  size="sm"
                  class="opacity-40"
                  data-test="o2-table-sort-icon-inactive"
                  data-test-sort-direction="none"
                />
              </button>
              <OTooltip
                v-if="sortDisabled && sortDisabledReason"
                :content="sortDisabledReason"
                side="top"
              />
            </template>
          </template>

          <!-- Non-sortable header -->
          <div
            v-else
            :class="[
              'flex min-w-0 flex-col justify-center',
              isFillRemainingColumn(header) ? 'flex-none' : 'flex-1',
              headerSubLabel(header)
                ? ['gap-px', headerStackAlignClass(header)]
                : headerAlignClass(header),
            ]"
          >
            <OTruncatedText class="w-full" data-o2-th-label :tooltip="labelTooltip(header)">
              <FlexRender
                v-if="!header.isPlaceholder"
                :render="header.column.columnDef.header"
                :props="header.getContext()"
              />
            </OTruncatedText>
            <OTruncatedText
              v-if="headerSubLabel(header)"
              class="text-text-secondary text-2xs w-full leading-tight font-normal normal-case"
              data-o2-th-sublabel
              :data-test="`o2-table-th-sublabel-${header.id}`"
              :tooltip="labelTooltip(header)"
            >
              {{ headerSubLabel(header) }}
            </OTruncatedText>
          </div>

          <!-- Column close ("x"), shown on hover for columns marked closable. -->
          <button
            v-if="(header.column.columnDef.meta as any)?.closable"
            type="button"
            :data-test="`o2-table-th-remove-${header.id}-btn`"
            class="rounded-default text-text-secondary hover:text-text-body hover:bg-table-row-hover-bg inline-flex shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 max-md:opacity-100"
            :aria-label="t('components.table.removeColumnAria')"
            @click.stop="emit('close-column', header.column.columnDef)"
          >
            <OIcon name="close" size="xs" />
          </button>

          <!-- Per-column value filter: multi-select dropdown, rendered on
               filterable columns only when the table opts in. -->
          <ODropdown
            v-if="enableColumnFilter && header.column.getCanFilter()"
            side="bottom"
            align="start"
            :side-offset="4"
            @update:open="
              (v: boolean) => {
                if (v) colFilterSearch[header.column.id] = '';
              }
            "
          >
            <template #trigger>
              <button
                type="button"
                :data-test="`o2-table-column-filter-btn-${header.column.id}`"
                class="rounded-default ms-0.5 inline-flex shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0.5"
                @click.stop
              >
                <OIcon
                  name="filter-list"
                  size="xs"
                  :data-test="`o2-table-column-filter-icon-${header.column.id}-${isColFiltered(header.column.id) ? 'active' : 'inactive'}`"
                  :class="isColFiltered(header.column.id) ? 'text-primary' : 'opacity-50'"
                />
              </button>
            </template>
            <div
              class="max-w-75 min-w-50 py-1"
              :data-test="`o2-table-column-filter-panel-${header.column.id}`"
              @click.stop
            >
              <div class="border-table-row-divider border-b px-2 pb-1">
                <OInput
                  v-model="colFilterSearch[header.column.id]"
                  size="sm"
                  clearable
                  :placeholder="t('common.search')"
                  @click.stop
                  @keydown.stop
                >
                  <template #icon-left>
                    <OIcon name="search" size="xs" />
                  </template>
                </OInput>
              </div>
              <ul role="listbox" aria-multiselectable="true" class="max-h-60 overflow-y-auto">
                <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse shortcut for the checkbox inside -->
                <li
                  v-for="rawVal in filteredUniqueValues(header.column.id)"
                  :key="String(rawVal)"
                  class="rounded-default hover:bg-surface-panel flex cursor-pointer items-center gap-2 px-3 py-1.5 transition-colors"
                  @click.stop="toggleColFilterValue(header.column.id, rawVal)"
                >
                  <OCheckbox
                    :model-value="colFilterValues(header.column.id).includes(rawVal)"
                    size="sm"
                    :aria-label="raw(filterDisplayValue(header.column.id, rawVal))"
                    @update:model-value="toggleColFilterValue(header.column.id, rawVal)"
                    @click.stop
                  />
                  <OTruncatedText class="flex-1 text-sm select-none">
                    {{ filterDisplayValue(header.column.id, rawVal) }}
                  </OTruncatedText>
                </li>
                <li
                  v-if="filteredUniqueValues(header.column.id).length === 0"
                  class="px-3 py-1.5 text-xs opacity-60"
                >
                  {{ t("common.noMatches") }}
                </li>
              </ul>
              <div class="border-table-row-divider border-t">
                <button
                  type="button"
                  class="hover:bg-surface-panel focus-visible:ring-focus-ring-accent block w-full cursor-pointer bg-transparent px-3 py-1.5 text-start text-xs opacity-70 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                  :data-test="`o2-table-column-filter-clear-${header.column.id}`"
                  @click.stop="clearColFilter(header.column.id)"
                >
                  {{ t("common.clearFilter") }}
                </button>
              </div>
            </div>
          </ODropdown>

          <button
            v-if="enableColumnFormat && (header.column.columnDef.meta as any)?.formattable"
            type="button"
            :data-test="`o2-table-column-format-btn-${header.column.id}`"
            class="rounded-default ms-0.5 inline-flex shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0.5"
            :aria-label="t('components.table.formatColumnAria')"
            @click.stop="emit('format-column', header.column.id)"
          >
            <OIcon name="tune" size="xs" class="opacity-50" />
          </button>
        </div>

        <!-- Column resize handle -->
        <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- drag handle; Shift+Left and Shift+Right resize from the sort button, or from the handle where a column has none -->
        <div
          v-if="header.column.getCanResize()"
          v-bind="resizeHandleAttrs(header)"
          class="resizer group/resizer focus-visible:bg-focus-ring-accent absolute top-0 right-0 z-10 flex h-full w-1.25 cursor-col-resize touch-none items-center justify-end outline-none select-none"
          :title="t('common.dragToResizeResetHint')"
          @dblclick="header.column.resetSize()"
          @mousedown.prevent.stop="startResize(header, $event)"
          @touchstart.prevent.stop="startResize(header, $event)"
        >
          <!-- A short, rounded, vertically-inset handle: a subtle divider by
               default, the accent (full-height) while hovering it or resizing. -->
          <div
            :class="[
              'rounded-full transition-all duration-150',
              header.column.getIsResizing()
                ? 'bg-table-resize-handle h-full w-0.5'
                : 'bg-border-default group-hover/resizer:bg-table-resize-handle h-4 w-px group-hover/resizer:h-full group-hover/resizer:w-0.5',
            ]"
          />
        </div>
      </th>
    </VueDraggable>

    <!-- Non-draggable header (when reorder disabled).
         The white background lives on the <tr> (not just the <thead>) because in
         border-separate tables — used whenever a column is pinned/isAction — the
         row-group (<thead>) background does not paint, leaving the header grey
         while the toolbar <div> stays white. -->
    <tr v-if="!enableColumnReorder" class="bg-table-header-bg">
      <!-- Gutter order MUST be expansion → selection → drag, matching
           OTableBodyRow and OTableLoading. This branch used to render
           selection → drag → expansion, so any table with both an expand and a
           checkbox gutter had its header columns offset from its body. -->
      <th
        v-if="expansionEnabled"
        :class="[
          'border-table-header-border w-6 max-w-6 min-w-6 border-b px-0',
          hasLeftGutter ? 'bg-table-header-bg sticky left-0 z-20' : '',
        ]"
        data-test="o2-table-th-expand"
      />

      <th
        v-if="selectionMultiple"
        :class="[
          'border-table-header-border border-b text-left',
          showSelectAll !== false ? 'cursor-pointer' : '',
        ]"
        :style="{
          width: TABLE_CHECKBOX_COL_WIDTH + 'px',
          minWidth: TABLE_CHECKBOX_COL_WIDTH + 'px',
          maxWidth: TABLE_CHECKBOX_COL_WIDTH + 'px',
          paddingLeft: 'var(--spacing-table-edge)',
        }"
        data-test="o2-table-th-select"
        @click="onSelectAllCellClick"
      >
        <OTableSelectCheckbox
          v-if="showSelectAll !== false"
          :model-value="isAllSelected ?? false"
          :indeterminate="isIndeterminate ?? false"
          row-id="all"
          :label="t('components.table.selectAllRows')"
          @update:model-value="emit('toggle-all-rows')"
        />
      </th>

      <th
        v-if="enableRowReorder"
        class="border-table-header-border w-4 min-w-4 border-b px-0"
        data-test="o2-table-th-drag"
        aria-hidden="true"
      />

      <!-- eslint-disable local/no-hardcoded-px -- optical effect, not layout — the pinned-column edge shadow would bloom if it scaled with text -->
      <th
        v-for="header in headerGroup.headers"
        :key="header.id"
        :data-test="`o2-table-th-${header.id}`"
        @mouseenter="noteCutHeaderName(header, $event)"
        @focusin="noteCutHeaderName(header, $event)"
        :aria-sort="headerAriaSort(header)"
        :class="[
          `${headerPaddingClass(header)} text-table-header-text relative text-left text-xs font-medium select-none`,
          compact ? 'group h-6' : dense ? 'group h-8' : 'group h-9',
          'border-table-header-border border-b',
          headerPin(header) ? 'bg-table-header-bg' : '',
          (header.column.columnDef.meta as any)?.headerClass ?? '',
        ]"
        :style="{
          ...(isAutoWidthColumn(header)
            ? autoWidthHeaderStyle(header)
            : (header.column.columnDef.meta as any)?.fixedWidth
              ? {
                  width: headerSizeVar(header),
                  minWidth: headerSizeVar(header),
                  maxWidth: headerSizeVar(header),
                }
              : horizontalScroll?.value
                ? sizeClamped(header)
                  ? {
                      width: headerSizeVar(header),
                      minWidth: headerSizeVar(header),
                      maxWidth: headerSizeVar(header),
                    }
                  : wrap
                    ? { width: headerSizeVar(header), minWidth: headerSizeVar(header) }
                    : { width: headerSizeVar(header) }
                : { width: headerSizeVar(header), maxWidth: headerSizeVar(header) }),
          ...(headerPin(header) === 'left'
            ? {
                position: 'sticky',
                left: `${(header.column.getStart?.('left') ?? 0) + leftGutterPx}px`,
                zIndex: 20,
                boxShadow: 'var(--shadow-sticky-left)',
              }
            : {}),
          ...(headerPin(header) === 'right'
            ? {
                position: 'sticky',
                right: `${header.column.getAfter?.('right') ?? 0}px`,
                zIndex: 20,
                boxShadow: 'var(--shadow-sticky-right)',
              }
            : {}),
          // Sticky pivot total column in single-level pivots (last, so it wins).
          ...getStandardStickyTotalStyle(header),
        }"
      >
        <!-- eslint-enable local/no-hardcoded-px -->
        <!-- Child-mode tooltip on the <th> itself: placed first so it has no
             previous sibling and anchors to its parent cell, giving the whole
             header a hover target rather than just the label text. -->
        <OTooltip
          v-if="headerTooltip(header)"
          side="top"
          :data-test="`o2-table-th-tooltip-${header.id}`"
        >
          <template #content>
            <span
              v-if="cutHeaderNames[header.id]?.name"
              class="block font-semibold"
              data-test="o2-table-th-tooltip-name"
              >{{ cutHeaderNames[header.id].name }}</span
            >
            <span
              v-if="cutHeaderNames[header.id]?.subLabel"
              class="text-text-secondary block"
              data-test="o2-table-th-tooltip-sublabel"
              >{{ cutHeaderNames[header.id].subLabel }}</span
            >
            {{ headerTooltip(header) }}
          </template>
        </OTooltip>
        <div
          :class="[
            'flex h-full min-w-0 items-center gap-1 overflow-hidden',
            headerAlignClass(header),
          ]"
        >
          <template
            v-if="(header.column.columnDef.meta as any)?.sortable && isPlainLabelHeader(header)"
          >
            <button
              type="button"
              :class="[
                'rounded-default focus-visible:ring-focus-ring-accent flex items-center gap-1 overflow-hidden text-start whitespace-nowrap focus-visible:ring-2 focus-visible:outline-none',
                sortDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
                isFillRemainingColumn(header) ? 'flex-none' : 'flex-1',
                headerAlignClass(header),
              ]"
              data-test="o2-table-th-sort-trigger"
              v-bind="keyResizeAttrs(header)"
              :aria-disabled="sortDisabled ? 'true' : undefined"
              @click="
                (e: MouseEvent) => handleSort(header.id, header.column.getToggleSortingHandler(), e)
              "
            >
              <span
                class="flex min-w-0 shrink flex-col justify-center"
                :class="headerSubLabel(header) ? ['gap-px', headerStackAlignClass(header)] : ''"
              >
                <OTruncatedText
                  class="w-full leading-tight"
                  data-o2-th-label
                  :tooltip="labelTooltip(header)"
                >
                  <FlexRender
                    v-if="!header.isPlaceholder"
                    :render="header.column.columnDef.header"
                    :props="header.getContext()"
                  />
                </OTruncatedText>
                <OTruncatedText
                  v-if="headerSubLabel(header)"
                  class="text-text-secondary text-2xs w-full leading-tight font-normal normal-case"
                  data-o2-th-sublabel
                  :data-test="`o2-table-th-sublabel-${header.id}`"
                  :tooltip="labelTooltip(header)"
                >
                  {{ headerSubLabel(header) }}
                </OTruncatedText>
              </span>
              <template v-if="sortingEnabled && (header.column.columnDef.meta as any)?.sortable">
                <OIcon
                  v-if="getSortIcon?.(header.id) === 'asc'"
                  name="arrow-upward"
                  size="sm"
                  class="text-table-sort-icon-active shrink-0"
                  data-test="o2-table-sort-icon-active"
                  data-test-sort-direction="asc"
                />
                <OIcon
                  v-else-if="getSortIcon?.(header.id) === 'desc'"
                  name="arrow-downward"
                  size="sm"
                  class="text-table-sort-icon-active shrink-0"
                  data-test="o2-table-sort-icon-active"
                  data-test-sort-direction="desc"
                />
                <OIcon
                  v-else
                  name="unfold-more"
                  size="sm"
                  class="shrink-0 opacity-40"
                  data-test="o2-table-sort-icon-inactive"
                  data-test-sort-direction="none"
                />
              </template>
            </button>
            <OTooltip
              v-if="sortDisabled && sortDisabledReason"
              :content="sortDisabledReason"
              side="top"
            />
          </template>
          <template v-else-if="(header.column.columnDef.meta as any)?.sortable">
            <OTruncatedText
              :id="headerLabelId(header)"
              as="div"
              :class="[
                isFillRemainingColumn(header) ? 'flex-none' : 'flex-1',
                headerAlignClass(header),
              ]"
              data-o2-th-label
              data-test="o2-table-th-custom-header"
              :tooltip="labelTooltip(header)"
            >
              <FlexRender :render="header.column.columnDef.header" :props="header.getContext()" />
            </OTruncatedText>
            <template v-if="sortingEnabled">
              <button
                type="button"
                :class="[
                  'rounded-default focus-visible:ring-focus-ring-accent flex shrink-0 items-center focus-visible:ring-2 focus-visible:outline-none',
                  sortDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
                ]"
                data-test="o2-table-th-sort-trigger"
                v-bind="keyResizeAttrs(header)"
                :aria-labelledby="headerLabelId(header)"
                :aria-disabled="sortDisabled ? 'true' : undefined"
                @click="
                  (e: MouseEvent) =>
                    handleSort(header.id, header.column.getToggleSortingHandler(), e)
                "
              >
                <OIcon
                  v-if="getSortIcon?.(header.id) === 'asc'"
                  name="arrow-upward"
                  size="sm"
                  class="text-table-sort-icon-active shrink-0"
                  data-test="o2-table-sort-icon-active"
                  data-test-sort-direction="asc"
                />
                <OIcon
                  v-else-if="getSortIcon?.(header.id) === 'desc'"
                  name="arrow-downward"
                  size="sm"
                  class="text-table-sort-icon-active shrink-0"
                  data-test="o2-table-sort-icon-active"
                  data-test-sort-direction="desc"
                />
                <OIcon
                  v-else
                  name="unfold-more"
                  size="sm"
                  class="shrink-0 opacity-40"
                  data-test="o2-table-sort-icon-inactive"
                  data-test-sort-direction="none"
                />
              </button>
              <OTooltip
                v-if="sortDisabled && sortDisabledReason"
                :content="sortDisabledReason"
                side="top"
              />
            </template>
          </template>
          <OTruncatedText
            v-else
            as="div"
            :class="[
              isFillRemainingColumn(header) ? 'flex-none' : 'flex-1',
              headerAlignClass(header),
            ]"
            data-o2-th-label
            :tooltip="labelTooltip(header)"
          >
            <FlexRender
              v-if="!header.isPlaceholder"
              :render="header.column.columnDef.header"
              :props="header.getContext()"
            />
          </OTruncatedText>

          <!-- Column close ("x"), shown on hover for columns marked closable. -->
          <button
            v-if="(header.column.columnDef.meta as any)?.closable"
            type="button"
            :data-test="`o2-table-th-remove-${header.id}-btn`"
            class="rounded-default text-text-secondary hover:text-text-body hover:bg-table-row-hover-bg inline-flex shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 max-md:opacity-100"
            :aria-label="t('components.table.removeColumnAria')"
            @click.stop="emit('close-column', header.column.columnDef)"
          >
            <OIcon name="close" size="xs" />
          </button>

          <!-- Per-column value filter: multi-select dropdown, rendered on
               filterable columns only when the table opts in. -->
          <ODropdown
            v-if="enableColumnFilter && header.column.getCanFilter()"
            side="bottom"
            align="start"
            :side-offset="4"
            @update:open="
              (v: boolean) => {
                if (v) colFilterSearch[header.column.id] = '';
              }
            "
          >
            <template #trigger>
              <button
                type="button"
                :data-test="`o2-table-column-filter-btn-${header.column.id}`"
                class="rounded-default ms-0.5 inline-flex shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0.5"
                @click.stop
              >
                <OIcon
                  name="filter-list"
                  size="xs"
                  :data-test="`o2-table-column-filter-icon-${header.column.id}-${isColFiltered(header.column.id) ? 'active' : 'inactive'}`"
                  :class="isColFiltered(header.column.id) ? 'text-primary' : 'opacity-50'"
                />
              </button>
            </template>
            <div
              class="max-w-75 min-w-50 py-1"
              :data-test="`o2-table-column-filter-panel-${header.column.id}`"
              @click.stop
            >
              <div class="border-table-row-divider border-b px-2 pb-1">
                <OInput
                  v-model="colFilterSearch[header.column.id]"
                  size="sm"
                  clearable
                  :placeholder="t('common.search')"
                  @click.stop
                  @keydown.stop
                >
                  <template #icon-left>
                    <OIcon name="search" size="xs" />
                  </template>
                </OInput>
              </div>
              <ul role="listbox" aria-multiselectable="true" class="max-h-60 overflow-y-auto">
                <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse shortcut for the checkbox inside -->
                <li
                  v-for="rawVal in filteredUniqueValues(header.column.id)"
                  :key="String(rawVal)"
                  class="rounded-default hover:bg-surface-panel flex cursor-pointer items-center gap-2 px-3 py-1.5 transition-colors"
                  @click.stop="toggleColFilterValue(header.column.id, rawVal)"
                >
                  <OCheckbox
                    :model-value="colFilterValues(header.column.id).includes(rawVal)"
                    size="sm"
                    :aria-label="raw(filterDisplayValue(header.column.id, rawVal))"
                    @update:model-value="toggleColFilterValue(header.column.id, rawVal)"
                    @click.stop
                  />
                  <OTruncatedText class="flex-1 text-sm select-none">
                    {{ filterDisplayValue(header.column.id, rawVal) }}
                  </OTruncatedText>
                </li>
                <li
                  v-if="filteredUniqueValues(header.column.id).length === 0"
                  class="px-3 py-1.5 text-xs opacity-60"
                >
                  {{ t("common.noMatches") }}
                </li>
              </ul>
              <div class="border-table-row-divider border-t">
                <button
                  type="button"
                  class="hover:bg-surface-panel focus-visible:ring-focus-ring-accent block w-full cursor-pointer bg-transparent px-3 py-1.5 text-start text-xs opacity-70 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                  :data-test="`o2-table-column-filter-clear-${header.column.id}`"
                  @click.stop="clearColFilter(header.column.id)"
                >
                  {{ t("common.clearFilter") }}
                </button>
              </div>
            </div>
          </ODropdown>

          <button
            v-if="enableColumnFormat && (header.column.columnDef.meta as any)?.formattable"
            type="button"
            :data-test="`o2-table-column-format-btn-${header.column.id}`"
            class="rounded-default ms-0.5 inline-flex shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0.5"
            :aria-label="t('components.table.formatColumnAria')"
            @click.stop="emit('format-column', header.column.id)"
          >
            <OIcon name="tune" size="xs" class="opacity-50" />
          </button>
        </div>
        <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- drag handle; Shift+Left and Shift+Right resize from the sort button, or from the handle where a column has none -->
        <div
          v-if="header.column.getCanResize()"
          v-bind="resizeHandleAttrs(header)"
          class="resizer group/resizer focus-visible:bg-focus-ring-accent absolute top-0 right-0 z-10 flex h-full w-1.25 cursor-col-resize touch-none items-center justify-end outline-none select-none"
          :title="t('common.dragToResizeResetHint')"
          @dblclick="header.column.resetSize()"
          @mousedown.prevent.stop="startResize(header, $event)"
          @touchstart.prevent.stop="startResize(header, $event)"
        >
          <!-- A short, rounded, vertically-inset handle: a subtle divider by
               default, the accent (full-height) while hovering it or resizing. -->
          <div
            :class="[
              'rounded-full transition-all duration-150',
              header.column.getIsResizing()
                ? 'bg-table-resize-handle h-full w-0.5'
                : 'bg-border-default group-hover/resizer:bg-table-resize-handle h-4 w-px group-hover/resizer:h-full group-hover/resizer:w-0.5',
            ]"
          />
        </div>
      </th>
    </tr>
  </thead>
</template>
