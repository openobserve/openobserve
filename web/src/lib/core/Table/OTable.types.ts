// Copyright 2026 OpenObserve Inc.

import type { I18nText } from "@/types/i18n";
import type { ForbiddenState } from "@/utils/featureGate";

import type { Component, ComputedRef, InjectionKey, Ref } from "vue";
import type { RouteLocationRaw } from "vue-router";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { Row, Table } from "@tanstack/vue-table";
import type { StatTone } from "@/lib/data/StatStrip/OStatStrip.types";
import type { TooltipSide } from "@/lib/overlay/Tooltip/OTooltip.types";

// ─── Row rail / row tone ─────────────────────────────────────────
/**
 * Colour of a row's left rail. `StatTone` so a rail matches the `OStatStrip`
 * tile that filters to it, plus the five alert priorities, which are their own
 * semantic ramp (`--color-priority-p*`) rather than a status tone — a P1 row is
 * not "an error", it is a P1.
 */
export type RowRailTone = StatTone | "amber" | "p1" | "p2" | "p3" | "p4" | "p5";

/** How a row is de-emphasised. One value today; a union so it can grow. */
export type RowTone = "muted";

// ─── Body sections ───────────────────────────────────────────────
/**
 * One contiguous run of body rows under a shared heading.
 *
 * Sections are a RENDERING grouping, not a second sort: rows keep the order the
 * active sort gave them, and are only gathered so each section is contiguous.
 * `rows` is what survived filtering and pagination, so a section's own total
 * belongs to the caller, which is the only side that knows the unpaginated set.
 */
export interface OTableSection<TData = any> {
  key: string;
  rows: Row<TData>[];
}

/**
 * Tone → utility classes for the rail. The rail paints the row's FIRST cell
 * (an extra `<td>` would add a phantom column and misalign every cell under
 * `table-fixed`), so it is expressed as a child variant on the `<tr>`.
 */
export const ROW_RAIL_TONE_CLASS: Record<RowRailTone, string> = {
  p1: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-priority-p1",
  p2: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-priority-p2",
  p3: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-priority-p3",
  p4: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-priority-p4",
  p5: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-priority-p5",
  // Status tones use the SAME tokens as the matching OStatCard tone, so a rail
  // and the stat tile that filters to it are provably one colour.
  success: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-icon-chip-success-text",
  warning: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-icon-chip-warning-text",
  error: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-icon-chip-error-text",
  info: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-icon-chip-info-text",
  primary: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-icon-chip-primary-text",
  orange: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-icon-chip-orange-text",
  blue: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-badge-blue-soft-text",
  teal: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-badge-teal-soft-text",
  purple: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-badge-purple-soft-text",
  neutral: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-border-default",
  // The amber of a Coverage gap chip, so a gap row's rail matches its chip.
  amber: "[&>td:first-child]:border-s-4 [&>td:first-child]:border-s-badge-amber-soft-text",
};

/** Tone → utility classes for a de-emphasised row. */
export const ROW_TONE_CLASS: Record<RowTone, string> = {
  muted: "bg-surface-panel text-text-secondary",
};

// ─── Cell hover-actions context ──────────────────────────────────
/**
 * Single-active-cell hover model shared by OTable → OTableBodyCell via
 * provide/inject, so a consumer's hover overlay renders for one cell at a time.
 * `enabled` is false when no `#cell-hover-actions` slot is present, letting
 * cells skip the mouse bookkeeping entirely.
 */
export interface OTableCellActionsContext {
  activeCellKey: Readonly<Ref<string | null>>;
  setActiveCell: (key: string | null) => void;
  enabled: ComputedRef<boolean>;
  /** `cellActionsInRow`: with no room above a cell the toolbar goes beside it, not over the next row. */
  inRow: ComputedRef<boolean>;
}

export const OTableCellActionsKey: InjectionKey<OTableCellActionsContext> =
  Symbol("OTableCellActions");

// ─── Stale rows context ──────────────────────────────────────────
/** True while kept rows are dimmed during a refetch; controls that act on those rows read it to disable themselves. */
export const OTableStaleKey: InjectionKey<Readonly<Ref<boolean>>> = Symbol("OTableStale");

/** `focusToolbar` on: one roving tab stop across the cells, and the cell keyboard focus returns to. */
export interface OTableFocusToolbarContext {
  enabled: ComputedRef<boolean>;
  /** The cell that holds the table's one tab stop; `null` until a cell is focused. */
  current: Ref<string | null>;
  /** The first rendered row's first cell: the tab stop while `current` is unset or scrolled away. */
  fallback: Ref<string | null>;
  /** Re-reads `fallback` from the rendered rows; cells call it as they mount and unmount. */
  refresh: (table: Element | null) => void;
  /** A row's 0-based position across pages, so a checkbox's name follows what the reader sees. */
  positionOf: (rowId: string) => number | undefined;
}

