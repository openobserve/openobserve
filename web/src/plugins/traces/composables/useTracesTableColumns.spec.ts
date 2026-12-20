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

import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";

// vi.mock calls are hoisted — must appear before any imports of the tested module.

vi.mock("vue-i18n", () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

vi.mock("vuex", () => ({
  useStore: () => ({
    state: {
      timezone: "UTC",
      zoConfig: { timestamp_column: "_timestamp" },
    },
  }),
}));

vi.mock("@/utils/zincutils", () => ({
  timestampToTimezoneDate: vi.fn((ms: number) => `formatted:${ms}`),
}));

vi.mock("@/utils/traces/constants", () => ({
  SPAN_KIND_MAP: {
    "0": "Unspecified",
    "1": "Internal",
    "2": "Server",
    "3": "Client",
    "4": "Producer",
    "5": "Consumer",
  },
}));

import { analyzeTracesSql } from "@/utils/traces/tracesSql";
import {
  buildResultColumns,
  resultColumnFormat,
  useTracesTableColumns,
  fillLastColumn,
  LLM_COLUMN_IDS,
  SPAN_DERIVED_COLUMN_IDS,
} from "./useTracesTableColumns";
import { timestampToTimezoneDate } from "@/utils/zincutils";
import { raw } from "@/types/i18n";

// Default ordered field lists (mirror DEFAULT_TRACE_COLUMNS in useTraces.ts)
const DEFAULT_SPANS_FIELDS = [
  "_timestamp",
  "service",
  "operation_name",
  "duration",
  "span_status",
  "status_code",
  "method",
];
const DEFAULT_TRACES_FIELDS = [
  "_timestamp",
  "service",
  "operation_name",
  "duration",
  "spans",
  "status",
  "service_latency",
];

/** Column ids that come from selectedFields, without the Spans-view derived columns. */
const fieldIds = (cols: { id: string }[]) =>
  cols.map((c) => c.id).filter((id) => !SPAN_DERIVED_COLUMN_IDS.has(id));

/** Helper: create composable and immediately call buildColumns. Returns columns.value. */
function buildCols(
  showLlmColumns: boolean,
  searchMode: "traces" | "spans",
  selectedFields: string[],
) {
  const { buildColumns } = useTracesTableColumns();
  return buildColumns(showLlmColumns, searchMode, selectedFields);
}

describe("useTracesTableColumns", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  // ── LLM_COLUMN_IDS export ─────────────────────────────────────────────────

  describe("LLM_COLUMN_IDS", () => {
    it("should contain input_tokens, output_tokens, cost", () => {
      expect(LLM_COLUMN_IDS.has("input_tokens")).toBe(true);
      expect(LLM_COLUMN_IDS.has("output_tokens")).toBe(true);
      expect(LLM_COLUMN_IDS.has("cost")).toBe(true);
    });
  });

  // ── spans mode ────────────────────────────────────────────────────────────

  describe("spans mode — default fields", () => {
    it("should return 7 columns matching the default spans field order", () => {
      const cols = buildCols(false, "spans", [...DEFAULT_SPANS_FIELDS]);
      expect(fieldIds(cols)).toEqual(DEFAULT_SPANS_FIELDS);
    });

    it("should NOT include spans or service_latency", () => {
      const ids = buildCols(false, "spans", [...DEFAULT_SPANS_FIELDS]).map((c) => c.id);
      expect(ids).not.toContain("spans");
      expect(ids).not.toContain("service_latency");
    });

    it("should NOT include LLM columns even when showLlmColumns is true", () => {
      const ids = buildCols(true, "spans", [...DEFAULT_SPANS_FIELDS]).map((c) => c.id);
      expect(ids).not.toContain("input_tokens");
      expect(ids).not.toContain("output_tokens");
      expect(ids).not.toContain("cost");
    });
  });

  describe("Columns button", () => {
    it.each(["spans", "traces"] as const)(
      "lets every %s column but the pinned timestamp be hidden",
      (mode) => {
        const fields = mode === "spans" ? DEFAULT_SPANS_FIELDS : DEFAULT_TRACES_FIELDS;
        const cols = buildCols(true, mode, [...fields]);
        expect(cols.filter((c) => !c.hideable).map((c) => c.id)).toEqual(["_timestamp"]);
      },
    );
  });

  describe("spans mode — user removes status_code", () => {
    it("should not include status_code when absent from selectedFields", () => {
      const fields = DEFAULT_SPANS_FIELDS.filter((f) => f !== "status_code");
      const cols = buildCols(false, "spans", fields);
      expect(cols.map((c) => c.id)).not.toContain("status_code");
      expect(fieldIds(cols)).toHaveLength(6);
    });
  });

  describe("spans mode — empty selectedFields", () => {
    it("should return 1 column with timestamp", () => {
      expect(fieldIds(buildCols(false, "spans", []))).toHaveLength(1);
    });
  });

  describe("spans mode — custom extra field added", () => {
    it("should include the custom field at the end", () => {
      const fields = [...DEFAULT_SPANS_FIELDS, "http_url"];
      const ids = buildCols(false, "spans", fields).map((c) => c.id);
      expect(ids).toContain("http_url");
      expect(ids[ids.length - 1]).toBe("http_url");
    });

    it("should use a prettified header for unknown field names", () => {
      const cols = buildCols(false, "spans", ["http_url"]);
      expect(cols.find((c) => c.id === "http_url")?.header).toBe("Http Url");
    });
  });

  describe("spans mode — user reorders columns", () => {
    it("should respect a custom field order", () => {
      const reordered = [
        "service",
        "_timestamp",
        "status_code",
        "operation_name",
        "duration",
        "span_status",
        "method",
      ];
      expect(fieldIds(buildCols(false, "spans", reordered))).toEqual(reordered);
    });
  });

  // ── span_kind column metadata and accessorFn ──────────────────────────────

  describe("span_kind column metadata and accessorFn", () => {
    function getSpanKindCol() {
      return buildCols(false, "spans", ["span_kind"]).find((c) => c.id === "span_kind");
    }

    // The mocked `t` above echoes keys back, so the header comes out as its key.
    it("should translate the Span Kind header key", () => {
      expect(getSpanKindCol()?.header).toBe("traces.tableColumns.spanKind");
    });

    it("should use size 120", () => {
      expect(getSpanKindCol()?.size).toBe(120);
    });

    it("should have meta.align=left, closable=true (OTable auto-detects cell slots — no meta.slot)", () => {
      const meta = getSpanKindCol()?.meta as Record<string, unknown>;
      expect(meta?.align).toBe("left");
      expect(meta?.slot).toBeUndefined();
      expect(meta?.closable).toBe(true);
    });

    it("should have an accessorFn defined", () => {
      expect(typeof (getSpanKindCol() as any)?.accessorFn).toBe("function");
    });

    it("should return 'Server' when span_kind is '2'", () => {
      const accessorFn = (getSpanKindCol() as any)?.accessorFn as (row: any) => string;
      expect(accessorFn({ span_kind: "2" })).toBe("Server");
    });

    it("should return 'Unspecified' when span_kind is '0'", () => {
      const accessorFn = (getSpanKindCol() as any)?.accessorFn as (row: any) => string;
      expect(accessorFn({ span_kind: "0" })).toBe("Unspecified");
    });

    it("should pass through the raw value when span_kind is unknown (e.g. '99')", () => {
      const accessorFn = (getSpanKindCol() as any)?.accessorFn as (row: any) => string;
      expect(accessorFn({ span_kind: "99" })).toBe("99");
    });

    it("should return empty string when span_kind is undefined", () => {
      const accessorFn = (getSpanKindCol() as any)?.accessorFn as (row: any) => string;
      expect(accessorFn({ span_kind: undefined })).toBe("");
    });

    it("should return empty string when span_kind is missing from the row", () => {
      const accessorFn = (getSpanKindCol() as any)?.accessorFn as (row: any) => string;
      expect(accessorFn({})).toBe("");
    });
  });

  // ── traces mode ───────────────────────────────────────────────────────────

  describe("traces mode — default fields, no LLM", () => {
    it("should return 7 columns matching the default traces field order", () => {
      const cols = buildCols(false, "traces", [...DEFAULT_TRACES_FIELDS]);
      expect(cols.map((c) => c.id)).toEqual(DEFAULT_TRACES_FIELDS);
    });

    it("should NOT include input_tokens, output_tokens, cost", () => {
      const ids = buildCols(false, "traces", [...DEFAULT_TRACES_FIELDS]).map((c) => c.id);
      expect(ids).not.toContain("input_tokens");
      expect(ids).not.toContain("output_tokens");
      expect(ids).not.toContain("cost");
    });
  });

  describe("traces mode — with LLM columns", () => {
    it("should inject LLM columns before service_latency", () => {
      const ids = buildCols(true, "traces", [...DEFAULT_TRACES_FIELDS]).map((c) => c.id);
      const latencyIdx = ids.indexOf("service_latency");
      const inputIdx = ids.indexOf("input_tokens");
      const outputIdx = ids.indexOf("output_tokens");
      const costIdx = ids.indexOf("cost");

      expect(inputIdx).toBe(latencyIdx - 3);
      expect(outputIdx).toBe(latencyIdx - 2);
      expect(costIdx).toBe(latencyIdx - 1);
    });

    it("should keep service_latency as the last column", () => {
      const ids = buildCols(true, "traces", [...DEFAULT_TRACES_FIELDS]).map((c) => c.id);
      expect(ids[ids.length - 1]).toBe("service_latency");
    });

    it("should return 10 columns total", () => {
      expect(buildCols(true, "traces", [...DEFAULT_TRACES_FIELDS])).toHaveLength(10);
    });

    it("should append LLM columns at the end when service_latency is absent", () => {
      const fieldsWithoutLatency = DEFAULT_TRACES_FIELDS.filter((f) => f !== "service_latency");
      const ids = buildCols(true, "traces", fieldsWithoutLatency).map((c) => c.id);
      expect(ids[ids.length - 1]).toBe("cost");
      expect(ids).toContain("input_tokens");
    });
  });

  describe("traces mode — user reorders columns", () => {
    it("should respect a custom field order", () => {
      const reordered = [
        "service",
        "_timestamp",
        "spans",
        "operation_name",
        "duration",
        "status",
        "service_latency",
      ];
      expect(buildCols(false, "traces", reordered).map((c) => c.id)).toEqual(reordered);
    });
  });

  // ── buildColumns called multiple times ────────────────────────────────────

  // ── span_status column metadata ───────────────────────────────────────────

  describe("span_status column metadata", () => {
    it("should include span_status in default spans fields", () => {
      const ids = buildCols(false, "spans", [...DEFAULT_SPANS_FIELDS]).map((c) => c.id);
      expect(ids).toContain("span_status");
    });

    it("should translate the Span Status header key for span_status", () => {
      const col = buildCols(false, "spans", ["span_status"]).find((c) => c.id === "span_status");
      expect(col?.header).toBe("traces.tableColumns.spanStatus");
    });

    it("should use size 120 for span_status", () => {
      const col = buildCols(false, "spans", ["span_status"]).find((c) => c.id === "span_status");
      expect(col?.size).toBe(120);
    });

    it("should have disableCellAction:true in meta for span_status (no meta.slot — OTable auto-detects)", () => {
      const col = buildCols(false, "spans", ["span_status"]).find((c) => c.id === "span_status");
      const meta = col?.meta as Record<string, unknown>;
      expect(meta?.slot).toBeUndefined();
      expect(meta?.disableCellAction).toBe(true);
    });
  });

  // ── spans mode: all columns have meta.sortable = true ─────────────────────

  describe("spans mode — all columns have meta.sortable = true", () => {
    it("should set meta.sortable=true on every field column in spans mode", () => {
      const cols = buildCols(false, "spans", [...DEFAULT_SPANS_FIELDS]);
      cols
        .filter((col) => !SPAN_DERIVED_COLUMN_IDS.has(col.id))
        .forEach((col) => {
          const meta = col.meta as Record<string, unknown>;
          expect(meta?.sortable).toBe(true);
        });
    });

    it("should set meta.sortable=true on span_status column in spans mode", () => {
      const col = buildCols(false, "spans", ["span_status"]).find((c) => c.id === "span_status");
      const meta = col?.meta as Record<string, unknown>;
      expect(meta?.sortable).toBe(true);
    });

    it("should set meta.sortable=true on custom unknown columns in spans mode", () => {
      const col = buildCols(false, "spans", ["http_url"]).find((c) => c.id === "http_url");
      const meta = col?.meta as Record<string, unknown>;
      expect(meta?.sortable).toBe(true);
    });

    it("should NOT set meta.sortable=true on all columns in traces mode", () => {
      // In traces mode only columns with sortable in KNOWN_COLUMN_META get it
      const cols = buildCols(false, "traces", [...DEFAULT_TRACES_FIELDS]);
      const sortableCols = cols.filter(
        (c) => (c.meta as Record<string, unknown>)?.sortable === true,
      );
      // Only duration and _timestamp have sortable in traces mode; not all columns
      expect(sortableCols.length).toBeLessThan(cols.length);
    });
  });

  // ── status column has no top-level sortable ───────────────────────────────

  describe("status column — no top-level sortable property", () => {
    it("should not have a top-level sortable property on the status column in traces mode", () => {
      const col = buildCols(false, "traces", ["status"]).find((c) => c.id === "status");
      // sortable is not set at the column-def level (only in meta when in spans mode)
      expect((col as any)?.sortable).toBeUndefined();
    });

    it("should have meta.sortable=true on status column when in spans mode", () => {
      // spans mode sets meta.sortable on all columns
      const col = buildCols(false, "spans", ["status"]).find((c) => c.id === "status");
      const meta = col?.meta as Record<string, unknown>;
      expect(meta?.sortable).toBe(true);
    });
  });

  // ── toColumnDef does not mutate KNOWN_COLUMN_META ─────────────────────────

  describe("toColumnDef — meta spread does not mutate shared KNOWN_COLUMN_META", () => {
    it("should not share meta reference between two calls for span_status", () => {
      const [col1] = buildCols(false, "spans", ["span_status"]);
      const [col2] = buildCols(false, "spans", ["span_status"]);
      // Each call returns a fresh meta object — mutating one must not affect the other
      (col1.meta as Record<string, unknown>).extraProp = "test";
      expect((col2.meta as Record<string, unknown>).extraProp).toBeUndefined();
    });
  });

  describe("buildColumns called multiple times", () => {
    it("should update columns.value on each call", () => {
      const { columns, buildColumns } = useTracesTableColumns();

      buildColumns(false, "spans", [...DEFAULT_SPANS_FIELDS]);
      expect(fieldIds(columns.value)).toEqual(DEFAULT_SPANS_FIELDS);

      buildColumns(false, "traces", [...DEFAULT_TRACES_FIELDS]);
      expect(columns.value.map((c) => c.id)).toEqual(DEFAULT_TRACES_FIELDS);
    });

    it("should add LLM columns when buildColumns called with showLlmColumns=true", () => {
      const { columns, buildColumns } = useTracesTableColumns();

      buildColumns(false, "traces", [...DEFAULT_TRACES_FIELDS]);
      expect(columns.value.map((c) => c.id)).not.toContain("input_tokens");

      buildColumns(true, "traces", [...DEFAULT_TRACES_FIELDS]);
      expect(columns.value.map((c) => c.id)).toContain("input_tokens");
      expect(columns.value.map((c) => c.id)).toContain("output_tokens");
      expect(columns.value.map((c) => c.id)).toContain("cost");
    });

    it("should remove LLM columns when buildColumns called with showLlmColumns=false", () => {
      const { columns, buildColumns } = useTracesTableColumns();

      buildColumns(true, "traces", [...DEFAULT_TRACES_FIELDS]);
      expect(columns.value.map((c) => c.id)).toContain("input_tokens");

      buildColumns(false, "traces", [...DEFAULT_TRACES_FIELDS]);
      expect(columns.value.map((c) => c.id)).not.toContain("input_tokens");
    });

    it("should reflect updated selectedFields on subsequent call", () => {
      const { columns, buildColumns } = useTracesTableColumns();

      buildColumns(false, "spans", [...DEFAULT_SPANS_FIELDS]);
      expect(columns.value.map((c) => c.id)).not.toContain("http_url");

      buildColumns(false, "spans", [...DEFAULT_SPANS_FIELDS, "http_url"]);
      expect(columns.value.map((c) => c.id)).toContain("http_url");
    });

    it("should remove column when field removed in subsequent call", () => {
      const { columns, buildColumns } = useTracesTableColumns();

      buildColumns(false, "spans", [...DEFAULT_SPANS_FIELDS]);
      expect(columns.value.map((c) => c.id)).toContain("method");

      buildColumns(
        false,
        "spans",
        DEFAULT_SPANS_FIELDS.filter((f) => f !== "method"),
      );
      expect(columns.value.map((c) => c.id)).not.toContain("method");
    });

    it("should reorder columns when selectedFields order changes in subsequent call", () => {
      const { columns, buildColumns } = useTracesTableColumns();

      buildColumns(false, "spans", ["_timestamp", "service", "status_code"]);
      expect(fieldIds(columns.value)).toEqual(["_timestamp", "service", "status_code"]);

      buildColumns(false, "spans", ["status_code", "_timestamp", "service"]);
      expect(fieldIds(columns.value)).toEqual(["status_code", "_timestamp", "service"]);
    });
  });

  // ── timestamp column ──────────────────────────────────────────────────────

  describe("timestamp column — auto-prepended when absent from selectedFields", () => {
    it("should have header containing the i18n key and timezone when auto-prepended", () => {
      // With the mock: t("traces.timestamp") returns "traces.timestamp", timezone is "UTC"
      const col = buildCols(false, "spans", []).find((c) => c.id === "_timestamp");
      expect(col?.header).toBe("traces.timestamp (UTC)");
    });

    it("should have size 210 when auto-prepended", () => {
      const col = buildCols(false, "spans", []).find((c) => c.id === "_timestamp");
      expect(col?.size).toBe(210);
    });

    it("should have accessorFn defined when auto-prepended", () => {
      const col = buildCols(false, "spans", []).find((c) => c.id === "_timestamp");
      expect(typeof (col as any)?.accessorFn).toBe("function");
    });

    it("should have meta.headerClass set to 'capitalize!' when auto-prepended", () => {
      const col = buildCols(false, "spans", []).find((c) => c.id === "_timestamp");
      const meta = col?.meta as Record<string, unknown>;
      expect(meta?.headerClass).toBe("capitalize!");
    });

    it("should have meta.sortable=true on timestamp column", () => {
      const col = buildCols(false, "spans", []).find((c) => c.id === "_timestamp");
      const meta = col?.meta as Record<string, unknown>;
      expect(meta?.sortable).toBe(true);
    });

    it("should call timestampToTimezoneDate with primary field value divided by 1000", () => {
      const col = buildCols(false, "spans", []).find((c) => c.id === "_timestamp");
      const accessorFn = (col as any)?.accessorFn as (row: any) => string;
      const row = { _timestamp: 1700000000000000 };

      accessorFn(row);

      expect(vi.mocked(timestampToTimezoneDate)).toHaveBeenCalledWith(
        1700000000000000 / 1000,
        "UTC",
        "yyyy-MM-dd HH:mm:ss.SSS",
      );
    });

    it("should use zo_sql_timestamp as fallback when primary timestamp field is absent from row", () => {
      const col = buildCols(false, "spans", []).find((c) => c.id === "_timestamp");
      const accessorFn = (col as any)?.accessorFn as (row: any) => string;
      // Row has no _timestamp — accessorFn must fall back to zo_sql_timestamp
      const row = { zo_sql_timestamp: 1600000000000000 };

      accessorFn(row);

      expect(vi.mocked(timestampToTimezoneDate)).toHaveBeenCalledWith(
        1600000000000000 / 1000,
        "UTC",
        "yyyy-MM-dd HH:mm:ss.SSS",
      );
    });

    it("leaves the cell empty for a row with no timestamp", () => {
      const col = buildCols(false, "spans", []).find((c) => c.id === "_timestamp");
      const accessorFn = (col as any)?.accessorFn as (row: any) => string;

      expect(accessorFn({ trace_id: "t", span_id: "s" })).toBe("");
      expect(vi.mocked(timestampToTimezoneDate)).not.toHaveBeenCalled();
    });

    it("should return the formatted string from timestampToTimezoneDate", () => {
      const col = buildCols(false, "spans", []).find((c) => c.id === "_timestamp");
      const accessorFn = (col as any)?.accessorFn as (row: any) => string;
      const result = accessorFn({ _timestamp: 5000 });
      expect(result).toBe("formatted:5");
    });

    it("should NOT auto-prepend timestamp when _timestamp is already in selectedFields", () => {
      // _timestamp is in the list — the guard must prevent a duplicate prepend
      const ids = buildCols(false, "spans", ["_timestamp", "service"]).map((c) => c.id);
      expect(ids.filter((id) => id === "_timestamp")).toHaveLength(1);
      expect(ids[0]).toBe("_timestamp");
    });
  });

  // ── Spans view Error / Events columns ─────────────────────────────────────

  describe("Spans view Error and Events columns", () => {
    const ERROR_ID = "_span_error";
    const EVENTS_ID = "_span_events";

    it("places Error then Events right after the status column", () => {
      const ids = buildCols(false, "spans", ["service_name", "span_status", "duration"]).map(
        (c) => c.id,
      );
      expect(ids).toEqual([
        "_timestamp",
        "service_name",
        "span_status",
        ERROR_ID,
        EVENTS_ID,
        "duration",
      ]);
    });

    it("appends them when the status column is not shown", () => {
      const ids = buildCols(false, "spans", ["service_name"]).map((c) => c.id);
      expect(ids.slice(-2)).toEqual([ERROR_ID, EVENTS_ID]);
    });

    it("never shows them in the Traces view", () => {
      const ids = buildCols(false, "traces", [...DEFAULT_TRACES_FIELDS]).map((c) => c.id);
      expect(ids).not.toContain(ERROR_ID);
      expect(ids).not.toContain(EVENTS_ID);
    });

    it("does not duplicate them when a saved order already lists them", () => {
      const ids = buildCols(false, "spans", ["span_status", EVENTS_ID, ERROR_ID]).map((c) => c.id);
      expect(ids.filter((id) => id === ERROR_ID)).toHaveLength(1);
      expect(ids.filter((id) => id === EVENTS_ID)).toHaveLength(1);
    });

    it("is not sortable and offers no cell actions, since neither is a stream field", () => {
      const cols = buildCols(false, "spans", ["span_status"]);
      for (const id of [ERROR_ID, EVENTS_ID]) {
        const meta = cols.find((c) => c.id === id)?.meta as Record<string, unknown>;
        expect(meta?.sortable).not.toBe(true);
        expect(meta?.disableCellAction).toBe(true);
      }
    });

    it("uses translated headers", () => {
      const cols = buildCols(false, "spans", ["span_status"]);
      expect(cols.find((c) => c.id === ERROR_ID)?.header).toBe("traces.results.errorColumn");
      expect(cols.find((c) => c.id === EVENTS_ID)?.header).toBe("traces.results.eventsColumn");
    });
  });

  describe("Traces view Spans column", () => {
    it("explains the count in a header tooltip", () => {
      const col = buildCols(false, "traces", [...DEFAULT_TRACES_FIELDS]).find(
        (c) => c.id === "spans",
      );
      expect((col?.meta as Record<string, unknown>)?.headerTooltip).toBe(
        "traces.results.spansColumnTooltip",
      );
    });
  });

  describe("column widths do not follow the data", () => {
    const fillIds = (cols: { id: string; meta?: unknown }[]) =>
      cols
        .filter((c) => (c.meta as Record<string, unknown> | undefined)?.fillRemaining)
        .map((c) => c.id);

    it("makes the last Traces view column fill the remaining width", () => {
      const cols = buildCols(false, "traces", [...DEFAULT_TRACES_FIELDS]);
      expect(fillIds(cols)).toEqual(["service_latency"]);
      const last = cols.at(-1)!;
      expect((last.meta as Record<string, unknown>).autoWidth).toBe(true);
      expect(last.minSize).toBe(160);
    });

    it("makes the last Spans view column fill the remaining width", () => {
      const cols = buildCols(false, "spans", [...DEFAULT_SPANS_FIELDS]);
      expect(fillIds(cols)).toEqual(["method"]);
    });

    it("moves the fill to a user-added last column", () => {
      const cols = buildCols(false, "spans", [...DEFAULT_SPANS_FIELDS, "http_url"]);
      expect(fillIds(cols)).toEqual(["http_url"]);
      expect(cols.at(-1)!.minSize).toBe(160);
    });

    it("never makes the timestamp column fill", () => {
      expect(fillIds(buildCols(false, "traces", ["_timestamp"]))).toEqual([]);
    });

    it("takes the fill off a column that is no longer last", () => {
      const cols = [
        { id: "method", size: 160, minSize: 160, meta: { autoWidth: true, fillRemaining: true } },
        { id: "duration", size: 120, meta: {} },
      ];
      fillLastColumn(cols, "_timestamp");

      expect(fillIds(cols)).toEqual(["duration"]);
      expect(cols[0].minSize).toBeUndefined();
      expect((cols[0].meta as Record<string, unknown>).autoWidth).toBeUndefined();
    });
  });

  describe("buildResultColumns — typed SQL results", () => {
    it("makes one column per returned key, in order, headed by the key", () => {
      const cols = buildResultColumns(["service_service_version", "spans", "p95_ms"]);
      expect(cols.map((c) => c.id)).toEqual(["service_service_version", "spans", "p95_ms"]);
      expect(cols.map((c) => String(c.header))).toEqual([
        "service_service_version",
        "spans",
        "p95_ms",
      ]);
    });

    it("reads each cell by key and shows objects as JSON", () => {
      const [plain, nested] = buildResultColumns(["n", "attrs"]);
      expect((plain as any).accessorFn({ n: 4 })).toBe(4);
      expect((nested as any).accessorFn({ attrs: { a: 1 } })).toBe('{"a":1}');
    });

    it("reads start_time and end_time from their exact-ns string copies when present", () => {
      const [start, end] = buildResultColumns(["start_time", "end_time"]);
      const row = {
        start_time: 1795633053997604900,
        _start_time_ns: "1795633053997604901",
        end_time: 1795633053997604900,
        _end_time_ns: "1795633053997604922",
      };
      expect((start as any).accessorFn(row)).toBe("1795633053997604901");
      expect((end as any).accessorFn(row)).toBe("1795633053997604922");
      expect((end as any).accessorFn({ end_time: 5 })).toBe(5);
    });

    it("marks the columns whose expression does not read duration", () => {
      const [count, p95] = buildResultColumns(["duration", "p95"], {}, ["duration"]);
      expect(count.meta?.notDuration).toBe(true);
      expect(p95.meta?.notDuration).toBeUndefined();
    });

    it("adds a hint icon and tooltip to the hinted columns only", () => {
      const [plain, hinted] = buildResultColumns(["a", "b"], { b: raw("tip") });
      expect(plain.meta?.headerTooltip).toBeUndefined();
      expect(String(hinted.meta?.headerTooltip)).toBe("tip");
      expect(typeof hinted.header).toBe("function");
    });

    it("lets the last column fill the row", () => {
      const cols = buildResultColumns(["a", "b"]);
      expect((cols[1].meta as Record<string, unknown>).fillRemaining).toBe(true);
    });

    it("widens a column to fit its header or first values, as the Logs table does", () => {
      const rows = [
        { _start_time_ns: "1795633053800229012", n: 4, very_long_column_alias_name: 1 },
      ];
      const [start, n, alias] = buildResultColumns(
        ["start_time", "n", "very_long_column_alias_name"],
        {},
        [],
        rows,
      );
      expect(start.size).toBeGreaterThanOrEqual(19 * 8 + 24);
      expect(n.size).toBe(160);
      expect(alias.size).toBeGreaterThanOrEqual(27 * 8 + 24);
    });

    it("sizes a histogram() bucket by its shown local time, not its shorter raw text", () => {
      const [t] = buildResultColumns(["t"], {}, ["t"], [{ t: "2026-11-25T18:00:00" }], ["t"]);
      expect(t.size).toBeGreaterThanOrEqual("2026-11-25 18:00:00.000".length * 8 + 24);
    });

    it("caps a column sized from a long value", () => {
      const [msg] = buildResultColumns(["msg", "n"], {}, [], [{ msg: "x".repeat(500) }]);
      expect(msg.size).toBe(800);
    });
  });

  describe("resultColumnFormat — typed SQL cell display", () => {
    it("shows µs durations with a unit for duration and percentile names", () => {
      for (const key of ["duration", "trace_duration", "p95", "p99_duration"])
        expect(resultColumnFormat(key, "UTC")?.(854178798)).toBe("14.24m");
      expect(resultColumnFormat("p95", "UTC")?.(2500)).toBe("2.50ms");
    });

    it("does not show a duration-named column as time when it does not read duration", () => {
      expect(resultColumnFormat("duration", "UTC", true)).toBeUndefined();
      expect(resultColumnFormat("first_seen", "UTC", true)?.(1795024510361017)).toBe(
        "formatted:1795024510361.017",
      );
    });

    describe("from a real query", () => {
      let parser: unknown;
      beforeAll(async () => {
        const mod = await import("@openobserve/node-sql-parser/build/datafusionsql");
        parser = new mod.default.Parser();
      });
      // The columns and formatters a query's result table gets, by result key.
      const formatOf = (sql: string, keys: string[]) => {
        const info = analyzeTracesSql(sql, parser);
        const cols = buildResultColumns(keys, {}, info.notDurationNames, [], info.timeBucketNames);
        return Object.fromEntries(
          cols.map((col) => [
            col.id,
            resultColumnFormat(
              String(col.id),
              "UTC",
              col.meta?.notDuration === true,
              col.meta?.timeBucket === true,
            ),
          ]),
        );
      };

      it("shows a trace duration computed from end_time and start_time as time", () => {
        const perTrace =
          "SELECT trace_id, min(_timestamp) AS first_seen, count(*) AS spans, " +
          "sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) AS errors, " +
          "(max(end_time) - min(start_time)) / 1000 AS trace_duration " +
          'FROM "default" GROUP BY trace_id HAVING count(*) > 0 ORDER BY spans DESC LIMIT 100';
        const format = formatOf(perTrace, [
          "trace_id",
          "first_seen",
          "spans",
          "errors",
          "trace_duration",
        ]);
        expect(format.trace_duration?.(854178798)).toBe("14.24m");
        expect(format.first_seen?.(1795024510361017)).toBe("formatted:1795024510361.017");
        expect(format.spans).toBeUndefined();
      });

      it("shows a percentile passed up from a subquery as time", () => {
        const format = formatOf(
          `SELECT service_name, p95 FROM (SELECT service_name, approx_percentile_cont(duration, 0.95) AS p95 FROM "s" GROUP BY 1)`,
          ["service_name", "p95"],
        );
        expect(format.p95?.(2500)).toBe("2.50ms");
      });

      it("shows an aggregate over a subquery or CTE duration as time", () => {
        const inner = `SELECT service_name, approx_percentile_cont(duration, 0.95) AS p95 FROM "s" GROUP BY 1`;
        for (const sql of [
          `SELECT max(p95) AS p95 FROM (${inner})`,
          `WITH x AS (${inner}) SELECT max(p95) AS p95 FROM x`,
        ])
          expect(formatOf(sql, ["p95"]).p95?.(2500)).toBe("2.50ms");
      });

      it("shows a count aliased duration as a plain number, whatever the alias case", () => {
        for (const alias of ["duration", "Duration"])
          expect(
            formatOf(`SELECT service_name, count(*) AS ${alias} FROM "s" GROUP BY service_name`, [
              "service_name",
              "duration",
            ]).duration,
          ).toBeUndefined();
      });

      it("shows a histogram() bucket, a UTC time without zone, in the user's time zone", () => {
        const format = formatOf(
          `SELECT histogram(_timestamp,'1 hour') AS t, max(_timestamp) AS last_seen, count(*) AS n FROM "x" GROUP BY t`,
          ["t", "last_seen", "n"],
        );
        vi.mocked(timestampToTimezoneDate).mockClear();
        expect(format.t?.("2026-11-25T18:00:00")).toBe(`formatted:${Date.UTC(2026, 10, 25, 18)}`);
        expect(timestampToTimezoneDate).toHaveBeenCalledWith(
          Date.UTC(2026, 10, 25, 18),
          "UTC",
          "yyyy-MM-dd HH:mm:ss.SSS",
        );
        expect(format.n).toBeUndefined();
      });

      it("leaves computed text shaped like a time as typed", () => {
        const format = formatOf(`SELECT '2026-11-25T18:00:00' AS t FROM "x"`, ["t"]);
        expect(format.t).toBeUndefined();
      });

      it("leaves a plain column holding a time-like string as typed", () => {
        expect(formatOf(`SELECT t FROM "x"`, ["t"]).t?.("2026-11-25T18:00:00")).toBeUndefined();
      });
    });

    it("shows µs epoch timestamps as a date in the given timezone", () => {
      for (const key of ["_timestamp", "first_seen", "last_seen"])
        expect(resultColumnFormat(key, "Asia/Kolkata")?.(1795024510361017)).toBe(
          "formatted:1795024510361.017",
        );
    });

    it("leaves other names, and non-numeric values, as they are", () => {
      for (const key of [
        "spans",
        "errors",
        "p95_ms",
        "durations",
        "avg_duration",
        "t",
        "service_name",
      ])
        expect(resultColumnFormat(key, "UTC")).toBeUndefined();
      expect(resultColumnFormat("trace_duration", "UTC")?.(null)).toBeNull();
      expect(resultColumnFormat("first_seen", "UTC")?.("2026-01-01")).toBe("2026-01-01");
    });
  });
});
