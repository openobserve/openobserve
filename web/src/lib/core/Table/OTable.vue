<!-- Copyright 2026 OpenObserve Inc. -->

<script setup lang="ts" generic="TData extends Record<string, any>">
import {
  computed,
  getCurrentInstance,
  inject,
  nextTick,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  provide,
  readonly,
  ref,
  shallowRef,
  useAttrs,
  watch,
  watchEffect,
} from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { useFeatureNames } from "@/composables/useFeatureLock";
import { useTableColumnPersistence } from "./composables/useTableColumnPersistence";
import OTableColumnToggle from "./sub-components/OTableColumnToggle.vue";
import { FlexRender, type Row } from "@tanstack/vue-table";
import {
  TOOLTIP_OFF_ATTR,
  TOOLTIP_TRIGGER_ATTR,
  TOOLTIP_TRIGGER_OVERFLOW,
  type TooltipSide,
} from "@/lib/overlay/Tooltip/OTooltip.types";
import { isElementTruncated, readElementText } from "@/lib/overlay/Tooltip/useIsTruncated";
import {
  TABLE_CHECKBOX_COL_SIZE,
  TABLE_CELL_CLIP_ATTR,
  OTableCellActionsKey,
  OTableFocusToolbarKey,
  OTableOverflowTooltipKey,
  OTableStaleKey,
  ROW_RAIL_TONE_CLASS,
  ROW_TONE_CLASS,
  type OTableProps,
  type OTableEmits,
  type OTableSlots,
  type OTableColumnDef,
  type OTableSection,
  type OTableOverflowTooltipState,
} from "./OTable.types";

import { useTableCore } from "./composables/useTableCore";
import useBreakpoint from "@/composables/useBreakpoint";
import { useTablePagination } from "./composables/useTablePagination";
import { useTableSorting } from "./composables/useTableSorting";
import { useTableSelection } from "./composables/useTableSelection";
import { useTableExpansion } from "./composables/useTableExpansion";
import {
  useTableTree,
  OTableTreeContextKey,
  type OTableTreeRowMeta,
} from "./composables/useTableTree";
import { useTableHighlight } from "./composables/useTableHighlight";
import { useTableColumnManagement } from "./composables/useTableColumnManagement";
import { useTableVirtualization } from "./composables/useTableVirtualization";
import { useTableKeyboard } from "./composables/useTableKeyboard";
import { useTableRowShortcuts } from "./composables/useTableRowShortcuts";

import OTableHeader from "./sub-components/OTableHeader.vue";
import OTableBody from "./sub-components/OTableBody.vue";
import OTablePagination from "./sub-components/OTablePagination.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTableEmpty from "./sub-components/OTableEmpty.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { TABLE_FORBIDDEN_STATE_KEY } from "./tableForbiddenState";
import OTableLoading from "./sub-components/OTableLoading.vue";
import OTableError from "./sub-components/OTableError.vue";
import OTableOverflowTooltip from "./sub-components/OTableOverflowTooltip.vue";
import OTableRowActions from "./sub-components/OTableRowActions.vue";
import ONameLinkCell from "./cells/ONameLinkCell.vue";
import { PIVOT_TABLE_TOTAL_COLUMN_WIDTH } from "@/utils/dashboard/constants";
import { injectContextMenuRootContext } from "reka-ui";
import { useDelayedFlag } from "@/composables/shared/useDelayedFlag";
import { LOADER_DELAY_MS, MIN_SKELETON_MS, STALE_DIM_DELAY_MS } from "@/lib/styles/motion";

const { t } = useI18nTyped();
const { featureNames } = useFeatureNames();
const props = withDefaults(defineProps<OTableProps<TData>>(), {
  pagination: "client",
  pageSize: 20,
  pageSizeOptions: () => [20, 50, 100, 250, 500],
  sorting: "client",
  sortClearable: true,
  sortDisabled: false,
  selection: "none",
  showSelectAll: true,
  expansion: "none",
  virtualScroll: false,
  virtualScrollItemSize: 48,
  enableColumnResize: false,
  enableColumnReorder: false,
  enableColumnPin: false,
  enableRowReorder: false,
  persistColumns: false,
  loading: false,
  dimOnRefetch: true,
  progressLine: true,
  streaming: false,
  error: null,
  dense: true,
  compact: false,
  bordered: true,
  // No outer box border on tables (design system): the app chrome already frames
  // content, and CRUD listing tables sit flush to the edges. Row dividers (the
  // `bordered` row-bottom hairlines) stay; only the surrounding border is gone.
  frame: false,
  toolbarBordered: true,
  paginationBordered: true,
  striped: false,
  stickyHeader: true,
  wrap: false,
  cellOverflowTooltip: true,
  rowKey: "id",
  rowHeight: undefined,
  showGlobalFilter: true,
  // no default here: a literal would ship untranslated. Resolved at render below.
  globalFilterPlaceholder: undefined,
  filterMode: "client",
  defaultColumns: true,
  totalCountExact: true,
  showHeader: true,
  fillHeight: true,
});

const emit = defineEmits<OTableEmits<TData>>();
const slots = defineSlots<OTableSlots<TData>>();

/**
 * `rowRailTone` / `rowTone` / `rowClass` folded into the ONE class function the
 * body already threads to every render path (plain, virtual, grouped). Both new
 * props resolve to token-backed utilities, so a call site never injects a colour
 * or reaches for `!important` to win against a row-state class.
 */
const resolvedRowClass = computed(() => {
  const { rowRailTone, rowTone, rowClass } = props;
  if (!rowRailTone && !rowTone) return rowClass;
  return (row: TData): string => {
    const parts: string[] = [];
    const rail = rowRailTone?.(row);
    if (rail) parts.push(ROW_RAIL_TONE_CLASS[rail]);
    const tone = rowTone?.(row);
    if (tone) parts.push(ROW_TONE_CLASS[tone]);
    const base = typeof rowClass === "function" ? rowClass(row) : rowClass;
    if (base) parts.push(base);
    return parts.join(" ");
  };
});

// < md columns scroll within the table rather than being crushed down to the name column.
const { isMobile: isMobileViewport } = useBreakpoint();
const touchRowPx = 44;
const coarseQuery =
  typeof window !== "undefined" ? (window.matchMedia?.("(pointer: coarse)") ?? null) : null;
const coarsePointer = ref(!!coarseQuery?.matches);
const onPointerChange = (e: MediaQueryListEvent) => (coarsePointer.value = e.matches);
coarseQuery?.addEventListener?.("change", onPointerChange);
onBeforeUnmount(() => coarseQuery?.removeEventListener?.("change", onPointerChange));
const touchRows = computed(
  () => !!props.focusToolbar && (isMobileViewport.value || coarsePointer.value),
);
const effectiveRowHeight = computed(() =>
  touchRows.value ? Math.max(props.rowHeight ?? touchRowPx, touchRowPx) : props.rowHeight,
);
const horizontalScrollOn = computed(() => !!props.horizontalScroll || isMobileViewport.value);

const showColumnToggle = computed(
  () =>
    !!props.persistColumns &&
    !!props.tableId &&
    props.columns.some((c) => c.hideable && !c.isAction),
);

// A row only gets the pointer cursor when it's actually interactive — i.e. the
// parent listens for @row-click / @row-dblclick, or row-click toggles expansion.
// Otherwise rows are display-only and keep the default cursor.
const instance = getCurrentInstance();
const isRowClickable = computed(() => {
  const listeners = instance?.vnode.props ?? {};
  const hasRowClick = !!(listeners.onRowClick || listeners.onRowDblclick);
  const expandOnClick =
    typeof props.expandOnRowClick === "function" ? true : !!props.expandOnRowClick;
  return hasRowClick || expandOnClick;
});

// Only forward cell-slot templates for columns whose cell slot the parent actually provides.
// If we forward an empty slot for every column, OTableBodyCell sees $slots.default as truthy
// and renders the (empty) slot instead of falling through to the plain-text {{ displayValue }}.
const cellSlotColumns = computed(() => props.columns.filter((col) => slots[`cell-${col.id}`]));

// A page's own cell slot wins over `rowActions` and `meta.link`, so a table can move one column at a time.
const rowActionsColumnId = computed<string | undefined>(() => {
  if (!props.rowActions) return undefined;
  const col = props.columns.find((c) => c.isAction === true || c.id === "actions");
  return col && !slots[`cell-${col.id}`] ? col.id : undefined;
});
const linkColumns = computed(() =>
  props.columns.filter((col) => col.meta?.link && !slots[`cell-${col.id}`]),
);
const attrs = useAttrs();
const nameLinkDataTest = computed(() => `${attrs["data-test"] ?? "o2-table"}-name-link`);
function linkCellText(col: OTableColumnDef<TData>, value: unknown, row: TData): unknown {
  return col.meta?.format ? col.meta.format(value, row) : value;
}

// ── Refs for virtual scroll & keyboard ──────────────────────────
const scrollContainerRef = ref<HTMLElement | null>(null);
const columnIds = computed(() => props.columns.map((c) => c.id));

// ── Skeleton row count strategy ─────────────────────────────────
// Easy to switch between strategies — change the `SKELETON_ROW_STRATEGY`
// constant below. Pending team discussion on which feels right.
//
//   "fixed"     → always show FIXED_SKELETON_ROWS rows (GitHub style).
//                 Predictable, doesn't over-promise on tall pageSizes.
//   "pageSize"  → match the table's pageSize (Stripe / Vercel style).
//                 Skeleton fills the page; can feel excessive when the
//                 real dataset turns out to be small.
const SKELETON_ROW_STRATEGY = "fixed" as "fixed" | "pageSize";
const FIXED_SKELETON_ROWS = 8;

const skeletonRowCount = computed(() => {
  if (props.skeletonRows && props.skeletonRows > 0) return props.skeletonRows;
  if (SKELETON_ROW_STRATEGY === "pageSize") {
    return props.pageSize ?? FIXED_SKELETON_ROWS;
  }
  return FIXED_SKELETON_ROWS;
});

// ── Skeleton timing and kept rows ───────────────────────────────
// A skeleton shows only past LOADER_DELAY_MS so fast loads never flash one, then holds MIN_SKELETON_MS so it never blinks.
const heldLoading = ref(false);
let skeletonShownAt = 0;
let releaseTimer: ReturnType<typeof setTimeout> | null = null;

const staleRows = shallowRef<readonly TData[] | null>(null);
// A consumer that rebuilds its tree mid-load drops the kept rows from the live tree, so their metadata is kept too.
const staleTreeMeta = shallowRef<Map<TData, OTableTreeRowMeta | null> | null>(null);
const staleDimmed = ref(false);
let settledRows: TData[] | null = null;
let settledTreeMeta: Map<TData, OTableTreeRowMeta | null> | null = null;
let staleDimTimer: ReturnType<typeof setTimeout> | null = null;

/** A load with no rows to keep: header only until the skeleton is due, never the empty state. */
const coldLoading = computed(() => heldLoading.value && !staleRows.value);
const skeletonDue = useDelayedFlag(coldLoading, LOADER_DELAY_MS);
watch(
  skeletonDue,
  (shown) => {
    if (shown) skeletonShownAt = Date.now();
  },
  { flush: "sync" },
);
/** A refetch over kept rows that the caller wants marked; live mode opts out with `dimOnRefetch`. */
const refetchBusy = computed(() => !!staleRows.value && props.dimOnRefetch);

function keepSettledRows(): void {
  if (props.skeletonOnRefetch || !settledRows?.length) return;
  // The very array the table already shows: same row objects for accessors, same identity so paging stays put.
  staleRows.value = settledRows;
  staleTreeMeta.value = settledTreeMeta;
  if (!props.dimOnRefetch) return;
  staleDimTimer = setTimeout(() => {
    staleDimmed.value = true;
    staleDimTimer = null;
  }, STALE_DIM_DELAY_MS);
}

