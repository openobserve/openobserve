<!-- Copyright 2026 OpenObserve Inc. -->

<script setup lang="ts">
import type { Row, Table } from "@tanstack/vue-table";
import { computed, inject, ref, onBeforeUnmount, onMounted, useSlots, watch } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OTableBodyCell from "./OTableBodyCell.vue";
import OTableSelectCheckbox from "./OTableSelectCheckbox.vue";
import OTableExpandButton from "./OTableExpandButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { OTableTreeContextKey } from "../composables/useTableTree";
import { OTableFocusToolbarKey } from "../OTable.types";
import { TABLE_CHECKBOX_COL_SIZE as TABLE_CHECKBOX_COL_WIDTH } from "../OTable.types";

const props = defineProps<{
  row: Row<any>;
  table: Table<any>;
  clickable?: boolean;
  selectionEnabled?: boolean;
  selectionMultiple?: boolean;
  isRowSelected?: boolean;
  /** When provided, returning false for a row disables its selection checkbox
   *  (visual not-allowed cursor + ignored toggles). Used e.g. to block bulk
   *  selection of the root user in IAM. */
  isRowSelectable?: (row: any) => boolean;
  expansionEnabled?: boolean;
  canExpand?: boolean;
  isExpanded?: boolean;
  highlightText?: string;
  shouldHighlightColumn?: (columnId: string) => boolean;
  getHighlightedHtml?: (columnId: string, cellValue: any) => string | null;
  wrap?: boolean;
  dense?: boolean;
  compact?: boolean;
  bordered?: boolean;
  striped?: boolean;
  rowClassFn?: string | ((row: any) => string);
  isActive?: boolean;
  rowStyleFn?: (row: any) => Record<string, any>;
  /** Virtual scroll: callback for measuring row DOM element height */
  measureEl?: (el: HTMLElement | null) => void;
  /** Variable-height mode: the virtualizer's measureElement callback. When set,
   *  the row reports its real height and is re-measured on reflow. */
  measureRowElement?: (el: Element | null) => void;
  /** Variable-height mode flag. */
  dynamicRowHeight?: boolean;
  /** Virtual index of this row — written as `data-index` so the virtualizer can
   *  key the measurement in variable-height mode. */
  virtualIndex?: number;
  /** Status bar color — renders a 4px left border indicator per row */
  statusBarColor?: string;
  /** Enable hover-visible copy button on cells */
  enableCellCopy?: boolean;
  /** Per-cell inline style function */
  getCellStyle?: (params: { columnId: string; row: any; value: any }) => Record<string, any>;
  /** Pivot row-field cell merge. */
  getPivotMerge?: (
    row: any,
    columnId: string,
  ) => { hideContent: boolean; hideBorder: boolean } | null;
  /** When true, renders a drag handle grip icon as the first cell. */
  enableRowReorder?: boolean;
  /** Per-row predicate: when false, the drag handle is hidden for this row. */
  rowDraggable?: boolean;
}>();

const { t } = useI18nTyped();
const selectLabel = computed(() => {
  const index = props.row.index + 1;
  const named = props.row
    .getVisibleCells()
    .map((cell) => cell.getValue())
    .find((value: unknown): value is string => typeof value === "string" && !!value.trim());
  // The position keeps the label unique, since many rows can share the same title.
  if (!named) return t("components.table.selectRowAt", { index });
  return t("components.table.selectRowAtNamed", { index, name: raw(named.slice(0, 80)) });
});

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
}>();

const slots = useSlots();

const rowRef = ref<HTMLElement | null>(null);

// Keeps rowRef in sync and, in variable-height mode, hands the element to the
// virtualizer so its real height is measured.
function setRowRef(el: any) {
  rowRef.value = (el as HTMLElement) ?? null;
  if (props.dynamicRowHeight && props.measureRowElement && el) {
    props.measureRowElement(el);
  }
}

onMounted(() => {
  if (props.measureEl && rowRef.value) {
    props.measureEl(rowRef.value);
  }
});

// The virtualizer observes only the data row, so the detail row's mount, unmount and reflow re-measure it.
const expansionRowRef = ref<HTMLElement | null>(null);
let expansionObserver: ResizeObserver | null = null;
watch(
  expansionRowRef,
  (el) => {
    expansionObserver?.disconnect();
    expansionObserver = null;
    if (!props.dynamicRowHeight || !props.measureRowElement || !rowRef.value) return;
    if (!el || typeof ResizeObserver === "undefined") {
      props.measureRowElement(rowRef.value);
      return;
    }
    expansionObserver = new ResizeObserver(() => {
      if (rowRef.value) props.measureRowElement?.(rowRef.value);
    });
    expansionObserver.observe(el);
  },
  { flush: "post" },
);
onBeforeUnmount(() => expansionObserver?.disconnect());

