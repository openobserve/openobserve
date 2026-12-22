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

import { raw, type TranslateFn } from "@/types/i18n";
import type { MetricStream } from "@/utils/metrics/metricFamily";

import {
  buildDbmLoadPanelSchema,
  buildDbmMetricsSections,
  DBM_LOAD_BREAKDOWNS,
  dbmLoadNoDataText,
  dbmMetricPrefixOf,
  dbmMetricSystemOf,
  dbmPromqlSelector,
  filterDbmMetricPanels,
  filterDbmMetricStreams,
  humanizeDbmMetricName,
  injectPromqlSelector,
  panelErrorIsForbidden,
  panelErrorIsStreamMissing,
  type DbmLoadBreakdown,
} from "./metricsPanels";

/** Key-echoing stub — the assertions read the KEY, not real copy. */
const t = ((key: string, params?: Record<string, unknown>) =>
  raw(params ? `${key}|${JSON.stringify(params)}` : key)) as unknown as TranslateFn;

const stream = (
  name: string,
  type: string,
  opts: { docs?: number; unit?: string; help?: string; stats?: boolean } = {},
): MetricStream => ({
  name,
  stream_type: "metrics",
  metrics_meta: {
    metric_type: type,
    metric_family_name: name,
    help: opts.help ?? "",
    unit: opts.unit ?? "",
  },
  ...(opts.stats === false ? {} : { stats: { doc_num: opts.docs ?? 100 } }),
});

const FLEET: MetricStream[] = [
  stream("postgresql_backends", "gauge"),
  stream("postgresql_connection_max", "gauge"),
  stream("postgresql_commits", "counter"),
  stream("postgresql_blks_hit", "counter"),
  stream("postgresql_blks_read", "counter"),
  stream("postgresql_temp_files", "counter"),
  stream("postgresql_wal_lag", "gauge"),
  stream("postgresql_database_locks", "gauge"),
  stream("mysql_threads", "gauge"),
  stream("mysql_buffer_pool_operations", "counter"),
  stream("http_requests_total", "counter"),
  stream("k8s_pod_cpu_usage", "gauge"),
];

const allPanels = (sections: ReturnType<typeof buildDbmMetricsSections>) => [
  ...sections.featured,
  ...sections.groups.flatMap((g) => g.panels),
];

const featuredQuery = (sections: ReturnType<typeof buildDbmMetricsSections>, key: string) =>
  sections.featured.find((p) => p.key === key)!.schema.queries[0].query;

describe("dbmMetricSystemOf", () => {
  it("maps stream prefixes to their engine", () => {
    expect(dbmMetricSystemOf("postgresql_backends")).toBe("postgresql");
    expect(dbmMetricSystemOf("mysql_threads")).toBe("mysql");
    expect(dbmMetricSystemOf("http_requests_total")).toBeNull();
  });
});

describe("filterDbmMetricStreams", () => {
  it("keeps only database-engine metric streams", () => {
    const names = filterDbmMetricStreams(FLEET).map((s) => s.name);
    expect(names).toContain("postgresql_backends");
    expect(names).toContain("mysql_threads");
    expect(names).not.toContain("http_requests_total");
    expect(names).not.toContain("k8s_pod_cpu_usage");
  });

  it("narrows to the scoped engine, treating mariadb as mysql's streams", () => {
    expect(
      filterDbmMetricStreams(FLEET, "postgresql").every((s) => s.name.startsWith("postgresql_")),
    ).toBe(true);
    expect(filterDbmMetricStreams(FLEET, "mariadb").map((s) => s.name)).toContain("mysql_threads");
    expect(filterDbmMetricStreams(FLEET, "mongodb")).toEqual([]);
  });
});

describe("dbmPromqlSelector", () => {
  it("matches the instance by bare host, tolerant of the receiver's port", () => {
    const sel = dbmPromqlSelector("postgresql_backends", {
      instance: "10.0.0.5:5432",
      namespace: "orders",
    });
    expect(sel).toBe(
      'service_instance_id=~"(\\\\[)?10\\\\.0\\\\.0\\\\.5(\\\\])?(:[0-9]+)?",postgresql_database_name="orders"',
    );
  });

  it("scopes a mysql stream by endpoint only — mysql metrics carry no database label", () => {
    const sel = dbmPromqlSelector("mysql_threads", { instance: "DB-1:3306", namespace: "orders" });
    expect(sel).toBe('mysql_instance_endpoint=~"(\\\\[)?db-1(\\\\])?(:[0-9]+)?"');
  });
});

describe("injectPromqlSelector", () => {
  it("fills empty selectors and appends to non-empty ones, only on named streams", () => {
    expect(
      injectPromqlSelector(
        "rate(postgresql_blks_hit{}[$__rate_interval])",
        ["postgresql_blks_hit"],
        'x="y"',
      ),
    ).toBe('rate(postgresql_blks_hit{x="y"}[$__rate_interval])');
    expect(
      injectPromqlSelector(
        "postgresql_blks_hit{} / postgresql_blks_read{}",
        ["postgresql_blks_hit"],
        'x="y"',
      ),
    ).toBe('postgresql_blks_hit{x="y"} / postgresql_blks_read{}');
  });
});

