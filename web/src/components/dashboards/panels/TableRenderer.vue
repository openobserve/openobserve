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
  <div
    ref="wrapperRef"
    class="table-wrapper relative h-full w-full"
    :style="visibleWidthStyle"
    data-test="dashboard-table-renderer-wrapper"
  >
    <OTable
      ref="tableRef"
      :key="tableKey"
      :data="sortedRows"
      :columns="otableColumns"
      sorting="server"
      :sort-by="localSortBy"
      :sort-order="localSortOrder || undefined"
      @sort-change="onOTableSortChange"
      :pivot-header-levels="data.pivotHeaderLevels || []"
      :pivot-row-columns="pivotRowColumns"
      :sticky-total-row="data.stickyTotalRow || null"
      :sticky-row-totals="!!data.stickyRowTotals"
      :sticky-col-totals="!!data.stickyColTotals"
      :get-cell-style="cellStyleFn"
      :wrap="wrapCells"
      :pagination="showPagination ? 'client' : 'none'"
      :page-size="effectivePageSize"
      :horizontal-scroll="true"
      :row-height="tableRowHeight(density)"
      :virtual-scroll="virtualizeRows"
      :window-row-model="virtualizeRows"
      :default-columns="false"
      :show-global-filter="false"
      :enable-column-filter="enableFiltering"
      :enable-column-format="enableColumnFormat"
      @format-column="onFormatColumn"
      :enable-column-reorder="false"
      :enable-cell-copy="false"
      :expansion="rowsExpandable ? 'multiple' : 'none'"
      :row-key="rowsExpandable ? expansionRowKey : undefined"
      :measure-expanded-rows="rowsExpandable"
      :class="{ 'wrap-enabled': wrapCells }"
      data-test="dashboard-panel-table"
      @row-click="
        (row: any, evt: MouseEvent) => $emit('row-click', evt ?? null, row, sortedRows.indexOf(row))
      "
    >
      <!-- JSON field inline renderer — the "Render Data as JSON / Array" field
           option. Registered as a per-column cell slot so the flagged column
           renders the raw accessor value as formatted JSON instead of the
           default text cell (the pre-OTable table did the same with a v-if on
           the cell). -->
      <template
        v-for="col in jsonFieldColumns"
        :key="`json-cell-${col.id}`"
        #[`cell-${col.id}`]="{ value }"
      >
        <JsonFieldRenderer :value="value" />
      </template>

      <template
        v-for="col in barGaugeColumns"
        :key="`bar-gauge-cell-${col.id}`"
        #[`cell-${col.id}`]="{ value, column, row }"
      >
        <ODataBarCell
          :value="value"
          :min="col.barRange?.min ?? 0"
          :max="col.barRange?.max ?? 0"
          :color="col.barColor?.(value) ?? null"
          :display="formatCellValue(value, column, row)"
          gauge
          :data-test="`dashboard-table-bar-gauge-${col.id}`"
        />
      </template>

      <template
        v-for="col in sparklineColumns"
        :key="`sparkline-cell-${col.id}`"
        #[`cell-${col.id}`]="{ value, column, row }"
      >
        <OSparkline
          v-if="parseSparklineValue(value)"
          :points="parseSparklineValue(value) ?? []"
          size="xs"
          :data-test="`dashboard-table-sparkline-${col.id}`"
        />
        <span v-else>{{ formatCellValue(value, column, row) }}</span>
      </template>

      <template
        v-for="col in linkFieldColumns"
        :key="`link-cell-${col.id}`"
        #[`cell-${col.id}`]="{ value, column, row }"
      >
        <a
          v-if="getHttpUrl(value)"
          :href="getHttpUrl(value) || undefined"
          target="_blank"
          rel="noopener noreferrer"
          class="text-text-link hover:text-text-link-hover hover:underline"
          @click.stop
        >
          {{ formatCellValue(value, column, row) }}
        </a>
        <span v-else>{{ formatCellValue(value, column, row) }}</span>
      </template>

      <template v-if="rowsExpandable" #expansion="{ row }">
        <!-- The detail cell spans every column; pinning it to the visible width keeps it readable while the table scrolls sideways. -->
        <dl
          class="text-compact sticky left-0 grid w-(--table-visible-width,auto) grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1 px-3 py-2"
          data-test="dashboard-table-row-detail"
        >
          <template v-for="col in otableColumns" :key="`detail-${col.id}`">
            <dt class="text-text-secondary">{{ col.header }}</dt>
            <dd class="text-text-body min-w-0 wrap-anywhere whitespace-pre-wrap">
              <JsonFieldRenderer v-if="col.showFieldAsJson" :value="row[col.accessorKey]" />
              <a
                v-else-if="getHttpUrl(row[col.accessorKey])"
                :href="getHttpUrl(row[col.accessorKey]) || undefined"
                target="_blank"
                rel="noopener noreferrer"
                class="text-text-link hover:text-text-link-hover inline-block max-w-full px-1 hover:underline"
                :data-test="`dashboard-table-row-detail-link-${col.id}`"
                @click.stop
              >
                {{ formatCellValue(row[col.accessorKey], col, row) }}
              </a>
              <!-- inline-block, because inline padding indents only the first line of a wrapped value. -->
              <span
                v-else
                class="rounded-default inline-block max-w-full px-1"
                :style="detailValueStyle(col, row)"
                :data-test="`dashboard-table-row-detail-value-${col.id}`"
                >{{ formatCellValue(row[col.accessorKey], col, row) }}</span
              >
            </dd>
          </template>
        </dl>
      </template>

      <!-- Forward parent-provided cell slots (e.g. a caller's trailing action column). -->
      <template v-for="name in forwardedCellSlots" :key="name" #[name]="scope">
        <slot :name="name" v-bind="scope" />
      </template>

      <template #cell-hover-actions="{ row, column, value }">
        <OButton
          v-if="isCopyableCellValue(value)"
          variant="ghost"
          size="icon-xs-circle"
          :data-test="`dashboard-table-cell-copy-${column.id}`"
          :data-copied="copiedCellKey === cellKey(column, row) ? 'true' : undefined"
          @click.stop="copyCellValue(value, column, row)"
        >
          <OIcon
            :name="copiedCellKey === cellKey(column, row) ? 'check' : 'content-copy'"
            size="xs"
          />
          <OTooltip :content="t('common.copy')" />
        </OButton>
        <OButton
          v-if="isCellDrillable(column.id)"
          variant="ghost"
          size="icon-xs-circle"
          :data-test="`dashboard-table-cell-drilldown-${column.id}`"
          @click.stop="onCellDrilldown({ columnId: column.id, row, value })"
        >
          <OIcon name="search" size="xs" />
          <OTooltip :content="t('dashboard.tableCellDrilldownTooltip')" />
        </OButton>
      </template>

      <!-- PanelSchemaRenderer excludes `table` panels from its own OEmptyState, so
           mirror the chart panels' "No Data" treatment here. Forwarded like #bottom
           so a parent can reword it — a triage table reports empty as "All clear". -->
      <template #empty>
        <slot name="empty">
          <OEmptyState
            size="inline"
            icon="bar-chart"
            :title="t('panel.noData')"
            :backdrop="false"
            data-test="no-data"
          />
        </slot>
      </template>

      <!-- Pagination footer: forward parent's #bottom slot or show default pagination controls -->
      <template #pagination-bar="scope">
        <slot name="bottom" v-bind="scope">
          <!-- This replaces OTable's built-in bar, so it carries its own separator and padding; with pagination off it shows the row count alone and drops that chrome. -->
          <div
            class="flex w-full items-center"
            :class="showPagination ? 'border-border-default min-h-10 border-t px-3 py-1' : 'pe-2'"
            data-test="dashboard-table-pagination"
          >
            <div class="flex-1" />
            <TablePaginationControls
              :show-pagination="showPagination"
              :pagination="{ page: scope.currentPage, rowsPerPage: scope.pageSize }"
              :total-rows="scope.totalRows"
              :pages-number="scope.totalPages"
              :is-first-page="scope.isFirstPage"
              :is-last-page="scope.isLastPage"
              @update:rows-per-page="scope.setPageSize"
              @first-page="scope.firstPage()"
              @prev-page="scope.prevPage()"
              @next-page="scope.nextPage()"
              @last-page="scope.lastPage()"
            />
          </div>
        </slot>
      </template>
    </OTable>
  </div>
</template>

<script lang="ts">
import {
  defineComponent,
  ref,
  computed,
  toRaw,
  watch,
  onMounted,
  onBeforeUnmount,
  type PropType,
} from "vue";
import { useI18nTyped } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import TablePaginationControls from "@/components/dashboards/addPanel/TablePaginationControls.vue";
import JsonFieldRenderer from "@/components/dashboards/panels/JsonFieldRenderer.vue";
import ODataBarCell from "@/lib/core/Table/cells/ODataBarCell.vue";
import OSparkline from "@/lib/data/Sparkline/OSparkline.vue";
import { parseSparklineValue, tableRowHeight } from "@/utils/dashboard/tableOptions";
import { TABLE_ROWS_PER_PAGE_DEFAULT_VALUE } from "@/utils/dashboard/constants";
import { getColorForTable } from "@/utils/dashboard/colorPalette";
import { isColorDark } from "@/utils/dashboard/chartColorUtils";
import {
  buildValueMappingCache,
  isMissingCell,
  lookupValueMappingFull,
} from "@/utils/dashboard/tableConfigUtils";
import { copyToClipboard } from "@/utils/clipboard";
import { guardFormula } from "@/utils/csvFormulaGuard";
import { calculateWidthText } from "@/utils/dashboard/chartDimensionUtils";
import { useStore } from "vuex";
import {
  wrapCsvValue,
  type TableExport,
  type TableExportColumn,
} from "@/composables/dashboard/usePanelActions";

type TableRow = Record<string, unknown>;

interface TableColumn {
  field?: string;
  name?: string;
  label?: string;
  header?: string;
  pinned?: string;
  size?: number;
  format?: (value: unknown, row: TableRow) => unknown;
}

interface SortColumn {
  field?: string | ((row: TableRow) => unknown);
  name?: string;
  sort?: (va: unknown, vb: unknown, a: TableRow, b: TableRow) => number;
}

const PINNED_WIDTH_MIN = 60;
const PINNED_WIDTH_MAX = 320;
const CELL_PADDING = 24;
const HEADER_PADDING = 16;
// Header cell: px-2 padding, a gap-1 and the size-4 sort icon beside the label.
const HEADER_CHROME = HEADER_PADDING + 4 + 16;
// The expand column (w-6) is sticky too once a column is pinned.
const EXPAND_COLUMN_WIDTH = 24;
// With no expand column the first cell is inset by OTable's --spacing-table-edge instead of its own padding.
const TABLE_EDGE_INSET = 14;

// 53-bit string hash (cyrb53): a short key per row instead of keeping every row's JSON alive.
const contentHash = (text: string): string => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
};

