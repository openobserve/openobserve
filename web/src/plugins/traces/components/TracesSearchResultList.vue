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
  <div class="traces-search-result-list bg-card-glass-solid flex h-auto! flex-col">
    <!-- ════════════════════ Empty State ════════════════════ -->
    <TracesNoEventsState
      v-if="noResults"
      :stream-doc-time-range="streamDocTimeRange"
      :query-window-us="queryWindowUs"
      data-test="traces-search-result-not-found-text"
      @remove-filter="emit('remove-filter')"
      @jump-to-stream-data="(from, to) => emit('jump-to-stream-data', from, to)"
    />

    <!-- ════════════════════ Traces List Section ════════════════════ -->
    <div
      v-else
      v-show="hasResults || loading"
      data-test="traces-table-wrapper"
      class="traces-table-container flex h-auto! flex-col"
    >
      <!-- Table scroll area: no overflow here — parent handles unified scroll -->
      <div ref="listRef" data-test="traces-search-result-list" class="relative h-auto! w-full">
        <!-- Row/cell actions live in a right-click context menu, same as logs:
             anchored to the pointer, so every cell can offer actions regardless
             of how narrow it is. -->
        <OContextMenu @update:open="onContextMenuOpenChange">
          <template #trigger>
            <div class="contents" @contextmenu.capture="handleTableContextMenu">
              <OTable
                class="h-auto!"
                :wrap="wrap"
                :columns="tableColumns"
                :data="hits"
                :loading="loading"
                :get-row-status-color="traceRowStatusColor"
                :loading-reset-key="rowsKey"
                :progress-line="false"
                :active-row-index="activeRowIndex"
                :sorting="headerSorting"
                :sort-by="props.sortBy"
                :sort-order="props.sortOrder"
                :sort-field-map="sortFieldMap"
                :row-height="26"
                virtual-scroll
                :fill-height="false"
                :scroll-el="scrollEl"
                :scroll-margin="0"
                :horizontal-scroll="true"
                :enable-column-reorder="true"
                :enable-column-resize="true"
                :pinned-first-column="timestampCol"
                :default-columns="false"
                :show-global-filter="false"
                pagination="none"
                @row-click="onRowClick"
                @row-auxclick="onRowAuxclick"
                @sort-change="onSortChange"
                @column-order-change="onColumnReorder"
                @close-column="onCloseColumn"
                @cell-contextmenu="handleCellContextMenu"
              >
                <!-- `column` is the OTableColumnDef, so `column.meta` (not
               `column.columnDef.meta`) holds disableCellAction. -->
                <template #cell-hover-actions="{ row, column, active }">
                  <CellActions
                    v-if="
                      showCellActions &&
                      active &&
                      !contextMenuOpen &&
                      column.id !== timestampCol &&
                      !column.meta?.disableCellAction
                    "
                    :column="column"
                    :row="row"
                    :selected-stream-fields="streamFields"
                    :hide-search-term-actions="false"
                    :hide-ai="true"
                    @copy="copyToClipboard(column.id, row[column.id])"
                    @add-search-term="
                      (field, value, action) => addSearchTerm(field, value, action, row)
                    "
                  />
                </template>

                <template #[`cell-${store.state.zoConfig.timestamp_column}`]="{ row, value }">
                  <div class="group/timestamp flex min-w-0 items-center gap-1">
                    <TraceTimestampCell :value="value" class="min-w-0 flex-1" />
                    <OButton
                      v-if="showCellActions"
                      variant="ghost"
                      size="icon"
                      class="text-text-secondary! opacity-0 group-focus-within/timestamp:opacity-100 group-hover/timestamp:opacity-100 max-md:opacity-100"
                      data-test="logs-cell-actions-copy-btn"
                      :aria-label="t('logs.cellActions.copy')"
                      @click.prevent.stop="copyToClipboard(timestampCol, row[timestampCol])"
                    >
                      <OIcon name="content-copy" size="sm" class="size-4" />
                      <OTooltip :content="t('logs.cellActions.copy')" />
                    </OButton>
                  </div>
                </template>

                <template #cell-service_name="{ row }">
                  <TraceServiceCell :item="row" />
                </template>

                <template #cell-operation_name="{ row }">
                  <!-- The cell clips on its own, so the table-level `wrap`
                       is not enough: without dropping `truncate` here the name
                       stays cut off no matter what the table does. -->
                  <component
                    :is="rowHref ? 'a' : 'span'"
                    :href="rowHref?.(row)"
                    :tabindex="rowHref ? -1 : undefined"
                    class="group block min-w-0"
                    data-test="trace-row-link"
                    @click="onRowLinkClick($event, row)"
                  >
                    <span
                      class="text-text-body text-compact block group-hover:underline"
                      :class="wrap ? '' : 'truncate'"
                      data-test="trace-row-operation-name"
                    >
                      {{ row.operation_name }}
                      <OTooltip :content="row.operation_name" side="bottom" align="center" />
                    </span>
                  </component>
                </template>

                <template #cell-duration="{ row }">
                  <span
                    class="text-text-body text-compact tabular-nums"
                    data-test="trace-row-duration"
                  >
                    {{ formatTimeWithSuffix(row.duration) || raw("0us") }}
                  </span>
                </template>

                <template #cell-spans="{ row }">
                  <span
                    class="text-text-body text-compact tabular-nums"
                    data-test="trace-row-spans"
                  >
                    {{ row.spans }}
                  </span>
                </template>

                <template #cell-status_code="{ row }">
                  <SpanStatusCodeBadge :code="row.http_status_code" />
                </template>

                <template #cell-span_status="{ row }">
                  <SpanStatusPill :status="row.span_status" />
                </template>

                <template #cell-status="{ row }">
                  <TraceStatusCell :item="row" />
                </template>

                <template #[`cell-${SPAN_ERROR_COLUMN_ID}`]="{ row }">
                  <SpanErrorCell :row="row" :timestamp-field="timestampCol" />
                </template>

                <template #[`cell-${SPAN_EVENTS_COLUMN_ID}`]="{ row }">
                  <SpanEventsCell :row="row" :timestamp-field="timestampCol" />
                </template>
                <template #cell-input_tokens="{ row }">
                  <span
                    class="text-text-body text-compact tabular-nums"
                    data-test="trace-row-input-tokens"
                  >
                    {{
                      isLLMTrace(row) ? formatTokens(extractLLMData(row)?.usage?.input ?? 0) : "-"
                    }}
                  </span>
                </template>

                <template #cell-output_tokens="{ row }">
                  <span
                    class="text-text-body text-compact tabular-nums"
                    data-test="trace-row-output-tokens"
                  >
                    {{
                      isLLMTrace(row) ? formatTokens(extractLLMData(row)?.usage?.output ?? 0) : "-"
                    }}
                  </span>
                </template>

                <template #cell-cost="{ row }">
                  <span class="text-text-body text-compact tabular-nums" data-test="trace-row-cost">
                    <LLMCostCell
                      v-if="isLLMTrace(row)"
                      scope="trace"
                      :cost="extractLLMData(row)?.cost?.total ?? 0"
                      :tokens="extractLLMData(row)?.usage?.total ?? 0"
                      :unpriced-tokens="unpricedFields(row).unpricedTokens"
                      :unpriced-models="unpricedFields(row).unpricedModels"
                      :stream="costStream"
                      :time-window="costWindow"
                      :format="(c: number) => `$${formatCost(c)}`"
                    />
                    <template v-else>-</template>
                  </span>
                </template>

                <template #cell-service_latency="{ row }">
                  <TraceLatencyCell :item="row" />
                </template>

                <template #empty><div /></template>
              </OTable>
            </div>
          </template>

          <!-- Actions apply to the cell that was right-clicked. `contextCell` is
               recorded by the table's @cell-contextmenu, which fires before
               reka-ui opens the menu, so the content is always in sync with the
               pointer. -->
          <template v-if="contextCell">
            <OContextMenuLabel data-test="trace-context-menu-field">
              {{ contextCell.columnId }}
            </OContextMenuLabel>
            <OContextMenuSeparator />

            <OContextMenuItem
              v-if="rowHref"
              icon-left="open-in-new"
              data-test="trace-context-menu-open-new-tab"
              @select="emit('open-in-new-tab', contextCell.row)"
            >
              {{ t("common.openInNewTab") }}
            </OContextMenuItem>

            <OContextMenuItem
              icon-left="content-copy"
              data-test="trace-context-menu-copy-value"
              @select="copyToClipboard(contextCell.columnId, contextCell.value)"
            >
              {{ t("logs.cellActions.copy") }}
            </OContextMenuItem>

            <template v-if="contextCellIsStreamField">
              <OContextMenuItem
                data-test="trace-context-menu-include-term"
                @select="
                  addSearchTerm(
                    contextCell.columnId,
                    toSearchTermValue(contextCell.value),
                    'include',
                    contextCell.row,
                  )
                "
              >
                <!-- size="sm" matches the registry icons on the other items so the
                  labels line up; the glyph is inset because it fills its viewBox
                  edge-to-edge, unlike Material Symbols. -->
                <template #icon-left>
                  <OIcon name="" size="sm">
                    <EqualIcon class="size-3" />
                  </OIcon>
                </template>
                {{ t("logs.cellActions.includeTerm") }}
              </OContextMenuItem>

              <OContextMenuItem
                data-test="trace-context-menu-exclude-term"
                @select="
                  addSearchTerm(
                    contextCell.columnId,
                    toSearchTermValue(contextCell.value),
                    'exclude',
                    contextCell.row,
                  )
                "
              >
                <template #icon-left>
                  <OIcon name="" size="sm">
                    <NotEqualIcon class="size-3" />
                  </OIcon>
                </template>
                {{ t("logs.cellActions.excludeTerm") }}
              </OContextMenuItem>
            </template>
          </template>
        </OContextMenu>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from "vue";
