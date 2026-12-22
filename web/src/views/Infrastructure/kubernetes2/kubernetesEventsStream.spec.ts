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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import searchService from "@/services/search";
import { queryClient } from "@/composables/query/queryClient";
import { useKubernetesInventory, type K8sTime } from "./useKubernetesInventory";
import { QUERY_STREAM } from "./kubernetesQueries";
import { setStreamColumns } from "./kubernetesFlatten";
import { parseUrlState, type K8sUrlState } from "./kubernetesUrlState";
import { LEVEL2_COLUMNS, LEVEL3_COLUMNS } from "./__fixtures__/flattenSchemas";

const getStreams = vi.fn();
const getStream = vi.fn();

vi.mock("@/services/search", () => ({ default: { metrics_query: vi.fn() } }));
vi.mock("@/composables/useStreamingSearch", async () => {
  const { streamSearchApi } = await import("./__fixtures__/streamSearchMock");
  return { default: () => streamSearchApi((args) => search(args)) };
});
vi.mock("@/composables/useStreams", () => ({ default: () => ({ getStreams, getStream }) }));

const metricsQuery = vi.mocked(searchService.metrics_query);
const search = vi.hoisted(() => vi.fn());

const END = 1_700_000_000_000_000;
const START = END - 3_600_000_000;
const DAY = 86_400_000_000;

const ALL_METRIC_STREAMS = [...new Set(Object.values(QUERY_STREAM))];

type Store = Record<string, Record<string, string[]>>;

// Stream name -> cluster -> event notes, so a query only sees rows of the stream and cluster it names.
let store: Store = {};
let schemas: Record<string, string[]> = {};
let lastSeen: Record<string, number> = {};
// Cluster -> event timestamp; rows outside a query's start_time..end_time are not returned.
let rowTs: Record<string, number> = {};
let failingLookups: string[] = [];

const sentSql = () => search.mock.calls.map(([args]: any[]) => args.query.query.sql as string);
const fromOf = (sql: string) => /FROM "([^"]+)"/.exec(sql)?.[1] ?? null;
const eventSqls = () => sentSql().filter((sql) => /ROW_NUMBER\(\) OVER/.test(sql));
const LOOKUP = /^SELECT k8s_cluster AS c, max\(_timestamp\) AS last_seen FROM /;
const lookupSqls = () => sentSql().filter((sql) => LOOKUP.test(sql));

type Query = { sql: string; start_time?: number; end_time?: number };

const rowsFor = ({ sql, start_time, end_time }: Query) => {
  if (sql.startsWith("SELECT kind, name") || sql.includes("k8s_resource_name = ")) return [];
  const stream = fromOf(sql);
  const scoped = /k8s_cluster = '([^']*)'/.exec(sql)?.[1];
  const byCluster = (stream && store[stream]) || {};
  return Object.entries(byCluster)
    .filter(([cluster]) => !scoped || cluster === scoped)
    .filter(([cluster]) => {
      const ts = rowTs[cluster] ?? END - 1000;
      return (
        (start_time === undefined || ts >= start_time) && (end_time === undefined || ts <= end_time)
      );
    })
    .flatMap(([cluster, notes]) =>
      notes.map((note, i) => ({
        event_name: `ev-${i}`,
        k8s_namespace_name: "default",
        k8s_cluster: cluster,
        c: cluster,
        total: notes.length,
        warnings: 0,
        body_object_type: "Warning",
        body_object_reason: "BackOff",
        body_object_note: note,
        last_seen: lastSeen[stream ?? ""] ?? rowTs[cluster] ?? END - 1000,
        _timestamp: rowTs[cluster] ?? END - 1000,
      })),
    );
};