// A column's content width: its longest value or its header, whichever is wider.
const naturalColumnWidth = (col: TableColumn, rows: TableRow[], atEdge = false): number => {
  const field = col.field ?? col.name ?? "";
  let longest = "";
  for (const row of rows) {
    const value = col.format ? col.format(row[field], row) : row[field];
    const text = value == null ? "" : String(value);
    if (text.length > longest.length) longest = text;
  }
  const valueInset = atEdge ? TABLE_EDGE_INSET - CELL_PADDING / 2 : 0;
  const headerInset = atEdge ? TABLE_EDGE_INSET - HEADER_PADDING / 2 : 0;
  // eslint-disable-next-line local/no-hardcoded-px -- canvas text measurement takes a CSS px font size
  const valueWidth = calculateWidthText(longest, "13px") + CELL_PADDING + valueInset;
  const header = String(col.label ?? col.header ?? field);
  // eslint-disable-next-line local/no-hardcoded-px -- canvas text measurement takes a CSS px font size
  const headerWidth = calculateWidthText(header, "12px", "500") + HEADER_CHROME + headerInset;
  return Math.max(PINNED_WIDTH_MIN, valueWidth, headerWidth);
};
// A pinned column needs a fixed size for the sticky offsets after it; a very long one is capped.
const pinnedColumnWidth = (natural: number): number => Math.min(PINNED_WIDTH_MAX, natural);

