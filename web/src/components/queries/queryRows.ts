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

import type { RunningQueryStatus } from "@/services/query_manager.queries";
import { matchesAnyKey } from "@/utils/filterKeys";
import { timestampToTimezoneDate } from "@/utils/timezone";

/** Backend `SearchEventType` values under readable names; anything unknown folds into `other`. */
export const QUERY_SOURCES = [
  "ui",
  "dashboards",
  "public_dashboard",
  "alerts",
  "reports",
  "derived_stream",
  "search_job",
  "download",
  "values",
  "rum",
  "insights",
  "telemetry_advisor",
  "other",
] as const;

export type QuerySource = (typeof QUERY_SOURCES)[number];
export type QueryStateKey = "processing" | "waiting";

// The API serializes the enum with serde `lowercase` (`derivedstream`); its Display form has underscores.
const SOURCE_ALIASES = new Map<string, QuerySource>([
  ["_values", "values"],
  ["derivedstream", "derived_stream"],
  ["searchjob", "search_job"],
]);

/** Main's exec duration and query range thresholds in seconds, keyed by their `durationOptions` label. */
export const EXEC_DURATION_THRESHOLDS = [
  ["gt1s", 1],
  ["gt5s", 5],
  ["gt15s", 15],
  ["gt30s", 30],
  ["gt1m", 60],
  ["gt5m", 300],
  ["gt10m", 600],
] as const;
export const QUERY_RANGE_THRESHOLDS = [
  ["gt5m", 300],
  ["gt10m", 600],
  ["gt15m", 900],
  ["gt1h", 3_600],
  ["gt1d", 86_400],
  ["gt1w", 604_800],
  ["gt1Month", 2_592_000],
] as const;

const DURATION_UNITS = [
  ["d", 86_400],
  ["h", 3_600],
  ["m", 60],
  ["s", 1],
] as const;

export interface RunningQueryRow {
  row_key: string;
  trace_id: string;
  org_id: string;
  user_id: string;
  status: string;
  created_at: number;
  started_at: number;
  work_group: string;
  stream_type: string;
  search_type: string;
  source: QuerySource;
  source_detail: string;
  sql: string;
  start_time: number;
  end_time: number;
  query_range: number;
  files: number | null;
  records: number | null;
  original_size: number | null;
  compressed_size: number | null;
}

export interface UserQueryGroup {
  row_id: string;
  user_id: string;
  count: number;
  waiting: number;
  sources: QuerySource[];
  oldest_created_at: number;
  /** Earliest start among the user's running queries; null while all of them wait. */
  oldest_started_at: number | null;
  queries: RunningQueryRow[];
}

export interface RowFilters {
  search: string;
  sources: QuerySource[];
  states: QueryStateKey[];
  /** Keep queries whose exec duration since creation, measured at `nowMs`, is over this many seconds. */
  minExec?: number | null;
  /** Keep queries whose searched time range is over this many seconds. */
  minRange?: number | null;
  nowMs?: number;
}

const toSource = (searchType = ""): QuerySource =>
  SOURCE_ALIASES.get(searchType) ??
  QUERY_SOURCES.find((source) => source === searchType) ??
  "other";

const joinNames = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" / ");

/** Names the dashboard, alert, report or derived stream behind a query; empty when unknown. */
export const sourceDetail = (status: RunningQueryStatus): string => {
  const ctx = status.search_event_context ?? {};
  if (ctx.dashboard_name) return joinNames(ctx.folder_name, ctx.dashboard_name);
  if (ctx.alert_name || ctx.alert_key) return ctx.alert_name || ctx.alert_key || "";
  return ctx.derived_stream_key || ctx.report_id || "";
};

export const toRow = (status: RunningQueryStatus): RunningQueryRow => {
  const start = status.query?.start_time ?? 0;
  const end = status.query?.end_time ?? 0;
  return {
    row_key: `${status.org_id ?? ""}/${status.trace_id}`,
    trace_id: status.trace_id,
    org_id: status.org_id ?? "",
    user_id: status.user_id ?? "",
    status: status.status,
    created_at: status.created_at,
    started_at: status.started_at,
    work_group: status.work_group ?? "",
    stream_type: status.stream_type ?? "",
    search_type: status.search_type ?? "",
    source: toSource(status.search_type),
    source_detail: sourceDetail(status),
    sql: status.query?.sql ?? "",
    start_time: start,
    end_time: end,
    query_range: Math.max(0, Math.floor((end - start) / 1_000_000)),
    files: status.scan_stats?.files ?? null,
    records: status.scan_stats?.records ?? null,
    original_size: status.scan_stats?.original_size ?? null,
    compressed_size: status.scan_stats?.compressed_size ?? null,
  };
};