function dropStaleRows(): void {
  if (staleDimTimer) {
    clearTimeout(staleDimTimer);
    staleDimTimer = null;
  }
  staleDimmed.value = false;
  staleRows.value = null;
  staleTreeMeta.value = null;
}

function releaseColdLoad(): void {
  if (!skeletonDue.value) {
    heldLoading.value = false;
    return;
  }
  const remaining = MIN_SKELETON_MS - (Date.now() - skeletonShownAt);
  if (remaining <= 0) {
    heldLoading.value = false;
    return;
  }
  releaseTimer = setTimeout(() => {
    heldLoading.value = false;
    releaseTimer = null;
  }, remaining);
}

watch(
  () => props.loading,
  (loading) => {
    if (loading) {
      if (releaseTimer) {
        clearTimeout(releaseTimer);
        releaseTimer = null;
      }
      if (!heldLoading.value) keepSettledRows();
      heldLoading.value = true;
    } else if (staleRows.value) {
      dropStaleRows();
      heldLoading.value = false;
    } else if (heldLoading.value) {
      releaseColdLoad();
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (releaseTimer) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }
  if (staleDimTimer) clearTimeout(staleDimTimer);
});

provide(OTableStaleKey, readonly(staleDimmed));

// The consumer's row menu acts on the row it opened on, so a slow refetch closes it.
const rowContextMenu = injectContextMenuRootContext(null);
watch(staleDimmed, (dimmed) => {
  if (dimmed && rowContextMenu?.open.value) rowContextMenu.onOpenChange(false);
});

// ── Internal global filter state (uncontrolled when no parent binds :global-filter) ──
const globalFilterLocal = ref(props.globalFilter ?? "");
watch(
  () => props.globalFilter,
  (val) => {
    globalFilterLocal.value = val ?? "";
  },
);

function handleGlobalFilterChange(value: string) {
  globalFilterLocal.value = value;
  emit("update:globalFilter", value);
  if (props.filterMode === "server") {
    emit("filter-change", { global: value });
  }
}

// ── Column persistence ──────────────────────────────────────────
const persistence = useTableColumnPersistence({
  tableId: props.tableId,
  enabled: props.persistColumns && !!props.tableId,
});

// Internal column visibility — merges the prop default with any persisted
// overrides. Managed as a ref so OTableColumnToggle can mutate it without
// requiring the parent to bind v-model:columnVisibility.
const internalColumnVisibility = ref<Record<string, boolean>>({
  ...(props.columnVisibility ?? {}),
  ...(persistence.loadColumnVisibility() ?? {}),
});

// Keep in sync when the parent's prop changes (e.g. programmatic reset)
watch(
  () => props.columnVisibility,
  (val) => {
    if (!val) return;
    internalColumnVisibility.value = {
      ...val,
      ...(persistence.isActive ? (persistence.loadColumnVisibility() ?? {}) : {}),
    };
  },
);

function handleColumnVisibilityChange(visibility: Record<string, boolean>): void {
  internalColumnVisibility.value = visibility;
  persistence.saveColumnVisibility(visibility);
  emit("column-visibility-change", visibility);
}

// ── Tree mode ───────────────────────────────────────────────────
const tree = useTableTree<TData>(
  {
    get tree() {
      return props.tree;
    },
    get data() {
      return props.data;
    },
    get expandedIds() {
      return props.expandedIds;
    },
    rowKey: props.rowKey,
    getChildren: props.getChildren,
    getRowWarning: props.getRowWarning,
    treeColumnId: props.treeColumnId,
    get columns() {
      return props.columns;
    },
  },
  emit as any,
);

// Provide the computed (a reactive ref). Consumers `inject` and read `.value`.
const treeContext = computed(() => {
  const context = tree.context.value;
  const kept = staleTreeMeta.value;
  return kept
    ? { ...context, getMeta: (row: TData) => kept.get(row) ?? context.getMeta(row) }
    : context;
});
provide(OTableTreeContextKey, treeContext);

// Expose horizontalScroll to descendant cells without prop-drilling.
provide(
  "o2TableHorizontalScroll",
  computed(() => !!props.horizontalScroll),
);

// Expose stickyColTotals so pivot total-column cells pin in step with the header.
provide(
  "o2TableStickyColTotals",
  computed(() => !!props.stickyColTotals),
);

// ── Cell hover-actions ──────────────────────────────────────────
// Only one cell is active at a time, so consumers can mount heavy action menus lazily.
const hoveredCellKey = ref<string | null>(null);
// Hover actions act on the row under them, so they wait for fresh rows and come back for the cell still hovered.
const activeCellKey = computed(() => (staleDimmed.value ? null : hoveredCellKey.value));
let cellActionTimer: ReturnType<typeof setTimeout> | null = null;
let cellOpenTimer: ReturnType<typeof setTimeout> | null = null;
let pendingCellKey: string | null = null;
// The cell a scroll stopped from opening; the pointer's next move over it may try again.
let scrolledPastCellKey: string | null = null;
function onPendingScroll(event: Event): void {
  const el = props.scrollEl ?? scrollContainerRef.value;
  const target = event.target;
  // Only a scroll that moves this table's rows slides cells under the pointer; contains() includes el itself.
  if (target !== window && !(el && target instanceof Node && target.contains(el))) return;
  scrolledPastCellKey = pendingCellKey;
  cancelPendingCell();
}
function cancelPendingCell(): void {
  window.removeEventListener("scroll", onPendingScroll, true);
  pendingCellKey = null;
  if (cellOpenTimer) clearTimeout(cellOpenTimer);
  cellOpenTimer = null;
}
// A scroll slides cells under a still pointer, so only a pointer resting on a cell opens its bar.
function hoverCell(key: string): void {
  if (key === hoveredCellKey.value) return setActiveCell(key);
  if (key === pendingCellKey) return;
  cancelPendingCell();
  scrolledPastCellKey = null;
  pendingCellKey = key;
  window.addEventListener("scroll", onPendingScroll, { capture: true, passive: true });
  cellOpenTimer = setTimeout(() => setActiveCell(key), 150);
}
function resumeHoverCell(key: string): void {
  if (key === scrolledPastCellKey) hoverCell(key);
}
function setActiveCell(key: string | null): void {
  if (key !== null) scrolledPastCellKey = null;
  cancelPendingCell();
  if (cellActionTimer) {
    clearTimeout(cellActionTimer);
    cellActionTimer = null;
  }
  if (key === null) {
    // Delay the clear so moving the pointer INTO the overlay doesn't flicker it away.
    cellActionTimer = setTimeout(() => {
      hoveredCellKey.value = null;
      cellActionTimer = null;
    }, 120);
  } else {
    hoveredCellKey.value = key;
  }
}
onBeforeUnmount(() => {
  cancelPendingCell();
  if (cellActionTimer) clearTimeout(cellActionTimer);
});
// A kept-alive page left mid-rest must not open the bar on return, when the pointer is elsewhere.
onDeactivated(() => {
  cancelPendingCell();
  scrolledPastCellKey = null;
});
const focusFallback = ref<string | null>(null);
let focusRefreshQueued = false;
function focusCtxRefresh(table: Element | null): void {
  if (focusRefreshQueued) return;
  focusRefreshQueued = true;
  // Rows mount and unmount in batches under virtual scroll; one read per batch is enough.
  queueMicrotask(() => {
    focusRefreshQueued = false;
    const first = table?.querySelector<HTMLElement>("tbody td[data-o2-row-first]");
    focusFallback.value = first?.dataset.o2CellId ?? null;
  });
}
provide(OTableFocusToolbarKey, {
  enabled: computed(() => !!props.focusToolbar && !!slots["cell-hover-actions"]),
  current: ref<string | null>(null),
  fallback: focusFallback,
  refresh: focusCtxRefresh,
  positionOf: (rowId: string) => rowPositions.value.get(rowId),
});
provide(OTableCellActionsKey, {
  activeCellKey,
  setActiveCell,
  hoverCell,
  resumeHoverCell,
  scrollEl: () => props.scrollEl ?? scrollContainerRef.value,
  enabled: computed(() => !!slots["cell-hover-actions"]),
  inRow: computed(() => !!props.cellActionsInRow),
});

// ── Cut-off cell tooltip ────────────────────────────────────────
// One tooltip for the whole table, measured only on hover, so cells carry no per-cell cost.
const OVERFLOW_TOOLTIP_DELAY_MS = 700;
const OWN_TOOLTIP_SELECTOR = `[${TOOLTIP_TRIGGER_ATTR}], [title]:not([title=""])`;
const TOOLTIP_OFF_SELECTOR = `[${TOOLTIP_OFF_ATTR}]`;
const overflowAnchor = shallowRef<HTMLElement | null>(null);
const overflowText = ref("");
const overflowSide = ref<TooltipSide>("top");
let overflowTimer: ReturnType<typeof setTimeout> | null = null;

function hideCellOverflow(): void {
  if (overflowTimer) {
    clearTimeout(overflowTimer);
    overflowTimer = null;
  }
  overflowAnchor.value = null;
}
// An overflow-only tooltip only shows while its own element is cut; any other owner always shows.
function ownTooltipShows(el: Element): boolean {
  return (
    el.getAttribute(TOOLTIP_TRIGGER_ATTR) !== TOOLTIP_TRIGGER_OVERFLOW || isElementTruncated(el)
  );
}
// A cell that already shows its own tooltip keeps it (never two bubbles), and one marked off never gets one.
function hasOwnTooltip(target: HTMLElement, cell: HTMLElement): boolean {
  const off = target.closest(TOOLTIP_OFF_SELECTOR);
  if ((off && cell.contains(off)) || target.querySelector(TOOLTIP_OFF_SELECTOR)) return true;
  for (let el: Element | null = target; el && cell.contains(el); el = el.parentElement) {
    if (el.matches(OWN_TOOLTIP_SELECTOR) && ownTooltipShows(el)) return true;
  }
  // A text-less owner inside the cell (an icon button's "Copy") describes itself, not the cut text.
  return [...target.querySelectorAll(OWN_TOOLTIP_SELECTOR)].some(
    (el) => (el.textContent ?? "").trim() !== "" && ownTooltipShows(el),
  );
}
function showCellOverflow(cell: HTMLElement, toolbarSide?: () => TooltipSide | null): void {
  overflowTimer = null;
  if (!cell.isConnected) return;
  const candidates = [cell, ...cell.querySelectorAll<HTMLElement>(`[${TABLE_CELL_CLIP_ATTR}]`)];
  const target = candidates.find((el) => isElementTruncated(el));
  if (!target || hasOwnTooltip(target, cell)) return;
  const text = readElementText(target);
  if (!text) return;
  overflowText.value = text;
  overflowSide.value = toolbarSide?.() === "top" ? "bottom" : "top";
  overflowAnchor.value = target;
}
function enterCell(cell: HTMLElement, toolbarSide?: () => TooltipSide | null): void {
  hideCellOverflow();
  if (!props.cellOverflowTooltip) return;
  overflowTimer = setTimeout(() => showCellOverflow(cell, toolbarSide), OVERFLOW_TOOLTIP_DELAY_MS);
}
function onOverflowTooltipOpenChange(open: boolean): void {
  if (!open) hideCellOverflow();
}
// Handed over as one fixed object: only the tooltip component reads the refs, so opening it never re-renders the table.
const overflowTooltip: OTableOverflowTooltipState = {
  anchor: overflowAnchor,
  text: overflowText,
  side: overflowSide,
  onOpenChange: onOverflowTooltipOpenChange,
};
watch(
  () => props.cellOverflowTooltip,
  (on) => {
    if (!on) hideCellOverflow();
  },
);
onBeforeUnmount(hideCellOverflow);
provide(OTableOverflowTooltipKey, { enter: enterCell, leave: hideCellOverflow });

