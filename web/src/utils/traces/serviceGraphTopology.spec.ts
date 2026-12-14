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
import { mapTopologyResponse } from "./serviceGraphTopology";

describe("mapTopologyResponse", () => {
  it("keeps the no-traffic mark on nodes and edges, and adds none where the response has none", () => {
    const { nodes, edges } = mapTopologyResponse({
      nodes: [
        { id: "ledger", no_traffic: true },
        { id: "web", requests: 5 },
      ],
      edges: [
        { from: "web", to: "ledger", no_traffic: true },
        { from: null, to: "web" },
      ],
    });
    expect(nodes.find((n) => n.id === "ledger")).toMatchObject({ no_traffic: true, requests: 0 });
    expect(nodes.find((n) => n.id === "web")).not.toHaveProperty("no_traffic");
    expect(edges.find((e) => e.to === "ledger")).toMatchObject({ no_traffic: true });
    expect(edges.find((e) => e.to === "web")).not.toHaveProperty("no_traffic");
  });

  it("fills the numeric fields the graph reads and the node label", () => {
    const { nodes, edges } = mapTopologyResponse({
      nodes: [{ id: "a" }],
      edges: [{ from: null, to: "a" }],
    });
    expect(nodes[0]).toMatchObject({ label: "a", requests: 0, errors: 0, error_rate: 0 });
    expect(edges[0]).toMatchObject({ from: null, total_requests: 0, p99_latency_ns: 0 });
  });

  it("drops edges to or from a node the response lacks", () => {
    const { edges } = mapTopologyResponse({
      nodes: [{ id: "a" }, { id: "b" }],
      edges: [
        { from: "a", to: "b" },
        { from: "a", to: "ghost" },
        { from: "ghost", to: "b" },
        { to: "" },
      ],
    });
    expect(edges.map((e) => `${e.from}>${e.to}`)).toEqual(["a>b"]);
  });

  it("sorts nodes by id and edges by caller then callee", () => {
    const { nodes, edges } = mapTopologyResponse({
      nodes: [{ id: "c" }, { id: "a" }, { id: "b" }],
      edges: [
        { from: "b", to: "c" },
        { from: "a", to: "c" },
        { from: "a", to: "b" },
      ],
    });
    expect(nodes.map((n) => n.id)).toEqual(["a", "b", "c"]);
    expect(edges.map((e) => `${e.from}>${e.to}`)).toEqual(["a>b", "a>c", "b>c"]);
  });

  it("accepts an empty response", () => {
    expect(mapTopologyResponse({})).toEqual({ nodes: [], edges: [] });
  });
});
