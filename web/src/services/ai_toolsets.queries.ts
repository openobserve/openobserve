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
import aiToolsets, {
  type SharedOAuthAppRequest,
  type SharedOAuthApps,
  type SharedOAuthAvailable,
  type ToolsetPermission,
} from "./ai_toolsets";
import { aiToolsetKeys } from "./ai_toolsets.querykeys";
import { NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import type { Preset } from "@/components/ai_toolsets/presets";
import type { AutoResolveConnectionRef } from "./autoresolve";

/** The toolsets the caller may list, and whether they may create one (`can_create`; absent means yes). */
export const aiToolsetsQuery = (org: string) =>
  queryOptions({
    queryKey: aiToolsetKeys.list(org),
    queryFn: async (): Promise<{ toolsets: any[]; canCreate: boolean }> => {
      const data = (await aiToolsets.list(org, { limit: 100000 })).data;
      return { toolsets: data?.toolsets ?? [], canCreate: data?.can_create !== false };
    },
    staleTime: NORMAL_STALE_TIME,
  });

/** The MCPs AutoResolve can run that the caller holds `permission` on (RBAC off lists every one),
 * and whether they may add one: the same `can_create` Settings reads. */
export const mcpToolsetsQuery = (org: string, permission: ToolsetPermission = "list") =>
  queryOptions({
    queryKey: aiToolsetKeys.mcps(org, permission),
    queryFn: async (): Promise<{ mcps: AutoResolveConnectionRef[]; canCreate: boolean }> => {
      const params = {
        kind: "mcp",
        limit: 100000,
        ...(permission === "list" ? {} : { permission }),
      };
      const data = (await aiToolsets.list(org, params)).data;
      const rows: {
        id: string;
        name: string;
        enabled?: boolean;
        data?: { auth?: { type?: unknown } };
      }[] = data?.toolsets ?? [];
      // AutoResolve's turns get no sign-in token, and a run refuses a turned-off MCP.
      const usable = rows.filter(
        (ts) => ts.enabled !== false && ts.data?.auth?.type !== "oauth_authorization_code",
      );
      return {
        mcps: usable.map((ts) => ({ id: ts.id, name: ts.name })),
        canCreate: data?.can_create !== false,
      };
    },
    staleTime: NORMAL_STALE_TIME,
  });

/** Ids of the toolsets of every kind the caller holds `permission` on, filtered by the server. */
export const permittedToolsetIdsQuery = (org: string, permission: ToolsetPermission) =>
  queryOptions({
    queryKey: aiToolsetKeys.permitted(org, permission),
    queryFn: async (): Promise<Set<string>> => {
      const params = { limit: 100000, ...(permission === "list" ? {} : { permission }) };
      const rows: { id: string }[] = (await aiToolsets.list(org, params)).data?.toolsets ?? [];
      return new Set(rows.map((ts) => ts.id));
    },
    staleTime: NORMAL_STALE_TIME,
  });

/** The shipped presets; they change only with a server release. */
export const aiToolsetPresetsQuery = (org: string) =>
  queryOptions({
    queryKey: aiToolsetKeys.prebuilt(org),
    queryFn: async (): Promise<Preset[]> => (await aiToolsets.prebuilt(org)).data?.presets ?? [],
    staleTime: NORMAL_STALE_TIME,
  });

/** This region's OAuth callback URL, which the admin registers with the vendor. */
export const oauthRedirectUriQuery = (org: string) =>
  queryOptions({
    queryKey: aiToolsetKeys.oauthRedirectUri(org),
    queryFn: async (): Promise<{ redirect_uri: string }> =>
      (await aiToolsets.oauthRedirectUri(org)).data,
    staleTime: NORMAL_STALE_TIME,
    retry: false,
  });

/** The installation's shared OAuth apps; `_meta` operators only. */
export const sharedAppsQuery = (org: string) =>
  queryOptions({
    queryKey: aiToolsetKeys.sharedApps(org),
    queryFn: async (): Promise<SharedOAuthApps> => (await aiToolsets.sharedApps(org)).data,
    staleTime: NORMAL_STALE_TIME,
    retry: false,
  });

/** Which presets any org may use a shared app for, and whether it may use its own instead. */
export const sharedAppsAvailableQuery = (org: string) =>
  queryOptions({
    queryKey: aiToolsetKeys.sharedAppsAvailable(org),
    queryFn: async (): Promise<SharedOAuthAvailable> =>
      (await aiToolsets.sharedAppsAvailable(org)).data,
    // An operator change in `_meta` must reach every org's form on its next open.
    staleTime: 0,
    retry: false,
  });

const sharedAppsInvalidates = (org: string) => [
  aiToolsetKeys.sharedApps(org),
  aiToolsetKeys.sharedAppsAvailable(org),
];

export const saveSharedAppMutation = (org: string) =>
  mutationOptions({
    mutationFn: (vars: { presetId: string; body: SharedOAuthAppRequest }) =>
      aiToolsets.saveSharedApp(org, vars.presetId, vars.body),
    // The variables hold the plaintext client secret, so a finished mutation is dropped at once.
    gcTime: 0,
    meta: { invalidates: sharedAppsInvalidates(org), silentError: true },
  });

export const deleteSharedAppMutation = (org: string) =>
  mutationOptions({
    mutationFn: (presetId: string) => aiToolsets.deleteSharedApp(org, presetId),
    meta: { invalidates: sharedAppsInvalidates(org), silentError: true },
  });

export const setSharedAppsSettingsMutation = (org: string) =>
  mutationOptions({
    mutationFn: (allow_org_override: boolean) =>
      aiToolsets.setSharedAppsSettings(org, { allow_org_override }),
    meta: { invalidates: sharedAppsInvalidates(org), silentError: true },
  });
