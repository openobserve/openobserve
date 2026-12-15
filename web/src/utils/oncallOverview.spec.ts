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

import type { CauseGroup, OnCallResponse, OnCallResponseEvent } from "@/ts/interfaces/oncall";
import {
  aiStateOf,
  firstIncidentAlertId,
  isRecordOnly,
  lastMatchSql,
  noiseOf,
  ruleSummary,
  splitDescription,
  summariseVerdict,
  timeSeriesSql,
  type OverviewAlert,
} from "@/utils/oncallOverview";

const MIN = 60 * 1_000_000;
const NOW = 1_800_000_000_000_000;

const event = (kind: OnCallResponseEvent["kind"], body = "", at = NOW): OnCallResponseEvent => ({
  kind,
  at,
  actor: "engine",
  body,
});

// Verdict bodies as the triage agent wrote them on real pages.
const CPU_VERDICT = `The node's "high CPU" is iowait, not CPU saturation: the querier pod runs a recurring heavy-read workload that drives the node's CPUs into iowait. (medium) — 3MeNohjwJRXjno3iqhnOD9U6Ml1; recommended page: Node 'high CPU' is iowait from the querier, not CPU saturation (user+system ~15%); a human should confirm the querier workload and fix the alert's 100-idle formula to exclude iowait. · medium · claimed high · decisive: metrics · ruled out: The node is genuinely CPU-saturated`;
const NOISY_VERDICT =
  "The alert is a false positive: it fired on ArgoCD's application-controller listing cluster secrets, not a human. (medium) — 3MeNVFGxBpqxL9CvZYCoCKsFKp0; recommended downgrade: False positive: every secrets read in the window is ArgoCD's controller; tune the alert filter to exclude this automation. · medium · decisive: logs";

const ENVOY_SQL = `SELECT k8s_cluster, authority, count(*) AS cnt FROM "envoy_gateway" WHERE duration > 30000 AND authority NOT LIKE 'groupon%' GROUP BY k8s_cluster, authority HAVING cnt > 50`;

const firing = (over: Partial<OnCallResponse>): OnCallResponse =>
  ({
    id: "r",
    state: "resolved",
    opened_at: NOW - 3 * 24 * 60 * MIN,
    acked_by: null,
    cause: null,
    ...over,
  }) as OnCallResponse;

describe("aiStateOf", () => {
  const open = { opened_at: NOW - 2 * MIN, state: "triggered" as const };
  const triage = { triageRuns: true, heldUntilMicros: null, nowMicros: NOW };

  it.each([
    [
      "a verdict is done, even on a closed page",
      { events: [event("ai_verdict", "x")], response: { ...open, state: "resolved" as const } },
      "done",
    ],
    [
      "a triage hold still ahead is running",
      { response: { ...open, opened_at: NOW - 60 * MIN }, heldUntilMicros: NOW + MIN },
      "running",
    ],
    [
      "a hold ahead is running even when the preview has not answered",
      { response: open, heldUntilMicros: NOW + MIN, triageRuns: false },
      "running",
    ],
    ["a fresh open page whose ladder runs an agent is running", { response: open }, "running"],
    [
      "a fresh open page with no agent on its ladder is off",
      { response: open, triageRuns: false },
      "off",
    ],
    [
      "a page whose triage gave up is off",
      {
        events: [event("sys", "triage budget expired with no verdict; paging as normal")],
        response: open,
      },
      "off",
    ],
    [
      "an open page past ten minutes is off",
      { response: { ...open, opened_at: NOW - 11 * MIN } },
      "off",
    ],
    [
      "a closed page with no verdict is off",
      { response: { ...open, state: "resolved" as const } },
      "off",
    ],
    [
      "a hold already over does not count",
      { response: { ...open, opened_at: NOW - 30 * MIN }, heldUntilMicros: NOW - MIN },
      "off",
    ],
  ])("%s", (_name, input, expected) => {
    expect(aiStateOf({ ...triage, events: [], ...input })).toBe(expected);
  });
});

