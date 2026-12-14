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

import type { DbTotalsRow } from "@/services/db_monitoring";

import type { DbmInstanceMetricSet } from "./instanceMetrics";
import { dedupeServerInstanceRefs, fleetInstances, unionFleetRows } from "./fleetRows";

const totalsRow = (overrides: Partial<DbTotalsRow> = {}): DbTotalsRow =>
  ({
    db_system: "postgresql",
    db_instance: "pgprod-1",
    calls: 10,
    total_time_ns: 1000,
    ...overrides,
  }) as DbTotalsRow;

const metrics = (over: Partial<DbmInstanceMetricSet> = {}): DbmInstanceMetricSet => ({
  connections: {
    latest: 20,
    series: [18, 20],
    points: [
      { timestamp: 1, value: 18 },
      { timestamp: 2, value: 20 },
    ],
  },
  connectionLimit: { latest: 100, series: [100], points: [{ timestamp: 1, value: 100 }] },
  ...over,
});

// ── which instances the receiver knows about ─────────────────────────────────

describe("fleetInstances", () => {
  it("lists every instance identity the metrics read produced", () => {
    const found = fleetInstances(
      new Map([
        ["postgresql|pgprod-1", metrics()],
        ["mysql|myprod-1", metrics()],
      ]),
    );
    expect(found.map((i) => i.key).sort()).toEqual(["mysql|myprod-1", "postgresql|pgprod-1"]);
  });

  it("recovers the system and host from the identity key so a row can be rendered", () => {
    const [instance] = fleetInstances(new Map([["postgresql|pgprod-1.example.com", metrics()]]));
    expect(instance).toMatchObject({
      db_system: "postgresql",
      db_instance: "pgprod-1.example.com",
    });
  });

  // An IPv6 host contains colons, and the key's separator must not be one of
  // them or the host comes back truncated at its first colon.
  it("recovers an IPv6 host whole", () => {
    const [instance] = fleetInstances(new Map([["postgresql|2001:db8::1", metrics()]]));
    expect(instance.db_instance).toBe("2001:db8::1");
  });

  it("is empty when the metrics read produced nothing", () => {
    expect(fleetInstances(new Map())).toEqual([]);
  });
});

// ── the union that closes the "40 instances" question ────────────────────────
//
// The Databases page enumerates databases APPLICATIONS talked to. An idle
// replica or a batch-only host never appears, so "which of my instances is
// unhealthy" is unanswerable by construction. The union adds every instance the
// collector can reach.