describe("panelErrorIsForbidden", () => {
  it("recognizes a 403 in either string or number form, and nothing else", () => {
    expect(panelErrorIsForbidden({ code: 403 })).toBe(true);
    expect(panelErrorIsForbidden({ code: "403" })).toBe(true);
    expect(panelErrorIsForbidden({ code: 500 })).toBe(false);
    expect(panelErrorIsForbidden({ code: "" })).toBe(false);
    expect(panelErrorIsForbidden(null)).toBe(false);
  });
});

describe("panelErrorIsStreamMissing", () => {
  it("recognizes the engine's missing-stream error by code or message", () => {
    expect(panelErrorIsStreamMissing({ code: 20002 })).toBe(true);
    expect(panelErrorIsStreamMissing({ code: "20002" })).toBe(true);
    expect(
      panelErrorIsStreamMissing({ code: 500, message: "Search stream not found: _o2_dbm_server" }),
    ).toBe(true);
  });

  it("rejects every other failure", () => {
    expect(panelErrorIsStreamMissing({ code: 403, message: "Unauthorized Access" })).toBe(false);
    expect(panelErrorIsStreamMissing({ code: 500, message: "Search SQL not valid" })).toBe(false);
    expect(panelErrorIsStreamMissing({ message: "" })).toBe(false);
    expect(panelErrorIsStreamMissing(null)).toBe(false);
  });
});

describe("humanizeDbmMetricName", () => {
  it("drops the engine prefix and reads as words", () => {
    expect(humanizeDbmMetricName("postgresql_bgwriter_buffers_allocated")).toBe(
      "Bgwriter buffers allocated",
    );
  });
});

