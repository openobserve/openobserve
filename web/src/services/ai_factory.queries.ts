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

import aiFactoryService, {
  type AiFactoryDashboardName,
  type AiFactoryParams,
  type WorkloadKind,
} from "./ai_factory";
import { orgKey } from "@/composables/query/keys";
import { LIVE_STALE_TIME, NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";

/** Rollups land every few minutes, so a read stays fresh for a minute. */
const STALE = LIVE_STALE_TIME;

export const aiFactoryKeys = {
  all: (org: string) => orgKey(org, "ai_factory"),
  read: (org: string, name: string, params: AiFactoryParams, ...rest: readonly unknown[]) =>
    orgKey(org, "ai_factory", name, params, ...rest),
  settings: (org: string) => orgKey(org, "ai_factory", "settings"),
};

export const aiFactoryOverviewQuery = (org: string, params: AiFactoryParams) =>
  queryOptions({
    queryKey: aiFactoryKeys.read(org, "overview", params),
    queryFn: async () => (await aiFactoryService.getOverview(org, params)).data,
    staleTime: STALE,
  });

export const aiFactoryRacksQuery = (org: string, params: AiFactoryParams) =>
  queryOptions({
    queryKey: aiFactoryKeys.read(org, "racks", params),
    queryFn: async () => (await aiFactoryService.getRacks(org, params)).data,
    staleTime: STALE,
  });

export const aiFactoryRackQuery = (org: string, rack: string, params: AiFactoryParams) =>
  queryOptions({
    queryKey: aiFactoryKeys.read(org, "rack", params, rack),
    queryFn: async () => (await aiFactoryService.getRack(org, rack, params)).data,
    staleTime: STALE,
  });

export const aiFactoryHostQuery = (org: string, hostname: string, params: AiFactoryParams) =>
  queryOptions({
    queryKey: aiFactoryKeys.read(org, "host", params, hostname),
    queryFn: async () => (await aiFactoryService.getHost(org, hostname, params)).data,
    staleTime: STALE,
  });

export const aiFactoryGpuQuery = (org: string, uuid: string, params: AiFactoryParams) =>
  queryOptions({
    queryKey: aiFactoryKeys.read(org, "gpu", params, uuid),
    queryFn: async () => (await aiFactoryService.getGpu(org, uuid, params)).data,
    staleTime: STALE,
  });

export const aiFactoryWorkloadsQuery = (
  org: string,
  params: AiFactoryParams,
  kind?: WorkloadKind,
) =>
  queryOptions({
    queryKey: aiFactoryKeys.read(org, "workloads", params, kind ?? "all"),
    queryFn: async () => (await aiFactoryService.getWorkloads(org, params, kind)).data,
    staleTime: STALE,
  });

export const aiFactoryWorkloadQuery = (org: string, id: string, params: AiFactoryParams) =>
  queryOptions({
    queryKey: aiFactoryKeys.read(org, "workload", params, id),
    queryFn: async () => (await aiFactoryService.getWorkload(org, id, params)).data,
    staleTime: STALE,
  });

export const aiFactoryTenantsQuery = (org: string, params: AiFactoryParams) =>
  queryOptions({
    queryKey: aiFactoryKeys.read(org, "tenants", params),
    queryFn: async () => (await aiFactoryService.getTenants(org, params)).data,
    staleTime: STALE,
  });

export const aiFactoryTenantQuery = (org: string, id: string, params: AiFactoryParams) =>
  queryOptions({
    queryKey: aiFactoryKeys.read(org, "tenant", params, id),
    queryFn: async () => (await aiFactoryService.getTenant(org, id, params)).data,
    staleTime: STALE,
  });

export const aiFactoryImpactQuery = (org: string, incidentId: string) =>
  queryOptions({
    queryKey: orgKey(org, "ai_factory", "impact", incidentId),
    queryFn: async () => (await aiFactoryService.getIncidentImpact(org, incidentId)).data,
    staleTime: STALE,
    retry: false,
  });

export const aiFactorySettingsQuery = (org: string) =>
  queryOptions({
    queryKey: aiFactoryKeys.settings(org),
    queryFn: async () => (await aiFactoryService.getSettings(org)).data,
    staleTime: STALE,
  });

export const aiFactoryDashboardQuery = (org: string, name: AiFactoryDashboardName) =>
  queryOptions({
    queryKey: orgKey(org, "ai_factory", "dashboard", name),
    queryFn: async () => (await aiFactoryService.getDashboard(org, name)).data,
    staleTime: NORMAL_STALE_TIME,
  });
