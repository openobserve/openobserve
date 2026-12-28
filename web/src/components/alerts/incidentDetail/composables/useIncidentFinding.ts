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
import { useQuery } from "@tanstack/vue-query";
import {
  logsForFinding,
  PAGED_LEAD_US,
} from "@/components/autoobserve/insight/targets/logsTargets";
import { securityBadge } from "@/components/autoobserve/live/causeCopy";
import { findingLogs } from "@/components/autoobserve/live/incidentsCopy";
import {
  issueEndUs,
  issueLogsEndMs,
  issueLogStreams,
} from "@/components/autoobserve/live/issueModel";
import { issueContextOf } from "@/components/autoobserve/live/liveAdapter";
import { useContextFlags } from "@/components/autoobserve/live/liveModel";
import { autoobserveIncidentItemQuery } from "@/services/autoobserve.queries";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { findingFacts, isFindingIncident } from "@/utils/incidents/findingDimensions";

/** An incident AutoObserve opened: it has no alert rule, so its facts and logs come from the finding. */
export function useIncidentFinding(
  org: Ref<string>,
  incident: Ref<IncidentWithAlerts | null>,
  triggers: Ref<IncidentAlert[]>,
) {
  const { t } = useI18nTyped();

  const isFinding = computed(() => isFindingIncident(incident.value?.group_values, triggers.value));
  const facts = computed(() => findingFacts(t, incident.value?.group_values, triggers.value));

  // The AutoObserve list names the incident's member streams, so this Logs tab says what its drawer says.
  const itemQuery = useQuery(() => ({
    ...autoobserveIncidentItemQuery(org.value, incident.value?.id ?? ""),
    enabled: isFinding.value && !!org.value && !!incident.value?.id,
  }));
  const item = computed(() => itemQuery.data.value?.item ?? null);
  const contextFlags = useContextFlags();
  const badge = computed(() => {
    const context =
      isFinding.value && contextFlags.value.context ? issueContextOf(item.value) : null;
    return context && item.value
      ? securityBadge(t, context, issueEndUs(item.value) !== null)
      : null;
  });
  const endedUs = computed(
    () =>
      (item.value ? issueEndUs(item.value) : null) ??
      (incident.value?.status === "resolved" ? (incident.value.resolved_at ?? null) : null),
  );

  // A finding has no alert to correlate from, so its Logs tab opens the stream at the incident window.
  const logsRoute = computed(() => {
    const shown = isFinding.value ? facts.value : null;
    if (!shown) return null;
    const endMs = issueLogsEndMs(endedUs.value, Date.now());
    if (item.value) return findingLogs(item.value, endMs);
    return logsForFinding(
      {
        stream_type: shown.streamType,
        stream_name: shown.streamName,
        signal_at: shown.startedAt ?? incident.value?.first_alert_at ?? 0,
        lead_us: PAGED_LEAD_US,
      },
      endMs * 1000,
    );
  });
  const logStreams = computed(() => {
    if (item.value) return issueLogStreams(item.value);
    return facts.value ? [facts.value.streamName] : [];
  });

  return reactive({
    isFinding,
    facts,
    badge,
    endedUs,
    logsRoute,
    logStreams,
    loading: itemQuery.isLoading,
  });
}

export type IncidentFindingView = ReturnType<typeof useIncidentFinding>;