export const OTableFocusToolbarKey: InjectionKey<OTableFocusToolbarContext> =
  Symbol("OTableFocusToolbar");

/** Lets a control inside a cell's toolbar name the cell as where focus goes back to (the toolbar unmounts on blur). */
export const OTableToolbarOwnerKey: InjectionKey<() => HTMLElement | null> =
  Symbol("OTableToolbarOwner");

// ─── Cut-off cell tooltip context ────────────────────────────────
/** A body cell reports hover; OTable shows one shared tooltip, only when that cell's text is cut. */
export interface OTableOverflowTooltipContext {
  /** `toolbarSide` reports where the cell's hover toolbar sits, so the tooltip opens on the other side. */
  enter: (cell: HTMLElement, toolbarSide?: () => TooltipSide | null) => void;
  leave: () => void;
}

export const OTableOverflowTooltipKey: InjectionKey<OTableOverflowTooltipContext> =
  Symbol("OTableOverflowTooltip");

/** The shared tooltip's state, read only inside its own component so a change never re-renders the table. */
export interface OTableOverflowTooltipState {
  anchor: Ref<HTMLElement | null>;
  text: Ref<string>;
  side: Ref<TooltipSide>;
  onOpenChange: (open: boolean) => void;
}

/** Marks an element inside a cell that clips its own text (slot wrapper, copy value). */
export const TABLE_CELL_CLIP_ATTR = "data-o2-cell-clip";

// ─── Shared column size constants ────────────────────────────────
/**
 * Fixed width (px) of the auto-rendered selection-checkbox column. Imported by
 * OTableHeader/OTableBodyRow/OTableLoading so the three stay in sync. The box's
 * left inset is the shared `--spacing-table-edge` token (applied in inline
 * style), the same edge line the first data column and toolbar search bar use.
 */
export const TABLE_CHECKBOX_COL_SIZE = 44;
/** Width (px) of the expand-chevron column, the left gutter a left-pinned column must clear. */
export const TABLE_EXPAND_COL_SIZE = 24;
/**
 * Fixed width (px) of the row-index ("#") column. Fits a 4-digit number at
 * text-xs after the `--spacing-table-edge` left inset (14px) + right padding.
 * Paired with `tabular-nums` on the cell so every digit is the same advance
 * width — otherwise a proportional font makes wide-glyph values (209, 200) clip
 * to "2…" while narrow ones (215) fit, at the same column width.
 */
export const TABLE_INDEX_COL_SIZE = 56;

export const COL = {
  name: 200,
  firstName: 130,
  lastName: 130,
  email: 220,
  description: 300,
  status: 100,
  toggle: 80,
  date: 200,
  // Full "YYYY-MM-DD HH:mm:ss" timestamps — predictable, so fix their width.
  createdAt: 200,
  updatedAt: 200,
  dateAbsolute: 160,
  // LLM_EVENT_TIME_FORMAT ("MMM d, HH:mm"): its widest value, "May 20, 00:00", plus the cell insets.
  eventTime: 120,
  duration: 120,
  frequency: 130,
  type: 180,
  streamType: 120,
  streamName: 180,
  method: 80,
  count: 90,
  sizeBytes: 130,
  url: 220,
  template: 180,
  owner: 220,
  folder: 150,
  role: 160,
  authType: 100,
  token: 200,
  cron: 160,
  price: 110,
  defaultModel: 180,
  version: 100,
  // Synthetic monitoring
  responseTime: 90,
  uptime: 130,
  locations: 120,
  interval: 72,
  steps: 72,
  assertions: 90,
  lastCheck: 100,
  history: 180,
} as const;

// ── Column Definition ────────────────────────────────────────────

