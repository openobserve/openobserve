// Copyright 2026 OpenObserve Inc.

import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import { raw, type TranslateFn } from "@/types/i18n";
import {
  DAY_US,
  HOUR_US,
  VALUE_COUNT_SIZE,
  clearValueCounts,
  fieldValueList,
  filterNotSeenText,
  dataSpanDays,
  insertLabelIntoPromql,
  isIngestArtifact,
  loadValueCounts,
  recentActivity,
  streamOptions,
  useFilterDiscovery,
  valueNotSeenHint,
  type DiscoveryStream,
} from "./useStreamDiscovery";

type Handlers = { data: (p: unknown, r: unknown) => void; error: () => void; complete: () => void };
const stream = vi.fn();

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (...args: unknown[]) => stream(...args),
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

const t = i18n.global.t as unknown as TranslateFn;
const NOW = 1_700_000_000_000_000;
const ctx = { org: "default", streamType: "logs", streamName: "k8s_events" };

const answerWith = (byKeyword: Record<string, [string, number][] | null>) =>
  stream.mockImplementation((req: { queryReq: { keyword?: string } }, handlers: Handlers) => {
    const values = byKeyword[req.queryReq.keyword ?? ""];
    if (values === null) return handlers.error();
    const hit = { values: (values ?? []).map(([key, n]) => ({ zo_sql_key: key, zo_sql_num: n })) };
    handlers.data({}, { type: "search_response_hits", content: { results: { hits: [hit] } } });
    handlers.complete();
  });

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("streamOptions", () => {
  const row = (name: string, lastAgoUs: number | null, extra: Partial<DiscoveryStream> = {}) => ({
    name,
    stats:
      lastAgoUs === null
        ? { doc_num: 0, doc_time_min: 0, doc_time_max: 0 }
        : {
            doc_num: 44_000,
            doc_time_min: NOW - lastAgoUs - 2 * HOUR_US,
            doc_time_max: NOW - lastAgoUs,
          },
    ...extra,
  });

  it.each([
    {
      name: "receiving first with last event and rate, system streams after user ones, no-data last and greyed",
      streams: [
        row("_sys", 12_000_000),
        row("old", 2 * DAY_US),
        row("nginx", 12_000_000),
        row("never", null),
      ],
      expected: [
        ["Receiving data", undefined],
        ["nginx", "Active in the last hour · 22K/h"],
        ["_sys", "Active in the last hour · 22K/h"],
        ["No recent data", undefined],
        ["old", undefined],
        ["never", undefined],
      ],
      stale: ["old", "never"],
    },
    {
      name: "a suggested stream the stats call quiet shows its reason alone",
      streams: [row("old", 2 * DAY_US)],
      suggested: [{ value: "old", reason: raw("Used by 2 alerts") }],
      expected: [["old", "Used by 2 alerts"]],
      stale: ["old"],
    },
    {
      name: "a suggested stream leads with its reason; one group needs no heading",
      streams: [row("a", 5 * HOUR_US), row("b", 60_000_000)],
      suggested: [{ value: "b", reason: raw("Used by 2 alerts") }],
      expected: [
        ["Suggested", undefined],
        ["b", "Used by 2 alerts · Active in the last hour · 22K/h"],
        ["Receiving data", undefined],
        ["a", "Last event 5 h ago · 22K/h"],
      ],
    },
    {
      name: "all streams in one group read as a plain list",
      streams: [row("a", 60_000_000), row("b", 60_000_000)],
      expected: [
        ["a", "Active in the last hour · 22K/h"],
        ["b", "Active in the last hour · 22K/h"],
      ],
    },
  ])("$name", ({ streams, suggested, expected, stale = [] }) => {
    const options = streamOptions(streams, { t, nowUs: NOW, suggested });
    expect(options.map((o) => [String(o.label), o.subLabel && String(o.subLabel)])).toEqual(
      expected,
    );
    expect(options.filter((o) => o.stale).map((o) => o.value)).toEqual(stale);
  });

  // Stats trail ingestion by up to an hour, so a stream they call quiet is asked directly, newest first.
  it("asks whether the newest quiet user streams are live and lists the live ones as receiving", () => {
    const quiet = Array.from({ length: 10 }, (_, i) => row(`s${i}`, 2 * DAY_US + i * HOUR_US));
    const asked: string[] = [];
    const options = streamOptions([...quiet, row("_sys_old", 2 * DAY_US)], {
      t,
      nowUs: NOW,
      activeNow: (name) => (asked.push(name), name === "s3" ? true : undefined),
    });
    expect(asked).toEqual(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"]);
    const live = options.find((o) => o.value === "s3")!;
    expect([String(live.subLabel), live.stale]).toEqual(["Active in the last hour", false]);
    expect(String(options[0].label)).toBe("Receiving data");
  });

  it("describes a metric by type, unit and help, and makes the help searchable", () => {
    const [cpu] = streamOptions(
      [
        row("node_cpu_seconds_total", 30_000_000, {
          stream_type: "metrics",
          metrics_meta: {
            metric_type: "Counter",
            metric_family_name: "node_cpu_seconds_total",
            help: "Seconds the CPUs spent in each mode",
            unit: "seconds",
          },
        }),
      ],
      { t, nowUs: NOW },
    );
    expect(String(cpu.subLabel)).toBe("Counter · seconds · Seconds the CPUs spent in each mode");
    expect(cpu.searchText).toContain("cpus spent");
  });

  it("keeps a metric findable by its name with spaces, even though its fallback help is hidden", () => {
    const [metric] = streamOptions(
      [
        row("api_requests_total", 30_000_000, {
          stream_type: "metrics",
          metrics_meta: {
            metric_type: "Counter",
            metric_family_name: "api_requests_total",
            help: "api requests total",
            unit: "",
          },
        }),
      ],
      { t, nowUs: NOW },
    );
    expect(metric.searchText).toBe("api requests total");
  });

  it("does not search across help and name, and adds no alias to non-metric streams", () => {
    const [real, logs] = streamOptions(
      [
        row("node_cpu_seconds_total", 30_000_000, {
          stream_type: "metrics",
          metrics_meta: {
            metric_type: "Counter",
            metric_family_name: "node_cpu_seconds_total",
            help: "Seconds the CPUs spent in each mode",
            unit: "seconds",
          },
        }),
        row("k8s_events", 30_000_000),
      ],
      { t, nowUs: NOW },
    );
    expect(real.searchText).toBe("seconds the cpus spent in each mode");
    expect(logs.searchText).toBeUndefined();
  });
});

describe("value counts", () => {
  beforeEach(() => {
    stream.mockReset();
    clearValueCounts();
  });

  it("asks the streaming values endpoint for the last 24 hours once per field", async () => {
    answerWith({ "": [["Killing", 53_920]] });
    const entry = await loadValueCounts(ctx, "body_object_reason");
    await loadValueCounts(ctx, "body_object_reason");
    expect(stream).toHaveBeenCalledTimes(1);
    const [request] = stream.mock.calls[0] as [
      { type: string; queryReq: { fields: string[]; start_time: number; end_time: number } },
    ];
    expect(request.type).toBe("values");
    expect(request.queryReq.fields).toEqual(["body_object_reason"]);
    expect(request.queryReq.end_time - request.queryReq.start_time).toBe(DAY_US);
    expect(entry.values).toEqual([{ value: "Killing", count: 53_920 }]);
  });

  it("asks again after a failed lookup", async () => {
    answerWith({ "": null });
    expect((await loadValueCounts(ctx, "reason")).state).toBe("failed");
    answerWith({ "": [["Killing", 3]] });
    expect((await loadValueCounts(ctx, "reason")).state).toBe("ready");
    expect(stream).toHaveBeenCalledTimes(2);
  });

  it("gives up on a lookup that never ends, so the list stops loading", async () => {
    vi.useFakeTimers();
    stream.mockImplementation(() => {});
    const pending = loadValueCounts(ctx, "reason");
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await pending).state).toBe("failed");
    vi.useRealTimers();
  });

  // Each request is answered by hand: `quick` is the short look-back, `day` the 24-hour one.
  const heldAnswers = () => {
    const held: Record<string, Handlers> = {};
    stream.mockImplementation(
      (req: { queryReq: { start_time: number; end_time: number } }, handlers: Handlers) => {
        held[req.queryReq.end_time - req.queryReq.start_time === DAY_US ? "day" : "quick"] =
          handlers;
      },
    );
    const send = (which: "day" | "quick", values: [string, number][], done = true) => {
      const hit = { values: values.map(([key, n]) => ({ zo_sql_key: key, zo_sql_num: n })) };
      held[which].data({}, { type: "search_response_hits", content: { results: { hits: [hit] } } });
      if (done) held[which].complete();
    };
    return { held, send };
  };

  it("lists the quick look-back's values first and adds the 24-hour ones below them", async () => {
    const { send } = heldAnswers();
    const discovery = useFilterDiscovery(() => ctx, t);
    const loader = discovery.loadValues;
    const first = loader("level", "");
    send("quick", [
      ["INFO", 9],
      ["ERROR", 2],
    ]);
    expect(await first).toEqual(["INFO", "ERROR"]);
    expect(discovery.valueLabel("level", "INFO")?.detail).toBe("…");

    send("day", [
      ["ERROR", 8_374_925],
      ["WARN", 255_869],
      ["INFO", 900],
    ]);
    await flush();
    expect(discovery.loadValues).not.toBe(loader);
    expect(await discovery.loadValues("level", "")).toEqual(["INFO", "ERROR", "WARN"]);
    expect(discovery.valueLabel("level", "ERROR")?.detail).toBe("8.4M");
    expect(await discovery.loadValues("level", "")).toEqual(["ERROR", "WARN", "INFO"]);
    expect(stream).toHaveBeenCalledTimes(2);
  });

  it("takes an answer that lands after 30 seconds and never asks for it twice", async () => {
    vi.useFakeTimers();
    const { send } = heldAnswers();
    const pending = loadValueCounts(ctx, "reason");
    send("day", [["Killing", 5]], false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await pending).state).toBe("loading");
    await loadValueCounts(ctx, "reason");
    expect(stream).toHaveBeenCalledTimes(1);
    send("day", [["Killing", 53_920]]);
    expect(await loadValueCounts(ctx, "reason")).toMatchObject({
      state: "ready",
      values: [{ value: "Killing", count: 53_920 }],
    });
    expect(stream).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("keeps the listed values while a failed count loads again", async () => {
    const { held, send } = heldAnswers();
    const first = loadValueCounts(ctx, "reason");
    send("day", [["Killing", 5]], false);
    held.day.error();
    expect((await first).state).toBe("failed");
    void loadValueCounts(ctx, "reason");
    expect(fieldValueList(ctx, "reason")).toMatchObject({
      loading: true,
      counted: false,
      values: [{ value: "Killing" }],
    });
  });

  it("serves a typed search from a complete answer without another request", async () => {
    answerWith({
      "": [
        ["ERROR", 10],
        ["error_budget", 2],
        ["INFO", 9],
      ],
    });
    const { loadValues, valueLabel } = useFilterDiscovery(() => ctx, t);
    expect(await loadValues("level", "err")).toEqual(["ERROR", "error_budget"]);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(valueLabel("level", "ERROR")).toEqual({ label: "ERROR", detail: "10" });
  });

  const full = Array.from({ length: VALUE_COUNT_SIZE }, (_, i) => [`v${i}`, 100 - i]) as [
    string,
    number,
  ][];

  it.each([
    {
      name: "a typed value never seen names the closest values",
      values: [
        ["Pulled", 93_000],
        ["Killing", 53_920],
        ["OOMKilling", 412],
        ["Started", 9],
      ] as [string, number][],
      typed: ["OOMKilled"],
      op: "eq",
      hint: "OOMKilled hasn't appeared in the last 24 hours. Seen: OOMKilling (412), Killing (53,920), Pulled (93,000), and 1 more.",
    },
    {
      name: "the exact value differs only in case",
      values: [["ERROR", 3_509]] as [string, number][],
      typed: ["error"],
      op: "eq",
      hint: "error hasn't appeared in the last 24 hours. Seen: ERROR (3,509).",
    },
    {
      name: "a seen value",
      values: [["Killing", 1]] as [string, number][],
      typed: ["Killing"],
      op: "in",
      hint: undefined,
    },
    {
      name: "contains a seen part",
      values: [["Memory cgroup out of memory", 1]] as [string, number][],
      typed: ["out of memory"],
      op: "contains",
      hint: undefined,
    },
    {
      name: "a regex is not judged",
      values: [["a", 1]] as [string, number][],
      typed: ["b.*"],
      op: "regex",
      hint: undefined,
    },
    {
      name: "a field with no values",
      values: [] as [string, number][],
      typed: ["x"],
      op: "eq",
      hint: "No values in the last 24 hours",
    },
    {
      name: "a cut-off top list is not trusted alone",
      values: full,
      typed: ["rare"],
      op: "eq",
      hint: undefined,
    },
  ])("$name", async ({ values, typed, op, hint }) => {
    answerWith({ "": values });
    await loadValueCounts(ctx, "reason");
    const text = valueNotSeenHint(ctx, "reason", typed, op as never, t);
    expect(text && String(text)).toBe(hint);
  });

  it.each([
    {
      name: "a look-alike found by the value's first letters is named first",
      answers: { "": full, OOMK: [["OOMKilling", 412]] as [string, number][] },
      typed: "OOMKilled",
      hint: "OOMKilled hasn't appeared in the last 24 hours. Seen: OOMKilling (412), v0 (100), v1 (99), and 18 more.",
    },
    {
      name: "a value beyond the cut-off top list is seen",
      answers: { "": full, rare: [["rare", 2]] as [string, number][] },
      typed: "rare",
      hint: undefined,
    },
  ])("$name, once its lookup answers", async ({ answers, typed, hint }) => {
    answerWith(answers);
    await loadValueCounts(ctx, "reason");
    expect(valueNotSeenHint(ctx, "reason", [typed], "eq", t)).toBeUndefined();
    await flush();
    const text = valueNotSeenHint(ctx, "reason", [typed], "eq", t);
    expect(text && String(text)).toBe(hint);
  });
});

