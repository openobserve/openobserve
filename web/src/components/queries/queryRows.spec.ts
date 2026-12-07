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
import type { RunningQueryStatus } from "@/services/query_manager.queries";
import {
  ageTone,
  filterRows,
  groupByUser,
  queryWindow,
  runningSeconds,
  scopeRows,
  shortDuration,
  sourceDetail,
  toRow,
} from "./queryRows";

const NOW_MS = 1_700_000_000_000;
const secondsAgo = (s: number) => (NOW_MS - s * 1000) * 1000;

const status = (overrides: Partial<RunningQueryStatus> = {}): RunningQueryStatus => ({
  trace_id: "t1",
  status: "processing",
  created_at: secondsAgo(10),
  started_at: secondsAgo(10),
  user_id: "a@x.com",
  org_id: "org-a",
  search_type: "ui",
  query: { sql: "SELECT 1", start_time: secondsAgo(3600), end_time: secondsAgo(0) },
  ...overrides,
});

describe("queryRows", () => {
  it("maps a status into a row keyed by org and trace id", () => {
    const row = toRow(status({ scan_stats: { files: 3, records: 9 } }));

    expect(row.row_key).toBe("org-a/t1");
    expect(row.sql).toBe("SELECT 1");
    expect(row.query_range).toBe(3600);
    expect(row.files).toBe(3);
    expect(row.original_size).toBeNull();
  });

  it("keeps each backend search type and folds unknown ones into other", () => {
    expect(toRow(status({ search_type: "dashboards" })).source).toBe("dashboards");
    expect(toRow(status({ search_type: "derived_stream" })).source).toBe("derived_stream");
    expect(toRow(status({ search_type: "_values" })).source).toBe("values");
    expect(toRow(status({ search_type: "derivedstream" })).source).toBe("derived_stream");
    expect(toRow(status({ search_type: "searchjob" })).source).toBe("search_job");
    expect(toRow(status({ search_type: "constructor" })).source).toBe("other");
    expect(toRow(status({ search_type: "future_kind" })).source).toBe("other");
    expect(toRow(status({ search_type: undefined })).source).toBe("other");
  });

  it("names the dashboard or alert behind a query, and nothing when it is unknown", () => {
    expect(
      sourceDetail(
        status({ search_event_context: { folder_name: "Infra", dashboard_name: "K8s" } }),
      ),
    ).toBe("Infra / K8s");
    expect(sourceDetail(status({ search_event_context: { dashboard_name: "K8s" } }))).toBe("K8s");
    expect(sourceDetail(status({ search_event_context: { alert_name: "5xx" } }))).toBe("5xx");
    expect(sourceDetail(status())).toBe("");
  });

  it("counts running seconds from the microsecond creation time", () => {
    expect(runningSeconds(secondsAgo(90), NOW_MS)).toBe(90);
    expect(runningSeconds(secondsAgo(-5), NOW_MS)).toBe(0);
  });

  it("turns amber after a minute and red after five", () => {
    expect(ageTone(59)).toBeNull();
    expect(ageTone(60)).toBe("warning");
    expect(ageTone(300)).toBe("error");
  });

  it("shortens a duration to its two largest units", () => {
    const month = 30 * 86_400;
    expect(shortDuration(month + 7 * 86_400 + 12 * 3_600 + 11 * 60 + 12)).toBe("37d 12h");
    expect(shortDuration(86_400 + 5 * 60)).toBe("1d");
    expect(shortDuration(2 * 3_600 + 30 * 60 + 9)).toBe("2h 30m");
    expect(shortDuration(15 * 60)).toBe("15m");
    expect(shortDuration(42)).toBe("42s");
    expect(shortDuration(0)).toBe("0s");
  });

  it("searches user, org, trace id, SQL and source, case-insensitively", () => {
    const rows = [
      toRow(
        status({
          trace_id: "abc",
          query: { sql: "SELECT * FROM nginx", start_time: 0, end_time: 0 },
        }),
      ),
      toRow(status({ trace_id: "def", user_id: "b@x.com" })),
    ];

    expect(
      scopeRows(rows, { search: "NGINX", user: null, sources: [] }).map((r) => r.trace_id),
    ).toEqual(["abc"]);
    expect(
      scopeRows(rows, { search: "b@x", user: null, sources: [] }).map((r) => r.trace_id),
    ).toEqual(["def"]);
  });

  it("ORs the state chips within the search and source scope", () => {
    const rows = [
      toRow(status({ trace_id: "fast" })),
      toRow(status({ trace_id: "slow", created_at: secondsAgo(120) })),
      toRow(status({ trace_id: "queued", status: "waiting" })),
      toRow(status({ trace_id: "dash", search_type: "dashboards", created_at: secondsAgo(400) })),
    ];
    const ids = (states: ("processing" | "waiting")[], sources: ("ui" | "dashboards")[] = []) =>
      filterRows(rows, { search: "", user: null, sources, states }).map((r) => r.trace_id);

    expect(ids([])).toEqual(["fast", "slow", "queued", "dash"]);
    expect(ids(["waiting"])).toEqual(["queued"]);
    expect(ids(["processing", "waiting"])).toEqual(["fast", "slow", "queued", "dash"]);
    expect(ids(["processing"], ["ui"])).toEqual(["fast", "slow"]);
    expect(ids([], ["ui", "dashboards"])).toEqual(["fast", "slow", "queued", "dash"]);
  });

  it("narrows to one exact user, an empty user included", () => {
    const rows = [
      toRow(status({ trace_id: "al", user_id: "al@x.com" })),
      toRow(status({ trace_id: "val", user_id: "val@x.com" })),
      toRow(status({ trace_id: "sys", user_id: undefined })),
    ];
    const ids = (user: string | null) =>
      scopeRows(rows, { search: "", user, sources: [] }).map((r) => r.trace_id);

    expect(ids("al@x.com")).toEqual(["al"]);
    expect(ids("")).toEqual(["sys"]);
    expect(ids(null)).toEqual(["al", "val", "sys"]);
  });

  it("leaves the window empty when the status carried no query", () => {
    expect(queryWindow(toRow(status({ query: undefined })), "UTC")).toBe("");
    expect(queryWindow(toRow(status()), "UTC")).toContain("→");
  });

  it("groups queries by user with their cancel targets across orgs", () => {
    const groups = groupByUser([
      toRow(status({ trace_id: "t1", org_id: "org-a", created_at: secondsAgo(30) })),
      toRow(
        status({
          trace_id: "t2",
          org_id: "org-b",
          status: "waiting",
          search_type: "dashboards",
          created_at: secondsAgo(200),
        }),
      ),
      toRow(status({ trace_id: "t3", user_id: "b@x.com" })),
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      user_id: "a@x.com",
      count: 2,
      waiting: 1,
      sources: ["ui", "dashboards"],
      oldest_created_at: secondsAgo(200),
      queries: [
        { trace_id: "t1", org_id: "org-a" },
        { trace_id: "t2", org_id: "org-b" },
      ],
    });
  });
});
