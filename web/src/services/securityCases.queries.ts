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

import { keepPreviousData, mutationOptions, queryOptions } from "@tanstack/vue-query";
import { orgKey } from "@/composables/query/keys";
import { LIVE_STALE_TIME, MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";
import securityCases, {
  type BulkCaseUpdate,
  type CaseAssignee,
  type CaseMerge,
  type CaseRef,
  type CaseSearchFilters,
  type CaseSearchParams,
  type CaseHandoff,
  type CaseRow,
  type CaseSettings,
  type QueueView,
  type QueueViewRequest,
  type SecurityTeam,
  type EscalateRequest,
  type PromoteEvent,
  type PromoteEventOptions,
  type SecurityCaseStats,
  type StatsWindow,
  type SuppressFromCase,
  type Suppression,
} from "./securityCases";
import incidents, { type Incident } from "./incidents";
import { incidentKeys } from "./incidents.querykeys";
import { userKeys } from "./users.querykeys";

export const securityCaseKeys = {
  all: (org: string) => orgKey(org, "security", "cases"),
  byAlert: (org: string, alertIds: string[]) =>
    orgKey(org, "security", "cases", "by_alert", [...alertIds].sort().join(",")),
  settings: (org: string) => orgKey(org, "security", "cases", "settings"),
  /** Under the org's users, so adding or changing a member refreshes it too. */
  assignees: (org: string) => [...userKeys.usersAll(org), "security_assignees"] as const,
  open: (org: string) => orgKey(org, "security", "cases", "open"),
  search: (org: string, params: CaseSearchParams) =>
    orgKey(org, "security", "cases", "search", params),
  /** Every case search: the list, its tile counts and the response filter. */
  searches: (org: string) => orgKey(org, "security", "cases", "search"),
  matchIds: (org: string, filters: CaseSearchFilters) =>
    orgKey(org, "security", "cases", "match_ids", filters),
  suppressions: (org: string) => orgKey(org, "security", "suppressions"),
  onEntities: (org: string, values: string[]) =>
    orgKey(org, "security", "cases", "on_entities", [...values].sort().join(",")),
  escalationTargets: (org: string) => orgKey(org, "security", "cases", "escalation_targets"),
  stats: (org: string, window: StatsWindow, detections: boolean) =>
    orgKey(org, "security", "cases", "stats", window, detections),
  /** Every window's stats, the Detections page's 30-day verdicts included. */
  allStats: (org: string) => orgKey(org, "security", "cases", "stats"),
  teams: (org: string) => orgKey(org, "security", "teams"),
  views: (org: string) => orgKey(org, "security", "queue", "views"),
};

/** Most open cases offered per entity when opening a case from an event. */
export const MAX_ENTITY_CASES = 5;

/** Open and investigating cases on any of `values`, so an event can join the case already on it. */
export const entityCasesQuery = (org: string, values: string[]) =>
  queryOptions({
    queryKey: securityCaseKeys.onEntities(org, values),
    queryFn: async (): Promise<CaseRow[]> => {
      const pages = await Promise.all(
        values.map((entity) =>
          securityCases.searchCases(org, {
            entity,
            status: ["open", "acknowledged"],
            limit: MAX_ENTITY_CASES,
          }),
        ),
      );
      const out = new Map<string, CaseRow>();
      for (const page of pages) for (const c of page.data?.incidents ?? []) out.set(c.id, c);
      return [...out.values()].sort((a, b) => b.last_alert_at - a.last_alert_at);
    },
    staleTime: LIVE_STALE_TIME,
  });

/** Most open cases offered when adding evidence; newer ones come first. */
export const MAX_ATTACHABLE_CASES = 100;

/** Unresolved security cases, newest activity first, for "add to case". */
export const openCasesQuery = (org: string) =>
  queryOptions({
    queryKey: securityCaseKeys.open(org),
    queryFn: async (): Promise<Incident[]> => {
      const res = await incidents.list(org, undefined, MAX_ATTACHABLE_CASES, 0, undefined, true);
      return (res.data?.incidents ?? []).filter((c) => c.status !== "resolved");
    },
    staleTime: LIVE_STALE_TIME,
  });

/** Opens a case from an event, or adds the event to `caseId`. */
export const promoteEventMutation = (org: string) =>
  mutationOptions({
    mutationFn: async ({ event, ...options }: { event: PromoteEvent } & PromoteEventOptions) =>
      (await securityCases.promoteEvent(org, event, options)).data,
    meta: { invalidates: [securityCaseKeys.all(org)], silentError: true },
  });

/** The open case each detection fires into; detections without one are absent. */
export const caseLookupQuery = (org: string, alertIds: string[]) =>
  queryOptions({
    queryKey: securityCaseKeys.byAlert(org, alertIds),
    queryFn: async (): Promise<Record<string, CaseRef>> =>
      alertIds.length ? ((await securityCases.lookup(org, alertIds)).data?.cases ?? {}) : {},
    staleTime: LIVE_STALE_TIME,
  });

/** How long a quiet case stays open and how firings group into cases. */
export const caseSettingsQuery = (org: string) =>
  queryOptions({
    queryKey: securityCaseKeys.settings(org),
    queryFn: async (): Promise<CaseSettings> => (await securityCases.getSettings(org)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

/** MTTA, MTTR and the backlog over `window`; with `detections`, each detection's verdicts too. */
export const caseStatsQuery = (org: string, window: StatsWindow, detections = false) =>
  queryOptions({
    queryKey: securityCaseKeys.stats(org, window, detections),
    queryFn: async (): Promise<SecurityCaseStats> =>
      (await securityCases.stats(org, window, detections)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

/** Everyone a case can go to; the org users list shows a Security role only themselves. */
export const caseAssigneesQuery = (org: string) =>
  queryOptions({
    queryKey: securityCaseKeys.assignees(org),
    queryFn: async (): Promise<CaseAssignee[]> => (await securityCases.listAssignees(org)).data,
    staleTime: MEDIUM_STALE_TIME,
  });

/** The dialog shows the server's refusal itself, so the default error toast stays quiet. */
export const saveCaseSettingsMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (settings: CaseSettings) =>
      (await securityCases.updateSettings(org, settings)).data,
    meta: { invalidates: [securityCaseKeys.settings(org)], silentError: true },
  });

/** One page of the case queue, filtered on the server; the previous page stays shown while the next loads. */
export const caseSearchQuery = (org: string, params: CaseSearchParams) =>
  queryOptions({
    queryKey: securityCaseKeys.search(org, params),
    queryFn: async () => (await securityCases.searchCases(org, params)).data,
    staleTime: LIVE_STALE_TIME,
    placeholderData: keepPreviousData,
  });

/** Every case id matching the filters, for "select all matching". */
export const caseMatchIdsQuery = (org: string, filters: CaseSearchFilters) =>
  queryOptions({
    queryKey: securityCaseKeys.matchIds(org, filters),
    queryFn: async () => {
      const res = await securityCases.searchCases(org, { ...filters, limit: 1, select_all: true });
      return { ids: res.data?.ids ?? [], capped: !!res.data?.capped };
    },
    staleTime: 0,
  });

/** The page summarises per-case failures itself, so the default error toast stays quiet. */
export const bulkUpdateCasesMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (body: BulkCaseUpdate) => (await securityCases.bulkUpdate(org, body)).data,
    meta: { invalidates: [securityCaseKeys.all(org)], silentError: true },
  });

export const mergeCasesMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (body: CaseMerge) => (await securityCases.mergeCases(org, body)).data,
    meta: { invalidates: [securityCaseKeys.all(org)], silentError: true },
  });

/** Closing the case is optional, so the case list refetches too. */
export const suppressFromCaseMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (body: SuppressFromCase) => (await securityCases.suppress(org, body)).data,
    meta: {
      invalidates: [securityCaseKeys.suppressions(org), securityCaseKeys.all(org)],
      silentError: true,
    },
  });