describe("filterNotSeenText", () => {
  beforeEach(() => {
    stream.mockReset();
    clearValueCounts();
  });
  const leaf = (field: string, values: string[], connector: "AND" | "OR" = "AND") => ({
    kind: "condition" as const,
    id: field,
    connector,
    field,
    operator: "eq" as const,
    values,
  });
  const tree = (...items: ReturnType<typeof leaf>[]) => ({
    kind: "group" as const,
    id: "root",
    connector: "AND" as const,
    items,
  });
  const halfHour = { ...ctx, windowUs: HOUR_US / 2 };

  it.each([
    [
      "the range's value counts",
      halfHour,
      tree(leaf("level", ["WARN"]), leaf("severity", ["Warning"])),
      'severity="Warning"',
      "30 minutes",
    ],
    [
      "the day's, worded as PromQL's",
      ctx,
      tree(leaf("severity", ["Warning"])),
      'severity="Warning"',
      "24 hours",
    ],
    ["nothing for a seen value", halfHour, tree(leaf("severity", ["WARN"])), undefined, undefined],
    [
      "nothing when an or joins the filters",
      halfHour,
      tree(leaf("k8s", ["a"]), leaf("severity", ["Warning"], "OR")),
      undefined,
      undefined,
    ],
  ])(
    "names a filter value missing from %s once the counts are in",
    async (_, at, filter, value, window) => {
      answerWith({
        "": [
          ["WARN", 24],
          ["INFO", 1_009],
        ],
      });
      const words = (window ?? "30 minutes") as never;
      expect(filterNotSeenText(at, filter, words, t)).toBeUndefined();
      await flush();
      const text = filterNotSeenText(at, filter, words, t);
      if (!value) return expect(text).toBeUndefined();
      expect(String(text)).toContain(value);
      expect(String(text)).toContain(window);
      expect(String(text)).toContain("WARN (24)");
    },
  );
});

