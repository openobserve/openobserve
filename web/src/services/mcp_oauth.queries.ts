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

import { infiniteQueryOptions, mutationOptions, queryOptions } from "@tanstack/vue-query";
import mcpOAuth from "./mcp_oauth";
import { mcpOAuthKeys } from "./mcp_oauth.querykeys";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import { queryClient } from "@/composables/query/queryClient";
import type { McpAccess, McpPolicySwitch } from "@/types/mcpOAuth";

const nextCursor = (last: { next_cursor: string | null }) => last.next_cursor || undefined;

// Last used moves while the page is open, and people revoke from other tabs and regions.
export const myGrantsQuery = (org: string) =>
  infiniteQueryOptions({
    queryKey: mcpOAuthKeys.myGrants(org),
    queryFn: async ({ pageParam }) => (await mcpOAuth.listMyGrants(org, pageParam)).data,
    initialPageParam: "",
    getNextPageParam: nextCursor,
    staleTime: LIVE_STALE_TIME,
  });

export const orgGrantsQuery = (org: string, q: string) =>
  infiniteQueryOptions({
    queryKey: mcpOAuthKeys.grants(org, q),
    queryFn: async ({ pageParam }) => (await mcpOAuth.listGrants(org, pageParam, q)).data,
    initialPageParam: "",
    getNextPageParam: nextCursor,
    staleTime: LIVE_STALE_TIME,
  });

export const policyQuery = (org: string) =>
  queryOptions({
    queryKey: mcpOAuthKeys.policy(org),
    queryFn: async () => (await mcpOAuth.getPolicy(org)).data,
    staleTime: LIVE_STALE_TIME,
  });

// The org rides in the variables: a confirm opened in one org revokes there even after a switch.
export const revokeMyGrantMutation = () =>
  mutationOptions({
    mutationFn: async (vars: { org: string; grantId: string }) => {
      await mcpOAuth.revokeMyGrant(vars.org, vars.grantId);
    },
    // Both answers re-read the list, so a connection made again meanwhile stays in view.
    onSuccess: (_data, vars) =>
      queryClient.invalidateQueries({ queryKey: mcpOAuthKeys.all(vars.org) }),
    onError: (error: any, vars) =>
      error?.response?.status === 404
        ? queryClient.invalidateQueries({ queryKey: mcpOAuthKeys.all(vars.org) })
        : undefined,
    meta: { silentError: true },
  });

export const narrowMyGrantMutation = () =>
  mutationOptions({
    mutationFn: async (vars: { org: string; grantId: string }) => {
      await mcpOAuth.narrowMyGrant(vars.org, vars.grantId);
    },
    onSettled: (_data, _error, vars) =>
      queryClient.invalidateQueries({ queryKey: mcpOAuthKeys.all(vars.org) }),
    meta: { silentError: true },
  });

export const setGrantAccessMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (vars: { userId: string; grantId: string; access: McpAccess }) => {
      await mcpOAuth.setGrantAccess(org, vars.userId, vars.grantId, vars.access);
    },
    meta: { invalidates: [mcpOAuthKeys.all(org)], silentError: true },
  });

export const revokeGrantMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (vars: { userId: string; grantId: string }) => {
      await mcpOAuth.revokeGrant(org, vars.userId, vars.grantId);
    },
    meta: { invalidates: [mcpOAuthKeys.all(org)], silentError: true },
  });

export const revokeUserGrantsMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (userId: string) => {
      await mcpOAuth.revokeUserGrants(org, userId);
    },
    meta: { invalidates: [mcpOAuthKeys.all(org)], silentError: true },
  });

export const revokeAllGrantsMutation = (org: string) =>
  mutationOptions({
    mutationFn: async () => {
      await mcpOAuth.revokeAllGrants(org);
    },
    meta: { invalidates: [mcpOAuthKeys.all(org)], silentError: true },
  });

// Keyed by org, so the Policy tab sees a save still in flight after it is closed and opened again.
export const putPolicySwitchMutation = (org: string) =>
  mutationOptions({
    mutationKey: mcpOAuthKeys.policySave(org),
    mutationFn: async (vars: { name: McpPolicySwitch; on: boolean }) =>
      (await mcpOAuth.putPolicySwitch(org, vars.name, vars.on)).data,
    // Awaited: the save stays pending until the server's read-back lands, whether or not the tab is open.
    onSettled: () =>
      queryClient.refetchQueries({ queryKey: mcpOAuthKeys.policy(org), exact: true }),
    meta: { silentError: true },
  });
