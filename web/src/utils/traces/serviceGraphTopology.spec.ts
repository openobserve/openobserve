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
import { mapTopologyResponse, topologyNotes } from "./serviceGraphTopology";

describe("mapTopologyResponse", () => {
  it("copies state, remembered, last_seen and expected from nodes and edges", () => {
    const expected = { window_minutes: 15, calls: 42.5 };
    const { nodes, edges } = mapTopologyResponse({
      nodes: [
        { id: "payments", requests: 10, state: "silent", last_seen: 1_000, expected },
        { id: "nightly", remembered: true, state: "idle", last_seen: 2_000 },
        { id: "web", requests: 5 },
      ],
      edges: [
        { from: "web", to: "payments", state: "silent", last_seen: 1_000, expected },
        { from: "nightly", to: "payments", remembered: true, state: "idle" },
        { from: "web", to: "nightly" },
      ],
    });
    const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
    expect(byId.payments).toMatchObject({ state: "silent", last_seen: 1_000, expected });
    expect(byId.payments.remembered).toBe(false);
    expect(byId.nightly).toMatchObject({ state: "idle", remembered: true, last_seen: 2_000 });
    expect(byId.nightly.expected).toBeNull();
    expect(edges.find((e) => e.from === "web" && e.to === "payments")).toMatchObject({
      state: "silent",
      expected,
    });
    expect(edges.find((e) => e.from === "nightly")).toMatchObject({
      state: "idle",
      remembered: true,
    });
  });

  it("leaves state empty when the response carries none", () => {
    const { nodes, edges } = mapTopologyResponse({
      nodes: [{ id: "a" }, { id: "b" }],
      edges: [{ from: "a", to: "b" }],
    });
    expect(nodes[0]).toMatchObject({ state: null, remembered: false, last_seen: null });
    expect(edges[0]).toMatchObject({ state: null, remembered: false, expected: null });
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

describe("topologyNotes", () => {
  it("says nothing when the read was not asked for or went well", () => {
    expect(topologyNotes(undefined)).toEqual([]);
    expect(topologyNotes({})).toEqual([]);
    expect(topologyNotes({ remembered: "ok" })).toEqual([]);
    expect(topologyNotes({ quiet_streams: [] })).toEqual([]);
  });

  it.each(["skipped_large", "truncated", "failed"] as const)(
    "notes a remembered read that was %s",
    (status) => {
      expect(topologyNotes({ remembered: status })).toEqual([{ kind: "remembered", status }]);
    },
  );

  it("notes the quiet trace streams, before the remembered status", () => {
    expect(topologyNotes({ remembered: "failed", quiet_streams: ["default", "edge"] })).toEqual([
      { kind: "quiet_streams", streams: ["default", "edge"] },
      { kind: "remembered", status: "failed" },
    ]);
  });
});
