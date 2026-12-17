// Copyright 2026 OpenObserve Inc.

import { describe, it, expect } from "vitest";
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import {
  conditionGap,
  limitText,
  previewVerdictSentence,
  type ReadBackAlert,
} from "./alertReadBack";
import { dataNoun } from "./alertCopy";

const t = i18n.global.t as unknown as TranslateFn;

const alert = (over: Partial<ReadBackAlert> = {}): ReadBackAlert => ({
  stream_name: "checkout_logs",
  is_real_time: "false",
  destinations: [],
  workflows: [],
  pending_period_sec: 0,
  query_condition: { type: "custom", aggregation: null },
  trigger_condition: {
    operator: ">=",
    threshold: 3,
    period: 10,
    frequency: 10,
    frequency_type: "minutes",
    silence: 10,
  },
  ...over,
});

describe("conditionGap", () => {
  const limit = (threshold: unknown) => ({
    trigger_condition: {
      ...alert().trigger_condition,
      threshold,
    } as ReadBackAlert["trigger_condition"],
  });
  it.each([
    ["a SQL alert with no query", { query_condition: { type: "sql", sql: " " } }, "noQuery"],
    ["a fractional limit", limit(2.5), "fixLimit"],
    ["an emptied limit", limit(""), "fixLimit"],
    [
      "a measure with no threshold yet",
      {
        query_condition: {
          type: "custom",
          aggregation: { function: "avg", having: { column: "value", value: "" } },
        },
      },
      "noThreshold",
    ],
    [
      "PromQL with no threshold yet",
      { query_condition: { type: "promql", promql: "up", promql_condition: { value: null } } },
      "noThreshold",
    ],
  ] as const)("%s", (_, over, gap) => {
    expect(conditionGap(alert(over), { aggregationEnabled: true })).toBe(gap);
  });
});

