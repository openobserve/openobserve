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

import { computed, reactive, shallowRef, watch } from "vue";
import { useQueries, useQuery } from "@tanstack/vue-query";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import { loadSecurityMessages } from "@/locales";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import { incidentEventsQuery } from "@/services/incidents.queries";
import { responseQuery } from "@/services/oncall.queries";
import { useI18nTyped } from "@/types/i18n";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import type { IncidentOnCallView } from "../composables/useIncidentOnCall";
import { byTime, hasCaseEvents, incidentActivity, personOf } from "./incidentActivity";
import { onCallActivity, type PageRecord } from "./oncallActivity";

export interface IncidentActivitySource {
  orgId: string;
  incident: IncidentWithAlerts;
  triggers: IncidentAlert[];
  live: IncidentLiveView;
  /** Absent until the page passes it: nothing is then said about pages. */
  onCall?: IncidentOnCallView;
  /** Goes up when something happened that the events should show. */
  refreshTrigger?: number;
}

/** The incident's own events, its firings and its on-call pages as one list, oldest first. */
export function useIncidentActivity(props: IncidentActivitySource) {
  const { t, locale } = useI18nTyped();
  const { nameOf } = useOrgUserNames();

  const events = useQuery(() =>
    Object.assign(incidentEventsQuery(props.orgId, props.incident.id), {
      enabled: !!props.orgId && !!props.incident.id,
    }),
  );
  const pageIds = computed(() =>
    props.onCall?.status === "ready" ? props.onCall.responses.map(({ id }) => id) : [],
  );
  const pageAnswers = useQueries({
    queries: () => pageIds.value.map((id) => responseQuery(props.orgId, id)),
  });

  const pages = computed(() =>
    pageAnswers.value.flatMap((answer): PageRecord[] => (answer.data ? [answer.data] : [])),
  );
  const fromPages = computed(() => {
    const { onCall } = props;
    if (!onCall || !pages.value.length) return [];
    const acknowledged = (events.data.value ?? []).flatMap((event) => {
      const by = event.type === "Acknowledged" ? personOf(event) : undefined;
      return by ? [{ by, at: event.timestamp }] : [];
    });
    return onCallActivity({
      t,
      pages: pages.value,
      teamNameFor: onCall.teamNameFor,
      nameOf,
      acknowledged,
    });
  });
  const caseWords = shallowRef(false);
  watch(
    () => hasCaseEvents(events.data.value ?? []),
    async (needed) => {
      if (!needed || caseWords.value) return;
      // Without them the lines keep the event's own name.
      caseWords.value = await loadSecurityMessages().then(
        () => true,
        () => false,
      );
    },
    { immediate: true },
  );
  const ofIncident = computed(() =>
    events.data.value === undefined
      ? []
      : incidentActivity({
          t,
          incident: props.incident,
          events: events.data.value,
          triggers: props.triggers,
          nameOf,
          momentOf: props.live.momentOf,
          caseLocale: caseWords.value ? String(locale.value) : undefined,
        }),
  );
  const entries = computed(() =>
    fromPages.value.length ? byTime([...ofIncident.value, ...fromPages.value]) : ofIncident.value,
  );

  const loading = computed(() => events.isPending.value);
  // A failed refresh keeps the list that is already there.
  const failed = computed(() => events.isError.value && events.data.value === undefined);
  const onCallFailed = computed(
    () =>
      props.onCall?.status === "failed" ||
      pageAnswers.value.some((answer) => answer.isError && !answer.data),
  );

  const refetch = () => events.refetch();
  const refetchOnCall = async () => {
    if (props.onCall?.status === "failed") return props.onCall.reload();
    await Promise.all(
      pageAnswers.value.filter((answer) => answer.isError).map((answer) => answer.refetch()),
    );
  };
  watch(
    () => props.refreshTrigger,
    () => {
      void refetch();
      for (const answer of pageAnswers.value) void answer.refetch();
    },
  );

  return reactive({ entries, loading, failed, onCallFailed, refetch, refetchOnCall });
}
