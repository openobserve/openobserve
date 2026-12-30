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
import { orgKey } from "@/composables/query/keys";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import type { EntityKind } from "@/utils/security/streamPlan";
import securityRisk, { type EntityRiskResponse } from "./securityRisk";

export const securityRiskKeys = {
  entity: (org: string, kind: EntityKind, value: string, days: number) =>
    orgKey(org, "security", "risk", "entity", kind, value, days),
};

/** Each firing can add points, so an entity's risk reads on the live tier. */
export const entityRiskQuery = (org: string, kind: EntityKind, value: string, days: number) =>
  queryOptions({
    queryKey: securityRiskKeys.entity(org, kind, value, days),
    queryFn: async (): Promise<EntityRiskResponse> =>
      (await securityRisk.entity(org, kind, value, days)).data,
    staleTime: LIVE_STALE_TIME,
  });
