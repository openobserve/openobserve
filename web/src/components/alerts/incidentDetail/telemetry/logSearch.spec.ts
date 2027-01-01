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
import type { StreamInfo } from "@/services/service_streams";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import { b64DecodeUnicode } from "@/utils/formatters";
import { logSearches, logsRoute, quotedStream, whereClause } from "./logSearch";

const stream = (over: Partial<StreamInfo>): StreamInfo => ({
  stream_name: "app",
  stream_type: "logs",
  filters: {},
  ...over,
});

describe("logSearches", () => {
  it("filters each stream by its own fields, skipping what doesn't narrow", () => {
    const [search] = logSearches(
      [stream({ filters: { service: "o'api", env: SELECT_ALL_VALUE, _meta: "x", zone: "" } })],
      {},
      [],
    );
    expect(search).toEqual({ stream: "app", where: `"service" = 'o''api'` });
  });

  it("applies a shared value under each stream's own spelling", () => {
    const groups = [{ id: "ns", display: "Namespace", fields: ["k8s_namespace", "namespace"] }];
    const searches = logSearches(
      [stream({ stream_name: "edge", filters: { namespace: "old" } })],
      { k8s_namespace: "shop" },
      groups,
    );
    expect(searches.map((search) => search.where)).toEqual([`"namespace" = 'shop'`]);
  });

  it("keeps an alert's condition on its own stream", () => {
    const alert = { id: "1", name: "Errors", query_type: "sql" };
    const searches = logSearches(
      [
        stream({ filters: { service: "api" } }),
        stream({ stream_name: "audit", alerts: [alert], alert_condition: "code > 500 OR x = 1" }),
      ],
      {},
      [],
    );
    expect(searches[0].where).not.toContain("500");
    expect(searches[1].where).toBe("(code > 500 OR x = 1)");
  });

  it("names a filter once when the alert's condition has it too", () => {
    const whereOf = (alert_condition: string, alert_pinned?: Record<string, string>) =>
      logSearches(
        [stream({ filters: { service: "api", env: "prod" }, alert_condition, alert_pinned })],
        {},
        [],
      )[0].where;
    expect(whereOf("service = 'api'", { service: "api" })).toBe(
      `"env" = 'prod' AND (service = 'api')`,
    );
    expect(whereOf("service = 'web'", { service: "web" })).toBe(
      `"service" = 'api' AND "env" = 'prod' AND (service = 'web')`,
    );
    expect(whereOf("service = 'api' AND code > 500", { service: "api" })).toBe(
      `"env" = 'prod' AND (service = 'api' AND code > 500)`,
    );
    expect(whereOf("service = 'api' OR code > 500", {})).toBe(
      `"service" = 'api' AND "env" = 'prod' AND (service = 'api' OR code > 500)`,
    );
  });
});

describe("queries and links", () => {
  it("writes no WHERE for an unfiltered stream and quotes its name", () => {
    expect(whereClause({ stream: "app", where: "" })).toBe("");
    expect(whereClause({ stream: "app", where: "a = 1" })).toBe(" WHERE a = 1");
    expect(quotedStream('a"b')).toBe('"a""b"');
  });

  it("opens Logs on the same rows and range", () => {
    const { path, query } = logsRoute(
      { stream: "app", where: `"service" = 'api'` },
      { startTime: 1, endTime: 2 },
      "acme",
    );
    expect(path).toBe("/logs");
    expect(query).toMatchObject({ stream: "app", from: "1", to: "2", org_identifier: "acme" });
    expect(b64DecodeUnicode(query.query)).toBe(`"service" = 'api'`);
  });
});
