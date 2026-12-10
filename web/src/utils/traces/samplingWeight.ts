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

export const SAMPLING_WEIGHT_COLUMN = "o2_sampling_adjusted_count";

/** A span's weight; ingest writes the column only for adjusted counts above 1. */
export function samplingWeight(alias = ""): string {
  return `COALESCE(${alias}${SAMPLING_WEIGHT_COLUMN}, 1)`;
}

/** Spans matching `pred`; with a `weight` each span counts as that many requests. */
export function weightedCount(pred: string, weight?: string): string {
  if (!weight) return `COUNT(*) FILTER (WHERE ${pred})`;
  // SUM over no rows is NULL; the callers compare the count with 0.
  return `CAST(ROUND(COALESCE(SUM(${weight}) FILTER (WHERE ${pred}), 0)) AS BIGINT)`;
}

/** Every span in the group; with a `weight` each span counts as that many requests. */
export function weightedTotal(weight?: string): string {
  return weight ? `CAST(ROUND(SUM(${weight})) AS BIGINT)` : "count(*)";
}

export function weightedAvgDuration(pred: string, weight?: string): string {
  if (!weight) return `AVG(CASE WHEN ${pred} THEN duration END)`;
  return (
    `SUM(CAST(duration AS DOUBLE) * ${weight}) FILTER (WHERE ${pred}) ` +
    `/ SUM(${weight}) FILTER (WHERE ${pred})`
  );
}

export function weightedPercentile(value: string, percentile: number, weight?: string): string {
  if (!weight) return `approx_percentile_cont(${value}, ${percentile})`;
  return `approx_percentile_cont_with_weight(${value}, ${weight}, ${percentile})`;
}