export default defineComponent({
  name: "TableRenderer",
  components: {
    OTable,
    OEmptyState,
    OButton,
    OIcon,
    OTooltip,
    TablePaginationControls,
    JsonFieldRenderer,
    ODataBarCell,
    OSparkline,
  },
  props: {
    data: {
      required: true,
      type: Object,
      default: () => ({ rows: [], columns: {} }),
    },
    wrapCells: {
      required: false,
      type: Boolean,
      default: false,
    },
    valueMapping: {
      required: false,
      type: Array,
      default: () => [],
    },
    showPagination: {
      required: false,
      type: Boolean,
      default: false,
    },
    rowsPerPage: {
      required: false,
      type: Number,
      default: TABLE_ROWS_PER_PAGE_DEFAULT_VALUE,
    },
    enableFiltering: {
      required: false,
      type: Boolean,
      default: false,
    },
    /** Show the per-column "format this column" icon (add/edit panel only). */
    enableColumnFormat: {
      required: false,
      type: Boolean,
      default: false,
    },
    /** Column ids drillable → Logs (group-by fields); empty hides the button. */
    drilldownColumns: {
      required: false,
      type: Array as PropType<string[]>,
      default: () => [],
    },
    /** SELECT * / dynamic-columns tables: every cell is drillable. */
    drilldownAllColumns: {
      required: false,
      type: Boolean,
      default: false,
    },
    /** Row density (`table_density`); absent keeps the compact rows. */
    density: {
      required: false,
      type: String,
      default: undefined,
    },
    expandableRows: {
      required: false,
      type: Boolean,
      default: false,
    },
    /** Columns that identify a row (its dimensions), so an expanded row stays open when its values change. */
    rowKeyFields: {
      required: false,
      type: Array as PropType<string[]>,
      default: () => [],
    },
  },
  emits: ["row-click", "format-column", "explore-cell"],
  setup(props, { emit, slots }) {
    const store = useStore();
    const { t } = useI18nTyped();
    const tableRef = ref<any>(null);

    // "Records per page" is `v-model.number`, so clearing it yields "" — a
    // non-number that would silently disable OTable's page-size watch.
    const effectivePageSize = computed(() => {
      const n = Number(props.rowsPerPage);
      return Number.isFinite(n) && n > 0 ? n : TABLE_ROWS_PER_PAGE_DEFAULT_VALUE;
    });

    // Pivots carry many value/group columns and must scroll horizontally rather
    // than compress to fit; regular tables keep the fit-to-container layout.
    const isPivot = computed(() => ((props.data?.pivotHeaderLevels?.length as number) ?? 0) > 0);

    // Pivots stay whole because their row merge must see every row; a page is already small.
    // Wrapped rows are measured one by one, since drawing thousands of them at once locks the tab.
    const virtualizeRows = computed(() => !isPivot.value && !props.showPagination);

    // The client pagination row model is attached once at table creation, so
    // re-key the table on the pagination mode: without it, a table first mounted
    // with pagination off never starts slicing when it is toggled on.
    const paginationMode = computed(() => (props.showPagination ? "client" : "none"));

    // Pivot rows are merged cells, so a per-row detail view has no single row to show.
    // A one-field pivot has no header levels, but its row-field columns still mark it.
    const rowsExpandable = computed(
      () =>
        props.expandableRows &&
        !isPivot.value &&
        !((props.data?.columns as { _isRowField?: boolean }[] | undefined) ?? []).some(
          (col) => col?._isRowField,
        ),
    );

    // OTable reads rowKey once at creation, so the expansion toggle re-keys the table too.
    // Wrap re-keys it as well: rows measured while wrapped would keep their heights once it is off.
    const tableKey = computed(
      () => `${paginationMode.value}-${rowsExpandable.value}-${props.wrapCells}`,
    );

    // Dashboard rows carry no id; a dimension key survives sorts and value refreshes.
    const rowContentKey = (row: TableRow): string => {
      const fields = props.rowKeyFields;
      return contentHash(JSON.stringify(fields.length ? fields.map((field) => row[field]) : row));
    };
    // Only raw records share a dimension key; their content then tells them apart, so a newer record cannot take over an open row.
    const expansionRowIds = computed(() => {
      const ids = new WeakMap<object, string>();
      if (!rowsExpandable.value) return ids;
      const rows = ((props.data?.rows as TableRow[] | undefined) ?? []).filter(
        (row) => row && typeof row === "object",
      );
      const dimensionKeys = rows.map(rowContentKey);
      const shared = new Map<string, number>();
      for (const key of dimensionKeys) shared.set(key, (shared.get(key) ?? 0) + 1);
      const seen = new Map<string, number>();
      rows.forEach((row, i) => {
        const dimension = dimensionKeys[i];
        const content =
          (shared.get(dimension) ?? 0) > 1
            ? `${dimension}:${contentHash(JSON.stringify(row))}`
            : dimension;
        const count = seen.get(content) ?? 0;
        seen.set(content, count + 1);
        ids.set(toRaw(row), count ? `${content}#${count}` : content);
      });
      return ids;
    });
    const expansionRowKey = (row: TableRow): string =>
      expansionRowIds.value.get(toRaw(row)) ?? rowContentKey(row);

    const tableColumns = computed(() => (props.data?.columns as any[]) || []);

    // Width of the scroll area the rows are seen through; 0 until measured.
    const wrapperRef = ref<HTMLElement | null>(null);
    const visibleWidth = ref(0);
    const visibleWidthStyle = computed(() =>
      visibleWidth.value > 0 ? { "--table-visible-width": `${visibleWidth.value}px` } : undefined,
    );
    let widthObserver: ResizeObserver | null = null;
    const observeVisibleWidth = () => {
      widthObserver?.disconnect();
      const el = wrapperRef.value?.querySelector<HTMLElement>(
        '[data-test="o2-table-scroll-container"]',
      );
      if (!el || typeof ResizeObserver === "undefined") return;
      widthObserver = new ResizeObserver(() => {
        visibleWidth.value = el.clientWidth;
      });
      widthObserver.observe(el);
    };
    onMounted(observeVisibleWidth);
    watch(tableKey, () => observeVisibleWidth(), { flush: "post" });
    onBeforeUnmount(() => widthObserver?.disconnect());

    // Measured apart from the panel width, so resizing a panel does not rescan its rows.
    const pinnedMeasures = computed(() => {
      const columns = tableColumns.value as TableColumn[];
      const pinned = columns.filter((c) => c.pinned === "left");
      const rows = (props.data?.rows as TableRow[] | undefined) ?? [];
      const natural = new Map(
        pinned.map((col, i) => [
          col,
          col.size ?? naturalColumnWidth(col, rows, i === 0 && !rowsExpandable.value),
        ]),
      );
      const widths = new Map(
        pinned.map((col) => [col, col.size ?? pinnedColumnWidth(natural.get(col) ?? 0)]),
      );
      const others = pinned.length ? columns.filter((c) => c.pinned !== "left") : [];
      const otherWidths = others.map((col) => pinnedColumnWidth(naturalColumnWidth(col, rows)));
      return {
        pinned,
        natural,
        widths,
        narrowestOther: otherWidths.length ? Math.min(...otherWidths) : 0,
      };
    });

    // Columns pin left to right while the rest of the panel can still show one unpinned column whole.
    // The last pinned column is drawn at its full content width, so that width is what must fit.
    const pinnedLayout = computed(() => {
      const { pinned, natural, widths, narrowestOther } = pinnedMeasures.value;
      let kept = pinned;
      if (pinned.length && visibleWidth.value > 0) {
        let used = rowsExpandable.value ? EXPAND_COLUMN_WIDTH : 0;
        const fits = pinned.findIndex((col) => {
          const overflows = used + (natural.get(col) ?? 0) + narrowestOther > visibleWidth.value;
          used += widths.get(col) ?? 0;
          return overflows;
        });
        if (fits !== -1) kept = pinned.slice(0, fits);
      }
      return {
        unpinned: new Set(pinned.filter((col) => !kept.includes(col))),
        // Sticky offsets add up the earlier pinned columns' sizes, so only the last pinned one can fit its content.
        sized: new Map(kept.slice(0, -1).map((col) => [col, widths.get(col) ?? 0])),
      };
    });
    const sizedPinnedColumns = computed(() => pinnedLayout.value.sized);

    // Map the column config → OTableColumnDef. The original fields stay at the
    // top level (CSV export reads them there) and are mirrored into `meta` for
    // the cell/tfoot/merge engine; `_col` carries the whole config for cellStyleFn.
    const otableColumns = computed(() =>
      (tableColumns.value as any[]).map((col: any) => ({
        ...col,
        // Key on `field`, not `name`: `name` is the display label, so two columns
        // sharing a label would collide to the same column id.
        id: col.field ?? col.name,
        ...(pinnedLayout.value.unpinned.has(col) && { pinned: undefined }),
        ...(sizedPinnedColumns.value.has(col) && { size: sizedPinnedColumns.value.get(col) }),
        header: col.header ?? col.label ?? col.name ?? col.field,
        accessorKey: col.field ?? col.name,
        filterable: props.enableFiltering && !col._isRowField && !col._isTotalColumn,
        meta: {
          ...(col.meta ?? {}),
          // Without a width OTable falls back to TanStack's flat 150px; autoWidth
          // sizes each column to its content. Pivot fixes its own widths.
          ...(isPivot.value
            ? {}
            : sizedPinnedColumns.value.has(col)
              ? { fixedWidth: true }
              : { autoWidth: true }),
          _col: col,
          format: col.format,
          align: col.align,
          _isRowField: col._isRowField,
          _isTotalColumn: col._isTotalColumn,
          _totalColRightIndex: col._totalColRightIndex,
          formattable: props.enableColumnFormat && !col._isRowField && !col._isTotalColumn,
        },
      })),
    );

    // Row-field columns drive the pivot header row-field cells + body cell-merge.
    const pivotRowColumns = computed(() =>
      (tableColumns.value as any[]).filter((c: any) => c._isRowField),
    );

    // Columns the user flagged with "Render Data as JSON / Array"
    // (convertTableData stamps `showFieldAsJson` from the field option). Each
    // gets a `#cell-<id>` slot bound to JsonFieldRenderer.
    const jsonFieldColumns = computed(() =>
      (otableColumns.value as any[]).filter((c: any) => c.showFieldAsJson),
    );

    const barGaugeColumns = computed(() =>
      (otableColumns.value as any[]).filter(
        (c: any) => !c.showFieldAsJson && c.cellType === "bar_gauge",
      ),
    );
    const sparklineColumns = computed(() =>
      (otableColumns.value as any[]).filter(
        (c: any) => !c.showFieldAsJson && c.cellType === "sparkline",
      ),
    );

    // Only absolute http(s) URLs are links. This both avoids turning arbitrary
    // text into a link and prevents unsafe protocols such as javascript:.
    const getHttpUrl = (value: unknown): string | null => {
      if (typeof value !== "string") return null;
      const url = value.trim();
      if (!/^https?:\/\//i.test(url)) return null;
      try {
        const protocol = new URL(url).protocol;
        return protocol === "http:" || protocol === "https:" ? url : null;
      } catch {
        return null;
      }
    };

    // A column gets a cell slot only when at least one response value is a URL.
    // The slot still renders any mixed non-URL values as regular formatted text.
    const linkFieldColumns = computed(() => {
      const rows = (props.data?.rows as any[]) || [];
      return (otableColumns.value as any[]).filter((col: any) => {
        if (col.showFieldAsJson || col.cellType) return false;
        const field = col.field ?? col.name;
        return rows.some((row: any) => getHttpUrl(row?.[field]) !== null);
      });
    });

    const formatCellValue = (value: any, column: any, row: any): any => {
      const format = column?.meta?.format as ((value: any, row: any) => any) | undefined;
      return format ? format(value, row) : value;
    };

    /**
     * Computes the inline style for a given TanStack cell.
     * Handles auto-color mode (stable palette per distinct value) and
     * value-mapping color overrides.
     */
    // Component-level cache: colKey → (value → hex). Avoids mutating prop-derived col objects.
    const autoColorCache = new Map<string, Map<string, string>>();

    // Value-mapping lookup cache, rebuilt only when the mappings change.
    const valueMappingCache = computed(() => buildValueMappingCache(props.valueMapping));

    const evalCondition = (val: number, op: string, threshold: number): boolean => {
      switch (op) {
        case "<":
          return val < threshold;
        case ">":
          return val > threshold;
        case "<=":
          return val <= threshold;
        case ">=":
          return val >= threshold;
        case "=":
        case "==":
          return val === threshold;
        case "!=":
          return val !== threshold;
        default:
          return false;
      }
    };

    // Look up the original column config by its OTable column id. The key MUST
    // be built with the same `field ?? name` expression `otableColumns` uses for
    // `id`: on SQL panels `name` is the display label while `field` is the data
    // key, so keying on `name` missed every renamed column — silently dropping
    // its mono font, auto-colour, value-mapping and conditional-colour styles.
    const colById = computed(() => {
      const m = new Map<string, any>();
      for (const c of (tableColumns.value as any[]) || []) {
        m.set(c.field ?? c.name, c);
      }
      return m;
    });

    // Colour engine, in precedence order: auto-color palette → value-mapping →
    // conditional rules → column override.
    const drilldownColumnSet = computed(() => new Set(props.drilldownColumns));
    const isCellDrillable = (columnId: string) =>
      props.drilldownAllColumns || drilldownColumnSet.value.has(columnId);

    // Dedicated drilldown event (the search icon), independent of row-click, so it fires even when
    // a panel drilldown config would otherwise own plain cell clicks.
    const onCellDrilldown = (params: { columnId: string; row: any; value: any }) => {
      if (!isCellDrillable(params.columnId)) return;
      emit("explore-cell", params, sortedRows.value.indexOf(params.row));
    };

    const isCopyableCellValue = (value: any) =>
      value !== null && value !== undefined && String(value).trim() !== "";

    const copiedCellKey = ref<string | null>(null);
    let copiedTimer: ReturnType<typeof setTimeout> | null = null;
    const cellKey = (column: any, row: any) => `${column?.id}#${sortedRows.value.indexOf(row)}`;

    const copyCellValue = async (value: any, column: any, row: any) => {
      const text = String(formatCellValue(value, column, row) ?? "");
      const ok = await copyToClipboard(text, t, { silent: true });
      if (!ok) return;
      copiedCellKey.value = cellKey(column, row);
      if (copiedTimer) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => {
        copiedCellKey.value = null;
      }, 2000);
    };

    const cellStyleFn = computed(
      () =>
        (params: { columnId: string; row: any; value: any }): Record<string, any> => {
          const col = colById.value.get(params.columnId);
          const value = params.value;

          // Number / timestamp columns render monospace so digits align. Merged
          // into every branch below so it composes with the colour rules.
          const base: Record<string, any> = col?.mono ? { fontFamily: "var(--font-mono)" } : {};

          // 1) Auto color mode — stable palette per distinct string value.
          if (col?.colorMode === "auto") {
            const palette = getColorForTable(store.state.theme);
            const key = String(value);
            const colKey = col.field ?? col.name;
            if (!autoColorCache.has(colKey)) autoColorCache.set(colKey, new Map<string, string>());
            const map = autoColorCache.get(colKey)!;
            if (!map.has(key)) map.set(key, palette[map.size % palette.length]);
            const hex = map.get(key) as string;
            return {
              ...base,
              backgroundColor: hex,
              color: isColorDark(hex) ? "#ffffff" : "#000000",
            };
          }

          // 2) Value-mapping colors — `color` is the background, `textColor` the text.
          const found = lookupValueMappingFull(value, valueMappingCache.value);
          if (found) {
            const isHex = (c: any) =>
              typeof c === "string" && /^#([A-Fa-f0-9]{6}|[A-Fa-f0-9]{3})$/i.test(c);
            const bg = isHex(found.color) ? found.color : "";
            const txt = isHex(found.textColor)
              ? found.textColor
              : bg
                ? isColorDark(bg)
                  ? "#ffffff"
                  : "#000000"
                : "";
            if (bg || txt) {
              const style: Record<string, any> = { ...base };
              if (bg) style.backgroundColor = bg;
              if (txt) style.color = txt;
              return style;
            }
          }

          // 3) Conditional styling rules — last matching rule wins.
          const conditionalRules = col?.conditionalRules as any[] | undefined;
          if (conditionalRules?.length) {
            const numVal = parseFloat(String(value));
            if (!isNaN(numVal)) {
              let matched: any = null;
              for (const rule of conditionalRules) {
                if (evalCondition(numVal, rule.operator, rule.threshold)) matched = rule;
              }
              if (matched) {
                const style: Record<string, any> = { ...base };
                if (matched.bgColor) style.backgroundColor = matched.bgColor;
                if (matched.textColor) style.color = matched.textColor;
                if (Object.keys(style).length > Object.keys(base).length) return style;
              }
            }
          }

          // 4) Column-level text / background color override.
          if (col?.bgColor || col?.textColor) {
            const style: Record<string, any> = { ...base };
            if (col.bgColor) style.backgroundColor = col.bgColor;
            if (col.textColor) style.color = col.textColor;
            return style;
          }

          return base;
        },
    );

    // The detail view shows a value with the same colours its cell has.
    const detailValueStyle = (col: { id: string; accessorKey: string }, row: TableRow) =>
      cellStyleFn.value({ columnId: col.id, row, value: row[col.accessorKey] });

    // ── Dashboard sort state (parent-managed, passed into TenstackTable) ──────
    const localSortBy = ref<string>("");
    const localSortOrder = ref<"asc" | "desc">("asc");

    const sortRows = (rows: TableRow[], columns: SortColumn[]): TableRow[] => {
      if (!localSortBy.value) return rows;
      const col = columns?.find(
        // sort-change now emits col.field (unique data key) as the id, so match on field.
        // Fall back to name comparison for any legacy or non-field column definitions.
        (c) => (c.field ?? c.name) === localSortBy.value,
      );
      // col.field is the actual row data key; localSortBy is the column field id emitted by sort-change
      const dataKey = col?.field ?? localSortBy.value;
      return [...rows].sort((a, b) => {
        const va = typeof dataKey === "function" ? dataKey(a) : a[dataKey];
        const vb = typeof dataKey === "function" ? dataKey(b) : b[dataKey];
        let result: number;
        if (col?.sort) {
          result = col.sort(va, vb, a, b);
        } else if (typeof va === "number" && typeof vb === "number") {
          result = va - vb;
        } else {
          result = String(va ?? "").localeCompare(String(vb ?? ""));
        }
        return localSortOrder.value === "desc" ? -result : result;
      });
    };

    const sortedRows = computed(() =>
      sortRows((props.data.rows as TableRow[]) || [], props.data.columns as SortColumn[]),
    );

    const handleSortChange = (by: string, order: "asc" | "desc") => {
      localSortBy.value = by;
      localSortOrder.value = order;
    };

    // Reset sort when columns change (e.g. dashboard re-query with different fields)
    watch(
      () => props.data.columns,
      () => {
        localSortBy.value = "";
        localSortOrder.value = "desc";
      },
    );

    // The whole result is exported, not just the page on screen, filtered and sorted the way the panel shows it.
    const exportSource = (
      table?: TableExport,
    ): { columns: TableExportColumn[]; rows: TableRow[] } => {
      const columns = table?.columns ?? ((props.data?.columns as TableExportColumn[]) || []);
      const rows = table?.rows ?? ((props.data?.rows as TableRow[]) || []);
      const sorted = sortRows(rows, columns);
      return { columns, rows: tableRef.value?.filterRows(sorted) ?? sorted };
    };

    // Re-fetched export columns carry no formatter, so it comes from the column shown on screen.
    const displayFormat = (key: string) =>
      ((props.data?.columns as TableColumn[] | undefined) ?? []).find(
        (col) => (col.field ?? col.name) === key,
      )?.format;

    const toCsv = (cols: TableExportColumn[], rows: TableRow[]): string => {
      const headers = cols.map((c) => c.label ?? c.name);
      const lines = [
        headers.map(wrapCsvValue).join(","),
        ...rows.map((row) =>
          cols
            .map((c) => {
              const key = c.field ?? c.name;
              const raw = row[key];
              // Missing cells take the displayed column's text so NULL and "" export as they display.
              const format = isMissingCell(raw) ? displayFormat(key) : undefined;
              const val = format ? format(raw, row) : raw;
              return `"${guardFormula(val ?? "").replace(/"/g, '""')}"`;
            })
            .join(","),
        ),
      ];
      return lines.join("\n");
    };

    const getTableCsvString = (): string => {
      const { columns, rows } = exportSource();
      return toCsv(columns, rows);
    };

    const saveBlob = (content: string, type: string, fileName: string) => {
      const blob = new Blob([content], { type });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(url);
    };

    const downloadTableAsCSV = (title?: string, table?: TableExport): number => {
      const { columns, rows } = exportSource(table);
      const csv = toCsv(columns, rows);
      if (!csv) return 0;
      saveBlob(csv, "text/csv", `${title || "table"}.csv`);
      return rows.length;
    };

    const downloadTableAsJSON = (title?: string, table?: TableExport): number => {
      const { columns, rows: source } = exportSource(table);
      // Strip the internal per-query marker (`__q`) so it never leaks into exports.
      const rows = source.map((row) => {
        const copy = { ...row };
        delete copy.__q;
        return copy;
      });
      const content = JSON.stringify({ columns, rows }, null, 2);
      saveBlob(content, "application/json", `${title || "table"}.json`);
      return rows.length;
    };

    // Adapt the 3-state server-sort payload (clear = empty column) to local state.
    const onOTableSortChange = (params: { column: string; order: "asc" | "desc" }) =>
      handleSortChange(params.column ?? "", params.order ?? "asc");

    const onFormatColumn = (columnId: string) => {
      const col = colById.value.get(columnId);
      emit("format-column", col?.alias ?? columnId);
    };

    // Forward any parent-provided `#cell-<id>` slots to OTable so callers can add custom cells.
    const forwardedCellSlots = computed(() =>
      Object.keys(slots).filter((n) => n.startsWith("cell-")),
    );

    return {
      forwardedCellSlots,
      t,
      tableRef,
      wrapperRef,
      visibleWidthStyle,
      tableColumns,
      otableColumns,
      pivotRowColumns,
      jsonFieldColumns,
      barGaugeColumns,
      sparklineColumns,
      parseSparklineValue,
      tableRowHeight,
      linkFieldColumns,
      getHttpUrl,
      formatCellValue,
      cellStyleFn,
      effectivePageSize,
      virtualizeRows,
      tableKey,
      rowsExpandable,
      expansionRowKey,
      detailValueStyle,
      sortedRows,
      localSortBy,
      localSortOrder,
      handleSortChange,
      onOTableSortChange,
      onFormatColumn,
      onCellDrilldown,
      isCellDrillable,
      isCopyableCellValue,
      copyCellValue,
      copiedCellKey,
      cellKey,
      getTableCsvString,
      downloadTableAsCSV,
      downloadTableAsJSON,
    };
  },
});
</script>