// `!bg-x` or `bg-x!`, behind any variants such as `hover:` or `dark:`.
const IMPORTANT_BG = /^(?:\S+:)?(?:!bg-\S+|bg-\S+!)$/;

const rowClass = computed(() => {
  const classes =
    typeof props.rowClassFn === "function"
      ? props.rowClassFn(props.row.original)
      : props.rowClassFn;
  if (!classes) return "";
  if (!props.isRowSelected && !props.isActive) return classes;
  // An important wash would outrank the selected background and hide the selection.
  return classes
    .split(/\s+/)
    .filter((token) => !IMPORTANT_BG.test(token))
    .join(" ");
});

const rowStyle = computed(() => {
  return props.rowStyleFn?.(props.row.original) ?? {};
});

const isStriped = computed(() => {
  return props.striped && props.row.index % 2 === 1;
});

// A row with no detected level gets "transparent", which paints no spine.
const hasVisibleSpine = computed(
  () => !!props.statusBarColor && props.statusBarColor !== "transparent",
);

const hasExpansionSlot = computed(() => !!slots.expansion);

// ── Tree mode ────────────────────────────────────────────────────
const treeCtx = inject(OTableTreeContextKey, null);
const focusToolbarCtx = inject(OTableFocusToolbarKey, null);
const leftGutter = inject<{ value: number } | null>("o2TableLeftGutter", null);
const hasLeftGutter = computed(() => (leftGutter?.value ?? 0) > 0);

// A sticky cell paints its own opaque background over the row's, so it repeats every row state.
const gutterBgClass = computed(() => {
  if (props.isRowSelected || props.isActive) return "bg-table-row-selected-bg";
  return [
    isStriped.value ? "bg-table-row-striped-bg" : "bg-table-cell-bg",
    "group-hover/row:bg-table-row-hover-bg",
    props.clickable ? "group-focus-visible/row:bg-table-row-hover-bg" : "",
  ];
});
const treeMeta = computed(() => {
  if (!treeCtx?.value?.enabled) return null;
  return treeCtx.value.getMeta(props.row.original);
});
const isTreeParent = computed(() => !!treeMeta.value?.isParent);
const isTreeExpanded = computed(() => !!treeMeta.value?.isExpanded);
const showTreeWarning = computed(
  () =>
    treeCtx?.value?.enabled &&
    isTreeParent.value &&
    isTreeExpanded.value &&
    treeCtx.value.hasWarning(props.row.original) &&
    !!slots["tree-warning"],
);

/**
 * Horizontal offset (px) of the tree-column chevron from the row's left edge.
 * Used to align the warning row's content + connector line under the chevron.
 */
const treeConnectorX = computed(() => {
  const expansionWidth = props.expansionEnabled ? 32 : 0; // w-8
  const selectionWidth = props.selectionEnabled ? TABLE_CHECKBOX_COL_WIDTH : 0;
  const dragWidth = props.enableRowReorder ? 16 : 0; // w-4
  const cellPaddingLeft = 8; // px-2
  const halfChevron = 9; // 18px / 2
  const parentDepth = treeMeta.value?.depth ?? 0;
  return (
    expansionWidth + selectionWidth + dragWidth + cellPaddingLeft + parentDepth * 16 + halfChevron
  );
});

function onClick(event: MouseEvent) {
  const target = event.target as HTMLElement | null;
  if (target?.closest("button, a, input, select, textarea, label, [role='button']")) {
    return;
  }
  emit("row-click", props.row.original, event);
}

// Clicks on the checkbox itself are stopped by OCheckbox, so this only sees misses on the cell padding.
function onSelectCellClick() {
  if (props.isRowSelectable && !props.isRowSelectable(props.row.original)) return;
  emit("toggle-selection", props.row.original);
}

function onAuxclick(event: MouseEvent) {
  if (event.button !== 1) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest("button, a, input, select, textarea, label, [role='button']")) return;
  emit("row-auxclick", props.row.original, event);
}

function onDblclick(event: MouseEvent) {
  emit("row-dblclick", props.row.original, event);
}

// Row hover/focus keyboard shortcuts (↑/↓, Enter, action keys) are handled by a
// SINGLE delegated listener at the table level (useTableRowShortcuts in
// OTable.vue) instead of one window listener per row. Rows only need to stay
// hoverable/focusable — the CSS + tabindex on the <tr> below — and surface their
// hover events for parents that listen.
function onRowMouseenter(e: MouseEvent) {
  emit("row-mouseenter", props.row.original, e);
}
function onRowMouseleave() {
  emit("row-mouseleave", props.row.original);
}

// Focus moving between controls of the same row neither enters nor leaves it.
const focusStaysInRow = (e: FocusEvent) =>
  (e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null);