// TanStack memoises the core row model on the DATA ARRAY'S IDENTITY. Callers
// that stream results mutate their array in place (logs pushes each partition's
// hits onto `queryResults.hits`), so the identity never changes, the memo never
// re-runs, and the table stays frozen at however many rows existed when it last
// built — 0 if the first partition hadn't landed yet. Copying here gives every
// content change a fresh identity; the `slice()` also iterates the source, so a
// reactive array's in-place mutation invalidates this computed.
const tableData = computed<TData[]>(() => {
  const source = tree.enabled.value ? tree.flatRows.value : props.data;
  return source ? source.slice() : [];
});

watch(
  [tableData, () => props.loading, () => props.error, () => props.loadingResetKey],
  ([rows, loading, error, resetKey], previous) => {
    if (previous && resetKey !== previous[3]) {
      if (staleRows.value) dropStaleRows();
      settledRows = null;
      settledTreeMeta = null;
      // The rows still on screen belong to the old context; only rows that arrive with the new key may be kept.
      if (rows === previous[0]) return;
    }
    if (error) {
      settledRows = null;
      settledTreeMeta = null;
    } else if (!loading) {
      settledRows = rows;
      settledTreeMeta = tree.enabled.value
        ? new Map(rows.map((row) => [row, tree.getMeta(row)]))
        : null;
    }
  },
  { immediate: true },
);

// ── Windowed row model ──────────────────────────────────────────
// TanStack builds a Row object per data row independent of virtual scroll,
// which only bounds DOM nodes — 100k+ rows freeze the tab and ~1M rows OOM it.
// When `windowRowModel` applies, only the virtualizer's visible slice enters
// the row model; the watcher further down keeps the bounds in step with the
// virtualizer. `activeClientFilters` is synced after the table exists because
// filter state lives inside useTableCore.
const ROW_WINDOW_FALLBACK = 200;
const rowWindowStart = shallowRef(0);
const rowWindowEnd = shallowRef(ROW_WINDOW_FALLBACK);
const activeClientFilters = shallowRef(false);

const rowModelWindowed = computed(
  () =>
    !!props.windowRowModel &&
    !!props.virtualScroll &&
    props.pagination === "none" &&
    props.sorting !== "client" &&
    (props.expansion === "none" || (!!props.measureExpandedRows && props.expansion !== "tree")) &&
    !props.wrap &&
    !tree.enabled.value &&
    !activeClientFilters.value,
);

// Cached so repeated reads of the table's `data` option see a stable array
// identity; a fresh slice per read would re-trigger TanStack's reactive
// options merge on every access.
const windowedTableData = computed<TData[]>(() => {
  const data = (staleRows.value as TData[] | null) ?? tableData.value;
  if (rowModelWindowed.value) {
    return data.slice(rowWindowStart.value, rowWindowEnd.value);
  }
  return data;
});

// ── Core table instance ─────────────────────────────────────────
const {
  table,
  effectiveColumns,
  columnOrder,
  userReorderedColumns,
  columnSizing,
  columnSizeVars,
  columnFilters,
} = useTableCore<TData>(
  {
    get data() {
      return windowedTableData.value;
    },
    get columns() {
      return props.columns;
    },
    get pageSize() {
      return props.pageSize;
    },
    get currentPage() {
      return props.currentPage;
    },
    showIndex: props.showIndex,
    get sortBy() {
      return props.sortBy;
    },
    get sortOrder() {
      return props.sortOrder;
    },
    sortFieldMap: props.sortFieldMap,
    get globalFilter() {
      return globalFilterLocal.value;
    },
    rowKey: props.rowKey,
    // Getters, not snapshots: TanStack reads `enableColumnResizing` off these,
    // so a snapshot freezes resize at whatever the flag was on first mount.
    get enableColumnResize() {
      return props.enableColumnResize;
    },
    get enableColumnReorder() {
      return props.enableColumnReorder;
    },
    enableColumnPin: props.enableColumnPin,
    get columnVisibility() {
      return internalColumnVisibility.value;
    },
    defaultColumns: props.defaultColumns,
    initialColumnSizes: persistence.loadColumnSizes(),
    getSubRows: props.getSubRows,
    pagination: props.pagination,
    sorting: props.sorting,
    rowHeight: effectiveRowHeight.value,
    filterMode: props.filterMode,
    get horizontalScroll() {
      return props.horizontalScroll;
    },
    get keepPageOnDataChange() {
      return props.keepPageOnDataChange;
    },
    get rowActions() {
      return props.rowActions;
    },
  },
  emit,
);

// ── Column resize reset ─────────────────────────────────────────
const hasResizedColumns = computed(() => Object.keys(table.getState().columnSizing).length > 0);

function handleResetColumnSizes(): void {
  table.resetColumnSizing?.();
  persistence.saveColumnSizes({});
  // Drop the frozen floors so reset matches a fresh load (flex columns re-fill).
  frozen.value = false;
}

// ── Pagination ──────────────────────────────────────────────────
const pagination = useTablePagination(
  table,
  {
    // All of these must be getters: a plain `props.x` here snapshots the value
    // at setup, so in server mode the footer would keep rendering the initial
    // page size after the parent changed it (and `goToPage` would emit the stale
    // size back, resetting the parent).
    get pagination() {
      return props.pagination;
    },
    get pageSize() {
      return props.pageSize;
    },
    get pageSizeOptions() {
      return props.pageSizeOptions;
    },
    get currentPage() {
      return props.currentPage;
    },
    get totalCount() {
      return props.totalCount;
    },
    get data() {
      return props.data;
    },
    get rowModelWindowed() {
      return rowModelWindowed.value;
    },
  },
  emit,
);

const livePager = computed(() => ({
  currentPage: pagination.currentPage.value,
  totalPages: pagination.totalPages.value,
  totalCount: pagination.totalCount.value,
  pageSize: pagination.pageSize.value,
  showingFrom: pagination.showingFrom.value,
  showingTo: pagination.showingTo.value,
  isFirstPage: pagination.isFirstPage.value,
  isLastPage: pagination.isLastPage.value,
}));
// A server page's range arrives with its rows, so kept rows keep the range they settled with, not the one being fetched.
let settledPager: typeof livePager.value | null = null;
const keptPager = shallowRef<typeof livePager.value | null>(null);
watch(
  [livePager, () => props.loading],
  ([view, loading]) => {
    if (!loading) settledPager = pagination.isServerMode.value ? view : null;
  },
  { immediate: true },
);
watch(
  staleRows,
  (rows) => {
    keptPager.value = rows ? settledPager : null;
  },
  { flush: "sync" },
);
const pagerView = computed(() => keptPager.value ?? livePager.value);

// Land on row 1 of the new page instead of keeping the previous scroll offset.
watch(
  () => pagination.currentPage.value,
  () => {
    const el = props.scrollEl ?? scrollContainerRef.value;
    if (el) el.scrollTop = 0;
  },
);

// ── Sorting ─────────────────────────────────────────────────────
const sorting = useTableSorting(
  table,
  {
    sorting: props.sorting,
    get sortBy() {
      return props.sortBy;
    },
    get sortOrder() {
      return props.sortOrder;
    },
    get sortFieldMap() {
      return props.sortFieldMap;
    },
    get sortClearable() {
      return props.sortClearable;
    },
  },
  emit,
);

// ── Selection ───────────────────────────────────────────────────
const selection = useTableSelection(
  table,
  {
    selection: props.selection,
    get selectedIds() {
      return props.selectedIds;
    },
    rowKey: props.rowKey,
    // Forward the per-row guard so "Select All" only toggles rows the caller
    // marked selectable. Without this, parents that drop non-selectable rows
    // from `selectedIds` can never reach a fully-selected state and the header
    // checkbox stays stuck in "select" mode forever.
    get isRowSelectable() {
      return props.isRowSelectable;
    },
  },
  emit,
);

// ── Expansion ───────────────────────────────────────────────────
const expansion = useTableExpansion<TData>(
  {
    expansion: props.expansion,
    expandedIds: () => props.expandedIds,
    rowKey: props.rowKey,
    getSubRows: props.getSubRows,
  },
  emit,
);

// ── Highlighting ────────────────────────────────────────────────
const highlighting = useTableHighlight({
  highlightText: props.highlightText,
  highlightFields: props.highlightFields,
  enableSemanticHighlight: props.highlightFields?.length ? false : true,
  ftsKeys: (props.columns as any).ftsKeys,
});

// ── Column Management ───────────────────────────────────────────
const columnMgmt = useTableColumnManagement(
  {
    enableColumnResize: props.enableColumnResize,
    enableColumnReorder: props.enableColumnReorder,
    get columnVisibility() {
      return internalColumnVisibility.value;
    },
    columnOrder,
    columnIds,
    get pinnedFirstColumn() {
      return props.pinnedFirstColumn;
    },
  },
  emit,
);

// ── Rows to display ─────────────────────────────────────────────
const displayRows = computed(() => {
  return table.getRowModel().rows;
});

// The page offset keeps checkbox names continuous across pages; one map per row model, not one scan per row.
const rowPositions = computed(() => {
  const page = table.getState().pagination;
  const offset =
    props.pagination === "server"
      ? Math.max(((props.currentPage ?? 1) - 1) * (props.pageSize ?? 0), 0)
      : props.pagination === "client"
        ? page.pageIndex * page.pageSize
        : 0;
  return new Map(displayRows.value.map((row, i) => [row.id, offset + i]));
});

// A sort or filter reorders rows without remounting cells, so the fallback tab stop is re-read after each.
watch(
  () => (props.focusToolbar ? displayRows.value.map((row) => row.id).join("|") : ""),
  () => {
    if (!props.focusToolbar) return;
    void nextTick(() => focusCtxRefresh(scrollContainerRef.value as Element | null));
  },
);

// ── Body sections ───────────────────────────────────────────────
/**
 * Off under virtualisation and row reorder: a virtualised body renders a
 * window of rows with no stable place to hang a heading, and dragging across a
 * heading would imply a move the caller has no way to apply.
 */
const sectionsEnabled = computed(
  () => !!props.rowSection && !props.virtualScroll && !props.enableRowReorder,
);

/**
 * `displayRows` gathered into contiguous runs. Order inside a run is left
 * alone, so the active column sort still decides which row comes first — this
 * only decides which rows sit next to each other.
 */
const rowSections = computed<OTableSection<TData>[]>(() => {
  const key = props.rowSection;
  if (!sectionsEnabled.value || !key) return [];
  const buckets = new Map<string, Row<TData>[]>();
  for (const row of displayRows.value) {
    const k = key(row.original);
    if (k === null || k === undefined) continue;
    const bucket = buckets.get(k);
    if (bucket) bucket.push(row);
    else buckets.set(k, [row]);
  }
  const named = props.sectionOrder ?? [];
  const ranked = [...buckets.keys()].sort((a, b) => {
    // An unlisted key ranks after every listed one, and ties break on
    // first-seen order so an unnamed section still appears.
    const ia = named.indexOf(a);
    const ib = named.indexOf(b);
    return (ia === -1 ? named.length : ia) - (ib === -1 ? named.length : ib);
  });
  return ranked.map((k) => ({ key: k, rows: buckets.get(k) ?? [] }));
});

/**
 * What the body renders. Sectioned rows are the concatenation of the runs, so a
 * row `rowSection` returned null for is dropped from the body as well as from
 * every heading — otherwise it would render under whichever section happened to
 * precede it.
 */
const bodyRows = computed<Row<TData>[]>(() =>
  sectionsEnabled.value ? rowSections.value.flatMap((section) => section.rows) : displayRows.value,
);

