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
import incidents, {
  type Incident,
  type IncidentBrief,
  type AddContextRequest,
  type BulkArchiveResult,
  type DeclareRequest,
  type IncidentEvent,
  type IncidentInsightsParams,
  type IncidentListParams,
  type IncidentRecoveryChecks,
  type IncidentUpdate,
  type IncidentWithAlerts,
  type ProblemAckRequest,
  type StatusUpdateAudience,
  type MergeIncidentRequest,
  type SplitIncidentRequest,
} from "./incidents";
import type {
  AcceptActionItem,
  ActionItemListParams,
  ApproveReview,
  CreateActionItem,
  LinkTracker,
  PatchActionItem,
  PutReview,
  ReviewListParams,
} from "@/ts/interfaces/incidentReview";
import type { AckAlertResponse, UnackAlertResponse } from "@/ts/interfaces/alert";
import { incidentKeys } from "./incidents.querykeys";
import { oneAckScopes } from "./alerts.querykeys";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import { isAxiosError, type AxiosResponse } from "axios";
import analytics from "./product_analytics";

const pendingRestores = new WeakMap<object, { archivedAt: number; incident: Incident }>();

export const incidentsQuery = (org: string, status: string, limit: number, offset: number) =>
  queryOptions({
    queryKey: incidentKeys.list(org, status, limit, offset),
    queryFn: async () => (await incidents.list(org, status, limit, offset)).data,
    staleTime: LIVE_STALE_TIME,
  });

export const incidentListQuery = (org: string, params: IncidentListParams) =>
  queryOptions({
    queryKey: incidentKeys.page(org, params),
    queryFn: async () => (await incidents.listPage(org, params)).data,
    staleTime: LIVE_STALE_TIME,
  });

export const incidentReviewQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: incidentKeys.review(org, id),
    queryFn: async ({ signal }) => {
      try {
        return (await incidents.getReview(org, id, signal)).data;
      } catch (error) {
        if (isAxiosError(error) && error.response?.status === 404) return null;
        throw error;
      }
    },
    staleTime: LIVE_STALE_TIME,
  });

export const reviewListQuery = (org: string, params: ReviewListParams) =>
  queryOptions({
    queryKey: incidentKeys.reviewList(org, params),
    queryFn: async ({ signal }) => (await incidents.listReviews(org, params, signal)).data,
    staleTime: LIVE_STALE_TIME,
  });

export const actionItemListQuery = (org: string, params: ActionItemListParams) =>
  queryOptions({
    queryKey: incidentKeys.actionItemList(org, params),
    queryFn: async ({ signal }) => (await incidents.listActionItems(org, params, signal)).data,
    staleTime: LIVE_STALE_TIME,
  });

export const draftStatusUpdateQuery = (org: string, id: string, audience: StatusUpdateAudience) =>
  queryOptions({
    queryKey: [...incidentKeys.detail(org, id), "status-update-draft", audience],
    queryFn: async ({ signal }) =>
      (await incidents.draftStatusUpdate(org, id, { audience }, signal)).data,
    gcTime: 0,
    retry: false,
  });

export const sendStatusUpdateMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: async (body: { audience: StatusUpdateAudience; text: string }) =>
      (await incidents.sendStatusUpdate(org, id, body)).data,
    meta: {
      invalidates: [incidentKeys.brief(org, id), incidentKeys.events(org, id)],
      silentError: true,
    },
  });

export const incidentActionItemsQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: incidentKeys.actionItems(org, id),
    queryFn: async ({ signal }) => (await incidents.listIncidentActionItems(org, id, signal)).data,
    staleTime: LIVE_STALE_TIME,
  });

const reviewWriteMeta = (org: string, id: string) => ({
  invalidates: [
    incidentKeys.review(org, id),
    incidentKeys.reviewLists(org),
    incidentKeys.events(org, id),
  ],
  silentError: true,
});

export const putReviewMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: async (body: PutReview) => (await incidents.putReview(org, id, body)).data,
    meta: reviewWriteMeta(org, id),
  });