function onRowFocusin(e: FocusEvent) {
  if (!focusStaysInRow(e)) emit("row-mouseenter", props.row.original, e);
}
function onRowFocusout(e: FocusEvent) {
  if (!focusStaysInRow(e)) onRowMouseleave();
}

function displayPosition(): number | undefined {
  return focusToolbarCtx?.positionOf(props.row.id) ?? props.virtualIndex;
}
</script>

<template>
  <tr
    :ref="setRowRef"
    :data-test="`o2-table-row-${row.index}`"
    :data-index="dynamicRowHeight ? virtualIndex : undefined"
    :data-active-row="isActive ? 'true' : undefined"
    :aria-current="isActive ? 'true' : undefined"
    :tabindex="clickable ? 0 : undefined"
    :class="[
      'group/row',
      clickable ? 'cursor-pointer' : '',
      isRowSelected || isActive
        ? 'bg-table-row-selected-bg [--color-text-secondary:var(--color-table-row-text-secondary-tinted)]'
        : 'hover:bg-table-row-hover-bg hover:[--color-text-secondary:var(--color-table-row-text-secondary-tinted)]',
      clickable
        ? 'focus-visible:outline-focus-ring-accent outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid'
        : '',
      clickable && !isRowSelected && !isActive
        ? 'focus-visible:bg-table-row-hover-bg focus-visible:[--color-text-secondary:var(--color-table-row-text-secondary-tinted)]'
        : '',
      isActive ? 'ring-focus-ring-accent ring-2 ring-inset' : '',
      isRowSelected && !isActive && hasVisibleSpine ? 'ring-accent ring-1 ring-inset' : '',
      (isRowSelected || isActive) && !hasVisibleSpine ? 'o2-table-row-selected-bar' : '',
      !isRowSelected && !isActive && isStriped ? 'bg-table-row-striped-bg' : '',
      statusBarColor ? 'o2-table-row-with-status' : '',
      rowClass,
    ]"
    :style="{
      height: 'var(--table-row-height, 2.25rem)',
      ...(statusBarColor ? { '--row-status-color': statusBarColor } : {}),
      ...rowStyle,
    }"
    :data-status-bar="statusBarColor ? 'true' : undefined"
    @click="onClick"
    @dblclick="onDblclick"
    @auxclick="onAuxclick"
    @mouseenter="onRowMouseenter"
    @mouseleave="onRowMouseleave"
    @focusin="onRowFocusin"
    @focusout="onRowFocusout"
  >
    <!-- Expand button cell -->
    <td
      v-if="expansionEnabled"
      :class="[
        'w-6 max-w-6 min-w-6 px-0 text-center align-middle',
        bordered ? 'border-table-row-divider border-b' : '',
        hasLeftGutter ? ['z-1', gutterBgClass] : '',
      ]"
      :style="hasLeftGutter ? { position: 'sticky', left: '0' } : undefined"
      data-test="o2-table-expand-cell"
    >
      <OTableExpandButton
        v-if="canExpand !== false"
        :expanded="isExpanded ?? false"
        :row-id="String(row.index)"
        @toggle="emit('toggle-expansion', row.original)"
      />
    </td>

    <!-- Selection checkbox cell -->
    <td
      v-if="selectionEnabled"
      :class="[
        'text-left align-middle',
        bordered ? 'border-table-row-divider border-b' : '',
        isRowSelectable && !isRowSelectable(row.original) ? 'cursor-not-allowed' : 'cursor-pointer',
      ]"
      :style="{
        width: TABLE_CHECKBOX_COL_WIDTH + 'px',
        minWidth: TABLE_CHECKBOX_COL_WIDTH + 'px',
        maxWidth: TABLE_CHECKBOX_COL_WIDTH + 'px',
        paddingLeft: 'var(--spacing-table-edge)',
      }"
      data-test="o2-table-select-cell"
      @click.stop="onSelectCellClick"
    >
      <div class="flex items-center justify-start">
        <OTableSelectCheckbox
          :model-value="isRowSelected ?? false"
          :row-id="String(row.index)"
          v-bind="focusToolbarCtx?.enabled.value ? { position: displayPosition() } : {}"
          :label="selectLabel"
          :disabled="isRowSelectable ? !isRowSelectable(row.original) : false"
          @update:model-value="emit('toggle-selection', row.original)"
        />
      </div>
    </td>

    <!-- Drag handle cell -->
    <td
      v-if="enableRowReorder"
      :class="[
        'w-4 min-w-4 px-0 text-center align-middle',
        bordered ? 'border-table-row-divider border-b' : '',
      ]"
      class="o2-table-drag-handle"
      data-test="o2-table-row-drag-handle"
    >
      <OIcon
        name="drag-indicator"
        size="xs"
        :class="[rowDraggable === false ? 'invisible' : '']"
        class="text-text-secondary cursor-grab transition-opacity"
      />
    </td>

    <!-- Data cells -->
    <OTableBodyCell
      v-for="cell in row.getVisibleCells()"
      :key="cell.id"
      :cell="cell"
      :row="row"
      :row-selected="isRowSelected"
      :row-active="isActive"
      :row-striped="isStriped"
      :row-focusable="clickable"
      :highlight-text="highlightText"
      :should-highlight="shouldHighlightColumn?.(cell.column.id) ?? false"
      :get-highlighted-html="getHighlightedHtml"
      :wrap="wrap"
      :dense="dense"
      :compact="compact"
      :bordered="bordered"
      :enable-cell-copy="enableCellCopy"
      :get-cell-style="getCellStyle"
      :pivot-merge="getPivotMerge ? getPivotMerge(row.original, cell.column.id) : null"
      @cell-click="emit('cell-click', $event)"
      @cell-contextmenu="emit('cell-contextmenu', $event)"
    >
      <template v-if="slots[`cell-${cell.column.id}`]" #default>
        <slot
          :name="`cell-${cell.column.id}`"
          :row="row.original"
          :value="cell.getValue()"
          :column="cell.column.columnDef"
          :index="row.index"
        />
      </template>
      <!-- Per-cell hover-action overlay — forwarded to every cell -->
      <template v-if="slots['cell-hover-actions']" #cell-hover-actions="caProps">
        <slot name="cell-hover-actions" v-bind="caProps" />
      </template>
      <!-- Inline actions beside the copy button — forwarded to every cell -->
      <template v-if="slots['copy-actions']" #copy-actions="ccaProps">
        <slot name="copy-actions" v-bind="ccaProps" />
      </template>
    </OTableBodyCell>
  </tr>

  <!-- Tree-mode warning row (rendered between parent and its children) -->
  <tr
    v-if="showTreeWarning"
    :data-test="`o2-table-tree-warning-${row.index}`"
    class="bg-warning-surface"
  >
    <td
      :colspan="
        row.getVisibleCells().length +
        (expansionEnabled ? 1 : 0) +
        (selectionEnabled ? 1 : 0) +
        (enableRowReorder ? 1 : 0)
      "
      :class="[
        'o2-table-tree-warning-cell relative',
        bordered ? 'border-table-row-divider border-b' : '',
      ]"
      :style="{ '--tree-connector-x': treeConnectorX + 'px' }"
    >
      <div class="relative z-1 flex items-center justify-center">
        <slot name="tree-warning" :row="row.original" />
      </div>
    </td>
  </tr>

  <!-- Expanded row content -->
  <tr
    v-if="hasExpansionSlot && isExpanded"
    ref="expansionRowRef"
    data-row-expansion
    :data-test="`o2-table-expanded-row-${row.index}`"
    class="bg-table-row-expanded-bg"
  >
    <td
      :colspan="
        row.getVisibleCells().length +
        (expansionEnabled ? 1 : 0) +
        (selectionEnabled ? 1 : 0) +
        (enableRowReorder ? 1 : 0)
      "
      :class="bordered ? 'border-table-row-divider border-b' : ''"
    >
      <slot name="expansion" :row="row.original" />
    </td>
  </tr>
