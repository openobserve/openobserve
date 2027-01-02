// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";
import {
  backtestBucketMinutes,
  backtestHintKey,
  backtestWindows,
  cronCheckTimes,
  dailyVolume,
  realtimeDay,
  realtimeNotifications,
  replaysDay,
  windowedCountSql,
} from "./alertBacktest";

const BUILDER_SQL =
  "SELECT histogram(_timestamp) AS zo_sql_key, COUNT(*) as zo_sql_val FROM \"app\" WHERE level = 'error' GROUP BY zo_sql_key ORDER BY zo_sql_key ASC";
const START = Date.UTC(2026, 10, 5, 0, 0, 0);

describe("replaysDay", () => {
  const builder = {
    stream_name: "app",
    is_real_time: "false",
    query_condition: { type: "custom" },
  };
  it.each([
    ["a scheduled builder count", builder, false, true],
    ["a real-time builder count", { ...builder, is_real_time: "true" }, false, true],
    ["no stream yet", { ...builder, stream_name: "" }, false, false],
    ["an aggregation", builder, true, false],
    ["a SQL query", { ...builder, query_condition: { type: "sql" } }, false, false],
    [
      "an anomaly alert, which has no threshold",
      { ...builder, is_real_time: "anomaly" },
      false,
      false,
    ],
    ["a composite alert", { ...builder, is_real_time: "composite" }, false, false],
  ])("%s", (_case, form, aggregated, expected) => {
    expect(replaysDay(form, aggregated)).toBe(expected);
  });
});

describe("windowedCountSql", () => {
  it("buckets the builder's count query by the given minutes", () => {
    expect(windowedCountSql(BUILDER_SQL, 10)).toContain("histogram(_timestamp, '10 minute')");
    expect(windowedCountSql(BUILDER_SQL, 10)).toContain("WHERE level = 'error'");
  });

  it("declines queries that do not count events or have no look-back", () => {
    expect(windowedCountSql(BUILDER_SQL.replace("COUNT(*)", "avg(latency)"), 10)).toBeNull();
    expect(windowedCountSql("SELECT * FROM app", 10)).toBeNull();
    expect(windowedCountSql(BUILDER_SQL, 0)).toBeNull();
  });

  it.each([
    { period: 10, frequency: 5, checkTimesMs: undefined, bucket: 5 },
    { period: 10, frequency: 10, checkTimesMs: undefined, bucket: 10 },
    { period: 7, frequency: 3, checkTimesMs: undefined, bucket: 1 },
    { period: 60, frequency: 60, checkTimesMs: [START], bucket: 1 },
  ])("buckets period $period, frequency $frequency by $bucket min", ({ bucket, ...o }) => {
    expect(backtestBucketMinutes(o)).toBe(bucket);
  });
});