describe("buildDbmMetricsSections — featured (curated triage roles)", () => {
  it("composes connections and its limit into ONE panel with two queries", () => {
    const sections = buildDbmMetricsSections(FLEET, {}, t);
    const panel = sections.featured.find((p) => p.key === "postgresql:connections")!;
    expect(panel.schema.queries).toHaveLength(2);
    expect(panel.schema.queries[0].query).toContain("postgresql_backends{");
    expect(panel.schema.queries[1].query).toContain("postgresql_connection_max{");
    // The limit is a reference series, one reading repeated — max, never sum.
    expect(panel.schema.queries[1].query).toContain("max");
    // No standalone flat-line limit panel.
    expect(sections.featured.map((p) => p.key)).not.toContain("postgresql:connectionLimit");
  });

  it("keeps connections a single query when no limit stream exists", () => {
    const noLimit = FLEET.filter((s) => s.name !== "postgresql_connection_max");
    const sections = buildDbmMetricsSections(noLimit, {}, t);
    const panel = sections.featured.find((p) => p.key === "postgresql:connections")!;
    expect(panel.schema.queries).toHaveLength(1);
  });

  it("charts a non-cumulative metric as a gauge, never rated", () => {
    const q = featuredQuery(buildDbmMetricsSections(FLEET, {}, t), "postgresql:connections");
    expect(q).not.toContain("rate(");
    expect(q).toContain("sum by (service_instance_id, postgresql_database_name)");
  });

  it("renders the postgres cache hit RATIO, not two raw counters", () => {
    const sections = buildDbmMetricsSections(FLEET, {}, t);
    const panel = sections.featured.find((p) => p.key === "postgresql:cacheHitRatio")!;
    const q = panel.schema.queries[0].query;
    expect(q).toContain("rate(postgresql_blks_hit{");
    expect(q).toContain("rate(postgresql_blks_read{");
    expect(q).toMatch(/\/\s*\(/); // hit / (hit + read)
    expect(panel.schema.config.unit).toBe("percent-1");
    const keys = sections.featured.map((p) => p.key);
    expect(keys).not.toContain("postgresql:cacheHit");
    expect(keys).not.toContain("postgresql:cacheRead");
  });

  it("uses the overlap-safe formula for mysql — read_requests INCLUDES the misses", () => {
    const q = featuredQuery(buildDbmMetricsSections(FLEET, {}, t), "mysql:cacheHitRatio");
    // ratio = 1 - reads/read_requests; hits/(hits+reads) would double-count.
    expect(q.trim().startsWith("1 -")).toBe(true);
    expect(q).toContain('operation="reads"');
    expect(q).toContain('operation="read_requests"');
  });

  it("skips the ratio panel when an operand stream is missing", () => {
    const noRead = FLEET.filter((s) => s.name !== "postgresql_blks_read");
    const keys = buildDbmMetricsSections(noRead, {}, t).featured.map((p) => p.key);
    expect(keys).not.toContain("postgresql:cacheHitRatio");
  });

  it("applies the catalog's narrowing filter and the scope selector together", () => {
    const sections = buildDbmMetricsSections(FLEET, { instance: "db-1" }, t);
    const q = featuredQuery(sections, "mysql:connections");
    expect(q).toContain('kind="connected"');
    expect(q).toContain('mysql_instance_endpoint=~"(\\\\[)?db-1(\\\\])?(:[0-9]+)?"');
  });

  it("titles panels by role and engine", () => {
    const panel = buildDbmMetricsSections(FLEET, {}, t).featured.find(
      (p) => p.key === "postgresql:cacheHitRatio",
    )!;
    expect(String(panel.title)).toContain("dbm.metrics.roles.cacheHitRatio");
    expect(String(panel.title)).toContain("PostgreSQL");
  });
});

describe("buildDbmMetricsSections — engine groups", () => {
  it("orders the long tail by triage relevance, not the alphabet", () => {
    const sections = buildDbmMetricsSections(FLEET, {}, t);
    const pg = sections.groups.find((g) => g.system === "postgresql")!;
    const keys = pg.panels.map((p) => p.key);
    // temp files and locks are slowness signals; commits is bookkeeping.
    expect(keys.indexOf("postgresql_temp_files")).toBeLessThan(keys.indexOf("postgresql_commits"));
    expect(keys.indexOf("postgresql_database_locks")).toBeLessThan(
      keys.indexOf("postgresql_commits"),
    );
    expect(keys.indexOf("postgresql_wal_lag")).toBeLessThan(keys.indexOf("postgresql_commits"));
  });

  it("humanizes titles and keeps the metric id reachable in the help line", () => {
    const commits = buildDbmMetricsSections(FLEET, {}, t)
      .groups.flatMap((g) => g.panels)
      .find((p) => p.key === "postgresql_commits")!;
    expect(String(commits.title)).toBe("Commits");
    expect(commits.help).toContain("postgresql_commits");
    expect(commits.schema.queries[0].config.promql_legend).not.toBe("");
  });

  it("drops known-empty streams but keeps streams with no stats", () => {
    const list = [
      stream("postgresql_backends", "gauge", { docs: 0 }),
      stream("postgresql_commits", "counter", { stats: false }),
    ];
    const keys = allPanels(buildDbmMetricsSections(list, {}, t)).map((p) => p.key);
    expect(keys).not.toContain("postgresql:connections");
    expect(keys).toContain("postgresql_commits");
  });

  it("skips remainder streams the section catalog already charts", () => {
    const sections = buildDbmMetricsSections(FLEET, {}, t, {
      excludeStreams: new Set(["postgresql_commits"]),
    });
    const keys = sections.groups.flatMap((g) => g.panels.map((p) => p.key));
    expect(keys).not.toContain("postgresql_commits");
    expect(keys).toContain("postgresql_temp_files");
  });

  it("scopes the whole tab to the selected engine", () => {
    const keys = allPanels(buildDbmMetricsSections(FLEET, { system: "mysql" }, t)).map(
      (p) => p.key,
    );
    expect(keys.every((k) => k.startsWith("mysql"))).toBe(true);
  });
});

describe("filterDbmMetricPanels", () => {
  it("matches title, key and help, case-insensitively; empty needle keeps all", () => {
    const sections = buildDbmMetricsSections(FLEET, {}, t);
    const pg = sections.groups.find((g) => g.system === "postgresql")!.panels;
    expect(filterDbmMetricPanels(pg, "")).toHaveLength(pg.length);
    const hits = filterDbmMetricPanels(pg, "TEMP");
    expect(hits.map((p) => p.key)).toEqual(["postgresql_temp_files"]);
    // The metric id in the help line is searchable even when the title differs.
    expect(filterDbmMetricPanels(pg, "postgresql_commits")).toHaveLength(1);
  });
});

describe("buildDbmLoadPanelSchema", () => {
  it("builds a line SQL panel over the server-vantage stream", () => {
    const schema = buildDbmLoadPanelSchema({});
    expect(schema.type).toBe("line");
    // A gap breaks the line; a dot still marks every real sample.
    expect(schema.config.connect_nulls).toBe(false);
    expect(schema.config.show_symbol).toBe(true);
    expect(schema.queryType).toBe("sql");
    const q = schema.queries[0];
    expect(q.customQuery).toBe(true);
    expect(q.fields.stream).toBe("_o2_dbm_server");
    expect(q.query).toContain("histogram(_timestamp)");
    expect(q.query).toContain("o2_dbm_kind = 'activity'");
  });

  it("normalizes to AVERAGE active sessions — zoom-invariant, poll-count denominator", () => {
    const q = buildDbmLoadPanelSchema({}).queries[0].query;
    // Per-poll counts summed over the bucket, divided by the bucket's polls —
    // counted via DENSE_RANK windows so the stream is scanned once, never by
    // a COUNT(DISTINCT) self-join that reads the same bytes twice.
    expect(q).toContain("DENSE_RANK() OVER (PARTITION BY ts ORDER BY poll)");
    expect(q).toContain("MAX(rnk) OVER (PARTITION BY ts) AS polls");
    expect(q).toContain("SUM(cnt) * 1.0 / MAX(polls)");
    expect(q).not.toContain("JOIN");
    // The search API caps results at 1000 rows unless the SQL carries a LIMIT.
    expect(q).toMatch(/LIMIT 30000$/);
  });

  it("excludes every idle state variant rather than allow-listing one engine's word", () => {
    const q = buildDbmLoadPanelSchema({}).queries[0].query;
    // MySQL has no 'active' state — an allow-list hid its CPU load entirely.
    expect(q).not.toContain("= 'active'");
    // 'idle in transaction' (and its aborted variant) wait on ClientRead and
    // painted a constant band of fake load; the prefix match excludes them all.
    expect(q).toContain("o2_dbm_session_state IS NULL OR o2_dbm_session_state NOT LIKE 'idle%'");
  });

  it("defaults the breakdown to wait event with NULL named CPU", () => {
    const q = buildDbmLoadPanelSchema({}).queries[0].query;
    expect(q).toContain("COALESCE(o2_dbm_wait_event, 'CPU')");
  });

  it("slices by query, database or user on request", () => {
    expect(buildDbmLoadPanelSchema({}, {}, "query").queries[0].query).toContain(
      "substr(o2_dbm_activity_query",
    );
    expect(buildDbmLoadPanelSchema({}, {}, "database").queries[0].query).toContain(
      "o2_dbm_database",
    );
    expect(buildDbmLoadPanelSchema({}, {}, "user").queries[0].query).toContain(
      "o2_dbm_session_user",
    );
  });

  it("groups the base scan by expressions, never by a SELECT alias a stream column can shadow", () => {
    // The shipped log recipes write a `ts` attribute; `GROUP BY ts` then binds
    // that column instead of the histogram alias and the planner rejects the query.
    for (const breakdown of ["waitEvent", "query", "database", "user"] as const) {
      const q = buildDbmLoadPanelSchema({}, {}, breakdown).queries[0].query;
      const base = /FROM "_o2_dbm_server" WHERE [\s\S]*? GROUP BY ([\s\S]*?)\) AS b\)/.exec(q);
      expect(base).not.toBeNull();
      expect(base![1]).toMatch(/^histogram\(_timestamp\), /);
      expect(base![1]).not.toMatch(/(^|,\s*)(ts|segment|poll|cnt)(\s*,|$)/);
    }
  });

  it("splices the scope with single quotes escaped into the one base scan", () => {
    const q = buildDbmLoadPanelSchema({
      system: "postgresql",
      instance: "db-1",
      namespace: "o'brien",
    }).queries[0].query;
    expect(q).toContain("o2_dbm_engine = 'postgresql'");
    expect(q).toContain("o2_dbm_database = 'o''brien'");
    // One scan feeds both the session counts and the poll denominator — a
    // second WHERE would mean the self-join (and its 2x scan) crept back.
    expect(q.split("o2_dbm_instance = 'db-1'")).toHaveLength(2);
  });
});