describe("previewVerdictSentence", () => {
  const sql = alert({ query_condition: { type: "sql", aggregation: null } });
  const measure = alert({
    stream_type: "metrics",
    query_condition: {
      type: "custom",
      aggregation: { function: "avg", having: { column: "value", operator: ">=", value: 1 } },
    },
  });
  const traces = alert({
    stream_type: "traces",
    trigger_condition: { ...alert().trigger_condition, threshold: 100000000 },
  });
  const promql = (promql_condition: { operator: string; value: number } | null) =>
    alert({
      query_condition: { type: "promql", promql_condition },
      trigger_condition: { ...alert().trigger_condition, threshold: 1, period: 5 },
    });
  it.each([
    [
      "a firing event count",
      { wouldTrigger: true, reason: "", count: 7 },
      alert(),
      {},
      "Would alert now: 7 events in the last 10 minutes (threshold 3).",
    ],
    [
      "a quiet span count with a large threshold",
      { wouldTrigger: false, reason: "", count: 20232 },
      traces,
      {},
      "Quiet now: 20,232 spans in the last 10 minutes (threshold 100,000,000).",
    ],
    [
      "SQL rows the server capped",
      { wouldTrigger: true, reason: "", count: 2000, atLeast: true, label: "rows" },
      sql,
      {},
      "Would alert now: at least 2,000 rows in the last 10 minutes (threshold 3).",
    ],
    [
      "a builder that counts samples",
      { wouldTrigger: false, reason: "", count: 0, label: "data points" },
      alert({ stream_type: "metrics", query_condition: { type: "custom", aggregation: {} } }),
      { countsEvents: true },
      "Quiet now: 0 samples in the last 10 minutes (threshold 3).",
    ],
    [
      "an ungrouped measure",
      { wouldTrigger: true, reason: "", count: 1, value: 42.125 },
      measure,
      {},
      "Would alert now: avg of value is 42.125 in the last 10 minutes (threshold 1).",
    ],
    [
      "an event count past the Warning limit only",
      { wouldTrigger: true, count: 70, level: "warning" as const },
      alert({
        trigger_condition: { ...alert().trigger_condition, threshold: 100, warning_threshold: 50 },
      }),
      {},
      "Would alert now: 70 events in the last 10 minutes (threshold 50, Warning).",
    ],
    [
      "a measure past the Warning limit only",
      { wouldTrigger: true, count: 1, value: 80, level: "warning" as const },
      alert({
        query_condition: {
          type: "custom",
          aggregation: {
            function: "avg",
            warning_value: 70,
            having: { column: "cpu", operator: ">", value: 90 },
          },
        },
      }),
      {},
      "Would alert now: avg of cpu is 80 in the last 10 minutes (threshold > 70, Warning).",
    ],
    [
      "an ungrouped measure with no threshold yet",
      { wouldTrigger: true, reason: "", count: 1, value: 42.125 },
      alert({
        stream_type: "metrics",
        query_condition: {
          type: "custom",
          aggregation: { function: "avg", having: { column: "value", operator: ">=", value: "" } },
        },
      }),
      {},
      "Now: avg of value is 42.125 in the last 10 minutes.",
    ],
    [
      "an event count while the threshold is still the starter's",
      { wouldTrigger: true, reason: "", count: 7 },
      alert(),
      { undecided: true },
      "Now: 7 events in the last 10 minutes.",
    ],
    [
      "a measure while the threshold is still the starter's",
      { wouldTrigger: true, reason: "", count: 1, value: 42.125 },
      measure,
      { undecided: true },
      "Now: avg of value is 42.125 in the last 10 minutes.",
    ],
    [
      "a span duration measure, in milliseconds",
      { wouldTrigger: false, reason: "", count: 1, value: 182400 },
      alert({
        stream_type: "traces",
        query_condition: {
          type: "custom",
          aggregation: {
            function: "avg",
            having: { column: "duration", operator: ">", value: 500000 },
          },
        },
      }),
      {},
      "Quiet now: avg of duration is 182.4 ms in the last 10 minutes (threshold > 500 ms).",
    ],
    ...(
      [
        [
          "groups capped at the row limit",
          1000,
          true,
          ">=",
          3,
          true,
          "Would fire one alert now: at least 1,000 groups are over the threshold (needs at least 3).",
        ],
        [
          "the group-count rule met",
          14,
          false,
          ">=",
          3,
          true,
          "Would fire one alert now: 14 groups are over the threshold (needs at least 3).",
        ],
        [
          "the group-count rule short",
          2,
          false,
          ">=",
          3,
          false,
          "Would not fire now: 2 groups are over the threshold (needs at least 3).",
        ],
        [
          "no group over",
          0,
          false,
          ">=",
          3,
          false,
          "Would not fire now: no group is over the threshold (needs at least 3).",
        ],
        [
          "one group short of more than 1",
          1,
          false,
          ">",
          1,
          false,
          "Would not fire now: 1 group is over the threshold (needs more than 1).",
        ],
        [
          "fewer than 2 groups over",
          0,
          false,
          "<",
          2,
          true,
          "Would fire one alert now: no group is over the threshold (needs fewer than 2).",
        ],
        [
          "exactly 2 groups wanted",
          3,
          false,
          "=",
          2,
          false,
          "Would not fire now: 3 groups are over the threshold (needs exactly 2).",
        ],
      ] as const
    ).map(
      ([name, count, atLeast, operator, threshold, wouldTrigger, sentence]) =>
        [
          name,
          { wouldTrigger, reason: "", count, atLeast, grouped: true },
          alert({ trigger_condition: { ...alert().trigger_condition, operator, threshold } }),
          {},
          sentence,
        ] as const,
    ),
    ...(
      [
        [
          "one per group firing for some",
          120,
          1616,
          false,
          ["k8s_pod_name"],
          "Would fire for 120 of 1,616 k8s_pod_name groups now.",
        ],
        [
          "one per group capped at the row limit",
          1000,
          1000,
          true,
          ["pod"],
          "Would fire for at least 1,000 pod groups now.",
        ],
        [
          "one per group with its only group firing",
          1,
          1,
          false,
          ["pod", "cluster"],
          "Would fire for 1 of 1 pod and cluster group now.",
        ],
        ["one per group quiet", 0, 1616, false, ["pod"], "Would not fire now for any pod group."],
        ["one per group with no label named", 2, 9, false, [], "Would fire for 2 of 9 groups now."],
      ] as const
    ).map(
      ([name, count, total, atLeast, labels, sentence]) =>
        [
          name,
          { wouldTrigger: count > 0, reason: "", count, total, atLeast, grouped: true },
          alert({
            query_condition: {
              type: "custom",
              aggregation: {
                function: "avg",
                having: { column: "value", operator: ">", value: 1 },
                group_by: [...labels],
                multi_alert: true,
              },
            },
          }),
          {},
          sentence,
        ] as const,
    ),
    [
      "PromQL with no series past the value, never as if the query returned nothing",
      { wouldTrigger: false, reason: "", count: 0 },
      promql({ operator: ">=", value: 80 }),
      {},
      "Quiet now: no series is over the threshold.",
    ],
    [
      "PromQL under a lower value, short of the series count",
      { wouldTrigger: false, reason: "", count: 1 },
      {
        ...promql({ operator: "<=", value: 5 }),
        trigger_condition: { threshold: 2, operator: ">=" },
      },
      {},
      "Quiet now: 1 series is under the threshold (needs 2).",
    ],
    [
      "PromQL crossing only its warning limit names the warning level and limit",
      { wouldTrigger: true, reason: "", count: 3, level: "warning" },
      {
        query_condition: {
          type: "promql",
          promql_condition: { operator: ">", value: 90 },
          promql_warning_value: 70,
        },
      },
      {},
      "Would alert now: 3 series (threshold > 70, Warning).",
    ],
    [
      "PromQL firing with no look-back the query does not use",
      { wouldTrigger: true, reason: "", count: 2 },
      promql({ operator: ">=", value: 80 }),
      {},
      "Would alert now: 2 series (threshold 80).",
    ],
    [
      "nothing counted",
      { wouldTrigger: true, reason: "When conditions match" },
      alert(),
      {},
      "Would alert now: When conditions match.",
    ],
    [
      "real time before a count",
      { wouldTrigger: true, reason: "" },
      alert({ is_real_time: "true" }),
      {},
      "Fires on each matching event.",
    ],
    [
      "real time with no filter",
      { wouldTrigger: true, reason: "", count: 1500, windowMinutes: 30 },
      alert({ is_real_time: "true" }),
      { hasFilter: false },
      "Fires on each matching event: 1,500 in the last 30 minutes. Add a filter to narrow it.",
    ],
    [
      "real time with a filter that still matches a lot, leaving the daily volume to the 24-hour row",
      { wouldTrigger: true, reason: "", count: 30952, windowMinutes: 30 },
      alert({ is_real_time: "true" }),
      { hasFilter: true },
      "Fires on each matching event: 30,952 in the last 30 minutes.",
    ],
    [
      "real time with nothing matched",
      { wouldTrigger: true, reason: "", count: 0, windowMinutes: 30 },
      alert({ is_real_time: "true" }),
      { hasFilter: true },
      "Fires on each matching event: 0 in the last 30 minutes.",
    ],
  ] as const)("states %s", (_, verdict, readBack, opts, sentence) => {
    expect(previewVerdictSentence({ ...verdict }, readBack, t, opts)).toBe(sentence);
  });

  it("writes the operator only when it is not at-least, in the locale's numbers", () => {
    expect(limitText(">=", 3000)).toBe("3,000");
    expect(limitText("<", 3)).toBe("< 3");
  });
});

describe("dataNoun", () => {
  it.each([
    ["logs", "custom", 2, "events"],
    ["metrics", "custom", 1, "sample"],
    ["traces", "custom", 2, "spans"],
    ["logs", "sql", 1, "row"],
    ["metrics", "promql", 2, "series"],
    [undefined, undefined, 2, "events"],
  ])("a %s stream in %s mode counts %s %s", (streamType, mode, count, noun) => {
    expect(dataNoun(streamType, mode, count, t)).toBe(noun);
  });
});