import { nextRowTarget } from "@/utils/rowNavigation";
import { acceptsPageLoad, type PageLoad, type PendingPageSelection } from "@/utils/pageCrossing";
import { announceTracesRowNav as announce } from "@/plugins/traces/composables/tracesRowNav";
import { raw, useI18nTyped } from "@/types/i18n";
import { copyToClipboard as qCopyToClipboard } from "@/utils/clipboard";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import CellActions from "@/plugins/logs/data-table/CellActions.vue";
import useTraces, { DEFAULT_TRACE_COLUMNS } from "@/composables/useTraces";
import {
  SPAN_DERIVED_COLUMN_IDS,
  useTracesTableColumns,
  fillLastColumn,
} from "@/plugins/traces/composables/useTracesTableColumns";
import TraceTimestampCell from "./TraceTimestampCell.vue";
import TraceServiceCell from "./TraceServiceCell.vue";
import TraceLatencyCell from "./TraceLatencyCell.vue";
import TraceStatusCell from "./TraceStatusCell.vue";
import SpanStatusPill from "./SpanStatusPill.vue";
import SpanStatusCodeBadge from "./SpanStatusCodeBadge.vue";
import SpanErrorCell from "./SpanErrorCell.vue";
import SpanEventsCell from "./SpanEventsCell.vue";
import { SPAN_ERROR_COLUMN_ID, SPAN_EVENTS_COLUMN_ID } from "./spanResultCells";
import { isLLMTrace, extractLLMData, formatCost, formatTokens } from "../../../utils/llmUtils";
import LLMCostCell from "../LLMCostCell.vue";
import { unpricedFields } from "../llmDataTrust.utils";
import { formatTimeWithSuffix } from "../../../utils/zincutils";
import { escapeSingleQuotes } from "../../../utils/queryUtils";
import { severityIndicatorColor } from "@/utils/logs/statusParser";
import { useStore } from "vuex";
import type { TraceSearchMode } from "@/ts/interfaces/traces/trace.types";
import { SPAN_KIND_MAP } from "@/utils/traces/constants";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OContextMenu from "@/lib/overlay/ContextMenu/OContextMenu.vue";
import OContextMenuItem from "@/lib/overlay/ContextMenu/OContextMenuItem.vue";
import OContextMenuLabel from "@/lib/overlay/ContextMenu/OContextMenuLabel.vue";
import OContextMenuSeparator from "@/lib/overlay/ContextMenu/OContextMenuSeparator.vue";
import EqualIcon from "@/components/icons/EqualIcon.vue";
import NotEqualIcon from "@/components/icons/NotEqualIcon.vue";
import TracesNoEventsState from "@/plugins/traces/TracesNoEventsState.vue";