describe("buildDbmLoadPanelSchema — the stream's known columns", () => {
  const SCOPE = { system: "postgresql", instance: "db-1", namespace: "orders" };
  const OPTIONAL_COLUMNS = [
    "o2_dbm_session_state",
    "o2_dbm_wait_event",
    "o2_dbm_activity_query",
    "o2_dbm_fingerprint",
    "o2_dbm_database",
    "o2_dbm_session_user",
    "o2_dbm_engine",
    "o2_dbm_instance",
  ];
  const UNGATED_SQL =
    "SELECT ts, segment, SUM(cnt) * 1.0 / MAX(polls) AS sessions FROM " +
    "(SELECT ts, segment, cnt, MAX(rnk) OVER (PARTITION BY ts) AS polls FROM " +
    "(SELECT ts, segment, poll, cnt, DENSE_RANK() OVER (PARTITION BY ts ORDER BY poll) AS rnk FROM " +
    "(SELECT histogram(_timestamp) AS ts, COALESCE(o2_dbm_wait_event, 'CPU') AS segment, " +
    "o2_dbm_timestamp AS poll, COUNT(*) AS cnt " +
    "FROM \"_o2_dbm_server\" WHERE o2_dbm_kind = 'activity' AND " +
    "(o2_dbm_session_state IS NULL OR o2_dbm_session_state NOT LIKE 'idle%') AND " +
    "o2_dbm_engine = 'postgresql' AND o2_dbm_instance = 'db-1' AND o2_dbm_database = 'orders' " +
    "GROUP BY histogram(_timestamp), COALESCE(o2_dbm_wait_event, 'CPU'), o2_dbm_timestamp) AS b) AS w) AS x " +
    "GROUP BY ts, segment ORDER BY ts ASC LIMIT 30000";

  const loadSql = (
    columns: ReadonlySet<string> | null,
    breakdown: DbmLoadBreakdown = "waitEvent",
  ) => buildDbmLoadPanelSchema(SCOPE, {}, breakdown, columns).queries[0].query;

  it("reads a typed NULL in place of the columns the stream lacks, and keeps the load-bearing ones", () => {
    // Neither state nor wait event, and not the kind or poll columns either: those two are never rewritten.
    const q = loadSql(new Set(["o2_dbm_engine", "o2_dbm_instance", "o2_dbm_database"]));
    expect(q).not.toContain("o2_dbm_session_state");
    expect(q).not.toContain("o2_dbm_wait_event");
    expect(q).toContain(
      "(CAST(NULL AS VARCHAR) IS NULL OR CAST(NULL AS VARCHAR) NOT LIKE 'idle%')",
    );
    expect(q).toContain("COALESCE(CAST(NULL AS VARCHAR), 'CPU') AS segment");
    expect(q).toContain("o2_dbm_kind = 'activity'");
    expect(q).toContain("o2_dbm_timestamp AS poll");
    expect(q).toContain("o2_dbm_engine = 'postgresql'");
  });

  it.each(OPTIONAL_COLUMNS)(
    "swaps only %s, at each of its use sites, when the stream lacks it",
    (absent) => {
      const known = new Set(OPTIONAL_COLUMNS.filter((column) => column !== absent));
      for (const breakdown of DBM_LOAD_BREAKDOWNS) {
        const today = buildDbmLoadPanelSchema(SCOPE, {}, breakdown).queries[0].query;
        expect(loadSql(known, breakdown)).toBe(today.replaceAll(absent, "CAST(NULL AS VARCHAR)"));
      }
    },
  );

  it("leaves the SQL byte-identical while the columns are unknown", () => {
    expect(buildDbmLoadPanelSchema(SCOPE).queries[0].query).toBe(UNGATED_SQL);
    expect(loadSql(null)).toBe(UNGATED_SQL);
    expect(loadSql(new Set())).toBe(UNGATED_SQL);
    for (const breakdown of DBM_LOAD_BREAKDOWNS) {
      const today = buildDbmLoadPanelSchema(SCOPE, {}, breakdown).queries[0].query;
      expect(loadSql(null, breakdown)).toBe(today);
      expect(loadSql(new Set(), breakdown)).toBe(today);
    }
  });
});

