// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import type {
  DrillDownAction,
  DrillDownPreset,
  DrillDownRange,
  DrillDownSides,
  DrillDownStreamField,
} from "@/plugins/logs/drilldown/types";
import {
  formatDrillDownBaseline,
  formatDrillDownSelection,
  parseDrillDownPreset,
  parseDrillDownSelection,
} from "@/utils/logs/drillDownUrl";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { composeFilter, durationBand, formatDurationBound } from "./latencyHeatmap";

export type TracesBaselineMode = "rest" | "before";

/** A heatmap box's duration bounds in µs; the box's time window is the selection. */
export interface TracesDurationBand {
  lo: number | null;
  hi: number | null;
}

export interface TracesDrillDownState {
  selection: DrillDownRange | null;
  duration: TracesDurationBand | null;
  preset: DrillDownPreset | null;
  baselineMode: TracesBaselineMode;
  pinned: string[];
}

export const emptyTracesDrillDownState = (): TracesDrillDownState => ({
  selection: null,
  duration: null,
  preset: null,
  baselineMode: "rest",
  pinned: [],
});

export const TRACES_DRILLDOWN_URL_KEYS = [
  "drilldown",
  "drilldown_sel",
  "drilldown_dur",
  "drilldown_preset",
  "drilldown_baseline",
  "drilldown_dims",
] as const;

// Columns whose values are nested documents or per-row instants, never a useful split.
const EXCLUDED_COLUMNS = new Set(["start_time", "end_time", "events", "links"]);

// The span attributes every traces stream carries; they rank ahead of the rest of the schema.
const KEY_FIELDS = new Set([
  "service_name",
  "operation_name",
  "span_status",
  "span_kind",
  "duration",
]);

export const drillDownFields = (schema: DrillDownStreamField[]): DrillDownStreamField[] =>
  schema
    .filter((field) => !EXCLUDED_COLUMNS.has(field.name))
    .map((field) => (KEY_FIELDS.has(field.name) ? { ...field, isInterestingField: true } : field));

const formatBand = ({ lo, hi }: TracesDurationBand): string => {
  if (lo && hi !== null) return `${formatDurationBound(lo)}–${formatDurationBound(hi)}`;
  if (hi !== null) return `< ${formatDurationBound(hi)}`;
  return lo ? `≥ ${formatDurationBound(lo)}` : "";
};

/** The engine predicate for a box's band, in µs as stored. */
export const durationBandSql = ({ lo, hi }: TracesDurationBand): string =>
  [lo ? `duration >= ${lo}` : "", hi !== null ? `duration < ${hi}` : ""]
    .filter((part) => part !== "")
    .join(" AND ");

/** The heatmap box as the shared Drill down's custom selection; null without a band. */
export const customSelectionFor = (
  state: Pick<TracesDrillDownState, "selection" | "duration">,
): { sql: string; label: string } | null => {
  if (!state.selection || !state.duration) return null;
  const sql = durationBandSql(state.duration);
  if (sql === "") return null;
  // The shared chip appends the selection window itself, so the label carries only the band.
  return { sql, label: formatBand(state.duration) };
};

export function encodeTracesDrillDown(state: TracesDrillDownState): Record<string, string> {
  const query: Record<string, string> = { drilldown: "true" };
  if (state.selection) {
    query.drilldown_sel = formatDrillDownSelection(state.selection);
    if (state.duration) {
      query.drilldown_dur = `${state.duration.lo ?? ""}-${state.duration.hi ?? ""}`;
    }
  }
  // A window or box replaces the preset, so a link must not reopen the preset once the window drops out of range.
  if (state.preset && !state.selection) query.drilldown_preset = state.preset;
  const baseline = formatDrillDownBaseline(state.baselineMode, state.selection);
  if (baseline) query.drilldown_baseline = baseline;
  if (state.pinned.length > 0) {
    query.drilldown_dims = state.pinned.map(encodeURIComponent).join(",");
  }
  return query;
}

const parseBound = (text: string | undefined): number | null => {
  if (!text) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
};

