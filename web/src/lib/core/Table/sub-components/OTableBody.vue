<!-- Copyright 2026 OpenObserve Inc. -->

<script setup lang="ts">
import type { Row, Table } from "@tanstack/vue-table";
import { computed, inject, onActivated, ref, shallowRef, watch, useSlots } from "vue";
import OTableBodyRow from "./OTableBodyRow.vue";
// Rows fade only when the body mounts, i.e. when they replace the skeleton or empty state, never on sort or paging.
import { ENTER_FADE } from "@/lib/styles/motion";
import { PAGE_ENTRANCE_KEY } from "@/lib/core/PageLayout/pageEntrance";
import { VueDraggableNext } from "vue-draggable-next";

// The parent's attrs belong on the data tbody, not the body-start one.
defineOptions({ inheritAttrs: false });

const props = defineProps<{
  rows: Row<any>[];
  /** Global index of rows[0] when the parent windows the row model to the
   *  virtualizer's range; virtualRow.index stays global. */
  rowIndexOffset?: number;
  table: Table<any>;
  clickable?: boolean;
  selectionEnabled?: boolean;
  selectionMultiple?: boolean;
  isRowSelectedFn?: (row: any) => boolean;
  /** When provided, rows for which this returns false render a disabled
   *  (not-allowed cursor) selection checkbox. Forwarded to OTableBodyRow. */
  isRowSelectable?: (row: any) => boolean;
  expansionEnabled?: boolean;
  isExpandedFn?: (row: any) => boolean;
  getRowExpansionEnabled?: (row: any) => boolean;
  highlightText?: string;
  shouldHighlightColumn?: (columnId: string) => boolean;
  getHighlightedHtml?: (columnId: string, cellValue: any) => string | null;
  wrap?: boolean;
  dense?: boolean;
  compact?: boolean;
  bordered?: boolean;
  striped?: boolean;
  rowClass?: string | ((row: any) => string);
  activeRowIndex?: number | null;
  rowStyleFn?: (row: any) => Record<string, any>;
  loading?: boolean;
  /** Enable drag-and-drop row reordering. */
  enableRowReorder?: boolean;
  /** Per-row predicate disabling drag for that row. */
  disableRowReorder?: (row: any) => boolean;
  /** When true, the global filter is active — drag is auto-disabled. */
  globalFilterActive?: boolean;
  /** Unique row identifier field or resolver (used as VueDraggableNext item-key). */
  rowKey?: string | ((row: any) => string);
  /** Virtual scroll: virtual items from useTableVirtualization */
  virtualRows?: {
    index: number;
    start: number;
    size: number;
    key: number | string | bigint;
  }[];
  /** Virtual scroll: total height of the virtual container */
  totalSize?: number;
  /** Virtual scroll: base offset for Firefox compatibility */
  baseOffset?: number;
  /** Virtual scroll: ref callback for measuring elements */
  measureElement?: (el: any) => void;
  /** Variable-height mode: ref callback each row invokes so the virtualizer
   *  measures its real DOM height. */
  measureRowElement?: (el: Element | null) => void;
  /** Variable-height mode flag — drives per-row measurement + data-index. */
  dynamicRowHeight?: boolean;
  /** Status bar color function per row */
  getStatusBarColor?: (row: any) => string | undefined;
  /** Enable click-to-copy on cell values */
  enableCellCopy?: boolean;
  /** Per-cell inline style function */
  getCellStyle?: (params: { columnId: string; row: any; value: any }) => Record<string, any>;
  /**
   * Contiguous row runs to render under headings. When set, the plain body
   * iterates sections instead of `rows` — `rows` is still the flat
   * concatenation, so nothing else has to branch on it.
   */
  sections?: { key: string; rows: Row<any>[] }[];
  /** Pivot row-field cell merge: returns hide flags for a merged cell. */
  getPivotMerge?: (
    row: any,
    columnId: string,
  ) => { hideContent: boolean; hideBorder: boolean } | null;
}>();

