// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * useTracesTableColumns
 *
 * Provides a `columns` ref (ColumnDef[]) and a `buildColumns()` method.
 * Call `buildColumns()` explicitly whenever the column list needs to be
 * rebuilt — e.g. after loading selectedFields from localStorage, after a
 * mode switch, or after the user adds/removes/reorders a column.
 *
 * Cell rendering is handled via scoped slots on <OTable>:
 *   #cell-{columnId}="{ row, value, column }"
 *
 * Column order is fully driven by `selectedFields` (an ordered string[]).
 * LLM columns (input_tokens, output_tokens, cost) are injected dynamically
 * before `service_latency` in traces mode when `showLlmColumns` is true;
 * they are NOT stored in `selectedFields`.
 *
 * Usage:
 *   const { columns, buildColumns } = useTracesTableColumns()
 *   buildColumns(showLlmColumns, searchMode, selectedFields)
 */

import { h, ref } from "vue";
import { useStore } from "vuex";
import { timestampToTimezoneDate } from "@/utils/zincutils";
import { formatTimeWithSuffix } from "@/utils/formatters";
import { raw, useI18nTyped, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { SPAN_KIND_MAP } from "@/utils/traces/constants";
import { LOGS_FIELD_COL_MAX_WIDTH } from "@/utils/logs/logsTableLayout";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import {
  SPAN_ERROR_COLUMN_ID,
  SPAN_EVENTS_COLUMN_ID,
  spanResultCellsFor,
} from "@/plugins/traces/components/spanResultCells";

/** IDs of LLM columns injected at runtime — never stored in selectedFields. */
export const LLM_COLUMN_IDS = new Set(["input_tokens", "output_tokens", "cost"]);

/** IDs of the Spans-view columns derived per row — never stored in selectedFields. */
export const SPAN_DERIVED_COLUMN_IDS = new Set([SPAN_ERROR_COLUMN_ID, SPAN_EVENTS_COLUMN_ID]);

// Typed-SQL columns formatted by name, kept explicit so a user's own column is not reformatted by accident;
// a computed item that reads no duration or span time is never shown as a duration.
const RESULT_TIME_COLUMNS = new Set(["_timestamp", "first_seen", "last_seen"]);
const EXACT_NS_KEYS = new Set(["start_time", "end_time"]);
const RESULT_DURATION_COLUMN = /^(duration|trace_duration|p(50|75|90|95|99)(_duration)?)$/;
// The server writes a timestamp-typed result, such as a histogram() bucket, as a UTC time with no zone.
const ZONELESS_UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/;
const RESULT_COLUMN_MIN_WIDTH = 160;

/**
 * Known column metadata. Any field name NOT in this map gets a generic
 * prettified header and default width.
 *
 * `headerKey` stays an i18n key, not resolved text: this map is at module scope,
 * so `t()` here would freeze the copy at the locale active on import.
 */
const KNOWN_COLUMN_META: Record<
  string,
  {
    headerKey: I18nKey;
    headerTooltipKey?: I18nKey;
    size: number;
    meta: Record<string, unknown>;
    accessorFn?: (row: any) => any;
    sortable?: boolean;
  }
> = {
  service_name: {
    headerKey: "traces.tableColumns.service",
    size: 160,
    meta: { cellClass: "text-text-secondary" },
  },
  operation_name: {
    headerKey: "traces.tableColumns.operationName",
    size: 200,
    meta: { cellClass: "text-text-secondary" },
  },
  duration: {
    headerKey: "traces.tableColumns.duration",
    size: 120,
    meta: {
      sortable: true,
      cellClass: "text-text-heading!",
    },
  },
  spans: {
    headerKey: "traces.tableColumns.spans",
    headerTooltipKey: "traces.results.spansColumnTooltip",
    size: 100,
    meta: {
      align: "right",
      cellClass: "text-text-secondary!",
    },
    accessorFn: (row: any) => row.spans,
  },
  span_kind: {
    headerKey: "traces.tableColumns.spanKind",
    size: 120,
    meta: { align: "left", closable: true },
    accessorFn: (row: any) => SPAN_KIND_MAP[row.span_kind] ?? row.span_kind ?? "",
  },
  span_status: {
    headerKey: "traces.tableColumns.spanStatus",
    size: 120,
    meta: { align: "left", disableCellAction: true },
  },
  status: {
    headerKey: "traces.tableColumns.status",
    size: 120,
    meta: { align: "left", disableCellAction: true },
  },
  service_latency: {
    headerKey: "traces.tableColumns.serviceLatency",
    size: 160,
    meta: { disableCellAction: true },
  },
  input_tokens: {
    headerKey: "traces.tableColumns.inputTokens",
    size: 130,
    meta: { align: "right" },
  },
  output_tokens: {
    headerKey: "traces.tableColumns.outputTokens",
    size: 130,
    meta: { align: "right" },
  },
  cost: {
    headerKey: "traces.tableColumns.cost",
    size: 130,
    meta: { align: "right" },
  },
};

function toColumnDef(
  fieldName: string,
  t: TranslateFn,
  searchMode?: "traces" | "spans",
): OTableColumnDef<Record<string, any>> {
  const known = KNOWN_COLUMN_META[fieldName];
  // "status" is a traces-mode special column; in spans mode treat it as generic
  if (known && !(fieldName === "status" && searchMode === "spans")) {
    return {
      id: fieldName,
      header: t(known.headerKey),
      size: known.size,
      meta: {
        ...known.meta,
        ...(known.headerTooltipKey ? { headerTooltip: t(known.headerTooltipKey) } : {}),
      },
      ...(known.accessorFn ? { accessorFn: known.accessorFn } : {}),
      ...(known.sortable ? { sortable: known.sortable } : {}),
    };
  }
  // Generic: prettify field name as header, default size
  const header = fieldName.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  return {
    id: fieldName,
    header: raw(header),
    size: 160,
    meta: { closable: true },
    accessorFn: (row: any) => row[fieldName],
  };
}

function spanDerivedColumns(
  t: TranslateFn,
  timestampField: string,
): OTableColumnDef<Record<string, any>>[] {
  return [
    {
      id: SPAN_ERROR_COLUMN_ID,
      header: t("traces.results.errorColumn"),
      size: 240,
      meta: { align: "left", disableCellAction: true, cellOverflowTooltip: false },
      accessorFn: (row: any) => {
        const error = spanResultCellsFor(row, timestampField).error;
        return error ? [error.code, error.message].filter(Boolean).join(" ") : "";
      },
    },
    {
      id: SPAN_EVENTS_COLUMN_ID,
      header: t("traces.results.eventsColumn"),
      size: 150,
      meta: { align: "left", disableCellAction: true, cellOverflowTooltip: false },
      accessorFn: (row: any) => spanResultCellsFor(row, timestampField).events.total,
    },
  ];
}

function resultCellValue(row: any, key: string): unknown {
  // JSON.parse rounds 19-digit ns times; nsFieldsPatch keeps the exact digits in a string copy.
  const value = EXACT_NS_KEYS.has(key) ? (row?.[`_${key}_ns`] ?? row?.[key]) : row?.[key];
  return value !== null && typeof value === "object" ? JSON.stringify(value) : value;
}

function resultColumnWidth(
  key: string,
  rows: Record<string, any>[],
  notDuration: boolean,
  timeBucket: boolean,
): number {
  // Shown text can be longer than the raw value; the formats are fixed-width, so any zone measures it.
  const format =
    resultColumnFormat(key, "UTC", notDuration, timeBucket) ?? ((value: unknown) => value);
  let chars = key.length + 2;
  for (const row of rows.slice(0, 5))
    chars = Math.max(chars, String(format(resultCellValue(row, key)) ?? "").length);
  return Math.min(Math.max(chars * 8 + 24, RESULT_COLUMN_MIN_WIDTH), LOGS_FIELD_COL_MAX_WIDTH);
}

/** Marks the last non-timestamp column to absorb leftover width, which clamps every other column to its size. */
export function fillLastColumn<TRow>(cols: OTableColumnDef<TRow>[], timestampCol: string): void {
  for (const col of cols) {
    if (!(col.meta as Record<string, unknown> | undefined)?.fillRemaining) continue;
    const {
      autoWidth: _autoWidth,
      fillRemaining: _fillRemaining,
      ...meta
    } = col.meta as Record<string, unknown>;
    col.meta = meta;
    delete col.minSize;
  }
  const last = cols.at(-1);
  if (!last || last.id === timestampCol) return;
  last.minSize = last.size;
  last.meta = { ...last.meta, autoWidth: true, fillRemaining: true };
}

/** One column per field typed SQL returned, headed by its name or alias; hinted columns get an info icon and tooltip. */
export function buildResultColumns(
  keys: string[],
  hints: Record<string, I18nText> = {},
  notDurationNames: string[] = [],
  rows: Record<string, any>[] = [],
  timeBucketNames: string[] = [],
): OTableColumnDef<Record<string, any>>[] {
  const notDuration = new Set(notDurationNames.map((name) => name.toLowerCase()));
  const timeBucket = new Set(timeBucketNames.map((name) => name.toLowerCase()));
  const cols: OTableColumnDef<Record<string, any>>[] = keys.map((key) => ({
    id: key,
    header: hints[key]
      ? () =>
          h("span", { class: "inline-flex items-center gap-1" }, [
            key,
            h(OIcon, {
              name: "info-outline",
              size: "xs",
              class: "text-text-secondary shrink-0",
              "data-test": "traces-sql-column-hint",
            }),
          ])
      : raw(key),
    size: resultColumnWidth(
      key,
      rows,
      notDuration.has(key.toLowerCase()),
      timeBucket.has(key.toLowerCase()),
    ),
    meta: {
      ...(hints[key] ? { headerTooltip: hints[key] } : {}),
      ...(notDuration.has(key.toLowerCase()) ? { notDuration: true } : {}),
      ...(timeBucket.has(key.toLowerCase()) ? { timeBucket: true } : {}),
    },
    accessorFn: (row: any) => resultCellValue(row, key),
  }));
  fillLastColumn(cols, "");
  return cols;
}

/** Display formatter for a typed-SQL result column: µs durations, µs epoch times and computed zoneless UTC times. */
export function resultColumnFormat(
  key: string,
  timezone: string,
  notDuration = false,
  timeBucket = false,
): ((value: unknown) => unknown) | undefined {
  if (RESULT_TIME_COLUMNS.has(key))
    return (value) =>
      typeof value === "number"
        ? timestampToTimezoneDate(value / 1000, timezone, "yyyy-MM-dd HH:mm:ss.SSS")
        : value;
  if (!notDuration && RESULT_DURATION_COLUMN.test(key))
    return (value) => (typeof value === "number" ? formatTimeWithSuffix(value) : value);
  // Only a time bucket function returns such a time; other text keeps its value.
  if (timeBucket)
    return (value) =>
      typeof value === "string" && ZONELESS_UTC_TIME.test(value)
        ? timestampToTimezoneDate(Date.parse(`${value}Z`), timezone, "yyyy-MM-dd HH:mm:ss.SSS")
        : value;
  return undefined;
}

export function useTracesTableColumns() {
  /**
   * Rebuild the `columns` ref from the given parameters.
   * Call this whenever selectedFields, searchMode, or showLlmColumns changes.
   */
  const columns = ref<OTableColumnDef<Record<string, any>>[]>([]);
  const store = useStore();
  const { t } = useI18nTyped();

  const buildColumns = (
    showLlmColumns: boolean,
    searchMode: "traces" | "spans",
    selectedFields: string[],
  ): OTableColumnDef<Record<string, any>>[] => {
    const cols: OTableColumnDef<Record<string, any>>[] = selectedFields
      .filter((field) => !SPAN_DERIVED_COLUMN_IDS.has(field))
      .map((field) => toColumnDef(field, t, searchMode));

    const timestampCol = store?.state?.zoConfig?.timestamp_column || "_timestamp";
    if (!selectedFields.find((col) => col === timestampCol))
      cols.unshift({
        id: timestampCol,
        header: raw(`${t("traces.timestamp")} (${store.state.timezone})`),
        size: 210,
        meta: { sortable: true, headerClass: "capitalize!" },
        accessorFn: (row: any) => {
          const micros = row[timestampCol] ?? row["zo_sql_timestamp"];
          // A typed-SQL row may have no timestamp; formatting it would print "Invalid DateTime".
          if (micros === undefined || micros === null) return "";
          return timestampToTimezoneDate(
            micros / 1000,
            store.state.timezone,
            "yyyy-MM-dd HH:mm:ss.SSS",
          );
        },
      });

    // Inject LLM columns just before service_latency in traces mode.
    // They are not stored in selectedFields — managed by the showLlmColumns flag.
    if (searchMode === "traces" && showLlmColumns) {
      const tailIdx = cols.findIndex((c) => c.id === "service_latency");
      const llm: OTableColumnDef<Record<string, any>>[] = [];

      if (!selectedFields.includes("input_tokens")) {
        llm.push(toColumnDef("input_tokens", t, searchMode));
      }
      if (!selectedFields.includes("output_tokens")) {
        llm.push(toColumnDef("output_tokens", t, searchMode));
      }
      if (!selectedFields.includes("cost")) {
        llm.push(toColumnDef("cost", t, searchMode));
      }

      if (tailIdx !== -1) {
        cols.splice(tailIdx, 0, ...llm);
      } else {
        cols.push(...llm);
      }
    }

    // In spans mode, all columns support sort
    if (searchMode === "spans") {
      cols.forEach((col) => {
        if (col.meta) {
          (col.meta as Record<string, unknown>).sortable = true;
        }
      });

      const statusIdx = cols.findIndex((c) => c.id === "span_status");
      const derived = spanDerivedColumns(t, timestampCol);
      if (statusIdx === -1) cols.push(...derived);
      else cols.splice(statusIdx + 1, 0, ...derived);
    }

    // The pinned timestamp column anchors the row, so only the others can be hidden.
    cols.forEach((col) => {
      if (col.id !== timestampCol) col.hideable = true;
    });

    fillLastColumn(cols, timestampCol);

    columns.value = cols;
    return cols;
  };

  return { columns, buildColumns };
}