export const redraftReviewMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: async (sections?: string[]) =>
      (await incidents.redraftReview(org, id, sections)).data,
    meta: reviewWriteMeta(org, id),
  });

export const submitReviewMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: async (recipients: string[]) =>
      (await incidents.submitReview(org, id, recipients)).data,
    meta: reviewWriteMeta(org, id),
  });

export const approveReviewMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: async (body: ApproveReview) => (await incidents.approveReview(org, id, body)).data,
    meta: reviewWriteMeta(org, id),
  });

export const skipReviewMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: async (reason: string) => (await incidents.skipReview(org, id, reason)).data,
    meta: reviewWriteMeta(org, id),
  });

export const retryDeliveryMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: async (key: string) => (await incidents.retryDelivery(org, id, key)).data,
    meta: { invalidates: [incidentKeys.review(org, id)], silentError: true },
  });

const actionItemWriteMeta = (org: string, id?: string) => ({
  invalidates: [
    incidentKeys.actionItemLists(org),
    ...(id ? [incidentKeys.actionItems(org, id), incidentKeys.events(org, id)] : []),
  ],
  awaitInvalidation: true,
  silentError: true,
});

export const createActionItemMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: async (body: CreateActionItem) =>
      (await incidents.createActionItem(org, id, body)).data,
    meta: actionItemWriteMeta(org, id),
  });

export const acceptActionItemMutation = (org: string, id?: string) =>
  mutationOptions({
    mutationFn: async ({ itemId, body }: { itemId: string; body: AcceptActionItem }) =>
      (await incidents.acceptActionItem(org, itemId, body)).data,
    onSuccess: async (item, _variables, _result, { client }) => {
      if (id) return;
      await Promise.all([
        client.invalidateQueries({ queryKey: incidentKeys.actionItems(org, item.incident_id) }),
        client.invalidateQueries({ queryKey: incidentKeys.events(org, item.incident_id) }),
      ]);
    },
    meta: actionItemWriteMeta(org, id),
  });

export const patchActionItemMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: async ({ itemId, body }: { itemId: string; body: PatchActionItem }) =>
      (await incidents.patchActionItem(org, itemId, body)).data,
    meta: actionItemWriteMeta(org, id),
  });

export const deleteActionItemMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: ({ itemId, expectedUpdatedAt }: { itemId: string; expectedUpdatedAt?: number }) =>
      incidents.deleteActionItem(org, itemId, expectedUpdatedAt),
    meta: actionItemWriteMeta(org, id),
  });

export const linkTrackerMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: async ({ itemId, body }: { itemId: string; body: LinkTracker }) =>
      (await incidents.linkTracker(org, itemId, body)).data,
    meta: actionItemWriteMeta(org, id),
  });

export const incidentResolveDraftQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: incidentKeys.resolveDraft(org, id),
    queryFn: async ({ signal }) => (await incidents.getResolveDraft(org, id, signal)).data,
    retry: false,
  });

export const incidentQuery = (org: string, id: string, quiet = false) =>
  queryOptions({
    queryKey: incidentKeys.detail(org, id),
    queryFn: async ({ client, queryKey, signal }) => {
      const { data } = await (quiet
        ? incidents.get(org, id, signal, true)
        : incidents.get(org, id, signal));
      if (signal.aborted) return data;
      const query = client.getQueryCache().find({ queryKey, exact: true });
      const restore = query && pendingRestores.get(query);
      if (!query || !restore) return data;
      // Archive changes leave updated_at unchanged, so the previous archive time also gates reads.
      if (
        data.updated_at < restore.incident.updated_at ||
        (data.archived_at != null && data.archived_at <= restore.archivedAt)
      ) {
        return (
          client.getQueryData<IncidentWithAlerts>(queryKey) ??
          mergeArchiveDetail(data, restore.incident)
        );
      }
      if (data.updated_at > restore.incident.updated_at || data.archived_at != null) {
        pendingRestores.delete(query);
      }
      return data;
    },
    staleTime: LIVE_STALE_TIME,
  });