export interface OTableColumnMeta {
  /**
   * Text alignment for header and body cells. The documented values are
   * "left" | "center" | "right"; `(string & {})` keeps their autocomplete while
   * accepting the widened `string` that TS infers from untyped column literals.
   */
  align?: "left" | "center" | "right" | (string & {});
  /** Additional class applied to the <th> */
  headerClass?: string;
  /**
   * A second, smaller line under the header label — for the technical name of a
   * column whose label is plain English ("Slow calls" / `p95`). Non-translatable
   * identifiers go through `raw()`.
   */
  headerSubLabel?: I18nText;
  /** Hover tooltip on the header, explaining what the column measures. */
  headerTooltip?: I18nText;
  /** Additional class applied to the <td> */
  cellClass?: string;
  /**
   * Mark this as the primary "name" column. The record-name column renders at
   * weight 500 — enough to separate it from metadata columns (which stay 400 /
   * --text-3) without the "wall of bold". Only affects default-rendered cells;
   * custom `cell` renderers style their own.
   */
  isName?: boolean;
  /** Format function applied to cell value before rendering */
  format?: (value: any, row: any) => any;
  /**
   * Elastic column: no explicit width, so it absorbs the leftover. In a
   * `horizontalScroll` table it is content-sized — it grows to its longest
   * value and the table scrolls.
   */
  autoWidth?: boolean;
  /**
   * Bounded elastic column: absorbs the leftover like `autoWidth`, but stays
   * inside the container and ellipsis-truncates. Set alongside `autoWidth`.
   */
  fillRemaining?: boolean;
  /** `false` keeps this column out of the table's cut-off tooltip; set it on columns that hold secrets. */
  cellOverflowTooltip?: boolean;
  /** Show the per-column "format this column" icon (requires `enableColumnFormat` on OTable) */
  formattable?: boolean;
  /** Buttons the actions column is sized for. Ignored when the table has `rowActions`. */
  actionCount?: number;
  /** Renders the cell as a link that opens the item. Return undefined for a row that cannot be opened. */
  link?: (row: any) => RouteLocationRaw | (() => void) | undefined;
  /** Arbitrary metadata for custom cell renderers */
  [key: string]: any;
}

// ── Row actions ──────────────────────────────────────────────────

/** A value, or one read from the row. */
export type OTableRowValue<T, TData = any> = T | ((row: TData) => T);

export type OTableRowActionTone = "destructive" | "success";

/** `"more"` is the menu trigger, asked when the action sits inside the menu. */
export type OTableRowActionPlacement = "inline" | "menu" | "more";

export interface OTableRowActionMark {
  /** Names the marked part: the button tooltip, the menu dot tooltip, or the menu trigger. */
  label?: I18nText;
  dataTest?: string;
}

/** One choice inside a row action that offers several. */
export interface OTableRowActionItem {
  id: string;
  label: I18nText;
  description?: I18nText;
  /** `true`, or the reason shown under the item. */
  disabled?: boolean | I18nText;
  onSelect: () => void;
}

export interface OTableRowAction<TData = any> {
  /** "edit" and "delete" are placed first and last; any other id is the item's own action. */
  id: string;
  label: OTableRowValue<I18nText, TData>;
  icon: OTableRowValue<IconName, TData>;
  /** Required unless `items` is set; unused then, each item has its own. */
  onSelect?: (row: TData) => void;
  visible?: (row: TData) => boolean;
  /** Choices of this action; it shows only when at least one is returned. One runs directly, more open a menu. */
  items?: (row: TData) => OTableRowActionItem[];
  /** `true`, or the reason shown in the tooltip. */
  disabled?: (row: TData) => boolean | I18nText;
  /** Keeps this action inline when more than three exist. At most two are honoured. */
  inline?: boolean | ((row: TData) => boolean);
  /** Colour of the button. `id: "delete"` is destructive without it. */
  tone?: OTableRowValue<OTableRowActionTone | undefined, TData>;
  /** Row shortcut this action answers (`data-row-action`), also from inside the menu. Defaults to `id`. */
  shortcut?: OTableRowValue<string, TData>;
  /** A spinner replaces the button while true; the mark names it. */
  loading?: (row: TData) => boolean | OTableRowActionMark;
  /** A dot on the action, for example a kept unsaved copy. */
  badge?: (row: TData, placement: OTableRowActionPlacement) => boolean | OTableRowActionMark;
  /** Full data-test for the inline button; the menu item appends "-menu". */
  dataTest?: (row: TData, index: number) => string;
}

export interface OTableColumnDef<TData = any> {
  /** Unique column identifier (used as accessorKey when accessorKey not explicitly set) */
  id: string;
  /** Header display text or render function. `raw()` for a glyph or empty header. */
  header: I18nText | Component;
  /** Key in the data row object */
  accessorKey?: string;
  /** Custom accessor function (receives the full row) */
  accessorFn?: (row: TData) => any;
  /** Custom cell renderer — component or render function */
  cell?: string | Component;
  /** Column width hint in px (translated to rem) */
  size?: number;
  minSize?: number;
  maxSize?: number;
  /** Can the user sort by this column? */
  sortable?: boolean;
  /** Where client sorting puts rows whose value is undefined; "first"/"last" hold in both directions. */
  sortUndefined?: "first" | "last" | false | -1 | 1;
  /** Ascending row comparator for client sorting; descending reverses it. */
  sortingFn?: (a: TData, b: TData) => number;
  /** Can the user filter by this column? */
  filterable?: boolean;
  /** Can the user resize this column? */
  resizable?: boolean;
  /** Can the user pin this column? */
  pinnable?: boolean;
  /** Pin this column to the left or right edge */
  pinned?: "left" | "right" | false;
  /** Can the user hide/close this column? */
  hideable?: boolean;
  /** Action columns (no data, just buttons/icons) get compact styling */
  isAction?: boolean;
  /** Footer display text or aggregate */
  footer?: string | Component;
  /** Aggregate function for footer */
  aggregate?: "sum" | "avg" | "count" | "min" | "max";
  /** Metadata for styling and custom behavior */
  meta?: OTableColumnMeta;
}

