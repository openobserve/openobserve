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

import type { DropsView } from "@/services/telemetry_advisor";

/** What the Collector that runs a merge counted, over all its starts the searches found. */
export interface DropCount {
  dropped: number;
  /** Every point its delta-to-cumulative processors read, dropped or not. */
  total: number;
  /** Largest first. */
  reasons: DropReason[];
  /** The advisor merges that run beside each other since the last start, this one included. */
  merges: number;
  restarts: number;
  /** All three in microseconds. */
  firstStart: number;
  lastStart: number;
  seen: number;
}

export interface DropReason {
  error: string;
  points: number;
}

/** The dropped points as the page shows them; "not_sent" is no measurement, not a count of 0. */
export type MergeDrops =
  | { state: "loading" }
  | { state: "failed"; error: string }
  | { state: "cut_short" }
  | Extract<DropsView, { state: "not_sent" | "not_readable" }>
  | { state: "counted"; count: DropCount };

type Row = Record<string, unknown>;

/** A Collector makes its counters within moments of its start, but each at its own time. */
const SAME_START_MICROS = 5_000_000;

/** A start time is nanoseconds as text; a scraped counter has none. */
const startOf = (row: Row) => Number(row.started ?? 0) / 1000;

/** One start of one Collector; a supervised one keeps its instance over a restart. */
const sameStart = (a: Row, b: Row) =>
  a.instance === b.instance && Math.abs(startOf(a) - startOf(b)) < SAME_START_MICROS;

/** The counts of every start that ran the rule's processor, or null when none reported. */
export function dropCount(processors: Row[], points: Row[], processor: string): DropCount | null {
  const starts = processors
    .filter((row) => row.processor === processor && startOf(row) > 0)
    .sort((a, b) => startOf(a) - startOf(b));
  // A start's counts are cumulative and one row per error, so the rows add up.
  const counted = points.filter((row) => starts.some((start) => sameStart(row, start)));
  const last = starts.at(-1);
  if (!last || !counted.length) return null;
  const byError = new Map<string, number>();
  for (const row of counted) {
    const error = String(row.error ?? "");
    byError.set(error, (byError.get(error) ?? 0) + Number(row.points ?? 0));
  }
  const reasons = [...byError]
    .filter(([error, n]) => error && n > 0)
    .map(([error, n]) => ({ error, points: n }))
    .sort((a, b) => b.points - a.points);
  const dropped = reasons.reduce((sum, reason) => sum + reason.points, 0);
  return {
    dropped,
    total: dropped + (byError.get("") ?? 0),
    reasons,
    merges: processors.filter((row) => sameStart(row, last)).length,
    restarts: starts.length - 1,
    firstStart: startOf(starts[0]),
    lastStart: startOf(last),
    seen: Math.max(...counted.map((row) => Number(row.seen ?? 0))),
  };
}

/** Sends the Collector's own metrics to the org; a Fleet collector does so by itself. */
export const telemetryYaml = (org: string) => `service:
  telemetry:
    metrics:
      readers:
        - periodic:
            exporter:
              otlp:
                protocol: http/protobuf
                endpoint: <your OpenObserve URL>/api/${org}/v1/metrics
                headers:
                  - name: Authorization
                    value: Basic <your ingestion token>
`;