interface Props {
  hits: any[];
  loading: boolean;
  /** Whether a search has been executed. Controls idle vs empty state. Default: true */
  searchPerformed?: boolean;
  /** Show the "TRACES X Traces Found" section header. Default: true */
  showHeader?: boolean;
  /** Server-side total record count (distinct trace_ids from count query). */
  total?: number;
  /** Current page number (1-indexed). */
  currentPage?: number;
  /** Rows displayed per page. */
  rowsPerPage?: number;
  /** Whether to show the pagination controls. */
  showPagination?: boolean;
  /** Page count to page across when there is no total; overrides the one read from `total`. */
  pageCount?: number;
  /** Error trace count from the count query. */
  errorCount?: number;
  /** Active sort field (backend field name, e.g. "zo_sql_timestamp") */
  sortBy?: string;
  /** Active sort direction */
  sortOrder?: "asc" | "desc";
  /** Current search mode */
  searchMode?: TraceSearchMode;
  /** Whether to show CellActions overlay on table cells. Default: true */
  showCellActions?: boolean;
  /** Wrap long cell content instead of clipping it. Default: false. */
  wrap?: boolean;
  /** Authoritative stream doc time range (µs) for the empty-state jump card. */
  streamDocTimeRange?: { min: number; max: number };
  /** Resolved query window (µs) for empty-state overlap detection. */
  queryWindowUs?: { start: number; end: number };
  /** Parent scroll container that owns vertical scroll (unified with the RED
   *  metrics charts above). Delegated to the table's virtualizer so the table
   *  doesn't create a second, nested scrollbar. */
  scrollEl?: HTMLElement | null;
  /** Resolves a row to its trace-details URL so the name cell is a real link. */
  rowHref?: (row: any) => string | undefined;
  /** Adds a read-only Version column from the trace's `o2_service_version`. */
  versionColumn?: boolean;
  /** Columns owned by the host; given, the list never reads or writes the Traces page state. */
  columns?: OTableColumnDef<any>[];
  /** With `columns`: the stream's schema fields, which decide the include/exclude actions. */
  streamFields?: { name: string; isSchemaField: boolean }[];
  /** With `columns`: the stream the rows came from. */
  streamName?: string;
}

