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

import { computed, reactive, ref, watch, type Ref } from "vue";
import { useLicenseLock } from "@/composables/useFeatureLock";
import {
  correlatedScope,
  isAlertStream,
  type AlertFiring,
} from "@/plugins/correlation/alertSignal";
import incidentsService, {
  type IncidentAlert,
  type IncidentAlertDefinition,
  type IncidentCorrelatedStreams,
  type IncidentWithAlerts,
} from "@/services/incidents";
import {
  buildChipDimensionsFromFilters,
  chipDimensionGroups,
  type FieldAlias,
} from "@/services/service_streams";
import { useI18nTyped } from "@/types/i18n";
import { apiErrorText } from "@/utils/oncall";
import type { TelemetryState } from "../types";
import {
  carryAlertConditions,
  fallbackCorrelation,
  type BlockedStreams,
} from "./correlationStreams";

const WINDOW_PAD_US = 15 * 60 * 1_000_000;

export interface IncidentCorrelationInput {
  org: Ref<string>;
  incident: Ref<IncidentWithAlerts | null>;
  triggers: Ref<IncidentAlert[]>;
  alerts: Ref<IncidentAlertDefinition[]>;
  semanticGroups: Ref<FieldAlias[]>;
  /** A telemetry tab is open on a loaded incident; the first time loads the streams. */
  wanted: Ref<boolean>;
}

/** The incident's logs, metrics and traces, read once when a telemetry tab first opens. */
export function useIncidentCorrelation({
  org,
  incident,
  triggers,
  alerts,
  semanticGroups,
  wanted,
}: IncidentCorrelationInput) {
  const { t } = useI18nTyped();
  const { locked, lockedReason } = useLicenseLock("correlation");

  const data = ref<IncidentCorrelatedStreams | null>(null);
  const blocked = ref<BlockedStreams>({ logs: [], traces: [] });
  const loading = ref(false);
  const error = ref<string | null>(null);

  /** The incident's window with 15 minutes on each side, so a single firing still has context. */
  const timeRange = computed(() =>
    incident.value
      ? {
          startTime: incident.value.first_alert_at - WINDOW_PAD_US,
          endTime: incident.value.last_alert_at + WINDOW_PAD_US,
        }
      : { startTime: 0, endTime: 0 },
  );

  // An answer for an earlier incident, or for a read that a retry replaced, is dropped.
  let generation = 0;

  const load = async (force = false) => {
    const shown = incident.value;
    if (!shown || locked.value || (!force && data.value)) return;
    const current = ++generation;
    loading.value = true;
    error.value = null;
    try {
      const answer = await incidentsService.getCorrelatedStreams(org.value, shown, t, {
        triggers: triggers.value,
        window: timeRange.value,
      });
      const carried = await carryAlertConditions(answer);
      const found =
        carried.data.correlationData ||
        carried.data.logStreams.length ||
        carried.data.metricStreams?.length ||
        carried.data.traceStreams.length;
      const fallback = found
        ? null
        : await fallbackCorrelation(org.value, shown, alerts.value[0], force);
      if (current !== generation) return;
      data.value = fallback ?? carried.data;
      blocked.value = carried.blocked;
    } catch (cause) {
      if (current !== generation) return;
      console.error("Failed to load correlated streams:", cause);
      error.value = apiErrorText(cause) || t("correlation.failedToLoad");
    } finally {
      if (current === generation) loading.value = false;
    }
  };

  watch(
    () => incident.value?.id,
    () => {
      generation++;
      data.value = null;
      blocked.value = { logs: [], traces: [] };
      error.value = null;
      loading.value = false;
    },
    { flush: "sync" },
  );
  watch(
    wanted,
    (now) => {
      if (now && !data.value && !loading.value && !error.value) void load();
    },
    { immediate: true },
  );

  const hasAnyStreams = computed(() => {
    const streams = data.value;
    if (!streams) return false;
    // A blocked alert stream still shows, as its reason, so the tab isn't an unexplained empty.
    return (
      blocked.value.logs.length +
        blocked.value.traces.length +
        streams.logStreams.length +
        streams.metricStreams.length +
        streams.traceStreams.length >
      0
    );
  });

  const state = computed<TelemetryState>(() => {
    if (locked.value) return "locked";
    if (loading.value) return "loading";
    if (error.value) return "error";
    return hasAnyStreams.value ? "ready" : "empty";
  });

  const answer = computed(() => data.value?.correlationData ?? null);
  // A stream's filters hold the shared scope under real field names; an alert's condition stays on
  // its own stream, else it would narrow every other stream too.
  const scope = computed(() => correlatedScope(data.value?.logStreams ?? []));

  return reactive({
    data,
    blocked,
    state,
    error,
    locked,
    lockedReason,
    hasAnyStreams,
    timeRange,
    semanticGroups,
    refresh: () => load(true),
    // The metrics tab builds its "View by" subjects from the matched set and these chips.
    matchedSetId: computed(() => answer.value?.matched_set_id),
    chipDimensions: computed(() =>
      answer.value ? buildChipDimensionsFromFilters(answer.value, semanticGroups.value) : {},
    ),
    chipGroups: computed(() =>
      answer.value ? chipDimensionGroups(answer.value, semanticGroups.value) : {},
    ),
    alertLogStreams: computed(() => (data.value?.logStreams ?? []).filter(isAlertStream)),
    /** The firings the Metrics tab marks and keeps first when its series cap cuts. */
    alertFirings: computed<AlertFiring[]>(() =>
      triggers.value.map((trigger) => ({
        alert_id: trigger.alert_id,
        fired_at: trigger.alert_fired_at,
        labels: trigger.labels ?? {},
      })),
    ),
    matchedDimensions: computed(() => scope.value ?? data.value?.matchedDimensions ?? {}),
    availableDimensions: computed(() => scope.value ?? {}),
  });
}

export type IncidentCorrelationView = ReturnType<typeof useIncidentCorrelation>;
