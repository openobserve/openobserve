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
import { NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import secrets, {
  type CreateBackendRequest,
  type CreateSecretRequest,
  type SecretBackend,
  type SecretItem,
  type UpdateBackendRequest,
  type UpdateSecretRequest,
} from "./secrets";
import { secretKeys } from "./secrets.querykeys";

// The drawers and dialogs render every failure themselves.
const writes = (org: string) => ({ invalidates: [secretKeys.all(org)], silentError: true });

export interface SecretListView {
  secrets: SecretItem[];
  canCreate: boolean;
}

export const secretsListQuery = (org: string) =>
  queryOptions({
    queryKey: secretKeys.list(org),
    queryFn: async (): Promise<SecretListView> => {
      const data = (await secrets.list(org)).data;
      return { secrets: data?.secrets ?? [], canCreate: data?.can_create !== false };
    },
    staleTime: NORMAL_STALE_TIME,
  });

export const secretBackendsQuery = (org: string) =>
  queryOptions({
    queryKey: secretKeys.backends(org),
    queryFn: async (): Promise<SecretBackend[]> =>
      (await secrets.listBackends(org)).data?.backends ?? [],
    staleTime: NORMAL_STALE_TIME,
  });

// gcTime 0 drops the value or credential once no observer holds it; the drawers also reset the
// mutation after each settle, since a failed save keeps the drawer, and its observer, open.
export const createSecretMutation = (org: string) =>
  mutationOptions({
    mutationFn: (body: CreateSecretRequest) => secrets.create(org, body),
    gcTime: 0,
    meta: writes(org),
  });

export const updateSecretMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({ id, body }: { id: string; body: UpdateSecretRequest }) =>
      secrets.update(org, id, body),
    gcTime: 0,
    meta: writes(org),
  });

export const deleteSecretMutation = (org: string) =>
  mutationOptions({
    mutationFn: (id: string) => secrets.remove(org, id),
    meta: writes(org),
  });

export const createBackendMutation = (org: string) =>
  mutationOptions({
    mutationFn: (body: CreateBackendRequest) => secrets.createBackend(org, body),
    gcTime: 0,
    meta: writes(org),
  });

export const updateBackendMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({ id, body }: { id: string; body: UpdateBackendRequest }) =>
      secrets.updateBackend(org, id, body),
    gcTime: 0,
    meta: writes(org),
  });

export const deleteBackendMutation = (org: string) =>
  mutationOptions({
    mutationFn: (id: string) => secrets.removeBackend(org, id),
    meta: writes(org),
  });

export const testBackendMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (id: string) => (await secrets.testBackend(org, id)).data,
    meta: { silentError: true },
  });