const store = useStore();

const props = withDefaults(defineProps<Props>(), {
  searchPerformed: true,
  showHeader: true,
  total: undefined,
  currentPage: 1,
  rowsPerPage: 25,
  showPagination: false,
  pageCount: undefined,
  errorCount: undefined,
  sortBy: undefined,
  sortOrder: undefined,
  searchMode: "traces",
  showCellActions: true,
  wrap: false,
  streamDocTimeRange: undefined,
  queryWindowUs: undefined,
  scrollEl: null,
  rowHref: undefined,
  versionColumn: false,
  columns: undefined,
  streamFields: undefined,
  streamName: "",
});

const emit = defineEmits<{
  "row-click": [row: any];
  "open-in-new-tab": [row: any];
  "page-change": [page: number];
  "cross-page": [page: number];
  "rows-per-page-change": [rowsPerPage: number];
  "sort-change": [sortBy: string, sortOrder: "asc" | "desc"];
  copy: [value: any];
  "remove-filter": [];
  "jump-to-stream-data": [fromUs: number, toUs: number];
  /** With `columns`: an include/exclude condition for the host's own filter. */
  "add-filter": [condition: string];
}>();

const copyToClipboard = (field: string, value: any) =>
  qCopyToClipboard(
    field === "span_kind" ? (SPAN_KIND_MAP[String(value)] ?? String(value)) : String(value),
    t,
  );