const MSSQL_STREAMS: MetricStream[] = [
  stream("sqlserver_user_connection_count", "gauge"),
  stream("sqlserver_page_buffer_cache_hit_ratio", "gauge", { unit: "%" }),
  stream("sqlserver_batch_request_rate", "gauge", { unit: "{requests}/s" }),
  stream("sqlserver_batch_sql_compilation_rate", "gauge"),
  stream("sqlserver_batch_sql_recompilation_rate", "gauge"),
  stream("sqlserver_lock_wait_rate", "gauge"),
  stream("sqlserver_page_life_expectancy", "gauge", { unit: "s" }),
];

const MONGO_STREAMS: MetricStream[] = [
  stream("mongodb_connection_count", "gauge"),
  stream("mongodb_cache_operations", "counter"),
  stream("mongodb_operation_count", "counter"),
  stream("mongodb_operation_time", "counter", { unit: "ms" }),
  stream("mongodb_memory_usage", "gauge", { unit: "By" }),
  stream("mongodb_document_operation_count", "gauge"),
  stream("mongodb_network_io_receive", "gauge", { unit: "By" }),
  stream("mongodb_network_io_transmit", "gauge", { unit: "By" }),
  stream("mongodb_cursor_count", "gauge"),
  stream("mongodb_global_lock_time", "counter", { unit: "ms" }),
];

const ALL_ENGINES = [...FLEET, ...MSSQL_STREAMS, ...MONGO_STREAMS];

const panelByKey = (sections: ReturnType<typeof buildDbmMetricsSections>, key: string) =>
  allPanels(sections).find((p) => p.key === key)!;

const queriesOf = (sections: ReturnType<typeof buildDbmMetricsSections>, key: string) =>
  panelByKey(sections, key).schema.queries.map((q: { query: string }) => q.query);

describe("SQL Server and MongoDB streams", () => {
  it("map to their engines and prefixes", () => {
    expect(dbmMetricSystemOf("sqlserver_lock_wait_rate")).toBe("mssql");
    expect(dbmMetricSystemOf("mongodb_operation_count")).toBe("mongodb");
    expect(dbmMetricPrefixOf("mssql")).toBe("sqlserver_");
    expect(dbmMetricPrefixOf("mongodb")).toBe("mongodb_");
    expect(dbmMetricPrefixOf("mariadb")).toBe("mysql_");
    expect(dbmMetricPrefixOf("redis")).toBeNull();
  });

  it("scope by the identity columns the instance-health join uses", () => {
    expect(dbmPromqlSelector("sqlserver_lock_wait_rate", { instance: "mssql-docker" })).toBe(
      'host_name=~"(\\\\[)?mssql-docker(\\\\])?(:[0-9]+)?"',
    );
    expect(
      dbmPromqlSelector("mongodb_operation_count", { instance: "d3-mongo-rs", namespace: "admin" }),
    ).toBe('server_address=~"(\\\\[)?d3-mongo-rs(\\\\])?(:[0-9]+)?"');
  });
});