// ── Pivot: row-field cell merge (fake rowspan) ──────────────────
// Consecutive rows sharing the same leading row-field values collapse into one
// visual cell: the first row shows the value, the rest hide their content and
// the group's inner borders. Keyed by row object identity — a value-based key
// collides across every row of a run when only one row field is configured
// (all rows in the run share the same values), which made the last row's
// hideContent overwrite the first row's and blank the whole run.
const pivotMergeMap = computed(() => {
  const map = new Map<any, Record<string, { hideContent: boolean; hideBorder: boolean }>>();
  const rowCols = (props.pivotRowColumns ?? []) as any[];
  if (!rowCols.length) return map;
  const rows = displayRows.value.map((r) => r.original as any).filter((r: any) => !r.__isTotalRow);
  if (!rows.length) return map;
  for (let colIdx = 0; colIdx < rowCols.length; colIdx++) {
    const col = rowCols[colIdx];
    let groupStart = 0;
    for (let i = 0; i <= rows.length; i++) {
      let sameGroup = i < rows.length;
      if (sameGroup) {
        for (let p = 0; p <= colIdx; p++) {
          if (rows[i][rowCols[p].name] !== rows[groupStart][rowCols[p].name]) {
            sameGroup = false;
            break;
          }
        }
      }
      if (!sameGroup) {
        if (i - groupStart > 1) {
          for (let r = groupStart; r < i; r++) {
            const rowObj = rows[r];
            if (!map.has(rowObj)) map.set(rowObj, {});
            map.get(rowObj)![col.name] = {
              hideContent: r !== groupStart,
              hideBorder: r < i - 1,
            };
          }
        }
        groupStart = i;
      }
    }
  }
  return map;
});
function getPivotMerge(
  row: any,
  columnId: string,
): { hideContent: boolean; hideBorder: boolean } | null {
  if (!(props.pivotRowColumns ?? []).length) return null;
  return pivotMergeMap.value.get(row)?.[columnId] ?? null;
}

const stickyTotalRows = computed<Record<string, any>[]>(() => {
  const rows = props.stickyTotalRow;
  if (!rows) return [];
  return Array.isArray(rows) ? rows : [rows];
});

function pivotTotalCell(col: OTableColumnDef<TData>, row: Record<string, any>): any {
  if (!row) return "";
  const key = (col.accessorKey ?? col.id) as string;
  const val = row[key];
  if (val === undefined || val === null) return "";
  const fmt = (col.meta as any)?.format as ((v: any, r: any) => any) | undefined;
  return fmt ? fmt(val, row) : val;
}

// A calculated-totals row names its calculation in `__labelKey`'s cell; the values are the figures to stand out.
function calcRowCellClass(col: OTableColumnDef<TData>, row: Record<string, any>): string {
  if (!row?.__labelKey) return "";
  return (col.accessorKey ?? col.id) === row.__labelKey ? "text-text-secondary" : "font-semibold";
}

// Inline so the mono font wins over the scoped `td { --font-sans }` rule.
function pivotTotalCellStyle(col: OTableColumnDef<TData>): Record<string, any> {
  const style = pivotTotalColumnStyle(col);
  if ((col as any).mono) style.fontFamily = "var(--font-mono)";
  return style;
}

// Right-pinned total-column geometry, matching the header/body sticky total columns.
function pivotTotalColumnStyle(col: OTableColumnDef<TData>): Record<string, any> {
  const m = col.meta as any;
  if (!props.stickyColTotals || !m?._isTotalColumn) return {};
  const rightOffset = (m._totalColRightIndex ?? 0) * PIVOT_TABLE_TOTAL_COLUMN_WIDTH;
  return {
    position: "sticky",
    right: `${rightOffset}px`,
    zIndex: 2,
    // Pinned width keeps this cell aligned with the header/body total column
    // under table-auto/w-full.
    width: `${PIVOT_TABLE_TOTAL_COLUMN_WIDTH}px`,
    minWidth: `${PIVOT_TABLE_TOTAL_COLUMN_WIDTH}px`,
    maxWidth: `${PIVOT_TABLE_TOTAL_COLUMN_WIDTH}px`,
    boxShadow: "var(--shadow-sticky-right)",
  };
}

// ── Virtual scroll ──────────────────────────────────────────────
// Measure row heights only when rows can wrap; otherwise keep the cheaper
// fixed-stride path.
const measuresExpandedRows = computed(
  () => !!props.measureExpandedRows && expansion.isEnabled.value,
);
const useDynamicRowHeight = computed(
  () => !!props.virtualScroll && (!!props.wrap || measuresExpandedRows.value),
);

const {
  virtualRows,
  totalSize,
  baseOffset,
  measure: virtualMeasure,
  measureRowElement,
} = useTableVirtualization({
  rows: displayRows,
  parentRef: scrollContainerRef,
  // Both scroll elements are usually null at setup; a getter lets the virtualizer
  // rebind once either resolves after mount.
  scrollEl: () => props.scrollEl ?? scrollContainerRef.value ?? null,
  scrollMargin: props.scrollMargin ?? 0,
  // Keep this in sync with the --table-row-height-* tokens (dense = 38px) so the
  // virtualizer's measured height matches the actual rendered row height.
  rowHeight: () => effectiveRowHeight.value ?? (props.compact ? 25 : props.dense ? 38 : 54),
  overscan: props.overscan ?? 100,
  dynamicRowHeight: () => useDynamicRowHeight.value,
  includeExpansionRow: () => measuresExpandedRows.value,
  // A delegated scroller can contain a histogram or other content before this
  // table. Keep its raw offset stable when wrapped rows are remeasured so a
  // query refresh cannot move the owning page's scrollbar.
  preserveScrollOffsetOnRowResize: () => !!props.scrollEl && useDynamicRowHeight.value,
  // Windowed row model: scrollbar and spacers span the full dataset even though
  // only the visible slice is materialized.
  totalCount: () => (rowModelWindowed.value ? tableData.value.length : undefined),
});

watchEffect(() => {
  activeClientFilters.value = columnFilters.value.length > 0 || !!globalFilterLocal.value;
});

// Keep the row-model window in step with the virtualizer. A sync watcher (not a
// computed) keeps the model out of the virtualizer's own dependency chain:
// its count reads tableData, never the windowed model.
watch(
  [virtualRows, rowModelWindowed],
  ([items, windowed]) => {
    if (!windowed) {
      rowWindowStart.value = 0;
      rowWindowEnd.value = ROW_WINDOW_FALLBACK;
      return;
    }
    if (!items.length) {
      rowWindowStart.value = 0;
      rowWindowEnd.value = ROW_WINDOW_FALLBACK;
      return;
    }
    rowWindowStart.value = items[0].index;
    rowWindowEnd.value = items[items.length - 1].index + 1;
  },
  { immediate: true },
);

const isVirtual = computed(() => props.virtualScroll && displayRows.value.length > 0);

// ── Delegated scroll ────────────────────────────────────────────
// With an external `scrollEl` the table must not create its own scroll container,
// or a second nested scrollbar appears; it flows into the caller's element instead.
const isDelegatedScroll = computed(() => !!props.scrollEl);

// ── Per-column CSS size-var overrides ──────────────────────────
// Override channel the table style/sums read from, overriding the nominal sizes
// computed in useTableCore. The actions column is sized deterministically from
// its icon count in useTableCore (so the skeleton and loaded table match), so
// this currently stays empty.
const measuredColumnSizeVars = ref<Record<string, string>>({});

// ── Flex-fill measurement ───────────────────────────────────────
// While filling (not frozen), the flex column's width = the container's
// clientWidth minus the ACTUAL rendered widths of every other header cell.
// Measuring (rather than arithmetic) makes it pixel-exact: it accounts for the
// vertical scrollbar (clientWidth excludes it) and any sub-pixel rounding, so
// the table fills with no gap AND no 1-10px overflow scrollbar.
const measuredFlexFill = ref<Record<string, number>>({});
// Rendered fixed columns can be wider than their nominal sizes, so only the
// measurement knows when the minimums no longer fit.
const measuredFillOverflow = ref(false);

function measureFlexFill() {
  const root = scrollContainerRef.value;
  if (!root || frozen.value || !flexColIds.value.length) {
    if (Object.keys(measuredFlexFill.value).length) measuredFlexFill.value = {};
    measuredFillOverflow.value = false;
    return;
  }
  const cw = root.clientWidth;
  if (!cw) return;
  const ids = flexColIds.value;
  const skip = new Set([...ids.map((id) => `o2-table-th-${id}`), `o2-table-th-${SPACER_ID}`]);
  let nonFlexSum = 0;
  root.querySelectorAll<HTMLElement>('thead th[data-test^="o2-table-th-"]').forEach((th) => {
    if (skip.has(th.getAttribute("data-test") || "")) return;
    nonFlexSum += th.getBoundingClientRect().width;
  });
  // Floor the leftover so the flex column can NEVER be a sub-pixel wider than the
  // exact remaining space — that rounding is what shows as a 1-2px scrollbar.
  const available = Math.max(0, Math.floor(cw - nonFlexSum));
  const next = splitFill(available, ids);
  measuredFillOverflow.value = ids.reduce((a, id) => a + next[id], 0) > available + 1;
  const cur = measuredFlexFill.value;
  const changed = Object.keys(cur).length !== ids.length || ids.some((id) => cur[id] !== next[id]);
  if (changed) measuredFlexFill.value = next;
}

function scheduleMeasureActions() {
  // The actions column is sized deterministically (no DOM measurement), so only
  // the flex fill needs measuring. Do it after the DOM settles.
  nextTick(() => requestAnimationFrame(measureFlexFill));
}

onMounted(scheduleMeasureActions);
// NOTE: the watch that re-runs the measurements lives AFTER `frozen` /
// `containerWidth` are declared (below), to avoid a temporal-dead-zone access.

// ── Resizable-table width strategy (flex tables) ────────────────
// `table-fixed; width:100%` would squeeze sibling columns when one is resized
// (they can collapse past their min-width). Instead, for tables with a `flex`
// column we drive widths explicitly:
//   • the flex column fills the leftover (measured exactly, see measureFlexFill);
//   • once a column is resized (`frozen`), every column holds its width and an
//     invisible trailing spacer absorbs any slack so the pinned actions column
//     stays flush-right and the table grows + scrolls only as needed.
// `containerWidth` tracks the scroll container's live inner width.
const EXPANSION_COL_WIDTH = 16; // w-4
const containerWidth = ref(0);
let containerRO: ResizeObserver | null = null;

onMounted(() => {
  if (scrollContainerRef.value && typeof ResizeObserver !== "undefined") {
    containerWidth.value = scrollContainerRef.value.clientWidth;
    containerRO = new ResizeObserver(() => {
      containerWidth.value = scrollContainerRef.value?.clientWidth ?? 0;
    });
    containerRO.observe(scrollContainerRef.value);
  }
});
onBeforeUnmount(() => {
  containerRO?.disconnect();
  containerRO = null;
});

// ── Flex columns (fill-until-first-resize) ──────────────────────
// Columns the page marks `meta.flex` divide the leftover width on initial
// render (so the table fills the viewport with no empty space). The first time
// the user drags any column, the flex columns freeze at their current width and
// the table switches to Excel-style fixed widths (grow + horizontal scroll).
const flexColIds = computed(() =>
  table
    .getVisibleLeafColumns()
    .filter((c) => (c.columnDef.meta as any)?.flex)
    .map((c) => c.id),
);

// Excel-style explicit-width mode applies ONLY to tables with a `flex` filler
// (alerts/streams). Such tables NEVER use width:100% — they always set an
// explicit table width so `table-fixed` can't squeeze columns: it fills the
// container while flex fills, and grows + scrolls once a column is resized.
// Tables that instead use `meta.autoWidth` keep the simpler width:100% elastic
// layout (unchanged).
const useComputedWidth = computed(
  () =>
    (props.enableColumnResize ?? false) &&
    !props.horizontalScroll &&
    !props.defaultColumns &&
    flexColIds.value.length > 0,
);

// True when the table has a filler column (flex or autoWidth) that absorbs the
// leftover width — i.e. it's designed to exactly fit its container and should
// never need a horizontal scrollbar in the fill state.
const hasFillColumn = computed(() =>
  table.getVisibleLeafColumns().some((c) => {
    const m = c.columnDef.meta as any;
    return m?.flex || m?.autoWidth;
  }),
);

