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

import { describe, it, expect } from "vitest";
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import {
  hasBuilderFilter,
  measureWords,
  noSeriesReason,
  noSeriesSentence,
  previewCaption,
  previewEmptyText,
  previewVerdict,
  selectorsOf,
  type PreviewFacts,
} from "./previewVerdict";

const t = i18n.global.t as unknown as TranslateFn;

const facts = (over: Partial<PreviewFacts>): PreviewFacts => ({
  kind: "count",
  wouldTrigger: true,
  count: 7,
  op: ">",
  limit: 5,
  streamType: "logs",
  tab: "custom",
  rangeMinutes: 10,
  periodMinutes: 10,
  noData: false,
  ...over,
});

/** The verdict as the view prints it. */
const line = (f: PreviewFacts) => {
  const v = previewVerdict(f, t);
  const key = [v.key, v.keyRest].filter(Boolean).join(" ");
  return [key, ...v.rest].filter(Boolean).join(" · ");
};

describe("previewVerdict", () => {
  it("states a scheduled count with the operator in words", () => {
    expect(line(facts({}))).toBe("7 events · alerts at more than 5");
    expect(previewVerdict(facts({}), t).key).toBe("7 events");
  });

  it("uses the singular noun for one", () => {
    expect(line(facts({ count: 1, op: ">=", limit: 1 }))).toBe("1 event · alerts at 1 or more");
  });

  it("picks spans, samples and rows by stream and tab", () => {
    const quiet = { wouldTrigger: false, count: 2, op: ">=", limit: 3 };
    expect(line(facts({ ...quiet, streamType: "traces" }))).toContain("2 spans");
    expect(line(facts({ ...quiet, streamType: "metrics" }))).toContain("2 samples");
    expect(line(facts({ ...quiet, tab: "sql" }))).toBe("2 rows · alerts at 3 or more");
  });

  it("names whole hours as hours", () => {
    expect(
      line(
        facts({
          wouldTrigger: false,
          count: 0,
          op: ">=",
          limit: 3,
          rangeMinutes: 60,
          periodMinutes: 60,
        }),
      ),
    ).toBe("0 events · alerts at 3 or more");
  });

  it("states an aggregate value against the measure's limit", () => {
    expect(
      line(
        facts({
          kind: "value",
          count: 1,
          value: 12.345,
          measure: "avg of latency",
          op: ">",
          limit: 10,
        }),
      ),
    ).toBe("avg of latency 12.35 · alerts at more than 10");
  });

  it("states a count aggregate as events", () => {
    expect(
      line(facts({ kind: "value", count: 0, wouldTrigger: false, value: 40, op: ">", limit: 100 })),
    ).toBe("40 events · alerts at more than 100");
  });

  it("states a grouped verdict with the highest group", () => {
    expect(
      line(
        facts({
          kind: "groups",
          count: 2,
          total: 3,
          groupBy: ["k8s_cluster"],
          top: { name: "prod-a", value: 214 },
          op: ">",
          limit: 100,
        }),
      ),
    ).toBe("2 of 3 k8s_cluster values at more than 100 · highest prod-a, 214 events");
  });

  it("names the lowest group for a below-the-line test", () => {
    expect(
      line(
        facts({
          kind: "groups",
          count: 1,
          total: 1,
          groupBy: ["host"],
          top: { name: "a", value: 2.5 },
          measure: "avg of cpu",
          op: "<",
          limit: 5,
        }),
      ),
    ).toBe("1 of 1 host value at less than 5 · lowest a, avg of cpu 2.5");
  });

  it("explains no data instead of a bare zero (P39)", () => {
    expect(line(facts({ wouldTrigger: false, count: 0, noData: true, op: ">=", limit: 3 }))).toBe(
      "alerts at 3 or more",
    );
  });

  it("says when the filters are empty", () => {
    expect(line(facts({ noFilters: true }))).toBe(
      "7 events · alerts at more than 5 · no filters yet",
    );
    expect(line(facts({ noFilters: true, noData: true, wouldTrigger: false, count: 0 }))).toBe(
      "alerts at more than 5",
    );
  });

  it("states PromQL series against the value limit and the series gate", () => {
    const promql = {
      kind: "promql" as const,
      tab: "promql",
      streamType: "metrics",
      gate: { op: ">=", limit: 1 },
    };
    expect(line(facts({ ...promql, count: 2, total: 4, op: ">", limit: 80 }))).toBe(
      "2 of 4 series at more than 80 · alerts at 1 or more series",
    );
    expect(
      line(
        facts({
          ...promql,
          wouldTrigger: false,
          count: 1,
          total: 1,
          op: ">",
          limit: 80,
          gate: { op: ">=", limit: 2 },
        }),
      ),
    ).toBe("1 of 1 series at more than 80 · alerts at 2 or more series");
    expect(line(facts({ ...promql, wouldTrigger: false, count: 0, total: 0, noData: true }))).toBe(
      "alerts at 1 or more series",
    );
  });

  it("states a real-time count", () => {
    expect(line(facts({ kind: "realtime", count: 40 }))).toBe("40 events · fires on each event");
  });

  it("adds the severity when two bands exist", () => {
    expect(line(facts({ level: "warning" }))).toContain(" · warning level");
  });
});

