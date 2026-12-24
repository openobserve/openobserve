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

import metricsService from "@/services/metrics";
import { promValues } from "@/utils/dashboard/variables/queryVariableUtils";

/** A window in unix seconds, plus whatever the metrics service needs to scope the request. */
export interface MetricNamesWindow {
  org_identifier: string;
  start_time: number;
  end_time: number;
  signal?: AbortSignal;
}

/** How far to widen a window's start, because the names come from stream stats that trail ingest. */
export interface MetricNamesLag {
  minLookbackSeconds?: number;
  startLagSeconds?: number;
}

/** Stats trail ingest by file retention plus the stats job (10 min each by default); the rest is margin. */
export const STATS_LAG_SECONDS = 30 * 60;

/** Returns the window with its start moved back by `lag`; the end is never moved. */
export const widenMetricNamesWindow = <T extends { start_time: number; end_time: number }>(
  window: T,
  lag: MetricNamesLag,
): T => {
  let start = window.start_time - (lag.startLagSeconds ?? 0);
  if (lag.minLookbackSeconds !== undefined) {
    start = Math.min(start, window.end_time - lag.minLookbackSeconds);
  }
  return { ...window, start_time: start };
};

/** Names of the metrics the backend lists as having data in the window: one request, from stream stats. */
export const loadMetricNamesInWindow = async (
  window: MetricNamesWindow,
  lag: MetricNamesLag = {},
): Promise<unknown[]> =>
  promValues(
    await metricsService.labelValues({ ...widenMetricNamesWindow(window, lag), label: "__name__" }),
  );
