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
import { b64DecodeUnicodeSafe } from "@/utils/zincutils";
import { panelQueryHandoff } from "./panelQueryHandoff";

const SQL = 'SELECT avg(value) FROM "cpu_usage"';
const panel = (streamType = "metrics", over = {}) => ({
  queryType: "sql",
  queries: [{ query: "", fields: { stream: "cpu_usage", stream_type: streamType } }],
  ...over,
});
const ran = [{ query: SQL, startTime: 1_000_000, endTime: 2_000_000, panelQueryIndex: 0 }];

describe("panelQueryHandoff", () => {
  it("opens the Metrics page on the query that ran, over the same time", () => {
    const handoff = panelQueryHandoff(panel(), ran, "acme");
    expect(handoff?.text).toBe(SQL);
    const url = new URL(handoff!.metricsUrl!);
    expect(url.pathname).toMatch(/\/metrics$/);
    expect(url.searchParams.get("org_identifier")).toBe("acme");
    expect([url.searchParams.get("from"), url.searchParams.get("to")]).toEqual([
      "1000000",
      "2000000",
    ]);
    const values = [...url.searchParams.values()].map((value) => b64DecodeUnicodeSafe(value));
    expect(values).toContain(SQL);
  });

  it("copies the query of a panel that reads something else, without a Metrics link", () => {
    expect(panelQueryHandoff(panel("logs"), ran, "acme")).toEqual({ text: SQL, metricsUrl: null });
  });

  it("has nothing to hand over before a query ran", () => {
    expect(panelQueryHandoff(panel(), undefined, "acme")).toBeNull();
    expect(panelQueryHandoff(panel(), [], "acme")).toBeNull();
    expect(panelQueryHandoff(undefined, ran, "acme")).toBeNull();
  });
});
