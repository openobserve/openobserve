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

import { isAlertStream } from "@/plugins/correlation/alertSignal";
import type { FieldAlias, StreamInfo } from "@/services/service_streams";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import { buildLogsRoute } from "@/utils/metrics/metricDrilldown";
import {
  applyFilterOverlay,
  buildFieldToGroupIdMap,
  buildStreamFilterCondition,
} from "@/utils/telemetryCorrelation";
import { b64EncodeUnicode } from "@/utils/zincutils";

/** Microseconds since epoch, as the search API takes them. */
export interface TimeRange {
  startTime: number;
  endTime: number;
}

/** One stream and the rows of it that belong to the incident. */
export interface LogSearch {
  stream: string;
  /** Empty when nothing narrows the stream. */
  where: string;
}

const usable = ([field, value]: [string, string]) =>
  !!value && value !== SELECT_ALL_VALUE && !field.startsWith("_");

/** The rows `useCorrelatedLogs` lists for these streams, so a count and its lines always agree. */
export function logSearches(
  streams: readonly StreamInfo[],
  matchedDimensions: Record<string, string>,
  groups: FieldAlias[],
): LogSearch[] {
  const fieldToGroup = buildFieldToGroupIdMap(groups);
  const overlay: Record<string, string> = {};
  for (const stream of streams) {
    if (isAlertStream(stream)) continue;
    Object.assign(overlay, Object.fromEntries(Object.entries(stream.filters ?? {}).filter(usable)));
  }
  Object.assign(overlay, matchedDimensions);
  return streams.map((stream) => {
    const filters = applyFilterOverlay(stream.filters ?? {}, overlay, fieldToGroup);
    const conditions = Object.entries(filters)
      .filter(usable)
      // The alert's condition already asks for it.
      .filter(([field, value]) => stream.alert_pinned?.[field] !== String(value))
      .map(([field, value]) => buildStreamFilterCondition(stream, field, String(value)));
    if (stream.alert_condition) conditions.push(`(${stream.alert_condition})`);
    return { stream: stream.stream_name, where: conditions.join(" AND ") };
  });
}

export const whereClause = (search: LogSearch) => (search.where ? ` WHERE ${search.where}` : "");

export const quotedStream = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** The Logs page on the same rows. */
export function logsRoute(search: LogSearch, range: TimeRange, org: string) {
  const route = buildLogsRoute({
    stream: search.stream,
    filters: {},
    timeRange: { start_time: range.startTime, end_time: range.endTime },
    org,
  });
  return { ...route, query: { ...route.query, query: b64EncodeUnicode(search.where) ?? "" } };
}
