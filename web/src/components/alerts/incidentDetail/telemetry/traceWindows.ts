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
import type { TimeRange } from "./logSearch";

export type TraceWindow = "whole" | "first" | "last";

const HOUR_US = 60 * 60 * 1_000_000;

/** The ranges worth offering: an hour around a firing only when that differs from the whole incident. */
export function traceWindows(
  firings: readonly AlertFiring[],
  whole: TimeRange,
): Map<TraceWindow, TimeRange> {
  const windows = new Map<TraceWindow, TimeRange>([["whole", whole]]);
  if (!firings.length) return windows;
  const times = firings.map((firing) => firing.fired_at);
  const first = times.reduce((a, b) => Math.min(a, b));
  const last = times.reduce((a, b) => Math.max(a, b));
  const around = (at: number): TimeRange => ({ startTime: at - HOUR_US, endTime: at + HOUR_US });
  windows.set("first", around(first));
  if (last !== first) windows.set("last", around(last));
  return windows;
}