// ── Pagination ────────────────────────────────────────────────────

export interface OTablePaginationParams {
  page: number;
  size: number;
}

// ── Sort ──────────────────────────────────────────────────────────

export interface OTableSortParams {
  column: string;
  order: "asc" | "desc";
}

// ── Filter ────────────────────────────────────────────────────────

export interface OTableFilterParams {
  [columnId: string]: any;
}

// ── Selection ─────────────────────────────────────────────────────

export type OTableSelectionMode = "none" | "single" | "multiple";

// ── Expansion ─────────────────────────────────────────────────────

export type OTableExpansionMode = "none" | "single" | "multiple" | "tree";

// ── Pagination mode ───────────────────────────────────────────────

export type OTablePaginationMode = "client" | "server" | "none";

// ── Sorting mode ──────────────────────────────────────────────────

export type OTableSortingMode = "client" | "server" | "none";

// ── Filter mode ───────────────────────────────────────────────────

export type OTableFilterMode = "client" | "server";

// ── Main Props ────────────────────────────────────────────────────

export interface OTableProps<TData = any> {
  // ── Data ──
  /** Row data array (for client-side pagination/sorting) */
  data: TData[];
  /** Column definitions */
  columns: OTableColumnDef<TData>[];
  /** Row actions the table draws in its actions column; a `#cell-<actions column id>` slot wins. */
  rowActions?: OTableRowAction<TData>[];
  /** data-test of the row's "more actions" trigger. Default `o2-table-row-more-actions`. */
  rowActionsMoreDataTest?: string | ((row: TData, index: number) => string);
  /** Rows whose actions are drawn by the `#row-actions` slot. With the slot and no prop: every row. */
  rowActionsSlot?: (row: TData) => boolean;

  // ── Pagination ──
  pagination?: OTablePaginationMode;
  /** Default page size (client-side) or current page size (server-side) */
  pageSize?: number;
  /** Available page size options */
  pageSizeOptions?: number[];
  /** Current page index (1-based, for server-side v-model) */
  currentPage?: number;
  /** Total record count (required for server-side pagination) */
  totalCount?: number;
  /** False when totalCount is a lower bound. The footer adds `+` and omits Last page. */
  totalCountExact?: boolean;
  /** When true, the page index is NOT reset when the data array changes (e.g. on row expand/collapse). Defaults to false. */
  keepPageOnDataChange?: boolean;

  // ── Sorting ──
  sorting?: OTableSortingMode;
  /** Active sort column id (server-side) */
  sortBy?: string;
  /** Active sort direction (server-side) */
  sortOrder?: "asc" | "desc";
  /** Maps TanStack column id → backend field name for server-side sort */
  sortFieldMap?: Record<string, string>;
  sortClearable?: boolean;
  sortDisabled?: boolean;
  sortDisabledReason?: I18nText;

  // ── Filtering ──
  /** Global search/filter text */
  globalFilter?: string;
  /** Placeholder for global filter input */
  globalFilterPlaceholder?: I18nText;
  /** Show built-in global filter search bar (default: true) */
  showGlobalFilter?: boolean;
  filterMode?: OTableFilterMode;

  // ── Selection ──
  selection?: OTableSelectionMode;
  /** Selected row ids (v-model) */
  selectedIds?: string[];
  /** Per-row predicate: return false to disable that row's selection checkbox
   *  (renders with `cursor: not-allowed` and ignores toggles). E.g. block bulk
   *  selection of the root user in IAM. */
  isRowSelectable?: (row: TData) => boolean;
  /** Field used as unique row identifier, or a resolver for rows that have no
   *  naturally unique field. Pass a resolver when the obvious candidate can
   *  repeat across rows (e.g. log hits sharing a `_timestamp`), otherwise every
   *  row with the same value expands/selects as one. */
  rowKey?: string | ((row: TData) => string);

  // ── Expansion ──
  expansion?: OTableExpansionMode;
  /** Expanded row ids (v-model) */
  expandedIds?: string[];
  /** Per-row predicate: return false to hide the expand button for that row */
  getRowExpansionEnabled?: (row: TData) => boolean;
  /** When true or a per-row predicate, clicking a row also toggles expansion */
  expandOnRowClick?: boolean | ((row: TData) => boolean);
  /** For tree/grouping: returns sub-rows of a given row */
  getSubRows?: (row: TData) => TData[];

