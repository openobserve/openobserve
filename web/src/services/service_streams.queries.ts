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

import { queryOptions } from "@tanstack/vue-query";
import serviceStreamsApi, {
  type CorrelationRequest,
  type CorrelationResponse,
  type DimensionAnalyticsSummary,
  type FieldAlias,
  type ServiceIdentityConfig,
} from "./service_streams";
import { serviceStreamKeys } from "./service_streams.querykeys";
import { LIVE_STALE_TIME, MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";

/** `retry: false` on every read here: each caller treats a miss as empty and carries on, so retries would only hold its screen behind backoffs. */
export const semanticGroupsQuery = (org: string) =>
  queryOptions({
    queryKey: serviceStreamKeys.semanticGroups(org),
    queryFn: async (): Promise<FieldAlias[]> =>
      (await serviceStreamsApi.getSemanticGroups(org)).data ?? [],
    staleTime: MEDIUM_STALE_TIME,
    retry: false,
  });

export const identityConfigQuery = (org: string) =>
  queryOptions({
    queryKey: serviceStreamKeys.identityConfig(org),
    queryFn: async (): Promise<ServiceIdentityConfig> =>
      (await serviceStreamsApi.getIdentityConfig(org)).data,
    staleTime: MEDIUM_STALE_TIME,
    retry: false,
  });

export const servicesListQuery = (org: string) =>
  queryOptions({
    queryKey: serviceStreamKeys.servicesList(org),
    queryFn: async (): Promise<Record<string, any>[]> => {
      const data = (await serviceStreamsApi.getServicesList(org)).data;
      return Array.isArray(data) ? data : (data?.list ?? []);
    },
    staleTime: MEDIUM_STALE_TIME,
    retry: false,
  });

export const dimensionAnalyticsQuery = (org: string) =>
  queryOptions({
    queryKey: serviceStreamKeys.dimensionAnalytics(org),
    queryFn: async (): Promise<DimensionAnalyticsSummary> =>
      (await serviceStreamsApi.getDimensionAnalytics(org)).data,
    staleTime: MEDIUM_STALE_TIME,
    retry: false,
  });

export const correlationQuery = (org: string, request: CorrelationRequest) =>
  queryOptions({
    queryKey: serviceStreamKeys.correlation(org, request),
    queryFn: async ({ signal }): Promise<CorrelationResponse | null> =>
      (await serviceStreamsApi.correlate(org, request, signal)).data ?? null,
    // A no-match is asked again: discovery may have found the service since.
    staleTime: (query) => (query.state.data ? LIVE_STALE_TIME : 0),
    gcTime: LIVE_STALE_TIME,
    retry: false,
  });