describe("summariseVerdict", () => {
  it("leads with the claim, keeps confidence and evidence, and lifts the human's next step", () => {
    expect(summariseVerdict(CPU_VERDICT)).toEqual({
      headline: `The node's "high CPU" is iowait, not CPU saturation.`,
      confidence: "Medium",
      evidence: "metrics",
      falsePage: false,
      nextStep:
        "Confirm the querier workload and fix the alert's 100-idle formula to exclude iowait.",
    });
  });

  it("reads a false-positive verdict as a likely false page", () => {
    expect(summariseVerdict(NOISY_VERDICT)).toMatchObject({
      headline: "The alert is a false positive.",
      falsePage: true,
      nextStep: "Tune the alert filter to exclude this automation.",
    });
  });

  it("reads a recommended downgrade alone as a likely false page", () => {
    const body =
      "Disk pressure cleared on its own within a minute (low) — recommended downgrade: transient spike; no action needed.";

    expect(summariseVerdict(body)).toMatchObject({ falsePage: true, confidence: "Low" });
  });

  it.each([
    "A real role escalation, not a false positive (high) — recommended page: revoke the grant.",
    "Disk filled from a runaway log (high) — ruled out: false positive from the agent; recommended page: free the disk.",
  ])("does not call a paged verdict a false page: %s", (body) => {
    expect(summariseVerdict(body).falsePage).toBe(false);
  });
});

describe("ruleSummary", () => {
  it("states a PromQL rule as its threshold", () => {
    const alert: OverviewAlert = {
      stream_name: "system_cpu_utilization",
      query_condition: {
        type: "promql",
        promql: "100 - avg(cpu_idle)",
        promql_condition: { operator: ">=", value: 80 },
      },
    };

    expect(ruleSummary(alert, "")).toEqual({
      kind: "promql",
      op: "≥",
      value: "80",
      stream: "system_cpu_utilization",
    });
  });

  it("states a fire-on-any-row SQL rule by its HAVING, naming the alias and the groups", () => {
    const alert: OverviewAlert = {
      stream_name: "envoy_gateway",
      query_condition: { type: "sql", sql: ENVOY_SQL },
      trigger_condition: { operator: ">=", threshold: 1, period: 10, frequency: 10 },
    };

    expect(ruleSummary(alert, "")).toEqual({
      kind: "groups",
      condition: "count(*) > 50",
      per: "k8s_cluster, authority",
      stream: "envoy_gateway",
    });
  });

  it("states a plain SQL rule as a row count against its threshold", () => {
    const alert: OverviewAlert = {
      stream_name: "app",
      query_condition: { type: "sql", sql: "SELECT * FROM app WHERE level = 'error'" },
      trigger_condition: { operator: ">", threshold: 10 },
    };

    expect(ruleSummary(alert, "")).toEqual({ kind: "rows", op: ">", value: "10", stream: "app" });
  });

  it("reads a `> 0` trigger as fire-on-any-row too, naming GROUP BY aliases as written", () => {
    const alert: OverviewAlert = {
      stream_name: "k8s",
      query_condition: {
        type: "sql",
        sql: "SELECT k8s_namespace_name AS ns, count(distinct(pod)) AS cnt FROM k8s GROUP BY ns HAVING cnt > 5",
      },
      trigger_condition: { operator: ">", threshold: 0 },
    };

    expect(ruleSummary(alert, "")).toEqual({
      kind: "groups",
      condition: "count(distinct(pod)) > 5",
      per: "ns",
      stream: "k8s",
    });
  });

  it("falls back to the caller's condition text for a builder rule", () => {
    const alert: OverviewAlert = {
      stream_name: "app",
      query_condition: { type: "custom", aggregation: { function: "avg" } },
      trigger_condition: { operator: ">=", threshold: 3 },
    };

    expect(ruleSummary(alert, "avg(latency) ≥ 3")).toEqual({
      kind: "generic",
      condition: "avg(latency) ≥ 3",
      stream: "app",
    });
  });
});