  // ── Body sections ──
  /**
   * Section key for a row, or null to leave it out of every section. Setting
   * this turns on section rendering: rows are gathered so each key is
   * contiguous and `#group-header` is rendered above each run.
   *
   * Ignored under `virtualScroll` and `enableRowReorder` — a sticky heading has
   * no fixed row to hang off in a virtualised body, and dragging a row between
   * sections would imply a reorder the caller cannot honour.
   */
  rowSection?: (row: TData) => string | null;
  /**
   * Section order, most important first. A key this does not name renders after
   * every key it does, in first-seen order — a new state stays visible rather
   * than disappearing because nobody listed it.
   */
  sectionOrder?: readonly string[];

  // ── Tree mode (parent + nested children, inline chevron, optional warning row) ──
  /**
   * Enables tree mode. When true, OTable flattens parents + their children
   * (when expanded) into the visible row list, renders an inline chevron in the
   * tree column, and optionally renders a warning row between a parent and its
   * children. State is managed internally; use `:expanded-ids` to control it.
   */
  tree?: boolean;
  /** Children accessor for tree mode (defaults to `row.children`). */
  getChildren?: (row: TData) => TData[] | undefined;
  /** Per-parent predicate — when true and the parent is expanded, OTable renders the `#tree-warning` slot row before its children. */
  getRowWarning?: (row: TData) => boolean;
  /** Id of the column that should host the inline chevron + indent. Defaults to the first non-action column. */
  treeColumnId?: string;

  // ── Virtual Scroll ──
  virtualScroll?: boolean;
  /**
   * Build the TanStack row model only for the virtualizer's visible window
   * instead of every data row. TanStack materializes a Row object per data row
   * regardless of virtual scroll (which only bounds DOM nodes), so very large
   * datasets (100k+ rows) freeze or OOM the tab without this. Applies only
   * while no client-side row transform needs the full model: requires
   * virtualScroll, pagination "none", non-client sorting, expansion "none"
   * (or single/multiple with `measureExpandedRows`), no wrap, no tree, and
   * deactivates while a column/global filter is set.
   */
  windowRowModel?: boolean;
  /**
   * Under virtual scroll, measure each rendered row together with its expanded
   * detail row, so a tall detail never shifts the rows below it. Expansion state
   * is keyed by `rowKey`, so this also lets `windowRowModel` stay on while rows
   * expand. Opt-in: it measures every rendered row from the DOM.
   */
  measureExpandedRows?: boolean;
  /** Fixed row height for virtual scroll calculations (default 48) */
  virtualScrollItemSize?: number;
  /**
   * Rows rendered beyond the visible window on each side while virtualizing
   * (default 100). Lower it (e.g. 10–20) for heavy rows / moderate datasets so
   * the DOM stays small; the default suits long, light lists that scroll fast.
   */
  overscan?: number;
  /** Container max height; falls back to parent height when not set */
  maxHeight?: string | number;

  // ── Column Features ──
  /**
   * Auto-render a fixed-width row-index ("#") column as the first data column.
   * OTable injects the column, fixes its width (TABLE_INDEX_COL_SIZE), and
   * numbers rows by their position (accounting for the page offset under
   * server-side pagination). Pages no longer need to declare a `#` column or
   * inject a `"#"` value into row data. Ignored if the caller already provides
   * a column with id `"#"`.
   */
  showIndex?: boolean;
  /**
   * Render the header's select-all checkbox. Set false when selection is
   * bounded (e.g. a comparison that accepts exactly two rows), where
   * "select all" cannot mean anything. The header cell itself is still
   * rendered so the body's selection gutter stays aligned.
   */
  showSelectAll?: boolean;
  enableColumnResize?: boolean;
  enableColumnReorder?: boolean;
  /**
   * Column id that is locked to the first position (e.g. the timestamp column in
   * logs). It cannot be picked up by a drag, and any reorder that would push it
   * out of slot 0 is normalised back. Only meaningful with `enableColumnReorder`.
   */
  pinnedFirstColumn?: string;
  enableColumnPin?: boolean;
  /** Show the per-column value-filter dropdown on `filterable` columns (client-side) */
  enableColumnFilter?: boolean;
  /** Show the per-column "format this column" icon on `formattable` columns */
  enableColumnFormat?: boolean;
  /** Initial column visibility */
  columnVisibility?: Record<string, boolean>;
  /**
   * Persist column widths and visibility to localStorage.
   * Requires `tableId` to be set. When both are present, column sizes and
   * visibility survive page reloads. Off by default.
   */
  persistColumns?: boolean;

  // ── Layout ──
  /** When false, table shrinks to fit its content instead of filling the container height (default: true) */
  fillHeight?: boolean;

