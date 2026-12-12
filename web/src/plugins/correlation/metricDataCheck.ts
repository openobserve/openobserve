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

import { isEqual } from "lodash-es";
import type { StreamInfo } from "@/services/service_streams";
import {
  metricWhereConditions,
  type MetricsCorrelationConfig,
} from "@/composables/useMetricsCorrelationDashboard";

export interface MetricDataCheckInput {
  streams: StreamInfo[];
  /** Resolves true when the stream has at least one row in scope; rejects when the probe fails. */
  probe: (stream: StreamInfo, signal: AbortSignal) => Promise<boolean>;
  concurrency?: number;
  signal?: AbortSignal;
}

export interface MetricProbeTarget {
  stream: StreamInfo;
  where: string;
}

type WhereScope = Pick<
  MetricsCorrelationConfig,
  "userEdits" | "semanticGroups" | "metricSchemas"
> & {
  /** The host trusts the served answer while the scope is the served one. */
  trustServed?: boolean;
};

const DEFAULT_CONCURRENCY = 4;
/** The server's own data-check budget (`has_data.rs` BUDGET); the client re-check waits no longer. */
export const DATA_CHECK_BUDGET_MS = 2500;

/** Pairs each stream with its chart's WHERE; the server judged `has_data` on its own filters, so an edited one is probed. */
export function metricProbeTargets(streams: StreamInfo[], scope: WhereScope): MetricProbeTarget[] {
  return streams.map((stream) => {
    const where = metricWhereConditions(stream, scope);
    const servedWhere = metricWhereConditions(stream, { semanticGroups: scope.semanticGroups });
    const has_data = scope.trustServed || where === servedWhere ? stream.has_data : undefined;
    return { stream: { ...stream, has_data }, where };
  });
}

/** The streams with the server's `has_data`, kept only where it judged the same filters. */
export function withServerDataCheck(streams: StreamInfo[], checked: StreamInfo[]): StreamInfo[] {
  const byName = new Map(checked.map((s) => [s.stream_name, s]));
  return streams.map((stream) => {
    const answer = byName.get(stream.stream_name);
    return answer && isEqual(answer.filters ?? {}, stream.filters ?? {})
      ? { ...stream, has_data: answer.has_data }
      : stream;
  });
}

/** SQL that asks whether a metric stream has any row under the chart's WHERE. */
export function metricExistenceSql(streamName: string, whereConditions: string): string {
  const where = whereConditions ? ` WHERE ${whereConditions}` : "";
  return `SELECT _timestamp FROM "${streamName}"${where} LIMIT 1`;
}

/** Streams with no rows in scope: `has_data` wins, others are probed. */
// Null when every probe failed, so the caller keeps today's selection.
export async function findNoDataMetricStreams(
  input: MetricDataCheckInput,
): Promise<Set<string> | null> {
  const noData = new Set<string>();
  const toProbe: StreamInfo[] = [];
  for (const stream of input.streams) {
    if (stream.has_data === false) noData.add(stream.stream_name);
    else if (stream.has_data === undefined) toProbe.push(stream);
  }
  if (toProbe.length === 0) return noData;

  // One deadline for every probe; one still running when it passes is cancelled and stays unknown.
  const stop = new AbortController();
  const end = () => stop.abort();
  const stopped = new Promise<void>((resolve) =>
    stop.signal.addEventListener("abort", () => resolve()),
  );
  input.signal?.addEventListener("abort", end);
  const deadline = setTimeout(end, DATA_CHECK_BUDGET_MS);

  let failed = 0;
  let next = 0;
  const worker = async () => {
    while (next < toProbe.length && !stop.signal.aborted && !input.signal?.aborted) {
      const stream = toProbe[next++];
      try {
        const hasData = await input.probe(stream, stop.signal);
        if (!hasData && !stop.signal.aborted) noData.add(stream.stream_name);
      } catch {
        failed++;
      }
    }
  };
  const lanes = Math.max(1, Math.min(input.concurrency ?? DEFAULT_CONCURRENCY, toProbe.length));
  await Promise.race([Promise.all(Array.from({ length: lanes }, worker)), stopped]);
  clearTimeout(deadline);
  input.signal?.removeEventListener("abort", end);
  end();
  if (input.signal?.aborted) return null;
  return failed === toProbe.length && noData.size === 0 ? null : noData;
}