<style scoped>
/* keep(lib-override:tenstack-table): overrides for TenstackTable / OScrollContainer
   child DOM (pivot cells, td/th, scroll container) and print-layout fixes that
   utilities can't target. All selectors are scoped under this component's
   .table-wrapper root; child-rendered nodes are reached via :deep(). */

/* Remove border-radius from the shared scroll container (logs keeps its corner radius) */
.table-wrapper :deep(.o2-scroll-container) {
  border-radius: 0;
}

/* Dashboard table cells should not use the monospace font from tenstack-table.scss */
.table-wrapper :deep(td) {
  font-family: var(--font-sans);
}

/* Column dividers drawn as a header-only ::after, since resize is off here.
   Sticky header cells are positioned already and must stay sticky. */
.table-wrapper :deep(thead th:not(.sticky)) {
  position: relative;
}
.table-wrapper :deep(thead th:not(:last-child))::after {
  content: "";
  position: absolute;
  top: 50%;
  right: 0;
  transform: translateY(-50%);
  height: 1rem;
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: the column divider is a 1-device-pixel rule and must not scale with text or it smears at fractional zoom */
  width: 1px;
  background: var(--color-border-default);
}
/* The row-field header spans every level (rowspan), so a short centered stub
   would float on the group→value boundary — draw it full-height instead. */