export type { IncidentEvent } from "./incidents";

/** The cached page: the events and the `seq` they were read at, sent back as `If-None-Match`. */
interface IncidentEventsPage {
  events: IncidentEvent[];
  seq?: number;
}

/** How often an open drawer re-reads the timeline; TanStack skips the tick while the tab is hidden. */
export const INCIDENT_EVENTS_POLL_MS = 30_000;

export const incidentEventsQuery = (org: string, id: string, incremental = false) =>
  queryOptions<IncidentEventsPage, Error, IncidentEvent[], ReturnType<typeof incidentKeys.events>>({
    queryKey: incidentKeys.events(org, id, incremental),
    queryFn: async (context): Promise<IncidentEventsPage> => {
      const { client, queryKey } = context;
      const cached = client.getQueryData<IncidentEventsPage>(queryKey);
      const res = incremental
        ? await incidents.getEvents(org, id, cached?.seq, cached?.seq, context.signal)
        : await incidents.getEvents(org, id, cached?.seq);
      if (res.status === 304 && cached) return cached;
      if (res.data?.delta) {
        const events = mergeNewEvents(cached, res.data.events, res.data.seq);
        if (events) return { events, seq: res.data.seq };
        const full = await incidents.getEvents(org, id, undefined, undefined, context.signal);
        return { events: full.data.events, seq: full.data.seq };
      }
      return { events: res.data?.events ?? [], seq: res.data?.seq };
    },
    select: (page) => page.events,
    staleTime: LIVE_STALE_TIME,
  });

function eventKey(event: IncidentEvent): string {
  return event.type === "Alert"
    ? JSON.stringify([event.type, event.data?.alert_id, event.data?.first_at])
    : JSON.stringify([event.type, event.timestamp]);
}

function mergeNewEvents(
  cached: IncidentEventsPage | undefined,
  events: IncidentEvent[],
  seq: number | undefined,
): IncidentEvent[] | undefined {
  if (cached?.seq === undefined || seq === undefined || seq <= cached.seq) return;
  const sequences = new Set(events.map((event) => event.seq));
  // A missing sequence can represent a deletion, which the delta does not carry.
  if (sequences.size !== seq - cached.seq) return;
  const keys = new Set(cached.events.map(eventKey));
  for (const event of events) {
    const key = eventKey(event);
    if (keys.has(key)) return;
    keys.add(key);
  }
  return [...cached.events, ...events].sort((left, right) => left.timestamp - right.timestamp);
}

interface ConditionalRead<T> {
  body: T;
  etag?: string;
}

function readConditional<T>(res: AxiosResponse<T>, cached?: ConditionalRead<T>) {
  if (res.status === 304) {
    if (cached) return cached;
    throw new Error("Conditional incident response has no cached body");
  }
  const etag = res.headers.etag;
  return { body: res.data, etag: typeof etag === "string" ? etag : undefined };
}

export const incidentBriefQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: incidentKeys.brief(org, id),
    queryFn: async ({ client, queryKey, signal }) => {
      const cached = client.getQueryData<ConditionalRead<IncidentBrief>>(queryKey);
      return readConditional(await incidents.getBrief(org, id, cached?.etag, signal), cached);
    },
    select: (page) => page.body,
    staleTime: LIVE_STALE_TIME,
  });

export const incidentLinksQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: incidentKeys.links(org, id),
    queryFn: async ({ signal }) => (await incidents.listLinks(org, id, signal)).data,
    staleTime: LIVE_STALE_TIME,
  });

export const incidentInsightsQuery = (org: string, params: IncidentInsightsParams) =>
  queryOptions({
    queryKey: [...incidentKeys.all(org), "insights", params] as const,
    queryFn: async ({ signal }) => (await incidents.getInsights(org, params, signal)).data,
    staleTime: LIVE_STALE_TIME,
    retry: false,
  });