/** Active suppressions; the server drops expired ones. */
export const suppressionsQuery = (org: string) =>
  queryOptions({
    queryKey: securityCaseKeys.suppressions(org),
    queryFn: async (): Promise<Suppression[]> =>
      (await securityCases.listSuppressions(org)).data?.suppressions ?? [],
    staleTime: LIVE_STALE_TIME,
  });

export const endSuppressionMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (id: string) => {
      await securityCases.deleteSuppression(org, id);
    },
    meta: { invalidates: [securityCaseKeys.suppressions(org)], silentError: true },
  });

/** Page size for each status the escalate dialog lists. */
export const ESCALATION_TARGETS_PAGE = 100;
/** Statuses an incident can be linked in; the list API filters one status per request. */
const LINKABLE_STATUSES = ["open", "acknowledged"] as const;

async function incidentsWithStatus(org: string, status: string): Promise<Incident[]> {
  const found: Incident[] = [];
  for (;;) {
    const res = await incidents.list(org, status, ESCALATION_TARGETS_PAGE, found.length);
    const page = res.data?.incidents ?? [];
    found.push(...page);
    if (page.length < ESCALATION_TARGETS_PAGE || found.length >= (res.data?.total ?? 0)) {
      return found;
    }
  }
}

/** Every open or acknowledged observability incident, latest alert first; the list API never returns cases. */
export const escalationTargetsQuery = (org: string) =>
  queryOptions({
    queryKey: securityCaseKeys.escalationTargets(org),
    queryFn: async (): Promise<Incident[]> => {
      const lists = await Promise.all(LINKABLE_STATUSES.map((s) => incidentsWithStatus(org, s)));
      return lists.flat().sort((a, b) => b.last_alert_at - a.last_alert_at);
    },
    staleTime: LIVE_STALE_TIME,
  });

