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

/**
 * Pure helpers for the KPI cards on the LLM Insights dashboard.
 * Trend / formatter logic, testable without mounting the component
 * (no Vue / echarts deps).
 */

import { formatCost } from "@/utils/llmUtils";

/**
 * Split a count into `{ value, unit }` for the big number + small unit
 * suffix on KPI cards. Switches to K / M / B for large counts; keeps
 * up to 9999 as-is so 4-digit token counts read naturally.
 *
 * @example splitNumberWithUnit(2_500_000_000) // { value: "2.5", unit: "B" }
 * @example splitNumberWithUnit(2_500_000)     // { value: "2.5", unit: "M" }
 * @example splitNumberWithUnit(12_345)        // { value: "12.3", unit: "K" }
 * @example splitNumberWithUnit(9_999)         // { value: "9,999", unit: "" }
 */
export function splitNumberWithUnit(n: number): {
  value: string;
  unit: string;
} {
  if (n >= 1_000_000_000) return { value: (n / 1_000_000_000).toFixed(1), unit: "B" };
  if (n >= 1_000_000) return { value: (n / 1_000_000).toFixed(1), unit: "M" };
  if (n >= 10_000) return { value: (n / 1_000).toFixed(1), unit: "K" };
  return { value: n.toLocaleString(), unit: "" };
}

/**
 * Split a duration in microseconds into `{ value, unit }`.
 *   < 1s   → ms (rounded)
 *   < 1m   → s  (1 decimal)
 *   < 1h   → min (1 decimal)
 *   < 1d   → h  (1 decimal)
 *   else   → d  (1 decimal)
 *
 * Falsy / zero input → `{ "0", "ms" }` so the card renders as "0 ms"
 * instead of "0 (no unit)".
 *
 * @example splitDuration(0)                  // { value: "0",   unit: "ms" }
 * @example splitDuration(123_000)            // { value: "123", unit: "ms" }
 * @example splitDuration(2_500_000)          // { value: "2.5", unit: "s" }
 * @example splitDuration(120_000_000)        // { value: "2.0", unit: "min" }
 * @example splitDuration(7_200_000_000)      // { value: "2.0", unit: "h" }
 * @example splitDuration(172_800_000_000)    // { value: "2.0", unit: "d" }
 */
export function splitDuration(micros: number): {
  value: string;
  unit: string;
} {
  if (!micros || micros === 0) return { value: "0", unit: "ms" };
  const ms = micros / 1000;
  if (ms < 1000) return { value: Math.round(ms).toString(), unit: "ms" };
  if (ms < 60_000) return { value: (ms / 1000).toFixed(1), unit: "s" };
  if (ms < 3_600_000) return { value: (ms / 60_000).toFixed(1), unit: "min" };
  if (ms < 86_400_000) return { value: (ms / 3_600_000).toFixed(1), unit: "h" };
  return { value: (ms / 86_400_000).toFixed(1), unit: "d" };
}

/** The `$` is part of the value so the unit can be a separate "K"/"M" multiplier. */
export function splitCost(cost: number): { value: string; unit: string } {
  if (cost >= 1_000_000) return { value: `$${(cost / 1_000_000).toFixed(2)}`, unit: "M" };
  if (cost >= 1_000) return { value: `$${(cost / 1_000).toFixed(1)}`, unit: "K" };
  // Sub-cent spend keeps the shared LLM precision, so it never reads as a free $0.00.
  if (cost > 0 && cost < 0.01) return { value: `$${formatCost(cost)}`, unit: "" };
  return { value: `$${cost.toFixed(2)}`, unit: "" };
}