export const incidentFieldsQuery = (org: string) =>
  queryOptions({
    queryKey: [...incidentKeys.fields(org), "list"],
    queryFn: async ({ signal }) => (await incidents.getFields(org, signal)).data.fields,
    staleTime: LIVE_STALE_TIME,
    retry: false,
  });

export const incidentTypesQuery = (org: string) =>
  queryOptions({
    queryKey: [...incidentKeys.types(org), "list"],
    queryFn: async ({ signal }) => (await incidents.getTypes(org, signal)).data.types,
    staleTime: LIVE_STALE_TIME,
    retry: false,
  });

export const incidentRcaRunQuery = (org: string, id: string, run: string) =>
  queryOptions({
    queryKey: incidentKeys.rcaRun(org, id, run),
    queryFn: async ({ signal }) => (await incidents.getRcaRun(org, id, run, signal)).data,
    staleTime: LIVE_STALE_TIME,
    retry: false,
  });

export const declarePreviewQuery = (org: string, body: DeclareRequest) =>
  queryOptions({
    queryKey: [...incidentKeys.all(org), "declare-preview", body] as const,
    queryFn: async ({ signal }) => (await incidents.declarePreview(org, body, signal)).data,
    retry: false,
    gcTime: 0,
  });

export const declarePageableTeamsQuery = (org: string) =>
  queryOptions({
    queryKey: [...incidentKeys.all(org), "declare-pageable-teams"] as const,
    queryFn: async ({ signal }) => (await incidents.declarePageableTeams(org, signal)).data.teams,
    staleTime: LIVE_STALE_TIME,
    retry: false,
  });

export const incidentContextsQuery = (org: string, id: string, quiet = false) =>
  queryOptions({
    queryKey: incidentKeys.contexts(org, id),
    queryFn: async () =>
      (quiet ? await incidents.getContexts(org, id, true) : await incidents.getContexts(org, id))
        .data,
    staleTime: LIVE_STALE_TIME,
  });

type RecoveryChecksRead = IncidentRecoveryChecks & { accessDenied?: true };

export const incidentRecoveryChecksQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: incidentKeys.recoveryChecks(org, id),
    queryFn: async ({ client, queryKey, signal }): Promise<ConditionalRead<RecoveryChecksRead>> => {
      const cached = client.getQueryData<ConditionalRead<RecoveryChecksRead>>(queryKey);
      try {
        return readConditional<RecoveryChecksRead>(
          await incidents.getRecoveryChecks(org, id, cached?.etag, signal),
          cached,
        );
      } catch (error) {
        if (!isAxiosError(error) || error.response?.status !== 403) throw error;
        return { body: { accessDenied: true, checks: [], due_at: null } };
      }
    },
    select: (page) => page.body,
    staleTime: LIVE_STALE_TIME,
  });

export const incidentDefaultRecoveryQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: [...incidentKeys.recoveryChecks(org, id), "default"] as const,
    queryFn: async ({ signal }) => (await incidents.getDefaultRecoveryCheck(org, id, signal)).data,
    staleTime: LIVE_STALE_TIME,
  });

export const incidentOwningTeamsQuery = (org: string, id: string, services: readonly string[]) =>
  queryOptions({
    queryKey: [...incidentKeys.detail(org, id), "owning-teams", services] as const,
    queryFn: async ({ signal }) =>
      (await incidents.getOwningTeams(org, id, services, signal)).data.teams,
    staleTime: LIVE_STALE_TIME,
  });

// ── Writes ──────────────────────────────────────────────────────────────────

export const dismissDuplicateIncidentMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: async (duplicateId: string, { client }) => {
      const links = await client.fetchQuery(incidentLinksQuery(org, id));
      const link = links.find(
        (row) =>
          row.kind === "duplicate" &&
          (row.state === "suggested" || row.state === "confirmed") &&
          ((row.incident_id === id && row.related_incident_id === duplicateId) ||
            (row.related_incident_id === id && row.incident_id === duplicateId)),
      );
      if (!link) throw new Error("Duplicate incident link not found");

      const { data } = await incidents.updateLink(org, id, link.id, { state: "dismissed" });
      const queryKey = incidentKeys.brief(org, id);
      // A brief read started before the PATCH could restore the dismissed id.
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData<ConditionalRead<IncidentBrief>>(queryKey, (cached) => {
        if (!cached?.body.related_active?.includes(duplicateId)) return cached;
        const related_active = cached.body.related_active.filter((other) => other !== duplicateId);
        return { body: { ...cached.body, related_active } };
      });
      void client.invalidateQueries({
        queryKey: incidentKeys.brief(org, duplicateId),
        exact: true,
      });
      void client.invalidateQueries({
        queryKey: incidentKeys.links(org, duplicateId),
        exact: true,
      });
      return data;
    },
    meta: {
      invalidates: [incidentKeys.brief(org, id), incidentKeys.links(org, id)],
      silentError: true,
    },
  });

export const declareIncidentMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: DeclareRequest & { requestKey: string }) => {
      const { requestKey, ...body } = vars;
      return incidents.declare(org, body, requestKey);
    },
    meta: { invalidates: [incidentKeys.all(org)], silentError: true },
  });

export const addIncidentContextMutation = (org: string, id: string) =>
  mutationOptions({
    mutationFn: async ({ body, key }: { body: AddContextRequest; key: string }) =>
      (await incidents.addContext(org, id, body, key)).data,
    meta: { invalidates: [incidentKeys.all(org)], silentError: true },
  });

/** What a status write answers: the incident when it could be read, and the one ack's answer. */
export interface IncidentStatusWrite {
  data?: Incident;
  ack?: AckAlertResponse | UnackAlertResponse;
}

/** Acknowledging, and reopening an acknowledged incident, go through the one ack; the rest is a PATCH. */
export const setIncidentStatus = (
  org: string,
  id: string,
  status: "open" | "acknowledged" | "resolved",
  from?: "open" | "acknowledged" | "resolved",
): Promise<IncidentStatusWrite> => {
  if (status === "acknowledged") return incidents.acknowledge(org, id);
  if (status === "open" && from === "acknowledged") return incidents.unacknowledge(org, id);
  return incidents.updateStatus(org, id, status);
};

/** Dropping the scope is what repaints the list: its `shouldRefresh` store flag only lands on a remount, which the drawer's back button often skips. */
export const updateIncidentStatusMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: {
      id: string;
      status: "open" | "acknowledged" | "resolved";
      from?: "open" | "acknowledged" | "resolved";
    }) => setIncidentStatus(org, vars.id, vars.status, vars.from),
    // The drawer reads the response to update its own header and toasts itself.
    meta: { invalidates: oneAckScopes(org), silentError: true },
  });

export const updateIncidentMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { id: string; updates: IncidentUpdate }) =>
      incidents.updateIncident(org, vars.id, vars.updates),
    meta: { invalidates: [incidentKeys.all(org)], silentError: true },
  });

export const mergeIncidentMutation = (org: string) =>
  mutationOptions({
    mutationFn: async ({ id, body }: { id: string; body: MergeIncidentRequest }) =>
      (await incidents.mergeIncident(org, id, body)).data,
    meta: { invalidates: [incidentKeys.all(org)], silentError: true },
  });

export const unmergeIncidentMutation = (org: string) =>
  mutationOptions({
    mutationFn: async ({ id, source }: { id: string; source?: string }) =>
      (await incidents.unmergeIncident(org, id, source)).data,
    meta: { invalidates: [incidentKeys.all(org)], silentError: true },
  });

export const splitIncidentMutation = (org: string) =>
  mutationOptions({
    mutationFn: async ({ id, body }: { id: string; body: SplitIncidentRequest }) =>
      (await incidents.splitIncident(org, id, body)).data,
    meta: { invalidates: [incidentKeys.all(org)], silentError: true },
  });

