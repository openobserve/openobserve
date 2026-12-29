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
import { useStore } from "vuex";
import { useNowMicros } from "@/composables/downtimes/useNowMicros";
import { getIntlLocale } from "@/locales";
import { firingAlertsQuery } from "@/services/alerts.queries";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { FIRING_CLOCK_MS } from "@/utils/alerts/firingAlerts";
import { incidentMoment, incidentSpan, incidentUntil } from "@/utils/incidents/incidentOverview";
import {
  incidentLiveSummary,
  incidentLiveWords,
  incidentZone,
  liveRowsOf,
  maxOf,
  unfoldDuration,
} from "@/utils/incidents/incidentUnfold";

/** What the incident's alerts do right now, and the page's clock. */
export function useIncidentLive(
  org: Ref<string>,
  incident: Ref<IncidentWithAlerts | null>,
  triggers: Ref<IncidentAlert[]>,
) {
  const { t } = useI18nTyped();
  const store = useStore();
  const now = useNowMicros();

  const alertRows = useQuery(() =>
    Object.assign(firingAlertsQuery(org.value), {
      enabled: !!org.value && !!incident.value,
      refetchInterval: incident.value?.status !== "resolved" ? FIRING_CLOCK_MS : false,
    }),
  );
  const rows = computed(() => liveRowsOf(alertRows.data.value));

  const alertsNow = computed(() => {
    if (!incident.value || alertRows.data.value === undefined) return null;
    const ids = [...new Set(triggers.value.map((trigger) => trigger.alert_id))];
    const fired = triggers.value.map((trigger) => trigger.alert_fired_at);
    return incidentLiveSummary(ids, rows.value, now.value, fired.length ? maxOf(fired) : undefined);
  });

  // A resolved incident needs no live state; an open one says it in the same words as the facts row.
  const chip = computed(() => {
    if (
      !incident.value ||
      incident.value.status === "resolved" ||
      (alertRows.isError.value && alertRows.data.value === undefined)
    )
      return null;
    if (alertRows.isPending.value) return "loading" as const;
    const live = alertsNow.value;
    const words = live && incidentLiveWords(t, live, getIntlLocale());
    if (!live || !words) return null;
    const tooltip =
      live.lastFiring === undefined
        ? undefined
        : t("alerts.incidents.liveLastFired", {
            duration: unfoldDuration(t, now.value - live.lastFiring),
          });
    return { ...words, tooltip };
  });

  const zone = computed(() => incidentZone(store.state.timezone));
  const momentOf = (us: number) => incidentMoment(t, zone.value, us, now.value);
  const untilOf = (us: number) => incidentUntil(t, zone.value, us, now.value);
  const spanOf = (fromUs: number, toUs: number) =>
    String(incidentSpan(t, zone.value, fromUs, toUs, now.value));

  return reactive({ now, zone, rows, alertsNow, chip, momentOf, untilOf, spanOf });
}

export type IncidentLiveView = ReturnType<typeof useIncidentLive>;