describe("noiseOf", () => {
  const quiet = Array.from({ length: 5 }, (_, i) => firing({ id: `r${i}` }));

  it("flags five or more firings nobody acknowledged and nobody closed", () => {
    expect(noiseOf(quiet, [], NOW)).toEqual({ count: 5, days: 3 });
  });

  it("stays quiet when a person ever recorded a cause, however long ago", () => {
    const cause: CauseGroup = {
      cause: "noisy_threshold",
      count: 1,
      last_response_id: "old",
      last_closed_at: NOW - 90 * 24 * 60 * MIN,
    };

    expect(noiseOf(quiet, [cause], NOW)).toBeNull();
  });

  it.each([
    ["fewer than five firings", quiet.slice(1)],
    ["one firing acknowledged", [...quiet.slice(1), firing({ acked_by: "ana@example.com" })]],
    [
      "one firing closed by a person with a cause",
      [...quiet.slice(1), firing({ cause: "fixed" } as Partial<OnCallResponse>)],
    ],
    ["one firing still open", [...quiet.slice(1), firing({ state: "triggered" })]],
  ])("stays quiet with %s", (_name, history) => {
    expect(noiseOf(history, [], NOW)).toBeNull();
  });
});

describe("splitDescription", () => {
  it("keeps stars inside code spans", () => {
    expect(
      splitDescription("Fires when `count(*)` > 5 and `sum(*)` grows. *Owned* by SRE.").lead,
    ).toBe("Fires when `count(*)` > 5 and `sum(*)` grows. Owned by SRE.");
  });

  it("lifts a Next steps list out of the prose as runbook steps", () => {
    const text =
      "More than 50 slow requests for one host.\n\n*Next steps*\n1. Paths: `SELECT body_path FROM envoy_gateway`.\n2. Check ingesters and queriers.";

    expect(splitDescription(text)).toEqual({
      lead: "More than 50 slow requests for one host.",
      steps: ["Paths: `SELECT body_path FROM envoy_gateway`.", "Check ingesters and queriers."],
    });
  });

  it("accepts a First steps heading with dashes", () => {
    expect(splitDescription("Lead.\nFirst steps:\n- one\n- two\n\nAfter.")).toEqual({
      lead: "Lead.\n\nAfter.",
      steps: ["one", "two"],
    });
  });

  it("keeps a description with no steps whole", () => {
    expect(splitDescription("Just *prose*.")).toEqual({ lead: "Just prose.", steps: [] });
  });
});

describe("firstIncidentAlertId", () => {
  it("picks the earliest firing of the deployment's own alerts", () => {
    expect(
      firstIncidentAlertId({
        triggers: [
          { alert_id: "late", alert_fired_at: 20 },
          { alert_id: "ext", alert_kind: "external", alert_fired_at: 1 },
          { alert_id: "first", alert_kind: "internal", alert_fired_at: 10 },
        ],
      }),
    ).toBe("first");
  });

  it("falls back to the first listed rule, then to none", () => {
    expect(firstIncidentAlertId({ triggers: [], alerts: [{ id: null }, { id: "rule" }] })).toBe(
      "rule",
    );
    expect(firstIncidentAlertId({ triggers: [] })).toBeNull();
    expect(firstIncidentAlertId(null)).toBeNull();
  });
});