const emit = defineEmits<{
  "toggle-selection": [row: any];
  "toggle-expansion": [row: any];
  "row-click": [row: any, event: MouseEvent];
  "row-dblclick": [row: any, event: MouseEvent];
  "row-auxclick": [row: any, event: MouseEvent];
  "row-mouseenter": [row: any, event: MouseEvent | FocusEvent];
  "row-mouseleave": [row: any];
  "cell-click": [params: { columnId: string; row: any; value: any }];
  "cell-contextmenu": [params: { columnId: string; row: any; value: any }];
  "row-reorder": [data: any[]];
}>();

const slots = useSlots();

const pageEntering = inject(PAGE_ENTRANCE_KEY, () => true);
const rowsEnterClass = () => (pageEntering() ? ENTER_FADE : "");
const rowsEnter = ref(rowsEnterClass());
// A kept-alive return re-inserts the body, which would replay the fade unless the class is dropped first.
onActivated(() => (rowsEnter.value = rowsEnterClass()));

// When every row's disableRowReorder returns true, fall back to non-draggable body
const allRowsDisabled = computed(() => {
  if (!props.disableRowReorder || !props.rows.length) return false;
  return props.rows.every((r) => props.disableRowReorder!(r.original));
});

const rowReorderEnabled = computed(
  () => props.enableRowReorder && !props.globalFilterActive && !allRowsDisabled.value,
);

// ── Row reorder state ──────────────────────────────────────────────

// Local working copy synced from rows only when row drag-reorder is active.
const draggableModel = shallowRef<any[]>([]);
const isDragging = ref(false);

watch(
  [() => props.rows, rowReorderEnabled],
  ([rows, enabled]) => {
    if (!enabled || isDragging.value) return;
    draggableModel.value = rows.map((r) => r.original);
  },
  { immediate: true },
);

// Map original data → TanStack Row for rendering inside the draggable
const rowByOriginal = computed(() => {
  const map = new Map<any, Row<any>>();
  for (const r of props.rows) {
    map.set(r.original, r);
  }
  return map;
});

function onDragStart() {
  isDragging.value = true;
}

function onDragEnd() {
  isDragging.value = false;
  emit("row-reorder", [...draggableModel.value]);
}

function isRowDraggable(row: any): boolean {
  if (props.disableRowReorder) return !props.disableRowReorder(row);
  return true;
}

// Keeps the `as` cast out of the template, where `|` in a type union parses as a
// (deprecated) Vue filter.
function getVirtualRowKey(virtualRow: { key: number | string | bigint }): string | number {
  return virtualRow.key as string | number;
}

const isVirtual = () => !!(props.virtualRows && props.virtualRows.length > 0);

function getRowForIndex(index: number) {
  return props.rows[index - (props.rowIndexOffset ?? 0)];
}

function isActiveRow(row: Row<any> | undefined): boolean {
  return (
    props.activeRowIndex !== null &&
    props.activeRowIndex !== undefined &&
    row?.index === props.activeRowIndex
  );
}

/** Get the TanStack Row from a draggable model item (plain data). */
function getRowForItem(item: any): Row<any> {
  return rowByOriginal.value.get(item) ?? props.rows[0];
}

const sectioned = computed(() => !isVirtual() && !rowReorderEnabled.value && !!props.sections);

/** A heading row or a data row, so the plain body renders both from one loop. */
type BodyItem =
  | { kind: "heading"; itemKey: string; sectionKey: string; rows: Row<any>[] }
  | { kind: "row"; itemKey: string; row: Row<any> };

/**
 * The plain body's render list. Unsectioned, this is just the rows; sectioned,
 * each run is preceded by its heading. Built as one list so the row markup is
 * written once rather than duplicated under a second `v-for`.
 */
