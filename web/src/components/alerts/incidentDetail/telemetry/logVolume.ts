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

import type { AlertFiring } from "@/plugins/correlation/alertSignal";
import { SEVERITY_TIER1_FIELDS } from "@/utils/logs/statusParser";
import { quotedStream, whereClause, type LogSearch, type TimeRange } from "./logSearch";
import type { StreamColumn } from "./telemetryScope";

const SECOND_US = 1_000_000;
const MAX_BARS = 60;
/** Lines drawn at most, so a noisy alert can't cover the bars. */
const MAX_MARKS = 60;

const STEPS: readonly {
  seconds: number;
  count: number;
  unit: "second" | "minute" | "hour" | "day";
}[] = [
  { seconds: 1, count: 1, unit: "second" },
  { seconds: 5, count: 5, unit: "second" },
  { seconds: 10, count: 10, unit: "second" },
  { seconds: 30, count: 30, unit: "second" },
  { seconds: 60, count: 1, unit: "minute" },
  { seconds: 300, count: 5, unit: "minute" },
  { seconds: 600, count: 10, unit: "minute" },
  { seconds: 1800, count: 30, unit: "minute" },
  { seconds: 3600, count: 1, unit: "hour" },
  { seconds: 10800, count: 3, unit: "hour" },
  { seconds: 21600, count: 6, unit: "hour" },
  { seconds: 43200, count: 12, unit: "hour" },
  { seconds: 86400, count: 1, unit: "day" },
  { seconds: 604800, count: 7, unit: "day" },
];

export type VolumeStep = (typeof STEPS)[number];

export interface VolumeBar {
  /** Start of the bar, microseconds. */
  at: number;
  lines: number;
  errors: number;
}

export interface VolumeRow {
  zo_key: string;
  zo_cnt: number;
  zo_err?: number;
}

/** Firings of one alert that share a bar's width, drawn as one line. */
export interface VolumeMark {
  alertId: string;
  /** The first of them, microseconds. */
  at: number;
  count: number;
}

const ERROR_LEVELS = [
  "error",
  "err",
  "critical",
  "crit",
  "fatal",
  "panic",
  "alert",
  "emergency",
  "emerg",
];

/** The narrowest bars that keep the chart readable. */
export const volumeStep = ({ startTime, endTime }: TimeRange): VolumeStep =>
  STEPS.find((step) => (endTime - startTime) / (step.seconds * SECOND_US) <= MAX_BARS) ??
  STEPS[STEPS.length - 1];

/** The stream's text severity field; a numeric one is skipped, since its scale is unknown. */
export function levelField(columns: readonly StreamColumn[] | null | undefined): string | null {
  const text = new Set(
    (columns ?? []).filter(({ type }) => /utf8|string/i.test(type)).map(({ name }) => name),
  );
  return SEVERITY_TIER1_FIELDS.find((field) => text.has(field)) ?? null;
}

export function volumeSql(
  search: LogSearch,
  step: VolumeStep,
  level: string | null,
  timestampColumn: string,
): string {
  const levels = ERROR_LEVELS.map((name) => `'${name}'`).join(", ");
  const errors = level
    ? `, COUNT(CASE WHEN lower("${level}") IN (${levels}) THEN 1 END) AS zo_err`
    : "";
  return (
    `SELECT histogram(${timestampColumn}, '${step.count} ${step.unit}') AS zo_key, COUNT(*) AS zo_cnt${errors} ` +
    `FROM ${quotedStream(search.stream)}${whereClause(search)} GROUP BY zo_key ORDER BY zo_key`
  );
}

/** `zo_key` is UTC without a zone, so it isn't read as the browser's time. */
const keyTime = (key: string) =>
  Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(key) ? key : `${key}Z`) * 1000;

/** The streams' counts added up; a bar with no lines is there with zero, so gaps show as gaps. */
export function volumeBars(
  answers: readonly (readonly VolumeRow[])[],
  range: TimeRange,
  step: VolumeStep,
): VolumeBar[] {
  const width = step.seconds * SECOND_US;
  const counts = new Map<number, VolumeBar>();
  for (const row of answers.flat()) {
    const at = keyTime(String(row.zo_key));
    if (!Number.isFinite(at)) continue;
    const bar = counts.get(at) ?? { at, lines: 0, errors: 0 };
    bar.lines += Number(row.zo_cnt) || 0;
    bar.errors += Number(row.zo_err) || 0;
    counts.set(at, bar);
  }
  if (!counts.size) return [];
  // Bars wider than a day may not start on the epoch's own grid, so the answer sets the offset.
  const offset = Math.min(...counts.keys()) % width;
  const bars: VolumeBar[] = [];
  const first = Math.floor((range.startTime - offset) / width) * width + offset;
  for (let at = first; at < range.endTime; at += width) {
    bars.push(counts.get(at) ?? { at, lines: 0, errors: 0 });
  }
  return bars;
}

/** The incident's alerts in the order they first fired, so each keeps its colour. */
export const alertOrder = (firings: readonly AlertFiring[]) => [
  ...new Set([...firings].sort((a, b) => a.fired_at - b.fired_at).map((f) => f.alert_id)),
];

export function volumeMarks(firings: readonly AlertFiring[], range: TimeRange): VolumeMark[] {
  const width = Math.max(1, (range.endTime - range.startTime) / MAX_MARKS);
  const marks = new Map<string, VolumeMark>();
  for (const { alert_id, fired_at } of [...firings].sort((a, b) => a.fired_at - b.fired_at)) {
    if (fired_at < range.startTime || fired_at > range.endTime) continue;
    const key = `${alert_id}:${Math.floor((fired_at - range.startTime) / width)}`;
    const mark = marks.get(key);
    if (mark) mark.count += 1;
    else marks.set(key, { alertId: alert_id, at: fired_at, count: 1 });
  }
  return [...marks.values()];
}

/** A drag snapped out to whole bars and kept inside the chart's range; null for an empty one. */
export function snapRange(
  from: number,
  to: number,
  bars: readonly VolumeBar[],
  range: TimeRange,
  step: VolumeStep,
): TimeRange | null {
  if (!bars.length || !Number.isFinite(from) || !Number.isFinite(to)) return null;
  const width = step.seconds * SECOND_US;
  const origin = bars[0].at;
  const low = Math.min(from, to);
  const high = Math.max(from, to);
  const startTime = Math.max(range.startTime, origin + Math.floor((low - origin) / width) * width);
  const endTime = Math.min(range.endTime, origin + Math.ceil((high - origin) / width) * width);
  if (endTime <= startTime) return null;
  // The whole chart is no choice at all.
  if (startTime <= range.startTime && endTime >= range.endTime) return null;
  return { startTime: Math.round(startTime), endTime: Math.round(endTime) };
}

/** Lines counted inside the range; whole bars, as `snapRange` cuts them. */
export const linesWithin = (bars: readonly VolumeBar[], range: TimeRange, step: VolumeStep) => {
  const width = step.seconds * SECOND_US;
  return bars
    .filter((bar) => bar.at < range.endTime && bar.at + width > range.startTime)
    .reduce((sum, bar) => sum + bar.lines, 0);
};
