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
import { shouldRetryQuery } from "@/composables/query/queryClient";
import anomaly_detection from "./anomaly_detection";
import { anomalyKeys } from "./anomaly_detection.querykeys";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import type { AnomalyExploreQuery, AnomalyExploreResponse } from "@/types/anomalyExplore";

export const anomalyConfigsQuery = (org: string) =>
  queryOptions({
    queryKey: anomalyKeys.list(org),
    queryFn: async (): Promise<any[]> => (await anomaly_detection.list(org)).data ?? [],
    staleTime: LIVE_STALE_TIME,
  });

export const anomalyConfigQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: anomalyKeys.detail(org, id),
    queryFn: async () => (await anomaly_detection.get(org, id)).data,
    staleTime: LIVE_STALE_TIME,
  });

export const anomalyHistoryQuery = (org: string, limit: number) =>
  queryOptions({
    queryKey: anomalyKeys.history(org, limit),
    queryFn: async () => (await anomaly_detection.getAllHistory(org, limit)).data,
    staleTime: LIVE_STALE_TIME,
  });

/** The key carries the window and model, so a point link is its own entry beside the summary. */
export const anomalyExploreQuery = (
  org: string,
  id: string,
  query: AnomalyExploreQuery = {},
  options: { silentForbidden?: boolean } = {},
) =>
  queryOptions({
    queryKey: anomalyKeys.explore(org, id, query),
    queryFn: async (): Promise<AnomalyExploreResponse> =>
      (await anomaly_detection.explore(org, id, query, options)).data,
    staleTime: LIVE_STALE_TIME,
    // Every 4xx is final; a 409 is a stale page, which the caller answers with one reload.
    retry: (failureCount: number, err: unknown) => {
      const status = (err as { response?: { status?: number } })?.response?.status;
      return status !== undefined && status < 500 ? false : shouldRetryQuery(failureCount, err);
    },
  });

// ── Writes ──────────────────────────────────────────────────────────────────

/** Create or update, chosen by the caller; drops only the anomaly scope — the alerts list refreshes through its own `update:list` handshake. */
export const saveAnomalyConfigMutation = (org: string, id: () => string | undefined) =>
  mutationOptions({
    // `folderId` only reaches create: update addresses an existing row by id.
    mutationFn: (vars: { payload: object; folderId?: string }) => {
      const anomalyId = id();
      return anomalyId
        ? anomaly_detection.update(org, anomalyId, vars.payload)
        : anomaly_detection.create(org, vars.payload, vars.folderId);
    },
    // The form composes create-vs-update wording and renders failures inline.
    meta: { invalidates: [anomalyKeys.all(org)], silentError: true },
  });

/** Training state is part of the config row Overview renders. */
export const triggerAnomalyTrainingMutation = (org: string) =>
  mutationOptions({
    mutationFn: (anomalyId: string) => anomaly_detection.triggerTraining(org, anomalyId),
    meta: { invalidates: [anomalyKeys.all(org)], silentError: true },
  });