describe("backtestWindows", () => {
  const options = {
    startMs: START,
    hours: 24,
    period: 10,
    frequency: 10,
    silence: 0,
    operator: ">=",
    threshold: 5,
  };
  const at = (hhmm: string, value: number) => ({
    zo_sql_key: `2026-11-05T${hhmm}:00`,
    zo_sql_val: value,
  });

  // The hours of the day, oldest first, in which some check fired.
  const firedHours = (result: ReturnType<typeof backtestWindows>, startMs = START) => [
    ...new Set(
      result.checks
        .filter((c) => c.fired)
        .map((c) => Math.min(23, Math.floor((c.atMs - startMs) / 3_600_000))),
    ),
  ];

  it.each([
    {
      name: "period 10, frequency 5 counts 288 checks, not 144",
      opts: { frequency: 5 },
      rows: [],
      expected: { total: 288 },
    },
    {
      name: "a burst split by a look-back boundary fires at the 5-min check between",
      opts: { frequency: 5 },
      rows: [at("02:55", 3), at("03:00", 3)],
      expected: { fired: 1, alerts: 1 },
    },
    {
      name: "a burst inside one 10-min window fires at two 5-min checks",
      opts: { frequency: 5 },
      rows: [at("03:00", 6)],
      expected: { fired: 2 },
    },
    {
      name: "silence 30 counts one alert for three consecutive firing checks",
      opts: { period: 5, frequency: 5, silence: 30 },
      rows: [at("03:00", 6), at("03:05", 6), at("03:10", 6)],
      expected: { fired: 3, alerts: 1, singleCheckSpikes: 0 },
    },
    {
      name: "a lone firing check is a single-check spike",
      opts: { period: 5, frequency: 5 },
      rows: [at("03:00", 6)],
      expected: { alerts: 1, singleCheckSpikes: 1, refires: 0 },
    },
    {
      name: "fire, clear, fire within two checks counts one refire",
      opts: { period: 5, frequency: 5 },
      rows: [at("03:00", 6), at("03:10", 6)],
      expected: { alerts: 2, refires: 1 },
    },
    {
      name: "Must last 10 fires only at the third matching check in a row",
      opts: { period: 5, frequency: 5, mustLast: 10 },
      rows: [at("03:00", 6), at("03:05", 6), at("03:10", 6)],
      expected: { fired: 1, alerts: 1, pending: 2, lastAlertMs: START + 195 * 60_000 },
    },
    {
      name: "a check without a match starts Must last again",
      opts: { period: 5, frequency: 5, mustLast: 10 },
      rows: [at("03:00", 6), at("03:05", 6), at("03:15", 6), at("03:20", 6)],
      expected: { fired: 0, alerts: 0, pending: 4 },
    },
    {
      name: "an empty window of a fewer-than limit fires at once, as Must last skips it on the server",
      opts: { period: 720, frequency: 720, mustLast: 1440, operator: "<" },
      rows: [],
      expected: { fired: 2, pending: 0 },
    },
    {
      name: "a count between the Warning limit and the threshold fires",
      opts: { period: 5, frequency: 5, threshold: 100, warning: 50 },
      rows: [at("03:00", 80)],
      expected: { fired: 1, alerts: 1 },
    },
    {
      name: "a rise from warning to critical notifies inside the wait",
      opts: { period: 5, frequency: 5, silence: 60, threshold: 100, warning: 50 },
      rows: [at("03:00", 80), at("03:05", 80), at("03:10", 120)],
      expected: { fired: 3, alerts: 2 },
    },
    {
      name: "with a Warning limit a clear ends the wait",
      opts: { period: 5, frequency: 5, silence: 60, threshold: 100, warning: 50 },
      rows: [at("03:00", 120), at("03:10", 120)],
      expected: { alerts: 2 },
    },
    {
      name: "a clear shorter than Keep firing for leaves the wait running",
      opts: {
        period: 5,
        frequency: 5,
        silence: 60,
        threshold: 100,
        warning: 50,
        keepFiringFor: 600,
      },
      rows: [at("03:00", 120), at("03:10", 120)],
      expected: { alerts: 1 },
    },
    {
      name: "a clear as long as Keep firing for ends the wait",
      opts: {
        period: 5,
        frequency: 5,
        silence: 60,
        threshold: 100,
        warning: 50,
        keepFiringFor: 600,
      },
      rows: [at("03:00", 120), at("03:20", 120)],
      expected: { alerts: 2 },
    },
    {
      name: "a warning that does not notify still fires",
      opts: { period: 5, frequency: 5, threshold: 100, warning: 50, notifyOnWarning: false },
      rows: [at("03:00", 80)],
      expected: { fired: 1, alerts: 0 },
    },
  ])("$name", ({ opts, rows, expected }) => {
    expect(backtestWindows(rows, { ...options, ...opts })).toMatchObject(expected);
  });

  it("cron times in Europe/Berlin drive the checks", () => {
    const checkTimesMs = cronCheckTimes("0 9 * * *", "Europe/Berlin", START, START + 86_400_000);
    expect(checkTimesMs).toEqual([Date.UTC(2026, 10, 5, 8, 0)]);
    const result = backtestWindows([at("07:55", 6)], { ...options, checkTimesMs: checkTimesMs! });
    expect(result).toMatchObject({ total: 1, fired: 1 });
    expect(firedHours(result)).toEqual([8]);
  });

  it.each([
    ["2", "Monday", [2]],
    ["2-4", "Monday to Wednesday", [2, 3, 4]],
    ["1,7", "Sunday and Saturday", [1, 7]],
    ["2/2", "Monday, Wednesday and Friday", [2, 4, 6]],
    ["*/3", "Sunday, Wednesday and Saturday", [1, 4, 7]],
    ["MON", "Monday", [2]],
  ])("reads the weekday field %s as the server does: %s", (field, _days, serverDays) => {
    // 1 Nov 2026 is a Sunday, the server's day 1.
    const sunday = Date.UTC(2026, 10, 1);
    const ran = [1, 2, 3, 4, 5, 6, 7].filter((day) => {
      const start = sunday + (day - 1) * 86_400_000;
      return cronCheckTimes(`0 0 9 * * ${field}`, "UTC", start, start + 86_400_000)?.length;
    });
    expect(ran).toEqual(serverDays);
  });

  it.each([
    ["2026", "this year", true],
    ["*", "every year", true],
    ["2025-2027", "a range around this year", true],
    ["2025,2026", "a list with this year", true],
    ["2020/2", "every second year from 2020", true],
    ["2020-2030/3", "every third year of a range", true],
    ["2027", "next year", false],
    ["2025", "last year", false],
    ["2027-2030", "a range that starts next year", false],
    ["2025,2027", "a list without this year", false],
    ["2021/2", "every second year from 2021", false],
    ["*/3", "every third year from 1970", false],
  ])("reads the year field %s as the server does: %s", (field, _years, runs) => {
    const ran = cronCheckTimes(`0 0 9 * * * ${field}`, "UTC", START, START + 86_400_000);
    expect(ran).toEqual(runs ? [START + 9 * 3_600_000] : []);
  });

  it("reads the year in the schedule's timezone", () => {
    // 09:00 on 1 Jan 2027 in Kiritimati (UTC+14) is 19:00 UTC on 31 Dec 2026.
    const newYearsEve = Date.UTC(2026, 11, 31);
    const ran = (year: number) =>
      cronCheckTimes(
        `0 0 9 * * * ${year}`,
        "Pacific/Kiritimati",
        newYearsEve,
        newYearsEve + 86_400_000,
      );
    expect(ran(2027)).toEqual([Date.UTC(2026, 11, 31, 19)]);
    expect(ran(2026)).toEqual([]);
  });

  it("still declines a sub-minute schedule whose year leaves the day out", () => {
    expect(cronCheckTimes("* * * * * * 2028", "UTC", START, START + 86_400_000)).toBeNull();
  });

  it("counts the windows that reach the limit and marks their hours", () => {
    const rows = [
      { zo_sql_key: "2026-11-05T00:10:00", zo_sql_val: 7 },
      { zo_sql_key: "2026-11-05T00:20:00", zo_sql_val: 2 },
      { zo_sql_key: "2026-11-05T05:30:00", zo_sql_val: 5 },
    ];
    const result = backtestWindows(rows, options);
    expect(result.total).toBe(144);
    expect(result.fired).toBe(2);
    expect(firedHours(result)).toEqual([0, 5]);
  });

  it("adds up the events the day's rows hold", () => {
    expect(backtestWindows([at("03:00", 6), at("09:10", 4)], options).events).toBe(10);
  });

  it("reads microsecond keys", () => {
    const result = backtestWindows(
      [{ zo_sql_key: (START + 3_600_000) * 1000, zo_sql_val: 9 }],
      options,
    );
    expect(firedHours(result)).toEqual([1]);
  });

  it("treats windows with no events as zero, so a fewer-than limit fires in them", () => {
    const result = backtestWindows([{ zo_sql_key: "2026-11-05T00:10:00", zo_sql_val: 7 }], {
      ...options,
      operator: "<",
    });
    expect(result.fired).toBe(143);
    expect(firedHours(result)).toHaveLength(24);
  });

  it("marks only the hours that hold an empty window for a fewer-than limit", () => {
    const busyFirstHour = Array.from({ length: 6 }, (_, i) => ({
      zo_sql_key: START + i * 600_000,
      zo_sql_val: 9,
    }));
    const result = backtestWindows(busyFirstHour, { ...options, operator: "<" });
    expect(result.fired).toBe(138);
    expect(firedHours(result)).toEqual(Array.from({ length: 23 }, (_, i) => i + 1));
  });

  it("places buckets that start before an unaligned look-back start", () => {
    const rows = Array.from({ length: 144 }, (_, i) => ({
      zo_sql_key: START + i * 600_000,
      zo_sql_val: 9,
    })).filter((_, i) => i !== 72);
    const result = backtestWindows(rows, {
      ...options,
      startMs: START + 4 * 60_000,
      operator: "<",
    });
    expect(firedHours(result, START + 4 * 60_000)).toEqual([12]);
  });
});

