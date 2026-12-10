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

import { describe, expect, it, vi } from "vitest";

import {
  DBM_METRIC_STREAM_NAMES,
  collectInstanceMetrics,
  foldServerInstanceMetrics,
  type DbmMetricStreamReader,
} from "./instanceMetricsRead";
import {
  DBM_INSTANCE_METRICS,
  MIN_CACHE_LOOKUPS,
  MIN_CACHE_LOOKUPS_PER_MINUTE,
  type DbmMetricRole,
} from "./instanceMetrics";
import { healthIssues } from "./healthIssues";
import { unionFleetRows } from "./fleetRows";

const WINDOW = { startTime: 1_000_000, endTime: 2_000_000 };

/**
 * A reader that answers per stream. Anything not named returns no rows, which
 * is what a stream the user never enabled actually looks like.
 */
const readerFor = (byStream: Record<string, unknown[]>): DbmMetricStreamReader =>
  vi.fn(async (stream: string) => byStream[stream] ?? []);

const pgBackends = (host: string, value: number, ts = 1) => ({
  service_instance_id: `${host}:5432`,
  value,
  _timestamp: ts,
});

// ── the failure posture, which is the whole contract ─────────────────────────
//
// "Absent stream, missing metric or unreadable stream ⇒ the column renders
// empty and the page behaves exactly as today. Metrics must never block or
// degrade the query view." Four of the six Postgres metrics are disabled
// upstream by default, so a missing stream is the COMMON case, not the edge.

describe("DBM_METRIC_STREAM_NAMES", () => {
  // Callers prefetch schemas by this list, and the existing-streams filter
  // skips anything not in it — a stream missing here is never read at all,
  // however correct its catalog spec is.
  it("includes the MySQL connection-limit stream the limits recipe fills", () => {
    expect(DBM_METRIC_STREAM_NAMES).toContain("mysql_connection_max");
  });

  it("names every stream in the catalog exactly once", () => {
    const streams = DBM_INSTANCE_METRICS.map((spec) => spec.stream);
    expect([...DBM_METRIC_STREAM_NAMES].sort()).toEqual([...new Set(streams)].sort());
  });
});