/** Seconds since the query was created; `created_at` is in microseconds. */
export const runningSeconds = (createdAt: number, nowMs: number): number =>
  Math.max(0, Math.floor((nowMs * 1000 - createdAt) / 1_000_000));

/** Seconds the query spent in the queue; it keeps counting while the query still waits. */
export const queuedSeconds = (row: RunningQueryRow, nowMs: number): number =>
  row.started_at
    ? Math.max(0, Math.floor((row.started_at - row.created_at) / 1_000_000))
    : runningSeconds(row.created_at, nowMs);

/** Seconds since the query left the queue, or null while it still waits (`started_at` is 0). */
export const runSeconds = (row: RunningQueryRow, nowMs: number): number | null =>
  row.started_at ? runningSeconds(row.started_at, nowMs) : null;

/** The largest unit and the one right after it, e.g. `37d 12h`; a zero second unit is dropped. */
export const shortDuration = (seconds: number): string => {
  let rest = Math.max(0, Math.floor(seconds));
  const counts = DURATION_UNITS.map(([unit, size]) => {
    const count = Math.floor(rest / size);
    rest %= size;
    return { unit, count };
  });

  const first = counts.findIndex(({ count }) => count > 0);
  if (first === -1) return "0s";

  return counts
    .slice(first, first + 2)
    .filter(({ count }) => count > 0)
    .map(({ unit, count }) => `${count}${unit}`)
    .join(" ");
};

/** The searched window as `start → end tz`, empty when the status carried no query. */
export const queryWindow = (row: RunningQueryRow, timezone?: string): string => {
  if (!row.start_time && !row.end_time) return "";

  const format = (micros: number) =>
    timestampToTimezoneDate(micros / 1000, timezone, "yyyy-MM-dd HH:mm");
  return `${format(row.start_time)} → ${format(row.end_time)} ${timezone ?? ""}`.trim();
};

export const timestampText = (micros: number, timezone?: string): string => {
  if (!micros) return "";

  const date = timestampToTimezoneDate(micros / 1000, timezone, "yyyy-MM-dd HH:mm:ss");
  return [date, timezone, `(${micros})`].filter(Boolean).join(" ");
};

export const matchesState = (row: RunningQueryRow, key: QueryStateKey) => row.status === key;

const SEARCHED_FIELDS = [
  "user_id",
  "org_id",
  "trace_id",
  "sql",
  "source_detail",
  "work_group",
  "stream_type",
] as const;

export const matchesSearch = (row: RunningQueryRow, search: string) => {
  const needle = search.trim().toLowerCase();
  return !needle || SEARCHED_FIELDS.some((f) => row[f].toLowerCase().includes(needle));
};

const matchesDurations = (row: RunningQueryRow, filters: Omit<RowFilters, "states">) =>
  (!filters.minExec ||
    runningSeconds(row.created_at, filters.nowMs ?? Date.now()) > filters.minExec) &&
  (!filters.minRange || row.query_range > filters.minRange);

export const scopeRows = (rows: RunningQueryRow[], filters: Omit<RowFilters, "states">) =>
  rows.filter(
    (row) =>
      (!filters.sources.length || filters.sources.includes(row.source)) &&
      matchesSearch(row, filters.search) &&
      matchesDurations(row, filters),
  );

/** Search and sources scope the list; the state chips then narrow it, OR'ed. */
export const filterRows = (rows: RunningQueryRow[], filters: RowFilters) =>
  scopeRows(rows, filters).filter((row) => matchesAnyKey(filters.states, row, matchesState));

export const groupByUser = (rows: RunningQueryRow[]): UserQueryGroup[] => {
  const groups = new Map<string, UserQueryGroup>();

  for (const row of rows) {
    const group = groups.get(row.user_id) ?? {
      row_id: row.user_id,
      user_id: row.user_id,
      count: 0,
      waiting: 0,
      sources: [],
      oldest_created_at: row.created_at,
      oldest_started_at: null,
      queries: [],
    };
    group.count += 1;
    if (row.status === "waiting") group.waiting += 1;
    if (!group.sources.includes(row.source)) group.sources.push(row.source);
    group.oldest_created_at = Math.min(group.oldest_created_at, row.created_at);
    if (row.started_at) {
      group.oldest_started_at = Math.min(group.oldest_started_at ?? row.started_at, row.started_at);
    }
    group.queries.push(row);
    groups.set(row.user_id, group);
  }

  return [...groups.values()];
};
