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
import {
  hasNoTier,
  isRememberedIdle,
  isSilent,
  rememberedIdleCount,
  withoutRememberedIdle,
  type TopologyStateFields,
} from "./serviceGraphStates";

const node = (id: string, fields: TopologyStateFields = {}) => ({ id, ...fields });
const edge = (from: string | null, to: string, fields: TopologyStateFields = {}) => ({
  from,
  to,
  ...fields,
});
const idle: TopologyStateFields = { state: "idle", remembered: true };

describe("state predicates", () => {
  it("reads silent from the state alone", () => {
    expect(isSilent({ state: "silent" })).toBe(true);
    expect(isSilent({ state: "idle" })).toBe(false);
    expect(isSilent(null)).toBe(false);
  });

  it("calls an idle item remembered-idle only when it is missing from the live result", () => {
    expect(isRememberedIdle(idle)).toBe(true);
    expect(isRememberedIdle({ state: "idle", remembered: false })).toBe(false);
    expect(isRememberedIdle({ state: "silent", remembered: true })).toBe(false);
  });

  it("gives a remembered node with no calls no health tier", () => {
    expect(hasNoTier({ remembered: true, requests: 0 })).toBe(true);
    expect(hasNoTier({ remembered: true, requests: 12 })).toBe(false);
    expect(hasNoTier({ remembered: false, requests: 0 })).toBe(false);
  });
});

describe("withoutRememberedIdle", () => {
  const graph = {
    nodes: [
      node("web"),
      node("api"),
      node("nightly", idle),
      node("live-idle", { state: "idle", remembered: false }),
      node("gone", { state: "silent", remembered: true }),
    ],
    edges: [
      edge("web", "api"),
      edge("nightly", "api", idle),
      edge("web", "nightly"),
      edge("web", "live-idle", { state: "idle", remembered: false }),
      edge("api", "gone", { state: "silent", remembered: true }),
      edge("web", "api", idle),
    ],
  };

  it("hides remembered idle nodes and every edge that touches them", () => {
    const out = withoutRememberedIdle(graph);
    expect(out.nodes.map((n) => n.id)).toEqual(["web", "api", "live-idle", "gone"]);
    expect(out.edges.map((e) => `${e.from}>${e.to}`)).toEqual([
      "web>api",
      "web>live-idle",
      "api>gone",
    ]);
  });

  it("hides a remembered idle edge between two drawn nodes", () => {
    const out = withoutRememberedIdle({
      nodes: [node("a"), node("b")],
      edges: [edge("a", "b", idle)],
    });
    expect(out.nodes).toHaveLength(2);
    expect(out.edges).toEqual([]);
  });

  it("keeps a live idle item and a silent remembered one, drawn as today", () => {
    const out = withoutRememberedIdle(graph);
    expect(out.nodes.map((n) => n.id)).toEqual(expect.arrayContaining(["live-idle", "gone"]));
    expect(out.edges.map((e) => e.to)).toEqual(expect.arrayContaining(["live-idle", "gone"]));
  });

  it("returns the graph itself when nothing is hidden", () => {
    const plain = { nodes: [node("a")], edges: [] };
    expect(withoutRememberedIdle(plain)).toBe(plain);
  });

  it("keeps a remembered idle node that carries an incident, by id or by label", () => {
    const out = withoutRememberedIdle(
      {
        nodes: [node("web"), node("n1", { ...idle, label: "nightly" }), node("cron", idle)],
        edges: [edge("web", "n1"), edge("web", "cron")],
      },
      new Set(["nightly"]),
    );
    expect(out.nodes.map((n) => n.id)).toEqual(["web", "n1"]);
    expect(out.edges.map((e) => `${e.from}>${e.to}`)).toEqual(["web>n1"]);
    const byId = withoutRememberedIdle(
      { nodes: [node("cron", idle)], edges: [] },
      new Set(["cron"]),
    );
    expect(byId.nodes.map((n) => n.id)).toEqual(["cron"]);
  });

  it("keeps an idle worker that is an endpoint of a silent edge, with the edge", () => {
    const out = withoutRememberedIdle({
      nodes: [node("web"), node("worker", idle), node("db")],
      edges: [edge("web", "db"), edge("worker", "db", { state: "silent", remembered: true })],
    });
    expect(out.nodes.map((n) => n.id)).toEqual(["web", "worker", "db"]);
    expect(out.edges.map((e) => `${e.from}>${e.to}`)).toEqual(["web>db", "worker>db"]);
  });
});

describe("rememberedIdleCount", () => {
  it("does not count an idle worker that stays drawn for its silent edge", () => {
    expect(
      rememberedIdleCount({
        nodes: [node("worker", idle), node("db"), node("nightly", idle)],
        edges: [edge("worker", "db", { state: "silent", remembered: true })],
      }),
    ).toBe(1);
  });

  it("counts idle nodes, plus idle edges between nodes that stay drawn", () => {
    expect(
      rememberedIdleCount({
        nodes: [node("a"), node("b"), node("nightly", idle)],
        edges: [
          edge("a", "b", idle),
          edge("a", "nightly", idle),
          edge("a", "b", { state: "idle", remembered: false }),
        ],
      }),
    ).toBe(2);
  });

  it("does not count an idle node that stays drawn for its incident", () => {
    expect(
      rememberedIdleCount(
        { nodes: [node("a"), node("nightly", idle)], edges: [] },
        new Set(["nightly"]),
      ),
    ).toBe(0);
  });

  it("is zero for a graph with nothing idle, so no toggle shows", () => {
    expect(rememberedIdleCount({ nodes: [node("a")], edges: [] })).toBe(0);
  });
});