describe("collectInstanceMetrics", () => {
  it("returns the instances a readable stream reported", async () => {
    const read = readerFor({ postgresql_backends: [pgBackends("pgprod-1", 20)] });
    const result = await collectInstanceMetrics(read, WINDOW);
    expect(result.metricsByKey.get("postgresql|pgprod-1")?.connections?.latest).toBe(20);
  });

  it("never rejects when a stream read fails", async () => {
    const read: DbmMetricStreamReader = vi.fn(async () => {
      throw new Error("stream not found");
    });
    await expect(collectInstanceMetrics(read, WINDOW)).resolves.toBeDefined();
  });

  // The one that matters: a 404 on `postgresql_deadlocks` (disabled upstream by
  // default) must not take the connections column down with it.
  it("keeps the streams that read when one of them fails", async () => {
    const read: DbmMetricStreamReader = vi.fn(async (stream: string) => {
      if (stream === "postgresql_deadlocks") throw new Error("stream not found");
      if (stream === "postgresql_backends") return [pgBackends("pgprod-1", 20)];
      return [];
    });
    const result = await collectInstanceMetrics(read, WINDOW);
    expect(result.metricsByKey.get("postgresql|pgprod-1")?.connections?.latest).toBe(20);
    expect(result.metricsByKey.get("postgresql|pgprod-1")?.deadlocks).toBeUndefined();
  });

  it("reports an empty result rather than throwing when every stream fails", async () => {
    const read: DbmMetricStreamReader = vi.fn(async () => {
      throw new Error("no permission");
    });
    const result = await collectInstanceMetrics(read, WINDOW);
    expect(result.metricsByKey.size).toBe(0);
  });

  // A stream that ERRORED and a stream that returned no rows must not land in
  // the same bucket: the first is "we could not look", the second is "we
  // looked and there was nothing". The row's tooltip names a different cause
  // for each, so collapsing them sends the user to fix the wrong thing.
  //
  // Asserted as the EXACT set, not with `toContain`: a collector that marks
  // every stream failed also "contains" the one that did.
  it("separates the streams that failed from the ones that were simply empty", async () => {
    const read: DbmMetricStreamReader = vi.fn(async (stream: string) => {
      if (stream === "postgresql_backends") throw new Error("boom");
      return [];
    });
    const result = await collectInstanceMetrics(read, WINDOW);
    expect(result.failedStreams).toEqual(["postgresql_backends"]);
  });

  it("reports no failed streams when every read succeeded, however empty", async () => {
    const result = await collectInstanceMetrics(readerFor({}), WINDOW);
    expect(result.failedStreams).toEqual([]);
  });

  it("merges the roles of one instance read from several streams", async () => {
    const read = readerFor({
      postgresql_backends: [pgBackends("pgprod-1", 20)],
      postgresql_connection_max: [
        { service_instance_id: "pgprod-1:5432", value: 100, _timestamp: 1 },
      ],
    });
    const result = await collectInstanceMetrics(read, WINDOW);
    const set = result.metricsByKey.get("postgresql|pgprod-1");
    expect(set?.connections?.latest).toBe(20);
    expect(set?.connectionLimit?.latest).toBe(100);
  });

  // The seam the SQL and the fold each pass in isolation and fail together.
  // The reader is handed rows shaped by the builder's OWN projection, so a
  // column the fold needs but the SELECT list omits is caught here and only
  // here — and its absence made every MySQL instance permanently blank.
  it("folds MySQL rows shaped exactly as its own SQL would return them", async () => {
    const read: DbmMetricStreamReader = vi.fn(async (stream: string, sql: string) => {
      if (stream !== "mysql_threads") return [];
      // Only the columns this query actually selects — nothing else exists.
      const projection = sql
        .slice(sql.search(/SELECT/i) + "SELECT".length, sql.search(/FROM/i))
        .split(",")
        .map((column) => column.trim());
      const full: Record<string, unknown> = {
        _timestamp: 1,
        value: 20,
        mysql_instance_endpoint: "myprod-1:3306",
        kind: "connected",
      };
      return [Object.fromEntries(projection.map((column) => [column, full[column]]))];
    });
    const result = await collectInstanceMetrics(read, WINDOW);
    expect(result.metricsByKey.get("mysql|myprod-1")?.connections?.latest).toBe(20);
  });

  // The same seam, for the columns the fold GROUPS on rather than filters on.
  // Postgres emits one row per database per scrape; if `postgresql_database_name` is not
  // projected, every database collapses into one series, same-timestamp rows
  // overwrite each other, and an instance running 5 + 7 backends reports 7 —
  // which against a limit of 10 renders a calm 70% for a database 20% OVER its
  // connection limit.
  it("sums an instance's databases from rows shaped as its own SQL returns them", async () => {
    const read: DbmMetricStreamReader = vi.fn(async (stream: string, sql: string) => {
      if (stream !== "postgresql_backends") return [];
      const projection = sql
        .slice(sql.search(/SELECT/i) + "SELECT".length, sql.search(/FROM/i))
        .split(",")
        .map((column) => column.trim());
      const shape = (full: Record<string, unknown>) =>
        Object.fromEntries(projection.map((column) => [column, full[column]]));
      return [
        shape({
          _timestamp: 2,
          value: 5,
          service_instance_id: "a:5432",
          postgresql_database_name: "app",
        }),
        shape({
          _timestamp: 2,
          value: 7,
          service_instance_id: "a:5432",
          postgresql_database_name: "jobs",
        }),
      ];
    });
    const result = await collectInstanceMetrics(read, WINDOW);
    expect(result.metricsByKey.get("postgresql|a")?.connections?.latest).toBe(12);
  });

  // The SQL asks for newest first so a server row cap costs the oldest
  // readings. The fold has to put them back in time order, or the "latest"
  // figure is the window's first reading and the strip runs backwards.
  it("reads the newest value as current from a newest-first response", async () => {
    const read: DbmMetricStreamReader = vi.fn(async (stream: string) =>
      stream === "postgresql_backends"
        ? [
            pgBackends("pgprod-1", 42, 3),
            pgBackends("pgprod-1", 20, 2),
            pgBackends("pgprod-1", 5, 1),
          ]
        : [],
    );
    const result = await collectInstanceMetrics(read, WINDOW);
    const connections = result.metricsByKey.get("postgresql|pgprod-1")?.connections;
    expect(connections?.latest).toBe(42);
    expect(connections?.series).toEqual([5, 20, 42]);
  });

  it("keeps two instances of one engine apart", async () => {
    const read = readerFor({
      postgresql_backends: [pgBackends("a", 10), pgBackends("b", 90)],
    });
    const result = await collectInstanceMetrics(read, WINDOW);
    expect(result.metricsByKey.get("postgresql|a")?.connections?.latest).toBe(10);
    expect(result.metricsByKey.get("postgresql|b")?.connections?.latest).toBe(90);
  });

  // Eight simultaneous searches saturate the browser's per-origin connection
  // pool, so anything the user does next — expanding a row, changing the range
  // — queues behind them. That is the query view degraded by the metrics read,
  // which the requirement forbids even though nothing is technically blocked.
  it("keeps only a few reads in flight at once", async () => {
    let inFlight = 0;
    let peak = 0;
    const read: DbmMetricStreamReader = vi.fn(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return [];
    });
    await collectInstanceMetrics(read, WINDOW);
    expect(peak).toBeLessThanOrEqual(3);
  });

  it("still reads every stream despite the limit", async () => {
    const read = readerFor({});
    await collectInstanceMetrics(read, WINDOW);
    expect((read as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(DBM_INSTANCE_METRICS.length);
  });

  /**
   * Once per SPEC, not once per stream. MySQL's two cache roles share
   * `mysql_buffer_pool_operations` and are separated by a `filter` on the
   * `operation` dimension, so each needs its own query — deduplicating by
   * stream here would read one operation and hand the same rows to both roles,
   * making the hit ratio `1 - x/x = 0` on every MySQL instance.
   */
  it("reads once per catalog spec, including specs that share a stream", async () => {
    const read = readerFor({});
    await collectInstanceMetrics(read, WINDOW);
    const streamsRead = (read as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    const expected = DBM_INSTANCE_METRICS.map((s) => s.stream);
    expect(streamsRead.slice().sort()).toEqual(expected.slice().sort());

    const shared = streamsRead.filter((s) => s === "mysql_buffer_pool_operations");
    expect(shared).toHaveLength(2);
  });

  // Every call, not one spot-check: a collector that builds the SQL once and
  // reuses it for all eight streams reads the same stream eight times, and the
  // seven metrics that never arrive are indistinguishable from seven the user
  // did not enable.
  it("hands each stream its OWN SQL and the selected window", async () => {
    const read = readerFor({});
    await collectInstanceMetrics(read, WINDOW);
    const calls = (read as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.length).toBeGreaterThan(1);
    for (const [stream, sql, window] of calls) {
      expect(sql).toContain(`FROM "${stream}"`);
      expect(window).toEqual(WINDOW);
    }
  });

  // A stream that resolves to something other than an array (a shape change, a
  // proxy returning an error object with a 200) must be treated as no rows
  // rather than crashing the fold.
  it("treats a non-array response as no rows", async () => {
    const read: DbmMetricStreamReader = vi.fn(
      async () => undefined as unknown as Record<string, unknown>[],
    );
    const result = await collectInstanceMetrics(read, WINDOW);
    expect(result.metricsByKey.size).toBe(0);
  });

  // ── the catalog filter ───────────────────────────────────────────────────
  //
  // Four of the eight metrics are disabled upstream by default, so most
  // deployments are missing most of the catalog. Sweeping streams the catalog
  // says are absent collected the same six 400s on every load, forever.

  it("queries only the streams the catalog says exist", async () => {
    const read = readerFor({});
    await collectInstanceMetrics(read, WINDOW, {
      existingStreams: new Set(["postgresql_backends", "mysql_threads"]),
    });
    const streamsRead = (read as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(streamsRead.slice().sort()).toEqual(["mysql_threads", "postgresql_backends"]);
  });

  it("reports a catalog-absent stream as absent, not failed", async () => {
    const read = readerFor({});
    const result = await collectInstanceMetrics(read, WINDOW, {
      existingStreams: new Set(["postgresql_backends"]),
    });
    // Not queried ⇒ nothing reported, and NOT "could not be read": the stream
    // does not exist, which is the ordinary not-enabled case.
    expect(result.failedStreams).toEqual([]);
  });

  it("sweeps everything when the catalog is unknown or empty", async () => {
    for (const catalog of [null, new Set<string>()]) {
      const read = readerFor({});
      await collectInstanceMetrics(read, WINDOW, { existingStreams: catalog });
      expect((read as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(
        DBM_INSTANCE_METRICS.length,
      );
    }
  });

  // ── the optional-column fallback ─────────────────────────────────────────
  //
  // Seen live: a stream that exists whose collector does not emit the
  // per-database label — `unknown field 'postgresql_database_name'`. The split is the
  // optional part of the projection; the health signal must survive it.

  it("retries a failed read once without the optional series columns", async () => {
    const read: DbmMetricStreamReader = vi.fn(async (stream, sql) => {
      if (stream !== "postgresql_backends") return [];
      if (sql.includes("postgresql_database_name"))
        throw new Error("unknown field 'postgresql_database_name'");
      return [pgBackends("pgprod-1", 20)];
    });
    const result = await collectInstanceMetrics(read, WINDOW);
    expect(result.metricsByKey.get("postgresql|pgprod-1")?.connections?.latest).toBe(20);
    expect(result.failedStreams).not.toContain("postgresql_backends");
    const retrySql = (read as ReturnType<typeof vi.fn>).mock.calls
      .filter((c) => c[0] === "postgresql_backends")
      .map((c) => c[1] as string);
    expect(retrySql).toHaveLength(2);
    expect(retrySql[1]).not.toContain("postgresql_database_name");
  });

  it("marks the stream failed when the stripped retry fails too", async () => {
    const read: DbmMetricStreamReader = vi.fn(async (stream) => {
      if (stream === "postgresql_backends") throw new Error("permission denied");
      return [];
    });
    const result = await collectInstanceMetrics(read, WINDOW);
    expect(result.failedStreams).toContain("postgresql_backends");
    // One retry, not a loop.
    const calls = (read as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => c[0] === "postgresql_backends",
    );
    expect(calls).toHaveLength(2);
  });

  // ── schema-driven projection ─────────────────────────────────────────────
  //
  // The spec's column names are a claim about the collector, and the claim has
  // been wrong before. When the caller supplies the stream's real fields the
  // SQL is built from the intersection, so a renamed optional column costs the
  // split — never a 400 — and a renamed load-bearing column costs the stream
  // without wasting the request.

  it("drops an optional column the schema does not carry, without a retry", async () => {
    const read = readerFor({ postgresql_backends: [pgBackends("pgprod-1", 20)] });
    const result = await collectInstanceMetrics(read, WINDOW, {
      fieldsByStream: new Map([
        ["postgresql_backends", new Set(["_timestamp", "value", "service_instance_id"])],
      ]),
    });
    expect(result.metricsByKey.get("postgresql|pgprod-1")?.connections?.latest).toBe(20);
    const calls = (read as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => c[0] === "postgresql_backends",
    );
    // First attempt already correct: no field the stream lacks, no retry.
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).not.toContain("postgresql_database_name");
  });

  it("keeps the full projection when the schema carries every column", async () => {
    const read = readerFor({});
    await collectInstanceMetrics(read, WINDOW, {
      fieldsByStream: new Map([
        [
          "postgresql_backends",
          new Set(["_timestamp", "value", "service_instance_id", "postgresql_database_name"]),
        ],
      ]),
    });
    const calls = (read as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => c[0] === "postgresql_backends",
    );
    expect(calls[0][1]).toContain("postgresql_database_name");
  });

  it("marks a stream failed without querying when its identity column is gone", async () => {
    const read = readerFor({});
    const result = await collectInstanceMetrics(read, WINDOW, {
      fieldsByStream: new Map([["postgresql_backends", new Set(["_timestamp", "value"])]]),
    });
    // Identity is load-bearing: without it the fold cannot key instances, so
    // the request would only buy rows we must discard.
    expect(result.failedStreams).toContain("postgresql_backends");
    const calls = (read as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => c[0] === "postgresql_backends",
    );
    expect(calls).toHaveLength(0);
  });

  it("marks a stream failed without querying when its filter column is gone", async () => {
    const read = readerFor({});
    const result = await collectInstanceMetrics(read, WINDOW, {
      fieldsByStream: new Map([
        ["mysql_threads", new Set(["_timestamp", "value", "mysql_instance_endpoint"])],
      ]),
    });
    // mysql.threads carries several kinds in one stream; unfiltered, the
    // numbers would be real but mean the wrong thing.
    expect(result.failedStreams).toContain("mysql_threads");
    expect(
      (read as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === "mysql_threads"),
    ).toHaveLength(0);
  });

  it("keeps the trust-then-retry path for a stream with no schema entry", async () => {
    const read: DbmMetricStreamReader = vi.fn(async (stream, sql) => {
      if (stream !== "postgresql_backends") return [];
      if (sql.includes("postgresql_database_name")) throw new Error("unknown field");
      return [pgBackends("pgprod-1", 20)];
    });
    // A schema map that simply lacks this stream (fetch failed for it).
    const result = await collectInstanceMetrics(read, WINDOW, {
      fieldsByStream: new Map([["mysql_threads", new Set(["kind"])]]),
    });
    expect(result.metricsByKey.get("postgresql|pgprod-1")?.connections?.latest).toBe(20);
  });
});

describe("foldServerInstanceMetrics", () => {
  /** One wire row, as the server's UNION arm projects it. */
  const hit = (
    role: string,
    system: string,
    instance: string,
    value: number,
    timestamp: number,
    series: string | null = null,
  ) => ({ role, system, instance, series, value, _timestamp: timestamp });

  /** The server's declaration of a stream it actually swept. */
  const swept = (stream: string) => {
    const spec = DBM_INSTANCE_METRICS.find((candidate) => candidate.stream === stream);
    if (!spec) throw new Error(`no such stream in the catalog: ${stream}`);
    return {
      stream: spec.stream,
      role: spec.role,
      system: spec.system,
      cumulative: spec.cumulative,
      aggregate: spec.aggregate,
    };
  };

  it("keys a reading under (engine, host) with the port stripped", () => {
    const { metricsByKey } = foldServerInstanceMetrics(
      [hit("connections", "postgresql", "pg-1.internal:5432", 12, 1_000)],
      [swept("postgresql_backends")],
    );
    expect(metricsByKey.get("postgresql|pg-1.internal")?.connections?.latest).toBe(12);
  });

  /**
   * `connections` is served by both `postgresql_backends` and `mysql_threads`,
   * so a fold grouping by role alone would key a MySQL endpoint under
   * Postgres's identity column and produce a key that joins to nothing — a
   * blank health column with a full result set behind it.
   */
  it("routes one role served by two engines to the right engine each", () => {
    const { metricsByKey } = foldServerInstanceMetrics(
      [
        hit("connections", "postgresql", "pg-1:5432", 7, 1_000),
        hit("connections", "mysql", "my-1:3306", 40, 1_000),
      ],
      [swept("postgresql_backends"), swept("mysql_threads")],
    );
    expect(metricsByKey.get("postgresql|pg-1")?.connections?.latest).toBe(7);
    expect(metricsByKey.get("mysql|my-1")?.connections?.latest).toBe(40);
    // And neither leaked into the other's key.
    expect(metricsByKey.get("postgresql|my-1")).toBeUndefined();
    expect(metricsByKey.get("mysql|pg-1")).toBeUndefined();
  });

  it("sums the per-database series into one instance figure", () => {
    const { metricsByKey } = foldServerInstanceMetrics(
      [
        hit("connections", "postgresql", "pg-1:5432", 3, 2_000, "app"),
        hit("connections", "postgresql", "pg-1:5432", 5, 2_000, "reports"),
      ],
      [swept("postgresql_backends")],
    );
    expect(metricsByKey.get("postgresql|pg-1")?.connections?.latest).toBe(8);
  });

  /**
   * A cumulative counter reports its window DELTA, not its reading — the rule
   * `foldMetricRows` owns, exercised here through the server shape so the
   * adapter cannot quietly bypass it by mislabelling the spec.
   */
  it("differences a cumulative counter rather than reporting its reading", () => {
    const { metricsByKey } = foldServerInstanceMetrics(
      [
        hit("deadlocks", "postgresql", "pg-1:5432", 100, 1_000, "app"),
        hit("deadlocks", "postgresql", "pg-1:5432", 106, 2_000, "app"),
      ],
      [swept("postgresql_deadlocks")],
    );
    expect(metricsByKey.get("postgresql|pg-1")?.deadlocks?.latest).toBe(6);
  });

  /** One sample of a counter differences to nothing — unknown, not zero. */
  it("reports null for a counter with a single sample", () => {
    const { metricsByKey } = foldServerInstanceMetrics(
      [hit("deadlocks", "postgresql", "pg-1:5432", 100, 1_000, "app")],
      [swept("postgresql_deadlocks")],
    );
    expect(metricsByKey.get("postgresql|pg-1")?.deadlocks?.latest).toBeNull();
  });

  /** An instance's lag is its WORST replica's, never their sum. */
  it("takes the max across replicas for replication lag", () => {
    const { metricsByKey } = foldServerInstanceMetrics(
      [
        hit("replicationLag", "postgresql", "pg-1:5432", 400, 2_000, "10.0.0.1"),
        hit("replicationLag", "postgresql", "pg-1:5432", 900, 2_000, "10.0.0.2"),
      ],
      [swept("postgresql_replication_data_delay")],
    );
    expect(metricsByKey.get("postgresql|pg-1")?.replicationLag?.latest).toBe(900);
  });

  /**
   * `single` must not be summed: one reading per instance repeated across
   * scrapes, and summing the repeats multiplies the denominator and halves
   * every saturation figure on the page.
   */
  it("does not sum a repeated single-valued limit", () => {
    const { metricsByKey } = foldServerInstanceMetrics(
      [
        hit("connectionLimit", "postgresql", "pg-1:5432", 100, 1_000),
        hit("connectionLimit", "postgresql", "pg-1:5432", 100, 2_000),
      ],
      [swept("postgresql_connection_max")],
    );
    expect(metricsByKey.get("postgresql|pg-1")?.connectionLimit?.latest).toBe(100);
  });

  it("ignores rows whose stream the server never reported sweeping", () => {
    const { metricsByKey } = foldServerInstanceMetrics(
      [hit("deadlocks", "postgresql", "pg-1:5432", 5, 1_000, "app")],
      [swept("postgresql_backends")],
    );
    expect(metricsByKey.size).toBe(0);
  });

  it("is empty, not thrown, for an empty sweep", () => {
    expect(foldServerInstanceMetrics([], []).metricsByKey.size).toBe(0);
    expect(foldServerInstanceMetrics([], []).failedStreams).toEqual([]);
  });
});

describe("SQL Server and MongoDB instance health", () => {
  const hit = (role: string, system: string, instance: string, value: number, ts: number) => ({
    role,
    system,
    instance,
    series: null,
    value,
    _timestamp: ts,
  });

  const declared = (stream: string, role: DbmMetricRole) => {
    const spec = DBM_INSTANCE_METRICS.find(
      (candidate) => candidate.stream === stream && candidate.role === role,
    );
    if (!spec) throw new Error(`no ${role} spec for ${stream}`);
    return {
      stream,
      role,
      system: spec.system,
      cumulative: spec.cumulative,
      aggregate: spec.aggregate,
    };
  };

  const SWEPT = [
    declared("sqlserver_user_connection_count", "connections"),
    declared("sqlserver_page_buffer_cache_hit_ratio", "cacheHitPercent"),
    declared("mongodb_connection_count", "connections"),
    declared("mongodb_connection_count", "connectionsAvailable"),
    declared("mongodb_cache_operations", "cacheHit"),
    declared("mongodb_cache_operations", "cacheRead"),
  ];

  const HITS = [
    hit("connections", "mssql", "mssql-docker", 8, 1_000),
    hit("connections", "mssql", "mssql-docker", 10, 2_000),
    hit("cacheHitPercent", "mssql", "mssql-docker", 99, 2_000),
    hit("connections", "mongodb", "127.0.0.1", 6, 2_000),
    hit("connectionsAvailable", "mongodb", "127.0.0.1", 194, 2_000),
    hit("connections", "mongodb", "d3-mongo-rs", 28, 2_000),
    hit("connectionsAvailable", "mongodb", "d3-mongo-rs", 72, 2_000),
    hit("cacheHit", "mongodb", "d3-mongo-rs", 1_000, 1_000),
    hit("cacheHit", "mongodb", "d3-mongo-rs", 1_900, 2_000),
    hit("cacheRead", "mongodb", "d3-mongo-rs", 30, 1_000),
    hit("cacheRead", "mongodb", "d3-mongo-rs", 130, 2_000),
  ];

  it("joins every catalog engine on the column its receiver writes the endpoint to", () => {
    const columns = new Map(DBM_INSTANCE_METRICS.map((spec) => [spec.system, spec.identityColumn]));
    expect(columns.get("mssql")).toBe("host_name");
    expect(columns.get("mongodb")).toBe("server_address");
  });

  it("keys SQL Server under mssql, the token the client and server vantages use", () => {
    const { metricsByKey } = foldServerInstanceMetrics(HITS, SWEPT);
    expect(metricsByKey.get("mssql|mssql-docker")?.connections?.latest).toBe(10);
    expect(metricsByKey.has("sqlserver|mssql-docker")).toBe(false);
  });

  it("states SQL Server connections without a limit and its cache hit as a ratio", () => {
    const { metricsByKey } = foldServerInstanceMetrics(HITS, SWEPT);
    const [row] = unionFleetRows([], metricsByKey, { system: "mssql" });
    expect(row.metrics?.saturation).toEqual({
      state: "no-limit",
      used: 10,
      limit: null,
      ratio: null,
    });
    expect(row.metrics?.cacheHitRatio).toBeCloseTo(0.99);
  });

  it("measures MongoDB saturation against current + available and its cache from hits and misses", () => {
    const { metricsByKey } = foldServerInstanceMetrics(HITS, SWEPT);
    const row = unionFleetRows([], metricsByKey, { system: "mongodb" }).find(
      (candidate) => candidate.db_instance === "d3-mongo-rs",
    )!;
    expect(row.trafficless).toBe(true);
    expect(row.metrics?.saturation).toEqual({
      state: "measured",
      used: 28,
      limit: 100,
      ratio: 0.28,
    });
    expect(row.metrics?.cacheHitRatio).toBeCloseTo(900 / 1_000);
  });

  it("gives the traced MongoDB row health only where its address matches a receiver endpoint", () => {
    const { metricsByKey } = foldServerInstanceMetrics(HITS, SWEPT);
    const traced = {
      db_system: "mongodb",
      db_instance: "127.0.0.1",
      db_namespace: "",
      calls: 10,
      errors: 0,
      total_time_ns: 1,
    };
    const unmatched = { ...traced, db_instance: "mongo.elsewhere" };
    const rows = unionFleetRows([traced, unmatched], metricsByKey, { system: "mongodb" });
    expect(rows.filter((row) => row.db_instance === "127.0.0.1")).toHaveLength(1);
    expect(rows[0].metrics?.saturation.ratio).toBeCloseTo(0.03);
    expect(rows[1].metrics?.state).toBe("unmatched");
  });
});

describe("Oracle and ClickHouse instance health", () => {
  const hit = (role: string, system: string, instance: string, value: number, ts: number) => ({
    role,
    system,
    instance,
    series: null,
    value,
    _timestamp: ts,
  });

  const declared = (stream: string, role: DbmMetricRole) => {
    const spec = DBM_INSTANCE_METRICS.find(
      (candidate) => candidate.stream === stream && candidate.role === role,
    );
    if (!spec) throw new Error(`no ${role} spec for ${stream}`);
    return {
      stream,
      role,
      system: spec.system,
      cumulative: spec.cumulative,
      aggregate: spec.aggregate,
    };
  };

  const SWEPT = [
    declared("oracledb_processes_usage", "connections"),
    declared("oracledb_processes_limit", "connectionLimit"),
    declared("oracledb_logical_reads", "cacheHit"),
    declared("oracledb_physical_reads", "cacheRead"),
    declared("oracledb_enqueue_deadlocks", "deadlocks"),
    declared("clickhousemetrics_tcpconnection", "connections"),
    declared("clickhousemetrics_httpconnection", "connectionsExtra"),
    declared("clickhouseprofileevents_markcachehits", "cacheHit"),
    declared("clickhouseprofileevents_markcachemisses", "cacheRead"),
  ];

  const HITS = [
    hit("connections", "oracle", "d4-oracle", 60, 1_000),
    hit("connections", "oracle", "d4-oracle", 75, 2_000),
    hit("connectionLimit", "oracle", "d4-oracle", 300, 2_000),
    hit("cacheHit", "oracle", "d4-oracle", 10_000, 1_000),
    hit("cacheHit", "oracle", "d4-oracle", 20_000, 2_000),
    hit("cacheRead", "oracle", "d4-oracle", 500, 1_000),
    hit("cacheRead", "oracle", "d4-oracle", 1_500, 2_000),
    hit("deadlocks", "oracle", "d4-oracle", 2, 1_000),
    hit("deadlocks", "oracle", "d4-oracle", 3, 2_000),
    hit("connections", "clickhouse", "d4-ch", 2, 1_000),
    hit("connections", "clickhouse", "d4-ch", 3, 2_000),
    hit("connectionsExtra", "clickhouse", "d4-ch", 4, 1_000),
    hit("connectionsExtra", "clickhouse", "d4-ch", 5, 2_000),
    hit("cacheHit", "clickhouse", "d4-ch", 1_000, 1_000),
    hit("cacheHit", "clickhouse", "d4-ch", 4_000, 2_000),
    hit("cacheRead", "clickhouse", "d4-ch", 100, 1_000),
    hit("cacheRead", "clickhouse", "d4-ch", 1_100, 2_000),
  ];

  it("joins Oracle on host_name and ClickHouse on the scrape target", () => {
    const columns = new Map(DBM_INSTANCE_METRICS.map((spec) => [spec.system, spec.identityColumn]));
    expect(columns.get("oracle")).toBe("host_name");
    expect(columns.get("clickhouse")).toBe("service_instance_id");
  });

  it("measures Oracle processes against their limit and reads cache hits as 1 - physical/logical", () => {
    const { metricsByKey } = foldServerInstanceMetrics(HITS, SWEPT);
    const [row] = unionFleetRows([], metricsByKey, { system: "oracle" });
    expect(row.db_instance).toBe("d4-oracle");
    expect(row.trafficless).toBe(true);
    expect(row.metrics?.saturation).toEqual({
      state: "measured",
      used: 75,
      limit: 300,
      ratio: 0.25,
    });
    expect(row.metrics?.cacheHitRatio).toBeCloseTo(1 - 1_000 / 10_000);
    expect(row.metrics?.deadlocks).toBe(1);
  });

  it("adds ClickHouse's HTTP connections to its native ones and states no limit", () => {
    const { metricsByKey } = foldServerInstanceMetrics(HITS, SWEPT);
    const [row] = unionFleetRows([], metricsByKey, { system: "clickhouse" });
    expect(row.metrics?.saturation).toEqual({
      state: "no-limit",
      used: 8,
      limit: null,
      ratio: null,
    });
    expect(row.metrics?.connectionPoints).toEqual([
      { timestamp: 1_000, value: 6 },
      { timestamp: 2_000, value: 8 },
    ]);
    expect(row.metrics?.cacheHitRatio).toBeCloseTo(3_000 / 4_000);
  });

  it("keeps the native count when the HTTP gauge is missing", () => {
    const tcpOnly = HITS.filter((h) => h.role !== "connectionsExtra");
    const { metricsByKey } = foldServerInstanceMetrics(tcpOnly, SWEPT);
    const [row] = unionFleetRows([], metricsByKey, { system: "clickhouse" });
    expect(row.metrics?.saturation.used).toBe(3);
  });

  it("gives a traced Oracle row the health of the receiver at its address", () => {
    const { metricsByKey } = foldServerInstanceMetrics(HITS, SWEPT);
    const traced = {
      db_system: "oracle",
      db_instance: "d4-oracle",
      db_namespace: "FREEPDB1",
      calls: 10,
      errors: 0,
      total_time_ns: 1,
    };
    const rows = unionFleetRows([traced], metricsByKey, { system: "oracle" });
    expect(rows).toHaveLength(1);
    expect(rows[0].metrics?.saturation.ratio).toBeCloseTo(0.25);
  });
});

describe("cache hit on an idle server", () => {
  const swept = [
    {
      stream: "clickhouseprofileevents_markcachehits",
      role: "cacheHit",
      system: "clickhouse",
      cumulative: true,
      aggregate: "single" as const,
    },
    {
      stream: "clickhouseprofileevents_markcachemisses",
      role: "cacheRead",
      system: "clickhouse",
      cumulative: true,
      aggregate: "single" as const,
    },
    {
      stream: "mysql_buffer_pool_operations",
      role: "cacheHit",
      system: "mysql",
      cumulative: true,
      aggregate: "sum" as const,
    },
    {
      stream: "mysql_buffer_pool_operations",
      role: "cacheRead",
      system: "mysql",
      cumulative: true,
      aggregate: "sum" as const,
    },
  ];
  const at = (role: string, system: string, instance: string, value: number, ts: number) => ({
    role,
    system,
    instance,
    series: null,
    value,
    _timestamp: ts,
  });

  it("states no ratio, and so raises no issue, for a restarted server's few hundred cold misses", () => {
    const { metricsByKey } = foldServerInstanceMetrics(
      [
        at("cacheHit", "clickhouse", "clickhouse.dbm4-clickhouse.svc:9363", 67_276, 1_000),
        at("cacheHit", "clickhouse", "clickhouse.dbm4-clickhouse.svc:9363", 0, 2_000),
        at("cacheRead", "clickhouse", "clickhouse.dbm4-clickhouse.svc:9363", 11_922, 1_000),
        at("cacheRead", "clickhouse", "clickhouse.dbm4-clickhouse.svc:9363", 731, 2_000),
      ],
      swept,
    );
    const [row] = unionFleetRows([], metricsByKey, {});
    expect(row.metrics?.cacheHitRatio).toBeNull();
    expect(healthIssues(row.metrics!)).toEqual([]);
  });

  it("applies the same floor to an engine whose reads count every lookup", () => {
    const quiet = foldServerInstanceMetrics(
      [
        at("cacheHit", "mysql", "my-1:3306", 1_000, 1_000),
        at("cacheHit", "mysql", "my-1:3306", 1_050, 2_000),
        at("cacheRead", "mysql", "my-1:3306", 10, 1_000),
        at("cacheRead", "mysql", "my-1:3306", 40, 2_000),
      ],
      swept,
    );
    expect(unionFleetRows([], quiet.metricsByKey, {})[0].metrics?.cacheHitRatio).toBeNull();
  });

  it(`still warns once the window holds ${MIN_CACHE_LOOKUPS} lookups`, () => {
    const { metricsByKey } = foldServerInstanceMetrics(
      [
        at("cacheHit", "clickhouse", "ch-1:9363", 0, 1_000),
        at("cacheHit", "clickhouse", "ch-1:9363", 200, 2_000),
        at("cacheRead", "clickhouse", "ch-1:9363", 0, 1_000),
        at("cacheRead", "clickhouse", "ch-1:9363", 800, 2_000),
      ],
      swept,
    );
    const [row] = unionFleetRows([], metricsByKey, {});
    expect(row.metrics?.cacheHitRatio).toBeCloseTo(0.2);
    expect(healthIssues(row.metrics!).map((issue) => issue.id)).toEqual(["cache"]);
  });
});

describe("two servers on one host", () => {
  const swept = [
    {
      stream: "oracledb_processes_usage",
      role: "connections",
      system: "oracle",
      cumulative: false,
      aggregate: "single" as const,
    },
    {
      stream: "mysql_threads",
      role: "connections",
      system: "mysql",
      cumulative: false,
      aggregate: "sum" as const,
    },
  ];
  const at = (system: string, instance: string, value: number) => ({
    role: "connections",
    system,
    instance,
    series: null,
    value,
    _timestamp: 1_000,
  });
  const HITS = [
    at("oracle", "host.docker.internal:11522", 40),
    at("oracle", "host.docker.internal:11523", 70),
    at("oracle", "localhost:11521", 50),
    at("oracle", "127.0.0.1:11522", 60),
    at("mysql", "host.docker.internal:13322", 5),
    at("mysql", "mariadb-s2:13321", 6),
  ];

  it("keeps each port its own row, and a host alone on its port by the bare name", () => {
    const { metricsByKey } = foldServerInstanceMetrics(HITS, swept);
    const rows = unionFleetRows([], metricsByKey, { system: "oracle" });
    expect(rows.map((row) => [row.db_instance, row.metrics?.saturation.used])).toEqual([
      ["127.0.0.1", 60],
      ["host.docker.internal:11522", 40],
      ["host.docker.internal:11523", 70],
      ["localhost", 50],
    ]);
  });

  it("leaves single-port MySQL hosts named exactly as before", () => {
    const { metricsByKey } = foldServerInstanceMetrics(HITS, swept);
    expect([...metricsByKey.keys()].filter((key) => key.startsWith("mysql|")).sort()).toEqual([
      "mysql|host.docker.internal",
      "mysql|mariadb-s2",
    ]);
  });

  it("does not pin a port-less client address to one of the servers sharing its host", () => {
    const { metricsByKey } = foldServerInstanceMetrics(HITS, swept);
    const traced = {
      db_system: "oracle",
      db_instance: "host.docker.internal",
      db_namespace: "",
      calls: 1,
      errors: 0,
      total_time_ns: 1,
    };
    const rows = unionFleetRows([traced], metricsByKey, { system: "oracle" });
    expect(rows[0].metrics?.unmatchedReason).toBe("ambiguous");
    expect(rows.filter((row) => row.db_instance.startsWith("host.docker.internal:"))).toHaveLength(
      2,
    );
  });

  it("lets a server-vantage name with no port stand for nothing extra on a shared host", () => {
    const { metricsByKey } = foldServerInstanceMetrics(HITS, swept);
    const rows = unionFleetRows([], metricsByKey, {
      system: "oracle",
      serverInstances: [{ db_system: "oracle", db_instance: "host.docker.internal" }],
    });
    expect(rows).toHaveLength(4);
  });
});

describe("cache hit judged by lookup rate, on 30-minute and 1-hour windows", () => {
  const MINUTE = 60_000_000;
  const swept = [
    {
      stream: "clickhouseprofileevents_markcachehits",
      role: "cacheHit",
      system: "clickhouse",
      cumulative: true,
      aggregate: "single" as const,
    },
    {
      stream: "clickhouseprofileevents_markcachemisses",
      role: "cacheRead",
      system: "clickhouse",
      cumulative: true,
      aggregate: "single" as const,
    },
  ];
  // First and last counter readings across the window, as the live sweep returned them.
  const window = (instance: string, minutes: number, hits: number, misses: number) => [
    {
      role: "cacheHit",
      system: "clickhouse",
      instance,
      series: null,
      value: 50_000,
      _timestamp: 0,
    },
    {
      role: "cacheHit",
      system: "clickhouse",
      instance,
      series: null,
      value: 50_000 + hits,
      _timestamp: minutes * MINUTE,
    },
    {
      role: "cacheRead",
      system: "clickhouse",
      instance,
      series: null,
      value: 9_000,
      _timestamp: 0,
    },
    {
      role: "cacheRead",
      system: "clickhouse",
      instance,
      series: null,
      value: 9_000 + misses,
      _timestamp: minutes * MINUTE,
    },
  ];
  const rowFor = (hits: ReturnType<typeof window>) =>
    unionFleetRows([], foldServerInstanceMetrics(hits, swept).metricsByKey, {})[0];

  it.each([
    ["30 minutes", 29, 1_581],
    ["1 hour", 59, 3_201],
  ])("does not judge an idle server's ~54 lookups/min over %s", (_label, minutes, misses) => {
    const row = rowFor(window("clickhouse.dbm4-clickhouse.svc:9363", minutes, 0, misses));
    expect(misses).toBeGreaterThan(MIN_CACHE_LOOKUPS);
    expect(misses / minutes).toBeLessThan(MIN_CACHE_LOOKUPS_PER_MINUTE);
    expect(row.metrics?.cacheHitRatio).toBeNull();
    expect(healthIssues(row.metrics!)).toEqual([]);
  });

  it.each([
    ["30 minutes", 29, 21_137, 2_558],
    ["1 hour", 59, 38_052, 4_993],
  ])("still warns on a working server's poor ratio over %s", (_label, minutes, hits, misses) => {
    const row = rowFor(window("d4-ch-s2:9363", minutes, hits, misses));
    expect(row.metrics?.cacheHitRatio).toBeCloseTo(hits / (hits + misses));
    expect(healthIssues(row.metrics!).map((issue) => issue.id)).toEqual(["cache"]);
  });
});