const parseBand = (value: unknown): TracesDurationBand | null => {
  if (typeof value !== "string") return null;
  const match = /^(\d*)-(\d*)$/.exec(value.trim());
  if (!match) return null;
  const band = { lo: parseBound(match[1]), hi: parseBound(match[2]) };
  return band.lo === null && band.hi === null ? null : band;
};

/** The Drill down a link reopens; null when the link does not open one. */
export function decodeTracesDrillDown(query: Record<string, unknown>): TracesDrillDownState | null {
  if (query.drilldown !== "true") return null;
  const selection = parseDrillDownSelection(query.drilldown_sel);
  const dims = typeof query.drilldown_dims === "string" ? query.drilldown_dims : "";
  return {
    selection,
    duration: selection ? parseBand(query.drilldown_dur) : null,
    preset: parseDrillDownPreset(query.drilldown_preset),
    baselineMode: query.drilldown_baseline === "before" ? "before" : "rest",
    pinned: dims
      .split(",")
      .filter((name) => name !== "")
      .map((name) => {
        try {
          return decodeURIComponent(name);
        } catch {
          return name;
        }
      }),
  };
}

const valueTerm = (field: string, rawValue: string | null, include: boolean): string => {
  const name = quoteSqlIdentifierIfNeeded(field);
  if (rawValue === null) return include ? `${name} is null` : `${name} is not null`;
  const literal = sqlLiteral(rawValue);
  return include ? `${name} = ${literal}` : `(${name} != ${literal} or ${name} is null)`;
};

const isIntegerType = (type: string | undefined): boolean => /^u?int/i.test(type ?? "");

const compareTerm = (
  field: string,
  op: "<" | ">" | ">=",
  value: number,
  fields: DrillDownStreamField[],
): string => {
  const type = fields.find((item) => item.name === field)?.type;
  // Bin edges come from float maths; print them as the user would type them.
  const shown = isIntegerType(type)
    ? String(Math.round(value))
    : String(Number(value.toPrecision(12)));
  return `${quoteSqlIdentifierIfNeeded(field)} ${op} ${shown}`;
};

/** Filter terms an action adds to the Traces editor; empty for actions that are not filters. */
export function actionTerms(action: DrillDownAction, fields: DrillDownStreamField[]): string[] {
  switch (action.type) {
    case "include":
    case "exclude":
      return [valueTerm(action.field, action.raw, action.type === "include")];
    case "includeAll":
      return action.pairs.map((pair) => valueTerm(pair.field, pair.raw, true));
    case "lessThan":
      return [compareTerm(action.field, "<", action.value, fields)];
    case "greaterThan":
      return [compareTerm(action.field, ">", action.value, fields)];
    case "showLogs":
      return action.field ? [valueTerm(action.field, action.raw ?? null, true)] : [];
    case "showLogsRange":
      return [
        ...(action.openStart ? [] : [compareTerm(action.field, ">=", action.from, fields)]),
        ...(action.openEnd ? [] : [compareTerm(action.field, "<", action.to, fields)]),
      ];
    default:
      return [];
  }
}

/** What Show spans narrows to: the compared slice as a time window and/or an editor term. */
export function selectedSlice(
  state: Pick<TracesDrillDownState, "selection" | "duration" | "preset">,
  range: DrillDownRange,
  sides: DrillDownSides | null,
): { window: DrillDownRange | null; term: string } {
  if (state.selection) {
    return {
      window: state.selection,
      term: state.duration ? durationBand(state.duration.lo, state.duration.hi) : "",
    };
  }
  if (state.preset === "recent") {
    return {
      window: { start: range.end - Math.floor((range.end - range.start) / 2), end: range.end },
      term: "",
    };
  }
  if ((state.preset === "errors" || state.preset === "slow") && sides?.mode === state.preset) {
    return { window: null, term: sides.selection ? `(${sides.selection})` : "" };
  }
  return { window: null, term: "" };
}

/** Joins terms onto the editor text the way a chart selection does. */
export const composeTerms = (base: string, terms: string[]): string =>
  composeFilter(base, terms.filter((term) => term.trim() !== "").join(" and "));