const addSearchTerm = (
  field: string,
  fieldValue: string | number | boolean,
  action: string,
  row?: Record<string, any>,
) => {
  const operator = action === "include" ? "=" : "!=";
  // Row actions add a condition; only field-list ticks replace the field's whole condition.
  searchObj.data.stream.addToFilterMode = "append";
  if (fieldValue === null || fieldValue === "" || fieldValue === "null") {
    const isOp = action === "include" ? "is" : "is not";
    applyFilter(`${field} ${isOp} null`);
  } else {
    // For nanosecond timestamp fields, use the exact string shadow value to avoid
    // the ~52-unit rounding that JSON.parse introduces for 19-digit integers.
    const exactNsValue =
      field === "start_time"
        ? row?._start_time_ns
        : field === "end_time"
          ? row?._end_time_ns
          : undefined;
    const displayValue =
      exactNsValue !== undefined
        ? String(exactNsValue)
        : // A host that owns the columns (a dashboard) never runs in the Traces page's SQL mode.
          field === "span_kind" && (ownsColumns.value || !searchObj.meta.sqlMode)
          ? (SPAN_KIND_MAP[String(fieldValue)] ?? String(fieldValue))
          : String(fieldValue);
    applyFilter(`${field} ${operator} '${escapeSingleQuotes(displayValue)}'`);
  }
};

// A host that owns the columns owns the filter too, so the Traces page query stays untouched.
const applyFilter = (condition: string) => {
  if (ownsColumns.value) emit("add-filter", condition);
  else searchObj.data.stream.addToFilter = condition;
};

const onRowClick = (row: any, event?: MouseEvent) => {
  if (props.rowHref && (event?.ctrlKey || event?.metaKey)) emit("open-in-new-tab", row);
  else emit("row-click", row);
};

const onRowAuxclick = (row: any) => {
  if (props.rowHref) emit("open-in-new-tab", row);
};

// Modified/non-primary clicks fall through so the browser opens its own tab.
const onRowLinkClick = (event: MouseEvent, row: any) => {
  if (!props.rowHref) return;
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
    return;
  event.preventDefault();
  emit("row-click", row);
};

// ── Right-click cell actions ──────────────────────────────────────────────
// Mirrors the logs table: the menu is anchored to the pointer so every cell can
// offer actions, however narrow. Held as plain values (not the TanStack cell) so
// the menu keeps rendering correctly if the virtualizer recycles the row under it.
interface ContextCell {
  columnId: string;
  value: unknown;
  row: Record<string, any>;
}

const { t } = useI18nTyped();

const contextCell = ref<ContextCell | null>(null);

// Filters take a primitive; objects/arrays would stringify to "[object Object]".
const toSearchTermValue = (value: unknown): string | number | boolean => {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value === null || value === undefined) return "null";
  return JSON.stringify(value);
};

// Typed SQL in the Spans view is sent as written, so its ORDER BY, not a header click, orders the rows.
const headerSorting = computed(() =>
  searchObj.meta.sqlMode && props.searchMode === "spans" ? "none" : "server",
);

const contextCellIsStreamField = computed(() => {
  const columnId = contextCell.value?.columnId;
  if (!columnId) return false;
  const fields = (streamFields.value ?? []) as any[];
  return fields.find((field: any) => field.name === columnId)?.isSchemaField ?? false;
});

// Capture-phase gate: only data cells offer actions, so right-clicking a header
// leaves the native menu alone. reka-ui checks `defaultPrevented` before opening.
const DATA_CELL_SELECTOR = "td[data-test^='o2-table-cell-']";

const handleTableContextMenu = (event: MouseEvent) => {
  contextCell.value = null;
  const target = event.target;
  if (!(target instanceof Element) || !target.closest?.(DATA_CELL_SELECTOR)) {
    event.preventDefault();
  }
};

const handleCellContextMenu = (params: { columnId: string; row: any; value: any }) => {
  contextCell.value = {
    columnId: params.columnId,
    value: params.value,
    row: (params.row ?? {}) as Record<string, any>,
  };
};

// While the context menu is open the hover overlay offers the same actions, so
// the two would sit on screen at once. Track open state and hide the overlay.
const contextMenuOpen = ref(false);

// Drop the reference on close so a recycled virtual row can't be held alive.
const onContextMenuOpenChange = (open: boolean) => {
  contextMenuOpen.value = open;
  if (!open) contextCell.value = null;
};

