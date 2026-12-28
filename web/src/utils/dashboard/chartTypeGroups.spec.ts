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
import { isTrellisActive } from "./chartTypeGroups";

const withBreakdown = { fields: { breakdown: [{ alias: "k8s_namespace" }] } };
const withoutBreakdown = { fields: { breakdown: [] } };

const panel = (overrides: Record<string, unknown> = {}) => ({
  type: "line",
  queryType: "sql",
  queries: [withBreakdown],
  config: { trellis: { layout: "auto" } },
  ...overrides,
});

describe("isTrellisActive", () => {
  it("is on for a SQL trellis type whose every query has a breakdown", () => {
    expect(isTrellisActive(panel())).toBe(true);
    expect(isTrellisActive(panel({ queries: [withBreakdown, withBreakdown] }))).toBe(true);
    expect(isTrellisActive(panel({ queryType: undefined }))).toBe(true);
  });

  it.each([
    ["no layout", panel({ config: { trellis: { layout: null } } })],
    ["no trellis config", panel({ config: {} })],
    ["a type that cannot draw a trellis", panel({ type: "pie" })],
    ["a PromQL query", panel({ queryType: "promql" })],
    ["a query without a breakdown", panel({ queries: [withoutBreakdown] })],
    ["one query of several without a breakdown", panel({ queries: [withBreakdown, {}] })],
    ["no queries", panel({ queries: [] })],
    ["missing queries", panel({ queries: undefined })],
  ])("is off with %s", (_label, input) => {
    expect(isTrellisActive(input)).toBe(false);
  });
});