const plainBodyItems = computed<BodyItem[]>(() => {
  if (!sectioned.value) {
    return props.rows.map((row) => ({ kind: "row" as const, itemKey: row.id, row }));
  }
  const out: BodyItem[] = [];
  for (const section of props.sections ?? []) {
    // An empty section renders nothing at all — a heading over no rows reads as
    // a load that failed rather than a state nothing is in.
    if (!section.rows.length) continue;
    out.push({
      kind: "heading",
      itemKey: `heading:${section.key}`,
      sectionKey: section.key,
      rows: section.rows,
    });
    for (const row of section.rows) out.push({ kind: "row", itemKey: row.id, row });
  }
  return out;
});

/**
 * Columns a heading row has to span. Counted from the table rather than from a
 * row, so a section whose rows are all filtered out still spans correctly.
 */
const headingColspan = computed(
  () =>
    props.table.getVisibleLeafColumns().length +
    (props.expansionEnabled ? 1 : 0) +
    (props.selectionEnabled ? 1 : 0) +
    (props.enableRowReorder ? 1 : 0),
);
</script>

<template>
  <!-- Own tbody: VueDraggableNext maps DOM child index to model index, so a foreign leading row would shift every reorder. -->
  <tbody
    v-if="!isVirtual() && rowReorderEnabled && slots['body-start']"
    data-test="o2-table-body-start"
  >
    <slot name="body-start" />
  </tbody>
  <!-- Normal draggable body -->
  <VueDraggableNext
    v-if="!isVirtual() && rowReorderEnabled"
    v-bind="$attrs"
    v-model="draggableModel"
    :item-key="rowKey || 'id'"
    tag="tbody"
    :class="rowsEnter"
    handle="[data-test='o2-table-row-drag-handle']"
    :animation="200"
    ghost-class="table-drag-ghost"
    drag-class="table-drag-dragging"
    data-test="o2-table-body"
    @start="onDragStart"
    @end="onDragEnd"
  >
    <OTableBodyRow
      v-for="item in draggableModel"
      :key="item.id ?? draggableModel.indexOf(item)"
      :row="getRowForItem(item)"
      :table="table"
      :clickable="clickable"
      :selection-enabled="selectionEnabled"
      :selection-multiple="selectionMultiple"
      :is-row-selected="isRowSelectedFn?.(item)"
      :is-row-selectable="isRowSelectable"
      :expansion-enabled="expansionEnabled"
      :can-expand="getRowExpansionEnabled ? getRowExpansionEnabled(item) : true"
      :is-expanded="isExpandedFn?.(item)"
      :highlight-text="highlightText"
      :should-highlight-column="shouldHighlightColumn"
      :get-highlighted-html="getHighlightedHtml"
      :wrap="wrap"
      :dense="dense"
      :compact="compact"
      :bordered="bordered"
      :striped="striped"
      :row-class-fn="rowClass"
      :is-active="isActiveRow(getRowForItem(item))"
      :row-style-fn="rowStyleFn"
      :status-bar-color="getStatusBarColor?.(item)"
      :enable-cell-copy="enableCellCopy"
      :get-cell-style="getCellStyle"
      :get-pivot-merge="getPivotMerge"
      :enable-row-reorder="true"
      :row-draggable="isRowDraggable(item)"
      @toggle-selection="emit('toggle-selection', $event)"
      @toggle-expansion="emit('toggle-expansion', $event)"
      @row-click="(row: any, evt: MouseEvent) => emit('row-click', row, evt)"
      @row-dblclick="(row: any, evt: MouseEvent) => emit('row-dblclick', row, evt)"
      @row-auxclick="(row: any, evt: MouseEvent) => emit('row-auxclick', row, evt)"
      @row-mouseenter="(row: any, evt: MouseEvent | FocusEvent) => emit('row-mouseenter', row, evt)"
      @row-mouseleave="(row: any) => emit('row-mouseleave', row)"
      @cell-click="emit('cell-click', $event)"
      @cell-contextmenu="emit('cell-contextmenu', $event)"
    >
      <!-- Pass through named cell slots from parent -->
      <template v-for="(_, slotName) in slots" :key="slotName" #[slotName]="slotProps">
        <slot :name="slotName" v-bind="slotProps" />
      </template>
      <template v-if="slots.expansion" #expansion="expSlotProps">
        <slot name="expansion" v-bind="expSlotProps" />
      </template>
    </OTableBodyRow>
  </VueDraggableNext>

  <!-- Normal (non-virtual, non-draggable) body. One loop over heading-or-row
       items, so sectioned and unsectioned bodies share the row markup. -->
  <tbody v-else-if="!isVirtual()" v-bind="$attrs" :class="rowsEnter" data-test="o2-table-body">
    <slot name="body-start" />
    <template v-for="item in plainBodyItems" :key="item.itemKey">
      <!-- Spans every visible column: a heading is about the run below it, not
         about one column. -->
      <tr
        v-if="item.kind === 'heading'"
        :data-test="`o2-table-section-${item.sectionKey}`"
        class="bg-surface-panel"
      >
        <td :colspan="headingColspan" :class="bordered ? 'border-table-row-divider border-b' : ''">
          <slot name="group-header" :section-key="item.sectionKey" :rows="item.rows" />
        </td>
      </tr>

      <OTableBodyRow
        v-else-if="item.kind === 'row'"
        :row="item.row"
        :table="table"
        :clickable="clickable"
        :selection-enabled="selectionEnabled"
        :selection-multiple="selectionMultiple"
        :is-row-selected="isRowSelectedFn?.(item.row.original)"
        :is-row-selectable="isRowSelectable"
        :expansion-enabled="expansionEnabled"
        :can-expand="getRowExpansionEnabled ? getRowExpansionEnabled(item.row.original) : true"
        :is-expanded="isExpandedFn?.(item.row.original)"
        :highlight-text="highlightText"
        :should-highlight-column="shouldHighlightColumn"
        :get-highlighted-html="getHighlightedHtml"
        :wrap="wrap"
        :dense="dense"
        :compact="compact"
        :bordered="bordered"
        :striped="striped"
        :row-class-fn="rowClass"
        :is-active="isActiveRow(item.row)"
        :row-style-fn="rowStyleFn"
        :status-bar-color="getStatusBarColor?.(item.row.original)"
        :enable-cell-copy="enableCellCopy"
        :get-cell-style="getCellStyle"
        :get-pivot-merge="getPivotMerge"
        :enable-row-reorder="props.enableRowReorder"
        :row-draggable="false"
        @toggle-selection="emit('toggle-selection', $event)"
        @toggle-expansion="emit('toggle-expansion', $event)"
        @row-click="(row: any, evt: MouseEvent) => emit('row-click', row, evt)"
        @row-dblclick="(row: any, evt: MouseEvent) => emit('row-dblclick', row, evt)"
        @row-auxclick="(row: any, evt: MouseEvent) => emit('row-auxclick', row, evt)"
        @row-mouseenter="
          (row: any, evt: MouseEvent | FocusEvent) => emit('row-mouseenter', row, evt)
        "
        @row-mouseleave="(row: any) => emit('row-mouseleave', row)"
        @cell-click="emit('cell-click', $event)"
        @cell-contextmenu="emit('cell-contextmenu', $event)"
      >
        <!-- Pass through named cell slots from parent -->
        <template v-for="(_, slotName) in slots" :key="slotName" #[slotName]="slotProps">
          <slot :name="slotName" v-bind="slotProps" />
        </template>
        <template v-if="slots.expansion" #expansion="expSlotProps">
          <slot name="expansion" v-bind="expSlotProps" />
        </template>
      </OTableBodyRow>
    </template>
    <slot name="body-end" />
  </tbody>

  <!-- Virtual scroll body: rows stay in flow; top/bottom spacer rows
       reserve the offset above first and below last visible row so cells
       inherit the parent table's column layout (same as non-virtual). -->
  <tbody v-else v-bind="$attrs" :class="rowsEnter" data-test="o2-table-body">
    <slot name="body-start" />
    <tr v-if="virtualRows && virtualRows.length && virtualRows[0].start > 0" aria-hidden="true">
      <td
        :style="{ height: `${virtualRows[0].start + (baseOffset ?? 0)}px`, padding: 0, border: 0 }"
      />
    </tr>

    <OTableBodyRow
      v-for="virtualRow in virtualRows"
      :key="getVirtualRowKey(virtualRow)"
      :row="getRowForIndex(virtualRow.index)"
      :measure-el="measureElement"
      :measure-row-element="measureRowElement"
      :dynamic-row-height="dynamicRowHeight"
      :virtual-index="virtualRow.index"
      :table="table"
      :clickable="clickable"
      :selection-enabled="selectionEnabled"
      :selection-multiple="selectionMultiple"
      :is-row-selected="isRowSelectedFn?.(getRowForIndex(virtualRow.index)?.original)"
      :is-row-selectable="isRowSelectable"
      :expansion-enabled="expansionEnabled"
      :can-expand="
        getRowExpansionEnabled
          ? getRowExpansionEnabled(getRowForIndex(virtualRow.index)?.original)
          : true
      "
      :is-expanded="isExpandedFn?.(getRowForIndex(virtualRow.index)?.original)"
      :highlight-text="highlightText"
      :should-highlight-column="shouldHighlightColumn"
      :get-highlighted-html="getHighlightedHtml"
      :wrap="wrap"
      :dense="dense"
      :compact="compact"
      :bordered="bordered"
      :striped="striped"
      :row-class-fn="rowClass"
      :is-active="isActiveRow(getRowForIndex(virtualRow.index))"
      :status-bar-color="getStatusBarColor?.(getRowForIndex(virtualRow.index)?.original)"
      :enable-cell-copy="enableCellCopy"
      :get-cell-style="getCellStyle"
      :get-pivot-merge="getPivotMerge"
      :row-style-fn="rowStyleFn"
      @toggle-selection="emit('toggle-selection', $event)"
      @toggle-expansion="emit('toggle-expansion', $event)"
      @row-click="(row: any, evt: MouseEvent) => emit('row-click', row, evt)"
      @row-dblclick="(row: any, evt: MouseEvent) => emit('row-dblclick', row, evt)"
      @row-auxclick="(row: any, evt: MouseEvent) => emit('row-auxclick', row, evt)"
      @row-mouseenter="(row: any, evt: MouseEvent | FocusEvent) => emit('row-mouseenter', row, evt)"
      @row-mouseleave="(row: any) => emit('row-mouseleave', row)"
      @cell-click="emit('cell-click', $event)"
      @cell-contextmenu="emit('cell-contextmenu', $event)"
    >
      <template v-for="(_, slotName) in slots" :key="slotName" #[slotName]="slotProps">
        <slot :name="slotName" v-bind="slotProps" />
      </template>
      <template v-if="slots.expansion" #expansion="expSlotProps">
        <slot name="expansion" v-bind="expSlotProps" />
      </template>
    </OTableBodyRow>

    <tr v-if="virtualRows && virtualRows.length && totalSize" aria-hidden="true">
      <td
        :style="{
          height: `${Math.max(0, totalSize - (virtualRows[virtualRows.length - 1].start + virtualRows[virtualRows.length - 1].size))}px`,
          padding: 0,
          border: 0,
        }"
      />
    </tr>
    <slot name="body-end" />
  </tbody>
  <!-- Own tbody, after the v-if chain: inside the draggable body it would count as a model row. -->
  <tbody
    v-if="!isVirtual() && rowReorderEnabled && slots['body-end']"
    data-test="o2-table-body-end"
  >
    <slot name="body-end" />
  </tbody>
</template>