describe("backtestHintKey", () => {
  it.each([
    [0, 288, ">=", "alerts.sections.backtest.never"],
    [0, 288, "<", "alerts.sections.backtest.neverRaise"],
    [0, 288, "!=", "alerts.sections.backtest.neverCheck"],
    [100, 288, ">", "alerts.sections.backtest.noisyMustLast"],
    [100, 288, "<=", "alerts.sections.backtest.noisyMustLastLower"],
    [100, 288, "=", "alerts.sections.backtest.noisyCheck"],
    [10, 288, ">=", null],
    [0, 0, ">=", null],
  ])("%s of %s checks with %s advises %s", (alerts, total, operator, key) => {
    expect(backtestHintKey(alerts, total, operator)).toBe(key);
  });

  it.each([
    {
      name: "a filter that matched nothing",
      day: { events: 0 },
      key: "alerts.guard.matchedNothing",
    },
    {
      name: "a noisy comparison, whose empty past fires on any match",
      day: { compares: true },
      alerts: 288,
      key: "alerts.sections.backtest.noisyCompare",
    },
    {
      name: "a fewer-than limit over no events",
      day: { events: 0 },
      alerts: 288,
      operator: "<",
      key: "alerts.guard.matchedNothing",
    },
    {
      name: "no filter and no events",
      day: { events: 0, filtered: false },
      key: "alerts.discovery.noData24h",
    },
    {
      name: "events that never reach the limit",
      day: { events: 40 },
      key: "alerts.sections.backtest.never",
    },
    {
      name: "matches Must last held back",
      day: { pending: 6 },
      key: "alerts.sections.backtest.heldByMustLast",
    },
    {
      name: "a comparison whose past window was empty",
      day: { compares: true, baselineEmpty: true },
      key: "alerts.sections.backtest.neverNoBaseline",
    },
    {
      name: "a comparison that never passed its multiple",
      day: { compares: true },
      key: "alerts.sections.backtest.neverCompare",
    },
    {
      name: "a noisy lowest value above, already sustained by its window",
      day: { sustained: true },
      alerts: 288,
      key: "alerts.sections.backtest.noisySustained",
    },
  ])("$name advises $key", ({ day, alerts = 0, operator = ">=", key }) => {
    expect(backtestHintKey(alerts, 288, operator, day)).toBe(key);
  });
});

