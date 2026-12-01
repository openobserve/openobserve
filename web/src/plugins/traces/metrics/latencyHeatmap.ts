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

import { DateTime } from "luxon";
import type { MetricsRangeFilter, TraceSearchMode } from "@/ts/interfaces/traces/trace.types";

// Integer bounds keep every bucket exactly expressible as `duration >= lo AND duration < hi`.
export const DURATION_BOUNDS_US: readonly number[] = [
  1, 2, 5, 10, 20, 50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000, 20_000, 50_000, 100_000, 200_000,
  500_000, 1_000_000, 2_000_000, 5_000_000, 10_000_000, 20_000_000, 50_000_000, 100_000_000,
  200_000_000, 500_000_000, 1_000_000_000,
];

export const TOP_BUCKET = DURATION_BOUNDS_US.length;

export const HEATMAP_ROW_LIMIT = 20000;

export interface LatencyHeatmapHit {
  /** A histogram() time string, or microseconds from a modulo bucket. */
  x_axis: string | number;
  duration_bucket: number;
  span_count: number;
  error_count: number;
}

// [column, row, density colour, span count, error share, error count]
export type LatencyHeatmapCell = [number, number, number, number, number, number];

export interface LatencyHeatmapGrid {
  colStartUs: number[];
  intervalUs: number;
  rangeStartUs: number;
  rangeEndUs: number;
  rows: number[];
  cells: LatencyHeatmapCell[];
}

export interface LatencyHeatmapSelection {
  timeStartUs: number;
  timeEndUs: number;
  durationLoUs: number;
  durationHiUs: number | null;
}

export interface HeatmapBox {
  start: number;
  end: number;
  start1: number;
  end1: number;
}

export function bucketBounds(k: number): { lo: number; hi: number | null } {
  return {
    lo: k === 0 ? 0 : DURATION_BOUNDS_US[k - 1],
    hi: k === TOP_BUCKET ? null : DURATION_BOUNDS_US[k],
  };
}

export function formatDurationBound(us: number): string {
  if (us > 0 && us % 1_000_000 === 0) return `${us / 1_000_000}s`;
  if (us > 0 && us % 1_000 === 0) return `${us / 1_000}ms`;
  return `${us}us`;
}

const HOUR_S = 3600;
const DAY_S = 24 * HOUR_S;
// Mirrors generate_histogram_interval (src/search/src/sql/visitor/histogram_interval.rs), so explicit intervals keep today's column counts.
const CHART_INTERVALS: [minRangeS: number, sql: string, seconds: number][] = [
  [60 * DAY_S, "1 day", DAY_S],
  [30 * DAY_S, "12 hour", 12 * HOUR_S],
  [28 * DAY_S, "6 hour", 6 * HOUR_S],
  [21 * DAY_S, "3 hour", 3 * HOUR_S],
  [15 * DAY_S, "2 hour", 2 * HOUR_S],
  [6 * HOUR_S, "1 hour", HOUR_S],
  [2 * HOUR_S, "1 minute", 60],
  [HOUR_S, "30 second", 30],
  [30 * 60, "15 second", 15],
  [10, "10 second", 10],
];

export function chartInterval(startUs: number, endUs: number): { seconds: number; sql: string } {
  const rangeS = (endUs - startUs) / 1_000_000;
  const match = CHART_INTERVALS.find(([minRangeS]) => rangeS >= minRangeS);
  return match ? { sql: match[1], seconds: match[2] } : { sql: "1 second", seconds: 1 };
}

export function buildLatencyHeatmapSql(
  streamName: string,
  filters: string[],
  interval: string,
  fromClause = `"${streamName}"`,
  bucket = `histogram(_timestamp, '${interval}')`,
): string {
  const whens = DURATION_BOUNDS_US.map((bound, k) => `WHEN duration < ${bound} THEN ${k}`).join(
    " ",
  );
  const where = filters.length ? ` WHERE ${filters.join(" AND ")}` : "";
  return (
    `SELECT ${bucket} AS x_axis, CASE ${whens} ELSE ${TOP_BUCKET} END AS duration_bucket, ` +
    `count(*) AS span_count, sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) AS error_count ` +
    `FROM ${fromClause}${where} ` +
    `GROUP BY x_axis, duration_bucket LIMIT ${HEATMAP_ROW_LIMIT}`
  );
}

/** A bucket start in microseconds, from histogram()'s zone-less UTC string or a modulo bucket's number. */
export function parseBucketUs(bucket: unknown): number {
  if (typeof bucket === "number") return bucket;
  const text = String(bucket ?? "");
  if (/^\d+$/.test(text)) return Number(text);
  return new Date(`${text}Z`).getTime() * 1000;
}

