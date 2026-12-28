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
import type { AxiosError } from "axios";
import { useStore } from "vuex";
import config from "@/aws-exports";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import { orgKey } from "@/composables/query/keys";
import { queryClient } from "@/composables/query/queryClient";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { streamTraceRows, StreamSearchError } from "@/plugins/correlation/correlationStream";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import type { DeployMarker } from "@/services/service_versions";
import { deploysQuery } from "@/services/service_versions.queries";
import { streamNameListQuery, streamSchemaQuery } from "@/services/stream.queries";
import { useI18nTyped } from "@/types/i18n";
import { servicesAffected } from "@/utils/incidents/incidentOverview";
import { clusterPlace, eventStreams } from "../telemetry/clusterEvents";
import {
  canPlace,
  CHANGE_ROWS,
  CHANGE_WINDOW_US,
  changeEventsSql,
  deployChanges,
  earliestSignal,
  eventChanges,
  type ClusterEventRow,
} from "./changeEvents";

/** `none`: there is no such data. `unavailable`: nobody could look, so it is not a "no". */
export type ChangeSourceState = "none" | "unavailable" | "loading" | "failed" | "ready";

/** The source was there to read; without it the card leaves the source out. */
export const hasSource = (state: ChangeSourceState) => state !== "none" && state !== "unavailable";

const DEPLOY_SERVICES = 3;

const statusOf = (error: unknown) =>
  error instanceof StreamSearchError
    ? error.status
    : (error as AxiosError | undefined)?.response?.status;
// Refused, or a server without the route: nothing to retry, so the card leaves it out.
const isAbsent = (error: unknown) => [403, 404].includes(Number(statusOf(error)));

const columnsOf = async (org: string, stream: string) => {
  const answer = (await queryClient.fetchQuery(
    streamSchemaQuery(org, stream, "logs", { silentForbidden: true }),
  )) as { schema?: { name: string }[] };
  return new Set((answer.schema ?? []).map((column) => column.name));
};

/** What changed in the hours before the first firing: Kubernetes events and deploys. */
export function useIncidentChanges(
  org: Ref<string>,
  incident: Ref<IncidentWithAlerts>,
  triggers: Ref<IncidentAlert[]>,
) {
  const { t } = useI18nTyped();
  const store = useStore();
  const { locked: tracesLocked } = useLicenseLock("traces");

  const window = computed(() => {
    const end = incident.value.first_alert_at;
    return { start: end - CHANGE_WINDOW_US, end };
  });
  const place = computed(() =>
    clusterPlace(
      incident.value.group_values ?? {},
      triggers.value.map((trigger) => ({
        alert_id: trigger.alert_id,
        fired_at: trigger.alert_fired_at,
        labels: trigger.labels ?? {},
      })),
    ),
  );

  // ── Kubernetes events ─────────────────────────────────────────────────────

  const placed = computed(() => !!org.value && !!window.value.end && canPlace(place.value));
  const names = useQuery(() => ({
    ...streamNameListQuery(org.value, "logs"),
    enabled: placed.value,
  }));
  const streams = computed(() =>
    eventStreams(((names.data.value ?? []) as { name?: string }[]).map((item) => item.name ?? "")),
  );
  const events = useQuery(() => ({
    queryKey: [
      ...orgKey(org.value, "incidents", "changes", "events", place.value, window.value),
      streams.value,
    ],
    enabled: placed.value && streams.value.length > 0,
    staleTime: LIVE_STALE_TIME,
    retry: false,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<ClusterEventRow[]> => {
      const answers = await Promise.all(
        streams.value.map(async (stream) =>
          streamTraceRows<ClusterEventRow>({
            org: org.value,
            sql: changeEventsSql(place.value, stream, await columnsOf(org.value, stream)),
            startTime: window.value.start,
            endTime: window.value.end,
            size: CHANGE_ROWS,
            signal,
            streamType: "logs",
          }),
        ),
      );
      return answers.flat();
    },
  }));
  const eventsState = computed<ChangeSourceState>(() => {
    if (!placed.value) return "unavailable";
    const failure = names.error.value ?? events.error.value;
    if (failure) return isAbsent(failure) ? "unavailable" : "failed";
    if (names.isPending.value) return "loading";
    if (!streams.value.length) return "none";
    return events.isPending.value ? "loading" : "ready";
  });

  // ── Deploys ───────────────────────────────────────────────────────────────

  const versionsBuilt = config.isEnterprise === "true" || config.isCloud === "true";
  const services = computed(() =>
    versionsBuilt && !tracesLocked.value && window.value.end
      ? servicesAffected(
          incident.value.group_values,
          incident.value.group_values_display,
          incident.value.topology_context,
        ).slice(0, DEPLOY_SERVICES)
      : [],
  );
  const deploys = useQueries({
    queries: () =>
      services.value.map((service) => ({
        ...deploysQuery(org.value, store.state.userInfo?.email ?? "", {
          service: service.key,
          start_time: window.value.start,
          end_time: window.value.end,
        }),
        enabled: !!org.value,
      })),
  });
  const deployFailures = computed(() =>
    deploys.value.filter((query) => query.error && !isAbsent(query.error)),
  );
  const deployRows = computed(() =>
    deploys.value.flatMap((query, index) => {
      const service = services.value[index];
      const answer = query.data as { deploys?: DeployMarker[] } | undefined;
      return service && answer?.deploys
        ? deployChanges(t, answer.deploys, service.display || service.key, window.value)
        : [];
    }),
  );
  const deploysState = computed<ChangeSourceState>(() => {
    if (!services.value.length) return "unavailable";
    if (deployFailures.value.length) return "failed";
    if (deploys.value.some((query) => query.isPending && !query.error)) return "loading";
    return deploys.value.every((query) => query.error) ? "unavailable" : "ready";
  });

  // ── Together ──────────────────────────────────────────────────────────────

  const rows = computed(() =>
    [
      ...(eventsState.value === "ready" ? eventChanges(events.data.value ?? []) : []),
      ...deployRows.value,
    ].sort((a, b) => a.at - b.at),
  );
  const complete = computed(() => (events.data.value?.length ?? 0) < CHANGE_ROWS);

  return reactive({
    rows,
    eventsState,
    deploysState,
    /** The first warning event before the first firing, when there is one. */
    earliest: computed(() => earliestSignal(rows.value, window.value.start, complete.value)),
    retry: () => {
      if (names.error.value) void names.refetch();
      else if (events.error.value) void events.refetch();
      for (const query of deployFailures.value) void query.refetch();
    },
  });
}

export type IncidentChangesView = ReturnType<typeof useIncidentChanges>;
