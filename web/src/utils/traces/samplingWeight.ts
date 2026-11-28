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

// Sampling-aware RED aggregates. Ingest writes the adjusted count (1 / sampling
// probability, from the span's `ot=th` tracestate) only when it is above 1, so a
// missing value means the span stands for itself.

/** Column the traces ingest writes for sampled spans (src/core/src/traces/sampling.rs). */
export const SAMPLING_WEIGHT_COLUMN = "o2_sampling_adjusted_count";

/** Weight of one span: its adjusted count, or 1 when ingest wrote none. */
export const SAMPLING_WEIGHT = `COALESCE(${SAMPLING_WEIGHT_COLUMN}, 1)`;

/**
 * Requests matching `pred`. Unweighted streams keep the plain `COUNT(*)` so their SQL is
 * unchanged; weighted ones sum the adjusted counts, rounded back to a whole number.
 */
export function weightedCount(pred: string, weighted: boolean): string {
  if (!weighted) return `COUNT(*) FILTER (WHERE ${pred})`;
  // SUM over no rows is NULL; the callers compare the count with 0.
  return `CAST(ROUND(COALESCE(SUM(${SAMPLING_WEIGHT}) FILTER (WHERE ${pred}), 0)) AS BIGINT)`;
}

/** Mean of `duration` over spans matching `pred`, each counted by its weight. */
export function weightedAvgDuration(pred: string, weighted: boolean): string {
  if (!weighted) return `AVG(CASE WHEN ${pred} THEN duration END)`;
  return (
    `SUM(CAST(duration AS DOUBLE) * ${SAMPLING_WEIGHT}) FILTER (WHERE ${pred}) ` +
    `/ SUM(${SAMPLING_WEIGHT}) FILTER (WHERE ${pred})`
  );
}

/** Approximate percentile of `duration` over spans matching `pred`, each counted by its weight. */
export function weightedPercentile(pred: string, percentile: number, weighted: boolean): string {
  const duration = `CASE WHEN ${pred} THEN duration END`;
  if (!weighted) return `approx_percentile_cont(${duration}, ${percentile})`;
  return `approx_percentile_cont_with_weight(${duration}, ${SAMPLING_WEIGHT}, ${percentile})`;
}