/**
 * OTable's server sort cycles asc → desc → cleared, but a trace list is never
 * unsorted: it always falls back to `start_time desc`. Mapping the cleared tick
 * straight to that default made the sort a dead end — the list starts on
 * `start_time desc`, so the first click on the timestamp column IS the cleared
 * tick, and it just re-applied desc. Ascending was unreachable.
 *
 * The pre-migration table had no cleared state at all — it toggled
 * `desc ⇄ asc` on the active column:
 *   field === sortBy ? (sortOrder === "desc" ? "asc" : "desc") : "desc"
 * so treat "cleared" as "flip the current order" to restore that.
 */
const onSortChange = (params: { column: string; order: "asc" | "desc" }) => {
  if (!params.column) {
    const field = props.sortBy || "start_time";
    emit("sort-change", field, props.sortOrder === "desc" ? "asc" : "desc");
  } else {
    emit("sort-change", params.column, params.order);
  }
};

const { searchObj, updatedLocalLogFilterField, loadLocalLogFilterField } = useTraces();

const { buildColumns } = useTracesTableColumns();

const ownsColumns = computed(() => props.columns !== undefined);
const localColumns = ref<OTableColumnDef<any>[]>([...(props.columns ?? [])]);
watch(
  () => props.columns,
  (columns) => (localColumns.value = [...(columns ?? [])]),
);
const gridColumns = computed<OTableColumnDef<any>[]>({
  get: () => (ownsColumns.value ? localColumns.value : searchObj.data.resultGrid.columns),
  set: (columns) => {
    if (ownsColumns.value) localColumns.value = columns;
    else searchObj.data.resultGrid.columns = columns;
  },
});
const streamFields = computed(() =>
  ownsColumns.value ? props.streamFields : searchObj.data.stream.selectedStreamFields,
);
const costStream = computed(() =>
  ownsColumns.value ? props.streamName : (searchObj.data.stream.selectedStream?.value ?? ""),
);
const costWindow = computed(() =>
  ownsColumns.value
    ? { start: props.queryWindowUs?.start ?? 0, end: props.queryWindowUs?.end ?? 0 }
    : { start: searchObj.data.datetime.startTime, end: searchObj.data.datetime.endTime },
);

const timestampCol = computed(() => store.state.zoConfig.timestamp_column || "_timestamp");

const VERSION_COLUMN_ID = "o2_service_version";
// The column is local to this table so the shared traces column state never stores it.
const injectsVersionColumn = computed(
  () =>
    props.versionColumn &&
    !gridColumns.value.some((column: { id: string }) => column.id === VERSION_COLUMN_ID),
);
const tableColumns = computed<OTableColumnDef<any>[]>(() => {
  const columns = gridColumns.value;
  if (!injectsVersionColumn.value) return columns;
  const at = columns.findIndex((column: { id: string }) => column.id === "service_name");
  const version = {
    id: VERSION_COLUMN_ID,
    header: t("serviceVersions.correlation.versionColumn"),
    size: 140,
    meta: { sortable: false },
    accessorFn: (row: Record<string, unknown>) =>
      typeof row[VERSION_COLUMN_ID] === "string" ? row[VERSION_COLUMN_ID] : "",
  };
  return at === -1
    ? [...columns, version]
    : [...columns.slice(0, at + 1), version, ...columns.slice(at + 1)];
});

const sortFieldMap = computed<Record<string, string>>(() => ({
  [timestampCol.value]: "start_time",
  duration: "duration",
}));

// Rows of another stream or mode must never show under this one's columns, even dimmed.
const rowsKey = computed(() => `${costStream.value}|${props.searchMode ?? "traces"}`);

onMounted(() => {
  if (!ownsColumns.value && !searchObj.data.resultGrid.columns.length) {
    // The cold skeleton shows the current mode's columns, so they do not swap when rows land.
    const mode = props.searchMode === "spans" ? "spans" : "traces";
    loadLocalLogFilterField(mode);
    searchObj.data.resultGrid.columns = buildColumns(
      false,
      mode,
      searchObj.data.stream.selectedFields?.length
        ? searchObj.data.stream.selectedFields
        : DEFAULT_TRACE_COLUMNS[mode],
    );
  }
});

// const rebuildColumns = () => {
//   buildColumns(
//     hasLlmTraces.value,
//     props.searchMode ?? "traces",
//     searchObj.data.stream.selectedFields,
//   );
// };

