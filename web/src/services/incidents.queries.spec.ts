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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "@/composables/query/queryClient";
import {
  assignIncidentMutation,
  incidentListQuery,
  postIncidentStatusUpdateMutation,
  setIncidentStatus,
  updateIncidentStatusMutation,
} from "./incidents.queries";
import { incidentKeys } from "./incidents.querykeys";
import incidents, { type IncidentListQuery } from "./incidents";

vi.mock("./incidents", () => ({
  default: {
    listPage: vi.fn().mockResolvedValue({ data: { incidents: [], total: 0 } }),
    updateStatus: vi.fn().mockResolvedValue({ data: { id: "i1" } }),
    resolve: vi.fn().mockResolvedValue({ data: { id: "i1" } }),
    assignOwner: vi.fn().mockResolvedValue({ data: { id: "i1" } }),
    postStatusUpdate: vi.fn().mockResolvedValue({ data: {} }),
  },
}));

const ORG = "test-org";

describe("incident list query", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
  });

  it("keeps every filter, the sort and the page in the key", () => {
    const filters: Required<IncidentListQuery> = {
      status: ["open"],
      severity: ["P1"],
      ai: ["failed"],
      owner: "me",
      labels: { region: ["eu"] },
      q: "pool",
      resolvedSince: 5,
      siem: true,
      sort: "opened",
      order: "asc",
      limit: 25,
      offset: 50,
    };
    const { queryKey } = incidentListQuery(ORG, filters);
    expect(queryKey).toEqual(["org", ORG, "incidents", "page", filters]);
    for (const name of Object.keys(filters)) {
      expect(incidentListQuery(ORG, { ...filters, [name]: undefined }).queryKey).not.toEqual(
        queryKey,
      );
    }
  });

  it("asks once per filter set", async () => {
    await queryClient.fetchQuery(incidentListQuery(ORG, { owner: "me" }));
    await queryClient.fetchQuery(incidentListQuery(ORG, { owner: "me" }));
    await queryClient.fetchQuery(incidentListQuery(ORG, { owner: "none" }));
    expect(vi.mocked(incidents.listPage).mock.calls).toEqual([
      [ORG, { owner: "me" }],
      [ORG, { owner: "none" }],
    ]);
  });

  it("sits under the scope that incident writes drop", () => {
    const scope = incidentKeys.all(ORG);
    for (const key of [
      incidentKeys.page(ORG),
      incidentKeys.labels(ORG),
      incidentKeys.recurring(ORG),
      incidentKeys.insights(ORG, 30),
    ]) {
      expect(key.slice(0, scope.length)).toEqual([...scope]);
    }
  });
});

describe("incident writes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("resolves with the cause when one was recorded", async () => {
    const resolution = { cause: "bad_deploy" as const, note: "rolled back" };
    await setIncidentStatus(ORG, "i1", "resolved", "open", resolution);
    expect(incidents.resolve).toHaveBeenCalledWith(ORG, "i1", resolution);
    expect(incidents.updateStatus).not.toHaveBeenCalled();
  });

  it("resolves without a cause through the plain status write", async () => {
    await setIncidentStatus(ORG, "i1", "resolved", "open");
    expect(incidents.updateStatus).toHaveBeenCalledWith(ORG, "i1", "resolved");
    expect(incidents.resolve).not.toHaveBeenCalled();
  });

  it("passes the mutation's variables on and drops the incident reads", async () => {
    const mutations = queryClient.getMutationCache();
    await mutations
      .build(queryClient, assignIncidentMutation(ORG))
      .execute({ id: "i1", email: "a@b.c" });
    expect(incidents.assignOwner).toHaveBeenCalledWith(ORG, "i1", "a@b.c");

    const update = { message: "Rolling back", next_update_at: 7 };
    await mutations
      .build(queryClient, postIncidentStatusUpdateMutation(ORG))
      .execute({ id: "i1", update });
    expect(incidents.postStatusUpdate).toHaveBeenCalledWith(ORG, "i1", update);

    for (const options of [
      assignIncidentMutation(ORG),
      postIncidentStatusUpdateMutation(ORG),
      updateIncidentStatusMutation(ORG),
    ]) {
      expect(options.meta?.invalidates).toContainEqual(incidentKeys.all(ORG));
    }
  });
});
