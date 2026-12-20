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

import { orgKey } from "@/composables/query/keys";

/** `all` is the invalidation scope: a revoke changes both the user's and the admin's list. */
export const mcpOAuthKeys = {
  all: (org: string) => orgKey(org, "mcpOAuth"),
  myGrants: (org: string) => orgKey(org, "mcpOAuth", "grants", "me"),
  grants: (org: string, q: string) => orgKey(org, "mcpOAuth", "grants", "all", q),
  policy: (org: string) => orgKey(org, "mcpOAuth", "policy"),
  policySave: (org: string) => orgKey(org, "mcpOAuth", "policySave"),
};
