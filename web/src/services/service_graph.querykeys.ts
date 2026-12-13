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
import { quantizeRange } from "@/composables/query/queryClient";
import { OVERVIEW_BUCKET_MS } from "./service_graph";
import type { ServiceGraphParams, TopologyRange } from "./service_graph";

/**
 * Keys only, dependency-free apart from `orgKey`, so a write in another domain
 * can drop this scope without importing this domain's transport — and so two
 * domains invalidating each other cannot form an import cycle.
 *
 * `all` is the invalidation scope; the rest are entries beneath it.
 */
export const topologyKeys = {
  all: (org: string) => orgKey(org, "traces", "topology"),
  current: (org: string, range: TopologyRange) =>
    orgKey(
      org,
      "traces",
      "topology",
      quantizeRange(range.startTime, range.endTime, OVERVIEW_BUCKET_MS),
    ),
  // Every input the request sends, timestamps unrounded: the incident overlay is exact,
  // so a minute-rounded key would serve a stale set.
  view: (org: string, params: ServiceGraphParams) =>
    orgKey(org, "traces", "topology", "view", {
      start: params.startTime ?? 0,
      end: params.endTime ?? 0,
      stream: params.streamName ?? "",
      agent: [params.agentId ?? "", params.agentName ?? "", params.agentEnv ?? ""],
      remembered: !!params.remembered,
      around: [...(params.around ?? [])].sort(),
      incidents: !!params.incidents,
      aroundIncidents: !!params.aroundIncidents,
    }),
};
