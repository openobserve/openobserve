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

import { computeTraysLink, fabricLink, facilityLink, gpuFleetLink } from "./dashboards";

const scope = { period: "6h", tenant: "acme", tab: "x", "var-rack": "stale", rack: "r9" };

describe("AI Factory dashboard links", () => {
  it("carries only the shared scope, never page-local keys", () => {
    expect(facilityLink(scope, {}).query).toEqual({ period: "6h", tenant: "acme" });
  });

  it("passes the rack and the Racks tab to Facility through the dashboard's own names", () => {
    expect(facilityLink(scope, { rack: "Pod1C-E01", tab: "racks" })).toEqual({
      name: "aiFactoryFacility",
      query: { period: "6h", tenant: "acme", tab: "racks", "var-rack": "Pod1C-E01" },
    });
  });

  it("opens Facility on Energy & PUE without a variable", () => {
    expect(facilityLink({ period: "1h" }, { tab: "energy_pue" }).query).toEqual({
      period: "1h",
      tab: "energy_pue",
    });
  });

  it("maps a host to Compute Trays and GPU Fleet `hostname`, and a leaf to Fabric `leaf`", () => {
    expect(computeTraysLink({}, { host: "h1" })).toEqual({
      name: "aiFactoryComputeTrays",
      query: { "var-hostname": "h1" },
    });
    expect(gpuFleetLink({}, { host: "h1" })).toEqual({
      name: "aiFactoryGpuFleet",
      query: { "var-hostname": "h1" },
    });
    expect(fabricLink({ from: "1", to: "2" }, { leaf: "leaf-03" })).toEqual({
      name: "aiFactoryFabric",
      query: { from: "1", to: "2", "var-leaf": "leaf-03" },
    });
  });

  it("links without a variable when the entity is unknown", () => {
    expect(gpuFleetLink({}, {}).query).toEqual({});
    expect(fabricLink({}, { leaf: "" }).query).toEqual({});
  });
});
