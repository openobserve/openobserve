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

import { queryClient } from "@/composables/query/queryClient";
import { configFullQuery } from "@/services/config.queries";
import organizations from "@/services/organizations";
import { orgSettingsQuery } from "@/services/organizations.queries";

type OrgListRequest = ReturnType<typeof organizations.list>;

// Long enough for the layout's chunk to arrive on a slow network, short enough that a late mount reads a fresh list.
const HELD_LIST_TTL_MS = 30_000;

// Set once the layout asks: a list read after that has no reader, and a later org switch would take it stale.
let layoutAsked = false;
let held: { email: string; answeredAt: number; request: OrgListRequest } | null = null;

const readOrg = (org: string): void => {
  void queryClient.prefetchQuery(configFullQuery(org));
  void queryClient.prefetchQuery(orgSettingsQuery(org));
};

/** The org MainLayout opens when the URL names none; undefined when the list leaves it in doubt. */
const openingOrg = (list: unknown): string | undefined => {
  const orgs = (Array.isArray(list) ? list : []) as { identifier?: string; type?: string }[];
  const candidates = orgs.length === 1 ? orgs : orgs.filter((org) => org.type === "default");
  return candidates.length === 1 ? candidates[0].identifier : undefined;
};

/** Starts the reads MainLayout's first page waits for while the layout's own code still downloads. */
export function startLayoutReads(email: string, urlOrg?: string): void {
  if (layoutAsked) return;
  const request = organizations.list(0, 100000, "id", false, "");
  // Infinity until the answer arrives: a list still on its way is as fresh as a new request.
  const start = (held = { email, answeredAt: Infinity, request });
  // MainLayout too reads the config of the org in the URL before the list has confirmed it.
  if (urlOrg) readOrg(urlOrg);
  request.then(
    (res) => {
      start.answeredAt = Date.now();
      const org = urlOrg ? undefined : openingOrg(res.data?.data);
      if (org) readOrg(org);
    },
    // MainLayout awaits the same request and handles its failure.
    () => {},
  );
}

/** The org list read at app start, once and only for the user it was read for. */
export function takeStartOrgList(email: string | undefined): OrgListRequest | null {
  layoutAsked = true;
  const start = held;
  held = null;
  if (!start || start.email !== email || Date.now() - start.answeredAt > HELD_LIST_TTL_MS)
    return null;
  return start.request;
}
