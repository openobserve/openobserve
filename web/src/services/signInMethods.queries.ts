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
import signInMethods, { type RetireBody, type SignInListParams } from "./signInMethods";
import { signInMethodsKeys } from "./signInMethods.querykeys";

export const signInMethodsQuery = (org: string, params: SignInListParams) =>
  queryOptions({
    queryKey: signInMethodsKeys.list(org, params),
    queryFn: async () => (await signInMethods.list(org, params)).data,
    staleTime: NORMAL_STALE_TIME,
  });

export const refusedSignInsQuery = (org: string, domain: string | null) =>
  queryOptions({
    queryKey: signInMethodsKeys.refused(org, domain),
    queryFn: async () => (await signInMethods.refused(org, domain ?? undefined)).data,
    staleTime: NORMAL_STALE_TIME,
  });

// Every call site renders its own success and failure toasts.
const writes = (org: string) => ({
  invalidates: [signInMethodsKeys.all(org)],
  awaitInvalidation: true,
  silentError: true,
});

export const retireSignInMethodsMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (body: RetireBody) => (await signInMethods.retire(org, body)).data,
    meta: writes(org),
  });

export const restoreSignInMethodMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({ email, method }: { email: string; method: string }) =>
      signInMethods.restore(org, email, method),
    meta: writes(org),
  });

export const allowSignInAgainMutation = (org: string) =>
  mutationOptions({
    mutationFn: (email: string) => signInMethods.allowAgain(org, email),
    meta: writes(org),
  });

export const allowRefusedSignInMutation = (org: string) =>
  mutationOptions({
    mutationFn: (key: string) => signInMethods.allow(org, key),
    meta: writes(org),
  });