</template>

<style scoped>
/* keep(complex-state): per-row status spine on the row's first cell (an extra
   <td> would add a phantom column and misalign cells under table-fixed). Drawn
   as a stacked ::before rather than an inset box-shadow so the expand button,
   which overflows the spine and paints a hover background, can't cover it.
   pointer-events:none keeps it click-through. */
.o2-table-row-with-status > td:first-child {
  position: relative;
  /* Inset the content past the 0.25rem status spine so the expand chevron isn't
     jammed against the coloured left border. */
  padding-left: 0.5rem;
}
.o2-table-row-with-status > td:first-child::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 0.25rem;
  background: var(--row-status-color, transparent);
  z-index: 2;
  pointer-events: none;
}

/* keep(complex-state): selection bar on a row without a status spine, drawn like the spine so a pinned or expand cell cannot cover it */
.o2-table-row-selected-bar > td:first-child {
  position: relative;
}
.o2-table-row-selected-bar > td:first-child::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 0.125rem;
  background: var(--color-accent);
  z-index: 2;
  pointer-events: none;
}

/* keep(generated-content): continuation of the tree connector vertical line
   through the warning row, drawn as an ::after off the inline connector-x var. */
.o2-table-tree-warning-cell::after {
  content: "";
  position: absolute;
  left: var(--tree-connector-x, 0);
  top: 0;
  bottom: 0;
  width: 0.09375rem;
  background-color: var(--color-theme-accent);
  opacity: 0.55;
  z-index: 0;
}
</style>
