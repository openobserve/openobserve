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

import { computed, reactive, type Ref } from "vue";
import { useQueries, useQuery } from "@tanstack/vue-query";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import { orgKey } from "@/composables/query/keys";
import { queryClient } from "@/composables/query/queryClient";
import { streamTraceRows } from "@/plugins/correlation/correlationStream";
import { streamNameListQuery, streamSchemaQuery } from "@/services/stream.queries";
import {
  detailEventsSql,
  eventsSql,
  parseEvents,
} from "@/views/Infrastructure/kubernetes2/kubernetesEvents";
import { registerStreamColumns } from "@/views/Infrastructure/kubernetes2/kubernetesFlatten";
import {
  eventStreams,
  historyRange,
  imageRows,
  IMAGE_STREAM,
  imagesSql,
  kubePromql,
  KUBE_ROWS,
  podMoves,
  podMovesSql,
  POD_STREAM,
  relevantEvents,
  type ClusterPlace,
  type FirstSeenRow,
} from "./clusterEvents";
import type { TimeRange } from "./logSearch";
import { isRefused } from "./useLogVolume";

export interface ClusterEventsInput {
  org: Ref<string>;
  place: Ref<ClusterPlace>;
  range: Ref<TimeRange>;
  /** Nothing is searched until the section is open. */
  open: Ref<boolean>;
}

const columnNames = async (org: string, stream: string, type: string) => {
  const answer = (await queryClient.fetchQuery(
    streamSchemaQuery(org, stream, type, { silentForbidden: true }),
  )) as { schema?: { name: string }[]; fields?: { name: string }[] };
  return new Set((answer.schema ?? answer.fields ?? []).map((column) => column.name));
};

const nameOf = (item: { name?: string }) => String(item.name ?? "");

/** The section's three reads: Kubernetes events, pods that changed node, and images. */
export function useClusterEvents({ org, place, range, open }: ClusterEventsInput) {
  const placed = computed(() => !!(place.value.namespace || place.value.node));
  const names = useQueries({
    queries: () =>
      (["logs", "metrics"] as const).map((type) => ({
        ...streamNameListQuery(org.value, type),
        enabled: !!org.value && placed.value,
      })),
  });
  const listed = (index: number) =>
    ((names.value[index]?.data ?? []) as { name?: string }[]).map(nameOf);
  const streams = computed(() => eventStreams(listed(0)));
  const available = computed(() => placed.value && streams.value.length > 0);
  const has = (stream: string) => computed(() => available.value && listed(1).includes(stream));
  const hasPods = has(POD_STREAM);
  const hasImages = has(IMAGE_STREAM);

  const key = (part: string) =>
    orgKey(org.value, "incidents", "clusterEvents", part, place.value, range.value);
  const shared = { staleTime: LIVE_STALE_TIME, retry: false } as const;

  const events = useQuery(() => ({
    ...shared,
    queryKey: [...key("events"), streams.value],
    enabled: open.value && available.value,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const { cluster, namespace, node, names } = place.value;
      const { startTime, endTime } = range.value;
      const answers = await Promise.all(
        streams.value.map(async (stream) => {
          const columns = await columnNames(org.value, stream, "logs");
          registerStreamColumns(stream, columns);
          const inCluster = columns.has("k8s_cluster") ? cluster : null;
          const sqls = [
            ...(namespace
              ? [
                  eventsSql(
                    { cluster: inCluster, namespaces: [namespace], names },
                    KUBE_ROWS,
                    stream,
                  ),
                ]
              : []),
            ...(node
              ? [
                  detailEventsSql(
                    inCluster,
                    { kind: "node", namespace: "", name: node, uid: null },
                    stream,
                  ),
                ]
              : []),
          ];
          const hits = await Promise.all(
            sqls.map((sql) =>
              streamTraceRows<Record<string, unknown>>({
                org: org.value,
                sql,
                startTime,
                endTime,
                size: KUBE_ROWS,
                signal,
                streamType: "logs",
              }),
            ),
          );
          return hits.flat();
        }),
      );
      return { rows: relevantEvents(parseEvents(answers.flat()), place.value), promql: "" };
    },
  }));

  const firstSeen = async (
    stream: string,
    sqlOf: typeof podMovesSql,
    signal: AbortSignal,
  ): Promise<{ rows: FirstSeenRow[]; promql: string }> => {
    const columns = await columnNames(org.value, stream, "metrics");
    const promql = kubePromql(stream, place.value, columns);
    const sql = sqlOf(place.value, columns);
    if (!sql) return { rows: [], promql };
    const { startTime, endTime } = historyRange(range.value);
    const rows = await streamTraceRows<FirstSeenRow>({
      org: org.value,
      sql,
      startTime,
      endTime,
      size: KUBE_ROWS,
      signal,
      streamType: "metrics",
    });
    return { rows, promql };
  };

  const moves = useQuery(() => ({
    ...shared,
    queryKey: key("moves"),
    enabled: open.value && hasPods.value,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const { rows, promql } = await firstSeen(POD_STREAM, podMovesSql, signal);
      return { rows: podMoves(rows, historyRange(range.value)), promql };
    },
  }));
  const images = useQuery(() => ({
    ...shared,
    queryKey: key("images"),
    enabled: open.value && hasImages.value,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const { rows, promql } = await firstSeen(IMAGE_STREAM, imagesSql, signal);
      return { rows: imageRows(rows, historyRange(range.value)), promql };
    },
  }));

  const part = <T>(query: {
    data: Ref<{ rows: T[]; promql: string } | undefined>;
    isPending: Ref<boolean>;
    error: Ref<unknown>;
    refetch: () => unknown;
  }) => ({
    rows: computed(() => query.data.value?.rows ?? []),
    /** What the Metrics page opens on; empty until the read has answered. */
    promql: computed(() => query.data.value?.promql ?? ""),
    loading: computed(() => query.isPending.value),
    failed: computed(() => !!query.error.value),
    refused: computed(() => isRefused(query.error.value)),
    retry: () => void query.refetch(),
  });

  return reactive({
    available,
    streams,
    hasPods,
    hasImages,
    events: part(events),
    moves: part(moves),
    images: part(images),
  });
}