export function buildHeatmapGrid(
  hits: LatencyHeatmapHit[],
  intervalSec: number,
  rangeStartUs: number,
  rangeEndUs: number,
): LatencyHeatmapGrid | null {
  if (!hits.length) return null;

  const intervalUs = intervalSec * 1_000_000;
  const anchorUs = parseBucketUs(hits[0].x_axis);
  const firstUs = anchorUs + Math.floor((rangeStartUs - anchorUs) / intervalUs) * intervalUs;
  const colStartUs: number[] = [];
  for (let t = firstUs; t < rangeEndUs; t += intervalUs) colStartUs.push(t);

  // Rows span only the hits drawn, so a bucket outside the columns cannot stretch the y axis.
  const kept: { col: number; bucket: number; count: number; errors: number }[] = [];
  for (const h of hits) {
    const col = Math.round((parseBucketUs(h.x_axis) - firstUs) / intervalUs);
    if (col < 0 || col >= colStartUs.length) continue;
    kept.push({
      col,
      bucket: Number(h.duration_bucket),
      count: Number(h.span_count),
      errors: Number(h.error_count ?? 0),
    });
  }
  if (!kept.length) return null;

  const minBucket = Math.min(...kept.map((k) => k.bucket));
  const maxBucket = Math.max(...kept.map((k) => k.bucket));
  const rows: number[] = [];
  for (let k = minBucket; k <= maxBucket; k++) rows.push(k);

  const colMax = new Array<number>(colStartUs.length).fill(0);
  for (const k of kept) colMax[k.col] = Math.max(colMax[k.col], k.count);
  // Per-column square root: each column shows its own latency shape, and the faint tail keeps a gradient.
  const cells = kept.map(({ col, bucket, count, errors }): LatencyHeatmapCell => [
    col,
    bucket - minBucket,
    Math.sqrt(count / colMax[col]),
    count,
    errors / count,
    errors,
  ]);

  return { colStartUs, intervalUs, rangeStartUs, rangeEndUs, rows, cells };
}

const clampIndex = (i: number, length: number) => Math.min(Math.max(i, 0), length - 1);

export interface HeatmapCellRange {
  i0: number;
  i1: number;
  j0: number;
  j1: number;
}

export function boxCells(grid: LatencyHeatmapGrid, box: HeatmapBox): HeatmapCellRange {
  const cols = grid.colStartUs.length;
  return {
    i0: clampIndex(Math.round(Math.min(box.start, box.end)), cols),
    i1: clampIndex(Math.round(Math.max(box.start, box.end)), cols),
    j0: clampIndex(Math.round(Math.min(box.start1, box.end1)), grid.rows.length),
    j1: clampIndex(Math.round(Math.max(box.start1, box.end1)), grid.rows.length),
  };
}

export function spansInCells(grid: LatencyHeatmapGrid, r: HeatmapCellRange): number {
  return grid.cells.reduce(
    (sum, [col, row, , count]) =>
      col >= r.i0 && col <= r.i1 && row >= r.j0 && row <= r.j1 ? sum + count : sum,
    0,
  );
}

export function selectionFromBox(
  grid: LatencyHeatmapGrid,
  box: HeatmapBox,
): LatencyHeatmapSelection {
  const { i0, i1, j0, j1 } = boxCells(grid, box);
  return {
    timeStartUs: Math.max(grid.rangeStartUs, grid.colStartUs[i0]),
    timeEndUs: Math.min(grid.rangeEndUs, grid.colStartUs[i1] + grid.intervalUs),
    durationLoUs: bucketBounds(grid.rows[j0]).lo,
    durationHiUs: bucketBounds(grid.rows[j1]).hi,
  };
}

// The picker formats with browser-local getters and re-parses in the app zone, so pass it the app-zone wall clock.
export function instantToPickerMs(ms: number, timezone: string): number {
  return DateTime.fromMillis(ms, { zone: timezone })
    .setZone("system", { keepLocalTime: true })
    .toMillis();
}

/** The instant (ms) a picker value shows as wall-clock time in `timezone`; the inverse of instantToPickerMs. */
export function pickerMsToInstant(ms: number, timezone: string): number {
  return DateTime.fromMillis(ms, { zone: "system" })
    .setZone(timezone, { keepLocalTime: true })
    .toMillis();
}

export function durationBand(lo: number | null, hi: number | null): string {
  const parts: string[] = [];
  if (lo) parts.push(`duration >= '${formatDurationBound(lo)}'`);
  if (hi !== null) parts.push(`duration < '${formatDurationBound(hi)}'`);
  return parts.join(" and ");
}

// The term a selection writes into the editor on top of its baseline text.
export function selectionTerm(entry: Pick<MetricsRangeFilter, "panelTitle" | "start" | "end">) {
  if (entry.panelTitle === "Duration") return durationBand(entry.start, entry.end);
  if (entry.panelTitle === "Errors") return "span_status = 'ERROR'";
  return "";
}

export function composeFilter(baselineFilter: string, band: string): string {
  if (band === "") return baselineFilter;
  if (baselineFilter.trim() === "") return band;
  return `(${baselineFilter}) and ${band}`;
}

export interface RangeSelectionContext {
  startTime: number;
  endTime: number;
  stream: string;
  searchMode: TraceSearchMode;
  editorText: string;
}

// The selection holds only while the search still shows exactly what it applied.
export function isRangeSelectionCurrent(
  entry: MetricsRangeFilter,
  current: RangeSelectionContext,
): boolean {
  const expected = composeFilter(entry.baselineFilter ?? "", selectionTerm(entry));
  return (
    entry.appliedStart === current.startTime &&
    entry.appliedEnd === current.endTime &&
    entry.stream === current.stream &&
    entry.searchMode === current.searchMode &&
    // The editor writes the composed text verbatim and only trims it, so anything else is a real edit.
    (current.editorText ?? "").trim() === expected.trim()
  );
}
