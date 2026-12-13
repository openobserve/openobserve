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

import { describe, expect, it } from "vitest";

import { MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";

import { topologyKeys } from "./service_graph.querykeys";
import { serviceGraphTopologyQuery } from "./service_graph.queries";

describe("serviceGraphTopologyQuery", () => {
  const params = { startTime: 1_700_000_000_000_000, endTime: 1_700_000_900_000_000 };

  it("sits on the traces module's stale tier, not on zero", () => {
    expect(serviceGraphTopologyQuery("acme", params).staleTime).toBe(MEDIUM_STALE_TIME);
  });

  it("is keyed by every input of the view, so a refresh can invalidate its exact entry", () => {
    expect(serviceGraphTopologyQuery("acme", params).queryKey).toEqual(
      topologyKeys.view("acme", params),
    );
  });

  it("does not share an entry between windows that differ by under a minute", () => {
    const later = { ...params, endTime: params.endTime + 30_000_000 };
    expect(topologyKeys.view("acme", later)).not.toEqual(topologyKeys.view("acme", params));
  });
});