// A bounded filler clips instead of growing, so the table must drop `min-w-max`
// — that would size every column to max-content and defeat the clamp.
const hasBoundedFill = computed(() =>
  table.getVisibleLeafColumns().some((c) => (c.columnDef.meta as any)?.fillRemaining),
);

provide("o2TableBoundedFill", hasBoundedFill);

// Suppress the horizontal scrollbar for fill tables that aren't intentionally
// scrolling (sub-pixel rounding otherwise shows a 1-2px scrollbar). Keep it for
// horizontal-scroll tables and frozen flex tables ONLY when the columns
// genuinely exceed the container (a column was resized wider) — when the spacer
// is still absorbing the leftover the table fits, so a stray 1-2px scrollbar
// from rounding must stay hidden.
const allowHorizontalScroll = computed(() => {
  if (horizontalScrollOn.value) return true;
  if (!hasFillColumn.value) return true;
  if (containerWidth.value <= 0) return false;
  if (useComputedWidth.value) {
    // Frozen → scroll once the resized columns exceed the container.
    if (frozen.value) return realSum() > containerWidth.value + 1;
    // Fill → scroll once the columns can't fit even at their min widths
    // (table-fixed otherwise grows past 100% and the overflow is clipped).
    return measuredFillOverflow.value || fillFloorSum() > containerWidth.value + 1;
  }
  // Past the columns' min widths the table grows anyway, clipping trailing columns out of reach.
  return fillFloorSum() > containerWidth.value + 1;
});

const SPACER_ID = "__spacer__";

function sizeVarKeys(id: string): [string, string] {
  const safe = id.replace(/[^a-zA-Z0-9]/g, "-");
  return [`--header-${safe}-size`, `--col-${id}-size`];
}

function colMinSize(id: string): number {
  return table.getColumn(id)?.columnDef.minSize ?? 48;
}

// ── Fill ⇄ frozen state ─────────────────────────────────────────
// Fill state (initial): flex columns ABSORB the leftover via the table's
// width:100% — the browser computes their width (immune to any px-rounding in
// our own sums, so no stray scrollbar). The spacer is 0.
// Frozen state (after the first resize): each flex column holds an explicit
// width stored in `columnSizing` (so it's independently resizable), and the
// invisible `__spacer__` column absorbs leftover to keep the table ≥ container
// (actions stays flush-right; blank space lands in the spacer on shrink).
const frozen = ref(false);
// Flex columns that must take their share of the leftover once the container width is known.
let pendingFlexPins: string[] = [];
// A saved flex width comes from a past drag, so freeze once one is visible (on mount or when shown);
// a frozen unsized flex column would sit at its base size and leave the leftover blank.
watch(
  flexColIds,
  (ids, prev) => {
    const sizing = table.getState().columnSizing;
    const freezing = !frozen.value && ids.some((id) => id in sizing);
    if (freezing) frozen.value = true;
    if (!frozen.value) return;
    const shown = freezing ? ids : ids.filter((id) => !prev?.includes(id));
    pendingFlexPins = [...pendingFlexPins, ...shown.filter((id) => !(id in sizing))];
    pinPendingFlexColumns();
  },
  { immediate: true },
);
watch(containerWidth, pinPendingFlexColumns);

// Re-run the action + flex-fill measurements whenever the inputs change.
// (Declared here — after `frozen`/`containerWidth` — to avoid a TDZ access.)
watch(
  [
    displayRows,
    effectiveColumns,
    () => props.loading,
    () => props.dense,
    () => props.compact,
    () => frozen.value,
    () => measuredColumnSizeVars.value,
    () => containerWidth.value,
    // Re-measure when columns are hidden/shown from the picker — otherwise the
    // flex fill is stale and `table-fixed` redistributes the freed width to the
    // rigid columns (the `#` column visibly grows).
    () => internalColumnVisibility.value,
  ],
  scheduleMeasureActions,
  { flush: "post" },
);

// Frozen width of a flex column — TanStack's getSize() already reflects the
// resized size (or the freeze-captured fill written into columnSizing, or the
// base `size` after a double-click reset). Always at least its min.
function frozenFlexWidth(id: string): number {
  void columnSizing.value;
  const sz = table.getColumn(id)?.getSize();
  return Math.max(typeof sz === "number" ? sz : colMinSize(id), colMinSize(id));
}

// Sum of all columns whose width is fixed/known (everything except the flex
// columns and the spacer): data columns + selection/expansion gutters. Actions
// uses its measured width.
function nonFlexFixedSum(): number {
  const measured = measuredColumnSizeVars.value;
  let sum = 0;
  for (const col of table.getVisibleLeafColumns()) {
    const m = col.columnDef.meta as any;
    if (m?.flex || m?.spacer || m?.autoWidth) continue;
    const measuredVar = m?.isAction ? measured[`--col-${col.id}-size`] : undefined;
    sum += measuredVar ? parseFloat(measuredVar) : col.getSize();
  }
  if (selection.isMultiple.value) sum += TABLE_CHECKBOX_COL_SIZE;
  if (expansion.isEnabled.value) sum += EXPANSION_COL_WIDTH;
  return sum;
}

// Sum of the real columns in the frozen state (fixed + flex at their frozen
// widths). The spacer fills (container − this).
function realSum(): number {
  return nonFlexFixedSum() + flexColIds.value.reduce((a, id) => a + frozenFlexWidth(id), 0);
}

// Minimum width the table needs in the FILL state: fixed columns + every flex
// column shrunk to its minSize. When this exceeds the container the flex fill
// can no longer absorb the overflow (table-fixed grows the table past 100%), so
// the table must scroll horizontally instead of clipping the trailing columns.
function fillMinSum(): number {
  return nonFlexFixedSum() + flexColIds.value.reduce((a, id) => a + colMinSize(id), 0);
}

// With row actions an elastic filler counts at its floor: past it the table scrolls instead of crushing it.
function fillFloorSum(): number {
  if (!props.rowActions) return fillMinSum();
  const elastic = table
    .getVisibleLeafColumns()
    .filter((c) => (c.columnDef.meta as any)?.autoWidth)
    .reduce((a, c) => a + colMinSize(c.id), 0);
  return fillMinSum() + elastic;
}

// CSS size-var overrides:
//  • Fill state → each flex column = its (measured) fill width; spacer = 0.
//  • Frozen state → each flex column = its frozen width; spacer = the leftover.
const dynamicSizeVars = computed<Record<string, string>>(() => {
  const vars: Record<string, string> = {};
  if (!useComputedWidth.value || containerWidth.value <= 0) return vars;
  void columnSizing.value;
  // Each flex column gets an EXPLICIT width via its CSS var (never relies on the
  // browser's table-fixed auto-distribution, which with border-separate could
  // leave the leftover as a trailing gap): while filling, the MEASURED fill
  // (exact) — falling back to the arithmetic estimate until measured — and its
  // stored width once frozen.
  const arith = frozen.value ? null : fillWidths();
  for (const id of flexColIds.value) {
    const w = frozen.value
      ? frozenFlexWidth(id)
      : (measuredFlexFill.value[id] ?? arith![id] ?? colMinSize(id));
    const [h, c] = sizeVarKeys(id);
    vars[h] = `${w}px`;
    vars[c] = `${w}px`;
  }
  // Spacer: 0 while filling (flex fills exactly), the leftover once frozen.
  const [spacerHeaderVar, spacerColVar] = sizeVarKeys(SPACER_ID);
  const spacerW = frozen.value ? Math.max(0, containerWidth.value - realSum()) : 0;
  vars[spacerHeaderVar] = `${spacerW}px`;
  vars[spacerColVar] = `${spacerW}px`;
  return vars;
});

// Arithmetic fill widths (container leftover split across the flex columns).
// Drives both the fill-state CSS var and the freeze.
function fillWidths(): Record<string, number> {
  const ids = flexColIds.value;
  if (!ids.length || containerWidth.value <= 0) return {};
  return splitFill(containerWidth.value - nonFlexFixedSum(), ids);
}

// Equal shares, except a column whose minimum is larger keeps it and the rest share what is left,
// so the widths never add up past `available` while the minimums fit.
function splitFill(available: number, ids: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  let open = [...ids];
  let left = available;
  for (;;) {
    const per = Math.floor(left / Math.max(open.length, 1));
    const held = open.filter((id) => colMinSize(id) > per);
    if (!held.length) break;
    for (const id of held) {
      out[id] = colMinSize(id);
      left -= out[id];
    }
    open = open.filter((id) => !held.includes(id));
  }
  const per = open.length ? Math.floor(left / open.length) : 0;
  open.forEach((id, i) => {
    out[id] = i === open.length - 1 ? left - per * (open.length - 1) : per;
  });
  return out;
}

// Freeze on the first resize (called SYNCHRONOUSLY from the header `resize-start`
// before TanStack captures the drag). Measure each flex column's CURRENT filled
// width from the DOM and pin it into `columnSizing`, then switch to frozen mode.
function freezeFlexColumns(): void {
  if (frozen.value) return;
  const ids = flexColIds.value;
  if (!ids.length) return;
  // Pin each flex column to its ACTUAL rendered width so TanStack's resize
  // starts from exactly where the column is — no jump. The DOM is current at
  // mousedown, so getBoundingClientRect is reliable; the arithmetic fill is a
  // fallback for when the element isn't found / has no layout (tests). (Arithmetic
  // alone can be off where a column's rendered width differs from its nominal size.)
  const fills = fillWidths();
  const sizing = { ...columnSizing.value };
  for (const id of ids) {
    let w = 0;
    const th = scrollContainerRef.value?.querySelector(
      `th[data-test="o2-table-th-${id}"]`,
    ) as HTMLElement | null;
    if (th) w = Math.round(th.getBoundingClientRect().width);
    if (!w) w = fills[id] ?? colMinSize(id);
    sizing[id] = Math.max(w, colMinSize(id));
  }
  columnSizing.value = sizing;
  frozen.value = true;
}

function pinPendingFlexColumns(): void {
  if (!frozen.value) pendingFlexPins = [];
  const sizing = table.getState().columnSizing;
  const ids = flexColIds.value;
  const pins = ids.filter((id) => pendingFlexPins.includes(id) && !(id in sizing));
  if (!pins.length) return;
  const taken = ids
    .filter((id) => !pins.includes(id))
    .reduce((a, id) => a + frozenFlexWidth(id), 0);
  if (containerWidth.value <= 0) return;
  const available = containerWidth.value - nonFlexFixedSum() - taken;
  const fills = splitFill(available, pins);
  // Shrinking below the base size is only worth it when the table then fits; held at the
  // minimums it overflows anyway, so the columns keep their base size.
  if (Object.values(fills).reduce((a, w) => a + w, 0) > available)
    for (const id of pins) fills[id] = Math.max(fills[id], frozenFlexWidth(id));
  columnSizing.value = { ...columnSizing.value, ...fills };
  pendingFlexPins = [];
}

const computedTableWidth = computed<string | undefined>(() => {
  if (!useComputedWidth.value) return undefined;
  // Fill state → width:100% (w-full class): the table can't overflow (no stray
  // scrollbar); the flex column fills via its explicit measured width.
  if (!frozen.value) return undefined;
  void columnSizing.value;
  void effectiveColumns.value;
  void measuredColumnSizeVars.value;
  // Frozen → width = max(container, Σ real columns). The spacer absorbs the
  // difference: increase a column → Σ > container → scroll; decrease → Σ <
  // container → spacer grows (blank before the flush-right actions). Real
  // columns always get their exact width — no redistribution.
  return `${Math.max(containerWidth.value || 0, realSum())}px`;
});