  // ── Display ──
  /** While true, a table that has settled rows keeps them on screen, dimmed once the load is slow; otherwise it shows the skeleton after a delay. */
  loading?: boolean;
  /** Dim kept rows and disable actions on them during a slow refetch; turn off for live mode and same-window auto-refresh (default: true). */
  dimOnRefetch?: boolean;
  /** Show the skeleton on every load instead of keeping the last settled rows. */
  skeletonOnRefetch?: boolean;
  /** Skeleton rows while loading, when the caller already knows how many rows will land; keeps the first paint the loaded height. */
  skeletonRows?: number;
  /** Changing it drops the kept rows so the next load shows the skeleton; bind the folder or tab whose rows must not show under another. */
  loadingResetKey?: unknown;
  /** Draw the table's own progress line under the header while loading; turn off when the page draws one line for the whole region (default: true). */
  progressLine?: boolean;
  /** Data is arriving incrementally (SSE/WebSocket). Shows a pulsing indicator. */
  streaming?: boolean;
  error?: string | null;
  /**
   * The data this table lists was denied (403); feature keys mean a license denial. Shows the no-access state
   * instead of the first-run empty state, which would otherwise invite the
   * user to create something they are not allowed to create.
   */
  forbidden?: ForbiddenState;
  /** What the forbidden table lists, as the app's access state names it (an IAM resource key). */
  forbiddenResource?: string;
  /** Text shown when data is empty and not loading */
  emptyMessage?: I18nText;
  /** Content-sized tables keep a 300px empty-state floor unless false; a one-line empty slot sets false. */
  emptyFloor?: boolean;
  dense?: boolean;
  /** Short rows (`--table-row-height-compact`) with no cell padding, for small list dialogs; overrides `dense`. */
  compact?: boolean;
  bordered?: boolean;
  /**
   * Draws the outer frame (border) around the whole table region. Default true.
   * Set false when the table is embedded inside an already-bordered container
   * (e.g. a page card) so it renders flush without a double border.
   */
  frame?: boolean;
  /** Draws the hairline divider under the toolbar row (default true); set false when a subheader below would read as a double line. */
  toolbarBordered?: boolean;
  /** Draws the hairline above the built-in pager (default true); set false when the table sits flush in a dialog. */
  paginationBordered?: boolean;
  /** Keeps the built-in pager in view while the page scrolls the table; ancestors up to the scroller must clip with `overflow-clip`, not `hidden`. */
  stickyPagination?: boolean;
  striped?: boolean;
  stickyHeader?: boolean;
  showHeader?: boolean;
  /** Wrap cell content */
  wrap?: boolean;
  /** Show the shared full-text tooltip on cut body cells (default true); turn off where Wrap or row expansion is the reveal. */
  cellOverflowTooltip?: boolean;
  /**
   * When true, cells render their natural width and the table scrolls
   * horizontally if the total content overflows the container. Switches
   * the inner table from `table-fixed` to `table-auto` and removes the
   * default `overflow-hidden + text-ellipsis` clipping on non-wrapped cells.
   * Pair with `wrap=false` for long, unbroken content (e.g. SQL strings).
   */
  horizontalScroll?: boolean;
  /** Names the scroll container and makes it a focusable region, so a keyboard user can scroll a clipped table. */
  scrollLabel?: I18nText;
  /** Fixed table width (CSS value) */
  width?: string | number;

  // ── Highlighting ──
  /** Keyword(s) to highlight in cells */
  highlightText?: string;
  /** Which column ids to apply highlighting to (default: all) */
  highlightFields?: string[];

  // ── Row Reorder ──
  /** Enable drag-and-drop row reordering. Renders a drag handle (grip icon)
   *  as the first column. Uses vue-draggable-next under the hood. */
  enableRowReorder?: boolean;
  /** Per-row predicate: return false to disable dragging for that row.
   *  Defaults to all rows draggable when `enableRowReorder` is true. */
  disableRowReorder?: (row: TData) => boolean;

  // ── Row Styling ──
  /**
   * Token-backed 4px left rail per row — the calm-signal "row state rail".
   * Return a tone, or `null` for no rail. Replaces injecting a colour string
   * through `getRowStyle`, which forces the call site to reach a raw `var()`.
   */
  rowRailTone?: (row: TData) => RowRailTone | null;
  /**
   * De-emphasise a row without an `!important` class override — e.g. a snoozed
   * page that is still listed but is not currently anybody's problem.
   */
  rowTone?: (row: TData) => RowTone | null;
  /** Static class or dynamic function for row <tr> */
  rowClass?: string | ((row: TData) => string);
  activeRowIndex?: number | null;
  /** Dynamic inline style for row */
  getRowStyle?: (row: TData) => Record<string, any>;
  /** Returns a CSS color for the status bar (4px left border) per row */
  getRowStatusColor?: (row: TData) => string | undefined;
  /** Returns inline styles for individual cells */
  getCellStyle?: (params: { columnId: string; row: TData; value: any }) => Record<string, any>;
  /** Show hover-visible copy button on each cell */
  enableCellCopy?: boolean;
  /** `#cell-hover-actions` also opens on focus with a roving tab stop, and the first cell gets a touch kebab. */
  focusToolbar?: boolean;
  /** Where the sticky header leaves no room above a cell, its `#cell-hover-actions` sit beside it instead of over the next row. */
  cellActionsInRow?: boolean;
  /** Fixed row height in px (for virtual scroll accuracy) */
  rowHeight?: number;