describe("previewEmptyText", () => {
  it("says the specific reason the chart is empty", () => {
    const none = { noData: true, count: 0, wouldTrigger: false };
    expect(previewEmptyText(facts({ ...none, noFilters: true }), t)).toBe(
      "No events in the last 10 minutes",
    );
    expect(previewEmptyText(facts(none), t)).toBe(
      "No events matched these filters in the last 10 minutes",
    );
    expect(previewEmptyText(facts({ ...none, kind: "promql" }), t)).toBe(
      "No series in the last 10 minutes",
    );
  });
});

describe("previewCaption", () => {
  it("names the alert window only when it differs from the chart range", () => {
    const c = { tab: "custom", streamType: "logs", rangeMinutes: 15 };
    expect(previewCaption({ ...c, periodMinutes: 10 }, t)).toBe(
      "count of events · last 15 minutes (alert checks the last 10 minutes)",
    );
    expect(previewCaption({ ...c, periodMinutes: 15 }, t)).toBe(
      "count of events · last 15 minutes",
    );
  });

  it("names a count with its points and range", () => {
    expect(
      previewCaption(
        { tab: "custom", streamType: "logs", intervalSeconds: 60, rangeMinutes: 10 },
        t,
      ),
    ).toBe("count of events · 1-minute points · last 10 minutes");
  });

  it("names the measure", () => {
    expect(
      previewCaption(
        { tab: "custom", measure: measureWords("avg", "latency", t), rangeMinutes: 60 },
        t,
      ),
    ).toBe("avg of latency · last hour");
  });

  it("names query values for PromQL", () => {
    expect(previewCaption({ tab: "promql", rangeMinutes: 10, intervalSeconds: 30 }, t)).toBe(
      "query values · 30-second points · last 10 minutes",
    );
  });
});

describe("hasBuilderFilter", () => {
  it("finds a condition on a field anywhere in the tree", () => {
    expect(hasBuilderFilter({ filterType: "group", conditions: [] })).toBe(false);
    expect(
      hasBuilderFilter({
        filterType: "group",
        conditions: [{ filterType: "condition", column: "" }],
      }),
    ).toBe(false);
    expect(
      hasBuilderFilter({
        filterType: "group",
        conditions: [
          { filterType: "group", conditions: [{ filterType: "condition", column: "level" }] },
        ],
      }),
    ).toBe(true);
  });
});

describe("PromQL no-series reason", () => {
  const tree = {
    name: "cpu_usage_percent",
    matchers: [
      { label: "__name__", op: "=", value: "cpu_usage_percent" },
      { label: "host", op: "=", value: "web-9" },
    ],
  };
  const selectors = selectorsOf({ expr: tree });
  const series = [{ host: "web-1" }, { host: "web-2" }, { host: "web-9" }];

  it("reads selectors from the parse tree without the name matcher", () => {
    expect(selectors).toEqual([
      { name: "cpu_usage_percent", matchers: [{ label: "host", op: "=", value: "web-9" }] },
    ]);
  });

  it("says the metric has no series at all", () => {
    const reason = noSeriesReason(selectors, {}, {});
    expect(noSeriesSentence(reason!, 10, t)).toBe(
      "No cpu_usage_percent series in the last 24 hours. Check the metric name.",
    );
  });

  it("names the matcher whose value no series has", () => {
    const day = { cpu_usage_percent: series.slice(0, 2) };
    const reason = noSeriesReason(selectors, day, day);
    expect(noSeriesSentence(reason!, 10, t)).toBe(
      'No cpu_usage_percent series has host="web-9" in the last 24 hours. Seen: web-1, web-2.',
    );
  });

  it("says a label is missing", () => {
    const day = { cpu_usage_percent: [{ region: "eu" }] };
    expect(noSeriesReason(selectors, day, day)).toEqual({
      kind: "labelMissing",
      metric: "cpu_usage_percent",
      label: "host",
    });
  });

  it("does not blame a matcher when the series exist but have no recent samples (P45)", () => {
    const reason = noSeriesReason(
      selectors,
      { cpu_usage_percent: series },
      { cpu_usage_percent: [] },
    );
    expect(reason).toEqual({ kind: "noRecentSamples", metric: "cpu_usage_percent", series: 1 });
    const sentence = noSeriesSentence(reason!, 10, t);
    expect(sentence).toBe(
      "cpu_usage_percent has 1 matching series today, but none has samples in the last 10 minutes.",
    );
    expect(sentence).not.toContain("No cpu_usage_percent series");
  });

  it("says the rest of the query filtered recent series out", () => {
    const all = { cpu_usage_percent: series };
    expect(noSeriesSentence(noSeriesReason(selectors, all, all)!, 10, t)).toBe(
      "cpu_usage_percent has 1 matching series in the last 10 minutes, but the rest of the query returns no values for it.",
    );
  });
});