// < md the column sizes' sum is the table's floor, so the container scrolls instead of crushing them.
const minTableWidth = computed<string | undefined>(() => {
  if (props.horizontalScroll || props.defaultColumns) return undefined;
  const cols = table.getVisibleLeafColumns();
  if (isMobileViewport.value) {
    const sum = cols.reduce((a, c) => a + c.getSize(), 0);
    return sum > 0 ? `${sum}px` : undefined;
  }
  if (useComputedWidth.value || containerWidth.value <= 0) return undefined;
  if (fillFloorSum() <= containerWidth.value + 1) return undefined;
  // table-fixed hands a filler column 0px once the fixed columns alone overflow.
  const fillers = cols
    .filter((c) => (c.columnDef.meta as any)?.flex || (c.columnDef.meta as any)?.autoWidth)
    .reduce((a, c) => a + c.getSize(), 0);
  return `${nonFlexFixedSum() + fillers}px`;
});

// Virtual measureElement callback — wraps the virtualizer's measure.
// Re-measuring is only needed when row heights actually VARY (expanded rows or
// wrapped text). For fixed-height rows the virtualizer's size estimate is exact,
// so calling measure() on every row that mounts during a scroll just re-runs the
// virtualizer for nothing — a real per-row scroll tax on long lists. Skip it.
const hasVariableRowHeight = computed(() => expansion.isEnabled.value || !!props.wrap);
function measureElement(el: any) {
  // Not in dynamic mode: `measureRowElement` measures each row there, and measure()
  // wipes the whole size cache — per row mount that loops until the tab locks up.
  if (el && props.virtualScroll && hasVariableRowHeight.value && !useDynamicRowHeight.value) {
    virtualMeasure();
  }
}

// ── Keyboard navigation ─────────────────────────────────────────
useTableKeyboard(table, scrollContainerRef, {
  enabled: computed(() => !props.loading || !!staleRows.value),
  onRowSelect: (row: TData) => {
    if (staleDimmed.value) return;
    selection.toggleRow(row);
  },
  onRowExpand: (row: TData) => {
    expansion.toggleRow(row);
  },
});

// Row hover/focus shortcuts (↑/↓, Enter, action keys) via ONE delegated window
// listener for the whole table — replaces the per-row listener each OTableBodyRow
// used to register (N rows → N identical listeners).
useTableRowShortcuts(scrollContainerRef);

// ── Table-level empty/loading/error state ──────────────────────
// Sectioned tables render `bodyRows`, not `displayRows` — a `rowSection` that
// filters every loaded row to null (every row belongs to a hidden section)
// left the body blank with neither a row nor the empty state, since the page
// itself was not empty.
// A denied fetch and a genuinely empty list are both zero rows; only the caller
// knows which, so `forbidden` decides and takes precedence over the empty state.
const forbiddenState = inject(TABLE_FORBIDDEN_STATE_KEY, null);
const showForbidden = computed(
  () => !heldLoading.value && !!props.forbidden && displayRows.value.length === 0,
);
const showEmpty = computed(
  () =>
    !heldLoading.value &&
    !props.streaming &&
    !props.error &&
    !showForbidden.value &&
    // A leading or trailing body row is content of its own, so it paints even with no data rows.
    !slots["body-start"] &&
    !slots["body-end"] &&
    (sectionsEnabled.value ? bodyRows.value.length === 0 : displayRows.value.length === 0),
);
const showError = computed(() => !heldLoading.value && !!props.error);
const showSkeleton = computed(() => coldLoading.value && skeletonDue.value);
/** Streaming: data is arriving incrementally. Show pulsing indicator while stream is active and data exists. */
const showStreaming = computed(() => props.streaming && displayRows.value.length > 0);
const showProgressLine = useDelayedFlag(
  () => props.progressLine && (showStreaming.value || refetchBusy.value),
  LOADER_DELAY_MS,
);
// The line hangs under the header, whose height depends on its labels, so it is measured while the line shows.
const progressLineTop = ref(0);
let headerObserver: ResizeObserver | null = null;
function headerSections(): HTMLElement[] {
  const root = scrollContainerRef.value;
  return root ? Array.from(root.querySelectorAll<HTMLElement>(":scope > table > thead")) : [];
}
function measureProgressLineTop(): void {
  progressLineTop.value = headerSections().reduce((sum, el) => sum + el.offsetHeight, 0);
}
watch(
  showProgressLine,
  (shown) => {
    headerObserver?.disconnect();
    headerObserver = null;
    if (!shown) return;
    measureProgressLineTop();
    if (typeof ResizeObserver === "undefined") return;
    headerObserver = new ResizeObserver(measureProgressLineTop);
    for (const el of headerSections()) headerObserver.observe(el);
  },
  { flush: "post" },
);
onBeforeUnmount(() => headerObserver?.disconnect());

// ── Scroll event handler ────────────────────────────────────────
function handleScroll(event: Event) {
  // Virtual rows are recycled on scroll, so the hovered cell may now show another row.
  hideCellOverflow();
  const el = event.target as HTMLElement;
  if (!el) return;
  emit("scroll", { scrollTop: el.scrollTop, scrollLeft: el.scrollLeft });

  // Detect scroll end for lazy loading
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 50;
  if (atBottom) {
    emit("scroll-end", { scrollTop: el.scrollTop });
  }
}

// ── Debounced column size emission + persistence ────────────────
let columnSizeTimer: ReturnType<typeof setTimeout> | null = null;
watch(
  () => table.getState().columnSizing,
  (newSizes) => {
    if (!props.enableColumnResize) return;
    if (columnSizeTimer) clearTimeout(columnSizeTimer);
    columnSizeTimer = setTimeout(() => {
      const idMap: Record<string, string> = {};
      for (const col of props.columns) {
        idMap[col.id] = col.id;
      }
      emit("update:columnSizes", newSizes as Record<string, number>, idMap);
      persistence.saveColumnSizes(newSizes as Record<string, number>);
    }, 500);
  },
  { deep: true },
);

/**
 * Exposed API: parent can access the TanStack table instance
 * and imperative methods via template ref.
 */
defineExpose({
  table,
  restorePage: pagination.restorePage,
  toggleAllRows: selection.toggleAllRows,
  clearSelection: selection.clearSelection,
  // Callers that render their own OTableColumnToggle (outside the built-in
  // toolbar / global-filter bar) need this to show "Reset column widths".
  hasResizedColumns: computed(() => props.enableColumnResize && hasResizedColumns.value),
  keepingRows: computed(() => !!staleRows.value),
  resetColumnSizes: () => {
    table.resetColumnSizing?.();
    frozen.value = false;
  },
  resetColumnOrder: () => {
    userReorderedColumns.value = false;
    columnOrder.value = props.columns.map((c) => c.id);
  },
  applyColumnVisibility: (visibility: Record<string, boolean>) => {
    internalColumnVisibility.value = { ...internalColumnVisibility.value, ...visibility };
  },
  resetPersistedColumns: () => {
    persistence.clearPersistedState();
    internalColumnVisibility.value = { ...(props.columnVisibility ?? {}) };
    table.resetColumnSizing?.();
    frozen.value = false;
  },
  scrollToTop: () => {
    if (scrollContainerRef.value) {
      scrollContainerRef.value.scrollTop = 0;
    }
  },
  getRows: () => {
    // Windowed model only holds the visible slice; the full dataset lives in tableData.
    if (rowModelWindowed.value) return [...tableData.value];
    return table.getRowModel().rows.map((r) => r.original);
  },
  // Same filters the row model applies: a filter on a missing or non-filterable column is ignored.
  filterRows: (rows: TData[]) => {
    if (props.filterMode === "server") return rows;
    const active = columnFilters.value.flatMap((f) => {
      const column = table.getAllLeafColumns().find((c) => c.id === f.id);
      if (!column?.getCanFilter() || !column.accessorFn) return [];
      if (!Array.isArray(f.value) || f.value.length === 0) return [];
      return [{ accessor: column.accessorFn, values: f.value as unknown[] }];
    });
    if (!active.length) return rows;
    return rows.filter((row, index) =>
      active.every(({ accessor, values }) => values.includes(accessor(row, index))),
    );
  },
});
</script>