/** The dialog shows the server's refusal itself, so the default error toast stays quiet. */
export const escalateCaseMutation = (org: string) =>
  mutationOptions({
    mutationFn: async ({ caseId, body }: { caseId: string; body: EscalateRequest }) =>
      (await securityCases.escalate(org, caseId, body)).data,
    meta: { invalidates: [securityCaseKeys.all(org), incidentKeys.all(org)], silentError: true },
  });

/** The org's Security teams, for the team filter, the handoff and their editor. */
export const securityTeamsQuery = (org: string) =>
  queryOptions({
    queryKey: securityCaseKeys.teams(org),
    queryFn: async (): Promise<SecurityTeam[]> =>
      (await securityCases.listTeams(org)).data?.teams ?? [],
    staleTime: MEDIUM_STALE_TIME,
  });

/** The dialog shows the server's refusal itself, so the default error toast stays quiet. */
export const saveSecurityTeamsMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (teams: SecurityTeam[]) =>
      (await securityCases.updateTeams(org, teams)).data?.teams ?? [],
    meta: { invalidates: [securityCaseKeys.teams(org)], silentError: true },
  });

/** Built-in views first, then the caller's own, then the ones others share. */
export const queueViewsQuery = (org: string) =>
  queryOptions({
    queryKey: securityCaseKeys.views(org),
    queryFn: async (): Promise<QueueView[]> =>
      (await securityCases.listViews(org)).data?.views ?? [],
    staleTime: MEDIUM_STALE_TIME,
  });

export const saveQueueViewMutation = (org: string) =>
  mutationOptions({
    mutationFn: async ({ id, body }: { id?: string; body: QueueViewRequest }) =>
      (id
        ? await securityCases.updateView(org, id, body)
        : await securityCases.createView(org, body)
      ).data,
    meta: { invalidates: [securityCaseKeys.views(org)], silentError: true },
  });

export const deleteQueueViewMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (id: string) => {
      await securityCases.deleteView(org, id);
    },
    meta: { invalidates: [securityCaseKeys.views(org)], silentError: true },
  });

/** The dialog shows the server's refusal itself, so the default error toast stays quiet. */
export const handoffCaseMutation = (org: string) =>
  mutationOptions({
    mutationFn: async ({ caseId, body }: { caseId: string; body: CaseHandoff }) =>
      (await securityCases.handoff(org, caseId, body)).data,
    meta: { invalidates: [securityCaseKeys.all(org), incidentKeys.all(org)], silentError: true },
  });