// // Rebuild columns whenever any of the inputs change.
// watch(
//   [
//     hasLlmTraces,
//     () => props.searchMode,
//     () => searchObj.data.stream.selectedFields,
//   ],
//   rebuildColumns,
//   { immediate: true, deep: false },
// );

/**
 * Fired by TenstackTable when the user drags columns to a new order.
 * LLM columns are injected dynamically by the composable and are not stored
 * in selectedFields, so we strip them before persisting.
 */
const onColumnReorder = (newOrder: string[]) => {
  const mode = props.searchMode ?? "traces";
  const rank = new Map(newOrder.map((id, index) => [id, index]));
  const ordered = [...gridColumns.value].sort(
    (a: { id: string }, b: { id: string }) =>
      (rank.get(a.id) ?? newOrder.length) - (rank.get(b.id) ?? newOrder.length),
  );
  fillLastColumn(ordered, timestampCol.value);
  gridColumns.value = ordered;
  if (ownsColumns.value) return;
  searchObj.data.stream.selectedFields = newOrder.filter(
    (id) =>
      id !== store.state.zoConfig.timestamp_column &&
      !SPAN_DERIVED_COLUMN_IDS.has(id) &&
      !(id === VERSION_COLUMN_ID && injectsVersionColumn.value),
  );
  // useTraces only persists per traces/spans; other modes have no column state.
  updatedLocalLogFilterField(mode as "traces" | "spans");
};

const onCloseColumn = (columnDef: any) => {
  const mode = props.searchMode ?? "traces";
  const fieldIdx = ownsColumns.value
    ? -1
    : searchObj.data.stream.selectedFields.indexOf(columnDef.id);
  if (fieldIdx !== -1) {
    searchObj.data.stream.selectedFields.splice(fieldIdx, 1);
    updatedLocalLogFilterField(mode as "traces" | "spans");
  }
  const remaining = gridColumns.value.filter((c: { id: string }) => c.id !== columnDef.id);
  fillLastColumn(remaining, timestampCol.value);
  gridColumns.value = remaining;

  // If the closed column was the active sort column, reset to default
  if (columnDef.id === props.sortBy) {
    emit("sort-change", "start_time", "desc");
  }
};

const ERROR_ROW_STATUS_COLOR = severityIndicatorColor({
  level: "error",
  source: "field",
  field: null,
  notFetched: false,
});

const traceRowStatusColor = (row: any): string | undefined => {
  const isError =
    props.searchMode === "spans" ? row.span_status === "ERROR" : (row.errors ?? 0) > 0;
  return isError ? ERROR_ROW_STATUS_COLOR : undefined;
};

const noResults = computed(
  () => props.searchPerformed && !props.loading && props.hits.length === 0,
);

const hasResults = computed(() => props.searchPerformed && props.hits.length > 0);

const listRef = ref<HTMLElement | null>(null);
// A host-owned list keeps its row selection to itself, so the Traces page's stays put.
const localNavigation = reactive({
  currentRowIndex: null as number | null,
  selectionActive: false,
  pendingPageSelection: null as PendingPageSelection | null,
  lastOpenedId: null as string | null,
});
const navigation = () =>
  ownsColumns.value ? localNavigation : searchObj.meta.resultGrid.navigation;

const totalPages = computed(() => {
  if (props.pageCount) return props.pageCount;
  return props.total && props.rowsPerPage
    ? Math.max(1, Math.ceil(props.total / props.rowsPerPage))
    : 1;
});
const canChangePage = computed(() => props.showPagination);
const activeRowIndex = computed(() =>
  navigation().selectionActive ? (navigation().currentRowIndex ?? null) : null,
);

const rowElement = (index: number): HTMLElement | null =>
  listRef.value?.querySelector<HTMLElement>(`[data-test="o2-table-row-${index}"]`) ?? null;

const focusedRow = (): number | null => {
  const row = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>(
    '[data-test^="o2-table-row-"]',
  );
  if (!row || !listRef.value?.contains(row)) return null;
  const match = /^o2-table-row-(\d+)$/.exec(row.dataset.test ?? "");
  return match ? Number(match[1]) : null;
};

const isOtherDialogOpen = () => !!document.querySelector('[role="dialog"][data-state="open"]');