  // ── Scroll ──
  /** External scroll element (for shared scroll containers) */
  scrollEl?: HTMLElement | null;
  /** Margin for scroll detection (default 0) */
  scrollMargin?: number;

  // ── Pivot (Dashboard) ──
  /** Pivot header levels (multi-level headers) */
  pivotHeaderLevels?: any[];
  /** Pivot row field columns (for sticky headers + row-field cell merge) */
  pivotRowColumns?: any[];
  /** Grand-total row (or rows, one `<tr>` each) rendered as a sticky `<tfoot>`, keyed by each column's
   *  `accessorKey`/`id`; values run through the column's `meta.format`. A row with `__labelKey` is a
   *  calculated-totals row: that column's cell shows the calculation's name, muted, and the values bold. */
  stickyTotalRow?: Record<string, any> | Record<string, any>[] | null;
  /** Show sticky row totals (pins the grand-total `<tfoot>` to the bottom) */
  stickyRowTotals?: boolean;
  /** Show sticky column totals */
  stickyColTotals?: boolean;

  // ── Misc ──
  /** Default column definitions applied to all columns */
  defaultColumns?: boolean;
  /** Unique id for the table instance (useful for multi-table pages) */
  tableId?: string;
}

// ── Emits ─────────────────────────────────────────────────────────

export interface OTableEmits<TData = any> {
  // Pagination
  "update:currentPage": [page: number];
  "update:pageSize": [size: number];
  "pagination-change": [params: OTablePaginationParams];
  /** The error state's Retry; also re-emits `pagination-change` for server data. */
  retry: [];

  // Sorting
  "update:sortBy": [columnId: string];
  "update:sortOrder": [order: "asc" | "desc"];
  "sort-change": [params: OTableSortParams];

  // Filter
  "update:globalFilter": [value: string];
  "filter-change": [filters: OTableFilterParams];

  // Selection
  "update:selectedIds": [ids: string[]];
  "selection-change": [rows: TData[]];

  // Expansion
  "update:expandedIds": [ids: string[]];

  // Row events
  "row-click": [row: TData, event: MouseEvent];
  "row-dblclick": [row: TData, event: MouseEvent];
  /** Middle-button click on a row (not on an interactive child). */
  "row-auxclick": [row: TData, event: MouseEvent];
  /** Also fires when keyboard focus enters the row; `row-mouseleave` when it leaves. */
  "row-mouseenter": [row: TData, event: MouseEvent | FocusEvent];
  "row-mouseleave": [row: TData];
  "cell-click": [params: { columnId: string; row: TData; value: any }];
  /** Right-click on a body cell. Not prevented — the consumer decides whether
   *  to open its own menu. */
  "cell-contextmenu": [params: { columnId: string; row: TData; value: any }];

  // Column events
  "column-order-change": [order: string[]];
  "column-visibility-change": [visibility: Record<string, boolean>];
  /** A column's close ("x") affordance was clicked; the consumer decides how to remove it. */
  "close-column": [column: OTableColumnDef<TData>];
  /** A `formattable` column's format icon was clicked (requires `enableColumnFormat`). */
  "format-column": [columnId: string];
  "update:columnSizes": [sizes: Record<string, number>, idMap: Record<string, string>];

  // Row reorder
  "row-reorder": [data: TData[]];

  // Virtual scroll
  "scroll-end": [scrollInfo: any];
  scroll: [scrollInfo: any];
}

// ── Slots ─────────────────────────────────────────────────────────

