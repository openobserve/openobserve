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

import { mutationOptions, queryOptions } from "@tanstack/vue-query";
import autoresolve, {
  type AutoResolveCorrectionList,
  type AutoResolveIncident,
  type AutoResolveLinkKind,
  type AutoResolveReplanInput,
  type AutoResolveRun,
  type AutoResolveSaved,
  type AutoResolveSavedEdit,
  type AutoResolveSavedInput,
  type AutoResolveStartInput,
  type AutoResolveRunList,
  type AutoResolveRunQuery,
  type AutoResolveSummary,
} from "./autoresolve";
import { autoresolveKeys } from "./autoresolve.querykeys";
import { securityCaseKeys } from "./securityCases.queries";
import { LIVE_STALE_TIME, NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import { queryClient, quantizeRange, stableFilters } from "@/composables/query/queryClient";

export const autoresolveSummaryQuery = (org: string) =>
  queryOptions({
    queryKey: autoresolveKeys.summary(org),
    queryFn: async (): Promise<AutoResolveSummary> => (await autoresolve.getSummary(org)).data,
    staleTime: LIVE_STALE_TIME,
  });

// The key rounds the window so a range built from Date.now() still hits. An open-ended
// window also sends its rounded start, so the cached rows match the key that holds them.
export const autoresolveRunsQuery = (org: string, query: AutoResolveRunQuery) => {
  const { from_us, to_us, ...rest } = query;
  const openStart =
    from_us !== undefined && to_us === undefined ? quantizeRange(from_us, from_us).start : from_us;
  const window =
    from_us !== undefined && to_us !== undefined
      ? quantizeRange(from_us, to_us)
      : { start: openStart, end: to_us };
  const request = to_us === undefined ? { ...query, from_us: openStart } : query;
  return queryOptions({
    queryKey: autoresolveKeys.runs(org, stableFilters({ ...rest, ...window })),
    queryFn: async (): Promise<AutoResolveRunList> => {
      const data = (await autoresolve.listRuns(org, request)).data;
      return { runs: data?.runs ?? [], total: data?.total ?? 0 };
    },
    staleTime: LIVE_STALE_TIME,
  });
};

/** One read of a run, for pages that only prefill from it; the run page streams instead. */
export const autoresolveRunDetailQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: autoresolveKeys.run(org, id),
    queryFn: async (): Promise<AutoResolveRun> => (await autoresolve.getRun(org, id)).data,
    staleTime: NORMAL_STALE_TIME,
  });

export const autoresolveCorrectionsQuery = (org: string, autoresolveId: string) =>
  queryOptions({
    queryKey: autoresolveKeys.corrections(org, autoresolveId),
    queryFn: async (): Promise<AutoResolveCorrectionList> => {
      const data = (await autoresolve.listCorrections(org, autoresolveId)).data;
      return {
        corrections: data?.corrections ?? [],
        total: data?.total ?? 0,
        can_remove: data?.can_remove === true,
      };
    },
    staleTime: NORMAL_STALE_TIME,
  });

/** With `alertId`, only the saved AutoResolves that start from that alert. */
export const autoresolveSavedListQuery = (org: string, alertId?: string) =>
  queryOptions({
    queryKey: alertId ? autoresolveKeys.savedForAlert(org, alertId) : autoresolveKeys.saved(org),
    queryFn: async (): Promise<AutoResolveSaved[]> =>
      (await autoresolve.listSaved(org, alertId ? { alertId } : undefined)).data?.autoresolve ?? [],
    staleTime: NORMAL_STALE_TIME,
  });

/** Every saved AutoResolve, for a page that draws nothing when AutoResolve refuses the call. */
export const autoresolveSavedQuietListQuery = (org: string) =>
  queryOptions({
    queryKey: autoresolveKeys.saved(org),
    queryFn: async (): Promise<AutoResolveSaved[]> =>
      (await autoresolve.listSaved(org, undefined, true)).data?.autoresolve ?? [],
    staleTime: NORMAL_STALE_TIME,
  });

export const autoresolveSavedQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: autoresolveKeys.savedOne(org, id),
    queryFn: async (): Promise<AutoResolveSaved> => (await autoresolve.getSaved(org, id)).data,
    staleTime: NORMAL_STALE_TIME,
  });

// A live run's state moves on its own, so it is read again until the run ends.
export const autoresolveIncidentQuery = (org: string, incidentId: string) =>
  queryOptions({
    queryKey: autoresolveKeys.incident(org, incidentId),
    queryFn: async (): Promise<AutoResolveIncident> => {
      const data = (await autoresolve.getIncident(org, incidentId)).data;
      return {
        incident_id: data?.incident_id ?? incidentId,
        run: data?.run ?? null,
        related: data?.related ?? [],
        suggested_goal: data?.suggested_goal ?? null,
        home_incident_id: data?.home_incident_id ?? null,
        runs: data?.runs ?? [],
        entities: data?.entities ?? [],
        linked_cases: data?.linked_cases ?? [],
        standing: data?.standing ?? [],
      };
    },
    staleTime: LIVE_STALE_TIME,
    refetchInterval: (query) => {
      const data = query.state.data;
      const live = (runs?: { live: boolean }[]) => !!runs?.some((r) => r.live);
      return data?.run?.live || live(data?.runs) || data?.linked_cases.some((c) => live(c.runs))
        ? 15_000
        : false;
    },
  });

export const startAutoResolveRunMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (body: AutoResolveStartInput) => (await autoresolve.startRun(org, body)).data,
    meta: { invalidates: [autoresolveKeys.all(org)], silentError: true },
  });

