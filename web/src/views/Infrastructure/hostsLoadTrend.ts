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

import type { HostRow } from "./hostsModel";

export interface RangeSeries {
  metric?: Record<string, string>;
  values?: ReadonlyArray<readonly [number, string]>;
}

export type TrendState = "idle" | "loading" | "ready" | "error";

export interface LoadTrend {
  /** False while no host proves the fleet reports raw load: the values may or may not be per core. */
  perCore: boolean;
  /** One value per minute, oldest first; null where no sample arrived. */
  points: Array<number | null>;
  latest: number;
  peak: number;
  peakUs: number;
}

const MINUTE_US = 60_000_000;

export const TREND_POINTS = 15;

export const TREND_STEP = "60s";

/** Every row draws on this scale, so rows can be compared. */
export const TREND_MAX = 2;

export const trendWindow = (endUs: number) => ({
  start: endUs - (TREND_POINTS - 1) * MINUTE_US,
  end: endUs,
});

// The engine moves a range's start down to a whole step, so the bars sit on whole minutes.
export const trendMinuteUs = (startUs: number, index: number) =>
  Math.floor(startUs / MINUTE_US) * MINUTE_US + index * MINUTE_US;

/** Trends by rowKey; a machine without a core count or without any sample gets none. */
export function joinTrends(
  rows: readonly HostRow[],
  series: readonly RangeSeries[],
  { startUs, rawFleet }: { startUs: number; rawFleet: boolean },
): Map<string, LoadTrend> {
  const byHost = minutesByHost(series, startUs);
  const out = new Map<string, LoadTrend>();
  for (const { rowKey, cores, hostNames } of rows) {
    if (!cores) continue;
    const pods = hostNames
      .map((pod) => (pod.ownsSamples ? byHost.get(pod.host_name) : undefined))
      .filter((minutes) => minutes != null);
    if (!pods.length) continue;
    const divisor = rawFleet ? cores : 1;
    const points = Array.from({ length: TREND_POINTS }, (_, minute) => {
      const value = pods.find((pod) => pod[minute] != null)?.[minute];
      return value == null ? null : value / divisor;
    });
    const trend = summarize(points, startUs);
    if (trend) out.set(rowKey, { ...trend, perCore: rawFleet });
  }
  return out;
}

function minutesByHost(series: readonly RangeSeries[], startUs: number) {
  const first = trendMinuteUs(startUs, 0);
  const byHost = new Map<string, Array<number | null>>();
  for (const { metric, values = [] } of series) {
    const host = metric?.host_name;
    if (!host) continue;
    let held = byHost.get(host);
    if (!held) byHost.set(host, (held = new Array(TREND_POINTS).fill(null)));
    for (const [seconds, text] of values) {
      const minute = Math.floor((Math.round(seconds * 1_000_000) - first) / MINUTE_US);
      const value = Number(text);
      if (minute >= 0 && minute < TREND_POINTS && Number.isFinite(value)) held[minute] = value;
    }
  }
  return byHost;
}

function summarize(
  points: Array<number | null>,
  startUs: number,
): Omit<LoadTrend, "perCore"> | null {
  let latest: number | null = null;
  let peak = -Infinity;
  let peakAt = 0;
  points.forEach((value, minute) => {
    if (value == null) return;
    latest = value;
    if (value > peak) [peak, peakAt] = [value, minute];
  });
  return latest == null ? null : { points, latest, peak, peakUs: trendMinuteUs(startUs, peakAt) };
}