describe("realtimeDay", () => {
  it("counts every event and marks the hours that hold one", () => {
    const rows = [
      { zo_sql_key: "2026-11-05T00:00:00", zo_sql_val: 30 },
      { zo_sql_key: "2026-11-05T05:00:00", zo_sql_val: 12 },
    ];
    const day = realtimeDay(rows, { startMs: START, hours: 24 });
    expect(day.events).toBe(42);
    expect(day.perHour[0]).toBe(30);
    expect(day.perHour[5]).toBe(12);
    expect(day.perHour.filter((n) => n > 0)).toHaveLength(2);
    expect(day.windows).toEqual([
      { startMs: START, events: 30, minutes: 5 },
      { startMs: START + 5 * 3_600_000, events: 12, minutes: 5 },
    ]);
  });

  it("puts an event in the hour bar that holds its time", () => {
    const day = realtimeDay([{ zo_sql_key: "2026-11-05T09:55:00", zo_sql_val: 1 }], {
      startMs: START + 25 * 60_000,
      hours: 24,
    });
    expect(day.perHour.findIndex((n) => n > 0)).toBe(9);
  });
});

describe("realtimeNotifications", () => {
  const hourly = (hours: number, events: number) =>
    Array.from({ length: hours }, (_, i) => ({
      startMs: START + i * 3_600_000,
      events,
      minutes: 60,
    }));
  it.each([
    ["a 4-hour wait spans the hours", hourly(24, 5), 240, 6],
    ["a burst shorter than the wait", [{ startMs: START, events: 100, minutes: 5 }], 10, 1],
    ["no wait still keeps the server's 30 seconds", hourly(1, 50_000), 0, 120],
    ["never more than the events", hourly(1, 3), 0, 3],
    ["nothing matched", [], 0, 0],
  ])("%s", (_name, windows, wait, count) => {
    expect(realtimeNotifications(windows, wait).count).toBe(count);
  });
});

describe("dailyVolume", () => {
  it.each([
    {
      name: "without a wait: at most one every 30 seconds",
      day: { events: 53_932, windows: [{ startMs: START, events: 53_932, minutes: 60 }] },
      expected: { count: 54_000, noisy: true, notifications: 120 },
    },
    {
      name: "a quiet day",
      day: { events: 12, windows: [{ startMs: START, events: 12, minutes: 60 }] },
      expected: { count: 12, noisy: false, notifications: 12 },
    },
    {
      name: "with a 10-minute wait: at most six in each busy hour",
      day: {
        events: 53_932,
        windows: [
          { startMs: START, events: 53_930, minutes: 60 },
          { startMs: START + 3_600_000, events: 2, minutes: 60 },
        ],
      },
      silence: 10,
      expected: { count: 54_000, noisy: true, notifications: 8 },
    },
    {
      name: "with a wait: never more than the events",
      day: { events: 3, windows: [{ startMs: START, events: 3, minutes: 60 }] },
      silence: 10,
      expected: { count: 3, noisy: false, notifications: 3 },
    },
    {
      name: "nothing matched",
      day: { events: 0, windows: [] },
      expected: null,
    },
  ])("$name", ({ day, silence, expected }) => {
    expect(dailyVolume(day, silence)).toEqual(expected);
  });
});