<template>
  <div
    data-test="o2-table-root"
    :class="[
      'flex flex-col',
      // Delegated-scroll tables must not clip, or the horizontally-overflowing
      // table is swallowed and the grid loses its bottom scrollbar.
      isDelegatedScroll ? 'overflow-visible' : 'overflow-hidden',
      props.fillHeight ? 'h-full' : 'h-auto',
    ]"
  >
    <!-- ── Top slot (search bar, title, actions) ─────────────── -->
    <slot name="top" />

    <!-- ── Bordered wrapper: search + loading + top pagination + table area ── -->
    <div
      class="flex min-h-0 flex-1 flex-col"
      :class="props.frame ? 'border-border-default border' : ''"
    >
      <!-- ── Custom toolbar slot (rendered INSIDE the frame, above the table) ── -->
      <div
        v-if="slots.toolbar || slots['toolbar-trailing']"
        :class="[
          'px-page-edge flex flex-wrap items-center gap-2 py-2',
          props.toolbarBordered ? 'border-table-row-divider border-b' : '',
        ]"
        data-test="o2-table-toolbar"
      >
        <!-- One wrapping row: a chip strip that does not fit takes a full-width line under everything. -->
        <div v-if="slots.toolbar" class="contents" data-test="o2-table-toolbar-content">
          <slot name="toolbar" />
        </div>
        <!-- Rendered only with content: an empty flex item still costs the toolbar a gap. -->
        <div
          v-if="showColumnToggle || slots['toolbar-trailing']"
          class="flex shrink-0 items-center gap-2 max-md:ms-auto"
        >
          <OTableColumnToggle
            v-if="showColumnToggle"
            :columns="props.columns"
            :column-visibility="internalColumnVisibility"
            :default-column-visibility="props.columnVisibility"
            :has-resized-columns="props.enableColumnResize && hasResizedColumns"
            class="shrink-0"
            data-test="o2-table-column-toggle"
            @update:column-visibility="handleColumnVisibilityChange"
            @reset:column-sizes="handleResetColumnSizes"
          />
          <slot name="toolbar-trailing" />
        </div>
      </div>
      <!-- ── Sub-header slot: custom full-width content between the toolbar and
         the table body (e.g. a summary-stat strip). ── -->
      <slot name="subheader" />
      <!-- ── Built-in global search ─────────────────────────── -->
      <div
        v-if="props.showGlobalFilter && !slots.top && !slots.toolbar"
        class="px-page-edge border-table-row-divider bg-table-header-bg flex items-center gap-2 border-b py-2"
        data-test="o2-table-global-filter"
      >
        <div class="relative max-w-xs flex-1">
          <OIcon
            name="search"
            size="sm"
            class="text-secondary absolute top-1/2 left-2 -translate-y-1/2"
          />
          <input
            :value="globalFilterLocal"
            type="text"
            :placeholder="props.globalFilterPlaceholder ?? t('common.searchEllipsis')"
            class="text-primary placeholder:text-input-placeholder w-full border-none bg-transparent py-1 ps-7 pe-2 text-sm outline-none"
            data-test="o2-table-global-filter-input"
            @input="handleGlobalFilterChange(($event.target as HTMLInputElement).value)"
          />
        </div>

        <!-- Column visibility toggle — inline with search bar -->
        <OTableColumnToggle
          v-if="
            props.persistColumns &&
            props.tableId &&
            props.columns.some((c) => c.hideable && !c.isAction)
          "
          :columns="props.columns"
          :column-visibility="internalColumnVisibility"
          :default-column-visibility="props.columnVisibility"
          :has-resized-columns="props.enableColumnResize && hasResizedColumns"
          data-test="o2-table-column-toggle"
          @update:column-visibility="handleColumnVisibilityChange"
          @reset:column-sizes="handleResetColumnSizes"
        />
      </div>

      <slot
        v-if="props.streaming && displayRows.length > 0 && slots['loading-banner']"
        name="loading-banner"
      />
      <OBanner
        v-else-if="props.streaming && displayRows.length > 0"
        variant="info"
        :content="t('common.loading')"
        dense
        data-test="o2-table-loading-banner"
      />

      <!-- ── Scrollable table area ────────────────────────────── -->
      <div
        ref="scrollContainerRef"
        :class="[
          'relative flex min-h-0 flex-col',
          isDelegatedScroll
            ? 'overflow-visible'
            : ['overflow-y-auto', allowHorizontalScroll ? 'overflow-x-auto' : 'overflow-x-hidden'],
          props.fillHeight && !isDelegatedScroll ? 'flex-1' : '',
          props.scrollLabel
            ? 'focus-visible:ring-border-strong outline-none focus-visible:ring-2'
            : '',
        ]"
        :style="{
          maxHeight: props.maxHeight
            ? typeof props.maxHeight === 'number'
              ? `${props.maxHeight}px`
              : props.maxHeight
            : undefined,
        }"
        :tabindex="props.scrollLabel ? 0 : undefined"
        :role="props.scrollLabel ? 'region' : undefined"
        :aria-label="props.scrollLabel"
        data-test="o2-table-scroll-container"
        @scroll="handleScroll"
      >
        <!-- Zero-height and sticky, so the line stays under the header on a tall table without taking a row's space. -->
        <div
          v-if="showProgressLine"
          :class="['start-0 z-20 h-0 w-full', props.stickyHeader ? 'sticky top-0' : 'relative']"
        >
          <div
            data-test="o2-table-streaming-bar"
            class="bg-table-streaming-bar o2-motion-keep absolute inset-x-0 h-0.5 motion-safe:animate-pulse motion-reduce:animate-[pulse_8s_cubic-bezier(0.4,0,0.6,1)_infinite]"
            :style="{ top: `${progressLineTop}px` }"
            :aria-label="refetchBusy ? t('common.loading') : t('common.dataStreamingInProgress')"
          />
        </div>
        <table
          :class="[
            // w-full + min-w-max fills a narrow container yet still scrolls when
            // wider. Sticky total columns need an explicit content width (w-max):
            // under a min-width the flex container can size the table so the sticky
            // containing block no longer matches the scrollable content, and the
            // body total cells release while the header stays put. min-w-full keeps
            // the table filling the container when the content is narrower (sticky
            // is inert without overflow, so the release bug can't occur there).
            // Wrapping fits the container instead of scrolling: `min-w-max`
            // sizes the table to max-content, which keeps the fill column open
            // at its longest line so the text never wraps. Sticky total columns
            // still need their explicit content width.
            props.horizontalScroll
              ? (props.wrap || hasBoundedFill) && !props.stickyColTotals
                ? 'w-full'
                : isDelegatedScroll
                  ? 'min-w-max'
                  : props.stickyColTotals
                    ? 'w-max min-w-full'
                    : 'w-full min-w-max'
              : useComputedWidth && frozen
                ? ''
                : 'w-full',
            props.horizontalScroll || props.defaultColumns ? 'table-auto' : 'table-fixed',
            // Sticky cells need border-separate so their borders and shadows travel
            // with them; border-collapse renders those inconsistently.
            props.bordered &&
            !props.columns.some((c) => c.pinned || c.isAction) &&
            !(props.pivotHeaderLevels && props.pivotHeaderLevels.length) &&
            !props.stickyColTotals &&
            !(props.stickyRowTotals && stickyTotalRows.length)
              ? ''
              : 'border-separate border-spacing-0',
            // Symmetric edge inset (SPACING_AUDIT.md §7): the first and last cell
            // content sit --spacing-table-edge (14px) from the table edges on EVERY
            // table, while the per-cell row dividers still span the full width
            // (full-bleed). Applied unconditionally so all tables align identically;
            // the compact `.o2-table` modifier still overrides it via !important, and
            // a leading checkbox/expand/drag gutter supplies the left inset on its
            // own (same token — see the CSS).
            'o2-table--edge-inset',
            // With no body rows the sticky <thead> has nothing to stick within, so the table itself sticks.
            props.stickyHeader && props.showHeader && (showEmpty || showForbidden || showError)
              ? 'sticky top-0 z-10'
              : '',
          ]"
          :style="{
            ...columnSizeVars,
            ...measuredColumnSizeVars,
            ...dynamicSizeVars,
            ...(computedTableWidth ? { width: computedTableWidth } : {}),
            ...(minTableWidth ? { minWidth: minTableWidth } : {}),
            '--table-row-height':
              effectiveRowHeight != null
                ? `${effectiveRowHeight}px`
                : props.compact
                  ? 'var(--table-row-height-compact, 1.5625rem)'
                  : props.dense
                    ? 'var(--table-row-height-dense, 2.25rem)'
                    : 'var(--table-row-height-normal, 2.75rem)',
          }"
          data-test="o2-table"
          :data-test-loading="heldLoading ? 'true' : 'false'"
          :aria-busy="coldLoading || refetchBusy ? 'true' : undefined"
        >
          <!-- ── Header ───────────────────────────────────────── -->
          <OTableHeader
            v-if="props.showHeader"
            :header-groups="table.getHeaderGroups()"
            :table="table"
            :column-order="columnOrder"
            :selection-multiple="selection.isMultiple.value"
            :show-select-all="showSelectAll"
            :is-all-selected="selection.isAllSelected()"
            :is-indeterminate="selection.isIndeterminate()"
            :expansion-enabled="expansion.isEnabled.value"
            :enable-row-reorder="props.enableRowReorder"
            :enable-column-reorder="props.enableColumnReorder"
            :wrap="props.wrap"
            :pinned-first-column="props.pinnedFirstColumn"
            :enable-column-resize="props.enableColumnResize"
            :enable-column-filter="props.enableColumnFilter"
            :enable-column-format="props.enableColumnFormat"
            :is-resizing="columnMgmt.isResizing.value"
            :sorting-enabled="sorting.isEnabled.value"
            :sort-by="sorting.activeSortBy.value ?? undefined"
            :sort-order="sorting.activeSortOrder.value ?? undefined"
            :sort-field-map="props.sortFieldMap"
            :get-sort-icon="sorting.getSortIcon"
            :sort-disabled="props.sortDisabled"
            :sort-disabled-reason="props.sortDisabledReason"
            :sticky-header="props.stickyHeader"
            :bordered="props.bordered"
            :dense="props.dense"
            :compact="props.compact"
            :pivot-header-levels="props.pivotHeaderLevels"
            :pivot-row-columns="props.pivotRowColumns"
            :sticky-col-totals="props.stickyColTotals"
            @toggle-all-rows="!staleDimmed && selection.toggleAllRows()"
            @sort="sorting.handleSort"
            @update:column-order="
              (order: string[]) => {
                userReorderedColumns = true;
                columnOrder = order;
                emit('column-order-change', order);
              }
            "
            @drag-start="columnMgmt.onDragStart"
            @drag-end="columnMgmt.onDragEnd"
            @resize-start="freezeFlexColumns"
            @close-column="(col: any) => emit('close-column', col)"
            @format-column="(colId: string) => emit('format-column', colId)"
          />

          <!-- ── Skeleton Body (loading with no existing data) ───── -->
          <OTableLoading
            v-if="showSkeleton"
            :rows="skeletonRowCount"
            :table-columns="table.getVisibleLeafColumns()"
            :selection-enabled="selection.isEnabled.value"
            :expansion-enabled="expansion.isEnabled.value"
            :enable-row-reorder="props.enableRowReorder"
            :bordered="props.bordered"
          />

          <!-- ── Body ─────────────────────────────────────────── -->
          <OTableBody
            v-else-if="!coldLoading && !showEmpty && !showError"
            :class="['transition-opacity', staleDimmed ? 'opacity-60' : '']"
            :data-test-stale="staleRows ? 'true' : undefined"
            :rows="bodyRows"
            :sections="sectionsEnabled ? rowSections : undefined"
            :table="table"
            :clickable="isRowClickable"
            :selection-enabled="selection.isEnabled.value"
            :selection-multiple="selection.isMultiple.value"
            :is-row-selected-fn="(row: TData) => selection.isRowSelected(row)"
            :is-row-selectable="props.isRowSelectable"
            :expansion-enabled="expansion.isEnabled.value"
            :is-expanded-fn="(row: TData) => expansion.isExpanded(row)"
            :get-row-expansion-enabled="props.getRowExpansionEnabled"
            :highlight-text="props.highlightText"
            :should-highlight-column="highlighting.shouldHighlightColumn"
            :get-highlighted-html="highlighting.getHighlightedHtml"
            :wrap="props.wrap"
            :dense="props.dense"
            :compact="props.compact"
            :bordered="props.bordered"
            :striped="props.striped"
            :row-class="resolvedRowClass as any"
            :active-row-index="props.activeRowIndex"
            :row-style-fn="props.getRowStyle"
            :get-status-bar-color="props.getRowStatusColor"
            :enable-cell-copy="props.enableCellCopy"
            :loading="props.loading"
            :get-cell-style="props.getCellStyle as any"
            :get-pivot-merge="
              props.pivotRowColumns && props.pivotRowColumns.length ? getPivotMerge : undefined
            "
            :enable-row-reorder="props.enableRowReorder"
            :disable-row-reorder="props.disableRowReorder"
            :global-filter-active="!!globalFilterLocal"
            :row-key="props.rowKey"
            :virtual-rows="isVirtual ? virtualRows : undefined"
            :row-index-offset="rowModelWindowed ? rowWindowStart : 0"
            :total-size="isVirtual ? totalSize : undefined"
            :base-offset="isVirtual ? baseOffset : undefined"
            :measure-element="isVirtual ? measureElement : undefined"
            :measure-row-element="isVirtual && useDynamicRowHeight ? measureRowElement : undefined"
            :dynamic-row-height="isVirtual && useDynamicRowHeight"
            @toggle-selection="(row: TData) => !staleDimmed && selection.toggleRow(row)"
            @toggle-expansion="expansion.toggleRow"
            @row-click="
              (row: TData, evt: MouseEvent) => {
                const canExpand =
                  typeof props.expandOnRowClick === 'function'
                    ? props.expandOnRowClick(row)
                    : props.expandOnRowClick;
                if (canExpand) expansion.toggleRow(row);
                emit('row-click', row, evt);
              }
            "
            @row-reorder="(data: TData[]) => !staleDimmed && emit('row-reorder', data)"
            @row-dblclick="(row: TData, evt: MouseEvent) => emit('row-dblclick', row, evt)"
            @row-auxclick="(row: TData, evt: MouseEvent) => emit('row-auxclick', row, evt)"
            @row-mouseenter="(row: TData, evt: MouseEvent) => emit('row-mouseenter', row, evt)"
            @row-mouseleave="(row: TData) => emit('row-mouseleave', row)"
            @cell-click="(params: any) => emit('cell-click', params)"
            @cell-contextmenu="(params: any) => !staleDimmed && emit('cell-contextmenu', params)"
          >
            <!-- Pass through named cell slots from parent (only for columns where parent provides a slot) -->
            <template
              v-for="col in cellSlotColumns"
              :key="`cell-${col.id}`"
              #[`cell-${col.id}`]="slotProps"
            >
              <slot
                :name="`cell-${col.id}`"
                :row="slotProps.row"
                :value="slotProps.value"
                :column="slotProps.column"
                :index="slotProps.index"
              />
            </template>
            <template v-if="rowActionsColumnId" #[`cell-${rowActionsColumnId}`]="slotProps">
              <slot
                v-if="slots['row-actions'] && (props.rowActionsSlot?.(slotProps.row) ?? true)"
                name="row-actions"
                :row="slotProps.row"
                :index="slotProps.index"
              />
              <OTableRowActions
                v-else
                :actions="props.rowActions ?? []"
                :row="slotProps.row"
                :index="slotProps.index"
                :more-data-test="props.rowActionsMoreDataTest"
              />
            </template>
            <template
              v-for="col in linkColumns"
              :key="`link-${col.id}`"
              #[`cell-${col.id}`]="slotProps"
            >
              <ONameLinkCell
                :to="col.meta?.link?.(slotProps.row)"
                :data-test="col.meta?.link?.(slotProps.row) ? nameLinkDataTest : undefined"
              >
                {{ linkCellText(col, slotProps.value, slotProps.row) }}
              </ONameLinkCell>
            </template>

            <!-- Expansion slot -->
            <template v-if="slots.expansion" #expansion="expSlotProps">
              <slot name="expansion" :row="expSlotProps.row" />
            </template>

            <template v-if="slots['body-start']" #body-start>
              <slot name="body-start" />
            </template>

            <template v-if="slots['body-end']" #body-end>
              <slot name="body-end" />
            </template>

            <!-- Section heading row -->
            <template v-if="slots['group-header']" #group-header="ghProps">
              <slot name="group-header" :section-key="ghProps.sectionKey" :rows="ghProps.rows" />
            </template>

            <!-- Tree-mode warning row slot -->
            <template v-if="slots['tree-warning']" #tree-warning="warnSlotProps">
              <slot name="tree-warning" :row="warnSlotProps.row" />
            </template>

            <!-- Per-cell hover-action overlay slot -->
            <template v-if="slots['cell-hover-actions']" #cell-hover-actions="caProps">
              <slot
                name="cell-hover-actions"
                :row="caProps.row"
                :column="caProps.column"
                :value="caProps.value"
                :active="caProps.active"
                :menu="caProps.menu"
                :close="caProps.close"
              />
            </template>

            <!-- Inline actions beside the copy button -->
            <template v-if="slots['copy-actions']" #copy-actions="ccaProps">
              <slot
                name="copy-actions"
                :column-id="ccaProps.columnId"
                :row="ccaProps.row"
                :value="ccaProps.value"
              />
            </template>
          </OTableBody>

          <!-- ── Footer (sticky totals row) ─────────────────────── -->
          <tfoot
            v-if="
              table
                .getFooterGroups()
                .some((fg) => fg.headers.some((h) => h.column.columnDef.footer))
            "
            data-test="o2-table-footer"
            class="sticky bottom-0 z-10"
          >
            <tr
              v-for="footerGroup in table.getFooterGroups()"
              :key="footerGroup.id"
              class="bg-table-header-bg"
            >
              <!-- Expand placeholder -->
              <th v-if="expansion.isEnabled.value" class="w-0 px-0" />
              <!-- Selection placeholder -->
              <th v-if="selection.isMultiple.value" class="w-0" />
              <!-- Drag handle placeholder -->
              <th v-if="props.enableRowReorder" class="w-0 px-0" />
              <th
                v-for="header in footerGroup.headers"
                :key="header.id"
                :colspan="header.colSpan"
                :data-test="`o2-table-footer-cell-${header.id}`"
                :class="[
                  'text-text-body px-2 py-1 text-left text-xs',
                  'border-table-header-border border-t',
                  (header.column.columnDef.meta as any)?.align === 'center' ? 'text-center' : '',
                  (header.column.columnDef.meta as any)?.align === 'right' ? 'text-right' : '',
                ]"
                :style="{
                  width: `var(--header-${header.id.replace(/[^a-zA-Z0-9]/g, '-')}-size)`,
                  ...(header.column.getIsPinned?.() === 'right'
                    ? {
                        position: 'sticky',
                        right: `${header.column.getAfter?.('right') ?? 0}px`,
                        zIndex: 20,
                        boxShadow: 'var(--shadow-sticky-right)',
                      }
                    : {}),
                }"
              >
                <FlexRender
                  v-if="!header.isPlaceholder"
                  :render="header.column.columnDef.footer"
                  :props="header.getContext()"
                />
              </th>
            </tr>
          </tfoot>

          <!-- ── Pivot grand-total row (sticky <tfoot>) ── -->
          <tfoot
            v-if="stickyTotalRows.length"
            data-test="o2-table-pivot-total-foot"
            :class="props.stickyRowTotals ? 'o2-pivot-total-sticky sticky bottom-0 z-10' : ''"
          >
            <tr
              v-for="(totalRow, totalIndex) in stickyTotalRows"
              :key="`pivot-total-row-${totalIndex}`"
              class="bg-table-header-bg"
            >
              <td
                v-for="col in props.columns"
                :key="`pivot-total-${col.id}`"
                :data-test="`o2-table-pivot-total-cell-${col.id}`"
                class="text-text-body bg-table-header-bg border-table-header-border border-t px-2 py-1 text-xs"
                :class="[
                  (col.meta as any)?.align === 'right'
                    ? 'text-right'
                    : (col.meta as any)?.align === 'center'
                      ? 'text-center'
                      : 'text-left',
                  props.stickyColTotals && (col.meta as any)?._isTotalColumn ? 'font-semibold' : '',
                  calcRowCellClass(col, totalRow),
                ]"
                :style="pivotTotalCellStyle(col)"
              >
                {{ pivotTotalCell(col, totalRow) }}
              </td>
            </tr>
          </tfoot>
        </table>

        <!-- ── Access Denied State ───────────────────────────── -->
        <OTableEmpty v-if="showForbidden" :floor="!props.fillHeight" data-test="o2-table-forbidden">
          <OEmptyState
            v-if="Array.isArray(props.forbidden)"
            size="hero"
            preset="no-access"
            :title="t('featureLock.toastTitle')"
            :description="
              props.forbidden.length
                ? t('featureLock.toastMessage', {
                    features: raw(featureNames(props.forbidden)),
                  })
                : t('featureLock.toastMessageGeneric')
            "
            data-test="o2-table-license-denied"
          />
          <component
            :is="forbiddenState"
            v-else-if="forbiddenState"
            :resource="props.forbiddenResource"
          />
          <OEmptyState v-else size="hero" preset="no-access" />
        </OTableEmpty>

        <!-- ── Empty State ───────────────────────────────────── -->
        <OTableEmpty v-else-if="showEmpty" :message="props.emptyMessage" :floor="!props.fillHeight">
          <template v-if="slots.empty" #default>
            <slot name="empty" />
          </template>
        </OTableEmpty>

        <!-- ── Custom loading slot (overlay) ───────────────────── -->
        <div
          v-if="showSkeleton && slots.loading"
          class="bg-surface-base/70 absolute inset-0 z-10 flex items-center justify-center"
          data-test="o2-table-loading-slot"
        >
          <slot name="loading" />
        </div>

        <!-- ── Error State ────────────────────────────────────── -->
        <OTableError
          v-if="showError"
          :message="props.error ?? ''"
          @retry="
            emit('retry');
            emit('pagination-change', {
              page: pagination.currentPage.value,
              size: pagination.pageSize.value,
            });
          "
        >
          <template v-if="slots.error" #default="errProps">
            <slot name="error" v-bind="errProps" />
          </template>
        </OTableError>
      </div>

      <!-- A caller-drawn pager replaces the built-in bar and is kept with pagination off, where it may still carry a row count. -->
      <div v-if="slots['pagination-bar']" data-test="o2-table-pagination-bar">
        <slot
          name="pagination-bar"
          :current-page="pagination.currentPage.value"
          :page-size="pagination.pageSize.value"
          :total-pages="pagination.totalPages.value"
          :total-rows="pagination.totalCount.value"
          :is-first-page="pagination.isFirstPage.value"
          :is-last-page="pagination.isLastPage.value"
          :set-page-size="pagination.setPageSize"
          :first-page="pagination.firstPage"
          :prev-page="pagination.prevPage"
          :next-page="pagination.nextPage"
          :last-page="pagination.lastPage"
        />
      </div>

      <OTablePagination
        v-else-if="pagination.isEnabled.value"
        position="bottom"
        :current-page="pagerView.currentPage"
        :total-pages="pagerView.totalPages"
        :total-count="pagerView.totalCount"
        :total-count-exact="props.totalCountExact"
        :page-size="pagerView.pageSize"
        :page-size-options="pagination.pageSizeOptions.value"
        :showing-from="pagerView.showingFrom"
        :showing-to="pagerView.showingTo"
        :is-first-page="pagerView.isFirstPage"
        :is-last-page="pagerView.isLastPage"
        :loading="coldLoading"
        :pending="heldLoading"
        :stale="staleDimmed"
        :selected-count="selection.selectedCount.value"
        :bordered="props.paginationBordered"
        :range-hidden="showError"
        @update:page-size="pagination.setPageSize"
        @first-page="pagination.firstPage"
        @prev-page="pagination.prevPage"
        @next-page="pagination.nextPage"
        @last-page="pagination.lastPage"
      >
        <template v-if="slots['selection-actions']" #selection-actions>
          <slot name="selection-actions" />
        </template>
        <template v-if="slots['footer-note']" #footer-note>
          <slot name="footer-note" />
        </template>
      </OTablePagination>
    </div>
    <!-- /bordered wrapper -->
    <OTableOverflowTooltip v-if="cellOverflowTooltip" :state="overflowTooltip" />
  </div>