export interface OTableSlots<TData = any> {
  /** Custom cell content — scoped to { row, column, value, table } */
  cell?: (props: {
    row: Row<TData>;
    column: OTableColumnDef<TData>;
    value: any;
    table: Table<TData>;
  }) => any;
  /**
   * Per-cell hover-action overlay, absolutely positioned inside every data cell.
   * `active` is true only for the cell the pointer is hovering (debounced), so
   * consumers can mount heavy action menus lazily.
   *
   * NOTE: deliberately not named `cell-actions` — that is the per-column cell
   * slot for a column whose `id` is `"actions"` (the `#cell-{id}` convention).
   */
  "cell-hover-actions"?: (props: {
    row: TData;
    column: OTableColumnDef<TData>;
    value: any;
    active?: boolean;
    /** With `focusToolbar`: rendered once more in the row's first cell as the touch kebab's content. */
    menu?: boolean;
    /** Closes the toolbar after an action, handing focus inside it back to the cell as Escape does. */
    close?: () => void;
  }) => any;
  /** Replaces the `rowActions` buttons on the rows `rowActionsSlot` names. */
  "row-actions"?: (props: { row: TData; index: number }) => any;
  /** Inline actions right of the built-in copy button (requires `enable-cell-copy`). */
  "copy-actions"?: (props: { columnId: string; row: TData; value: any }) => any;
  /** Per-column cell slot (`#cell-<columnId>`) — scoped to the plain row data
   *  (`row.original`) + row index. `active` is only ever passed to the reserved
   *  `cell-hover-actions` key, which this signature has to admit. */
  [key: `cell-${string}`]:
    | ((props: {
        row: TData;
        column: OTableColumnDef<TData>;
        value: any;
        index: number;
        active?: boolean;
      }) => any)
    | undefined;
  /** Custom header content */
  "header-actions"?: () => any;
  /** Content above the table */
  top?: () => any;
  /** Toolbar rendered INSIDE the table's bordered frame, above the column
   *  header (search / filters / view controls). Reads as part of the table. */
  toolbar?: () => any;
  /** Trailing toolbar actions rendered AFTER the auto-injected column toggle (e.g. a refresh button). */
  "toolbar-trailing"?: () => any;
  /** Full-width content between the toolbar and the table body (e.g. a summary-stat strip). */
  subheader?: () => any;
  /** A caller-drawn pager: replaces the built-in pagination bar and still renders with `pagination="none"`. */
  "pagination-bar"?: (props: {
    currentPage: number;
    pageSize: number;
    totalPages: number;
    totalRows: number;
    isFirstPage: boolean;
    isLastPage: boolean;
    setPageSize: (size: number) => void;
    firstPage: () => void;
    prevPage: () => void;
    nextPage: () => void;
    lastPage: () => void;
  }) => any;
  /** Bulk-action buttons after the footer's "N of M selected" count while rows are selected; the built-in bar hosts them, so `pagination="none"` or `#pagination-bar` renders none. */
  "selection-actions"?: () => any;
  /** Footer start-side line for what the pager cannot say (a cap, partial data), yielding to the selection count; like `#selection-actions`, it needs the built-in bar. */
  "footer-note"?: () => any;
  "loading-banner"?: () => any;
  /** Custom loading indicator (overlay when no data) */
  loading?: () => any;
  /** Custom empty state */
  empty?: () => any;
  /** Custom error state */
  error?: (props: { message: string }) => any;
  /** One `<tr>` (cells spanning the columns) rendered as the first row of the body, under the column header, before the first data row; not measured by virtual scrolling. */
  "body-start"?: () => any;
  /** One `<tr>` (cells spanning the columns) rendered as the last row of the body, above the footer; not measured by virtual scrolling. */
  "body-end"?: () => any;
  /** Expanded row content — scoped to the plain row data (`row.original`) */
  expansion?: (props: { row: TData }) => any;
  /** Tree-mode warning row — rendered between an expanded parent and its children when `getRowWarning(row)` is true. */
  "tree-warning"?: (props: { row: TData }) => any;
  /**
   * Heading row above each section, spanning every visible column. Scoped to
   * the section key and the rows of that section ON THIS PAGE — a section total
   * has to come from the caller's own unpaginated data.
   *
   * `sectionKey` rather than `key`, which Vue reserves on a slot outlet.
   */
  "group-header"?: (props: { sectionKey: string; rows: Row<TData>[] }) => any;
}

// ── Exposed (template ref) ────────────────────────────────────────

export interface OTableExposed<TData = any> {
  /** The underlying TanStack table instance */
  table: Table<TData>;
  /** Toggle all rows selection */
  toggleAllRows: () => void;
  /** Clear selection */
  clearSelection: () => void;
  /** True when column resizing is enabled and the user has resized at least one
   *  column. Read this when rendering your own `OTableColumnToggle`. */
  hasResizedColumns: boolean;
  /** True while a load keeps the settled rows on screen instead of the skeleton. */
  keepingRows: boolean;
  /** Reset column sizes to default */
  resetColumnSizes: () => void;
  /** Reset column order to default */
  resetColumnOrder: () => void;
  /** Clear all persisted column state (sizes + visibility) for this tableId */
  resetPersistedColumns: () => void;
  /** Scroll to top */
  scrollToTop: () => void;
  /** Get all currently visible rows as plain objects */
  getRows: () => TData[];
  /** Apply the active column filters to rows the table does not hold */
  filterRows: (rows: TData[]) => TData[];
}
