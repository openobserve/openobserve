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

import { computed, ref, shallowRef, watch, type Ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import type { Incident } from "@/services/incidents";
import type { RecurringIncidentGroup } from "@/services/incidentInsights";
import { incidentListQuery } from "@/services/incidents.queries";
import { recurringIncidentsQuery } from "@/services/incidentInsights.queries";
import { forbiddenState } from "@/utils/featureGate";
import { isLiveRca } from "@/utils/incidents/rcaCell";
import {
  hasFilters,
  legacyListState,
  listRequest,
  recurringRequest,
  type IncidentListState,
} from "./incidentListState";

/** Re-fetch period while a live analysis is on the current page. */
export const LIVE_POLL_MS = 30_000;

/** One table row; the recurring fields are set in the Recurring view only. */
export interface IncidentRow extends Incident {
  recurring?: Pick<RecurringIncidentGroup, "count" | "opening_alert_id" | "last_cause">;
}

const httpStatusOf = (error: unknown): number | undefined => {
  const { status, response } = (error ?? {}) as {
    status?: number;
    response?: { status?: number };
  };
  return response?.status ?? status;
};

interface ListInputs {
  org: Ref<string>;
  state: Ref<IncidentListState>;
  page: Ref<number>;
  pageSize: Ref<number>;
  setPage: (page: number) => void;
}

/** One page of incidents from the server, for the filters on screen. */
export function useIncidentListData({ org, state, page, pageSize, setPage }: ListInputs) {
  // An older server ignores the filters in silence, so its answers must not look filtered.
  const support = ref<"unknown" | "yes" | "no">("unknown");
  const unsupported = computed(() => support.value === "no");
  const shown = computed(() => (unsupported.value ? legacyListState(state.value) : state.value));
  const isRecurring = computed(() => shown.value.view === "recurring");
  const pageWindow = computed(() => ({ page: page.value, pageSize: pageSize.value }));

  // Set from the rows below; the query getters read it, so a change restarts or stops the timer.
  const pollLive = ref(false);
  const options = (enabled: boolean) => ({
    enabled: enabled && !!org.value,
    refetchInterval: pollLive.value ? LIVE_POLL_MS : (false as const),
    // Hundreds of read-only rows, replaced as a whole.
    shallow: true,
  });

  const list = useQuery(() => ({
    ...incidentListQuery(org.value, listRequest(shown.value, pageWindow.value, unsupported.value)),
    ...options(!isRecurring.value),
    placeholderData: <T>(previous: T) => previous,
  }));
  const recurring = useQuery(() => ({
    ...recurringIncidentsQuery(org.value, recurringRequest(shown.value, pageWindow.value)),
    ...options(isRecurring.value),
    placeholderData: <T>(previous: T) => previous,
  }));
  const current = computed(() => (isRecurring.value ? recurring : list));

  // The last answer for these exact filters, or null while the shown one belongs to older filters.
  const settledList = computed(() =>
    list.isPlaceholderData.value ? null : (list.data.value ?? null),
  );
  const settledRecurring = computed(() =>
    recurring.isPlaceholderData.value ? null : (recurring.data.value ?? null),
  );
  watch(
    [settledList, recurring.error],
    ([answer, recurringError]) => {
      if (!isRecurring.value && answer) support.value = answer.severity_counts ? "yes" : "no";
      // Only the list can prove a server is new, so a 404 counts while nothing has proved it yet.
      if (isRecurring.value && support.value === "unknown" && httpStatusOf(recurringError) === 404)
        support.value = "no";
    },
    { immediate: true },
  );

  const rows = computed<IncidentRow[]>(() =>
    isRecurring.value
      ? (recurring.data.value?.groups ?? []).map(({ incident, ...group }) => ({
          ...incident,
          recurring: group,
        }))
      : (list.data.value?.incidents ?? []),
  );
  const total = computed(() => current.value.data.value?.total ?? 0);
  const isStale = computed(() => current.value.isPlaceholderData.value);
  const loading = computed(() => current.value.isPending.value || isStale.value);
  const fetching = computed(() => current.value.isFetching.value);
  // Other filters start without a time; keeping the last one stops the refresh button from shrinking.
  const lastUpdatedAt = computed<number>(
    (shownAt) => current.value.dataUpdatedAt.value || (loading.value ? (shownAt ?? 0) : 0),
  );

  const forbidden = computed(
    () =>
      forbiddenState(current.value.error.value) || httpStatusOf(current.value.error.value) === 403,
  );
  /** Nothing to show and the read failed; a failed refresh keeps its rows. */
  const failed = computed(
    () => !!current.value.error.value && !forbidden.value && !current.value.data.value,
  );

  watch(
    () => rows.value.some((row) => isLiveRca(row.rca)),
    (live) => (pollLive.value = live),
    { immediate: true },
  );

  // Rows can leave under the current page; a page past the end moves to the last one.
  watch([rows, total, loading], () => {
    if (loading.value || !current.value.data.value || rows.value.length || page.value === 1) return;
    const last = Math.max(1, Math.ceil(total.value / pageSize.value));
    if (page.value !== last) setPage(Math.min(last, page.value - 1));
  });

  const severityCounts = shallowRef<Partial<Record<Incident["severity"], number>> | null>(null);
  watch(
    () => (isRecurring.value ? settledRecurring.value : settledList.value),
    (answer) => {
      if (answer) severityCounts.value = answer.severity_counts ?? null;
    },
    { immediate: true },
  );

  // "No incidents yet" needs to know the other views are empty too.
  const plainView = computed(
    () => shown.value.view !== "all" && !hasFilters(shown.value) && !shown.value.q.trim(),
  );
  const elsewhere = useQuery(() => ({
    ...incidentListQuery(org.value, { limit: 1, offset: 0 }),
    enabled: !!org.value && plainView.value && !loading.value && !failed.value && total.value === 0,
  }));
  const hasOtherIncidents = computed(() => (elsewhere.data.value?.total ?? 0) > 0);

  const refetch = () => current.value.refetch();

  return {
    shown,
    isRecurring,
    unsupported,
    rows,
    total,
    loading,
    fetching,
    lastUpdatedAt,
    forbidden,
    failed,
    error: computed(() => current.value.error.value),
    severityCounts,
    /** False once a server answered Recurring without counts, as it ignores the order too. */
    sortable: computed(
      () =>
        !isRecurring.value || !settledRecurring.value || !!settledRecurring.value.severity_counts,
    ),
    labelsCut: computed(() => !!current.value.data.value?.labels_cut),
    hasOtherIncidents,
    /** Another view shows other rows, so the table must not keep the old ones on screen. */
    resetKey: computed(() => `${org.value}:${shown.value.view}`),
    refetch,
  };
}