</template>

<style scoped>
/* Symmetric edge inset (SPACING_AUDIT.md §7). The first and last real cell of
   every row are inset 1rem so a table's content aligns to the same 1rem grid
   line as the page header, on BOTH edges — while the per-cell row dividers
   (border-b on each td) still span the full table width, so separators stay
   full-bleed. Targeted by the data-test prefix so full-width colspan rows
   (expanded / tree-warning) are untouched, and the invisible trailing __spacer__
   column is excluded so the right inset lands on real content. A leading
   checkbox/expand/drag gutter is excluded from the left rule — that gutter cell
   already supplies the left inset itself; padding it would squish its icon. */
.o2-table--edge-inset
  :deep(
    th[data-test^="o2-table-th-"]:first-child:not([data-test="o2-table-th-select"]):not(
        [data-test="o2-table-th-expand"]
      ):not([data-test="o2-table-th-drag"])
  ),
.o2-table--edge-inset :deep(td[data-test^="o2-table-cell-"]:first-child) {
  padding-left: var(--spacing-table-edge);
}
.o2-table--edge-inset
  :deep(th[data-test^="o2-table-th-"]:last-child:not([data-test="o2-table-th-__spacer__"])),
.o2-table--edge-inset
  :deep(td[data-test^="o2-table-cell-"]:last-child:not([data-test="o2-table-cell-__spacer__"])) {
  padding-right: var(--spacing-table-edge);
}

/* keep(lib-override:o2-table-modifiers): `.o2-table` / `.o2-row-md` /
   `.o2-table-header-sticky` are a PUBLIC modifier API — call sites put them on
   <OTable>, so they land on this component's root (attr fallthrough), but every
   declaration targets OTable's OWN th/td/thead, which OTableHeader /
   OTableBodyCell render. That is why they live here behind :deep() instead of
   as template utilities: no call site owns the DOM being styled. Scoping adds
   [data-v] to the root compound only, which the root already carries.
   Consumers: settings/DiscoveredServices.vue, plugins/logs/DetailTable.vue,
   plugins/logs/SearchJobInspector.vue. */
.o2-table :deep(th),
.o2-table :deep(td) {
  padding: 0 0.3125rem !important;
  height: 2.25rem;
}

.o2-table.o2-row-md :deep(th),
.o2-table.o2-row-md :deep(td) {
  height: 2.25rem !important;
}

.o2-table :deep(tr td) {
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel row divider must not scale with text or it smears at fractional zoom */
  border-bottom: 1px solid var(--color-card-glass-border) !important;
}

/* keep(lib-override:o2-table-hide-header): public modifier, same shape as the
   block above — `thead` is this component's own render, and the class is passed
   in by components/queries/QueryList.vue. */
.o2-table-hide-header :deep(thead) {
  display: none;
}

.o2-table-header-sticky :deep(thead) {
  position: sticky;
  top: 0;
  z-index: 1000;
}
</style>