describe("timeSeriesSql", () => {
  it("charts a grouped HAVING rule as its worst group per window, against the HAVING line", () => {
    expect(timeSeriesSql(ENVOY_SQL, 10, "_timestamp")).toEqual({
      sql: `SELECT zo_bucket AS zo_sql_key, max(zo_value) AS value FROM (SELECT histogram(_timestamp, '10 minute') AS zo_bucket, count(*) AS zo_value FROM "envoy_gateway" WHERE duration > 30000 AND authority NOT LIKE 'groupon%' GROUP BY zo_bucket, k8s_cluster, authority) GROUP BY zo_sql_key ORDER BY zo_sql_key`,
      line: { op: ">", value: 50 },
      bars: false,
      series: { kind: "expr", expr: "cnt" },
    });
  });

  it("names GROUP BY aliases and nested-paren aliases by their expressions inside the bucketed query", () => {
    const sql =
      "SELECT k8s_namespace_name AS ns, count(distinct(pod)) AS cnt FROM k8s GROUP BY ns HAVING cnt > 5";

    expect(timeSeriesSql(sql, 5, "_timestamp")?.sql).toBe(
      "SELECT zo_bucket AS zo_sql_key, max(zo_value) AS value FROM (SELECT histogram(_timestamp, '5 minute') AS zo_bucket, count(distinct(pod)) AS zo_value FROM k8s GROUP BY zo_bucket, k8s_namespace_name) GROUP BY zo_sql_key ORDER BY zo_sql_key",
    );
  });

  it("counts groups per window for a grouped rule with no HAVING, by expression", () => {
    const chart = timeSeriesSql("SELECT lower(host) AS h FROM app GROUP BY h", 5, "_timestamp");

    expect(chart?.sql).toBe(
      "SELECT zo_bucket AS zo_sql_key, count(*) AS value FROM (SELECT histogram(_timestamp, '5 minute') AS zo_bucket FROM app GROUP BY zo_bucket, lower(host)) GROUP BY zo_sql_key ORDER BY zo_sql_key",
    );
    expect(chart?.series).toEqual({ kind: "groups" });
  });

  it("charts a plain filter as its matching rows per window, on the configured timestamp column", () => {
    expect(timeSeriesSql("SELECT * FROM app WHERE level = 'error'", 5, "ts")).toEqual({
      sql: "SELECT histogram(ts, '5 minute') AS zo_sql_key, count(*) AS value FROM app WHERE level = 'error' GROUP BY zo_sql_key ORDER BY zo_sql_key",
      line: null,
      bars: true,
      series: { kind: "rows" },
    });
  });

  it("drops only the HAVING of a query already bucketed by time, keeping its line", () => {
    const sql = "SELECT histogram(_timestamp) AS t, count(*) AS c FROM app GROUP BY t HAVING c > 3";

    expect(timeSeriesSql(sql, 5, "_timestamp")).toEqual({
      sql: "SELECT histogram(_timestamp) AS t, count(*) AS c FROM app GROUP BY t",
      line: { op: ">", value: 3 },
      bars: false,
      series: null,
    });
  });

  it("counts the groups that met a compound HAVING per window, against the trigger's own line", () => {
    const sql =
      "SELECT host, count(*) AS req, sum(errors) AS err FROM app GROUP BY host HAVING count(*) >= 200 AND err * 1.0 / req > 0.1";

    expect(timeSeriesSql(sql, 10, "_timestamp")).toEqual({
      sql: "SELECT zo_bucket AS zo_sql_key, count(*) AS value FROM (SELECT histogram(_timestamp, '10 minute') AS zo_bucket FROM app GROUP BY zo_bucket, host HAVING count(*) >= 200 AND (sum(errors)) * 1.0 / (count(*)) > 0.1) GROUP BY zo_sql_key ORDER BY zo_sql_key",
      line: null,
      bars: true,
      series: { kind: "groupsMet" },
    });
  });

  it.each([
    [
      "an unquoted alias spelled in another case",
      "SELECT host, count(*) AS CNT FROM app GROUP BY host HAVING cnt > 5",
      "count(*) AS zo_value FROM app GROUP BY zo_bucket, host)",
    ],
    [
      "a quoted multi-word alias",
      'SELECT host AS "the host", count(*) AS "request count" FROM app GROUP BY "the host" HAVING "request count" > 5',
      "count(*) AS zo_value FROM app GROUP BY zo_bucket, host)",
    ],
    [
      "an alias inside a HAVING expression",
      "SELECT host, count(*) AS n, sum(bytes) AS b FROM app GROUP BY host HAVING b / n > 100",
      "(sum(bytes)) / (count(*)) AS zo_value FROM app GROUP BY zo_bucket, host)",
    ],
  ])("resolves %s inside the bucketed query", (_name, sql, inner) => {
    expect(timeSeriesSql(sql, 5, "_timestamp")?.sql).toContain(inner);
  });

  it("keeps a quoted alias distinct from an unquoted one of another case, and leaves strings alone", () => {
    const sql = `SELECT host, count(*) AS "N" FROM app WHERE note = 'n' GROUP BY host HAVING n > 1 AND "N" > 2`;

    expect(timeSeriesSql(sql, 5, "_timestamp")?.sql).toContain(
      "WHERE note = 'n' GROUP BY zo_bucket, host HAVING n > 1 AND (count(*)) > 2)",
    );
  });

  it.each([
    [
      "an alias spelled like a SQL word, used inside a grouping call",
      'SELECT count(*) AS "hour" FROM app GROUP BY extract(HOUR FROM ts) HAVING "hour" > 5',
    ],
    [
      "an alias spelled like a SQL word",
      "SELECT host, count(*) AS value FROM app GROUP BY host HAVING value > 5",
    ],
    [
      "an alias named inside a grouping expression",
      "SELECT lower(host) AS h, count(*) AS n FROM app GROUP BY h || '-x' HAVING n > 5",
    ],
    [
      "an alias that is also a function name in the query",
      "SELECT host, count(*) AS lower FROM app GROUP BY lower(host) HAVING lower > 5",
    ],
  ])("falls back to the alert's own query for %s", (_name, sql) => {
    expect(timeSeriesSql(sql, 5, "_timestamp")).toBeNull();
  });

  it("falls back to the alert's own query when an alias is written without AS", () => {
    expect(
      timeSeriesSql(
        "SELECT host, count(*) cnt FROM app GROUP BY host HAVING cnt > 5",
        5,
        "_timestamp",
      ),
    ).toBeNull();
  });

  it("does not split at a FROM inside a call", () => {
    expect(
      timeSeriesSql("SELECT extract(hour FROM ts) AS hr FROM app GROUP BY hr", 5, "_timestamp")
        ?.sql,
    ).toContain("GROUP BY zo_bucket, extract(hour FROM ts))");
  });

  it.each([
    ["a subquery", "SELECT * FROM (SELECT * FROM app) WHERE x = 1"],
    ["an ORDER BY", "SELECT * FROM app ORDER BY _timestamp"],
    ["a LIMIT", "SELECT * FROM app LIMIT 5"],
    ["a HAVING with no GROUP BY", "SELECT count(*) AS c FROM app HAVING c > 1"],
  ])("leaves %s to the alert's own query", (_name, sql) => {
    expect(timeSeriesSql(sql, 5, "_timestamp")).toBeNull();
  });
});

describe("lastMatchSql", () => {
  it("asks when the alert's filter last matched, on the configured timestamp column", () => {
    expect(lastMatchSql("SELECT * FROM app WHERE level = 'error' LIMIT 10", "ts")).toBe(
      "SELECT max(ts) AS zo_last FROM app WHERE level = 'error'",
    );
  });

  it("gives up on a query with more than one SELECT", () => {
    expect(lastMatchSql("SELECT * FROM (SELECT * FROM app)", "_timestamp")).toBeNull();
  });
});

describe("isRecordOnly", () => {
  it.each([
    ["an empty ladder that paged nobody", 0, null, 0, true],
    ["a ladder not read yet", null, null, 0, false],
    ["a ladder with steps", 2, null, 0, false],
    ["a page that reached its first rung at no delay", 0, 0, 0, false],
    ["a page whose ladder already fired", 0, null, 1, false],
  ])("%s", (_name, totalRungs, reached, firedRungs, expected) => {
    expect(
      isRecordOnly({ response: { reached_rung_micros: reached }, totalRungs, firedRungs }),
    ).toBe(expected);
  });
});
