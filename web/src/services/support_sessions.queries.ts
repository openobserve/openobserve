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
import { orgKey } from "@/composables/query/keys";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import supportSessions, { type SupportAudit, type SupportRequestList } from "./support_sessions";

const META = "_meta";
// Closed rows are kept for 24 hours, and a request lives up to 9 hours before it closes.
const AUDIT_WINDOW_US = 33 * 3600 * 1_000_000;

export const supportSessionKeys = {
  all: () => orgKey(META, "supportSessions"),
  list: () => orgKey(META, "supportSessions", "list"),
  closed: () => orgKey(META, "supportSessions", "closed"),
};

// Refetched on focus and after each action, never on a timer.
const onFocus = { refetchOnWindowFocus: "always" as const, retry: false as const };

export const supportSessionListQuery = () =>
  queryOptions({
    queryKey: supportSessionKeys.list(),
    queryFn: async (): Promise<SupportRequestList> => (await supportSessions.list()).data,
    staleTime: LIVE_STALE_TIME,
    ...onFocus,
  });

export const supportSessionAuditQuery = (enabled: () => boolean) =>
  queryOptions({
    queryKey: supportSessionKeys.closed(),
    queryFn: (): Promise<SupportAudit> => {
      const nowUs = Date.now() * 1000;
      return supportSessions.auditTrail(META, nowUs - AUDIT_WINDOW_US, nowUs);
    },
    enabled,
    staleTime: LIVE_STALE_TIME,
    ...onFocus,
  });

const writes = { invalidates: [supportSessionKeys.all()], silentError: true };

export const createSupportSessionMutation = () =>
  mutationOptions({
    mutationFn: (vars: { org: string; reason: string }) =>
      supportSessions.create(vars.org, vars.reason),
    meta: writes,
  });

export const approveSupportSessionMutation = () =>
  mutationOptions({
    mutationFn: (vars: { id: string; hours: number }) =>
      supportSessions.approve(vars.id, vars.hours),
    meta: writes,
  });

export const endSupportSessionMutation = () =>
  mutationOptions({
    mutationFn: (id: string) => supportSessions.end(id),
    meta: writes,
  });

// No invalidation: a started session reloads the page into the session.
export const startSupportSessionMutation = () =>
  mutationOptions({
    mutationFn: (id: string) => supportSessions.start(id),
    meta: { silentError: true },
  });