export const takeIncidentOwnershipMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({ id, body }: { id: string; body: ProblemAckRequest }) =>
      incidents.acknowledge(org, id, body),
    onError: (error, _vars, _result, { client }) =>
      isAxiosError(error) && error.response?.status === 409
        ? client.invalidateQueries({ queryKey: incidentKeys.all(org) })
        : undefined,
    meta: { invalidates: oneAckScopes(org), silentError: true },
  });

const archiveChunkSize = 100;

export function incidentArchiveError(error: unknown) {
  const response = isAxiosError<{ code?: string }>(error) ? error.response : undefined;
  return { status: response?.status, code: response?.data?.code };
}

function archiveMutationMeta(org: string) {
  return { invalidates: [incidentKeys.all(org)], awaitInvalidation: true, silentError: true };
}

function mergeArchiveDetail(detail: IncidentWithAlerts, archive: Incident): IncidentWithAlerts {
  return {
    ...detail,
    ...archive,
    archived_at: archive.archived_at,
    archived_by: archive.archived_by,
  };
}

const singleArchiveMutation = (org: string, request: typeof incidents.archiveIncident) =>
  mutationOptions({
    mutationFn: async (id: string) => (await request(org, id)).data,
    onMutate: (id, { client }) =>
      client.getQueryData<IncidentWithAlerts>(incidentKeys.detail(org, id))?.archived_at,
    onSuccess: async (data, id, archivedAt, { client }) => {
      // The detail read can lag behind the write, even after awaited invalidation.
      const queryKey = incidentKeys.detail(org, id);
      await client.cancelQueries({ queryKey, exact: true });
      const query = client.getQueryCache().find({ queryKey, exact: true });
      if (query) {
        if (archivedAt != null && data.archived_at == null) {
          pendingRestores.set(query, { archivedAt, incident: data });
        } else {
          pendingRestores.delete(query);
        }
      }
      client.setQueryData<IncidentWithAlerts>(
        queryKey,
        (cached) => cached && mergeArchiveDetail(cached, data),
      );
    },
    onError: (error, _id, _result, { client }) => {
      const { status } = incidentArchiveError(error);
      if (status === 404 || status === 409) {
        return client.invalidateQueries({ queryKey: incidentKeys.all(org) });
      }
      return undefined;
    },
    meta: archiveMutationMeta(org),
  });

export const archiveIncidentMutationOptions = (org: string) =>
  singleArchiveMutation(org, incidents.archiveIncident);

export const restoreIncidentMutationOptions = (org: string) =>
  singleArchiveMutation(org, incidents.restoreIncident);

export const bulkArchiveIncidentsMutationOptions = (org: string) =>
  mutationOptions({
    mutationFn: async ({ ids, skipped }: { ids: string[]; skipped: number }) => {
      const results: BulkArchiveResult[] = [];
      const retryIds: string[] = [];
      let failure: { error: unknown } | undefined;
      for (let offset = 0; offset < ids.length; offset += archiveChunkSize) {
        const chunk = ids.slice(offset, offset + archiveChunkSize);
        try {
          const { data } = await incidents.bulkArchiveIncidents(org, chunk);
          results.push(...data.results);
        } catch (error) {
          const { status, code } = incidentArchiveError(error);
          failure ??= { error };
          if (status === 403 || code === "v2_disabled") {
            const reason = status === 403 ? "forbidden" : "error";
            for (const id of ids.slice(offset)) results.push({ id, status: "error", code: reason });
            failure = { error };
            break;
          }
          if (status === undefined || status >= 500) {
            retryIds.push(...chunk);
            failure = { error };
          }
          for (const id of chunk) {
            results.push({ id, status: "error", code: status === 404 ? "not_found" : "error" });
          }
        }
      }
      const count = results.filter((result) => result.status === "archived").length;
      analytics.track("incident_archived", {
        count,
        skipped: ids.length + skipped - count,
        source: "bulk",
      });
      return { results, failure, retryIds };
    },
    meta: archiveMutationMeta(org),
  });
