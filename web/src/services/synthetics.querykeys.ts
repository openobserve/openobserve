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

/**
 * Keys only, dependency-free apart from `orgKey`, so a write in another domain
 * can drop this scope without importing this domain's transport — and so two
 * domains invalidating each other cannot form an import cycle.
 *
 * `all` is the invalidation scope; the rest are entries beneath it.
 */
export const syntheticsKeys = {
  all: (org: string) => orgKey(org, "synthetics"),
  /** Every folder's monitor list — the scope a local row patch may touch; agent tokens live beside it. */
  monitorsAll: (org: string) => orgKey(org, "synthetics", "monitors"),
  monitors: (org: string, folderId?: string) =>
    orgKey(org, "synthetics", "monitors", folderId ?? "all"),
  detail: (org: string, id: string) => orgKey(org, "synthetics", "detail", id),
  agentTokensAll: (org: string) => orgKey(org, "synthetics", "agentTokens"),
  agentTokens: (org: string) => orgKey(org, "synthetics", "agentTokens"),
  locations: (org: string) => orgKey(org, "synthetics", "locations"),
  location: (org: string, id: string) => orgKey(org, "synthetics", "locations", id),
  agentSetup: (org: string) => orgKey(org, "synthetics", "agentSetup"),
};
