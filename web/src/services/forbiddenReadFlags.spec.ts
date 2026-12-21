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
import alerts from "./alerts";
import anomaly_detection from "./anomaly_detection";
import { getRoles } from "./iam";
import incidents from "./incidents";
import jstransform from "./jstransform";
import overview from "./overview";
import queryFunctions from "./query_functions";
import serviceGraph from "./service_graph";
import { getSemanticGroups } from "./service_streams";
import settings from "./settings";
import users from "./users";

const get = vi.fn();
vi.mock("./http", () => ({ default: () => ({ get }) }));
vi.mock("@/services/http", () => ({ default: () => ({ get }) }));
vi.mock("@/stores", () => ({ default: { state: { zoConfig: { features: {} } } } }));

const lastConfig = () => get.mock.calls.at(-1)?.at(-1);

describe("reads whose refusal holds for every page are flagged for the forbidden-read memory", () => {
  beforeEach(() => {
    get.mockReset();
    get.mockResolvedValue({ data: {} });
  });

  it.each([
    ["org overview", () => overview.getOrgOverview("o1"), "o1/overview"],
    ["incident list", () => incidents.list("o1"), "o1/alerts/incidents"],
    [
      "service graph topology",
      () => serviceGraph.getCurrentTopology("o1"),
      "o1/traces/service_graph/topology/current",
    ],
    ["anomaly list", () => anomaly_detection.list("o1"), "o1/anomaly_detection"],
    ["query function catalogue", () => queryFunctions.list("o1"), "o1/query_functions"],
    [
      "semantic groups (alerts)",
      () => alerts.getSemanticGroups("o1"),
      "o1/alerts/deduplication/semantic-groups",
    ],
    [
      "semantic groups (service streams)",
      () => getSemanticGroups("o1"),
      "o1/alerts/deduplication/semantic-groups",
    ],
    ["function list", () => jstransform.list(1, 20, "name", false, "", "o1"), "o1/functions"],
    ["all user roles", () => users.getAllUserRoles("o1"), "o1/users/roles/all"],
    ["role list", () => getRoles("o1"), "o1/roles"],
    ["settings list", () => settings.listSettings("o1"), "o1/settings/v2"],
  ])("%s", async (_name, call, key) => {
    await call();
    expect(lastConfig()).toMatchObject({ rememberForbidden: key });
  });

  it("keeps the cross-organization role lookup apart from the plain one", async () => {
    await getRoles("_meta", { targetOrg: "Org+X" });
    expect(lastConfig()).toMatchObject({ rememberForbidden: "_meta/roles?target_org=Org%2BX" });
  });

  it("keeps a caller's silentForbidden on the semantic-groups read", async () => {
    await getSemanticGroups("o1", { silentForbidden: true });
    expect(lastConfig()).toMatchObject({
      silentForbidden: true,
      rememberForbidden: "o1/alerts/deduplication/semantic-groups",
    });
  });
});

describe("a page asking for the same read twice at once sends it once", () => {
  beforeEach(() => {
    get.mockReset();
    get.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ data: [] }), 5)),
    );
  });

  it.each([
    ["anomaly list", () => anomaly_detection.list("o1")],
    ["query function catalogue", () => queryFunctions.list("o1")],
    ["semantic groups (alerts)", () => alerts.getSemanticGroups("o1")],
    ["semantic groups (service streams)", () => getSemanticGroups("o1")],
  ])("%s", async (_name, call) => {
    await Promise.all([call(), call()]);
    expect(get).toHaveBeenCalledTimes(1);
  });
});
