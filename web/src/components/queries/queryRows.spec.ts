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
  filterRows,
  groupByUser,
  queryWindow,
  timestampText,
  queuedSeconds,
  runningSeconds,
  runSeconds,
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
    expect(toRow(status({ search_type: "telemetry_advisor" })).source).toBe("telemetry_advisor");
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
    expect(
      sourceDetail(status({ search_event_context: { alert_key: "/alerts/o/logs/s/5xx" } })),
    ).toBe("/alerts/o/logs/s/5xx");
    expect(sourceDetail(status())).toBe("");
  });

  it("counts running seconds from the microsecond creation time", () => {
    expect(runningSeconds(secondsAgo(90), NOW_MS)).toBe(90);
    expect(runningSeconds(secondsAgo(-5), NOW_MS)).toBe(0);
  });

  it("splits a started query's time into its queue wait and its run", () => {
    const row = toRow(status({ created_at: secondsAgo(100), started_at: secondsAgo(70) }));

    expect(queuedSeconds(row, NOW_MS)).toBe(30);
    expect(runSeconds(row, NOW_MS)).toBe(70);
  });

  it("keeps counting the queue wait of a query that has not started", () => {
    const row = toRow(status({ status: "waiting", created_at: secondsAgo(45), started_at: 0 }));

    expect(queuedSeconds(row, NOW_MS)).toBe(45);
    expect(runSeconds(row, NOW_MS)).toBeNull();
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

  it("searches user, org, trace id, SQL, source, work group and stream type", () => {
    const rows = [
      toRow(
        status({
          trace_id: "abc",
          stream_type: "traces",
          query: { sql: "SELECT * FROM nginx", start_time: 0, end_time: 0 },
        }),
      ),
      toRow(status({ trace_id: "def", user_id: "b@x.com", work_group: "long" })),
    ];

    expect(scopeRows(rows, { search: "NGINX", sources: [] }).map((r) => r.trace_id)).toEqual([
      "abc",
    ]);
    expect(scopeRows(rows, { search: "b@x", sources: [] }).map((r) => r.trace_id)).toEqual(["def"]);
    expect(scopeRows(rows, { search: "LONG", sources: [] }).map((r) => r.trace_id)).toEqual([
      "def",
    ]);
    expect(scopeRows(rows, { search: "traces", sources: [] }).map((r) => r.trace_id)).toEqual([
      "abc",
    ]);
  });

  it("keeps queries over the picked exec duration and query range", () => {
    const rows = [
      toRow(status({ trace_id: "fresh", created_at: secondsAgo(20) })),
      toRow(status({ trace_id: "slow", created_at: secondsAgo(400), started_at: secondsAgo(10) })),
      toRow(
        status({
          trace_id: "queued",
          status: "waiting",
          created_at: secondsAgo(900),
          started_at: 0,
        }),
      ),
      toRow(
        status({
          trace_id: "wide",
          created_at: secondsAgo(20),
          query: { sql: "SELECT 1", start_time: secondsAgo(90_000), end_time: secondsAgo(0) },
        }),
      ),
    ];
    const ids = (minExec: number | null, minRange: number | null) =>
      scopeRows(rows, { search: "", sources: [], minExec, minRange, nowMs: NOW_MS }).map(
        (r) => r.trace_id,
      );

    expect(ids(null, null)).toEqual(["fresh", "slow", "queued", "wide"]);
    expect(ids(300, null)).toEqual(["slow", "queued"]);
    expect(ids(null, 86_400)).toEqual(["wide"]);
  });

  it("ORs the state chips within the search and source scope", () => {
    const rows = [
      toRow(status({ trace_id: "fast" })),
      toRow(status({ trace_id: "slow", created_at: secondsAgo(120) })),
      toRow(status({ trace_id: "queued", status: "waiting" })),
      toRow(status({ trace_id: "dash", search_type: "dashboards", created_at: secondsAgo(400) })),
    ];
    const ids = (states: ("processing" | "waiting")[], sources: ("ui" | "dashboards")[] = []) =>
      filterRows(rows, { search: "", sources, states }).map((r) => r.trace_id);

    expect(ids([])).toEqual(["fast", "slow", "queued", "dash"]);
    expect(ids(["waiting"])).toEqual(["queued"]);
    expect(ids(["processing", "waiting"])).toEqual(["fast", "slow", "queued", "dash"]);
    expect(ids(["processing"], ["ui"])).toEqual(["fast", "slow"]);
    expect(ids([], ["ui", "dashboards"])).toEqual(["fast", "slow", "queued", "dash"]);
  });

  it("leaves the window empty when the status carried no query", () => {
    expect(queryWindow(toRow(status({ query: undefined })), "UTC")).toBe("");
    expect(queryWindow(toRow(status()), "UTC")).toContain("→");
  });

  it("prints a time with its zone and raw microsecond timestamp", () => {
    expect(timestampText(1_700_000_000_123_456, "UTC")).toBe(
      "2023-11-14 22:13:20 UTC (1700000000123456)",
    );
    expect(timestampText(0, "UTC")).toBe("");
  });

  it("groups queries by user, timing the longest run from started queries only", () => {
    const groups = groupByUser([
      toRow(
        status({
          trace_id: "t1",
          org_id: "org-a",
          created_at: secondsAgo(30),
          started_at: secondsAgo(25),
        }),
      ),
      toRow(
        status({
          trace_id: "t2",
          org_id: "org-b",
          status: "waiting",
          search_type: "dashboards",
          created_at: secondsAgo(200),
          started_at: 0,
        }),
      ),
      toRow(status({ trace_id: "t3", user_id: "b@x.com", status: "waiting", started_at: 0 })),
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({
      user_id: "a@x.com",
      count: 2,
      waiting: 1,
      sources: ["ui", "dashboards"],
      oldest_created_at: secondsAgo(200),
      oldest_started_at: secondsAgo(25),
      queries: [
        { trace_id: "t1", org_id: "org-a" },
        { trace_id: "t2", org_id: "org-b" },
      ],
    });
    expect(groups[1]).toMatchObject({ user_id: "b@x.com", oldest_started_at: null });
  });
});