export const approveAutoResolveRunMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (v: {
      id: string;
      optionId: string;
      fingerprint: string;
      keepBlocking?: boolean;
    }) => (await autoresolve.approveRun(org, v.id, v.optionId, v.fingerprint, v.keepBlocking)).data,
    // A decided run leaves the case list's "Needs approval" count and line too.
    meta: {
      invalidates: [autoresolveKeys.all(org), securityCaseKeys.searches(org)],
      silentError: true,
    },
  });

export const unblockAutoResolveRunMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (v: { id: string; value: string; reason: string }) =>
      (await autoresolve.unblockRun(org, v.id, v.value, v.reason)).data,
    meta: { invalidates: [autoresolveKeys.all(org)], silentError: true },
  });

export const stopAutoResolveStandingMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (autoresolveId: string) =>
      (await autoresolve.stopStanding(org, autoresolveId)).data,
    meta: { invalidates: [autoresolveKeys.all(org)], silentError: true },
  });

export const declineAutoResolveRunMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (v: { id: string; fingerprint: string | null; reason?: string }) =>
      (await autoresolve.declineRun(org, v.id, v.fingerprint, v.reason)).data,
    meta: {
      invalidates: [autoresolveKeys.all(org), securityCaseKeys.searches(org)],
      silentError: true,
    },
  });

export const replanAutoResolveRunMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (v: { id: string; body: AutoResolveReplanInput }) =>
      (await autoresolve.replanRun(org, v.id, v.body)).data,
    meta: { invalidates: [autoresolveKeys.all(org)], silentError: true },
  });

export const postAutoResolveVerdictMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (id: string) => (await autoresolve.postVerdict(org, id)).data,
    meta: { invalidates: [autoresolveKeys.all(org)], silentError: true },
  });

export const addAutoResolveConnectionMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (v: { id: string; connectionId: string }) =>
      (await autoresolve.addConnection(org, v.id, v.connectionId)).data,
    meta: { invalidates: [autoresolveKeys.all(org)], silentError: true },
  });

export const removeAutoResolveCorrectionMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (v: { autoresolveId: string; correctionId: string }) =>
      (await autoresolve.removeCorrection(org, v.autoresolveId, v.correctionId)).data,
    meta: { invalidates: [autoresolveKeys.all(org)], silentError: true },
  });

export const createAutoResolveSavedMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (body: AutoResolveSavedInput) =>
      (await autoresolve.createSaved(org, body)).data,
    meta: { invalidates: [autoresolveKeys.all(org)], silentError: true },
  });

export const updateAutoResolveSavedMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (v: { id: string; body: AutoResolveSavedEdit }) =>
      (await autoresolve.updateSaved(org, v.id, v.body)).data,
    meta: { invalidates: [autoresolveKeys.all(org)], awaitInvalidation: true, silentError: true },
  });

export const deleteAutoResolveSavedMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (id: string) => (await autoresolve.deleteSaved(org, id)).data,
    meta: {
      invalidates: [autoresolveKeys.all(org)],
      removes: [autoresolveKeys.saved(org)],
      silentError: true,
    },
  });

// A link route answers with the view, so its page and each alert's rows show the change before
// the refetch lands: a switch that reads a stale list swings back until then.
// The answer has no approvers, so the cached ones stay.
const keepSavedView = (org: string, view: AutoResolveSaved): AutoResolveSaved => {
  queryClient.setQueryData<AutoResolveSaved>(autoresolveKeys.savedOne(org, view.id), (cached) =>
    cached ? { ...cached, ...view } : undefined,
  );
  const lists = queryClient.getQueriesData<AutoResolveSaved[]>({
    queryKey: autoresolveKeys.savedForAlerts(org),
  });
  for (const [key, list] of lists) {
    if (!list?.some((saved) => saved.id === view.id)) continue;
    const alertId = key[key.length - 1];
    // An alert the view no longer links to drops it from its rows.
    const linked = view.triggers.some((link) => link.alert_id === alertId);
    queryClient.setQueryData<AutoResolveSaved[]>(
      key,
      list.flatMap((saved) =>
        saved.id !== view.id ? [saved] : linked ? [{ ...saved, ...view }] : [],
      ),
    );
  }
  return view;
};

export const addAutoResolveSavedTriggerMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (v: { id: string; alertId: string; kind: AutoResolveLinkKind }) =>
      keepSavedView(
        org,
        (await autoresolve.addSavedTrigger(org, v.id, { alert_id: v.alertId, kind: v.kind })).data,
      ),
    meta: { invalidates: [autoresolveKeys.all(org)], silentError: true },
  });

export const setAutoResolveSavedTriggerEnabledMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (v: { id: string; triggerId: string; enabled: boolean }) =>
      keepSavedView(
        org,
        (await autoresolve.setSavedTriggerEnabled(org, v.id, v.triggerId, v.enabled)).data,
      ),
    meta: { invalidates: [autoresolveKeys.all(org)], silentError: true },
  });

export const removeAutoResolveSavedTriggerMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (v: { id: string; triggerId: string }) =>
      keepSavedView(org, (await autoresolve.removeSavedTrigger(org, v.id, v.triggerId)).data),
    meta: { invalidates: [autoresolveKeys.all(org)], silentError: true },
  });

/** With `incidentId` every run it starts is that incident's run. */
export const runAutoResolveSavedMutation = (org: string, incidentId?: string) =>
  mutationOptions({
    mutationFn: async (id: string) => (await autoresolve.runSaved(org, id, incidentId)).data,
    meta: { invalidates: [autoresolveKeys.all(org)], silentError: true },
  });