describe("recentActivity", () => {
  beforeEach(() => {
    clearValueCounts();
    stream.mockReset();
  });

  it.each([
    { hits: [{ n: 3 }], active: true },
    { hits: [{ n: 0 }], active: false },
  ])("counts the last hour once and answers $active", async ({ hits, active }) => {
    stream.mockImplementation((_req: unknown, handlers: Handlers) => {
      handlers.data({}, { type: "search_response_hits", content: { results: { hits } } });
      handlers.complete();
    });
    const where = { org: "default", streamType: "traces" };
    expect(recentActivity(where, "default")).toBeUndefined();
    await flush();
    expect(recentActivity(where, "default")).toBe(active);
    expect(stream).toHaveBeenCalledTimes(1);
    const { query } = stream.mock.calls[0][0].queryReq;
    expect(query.end_time - query.start_time).toBe(HOUR_US);
  });
});

describe("dataSpanDays", () => {
  it.each([
    ["no stats", undefined, undefined],
    ["no first event", { doc_time_min: 0 }, undefined],
    ["half a day", { doc_time_min: NOW - DAY_US / 2 }, 0],
    ["three and a half days", { doc_time_min: NOW - 3.5 * DAY_US }, 3],
  ])("%s → %s", (_name, stats, days) => {
    expect(dataSpanDays(stats, NOW)).toBe(days);
  });
});