const setup = async (
  query: Record<string, string>,
  {
    logs,
    clusters = ["A"],
    readable = Object.keys(logs),
    brokenSchemas = [],
    startUs = START,
  }: {
    logs: Record<string, string[]>;
    clusters?: string[];
    readable?: string[];
    brokenSchemas?: string[];
    startUs?: number;
  },
) => {
  schemas = logs;
  getStreams.mockImplementation(async (type: string) => ({
    list: (type === "metrics" ? ALL_METRIC_STREAMS : readable.filter((n) => n in logs)).map(
      (name) => ({ name }),
    ),
  }));
  getStream.mockImplementation(async (name: string) => {
    if (brokenSchemas.includes(name)) throw new Error("schema down");
    return { schema: (schemas[name] ?? []).map((n) => ({ name: n })) };
  });
  metricsQuery.mockImplementation((async () => ({
    data: {
      data: {
        result: clusters.map((c) => ({ metric: { k8s_cluster: c }, value: [1, "1"] })),
      },
    },
  })) as any);
  const state = ref<K8sUrlState>(parseUrlState(query));
  const time = ref<K8sTime>({ start: startUs, end: END, relative: true });
  const inv = useKubernetesInventory(
    () => state.value,
    () => time.value,
    () => "org1",
  );
  await inv.loadStreams();
  return { inv, state };
};