describe("unionFleetRows", () => {
  it("keeps a client-vantage row that the receiver also reports, without duplicating it", () => {
    const rows = unionFleetRows(
      [totalsRow({ db_instance: "pgprod-1" })],
      new Map([["postgresql|pgprod-1", metrics()]]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].trafficless).toBe(false);
  });

  it("adds an instance the receiver reports that no application queried", () => {
    const rows = unionFleetRows([], new Map([["postgresql|idle-replica", metrics()]]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      db_system: "postgresql",
      db_instance: "idle-replica",
      trafficless: true,
    });
  });

  // A trafficless row has no calls to report. A `0` would be a measurement the
  // client vantage never made — it would rank the row as the fastest database
  // in the fleet and put it top of a p95 sort.
  it("states no query figures on a trafficless row rather than zeroes", () => {
    const [row] = unionFleetRows([], new Map([["postgresql|idle-replica", metrics()]]));
    expect(row.calls).toBeUndefined();
    expect(row.total_time_ns).toBeUndefined();
    expect(row.p95_ns).toBeUndefined();
    expect(row.errors).toBeUndefined();
  });

  // `trafficless` must record PROVENANCE — which vantage produced the row —
  // not be derived from whether a figure happens to be present. A real client
  // row whose call count is missing is not an idle replica, and labelling it
  // one tells the reader nobody is using a database their apps depend on.
  it("keeps a client-vantage row with no call count out of the trafficless bucket", () => {
    const rows = unionFleetRows(
      [totalsRow({ db_instance: "busy-1", calls: undefined, total_time_ns: undefined })],
      new Map(),
    );
    expect(rows[0].trafficless).toBe(false);
  });

  // The fleet is mixed-engine, and MySQL publishes no connection limit, so its
  // saturation can only ever be `no-limit`. A union that renders only the
  // engine with a ratio answers "which of my 40 instances is unhealthy" for
  // half the fleet and silently drops the rest.
  it("adds trafficless instances of both engines, MySQL's without a ratio", () => {
    const rows = unionFleetRows(
      [],
      new Map([
        ["postgresql|pgprod-1", metrics()],
        [
          "mysql|myprod-1",
          { connections: { latest: 20, series: [20], points: [{ timestamp: 1, value: 20 }] } },
        ],
      ]),
    );
    expect(rows).toHaveLength(2);
    const my = rows.find((r) => r.db_system === "mysql");
    expect(my?.trafficless).toBe(true);
    expect(my?.metrics?.saturation).toEqual({
      state: "no-limit",
      used: 20,
      limit: null,
      ratio: null,
    });
  });

  it("carries the receiver's metrics onto the trafficless row — that is its whole value", () => {
    const [row] = unionFleetRows([], new Map([["postgresql|idle-replica", metrics()]]));
    expect(row.metrics?.state).toBe("matched");
    expect(row.metrics?.saturation.ratio).toBeCloseTo(0.2, 10);
  });

  it("puts the client-vantage rows first, so the page a user knows is unchanged on arrival", () => {
    const rows = unionFleetRows(
      [totalsRow({ db_instance: "busy-1" })],
      new Map([
        ["postgresql|idle-replica", metrics()],
        ["postgresql|busy-1", metrics()],
      ]),
    );
    expect(rows.map((r) => r.db_instance)).toEqual(["busy-1", "idle-replica"]);
  });

  it("matches through the port and case difference the two vantages disagree on", () => {
    const rows = unionFleetRows(
      [totalsRow({ db_instance: "PGProd-1" })],
      new Map([["postgresql|pgprod-1", metrics()]]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].trafficless).toBe(false);
  });

  it("does not fold a MySQL instance into a Postgres one of the same host", () => {
    const rows = unionFleetRows(
      [totalsRow({ db_system: "mysql", db_instance: "shared-host" })],
      new Map([["postgresql|shared-host", metrics()]]),
    );
    expect(rows).toHaveLength(2);
  });

  // The client grain is (system, instance, NAMESPACE) — one host serving two
  // databases is two rows — while an instance identity has no namespace in it.
  // Keying the client rows on identity alone therefore collapses two real rows
  // onto one id, and the table renders one of them twice.
  it("gives two databases on one host distinct keys", () => {
    const rows = unionFleetRows(
      [
        totalsRow({ db_instance: "pgprod-1", db_namespace: "app" }),
        totalsRow({ db_instance: "pgprod-1", db_namespace: "jobs" }),
      ],
      new Map([["postgresql|pgprod-1", metrics()]]),
    );
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.rowKey)).size).toBe(2);
    // Both are the same instance, so both legitimately carry its metrics.
    expect(rows.every((r) => r.metrics?.state === "matched")).toBe(true);
  });

  // Keyed on the host alone, the two same-host rows from the line above
  // collide and the table renders one of them twice. The engine has to be in
  // the key.
  it("gives every row a distinct key even when two engines share a host", () => {
    const rows = unionFleetRows(
      [totalsRow({ db_system: "mysql", db_instance: "shared-host" })],
      new Map([["postgresql|shared-host", metrics()]]),
    );
    const keys = rows.map((r) => r.rowKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every(Boolean)).toBe(true);
  });

  // The PgBouncer topology, end to end: the client talked to the pooler, the
  // receiver scrapes the real host, and neither knows about the other. Both
  // must appear — the pooler row saying its metrics are unmatched, the real
  // host as a trafficless instance — because collapsing them would assert a
  // link we cannot prove, and dropping either loses half the picture.
  it("shows the pooler row and the real host as two rows under pooler indirection", () => {
    const rows = unionFleetRows(
      [totalsRow({ db_instance: "pgbouncer.internal" })],
      new Map([["postgresql|pgprod-1", metrics()]]),
    );
    expect(rows).toHaveLength(2);
    const pooler = rows.find((r) => r.db_instance === "pgbouncer.internal");
    const real = rows.find((r) => r.db_instance === "pgprod-1");
    expect(pooler?.trafficless).toBe(false);
    expect(pooler?.metrics?.state).toBe("unmatched");
    expect(pooler?.metrics?.unmatchedReason).toBe("pooler");
    expect(real?.trafficless).toBe(true);
    expect(real?.metrics?.state).toBe("matched");
  });

  it("returns the client rows untouched when the metrics read produced nothing", () => {
    const rows = unionFleetRows([totalsRow({ db_instance: "busy-1" })], new Map());
    expect(rows).toHaveLength(1);
    expect(rows[0].trafficless).toBe(false);
    expect(rows[0].metrics?.state).toBe("no-data");
  });

  it("returns nothing when neither vantage saw anything", () => {
    expect(unionFleetRows([], new Map())).toEqual([]);
  });

  // The engine filter is a request param, so the server applies it to the
  // client rows only. Appending every discovered instance regardless would put
  // MySQL rows on screen under a chip that says "postgresql".
  it("honours an engine filter for the instances it discovers", () => {
    const rows = unionFleetRows(
      [],
      new Map([
        ["postgresql|pgprod-1", metrics()],
        ["mysql|myprod-1", metrics()],
      ]),
      { system: "postgresql" },
    );
    expect(rows.map((r) => r.db_instance)).toEqual(["pgprod-1"]);
  });

  it("adds every engine when no filter is set", () => {
    const rows = unionFleetRows(
      [],
      new Map([
        ["postgresql|pgprod-1", metrics()],
        ["mysql|myprod-1", metrics()],
      ]),
    );
    expect(rows).toHaveLength(2);
  });

  it("keeps a client row whose host cannot be resolved rather than dropping it", () => {
    const rows = unionFleetRows(
      [totalsRow({ db_instance: "" })],
      new Map([["postgresql|idle-replica", metrics()]]),
    );
    expect(rows).toHaveLength(2);
  });

  it("adds several trafficless instances in a stable order", () => {
    const rows = unionFleetRows(
      [],
      new Map([
        ["postgresql|c", metrics()],
        ["postgresql|a", metrics()],
        ["postgresql|b", metrics()],
      ]),
    );
    expect(rows.map((r) => r.db_instance)).toEqual(["a", "b", "c"]);
  });
});