describe("buildDbmMetricsSections — SQL Server", () => {
  const sections = buildDbmMetricsSections(MSSQL_STREAMS, { system: "mssql" }, t);

  it("features connections and the published hit percentage as-is", () => {
    expect(sections.featured.map((p) => p.key)).toEqual([
      "mssql:connections",
      "mssql:cacheHitRatio",
    ]);
    expect(queriesOf(sections, "mssql:connections")).toEqual([
      "max by (host_name) (sqlserver_user_connection_count{})",
    ]);
    const ratio = panelByKey(sections, "mssql:cacheHitRatio");
    expect(ratio.schema.queries[0].query).toBe(
      "max by (host_name) (sqlserver_page_buffer_cache_hit_ratio{})",
    );
    expect(ratio.schema.config.unit).toBe("percent");
  });

  it("charts the curated panels in order, rating the cumulative *_rate counters", () => {
    expect(sections.groups.map((g) => g.system)).toEqual(["mssql"]);
    expect(sections.groups[0].panels.map((p) => p.key)).toEqual([
      "mssql:batchRequests",
      "mssql:compilations",
      "mssql:lockWaits",
      "mssql:pageLifeExpectancy",
    ]);
    expect(queriesOf(sections, "mssql:batchRequests")).toEqual([
      "sum by (host_name) (rate(sqlserver_batch_request_rate{}[$__rate_interval]))",
    ]);
    expect(queriesOf(sections, "mssql:compilations")).toEqual([
      "sum(rate(sqlserver_batch_sql_compilation_rate{}[$__rate_interval]))",
      "sum(rate(sqlserver_batch_sql_recompilation_rate{}[$__rate_interval]))",
    ]);
    expect(queriesOf(sections, "mssql:pageLifeExpectancy")).toEqual([
      "min by (host_name) (sqlserver_page_life_expectancy{})",
    ]);
    expect(panelByKey(sections, "mssql:batchRequests").schema.config.unit).toBe("req-per-sec");
    expect(panelByKey(sections, "mssql:pageLifeExpectancy").schema.config.unit).toBe("seconds");
    expect(
      panelByKey(sections, "mssql:compilations").schema.queries.map(
        (q: { config: { promql_legend: string } }) => q.config.promql_legend,
      ),
    ).toEqual(["dbm.metrics.legends.compilations", "dbm.metrics.legends.recompilations"]);
  });

  it("splices the instance into every selector and names the missing data", () => {
    const scoped = buildDbmMetricsSections(
      MSSQL_STREAMS,
      { system: "mssql", instance: "mssql-docker" },
      t,
    );
    for (const panel of allPanels(scoped)) {
      for (const q of panel.schema.queries) expect(q.query).toContain('host_name=~"');
      expect(panel.schema.config.no_data_text).toContain("dbm.metrics.noSeries.instance");
      expect(panel.schema.config.no_data_text).toContain("mssql-docker");
    }
    expect(panelByKey(scoped, "mssql:lockWaits").schema.config.no_data_text).toContain(
      "sqlserver_lock_wait_rate",
    );
  });

  it("skips a curated panel whose stream the org does not ship", () => {
    const partial = MSSQL_STREAMS.filter(
      (s) => s.name !== "sqlserver_batch_sql_recompilation_rate",
    );
    const keys = allPanels(buildDbmMetricsSections(partial, { system: "mssql" }, t)).map(
      (p) => p.key,
    );
    expect(keys).not.toContain("mssql:compilations");
    // The surviving half still charts, through the seeded remainder.
    expect(keys).toContain("sqlserver_batch_sql_compilation_rate");
  });
});

describe("buildDbmMetricsSections — MongoDB", () => {
  const sections = buildDbmMetricsSections(MONGO_STREAMS, { system: "mongodb" }, t);

  it("features current vs available connections and the disjoint hit ratio", () => {
    expect(sections.featured.map((p) => p.key)).toEqual([
      "mongodb:connections",
      "mongodb:cacheHitRatio",
    ]);
    const conn = panelByKey(sections, "mongodb:connections").schema.queries;
    expect(conn.map((q: { query: string }) => q.query)).toEqual([
      'max by (server_address) (mongodb_connection_count{type="current"})',
      'max by (server_address) (mongodb_connection_count{type="available"})',
    ]);
    expect(conn[1].config.promql_legend).toBe("dbm.metrics.legends.available");
    const ratio = queriesOf(sections, "mongodb:cacheHitRatio")[0];
    expect(ratio).toContain('mongodb_cache_operations{type="hit"}');
    expect(ratio).toContain('mongodb_cache_operations{type="miss"}');
    expect(ratio).toMatch(/\/ \(.*\+.*\)$/);
  });

  it("rates every counter, deduplicates per-namespace repeats, and labels units", () => {
    expect(sections.groups[0].panels.map((p) => p.key)).toEqual([
      "mongodb:operations",
      "mongodb:operationLatency",
      "mongodb:cacheOperations",
      "mongodb:memory",
      "mongodb:documentOperations",
      "mongodb:network",
      "mongodb_global_lock_time",
      "mongodb_cursor_count",
    ]);
    expect(queriesOf(sections, "mongodb:operations")).toEqual([
      "sum by (operation) (rate(mongodb_operation_count{}[5m]))",
    ]);
    expect(queriesOf(sections, "mongodb:operationLatency")[0]).toBe(
      "sum by (operation) (rate(mongodb_operation_time{}[5m])) / " +
        "sum by (operation) (rate(mongodb_operation_count{}[5m]))",
    );
    expect(queriesOf(sections, "mongodb:memory")[0]).toContain(
      "max by (server_address, type) (mongodb_memory_usage{})",
    );
    expect(queriesOf(sections, "mongodb:documentOperations")[0]).toContain(
      "max by (server_address, operation) (rate(mongodb_document_operation_count{}",
    );
    expect(queriesOf(sections, "mongodb:network")).toEqual([
      "sum(rate(mongodb_network_io_receive{}[5m]))",
      "sum(rate(mongodb_network_io_transmit{}[5m]))",
    ]);
    const unit = (key: string) => panelByKey(sections, key).schema.config.unit;
    expect(unit("mongodb:operations")).toBe("ops-per-sec");
    expect(unit("mongodb:operationLatency")).toBe("milliseconds");
    expect(unit("mongodb:memory")).toBe("bytes");
    expect(unit("mongodb:network")).toBe("bytes-per-sec");
    expect(panelByKey(sections, "mongodb:network").schema.config.no_data_text).toContain(
      "dbm.metrics.noSeries.any",
    );
  });

  it("rates over a window the once-a-minute scrape can fill", () => {
    for (const panel of allPanels(sections)) {
      for (const q of panel.schema.queries) expect(q.query).not.toContain("$__rate_interval");
    }
    expect(queriesOf(sections, "mongodb:cacheHitRatio")[0]).toContain(
      'rate(mongodb_cache_operations{type="hit"}[5m])',
    );
  });

  it("scopes by server_address and never by namespace", () => {
    const scoped = buildDbmMetricsSections(
      MONGO_STREAMS,
      { system: "mongodb", instance: "d3-mongo-rs", namespace: "admin" },
      t,
    );
    for (const q of queriesOf(scoped, "mongodb:operations")) {
      expect(q).toContain('server_address=~"');
      expect(q).not.toContain("db_namespace");
    }
  });
});