describe("k8s events stream resolution (#18223)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    store = {};
    lastSeen = {};
    rowTs = {};
    failingLookups = [];
    search.mockImplementation((async (args: any) => {
      const sql: string = args.query.query.sql;
      if (sql.includes("GROUP BY k8s_cluster") && failingLookups.includes(fromOf(sql) ?? "")) {
        throw new Error("lookup down");
      }
      return { data: { hits: rowsFor(args.query.query) } };
    }) as any);
  });

  afterEach(() => setStreamColumns(null));

  it("reads events from team_a_k8s_events when the org has no k8s_events", async () => {
    store = { team_a_k8s_events: { A: ["pod A crashed"] } };
    const { inv } = await setup(
      { view: "events", cluster: "A" },
      { logs: { team_a_k8s_events: LEVEL3_COLUMNS } },
    );
    await inv.load();
    expect(eventSqls().length).toBeGreaterThan(0);
    for (const sql of eventSqls()) expect(fromOf(sql)).toBe("team_a_k8s_events");
    expect(inv.events.value.map((e) => e.note)).toEqual(["pod A crashed"]);
  });

  it("reads warnings and objects for the pods view from team_a_k8s_events too", async () => {
    store = { team_a_k8s_events: { A: ["pod A crashed"] } };
    const { inv } = await setup(
      { view: "pods", cluster: "A" },
      { logs: { team_a_k8s_events: LEVEL3_COLUMNS } },
    );
    await inv.load();
    const sqls = sentSql();
    expect(sqls.some((sql) => sql.includes("k8s_resource_name = "))).toBe(true);
    expect(sqls.some((sql) => sql.startsWith("SELECT kind, name"))).toBe(true);
    for (const sql of sqls) expect(fromOf(sql)).toBe("team_a_k8s_events");
  });

  it("prefers team_a_k8s_events over a stale k8s_events with no rows for the cluster", async () => {
    store = { k8s_events: { Z: ["other cluster"] }, team_a_k8s_events: { A: ["pod A crashed"] } };
    const { inv } = await setup(
      { view: "events", cluster: "A" },
      { logs: { k8s_events: LEVEL3_COLUMNS, team_a_k8s_events: LEVEL3_COLUMNS } },
    );
    await inv.load();
    expect(inv.events.value.map((e) => e.note)).toEqual(["pod A crashed"]);
    expect(eventSqls().length).toBeGreaterThan(0);
    for (const sql of eventSqls()) expect(fromOf(sql)).toBe("team_a_k8s_events");
  });

  it("queries each cluster's own stream when the cluster changes", async () => {
    store = { team_a_k8s_events: { A: ["from a"] }, team_b_k8s_events: { B: ["from b"] } };
    const { inv, state } = await setup(
      { view: "events", cluster: "A" },
      {
        logs: { team_a_k8s_events: LEVEL3_COLUMNS, team_b_k8s_events: LEVEL3_COLUMNS },
        clusters: ["A", "B"],
      },
    );
    await inv.load();
    expect(inv.events.value.map((e) => e.note)).toEqual(["from a"]);
    expect(new Set(eventSqls().map(fromOf))).toEqual(new Set(["team_a_k8s_events"]));
    search.mockClear();
    state.value = parseUrlState({ view: "events", cluster: "B" });
    await inv.load();
    expect(inv.events.value.map((e) => e.note)).toEqual(["from b"]);
    expect(new Set(eventSqls().map(fromOf))).toEqual(new Set(["team_b_k8s_events"]));
  });

  it("resolves columns per stream, not from one shared column set", async () => {
    store = { team_a_k8s_events: { A: ["from a"] }, team_b_k8s_events: { B: ["from b"] } };
    const { inv, state } = await setup(
      { view: "events", cluster: "A" },
      {
        logs: { team_a_k8s_events: LEVEL3_COLUMNS, team_b_k8s_events: LEVEL2_COLUMNS },
        clusters: ["A", "B"],
      },
    );
    await inv.load();
    const a = eventSqls().find((sql) => fromOf(sql) === "team_a_k8s_events");
    expect(a).toContain("body_object_kind = 'Event'");
    search.mockClear();
    state.value = parseUrlState({ view: "events", cluster: "B" });
    await inv.load();
    const b = eventSqls().find((sql) => fromOf(sql) === "team_b_k8s_events");
    expect(b).toContain("json_get_str(body_object,'kind') = 'Event'");
    expect(b).not.toContain("body_object_kind");
  });

  it("names the cluster and the stream searched when no candidate has the cluster's events", async () => {
    store = { team_a_k8s_events: { Z: ["other cluster"] } };
    const { inv } = await setup(
      { view: "events", cluster: "cluster-alpha" },
      { logs: { team_a_k8s_events: LEVEL3_COLUMNS }, clusters: ["cluster-alpha"] },
    );
    await inv.load();
    expect(inv.events.value).toEqual([]);
    expect(inv.eventsStream.value).toBe("team_a_k8s_events");
    expect(inv.eventsEmpty.value).toEqual({
      cluster: "cluster-alpha",
      stream: "team_a_k8s_events",
    });
  });

  it("runs no candidate lookup when the org only has k8s_events", async () => {
    store = { k8s_events: { A: ["pod A crashed"] } };
    const { inv } = await setup(
      { view: "events", cluster: "A" },
      { logs: { k8s_events: LEVEL3_COLUMNS } },
    );
    await inv.load();
    const sqls = sentSql();
    expect(lookupSqls()).toEqual([]);
    for (const sql of sqls) expect(fromOf(sql)).toBe("k8s_events");
    expect(getStream.mock.calls.map(([name]) => name)).toEqual(["k8s_events"]);
    expect(inv.events.value.map((e) => e.note)).toEqual(["pod A crashed"]);
  });

  it("looks up each scoped candidate's clusters", async () => {
    store = { team_a_k8s_events: { A: ["a"] }, team_b_k8s_events: { B: ["b"] } };
    const { inv } = await setup(
      { view: "events", cluster: "A" },
      {
        logs: { team_a_k8s_events: LEVEL3_COLUMNS, team_b_k8s_events: LEVEL3_COLUMNS },
        clusters: ["A", "B"],
      },
    );
    await inv.load();
    const lookups = lookupSqls();
    expect(lookups.map(fromOf).sort()).toEqual(["team_a_k8s_events", "team_b_k8s_events"]);
    for (const sql of lookups)
      expect(sql).toMatch(/WHERE k8s_cluster IS NOT NULL GROUP BY k8s_cluster$/);
  });

  it.each([
    ["widens a short range to the last day", START, END - DAY],
    ["widens a multi-day range to its start", END - 3 * DAY, END - 3 * DAY],
    ["caps a long range at seven days", END - 30 * DAY, END - 7 * DAY],
  ])("%s for the cluster lookup", async (_label, startUs, expectedStart) => {
    store = { team_a_k8s_events: { A: ["a"] }, team_b_k8s_events: { B: ["b"] } };
    const { inv } = await setup(
      { view: "events", cluster: "A" },
      {
        logs: { team_a_k8s_events: LEVEL3_COLUMNS, team_b_k8s_events: LEVEL3_COLUMNS },
        clusters: ["A", "B"],
        startUs,
      },
    );
    await inv.load();
    const windows = search.mock.calls
      .map(([args]: any[]) => args.query.query)
      .filter((q: any) => LOOKUP.test(q.sql));
    expect(windows).toHaveLength(2);
    for (const q of windows) {
      expect(q.end_time).toBe(END);
      expect(q.start_time).toBe(expectedStart);
    }
  });

  it("sends the events SQL of a mapped cluster before a refresh's lookup settles", async () => {
    store = { team_a_k8s_events: { A: ["a"] }, team_b_k8s_events: { B: ["b"] } };
    const { inv } = await setup(
      { view: "events", cluster: "A" },
      {
        logs: { team_a_k8s_events: LEVEL3_COLUMNS, team_b_k8s_events: LEVEL3_COLUMNS },
        clusters: ["A", "B"],
      },
    );
    await inv.load();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const base = search.getMockImplementation()!;
    search.mockImplementation((async (args: any) => {
      if (LOOKUP.test(args.query.query.sql)) await gate;
      return base(args);
    }) as any);
    search.mockClear();
    const done = inv.load({ force: true });
    await vi.waitFor(() => expect(eventSqls().length).toBeGreaterThan(0));
    for (const sql of eventSqls()) expect(fromOf(sql)).toBe("team_a_k8s_events");
    release();
    await done;
    expect(inv.events.value.map((e) => e.note)).toEqual(["a"]);
  });

  it("maps a cluster whose only events are older than the selected range to its own stream", async () => {
    store = { team_a_k8s_events: { A: ["a"] }, team_b_k8s_events: { B: ["old b"] } };
    rowTs = { B: END - 3 * 3_600_000_000 };
    const { inv } = await setup(
      { view: "events", cluster: "B" },
      {
        logs: { team_a_k8s_events: LEVEL3_COLUMNS, team_b_k8s_events: LEVEL3_COLUMNS },
        clusters: ["A", "B"],
      },
    );
    await inv.load();
    expect(inv.eventsStream.value).toBe("team_b_k8s_events");
    expect(inv.events.value).toEqual([]);
    expect(inv.eventsEmpty.value).toEqual({ cluster: "B", stream: "team_b_k8s_events" });
  });

  it("lists the clusters of the events streams when metrics name none", async () => {
    store = { team_a_k8s_events: { A: ["from a"] }, team_b_k8s_events: { B: ["from b"] } };
    const { inv, state } = await setup(
      { view: "events" },
      {
        logs: { team_a_k8s_events: LEVEL3_COLUMNS, team_b_k8s_events: LEVEL3_COLUMNS },
        clusters: [],
      },
    );
    await inv.load();
    expect(inv.metricClusters.value).toEqual([]);
    expect(inv.clusters.value).toEqual(["A", "B"]);
    expect(inv.effectiveCluster.value).toBe("A");
    expect(inv.events.value.map((e) => e.note)).toEqual(["from a"]);
    state.value = parseUrlState({ view: "events", cluster: "B" });
    await inv.load();
    expect(inv.eventsStream.value).toBe("team_b_k8s_events");
    expect(inv.events.value.map((e) => e.note)).toEqual(["from b"]);
  });

  it("drops a cluster lookup that lands after an org switch", async () => {
    store = { team_a_k8s_events: { A: ["a"] }, team_b_k8s_events: { B: ["b"] } };
    const { inv } = await setup(
      { view: "events", cluster: "B" },
      {
        logs: { team_a_k8s_events: LEVEL3_COLUMNS, team_b_k8s_events: LEVEL3_COLUMNS },
        clusters: ["A", "B"],
      },
    );
    const held: Array<() => void> = [];
    search.mockImplementation((async (args: any) => {
      const sql: string = args.query.query.sql;
      if (LOOKUP.test(sql)) await new Promise<void>((resolve) => held.push(resolve));
      return { data: { hits: rowsFor(args.query.query) } };
    }) as any);
    const stale = inv.load();
    await vi.waitFor(() => expect(held).toHaveLength(2));
    inv.reset();
    await inv.loadStreams();
    held.forEach((release) => release());
    await stale;
    // Applied, the stale lookup would map cluster B to team_b_k8s_events.
    expect(inv.eventsStream.value).toBe("team_a_k8s_events");
    expect(inv.loaded.value).toBe(false);
  });

  it("resolves a cluster present in two streams to the one with the newest rows", async () => {
    store = { k8s_events: { A: ["old"] }, team_a_k8s_events: { A: ["new"] } };
    lastSeen = { k8s_events: END - 5_000, team_a_k8s_events: END - 10 };
    const { inv } = await setup(
      { view: "events", cluster: "A" },
      { logs: { k8s_events: LEVEL3_COLUMNS, team_a_k8s_events: LEVEL3_COLUMNS } },
    );
    await inv.load();
    expect(inv.eventsStream.value).toBe("team_a_k8s_events");
    expect(inv.events.value.map((e) => e.note)).toEqual(["new"]);
    expect(inv.eventsEmpty.value).toBeNull();
  });

  it("never queries a stream the user cannot read", async () => {
    store = { team_a_k8s_events: { A: ["pod A crashed"] }, secret_k8s_events: { A: ["secret"] } };
    const { inv } = await setup(
      { view: "events", cluster: "A" },
      {
        logs: { team_a_k8s_events: LEVEL3_COLUMNS, secret_k8s_events: LEVEL3_COLUMNS },
        readable: ["team_a_k8s_events", "k8s_events"],
      },
    );
    await inv.load();
    expect(getStream.mock.calls.map(([name]) => name)).not.toContain("secret_k8s_events");
    expect(new Set(sentSql().map(fromOf))).toEqual(new Set(["team_a_k8s_events"]));
  });

  it("drops a candidate whose schema lookup fails instead of reading it unscoped", async () => {
    store = { team_a_k8s_events: { A: ["pod A crashed"] }, team_b_k8s_events: { A: ["other"] } };
    const { inv } = await setup(
      { view: "events", cluster: "A" },
      {
        logs: { team_a_k8s_events: LEVEL3_COLUMNS, team_b_k8s_events: LEVEL3_COLUMNS },
        brokenSchemas: ["team_b_k8s_events"],
      },
    );
    await inv.load();
    expect(inv.eventsScoped.value).toBe(true);
    expect(new Set(sentSql().map(fromOf))).toEqual(new Set(["team_a_k8s_events"]));
    expect(inv.failed.value.has("SCHEMA:team_b_k8s_events")).toBe(true);
    expect(inv.banners.value.map((b) => b.id)).toContain("partial-failure");
  });

  it("surfaces a dropped candidate and names only the stream it searched", async () => {
    store = { team_a_k8s_events: { Z: ["z"] }, team_b_k8s_events: { A: ["pod A crashed"] } };
    const { inv } = await setup(
      { view: "events", cluster: "A" },
      {
        logs: { team_a_k8s_events: LEVEL3_COLUMNS, team_b_k8s_events: LEVEL3_COLUMNS },
        brokenSchemas: ["team_b_k8s_events"],
      },
    );
    await inv.load();
    expect(inv.events.value).toEqual([]);
    expect(inv.eventsEmpty.value).toEqual({ cluster: "A", stream: "team_a_k8s_events" });
    expect(inv.failed.value.has("SCHEMA:team_b_k8s_events")).toBe(true);
    expect(inv.banners.value.map((b) => b.id)).toContain("partial-failure");
    inv.reset();
    expect(inv.failed.value.size).toBe(0);
  });

  it("reports an error when the only candidate's schema lookup fails", async () => {
    const { inv } = await setup(
      { view: "events", cluster: "A" },
      { logs: { team_a_k8s_events: LEVEL3_COLUMNS }, brokenSchemas: ["team_a_k8s_events"] },
    );
    expect(inv.detection.value).toBe("error");
  });

  describe("when a cluster lookup fails", () => {
    const logs = {
      k8s_events: LEVEL3_COLUMNS,
      team_a_k8s_events: LEVEL3_COLUMNS,
      team_b_k8s_events: LEVEL3_COLUMNS,
    };

    it("reads the stream whose lookup failed, not the default, for an unmapped cluster", async () => {
      store = { k8s_events: { Z: ["other"] }, team_a_k8s_events: { A: ["pod A crashed"] } };
      failingLookups = ["team_a_k8s_events"];
      const { inv } = await setup({ view: "events", cluster: "A" }, { logs });
      await inv.load();
      expect(inv.eventsStream.value).toBe("team_a_k8s_events");
      expect(inv.events.value.map((e) => e.note)).toEqual(["pod A crashed"]);
      expect(inv.failed.value.has("CS:team_a_k8s_events")).toBe(true);
    });

    it.each([
      ["team_a_k8s_events first", ["team_a_k8s_events", "team_b_k8s_events"]],
      ["team_b_k8s_events first", ["team_b_k8s_events", "team_a_k8s_events"]],
    ])("picks the first failed stream by name when %s fails", async (_label, settleOrder) => {
      store = { team_a_k8s_events: { A: ["a"] }, team_b_k8s_events: { A: ["b"] } };
      const held = new Map<string, () => void>();
      search.mockImplementation((async (args: any) => {
        const sql: string = args.query.query.sql;
        const stream = fromOf(sql) ?? "";
        if (LOOKUP.test(sql) && stream !== "k8s_events") {
          await new Promise<void>((resolve) => held.set(stream, resolve));
          throw new Error("lookup down");
        }
        return { data: { hits: rowsFor(args.query.query) } };
      }) as any);
      // Listed out of name order, so only sorting the candidates picks team_a.
      const { inv } = await setup(
        { view: "events", cluster: "A" },
        { logs, readable: ["team_b_k8s_events", "team_a_k8s_events", "k8s_events"] },
      );
      const loading = inv.load();
      await vi.waitFor(() => expect(held.size).toBe(2));
      for (const name of settleOrder) held.get(name)!();
      await loading;
      expect(inv.eventsStream.value).toBe("team_a_k8s_events");
      expect(inv.failed.value.has("CS:team_a_k8s_events")).toBe(true);
      expect(inv.failed.value.has("CS:team_b_k8s_events")).toBe(true);
    });

    it("names the stream it actually searched in the empty state", async () => {
      store = { k8s_events: { Z: ["other"] } };
      failingLookups = ["team_b_k8s_events"];
      const { inv } = await setup({ view: "events", cluster: "A" }, { logs });
      await inv.load();
      expect(inv.events.value).toEqual([]);
      expect(inv.eventsEmpty.value).toEqual({ cluster: "A", stream: "team_b_k8s_events" });
      for (const sql of eventSqls()) expect(fromOf(sql)).toBe("team_b_k8s_events");
    });

    it("still maps a cluster the healthy lookups found", async () => {
      store = { team_a_k8s_events: { A: ["pod A crashed"] }, team_b_k8s_events: { B: ["b"] } };
      failingLookups = ["team_b_k8s_events"];
      const { inv } = await setup({ view: "events", cluster: "A" }, { logs });
      await inv.load();
      expect(inv.eventsStream.value).toBe("team_a_k8s_events");
    });

    it("reads a legacy unscoped k8s_events for a cluster no team stream holds", async () => {
      store = { k8s_events: { C: ["legacy"] }, team_a_k8s_events: { A: ["a"] } };
      const { inv } = await setup(
        { view: "events", cluster: "C" },
        {
          logs: {
            k8s_events: LEVEL3_COLUMNS.filter((c) => c !== "k8s_cluster"),
            team_a_k8s_events: LEVEL3_COLUMNS,
          },
          clusters: ["A", "C"],
        },
      );
      await inv.load();
      expect(inv.eventsStream.value).toBe("k8s_events");
      expect(inv.eventsScoped.value).toBe(false);
      expect(inv.events.value.map((e) => e.note)).toEqual(["legacy"]);
    });

    it("reads a scoped k8s_events and names it when no stream holds the cluster", async () => {
      store = { k8s_events: { Z: ["z"] }, team_a_k8s_events: { A: ["a"] } };
      const { inv } = await setup(
        { view: "events", cluster: "Q" },
        {
          logs: { k8s_events: LEVEL3_COLUMNS, team_a_k8s_events: LEVEL3_COLUMNS },
          clusters: ["A", "Q"],
        },
      );
      await inv.load();
      expect(inv.eventsStream.value).toBe("k8s_events");
      expect(inv.events.value).toEqual([]);
      expect(inv.eventsEmpty.value).toEqual({ cluster: "Q", stream: "k8s_events" });
    });

    it("ignores a mapping to a stream that left the candidates while the lookup ran", async () => {
      store = { team_a_k8s_events: { A: ["a"] }, team_b_k8s_events: { B: ["b"] } };
      const { inv } = await setup({ view: "events", cluster: "B" }, { logs, clusters: ["A", "B"] });
      const held: Array<() => void> = [];
      search.mockImplementation((async (args: any) => {
        const sql: string = args.query.query.sql;
        if (LOOKUP.test(sql)) await new Promise<void>((resolve) => held.push(resolve));
        return { data: { hits: rowsFor(args.query.query) } };
      }) as any);
      const loading = inv.load();
      await vi.waitFor(() => expect(held).toHaveLength(3));
      getStreams.mockImplementation(async (type: string) => ({
        list: (type === "metrics" ? ALL_METRIC_STREAMS : ["k8s_events", "team_a_k8s_events"]).map(
          (name) => ({ name }),
        ),
      }));
      await inv.loadStreams();
      held.forEach((release) => release());
      await loading;
      expect(inv.eventsStream.value).toBe("k8s_events");
    });

    it("falls back to the default stream when every lookup succeeded and none holds the cluster", async () => {
      store = { team_a_k8s_events: { Z: ["z"] }, team_b_k8s_events: { Y: ["y"] } };
      const { inv } = await setup({ view: "events", cluster: "A" }, { logs });
      await inv.load();
      expect(inv.eventsStream.value).toBe("k8s_events");
      expect(inv.eventsEmpty.value).toEqual({ cluster: "A", stream: "k8s_events" });
      expect(inv.failed.value.size).toBe(0);
    });

    it("forgets the failures on an org switch", async () => {
      store = { team_a_k8s_events: { A: ["a"] } };
      failingLookups = ["team_a_k8s_events"];
      const { inv } = await setup({ view: "events", cluster: "A" }, { logs });
      await inv.load();
      expect(inv.failed.value.has("CS:team_a_k8s_events")).toBe(true);
      inv.reset();
      expect(inv.eventsStream.value).toBeNull();
      // One candidate runs no lookup, so a failure carried over would stay in the committed set.
      failingLookups = [];
      getStreams.mockImplementation(async (type: string) => ({
        list: (type === "metrics" ? ALL_METRIC_STREAMS : ["team_a_k8s_events"]).map((name) => ({
          name,
        })),
      }));
      await inv.loadStreams();
      await inv.load();
      expect(inv.events.value.map((e) => e.note)).toEqual(["a"]);
      expect(inv.failed.value.size).toBe(0);
      expect(inv.banners.value.map((b) => b.id)).not.toContain("partial-failure");
    });
  });

  it("forgets every candidate and mapping when the org switches", async () => {
    store = { team_a_k8s_events: { A: ["a"] }, team_b_k8s_events: { B: ["b"] } };
    const { inv } = await setup(
      { view: "events", cluster: "A" },
      { logs: { team_a_k8s_events: LEVEL3_COLUMNS, team_b_k8s_events: LEVEL3_COLUMNS } },
    );
    await inv.load();
    expect(inv.eventsStream.value).toBe("team_a_k8s_events");
    inv.reset();
    expect(inv.eventsStream.value).toBeNull();
    expect(inv.hasEvents.value).toBe(false);
    expect(inv.eventsEmpty.value).toBeNull();
    expect(inv.events.value).toEqual([]);
    search.mockClear();
    await inv.load();
    expect(search).not.toHaveBeenCalled();
  });
  describe("on a team stream beyond the list queries", () => {
    const logs = { k8s_events: LEVEL3_COLUMNS, team_a_k8s_events: LEVEL3_COLUMNS };
    const TEAM = "team_a_k8s_events";
    const HPA = "hpa/A/ns/h";
    const stubStore = () => {
      store = { k8s_events: { Z: ["other"] }, [TEAM]: { A: ["a"] } };
    };
    // Candidate lookups legitimately read every stream; everything else must stay on the cluster's own.
    const readSqls = () => sentSql().filter((sql) => !LOOKUP.test(sql));
    const warningSqls = () => readSqls().filter((sql) => sql.startsWith("SELECT kind, name"));
    const objectDetailSqls = () =>
      readSqls().filter((sql) => sql.includes("event_name = 'h'") && sql.endsWith("LIMIT 1"));
    const drawerEventSqls = () => readSqls().filter((sql) => sql.endsWith("LIMIT 100"));
    const recentEventSqls = () => readSqls().filter((sql) => sql.endsWith("LIMIT 10"));
    const expectAllOnTeam = () => {
      expect(readSqls().length).toBeGreaterThan(0);
      for (const sql of readSqls()) expect(fromOf(sql)).toBe(TEAM);
    };

    it("reads the drawer object and events, the warnings and the recent events from it", async () => {
      stubStore();
      const { inv } = await setup({ view: "workloads", cluster: "A", details: HPA }, { logs });
      await inv.load();
      expect(objectDetailSqls().length).toBeGreaterThan(0);
      expect(drawerEventSqls().length).toBeGreaterThan(0);
      expect(warningSqls().length).toBeGreaterThan(0);
      expect(recentEventSqls().length).toBeGreaterThan(0);
      expectAllOnTeam();
    });

    it("reads a drawer opened on a loaded page from it", async () => {
      stubStore();
      const { inv, state } = await setup({ view: "workloads", cluster: "A" }, { logs });
      await inv.load();
      search.mockClear();
      state.value = parseUrlState({ view: "workloads", cluster: "A", details: HPA });
      await inv.load();
      expect(objectDetailSqls().length).toBeGreaterThan(0);
      expect(drawerEventSqls().length).toBeGreaterThan(0);
      expect(warningSqls().length).toBeGreaterThan(0);
      expectAllOnTeam();
    });

    it("reads the overview warnings and object lists from it", async () => {
      stubStore();
      const { inv } = await setup({ view: "cluster", cluster: "A" }, { logs });
      await inv.load();
      expect(warningSqls().length).toBeGreaterThan(0);
      expect(readSqls().some((sql) => sql.includes("body_object_metadata"))).toBe(true);
      expectAllOnTeam();
    });

    it("commits the rows with the stream they were planned with when the candidates change during the cluster queries", async () => {
      store = { k8s_events: { Z: ["other"] }, team_a_k8s_events: { Z: ["z"] } };
      failingLookups = [TEAM];
      const { inv } = await setup(
        { view: "events", cluster: "A" },
        { logs: { ...logs, team_b_k8s_events: LEVEL3_COLUMNS } },
      );
      const held: Array<() => void> = [];
      let holding = true;
      metricsQuery.mockImplementation((async () => {
        if (holding) await new Promise<void>((resolve) => held.push(resolve));
        return { data: { data: { result: [{ metric: { k8s_cluster: "A" }, value: [1, "1"] }] } } };
      }) as any);
      const loading = inv.load();
      // The events read is planned once the lookup lands; the candidates change after that.
      await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
      await vi.waitFor(() => expect(eventSqls().length).toBeGreaterThan(0));
      getStreams.mockImplementation(async (type: string) => ({
        list: (type === "metrics" ? ALL_METRIC_STREAMS : ["k8s_events", TEAM]).map((name) => ({
          name,
        })),
      }));
      await inv.loadStreams();
      // The dropped candidate cleared the failed-lookup hint, so the live stream is now the default.
      expect(inv.eventsStream.value).toBe("k8s_events");
      holding = false;
      held.forEach((release) => release());
      await loading;
      expect(inv.eventsEmpty.value).toEqual({ cluster: "A", stream: TEAM });
    });

    it("keeps the stream a cluster maps to through a refresh of the stream list", async () => {
      stubStore();
      const { inv } = await setup({ view: "events", cluster: "A" }, { logs });
      await inv.load();
      expect(inv.eventsStream.value).toBe(TEAM);
      await inv.loadStreams({ force: true });
      expect(inv.eventsStream.value).toBe(TEAM);
      expect(inv.eventsScoped.value).toBe(true);
      await inv.load({ force: true });
      expect(inv.eventsStream.value).toBe(TEAM);
    });

    it("keeps the stream a failed lookup points at through a refresh of the stream list", async () => {
      stubStore();
      failingLookups = [TEAM];
      const { inv } = await setup({ view: "events", cluster: "A" }, { logs });
      await inv.load();
      expect(inv.eventsStream.value).toBe(TEAM);
      await inv.loadStreams({ force: true });
      expect(inv.eventsStream.value).toBe(TEAM);
    });
  });
});
