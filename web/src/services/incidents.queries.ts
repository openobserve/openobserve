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
  type IncidentListQuery,
  type IncidentResolution,
  type IncidentStatusUpdateInput,
} from "./incidents";
import type { AckAlertResponse, UnackAlertResponse } from "@/ts/interfaces/alert";
import { incidentKeys } from "./incidents.querykeys";
import { oneAckScopes } from "./alerts.querykeys";
import { LIVE_STALE_TIME, MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";

export const incidentsQuery = (org: string, status: string, limit: number, offset: number) =>
  queryOptions({
    queryKey: incidentKeys.list(org, status, limit, offset),
    queryFn: async () => (await incidents.list(org, status, limit, offset)).data,
    staleTime: LIVE_STALE_TIME,
  });

/** One list page under every filter; each filter is part of the key. */
export const incidentListQuery = (org: string, query: IncidentListQuery = {}) =>
  queryOptions({
    queryKey: incidentKeys.page(org, query),
    queryFn: async () => (await incidents.listPage(org, query)).data,
    staleTime: LIVE_STALE_TIME,
  });

/** The counts behind the menu badge: read on every page, so a refusal stays silent and ends the polling. */
export const incidentStatsQuery = (org: string) =>
  queryOptions({
    queryKey: incidentKeys.stats(org),
    queryFn: async () =>
      (await incidents.getStats(org, { silentForbidden: true, silentAuthzUnavailable: true })).data,
    staleTime: LIVE_STALE_TIME,
    refetchInterval: (query) => (query.state.status === "error" ? false : MEDIUM_STALE_TIME),
  });

export const incidentQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: incidentKeys.detail(org, id),
    queryFn: async () => (await incidents.get(org, id)).data,
    staleTime: LIVE_STALE_TIME,
  });

/** One incident's events, oldest first: alerts, acknowledges, resolves, comments, analyses. */
export interface IncidentEvent {
  timestamp: number;
  type: string;
  data?: { user_id?: string | null; reason?: string | null } & Record<string, unknown>;
}

export const incidentEventsQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: incidentKeys.events(org, id),
    queryFn: async (): Promise<IncidentEvent[]> =>
      (await incidents.getEvents(org, id)).data?.events ?? [],
    staleTime: LIVE_STALE_TIME,
  });

// ── Writes ──────────────────────────────────────────────────────────────────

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
  resolution?: IncidentResolution,
): Promise<IncidentStatusWrite> => {
  if (status === "acknowledged") return incidents.acknowledge(org, id);
  if (status === "open" && from === "acknowledged") return incidents.unacknowledge(org, id);
  if (status === "resolved" && resolution) return incidents.resolve(org, id, resolution);
  return incidents.updateStatus(org, id, status);
};

/** Dropping the scope is what repaints the list: its `shouldRefresh` store flag only lands on a remount, which the drawer's back button often skips. */
export const updateIncidentStatusMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: {
      id: string;
      status: "open" | "acknowledged" | "resolved";
      from?: "open" | "acknowledged" | "resolved";
      /** For a toast's undo, which can outlive a switch to another organization. */
      org?: string;
      /** Only read when `status` is resolved. */
      resolution?: IncidentResolution;
    }) => setIncidentStatus(vars.org ?? org, vars.id, vars.status, vars.from, vars.resolution),
    // The drawer reads the response to update its own header and toasts itself.
    meta: { invalidates: oneAckScopes(org), silentError: true },
  });

export const updateIncidentMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { id: string; updates: { title?: string; severity?: string } }) =>
      incidents.updateIncident(org, vars.id, vars.updates),
    meta: { invalidates: [incidentKeys.all(org)], silentError: true },
  });

/** `email` empty removes the owner. */
export const assignIncidentMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { id: string; email: string }) =>
      incidents.assignOwner(org, vars.id, vars.email),
    meta: { invalidates: [incidentKeys.all(org)], silentError: true },
  });

export const postIncidentStatusUpdateMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { id: string; update: IncidentStatusUpdateInput }) =>
      incidents.postStatusUpdate(org, vars.id, vars.update),
    meta: { invalidates: [incidentKeys.all(org)], silentError: true },
  });