describe("isIngestArtifact", () => {
  it.each([
    ["body_duration__serde_json__private__number", true],
    ["body_duration", false],
    ["service_name", false],
  ])("%s → %s", (name, artifact) => {
    expect(isIngestArtifact(name)).toBe(artifact);
  });
});

describe("insertLabelIntoPromql", () => {
  const m = "node_cpu_seconds_total";
  it.each([
    ["", undefined, `avg by (k8s_node_name) (${m})`],
    ["", "n1", `${m}{k8s_node_name="n1"}`],
    [`rate(${m}[5m])`, "n1", `rate(${m}{k8s_node_name="n1"}[5m])`],
    [`rate(${m}{mode="idle"}[5m])`, 'a"b', `rate(${m}{mode="idle", k8s_node_name="a\\"b"}[5m])`],
    [`rate(${m}[5m])`, undefined, `avg by (k8s_node_name) (rate(${m}[5m]))`],
    [`sum by (cpu) (rate(${m}[5m]))`, undefined, `sum by (cpu, k8s_node_name) (rate(${m}[5m]))`],
    [`sum by (k8s_node_name) (x)`, undefined, `sum by (k8s_node_name) (x)`],
    [`rate(${m}_extra[5m])`, "n1", `rate(${m}_extra[5m])`],
    [`${m}{path=~"a{2}"}`, "n1", `${m}{path=~"a{2}", k8s_node_name="n1"}`],
    [
      `sum by (svc) (rate(${m}{code="500"}[5m])) / sum by (svc) (rate(${m}[5m]))`,
      "n1",
      `sum by (svc) (rate(${m}{code="500", k8s_node_name="n1"}[5m])) / sum by (svc) (rate(${m}{k8s_node_name="n1"}[5m]))`,
    ],
    [
      `sum by (svc) (rate(${m}{code="500"}[5m])) / sum by (svc) (rate(${m}[5m]))`,
      undefined,
      `sum by (svc, k8s_node_name) (rate(${m}{code="500"}[5m])) / sum by (svc, k8s_node_name) (rate(${m}[5m]))`,
    ],
  ])("%s + %s", (query, value, expected) => {
    expect(insertLabelIntoPromql(query, m, "k8s_node_name", value)).toBe(expected);
  });
});
