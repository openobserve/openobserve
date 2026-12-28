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

import { formatUnitValue, getUnitValue } from "@/utils/dashboard/convertDataIntoUnitValue";
import { serviceHealthFromErrorRate, type ServiceHealthStatus } from "./serviceHealth";

interface CallCounts {
  total_requests?: number | null;
  failed_requests?: number | null;
}

/** Whole minutes and parts of one in a window given in microseconds. */
export const windowMinutesOf = (range: { startTime: number; endTime: number }) =>
  Math.max(0, range.endTime - range.startTime) / 60_000_000;

/** "72/min", or null when there were no calls or no window to spread them over. */
export function callRateText(call: CallCounts, windowMinutes: number): string | null {
  const requests = Number(call.total_requests) || 0;
  if (!requests || !(windowMinutes > 0)) return null;
  const rate = requests / windowMinutes;
  if (rate < 1) return "<1/min";
  return formatUnitValue(getUnitValue(rate, "per-min", "", rate < 10 || rate >= 1000 ? 1 : 0));
}

/** From the counts: a missing `error_rate` reads as 0. */
export const callErrorPercent = (call: CallCounts): number => {
  const requests = Number(call.total_requests) || 0;
  return requests > 0 ? ((Number(call.failed_requests) || 0) / requests) * 100 : 0;
};

export const callHealth = (call: CallCounts): ServiceHealthStatus =>
  serviceHealthFromErrorRate(callErrorPercent(call));