const announcePosition = (index: number, count: number, page: number) =>
  announce(
    t(props.searchMode === "spans" ? "traces.rowNav.spanPosition" : "traces.rowNav.tracePosition", {
      row: index + 1,
      count,
      page,
    }),
  );

const selectRow = (index: number, count = props.hits.length, page = props.currentPage) => {
  navigation().currentRowIndex = index;
  navigation().selectionActive = true;
  nextTick(() => {
    const row = rowElement(index);
    row?.scrollIntoView({ block: "nearest" });
    row?.focus({ preventScroll: true });
  });
  announcePosition(index, count, page);
};

const clearSelection = () => {
  navigation().selectionActive = false;
  navigation().currentRowIndex = null;
  navigation().pendingPageSelection = null;
};

const edgeMessage = (edge: "first" | "last") => {
  return edge === "last" ? t("traces.rowNav.lastResult") : t("traces.rowNav.firstResult");
};

const stepTraceRow = (direction: 1 | -1, isRepeat = false) => {
  if (props.loading || navigation().pendingPageSelection || isOtherDialogOpen()) return;
  if (!props.hits.length) return;
  const focused = focusedRow();
  const anchor =
    focused ?? (navigation().selectionActive ? (navigation().currentRowIndex ?? null) : null);
  const target = nextRowTarget({
    anchor,
    count: props.hits.length,
    direction,
    page: props.currentPage,
    pageCount: totalPages.value,
    canChangePage: canChangePage.value,
    isRepeat,
  });
  if (target.kind === "select") {
    selectRow(target.index);
  } else if (target.kind === "page") {
    navigation().pendingPageSelection = {
      page: target.page,
      position: target.position,
      requestId: null,
    };
    announce(t("traces.rowNav.loadingPage", { page: target.page }));
    emit("cross-page", target.page);
    if (navigation().pendingPageSelection?.requestId === null) failCrossing(target.page);
  } else if (target.kind === "edge") {
    announce(edgeMessage(target.edge));
  }
};

const failCrossing = (page: number, cancelled = false) => {
  clearSelection();
  if (!cancelled) announce(t("traces.rowNav.pageFailed", { page }));
};

const resolveCrossing = (pending: PendingPageSelection, load: PageLoad) => {
  if (!load.ok) {
    failCrossing(pending.page, load.reason === "cancelled");
    return;
  }
  navigation().pendingPageSelection = null;
  const count = (searchObj.data.queryResults?.hits ?? []).length;
  if (!count) {
    clearSelection();
    announce(t("traces.rowNav.pageEmpty", { page: pending.page }));
    return;
  }
  selectRow(pending.position === "first" ? 0 : count - 1, count, pending.page);
};

watch(
  () => searchObj.data.resultGrid.pageLoad,
  (load) => {
    if (ownsColumns.value) return;
    const pending = navigation().pendingPageSelection ?? null;
    if (pending && acceptsPageLoad(pending, load ?? null)) resolveCrossing(pending, load!);
  },
  { flush: "sync" },
);

onMounted(() => {
  const id = navigation().lastOpenedId;
  if (!id) return;
  const key = props.searchMode === "spans" ? "span_id" : "trace_id";
  const index = props.hits.findIndex((hit) => hit?.[key] === id);
  if (index >= 0) {
    navigation().currentRowIndex = index;
    navigation().selectionActive = true;
  }
});

defineExpose({ stepTraceRow });
</script>

<style scoped>
/* keep(complex-state): :deep override to square off the child table's corners */
.traces-table-container :deep(.table-container) {
  border-radius: 0 !important;
}

/* keep(lib-override:OTable): a whole-pixel 20px line box, as on Logs, keeps thin glyphs like the "—" crisp. */
.traces-table-container :deep(td[data-test^="o2-table-cell-"]) {
  line-height: 1.25rem;
}

/* keep(lib-override:OTable): ID columns come from the generic cell renderer, so mono is set per column id. */
.traces-table-container :deep(td[data-test="o2-table-cell-trace_id"]),
.traces-table-container :deep(td[data-test="o2-table-cell-span_id"]),
.traces-table-container :deep(td[data-test="o2-table-cell-reference_parent_span_id"]) {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
}
</style>