.table-wrapper :deep(thead th.o2-pivot-rowfield-th)::after {
  top: 0;
  bottom: 0;
  height: auto;
  transform: none;
}

.table-wrapper :deep(.pivot-group-header) {
  font-weight: 600;
  /* 1px so this matches the value→data separator weight; heavier lines on both
     sides of a short value row read as a double line. */
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: the pivot group-header rule is a 1-device-pixel border and must not scale with text or it smears at fractional zoom */
  border-bottom: 1px solid var(--color-table-row-divider);
}

.table-wrapper :deep(.pivot-value-header) {
  font-weight: 500;
  font-size: 0.85em;
}

@media print {
  .table-wrapper {
    position: relative !important;
    height: 100% !important;
    max-height: none !important;
    overflow: hidden !important;
  }
}

/* Layered to outrank the global print reset in base-elements.css, which sets every .h-full to height:auto and every scroll area to overflow:visible. */
@layer base {
  @media print {
    /* Keep the table panel at its grid-cell height; grown ancestors push the footer past the cell's clip. */
    :global(.grid-stack-item-content:has([data-test="dashboard-table-renderer-wrapper"]) .h-full) {
      height: 100% !important;
    }

    /* Rows cannot scroll on paper; clip them above the footer instead of painting over it. */
    .table-wrapper :deep([data-test="o2-table-scroll-container"]) {
      overflow: clip !important;
    }
  }
}
</style>