// ── the server vantage's instances ────────────────────────────────────────────
//
// The user who did all the collector setup — recipes, DB grants — but has no
// APM has instances no application ever queried AND no metric stream may name
// (the metrics join is off by default). Their `_o2_dbm_server` rows are the one
// place their fleet is written down, so the union takes those identities as a
// second discovery source. The two-vantage honesty rule holds throughout: a
// server-known row carries identity and nothing else — no query figure, no
// metric figure the metrics read never made.

describe("unionFleetRows with server-vantage instances", () => {
  it("adds an instance known only from _o2_dbm_server rows as a trafficless row", () => {
    const rows = unionFleetRows([], new Map(), {
      serverInstances: [{ db_system: "postgresql", db_instance: "pgprod-1" }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      db_system: "postgresql",
      db_instance: "pgprod-1",
      trafficless: true,
    });
  });

  it("fabricates no trace-vantage figure onto a server-known row", () => {
    const [row] = unionFleetRows([], new Map(), {
      serverInstances: [{ db_system: "postgresql", db_instance: "pgprod-1" }],
    });
    expect(row.calls).toBeUndefined();
    expect(row.total_time_ns).toBeUndefined();
    expect(row.p95_ns).toBeUndefined();
    expect(row.errors).toBeUndefined();
  });

  it("fabricates no metric figure either — the cell states why there is none", () => {
    const [row] = unionFleetRows([], new Map(), {
      serverInstances: [{ db_system: "postgresql", db_instance: "pgprod-1" }],
    });
    // No metric stream was read for this instance, so the row goes through the
    // same resolver a client row would and reports the read's own state.
    expect(row.metrics?.state).toBe("no-data");
    expect(row.metrics?.saturation).toEqual({
      state: "absent",
      used: null,
      limit: null,
      ratio: null,
    });
    expect(row.metrics?.connectionSeries).toEqual([]);
  });

  it("merges an instance both the metrics read and _o2_dbm_server know into one row", () => {
    const rows = unionFleetRows([], new Map([["postgresql|pgprod-1", metrics()]]), {
      serverInstances: [{ db_system: "postgresql", db_instance: "pgprod-1" }],
    });
    expect(rows).toHaveLength(1);
    // The metric set wins — it is real data, and the server ref adds nothing.
    expect(rows[0].metrics?.state).toBe("matched");
    expect(rows[0].metrics?.saturation.ratio).toBeCloseTo(0.2, 10);
  });

  it("folds a server-known instance into the client row that already names it", () => {
    const rows = unionFleetRows([totalsRow({ db_instance: "pgprod-1" })], new Map(), {
      serverInstances: [{ db_system: "postgresql", db_instance: "pgprod-1" }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].trafficless).toBe(false);
  });

  it("matches through the port and case the two vantages disagree on", () => {
    const rows = unionFleetRows([totalsRow({ db_instance: "pgprod-1" })], new Map(), {
      serverInstances: [{ db_system: "PostgreSQL", db_instance: "PGProd-1:5432" }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].trafficless).toBe(false);
  });

  it("adds one row however many _o2_dbm_server rows name the same instance", () => {
    const rows = unionFleetRows([], new Map(), {
      serverInstances: [
        { db_system: "postgresql", db_instance: "pgprod-1" },
        { db_system: "postgresql", db_instance: "pgprod-1:5432" },
      ],
    });
    expect(rows).toHaveLength(1);
  });

  it("degrades a server row naming only its engine to one engine-only row", () => {
    // The statement-log feed carries no `db_instance`. Dropping the row hid a
    // working database entirely — the Overview tile read 0 while the badge
    // beside it counted the statements — so the engine survives as a row that
    // states engine identity and nothing else.
    const rows = unionFleetRows([], new Map(), {
      serverInstances: [
        { db_system: "postgresql", db_instance: null },
        { db_system: "", db_instance: "pgprod-1" },
      ],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      db_system: "postgresql",
      db_instance: "",
      trafficless: true,
    });
  });

  it("drops a server row naming no engine at all", () => {
    // Without an engine there is nothing the fleet can render or filter.
    expect(
      unionFleetRows([], new Map(), { serverInstances: [{ db_system: "", db_instance: null }] }),
    ).toEqual([]);
  });

  it("collapses an engine-only row into any named evidence of the same engine", () => {
    // A client row, a metric instance, or a named server ref all prove the
    // engine with an address attached — a second "engine, unnamed" row beside
    // them would count a database nobody can point at.
    const beside = (over: Parameters<typeof unionFleetRows>[2]) =>
      unionFleetRows([], new Map(), {
        ...over,
        serverInstances: [
          ...(over?.serverInstances ?? []),
          { db_system: "postgresql", db_instance: null },
        ],
      });
    expect(
      beside({ serverInstances: [{ db_system: "postgresql", db_instance: "pgprod-1" }] }).map(
        (r) => r.db_instance,
      ),
    ).toEqual(["pgprod-1"]);
    const withClient = unionFleetRows([totalsRow()], new Map(), {
      serverInstances: [{ db_system: "postgresql", db_instance: null }],
    });
    expect(withClient.map((r) => r.db_instance)).toEqual(["pgprod-1"]);
    // A DIFFERENT engine's named row is no evidence: both rows stand.
    const other = beside({ serverInstances: [{ db_system: "mysql", db_instance: "my-1" }] });
    expect(other.map((r) => [r.db_system, r.db_instance])).toEqual([
      ["mysql", "my-1"],
      ["postgresql", ""],
    ]);
  });

  it("honours the engine filter for engine-only rows too", () => {
    const rows = unionFleetRows([], new Map(), {
      system: "mysql",
      serverInstances: [{ db_system: "postgresql", db_instance: null }],
    });
    expect(rows).toEqual([]);
  });

  it("honours the engine filter for server-known instances too", () => {
    const rows = unionFleetRows([], new Map(), {
      system: "postgresql",
      serverInstances: [
        { db_system: "postgresql", db_instance: "pgprod-1" },
        { db_system: "mysql", db_instance: "myprod-1" },
      ],
    });
    expect(rows.map((r) => r.db_instance)).toEqual(["pgprod-1"]);
  });

  it("keeps the trafficless block in one stable order across both sources", () => {
    const rows = unionFleetRows([], new Map([["postgresql|b", metrics()]]), {
      serverInstances: [
        { db_system: "postgresql", db_instance: "c" },
        { db_system: "postgresql", db_instance: "a" },
      ],
    });
    expect(rows.map((r) => r.db_instance)).toEqual(["a", "b", "c"]);
  });

  it("changes nothing when no server rows are supplied", () => {
    const withOption = unionFleetRows(
      [totalsRow({ db_instance: "busy-1" })],
      new Map([["postgresql|idle-replica", metrics()]]),
      { serverInstances: [] },
    );
    const without = unionFleetRows(
      [totalsRow({ db_instance: "busy-1" })],
      new Map([["postgresql|idle-replica", metrics()]]),
    );
    expect(withOption).toEqual(without);
  });

  it("adds no trafficless or engine-only row under a Schema filter", () => {
    const rows = unionFleetRows(
      [totalsRow({ db_instance: "pgprod-1", db_namespace: "orders" })],
      new Map([
        ["postgresql|pgprod-1", metrics()],
        ["postgresql|idle-replica", metrics()],
      ]),
      {
        namespace: "orders",
        serverInstances: [
          { db_system: "postgresql", db_instance: "pg-reporting" },
          { db_system: "mysql", db_instance: null },
        ],
      },
    );
    expect(rows.map((r) => [r.db_instance, r.trafficless])).toEqual([["pgprod-1", false]]);
    expect(rows[0].metrics?.state).toBe("matched");
  });

  it("leaves nothing to render when the Schema filter matched no traffic", () => {
    const rows = unionFleetRows([], new Map([["postgresql|idle-replica", metrics()]]), {
      namespace: "stale-schema",
      serverInstances: [{ db_system: "postgresql", db_instance: "pg-reporting" }],
    });
    expect(rows).toEqual([]);
  });
});

// ── the server-vantage ref dedupe ────────────────────────────────────────────
//
// One derivation feeds both the tab badge (its length) and the fleet union
// (its rows), which is what keeps the Databases tile and the badge beside it
// in agreement by construction.

describe("dedupeServerInstanceRefs", () => {
  it("deduplicates named refs onto the identity grain, port and case included", () => {
    const refs = dedupeServerInstanceRefs([
      { db_system: "postgresql", db_instance: "pgprod-1" },
      { db_system: "PostgreSQL", db_instance: "PGPROD-1:5432" },
      { db_system: "mysql", db_instance: "my-1" },
    ]);
    expect(refs).toHaveLength(2);
  });

  it("degrades an engine-only ref to one entry, only when its engine has no named ref", () => {
    expect(
      dedupeServerInstanceRefs([
        { db_system: "postgresql", db_instance: null },
        { db_system: "postgresql", db_instance: null },
      ]),
    ).toEqual([{ db_system: "postgresql", db_instance: null }]);
    expect(
      dedupeServerInstanceRefs([
        { db_system: "postgresql", db_instance: null },
        { db_system: "postgresql", db_instance: "pgprod-1" },
      ]),
    ).toEqual([{ db_system: "postgresql", db_instance: "pgprod-1" }]);
  });

  it("drops a ref naming no engine", () => {
    expect(dedupeServerInstanceRefs([{ db_system: null, db_instance: "host-1" }])).toEqual([]);
  });

  it("counts what the union renders — the agreement the tile depends on", () => {
    const refs = dedupeServerInstanceRefs([
      { db_system: "postgresql", db_instance: "pgprod-1" },
      { db_system: "postgresql", db_instance: null },
      { db_system: "mysql", db_instance: null },
    ]);
    const rows = unionFleetRows([], new Map(), { serverInstances: refs });
    expect(rows).toHaveLength(refs.length);
  });
});

// ── MariaDB rides the mysql metric streams ───────────────────────────────────

describe("unionFleetRows with the MariaDB alias", () => {
  it("attaches mysql-keyed metrics to a mariadb client row", () => {
    const rows = unionFleetRows(
      [totalsRow({ db_system: "mariadb", db_instance: "maria-1" })],
      new Map([["mysql|maria-1", metrics()]]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].metrics?.state).toBe("matched");
  });

  it("does not fabricate a trafficless mysql twin for a matched mariadb row", () => {
    // The metric instance is keyed `mysql|maria-1` because the mysql receiver
    // produced it; the client row already IS that server, so no second row.
    const rows = unionFleetRows(
      [totalsRow({ db_system: "mariadb", db_instance: "maria-1" })],
      new Map([["mysql|maria-1", metrics()]]),
    );
    expect(rows.filter((r) => r.trafficless)).toEqual([]);
  });

  it("still discovers a genuinely unclaimed mysql instance beside a mariadb row", () => {
    const rows = unionFleetRows(
      [totalsRow({ db_system: "mariadb", db_instance: "maria-1" })],
      new Map([
        ["mysql|maria-1", metrics()],
        ["mysql|my-other", metrics()],
      ]),
    );
    expect(rows.filter((r) => r.trafficless).map((r) => r.db_instance)).toEqual(["my-other"]);
  });
});

describe("MariaDB on the mysql receiver", () => {
  const set = (connections: number) => ({
    connections: { latest: connections, series: [connections], points: [] },
  });

  it("names the receiver's instance MariaDB when the server vantage says so, exactly once", () => {
    const metrics = new Map([
      ["mysql|maria-1", set(7)],
      ["mysql|my-1", set(3)],
    ]);
    const rows = unionFleetRows([], metrics, {
      serverInstances: [
        { db_system: "mariadb", db_instance: "maria-1" },
        { db_system: "mysql", db_instance: "my-1" },
      ],
    });
    expect(rows.map((row) => `${row.db_system}|${row.db_instance}`)).toEqual([
      "mariadb|maria-1",
      "mysql|my-1",
    ]);
    expect(rows[0].metrics?.saturation.used).toBe(7);
  });

  it("keeps a metrics-only instance as MySQL, since nothing says otherwise", () => {
    const rows = unionFleetRows([], new Map([["mysql|maria-1", set(7)]]), {});
    expect(rows.map((row) => row.db_system)).toEqual(["mysql"]);
  });

  it("follows the engine filter after relabelling", () => {
    const metrics = new Map([["mysql|maria-1", set(7)]]);
    const serverInstances = [{ db_system: "mariadb", db_instance: "maria-1" }];
    expect(unionFleetRows([], metrics, { system: "mysql", serverInstances })).toEqual([]);
    expect(
      unionFleetRows([], metrics, { system: "mariadb", serverInstances }).map((r) => r.db_instance),
    ).toEqual(["maria-1"]);
  });
});