describe("buildDbmMetricsSections — engine isolation", () => {
  const engineOf = (key: string) => key.split(":")[0].split("_")[0];

  it("shows only the scoped engine's panels", () => {
    for (const [system, prefix] of [
      ["mssql", "sqlserver"],
      ["mongodb", "mongodb"],
      ["mysql", "mysql"],
    ] as const) {
      const sections = buildDbmMetricsSections(ALL_ENGINES, { system }, t);
      expect(allPanels(sections).length).toBeGreaterThan(0);
      for (const g of sections.groups) expect(g.system).toBe(system);
      for (const panel of allPanels(sections)) {
        expect([system, prefix]).toContain(engineOf(panel.key));
      }
    }
  });

  it("leaves the PostgreSQL and MySQL panels exactly as before", () => {
    const before = buildDbmMetricsSections(FLEET, {}, t);
    const after = buildDbmMetricsSections(ALL_ENGINES, {}, t);
    const legacy = (s: ReturnType<typeof buildDbmMetricsSections>) =>
      allPanels(s).filter((p) => /^(postgresql|mysql)/.test(p.key));
    expect(legacy(after)).toEqual(legacy(before));
    for (const panel of legacy(after)) expect(panel.schema.config.no_data_text).toBeUndefined();
    expect(after.groups.map((g) => g.system)).toEqual(["postgresql", "mssql", "mongodb"]);
  });
});

describe("dbmLoadNoDataText", () => {
  it("names the activity stream for the new engines only", () => {
    expect(dbmLoadNoDataText({ system: "mongodb", instance: "d3-mongo-rs" }, t)).toContain(
      "_o2_dbm_server",
    );
    expect(dbmLoadNoDataText({ system: "mssql" }, t)).toContain("dbm.metrics.noSeries.any");
    expect(dbmLoadNoDataText({ system: "postgresql" }, t)).toBeUndefined();
    expect(dbmLoadNoDataText({ system: "mysql" }, t)).toBeUndefined();
    expect(dbmLoadNoDataText({}, t)).toBeUndefined();
    const schema = buildDbmLoadPanelSchema({ system: "mongodb" }, { noDataText: "x" });
    expect(schema.config.no_data_text).toBe("x");
    expect(buildDbmLoadPanelSchema({}).config.no_data_text).toBeUndefined();
  });
});

const ORACLE_STREAMS: MetricStream[] = [
  stream("oracledb_processes_usage", "gauge"),
  stream("oracledb_processes_limit", "gauge"),
  stream("oracledb_logical_reads", "counter"),
  stream("oracledb_physical_reads", "counter"),
  stream("oracledb_enqueue_deadlocks", "counter"),
  stream("oracledb_executions", "counter"),
  stream("oracledb_user_commits", "counter"),
  stream("oracledb_user_rollbacks", "counter"),
  stream("oracledb_parse_calls", "counter"),
  stream("oracledb_hard_parses", "counter"),
  stream("oracledb_sessions_usage", "gauge"),
  stream("oracledb_pga_memory", "counter", { unit: "By" }),
  stream("oracledb_tablespace_size_usage", "gauge", { unit: "By" }),
  stream("oracledb_cpu_time", "counter", { unit: "s" }),
];

const CLICKHOUSE_STREAMS: MetricStream[] = [
  stream("clickhousemetrics_tcpconnection", "gauge"),
  stream("clickhousemetrics_httpconnection", "gauge"),
  stream("clickhouseprofileevents_markcachehits", "counter"),
  stream("clickhouseprofileevents_markcachemisses", "counter"),
  stream("clickhouseprofileevents_query", "counter"),
  stream("clickhouseprofileevents_failedquery", "counter"),
  stream("clickhousemetrics_query", "gauge"),
  stream("clickhouseprofileevents_selectedrows", "counter"),
  stream("clickhouseprofileevents_insertedrows", "counter"),
  stream("clickhousemetrics_memorytracking", "gauge"),
  stream("clickhouseasyncmetrics_maxpartcountforpartition", "gauge"),
  stream("clickhouseprofileevents_delayedinserts", "counter"),
  stream("clickhouseprofileevents_rejectedinserts", "counter"),
  stream("clickhousemetrics_merge", "gauge"),
  stream("clickhouseasyncmetrics_replicasmaxabsolutedelay", "gauge"),
  stream("clickhouseasyncmetrics_uptime", "gauge"),
  stream("clickhouseerrormetric_timeout_exceeded", "counter"),
];

describe("Oracle and ClickHouse streams", () => {
  it("map to their engines and prefixes", () => {
    expect(dbmMetricSystemOf("oracledb_executions")).toBe("oracle");
    expect(dbmMetricSystemOf("clickhouseasyncmetrics_uptime")).toBe("clickhouse");
    expect(dbmMetricPrefixOf("oracle")).toBe("oracledb_");
    expect(dbmMetricPrefixOf("clickhouse")).toBe("clickhouse");
  });

  it("scope by the identity columns the instance-health join uses", () => {
    expect(dbmPromqlSelector("oracledb_executions", { instance: "d4-oracle" })).toBe(
      'host_name=~"(\\\\[)?d4-oracle(\\\\])?(:[0-9]+)?"',
    );
    expect(dbmPromqlSelector("clickhousemetrics_query", { instance: "d4-ch" })).toBe(
      'service_instance_id=~"(\\\\[)?d4-ch(\\\\])?(:[0-9]+)?"',
    );
  });
});

describe("buildDbmMetricsSections — Oracle", () => {
  const sections = buildDbmMetricsSections(ORACLE_STREAMS, { system: "oracle" }, t);

  it("features processes against their limit, the overlapping hit ratio and deadlocks", () => {
    expect(sections.featured.map((p) => p.key)).toEqual([
      "oracle:connections",
      "oracle:cacheHitRatio",
      "oracle:deadlocks",
    ]);
    expect(queriesOf(sections, "oracle:connections")).toEqual([
      "max by (host_name) (oracledb_processes_usage{})",
      "max by (host_name) (oracledb_processes_limit{})",
    ]);
    expect(panelByKey(sections, "oracle:deadlocks").schema.queries[0].config.promql_legend).toBe(
      "{host_name}",
    );
    expect(featuredQuery(sections, "oracle:cacheHitRatio")).toBe(
      "1 - sum(rate(oracledb_physical_reads{}[$__rate_interval])) / " +
        "sum(rate(oracledb_logical_reads{}[$__rate_interval]))",
    );
  });

  it("charts the curated panels in order, then seeds the remainder", () => {
    expect(sections.groups.map((g) => g.system)).toEqual(["oracle"]);
    const keys = sections.groups[0].panels.map((p) => p.key);
    expect(keys.slice(0, 7)).toEqual([
      "oracle:executions",
      "oracle:transactions",
      "oracle:parses",
      "oracle:reads",
      "oracle:sessions",
      "oracle:pgaMemory",
      "oracle:tablespaceUsage",
    ]);
    expect(keys.slice(7)).toEqual(["oracledb_cpu_time"]);
    expect(queriesOf(sections, "oracle:sessions")).toEqual([
      "sum by (session_status) (oracledb_sessions_usage{})",
    ]);
  });
});

describe("buildDbmMetricsSections — ClickHouse", () => {
  const sections = buildDbmMetricsSections(CLICKHOUSE_STREAMS, { system: "clickhouse" }, t);

  it("features native + HTTP connections as one series and the mark cache ratio", () => {
    expect(sections.featured.map((p) => p.key)).toEqual([
      "clickhouse:connections",
      "clickhouse:cacheHitRatio",
    ]);
    expect(queriesOf(sections, "clickhouse:connections")).toEqual([
      "max by (service_instance_id) (clickhousemetrics_tcpconnection{}) + " +
        "max by (service_instance_id) (clickhousemetrics_httpconnection{})",
    ]);
    expect(featuredQuery(sections, "clickhouse:cacheHitRatio")).toContain(
      "clickhouseprofileevents_markcachehits",
    );
  });

  it("charts only the curated panels, never one per exported stream", () => {
    expect(sections.groups[0].panels.map((p) => p.key)).toEqual([
      "clickhouse:queries",
      "clickhouse:runningQueries",
      "clickhouse:rows",
      "clickhouse:memory",
      "clickhouse:maxParts",
      "clickhouse:insertThrottling",
      "clickhouse:merges",
      "clickhouse:replicaDelay",
    ]);
  });

  it("scopes every query to the instance", () => {
    const scoped = buildDbmMetricsSections(
      CLICKHOUSE_STREAMS,
      { system: "clickhouse", instance: "d4-ch" },
      t,
    );
    for (const panel of allPanels(scoped)) {
      for (const q of panel.schema.queries) expect(q.query).toContain('service_instance_id=~"');
    }
  });
});

describe("buildDbmMetricsSections — every engine together", () => {
  const EVERY = [...ALL_ENGINES, ...ORACLE_STREAMS, ...CLICKHOUSE_STREAMS];

  it("keeps the earlier engines' panels unchanged", () => {
    const before = buildDbmMetricsSections(ALL_ENGINES, {}, t);
    const after = buildDbmMetricsSections(EVERY, {}, t);
    const earlier = (s: ReturnType<typeof buildDbmMetricsSections>) =>
      allPanels(s).filter((p) => !/^(oracle|clickhouse)/.test(p.key));
    expect(earlier(after)).toEqual(earlier(before));
    expect(after.groups.map((g) => g.system)).toEqual([
      "postgresql",
      "mssql",
      "mongodb",
      "oracle",
      "clickhouse",
    ]);
  });

  it("shows only the scoped engine's panels", () => {
    for (const [system, prefix] of [
      ["oracle", "oracledb"],
      ["clickhouse", "clickhouse"],
    ] as const) {
      const sections = buildDbmMetricsSections(EVERY, { system }, t);
      for (const g of sections.groups) expect(g.system).toBe(system);
      for (const panel of allPanels(sections)) {
        expect([system, prefix]).toContain(panel.key.split(":")[0].split("_")[0]);
      }
    }
  });
});
