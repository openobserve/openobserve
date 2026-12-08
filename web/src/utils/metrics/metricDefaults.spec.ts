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
import {
  CARD_KIND,
  baseNameOf,
  breakdownLabelsOf,
  breakdownTitleKey,
  buildBreakdownQuery,
  buildBreakdownRank,
  buildExportIntervalQuery,
  buildHeatmapBreakdownQuery,
  buildHeatmapValueQuery,
  breakdownQueryOf,
  buildSelector,
  distributeUnionRanges,
  supportsBreakdown,
  computeAlignedStepSeconds,
  computePercentileWindow,
  computeRateWindow,
  computeStepSeconds,
  computeWidenedRateWindows,
  defaultPromqlStepSeconds,
  formatPromDuration,
  getMetricDefaults,
  MAX_DATA_POINTS,
  MIN_PERCENTILE_SAMPLES,
  inferUnit,
  resolveCardKind,
  resolveVariant,
  snapExportInterval,
  toO2Unit,
} from "./metricDefaults";

/** The rate window every truth-table expectation below is written against. */
const W = "4m";
/** The percentile window a gauge falls back to when no time context is given:
 *  MIN_PERCENTILE_SAMPLES x the 15s default scrape. Deliberately NOT `W` — a
 *  quantile needs far more samples than a rate. */
const PW = "5m";

/** Shorthand: the default (index 0) query for a metric, with no filters. */
const defaultQuery = (name: string, type?: string, ctx?: Record<string, any>) =>
  getMetricDefaults(name, type, undefined, { rateWindow: W, ...ctx }).defaultQuery;

const unitOf = (name: string, type?: string, ctx?: Record<string, any>) =>
  getMetricDefaults(name, type, undefined, { rateWindow: W, ...ctx }).unit;

const streamNames = (...names: string[]) => new Set(names);

describe("OR-grouped filters", () => {
  const GROUPED = [
    { label: "job", value: "api" },
    { label: "a", value: "1", group: 1 },
    { label: "b", value: "2", group: 2 },
  ] as any[];

  it("buildSelector unions one selector per branch", () => {
    expect(buildSelector("m", GROUPED)).toBe(
      '({__name__="m",job="api",a="1"} or {__name__="m",job="api",b="2"})',
    );
    expect(buildSelector("m", GROUPED, { quantile: "0.5" })).toBe(
      '({__name__="m",job="api",quantile="0.5",a="1"} or {__name__="m",job="api",quantile="0.5",b="2"})',
    );
  });

  it("buildSelector merges equality branches into one regex selector", () => {
    expect(
      buildSelector("m", [
        { label: "code", value: "500", group: 1 },
        { label: "code", value: "5.3", group: 2 },
      ] as any[]),
    ).toBe('{__name__="m",code=~"(?:500|5\\\\.3)"}');
  });

  it("buildSelector refuses filters past the branch cap", () => {
    const many = Array.from({ length: 17 }, (_, i) => ({
      label: `l${i}`,
      value: "x",
      group: 1,
      negate: true,
    })) as any[];
    expect(() => buildSelector("m", many)).toThrow(/17 selectors/);
  });

  it("distributes range calls over a union and drops parens a whole argument does not need", () => {
    const u = '({__name__="m",a="1"} or {__name__="m",b="}"})';
    expect(distributeUnionRanges(`sum(rate(${u}[5m]))`)).toBe(
      'sum(rate({__name__="m",a="1"}[5m]) or rate({__name__="m",b="}"}[5m]))',
    );
    expect(distributeUnionRanges(`quantile_over_time(0.5, ${u}[5m])`)).toBe(
      'quantile_over_time(0.5, {__name__="m",a="1"}[5m]) or quantile_over_time(0.5, {__name__="m",b="}"}[5m])',
    );
    expect(distributeUnionRanges(`rate(${u}[5m]) * 2`)).toBe(
      '(rate({__name__="m",a="1"}[5m]) or rate({__name__="m",b="}"}[5m])) * 2',
    );
    expect(distributeUnionRanges(`increase(${u}[1h] @ end())`)).toBe(
      'increase({__name__="m",a="1"}[1h] @ end()) or increase({__name__="m",b="}"}[1h] @ end())',
    );
    expect(distributeUnionRanges(`avg(${u})`)).toBe(
      'avg({__name__="m",a="1"} or {__name__="m",b="}"})',
    );
    expect(distributeUnionRanges(`(${u} and ${u} > -Inf)`)).toBe(`(${u} and ${u} > -Inf)`);
    expect(distributeUnionRanges('sum(rate({__name__="m"}[5m]))')).toBe(
      'sum(rate({__name__="m"}[5m]))',
    );
  });

  it("distributes a union over a long label value without stalling", () => {
    const long = "x".repeat(20_000);
    const u = `({__name__="m",a="${long}"} or {__name__="m",b="2"})`;
    const started = performance.now();
    expect(distributeUnionRanges(`sum(rate(${u}[5m]))`)).toBe(
      `sum(rate({__name__="m",a="${long}"}[5m]) or rate({__name__="m",b="2"}[5m]))`,
    );
    expect(distributeUnionRanges(`avg(${u})`)).toBe(
      `avg({__name__="m",a="${long}"} or {__name__="m",b="2"})`,
    );
    // Wall-clock limits flake on loaded shards (1.6 s seen); only a severe stall should fail.
    expect(performance.now() - started).toBeLessThan(5000);
  }, 30_000);

  it("every card query and breakdown runs with the union distributed", () => {
    const counter = getMetricDefaults("http_requests_total", "Counter", undefined, {
      filters: GROUPED,
      rateWindow: W,
    });
    expect(counter.defaultQuery).toBe(
      'sum(rate({__name__="http_requests_total",job="api",a="1"}[4m]) or rate({__name__="http_requests_total",job="api",b="2"}[4m]))',
    );
    expect(
      buildBreakdownQuery(CARD_KIND.COUNTER_RATE, { metricName: "x", filters: GROUPED }, "pod"),
    ).not.toContain(")[");
    expect(
      buildHeatmapBreakdownQuery({ metricName: "x", filters: GROUPED }, "pod", {
        topk: 3,
        windowSeconds: 3600,
      }),
    ).not.toContain(")[");
    expect(buildHeatmapValueQuery({ metricName: "x", filters: GROUPED }, "pod", "a")).not.toContain(
      ")[",
    );
  });
});

describe("buildSelector", () => {
  it("always emits the __name__ form, never a bare identifier", () => {
    expect(buildSelector("http_requests_total")).toBe('{__name__="http_requests_total"}');
  });

  it("handles metric names that are not valid PromQL identifiers", () => {
    // OpenObserve stream-name normalization strips only [^a-zA-Z0-9_:], so a
    // name may begin with a digit. As a bare identifier this would not parse.
    expect(buildSelector("5xx_errors_total")).toBe('{__name__="5xx_errors_total"}');
  });

  it("orders matchers deterministically so the cache key is stable", () => {
    const a = buildSelector("m", [
      { label: "pod", value: "p1" },
      { label: "job", value: "api" },
    ]);
    const b = buildSelector("m", [
      { label: "job", value: "api" },
      { label: "pod", value: "p1" },
    ]);
    expect(a).toBe(b);
    expect(a).toBe('{__name__="m",job="api",pod="p1"}');
  });

  it("escapes string literals in filter values", () => {
    expect(buildSelector("m", [{ label: "path", value: 'a"b\\c' }])).toBe(
      '{__name__="m",path="a\\"b\\\\c"}',
    );
    expect(buildSelector("m", [{ label: "l", value: "a\nb" }])).toBe('{__name__="m",l="a\\nb"}');
  });

  it("keeps an explicitly empty value", () => {
    expect(buildSelector("m", [{ label: "l", value: "" }])).toBe('{__name__="m",l=""}');
  });

  it("rejects invalid label names rather than silently dropping them", () => {
    // A dropped matcher would render unfiltered data with no indication.
    expect(() => buildSelector("m", [{ label: "bad-label", value: "x" }])).toThrow(
      /invalid label name/,
    );
    expect(() => buildSelector("m", [{ label: "1abc", value: "x" }])).toThrow(/invalid label name/);
  });

  it("supports the non-equality matcher operators", () => {
    expect(buildSelector("m", [{ label: "job", value: "api.*", operator: "=~" }])).toBe(
      '{__name__="m",job=~"api.*"}',
    );
    expect(() => buildSelector("m", [{ label: "job", value: "x", operator: ">" }])).toThrow(
      /invalid operator/,
    );
  });
});

describe("rate window (PRD 6.4)", () => {
  it("floors at 4 x the scrape interval", () => {
    // Below the floor, rate() often sees fewer than the 2 samples it needs.
    // A 15m range over 300 points gives a 15s step; step + scrape is well under
    // the floor either way, so the floor is what comes out.
    expect(computeRateWindow(15 * 60, undefined, 15)).toBe("1m"); // 4 x 15s
    expect(computeRateWindow(15 * 60, undefined, 60)).toBe("4m"); // 4 x 60s
  });

  it("takes the scrape interval from its caller, never an assumption", () => {
    // The org declares it, and the panel substitution resolves `$__rate_interval`
    // against that same value. A card that assumed its own charted a metric with
    // different smoothing from the panel it drills into.
    expect(computeRateWindow(15 * 60)).toBe("1m"); // the 15s default, as the panel falls back to
  });

  it("grows as step + scrape interval for long ranges", () => {
    // 300 points over ~12.5 days => a 1h step => the step dominates the floor.
    const range = 3600 * 300;
    expect(computeStepSeconds(range)).toBe(3600);
    expect(computeRateWindow(range, undefined, 60)).toBe("1h1m");
    expect(computeRateWindow(range, undefined, 15)).toBe("1h15s");
  });

  it("never produces a step below 15s", () => {
    expect(computeStepSeconds(60, 300)).toBe(15);
  });

  it("serializes PromQL durations", () => {
    expect(formatPromDuration(240)).toBe("4m");
    expect(formatPromDuration(3660)).toBe("1h1m");
    expect(formatPromDuration(90)).toBe("1m30s");
    expect(formatPromDuration(86400)).toBe("1d");
  });
});

describe("defaultPromqlStepSeconds (the query_range handler's step when none is sent)", () => {
  const S = 1_000_000;

  // The inputs of promql::round_step's own tests (src/promql/src/lib.rs), each times 256 points.
  it.each([
    [0, 15],
    [5, 5],
    [23, 20],
    [90, 60],
    [120, 120],
  ])("rounds a %ss raw step like promql::round_step, to %ss", (rawStep, expected) => {
    expect(defaultPromqlStepSeconds(rawStep * 256 * S)).toBe(expected);
  });

  it("raises a sub-second step to the handler's 1s minimum", () => {
    expect(defaultPromqlStepSeconds(128 * S)).toBe(1);
  });

  // The live-step table in the public_dashboards/mod.rs tests, plus the issue's 7d case.
  it.each([
    [15 * 60 * S, 3],
    [30 * 60 * S, 7],
    [3_600 * S, 10],
    [86_400 * S, 300],
    [5_000 * S + 123_456, 15],
    [7 * 86_400 * S, 2_340],
  ])("gives a %sµs range the server's step of %ss", (rangeMicros, expected) => {
    expect(defaultPromqlStepSeconds(rangeMicros)).toBe(expected);
  });
});

describe("export-interval alignment", () => {
  it("probes the densest series with one instant count", () => {
    expect(buildExportIntervalQuery("http_requests_total", 600)).toBe(
      'max(count_over_time({__name__="http_requests_total"}[10m]))',
    );
  });

  it.each([
    [600, 10, 60],
    [600, 11, 60],
    [600, 40, 15],
    [600, 41, 15],
    [600, 20, 30],
    [600, 60, 10],
    [600, 2, 300],
    [3600, 30, 120],
    [3600, 6, 600],
    [600, 600, 1],
    [600, 1200, 1],
  ])("snaps %ss / %s samples to %ss", (window, count, expected) => {
    expect(snapExportInterval(window, count)).toBe(expected);
  });

  it("cannot tell from fewer than two samples, or past the scale", () => {
    expect(snapExportInterval(600, 1)).toBeNull();
    expect(snapExportInterval(600, 0)).toBeNull();
    expect(snapExportInterval(600, NaN)).toBeNull();
    expect(snapExportInterval(3600, 2)).toBeNull();
  });

  it("raises the step to the smallest multiple of the interval", () => {
    // 1h over 50 points is a 72s step: a 60s exporter gets 120s, a 15s one 75s.
    expect(computeStepSeconds(3600, 50)).toBe(72);
    expect(computeAlignedStepSeconds(3600, 50, 60)).toBe(120);
    expect(computeAlignedStepSeconds(3600, 50, 15)).toBe(75);
    expect(computeAlignedStepSeconds(3600, 50, 1)).toBe(72);
    expect(computeAlignedStepSeconds(900, 50, 60)).toBe(60);
  });

  it("keeps the range step when the interval is unknown or wider than the range", () => {
    expect(computeAlignedStepSeconds(3600, 50)).toBe(72);
    expect(computeAlignedStepSeconds(3600, 50, 0)).toBe(72);
    expect(computeAlignedStepSeconds(300, 50, 600)).toBe(15);
  });

  it("never asks for more than MAX_DATA_POINTS", () => {
    for (const range of [900, 3600, 6 * 3600, 7 * 86400]) {
      for (const interval of [1, 10, 15, 30, 60, 300]) {
        const step = computeAlignedStepSeconds(range, MAX_DATA_POINTS, interval);
        expect(range / step, `range=${range} interval=${interval}`).toBeLessThanOrEqual(
          MAX_DATA_POINTS,
        );
        expect(step % interval, `range=${range} interval=${interval}`).toBe(0);
      }
    }
  });

  it("sizes rate windows to hold the measured cadence: at least max(step, 4 x interval)", () => {
    // 1h at a 15s org scrape: [1m27s] before; a 60s exporter needs 4 samples' worth.
    expect(computeRateWindow(3600, 50, 15)).toBe("1m27s");
    expect(computeRateWindow(3600, 50, 15, 60)).toBe("4m");
    // Step-dominated: 7d over 50 points aligned to 60s is a 3h22m step.
    expect(computeRateWindow(7 * 86400, 50, 15, 60)).toBe("3h23m");
    // A measured cadence faster than the configured one never narrows the window.
    expect(computeRateWindow(900, 50, 60, 15)).toBe("4m");
  });

  it("widens the percentile and retry windows from the measured cadence too", () => {
    expect(computePercentileWindow(6 * 3600, 120, 15, 60)).toBe("20m");
    expect(computeWidenedRateWindows(3600, 50, 15, 60)).toEqual(["16m", "30m"]);
  });
});

/**
 * The retry ladder for a rate query whose standard window found nothing while
 * the metric's samples sit right there in the range: the org's configured
 * scrape interval overstated how often the data actually arrives, so the
 * window gets widened geometrically before the card concedes "too few samples".
 */
describe("widened rate windows (sparse retry)", () => {
  it("escalates 4x then 16x from the standard window", () => {
    // The demo-app case: 15m range at a declared 15s scrape gives a [1m]
    // standard window, but the app exports every 60s — [1m] rarely holds two
    // samples. The first rung, [4m], is exactly the window a correctly
    // configured 60s org would have computed; the second absorbs the
    // range/2 cap.
    expect(computeRateWindow(15 * 60, undefined, 15)).toBe("1m");
    expect(computeWidenedRateWindows(15 * 60, undefined, 15)).toEqual(["4m", "7m30s"]);
  });

  it("widens multiplicatively even where the step dominates the scrape floor", () => {
    // At long ranges the standard window is already step-sized, and adding a
    // few scrape intervals to it would barely move it — a metric arriving at a
    // 10m cadence under a 5m-ish window would still find nothing. Scaling the
    // whole window is what actually reaches slower cadences.
    const range = 24 * 3600; // step 288s, standard window 303s
    expect(computeWidenedRateWindows(range, undefined, 15)).toEqual(["20m12s", "1h20m48s"]);
  });

  it("caps every rung at half the range, and dedupes rungs the cap flattens", () => {
    // A window wider than half the view is one global average pretending to be
    // a trend; and if two samples don't fit in half the range, no window was
    // ever going to chart this as a rate.
    const rungs = computeWidenedRateWindows(15 * 60, undefined, 60); // standard [4m], cap 7m30s
    expect(rungs).toEqual(["7m30s"]);
  });

  it("returns nothing when the cap leaves no room to widen", () => {
    // A 5m view at a 60s scrape already has a [4m] standard window — wider than
    // the 2m30s cap. There is no honest wider window to offer; the card keeps
    // its "too few samples" message.
    expect(computeWidenedRateWindows(5 * 60, undefined, 60)).toEqual([]);
  });
});

/**
 * The rate window is sized for `rate()`, which needs two samples. Reusing it for
 * `quantile_over_time` gave a 15m view a 1m window — FOUR samples at a 15s
 * scrape — where p90 lands at index 0.9 x 3 = 2.7 and p99 at 2.97: both
 * interpolate between the same top pair and draw as one line. Widening the
 * window is what makes the percentiles actually separate.
 */
describe("percentile window", () => {
  const toSeconds = (d: string) =>
    [...d.matchAll(/(\d+)([dhms])/g)].reduce(
      (acc, m) => acc + Number(m[1]) * { d: 86400, h: 3600, m: 60, s: 1 }[m[2] as "d"],
      0,
    );
  const RANGES = { "15m": 900, "1h": 3600, "6h": 21600, "24h": 86400, "7d": 604800 };

  it("is never narrower than the rate window", () => {
    // The rate window already guarantees no gaps between evaluation points; a
    // quantile can never want LESS data than a rate. Includes ranges so short
    // that the range/4 cap would otherwise undercut it.
    for (const range of [60, 300, ...Object.values(RANGES), 3600 * 300]) {
      for (const scrape of [10, 15, 60]) {
        expect(
          toSeconds(computePercentileWindow(range, undefined, scrape)),
          `range=${range} scrape=${scrape}`,
        ).toBeGreaterThanOrEqual(toSeconds(computeRateWindow(range, undefined, scrape)));
      }
    }
  });

  it("gives a 15m view far more than the four samples the rate window did", () => {
    const before = toSeconds(computeRateWindow(RANGES["15m"], 120, 15)) / 15;
    const after = toSeconds(computePercentileWindow(RANGES["15m"], 120, 15)) / 15;
    expect(before).toBe(4); // the bug
    expect(after).toBeGreaterThanOrEqual(15);
  });

  it("reaches the sample target once the range allows it", () => {
    for (const label of ["1h", "6h", "24h", "7d"] as const) {
      const samples = toSeconds(computePercentileWindow(RANGES[label], 120, 15)) / 15;
      expect(samples, label).toBeGreaterThanOrEqual(MIN_PERCENTILE_SAMPLES);
    }
  });

  it("caps at a quarter of the view so the chart keeps its variation", () => {
    // Without the cap a 15m view would ask for 5m — a third of the range — and
    // every point would report nearly the same global quantile.
    for (const range of Object.values(RANGES)) {
      const w = toSeconds(computePercentileWindow(range, 120, 15));
      const rate = toSeconds(computeRateWindow(range, 120, 15));
      // The cap may only be overridden by the floor (the rate window itself).
      expect(w <= range / 4 || w === rate, `range=${range}`).toBe(true);
    }
  });

  it("scales with the scrape interval rather than assuming 15s", () => {
    expect(computePercentileWindow(6 * 3600, 120, 15)).toBe("5m"); // 20 x 15s
    expect(computePercentileWindow(6 * 3600, 120, 30)).toBe("10m"); // 20 x 30s
  });

  it("survives a zero/garbage range without emitting an invalid duration", () => {
    for (const bad of [0, -1, NaN, undefined as any]) {
      expect(computePercentileWindow(bad, 120, 15)).toMatch(/^\d+[dhms]/);
    }
  });
});

describe("type resolution (PRD 6.1)", () => {
  it("dispatches family suffixes on the name, not the coerced type", () => {
    // The backend coerces _bucket/_sum/_count sub-streams to `counter` when
    // real metadata is missing. Routing X_sum by that would produce
    // sum(rate(X_sum)) instead of the mean pair.
    expect(
      resolveCardKind("foo_seconds_sum", "counter", {
        streamNames: streamNames("foo_seconds_count"),
      }),
    ).toBe(CARD_KIND.MEAN_PAIR);
    expect(resolveCardKind("foo_bucket", "counter")).toBe(CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS);
  });

  it("compares the declared type case-insensitively", () => {
    // The backend serializes MetricType in PascalCase: "Counter", "GaugeHistogram".
    expect(resolveCardKind("foo", "Counter")).toBe(CARD_KIND.COUNTER_RATE);
    expect(resolveCardKind("foo", "Summary")).toBe(CARD_KIND.SUMMARY_QUANTILES);
    expect(resolveCardKind("foo_bucket", "GaugeHistogram")).toBe(CARD_KIND.OTHER);
    expect(resolveCardKind("foo_bucket", "ExponentialHistogram")).toBe(
      CARD_KIND.EXP_HISTOGRAM_FALLBACK,
    );
  });

  it("treats an orphan _sum as a counter", () => {
    expect(resolveCardKind("foo_seconds_sum", "", { streamNames: streamNames() })).toBe(
      CARD_KIND.COUNTER_RATE,
    );
    // No ctx at all -> no sibling knowledge -> counter fallback.
    expect(resolveCardKind("foo_seconds_sum", "")).toBe(CARD_KIND.COUNTER_RATE);
  });

  it("lets a genuinely declared gauge win on _count / _total", () => {
    // The fallback coercion only ever produces `counter`, so a declared `gauge`
    // here is real ingested metadata.
    expect(resolveCardKind("foo_count", "gauge")).toBe(CARD_KIND.GAUGE);
    expect(resolveCardKind("foo_total", "gauge")).toBe(CARD_KIND.GAUGE);
    expect(resolveCardKind("foo_count", "counter")).toBe(CARD_KIND.COUNTER_RATE);
    expect(resolveCardKind("foo_total", "")).toBe(CARD_KIND.COUNTER_RATE);
  });

  it("resolves the histogram subtype from the family when the member is coerced", () => {
    expect(
      resolveCardKind("foo_bucket", "counter", {
        familyType: "exponentialhistogram",
      }),
    ).toBe(CARD_KIND.EXP_HISTOGRAM_FALLBACK);
    expect(resolveCardKind("foo_bucket", "counter", { familyType: "gaugehistogram" })).toBe(
      CARD_KIND.OTHER,
    );
    expect(resolveCardKind("foo_bucket", "counter", { familyType: "histogram" })).toBe(
      CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS,
    );
  });

  it("maps the remaining family suffixes", () => {
    expect(resolveCardKind("foo_created", "counter")).toBe(CARD_KIND.TIMESTAMP);
    expect(resolveCardKind("foo_info", "")).toBe(CARD_KIND.INFO);
    expect(resolveCardKind("foo_gsum", "gaugehistogram")).toBe(CARD_KIND.OTHER);
    expect(resolveCardKind("foo_gcount", "gaugehistogram")).toBe(CARD_KIND.OTHER);
  });

  it("falls back to gauge for every other bare-name type", () => {
    for (const t of ["gauge", "info", "stateset", "unknown", "", undefined]) {
      expect(resolveCardKind("foo", t as any)).toBe(CARD_KIND.GAUGE);
    }
  });

  it("derives the family base name", () => {
    expect(baseNameOf("foo_seconds_bucket")).toBe("foo_seconds");
    expect(baseNameOf("foo_seconds_count")).toBe("foo_seconds");
    expect(baseNameOf("foo_total")).toBe("foo");
    expect(baseNameOf("foo")).toBe("foo");
    // `bucket` is only a suffix when something precedes it.
    expect(baseNameOf("bucket")).toBe("bucket");
    expect(baseNameOf("foo_count_")).toBe("foo_count_");
    expect(baseNameOf("foo_seconds_bucket_")).toBe("foo_seconds_bucket_");
  });
});

describe("PRD 6.2 truth table", () => {
  it("foo_bytes -> avg, bytes", () => {
    expect(defaultQuery("foo_bytes")).toBe('avg({__name__="foo_bytes"})');
    expect(unitOf("foo_bytes")).toBe("bytes");
  });

  it("foo_seconds -> avg, seconds", () => {
    expect(defaultQuery("foo_seconds")).toBe('avg({__name__="foo_seconds"})');
    expect(unitOf("foo_seconds")).toBe("seconds");
  });

  it("foo_total -> sum(rate), count/sec", () => {
    expect(defaultQuery("foo_total")).toBe('sum(rate({__name__="foo_total"}[4m]))');
    expect(unitOf("foo_total")).toBe("count-per-sec");
  });

  it("foo_seconds_count -> sum(rate), count/sec (no lookback)", () => {
    expect(defaultQuery("foo_seconds_count")).toBe('sum(rate({__name__="foo_seconds_count"}[4m]))');
    // _count counts events, not seconds: it must NOT rate to s/s.
    expect(unitOf("foo_seconds_count")).toBe("count-per-sec");
  });

  it("foo_seconds_total -> sum(rate), unitless (s/s)", () => {
    expect(defaultQuery("foo_seconds_total")).toBe('sum(rate({__name__="foo_seconds_total"}[4m]))');
    expect(unitOf("foo_seconds_total")).toBe("none");
  });

  it("foo_bytes_total -> sum(rate), bytes/sec", () => {
    expect(unitOf("foo_bytes_total")).toBe("bytes-per-sec");
    expect(toO2Unit("bytes-per-sec")).toEqual({ unit: "bps", unitCustom: null });
  });

  it("foo_seconds_sum (with count sibling) -> mean pair, seconds", () => {
    const ctx = { streamNames: streamNames("foo_seconds_count") };
    expect(defaultQuery("foo_seconds_sum", "", ctx)).toBe(
      'sum(rate({__name__="foo_seconds_sum"}[4m])) / sum(rate({__name__="foo_seconds_count"}[4m]))',
    );
    // The /s cancels in the ratio, so a mean pair is NOT rated.
    expect(unitOf("foo_seconds_sum", "", ctx)).toBe("seconds");
  });

  it("orphan foo_seconds_sum -> counter treatment, unitless", () => {
    // A `_sum` with no `_count` sibling cannot form a mean pair, so it falls
    // back to plain counter treatment and the s/s ratio has no unit to print.
    const ctx = { streamNames: streamNames() };
    expect(defaultQuery("foo_seconds_sum", "", ctx)).toBe(
      'sum(rate({__name__="foo_seconds_sum"}[4m]))',
    );
    expect(unitOf("foo_seconds_sum", "", ctx)).toBe("none");
  });

  it("foo_bucket -> heatmap, short", () => {
    const d = getMetricDefaults("foo_bucket", "histogram", undefined, {
      rateWindow: W,
    });
    expect(d.defaultQuery).toBe('sum by (le) (rate({__name__="foo_bucket"}[4m]))');
    expect(d.chartType).toBe("heatmap");
    expect(d.unit).toBe("short");
    expect(d.legendTemplate).toBe("{le}");
  });

  it("foo_seconds_bucket -> heatmap with seconds bucket bounds + percentiles", () => {
    const d = getMetricDefaults("foo_seconds_bucket", "histogram", undefined, {
      rateWindow: W,
    });
    expect(d.unit).toBe("seconds");
    // A heatmap carries two units: the le axis is the observation unit,
    // while cell intensity is count/s.
    expect(d.bucketUnit).toBe("seconds");

    const pct = d.variants.find((v: any) => v.id === "percentiles");
    expect(pct.queries.map((q: any) => q.expr)).toEqual([
      'histogram_quantile(0.5, sum by (le) (rate({__name__="foo_seconds_bucket"}[4m])))',
      'histogram_quantile(0.9, sum by (le) (rate({__name__="foo_seconds_bucket"}[4m])))',
      'histogram_quantile(0.99, sum by (le) (rate({__name__="foo_seconds_bucket"}[4m])))',
    ]);
    expect(pct.queries.map((q: any) => q.legendTemplate)).toEqual(["p50", "p90", "p99"]);
  });
});

describe("unit inference (PRD 7.1 / 7.2)", () => {
  it("takes the nearest-to-end matching segment", () => {
    expect(inferUnit("node_memory_bytes", {})).toBe("bytes");
    expect(inferUnit("request_duration_seconds", {})).toBe("seconds");
    expect(inferUnit("some_random_metric", {})).toBe("short");
  });

  it("looks back past _total / _sum / _bucket but never past _count", () => {
    expect(inferUnit("foo_bytes_total", { rated: true })).toBe("bytes-per-sec");
    expect(inferUnit("foo_seconds_bucket", {})).toBe("seconds");
    expect(inferUnit("foo_seconds_sum", {})).toBe("seconds");
    expect(inferUnit("foo_seconds_count", { rated: true })).toBe("count-per-sec");
  });

  it("labels sub-second rate units honestly instead of rescaling", () => {
    // Rating an ms-counter yields ms-per-second, numerically 1000x off from s/s.
    expect(inferUnit("foo_milliseconds_total", { rated: true })).toBe("ms-per-sec");
    expect(toO2Unit("ms-per-sec")).toEqual({ unit: "custom", unitCustom: "ms/s" });
    expect(inferUnit("foo_ns_total", { rated: true })).toBe("ns-per-sec");
  });

  it("covers the OpenObserve extended segments", () => {
    expect(inferUnit("cpu_temp_celsius", {})).toBe("celsius");
    expect(inferUnit("mem_used_ratio", {})).toBe("percent-1");
    expect(inferUnit("disk_used_percent", {})).toBe("percent");
    expect(inferUnit("iface_rx_bits", { rated: true })).toBe("bits-per-sec");
    expect(inferUnit("http_requests", { rated: true })).toBe("count-per-sec");
  });

  it("prefers a declared unit over name inference (PRD 7.0)", () => {
    // `By` is the OTLP/UCUM spelling of bytes.
    expect(getMetricDefaults("foo_widgets", "gauge", "By").unit).toBe("bytes");
    expect(getMetricDefaults("foo_widgets", "gauge", "s").unit).toBe("seconds");
    // Rated: the declared observation unit goes through the rated mapping.
    expect(getMetricDefaults("foo_widgets_total", "counter", "By").unit).toBe("bytes-per-sec");
    // Unrecognized declared unit falls through to name inference.
    expect(getMetricDefaults("foo_bytes", "gauge", "zorkmids").unit).toBe("bytes");
  });

  it("never lets a _count member inherit the family observation unit", () => {
    // A family declaring `seconds` must still yield count/s on X_count.
    expect(getMetricDefaults("foo_seconds_count", "counter", "s").unit).toBe("count-per-sec");
  });

  it("always treats _created as seconds-since-epoch", () => {
    const d = getMetricDefaults("foo_created", "counter", "By", { rateWindow: W });
    expect(d.cardKind).toBe(CARD_KIND.TIMESTAMP);
    expect(d.unit).toBe("seconds");
    // Never rated.
    expect(d.defaultQuery).toBe('avg({__name__="foo_created"})');
  });
});

describe("variants (PRD 6.3)", () => {
  it("offers the counter variant list, with top-k only when a label exists", () => {
    const withLabels = getMetricDefaults("foo_total", "counter", undefined, {
      rateWindow: W,
      labels: ["instance", "job", "le"],
    });
    expect(withLabels.variants.map((v: any) => v.id)).toEqual([
      "rate-sum",
      "rate-avg",
      "increase",
      "topk",
    ]);
    expect(withLabels.variants[3].queries[0].expr).toBe(
      'topk(5, sum by (instance) (rate({__name__="foo_total"}[4m])))',
    );

    // No eligible label -> the variant is omitted entirely.
    const noLabels = getMetricDefaults("foo_total", "counter", undefined, {
      rateWindow: W,
      labels: ["le", "__name__"],
    });
    expect(noLabels.variants.map((v: any) => v.id)).not.toContain("topk");
  });

  it("picks the first non-internal label alphabetically when instance is absent", () => {
    const d = getMetricDefaults("foo_total", "counter", undefined, {
      rateWindow: W,
      labels: ["zone", "cluster", "quantile"],
    });
    expect(d.variants.find((v: any) => v.id === "topk").queries[0].expr).toContain(
      "sum by (cluster)",
    );
  });

  it("gives Min/Max two queries with independent legends", () => {
    const d = getMetricDefaults("foo_bytes", "gauge", undefined, { rateWindow: W });
    const minmax = d.variants.find((v: any) => v.id === "minmax");
    // Queries also carry `builder` state for the Select handoff; that is the
    // subject of metricDefaults.builder.spec.ts, so pick out the two fields
    // this test is actually about.
    expect(minmax.queries.map((q: any) => [q.expr, q.legendTemplate])).toEqual([
      ['min({__name__="foo_bytes"})', "min"],
      ['max({__name__="foo_bytes"})', "max"],
    ]);
  });

  it("restricts an ExponentialHistogram card to the count line only", () => {
    // The flattened buckets are currently corrupt (XOR bounds, non-cumulative
    // counts, no +Inf), so the heatmap and percentile paths must stay closed.
    const d = getMetricDefaults("foo_bucket", "exponentialhistogram", undefined, {
      rateWindow: W,
    });
    expect(d.cardKind).toBe(CARD_KIND.EXP_HISTOGRAM_FALLBACK);
    expect(d.variants.map((v: any) => v.id)).toEqual(["count-rate"]);
    expect(d.defaultQuery).toBe('sum(rate({__name__="foo_count"}[4m]))');
    expect(d.chartType).toBe("line");
    expect(d.unit).toBe("count-per-sec");
  });

  it("marks a GaugeHistogram bucket unsupported but still hands off a bucket line", () => {
    const d = getMetricDefaults("foo_bucket", "gaugehistogram", undefined, {
      rateWindow: W,
    });
    expect(d.cardKind).toBe(CARD_KIND.OTHER);
    expect(d.unsupported).toBe(true);
    expect(d.previewable).toBe(false);
    expect(d.chartType).toBe("none");
    expect(d.defaultQuery).toBe("");
    expect(d.configurable).toBe(false);
    // Select still works: buckets are snapshots, so no rate().
    expect(d.variants[0].queries[0].expr).toBe('sum by (le) ({__name__="foo_bucket"})');
  });

  it("gives _gsum / _gcount plain gauge treatment with no rate", () => {
    const gsum = getMetricDefaults("foo_gsum", "gaugehistogram", undefined, {
      rateWindow: W,
    });
    expect(gsum.cardKind).toBe(CARD_KIND.OTHER);
    expect(gsum.unsupported).toBe(false);
    expect(gsum.defaultQuery).toBe('avg({__name__="foo_gsum"})');
    expect(gsum.configurable).toBe(false);
  });

  it("groups summary quantiles rather than mixing them into one line", () => {
    const d = getMetricDefaults("foo", "summary", undefined, { rateWindow: W });
    expect(d.cardKind).toBe(CARD_KIND.SUMMARY_QUANTILES);
    expect(d.defaultQuery).toBe('avg by (quantile) ({__name__="foo"})');
    expect(d.legendTemplate).toBe("{quantile}");
    // Averaging pre-computed quantiles is not statistically mergeable, so the
    // pXX vocabulary is deliberately withheld from this variant.
    expect(d.variants[0].labelKey).toBe("metrics.explorer.variants.avgReportedQuantiles");
    expect(JSON.stringify(d.variants[0])).not.toMatch(/p50|p90|p99/);
    // The raw variant must distinguish targets, not just quantiles.
    expect(d.variants[1].queries[0].legendTemplate).toBe("{instance} {quantile}");
  });

  it("has no configurable variants for a _created card", () => {
    expect(getMetricDefaults("foo_created", "counter").configurable).toBe(false);
  });

  it("charts an info metric as a count of its series", () => {
    // An info metric's payload is its LABELS; the value is always 1. So the
    // chart worth drawing is how many of them there are — the container count,
    // the node count — and its shape over time. This card used to have no
    // preview at all, which rendered as a permanent grey box for every `*_info`
    // metric in a Kubernetes org.
    const d = getMetricDefaults("target_info", "info", undefined, { rateWindow: W });
    expect(d.cardKind).toBe(CARD_KIND.INFO);
    expect(d.previewable).toBe(true);
    expect(d.chartType).toBe("line");
    expect(d.variants[0].queries[0].expr).toBe('count({__name__="target_info"})');
    expect(d.variants[0].queries[0].legendTemplate).toBe("count");
  });

  it("still offers the label table as a second, non-previewable variant", () => {
    // A card renders through ECharts, which does not draw a table — so the table
    // is reachable from the ⚙ dialog and opens properly in the editor.
    const d = getMetricDefaults("target_info", "info", undefined, { rateWindow: W });
    expect(d.configurable).toBe(true);
    expect(d.variants[1].chartType).toBe("table");
    expect(d.variants[1].previewable).toBe(false);
    expect(d.variants[1].queries[0].expr).toBe('{__name__="target_info"}');
  });

  it("buckets card kinds for the type filter", () => {
    const bucketOf = (n: string, t?: string, ctx?: any) =>
      getMetricDefaults(n, t, undefined, ctx).typeFilterBucket;
    expect(bucketOf("a_total", "counter")).toBe("counter");
    expect(bucketOf("a", "gauge")).toBe("gauge");
    expect(bucketOf("a_bucket", "histogram")).toBe("histogram");
    expect(bucketOf("a_bucket", "exponentialhistogram")).toBe("histogram");
    expect(bucketOf("a_sum", "", { streamNames: streamNames("a_count") })).toBe("summary");
    expect(bucketOf("a", "summary")).toBe("summary");
    expect(bucketOf("a_info", "info")).toBe("other");
    expect(bucketOf("a_created", "counter")).toBe("other");
    expect(bucketOf("a_bucket", "gaugehistogram")).toBe("other");
  });
});

describe("resolveVariant", () => {
  const histogram = () =>
    getMetricDefaults("foo_seconds_bucket", "histogram", undefined, {
      rateWindow: W,
    });

  it("falls back to the default when a persisted variant id no longer exists", () => {
    const r = resolveVariant(histogram(), "variant-from-a-past-life");
    expect(r?.variant.id).toBe("heatmap");
  });

  it("applies a percentile subset selection", () => {
    const r = resolveVariant(histogram(), "percentiles", { percentiles: [99] });
    expect(r?.queries.map((q: any) => q.legendTemplate)).toEqual(["p99"]);
  });

  it("never lets a stale override collapse the percentile set to empty", () => {
    const r = resolveVariant(histogram(), "percentiles", { percentiles: [] });
    expect(r?.queries.length).toBe(3);
  });

  it("carries the variant's chart-type and unit overrides", () => {
    // The histogram "rate of count" variant switches heatmap -> line, unit -> count/s.
    const r = resolveVariant(histogram(), "count-rate");
    expect(r?.chartType).toBe("line");
    expect(r?.unit).toBe("count-per-sec");
    expect(r?.queries[0].expr).toBe('sum(rate({__name__="foo_seconds_count"}[4m]))');
  });
});

describe("filters fold into every generated query", () => {
  const filters = [{ label: "job", value: "api" }];

  it("folds into the counter selector", () => {
    expect(defaultQuery("foo_total", "counter", { filters })).toBe(
      'sum(rate({__name__="foo_total",job="api"}[4m]))',
    );
  });

  it("folds into BOTH operands of a mean pair", () => {
    // A mean pair reads X_sum and X_count; a filter must reach both, or the
    // ratio silently mixes filtered and unfiltered data.
    expect(
      defaultQuery("foo_seconds_sum", "", {
        filters,
        streamNames: streamNames("foo_seconds_count"),
      }),
    ).toBe(
      'sum(rate({__name__="foo_seconds_sum",job="api"}[4m])) / sum(rate({__name__="foo_seconds_count",job="api"}[4m]))',
    );
  });

  it("folds into the exponential-histogram count fallback", () => {
    expect(defaultQuery("foo_bucket", "exponentialhistogram", { filters })).toBe(
      'sum(rate({__name__="foo_count",job="api"}[4m]))',
    );
  });
});

describe("extreme-value guard (all-NaN retry)", () => {
  const guarded = (name: string, type: string) =>
    getMetricDefaults(name, type, undefined, {
      rateWindow: W,
      applyNanGuard: true,
    });

  it("wraps a gauge selector so NaN samples are dropped", () => {
    // One NaN sample poisons the whole of avg(), returning all-NaN for a metric
    // that genuinely has data. `x and x > -Inf` drops the NaN samples, since any
    // comparison with NaN is false — every real float passes `> -Inf`.
    const d = guarded("tiny_ratio", "gauge");
    expect(d.supportsNanGuard).toBe(true);
    expect(d.defaultQuery).toBe(
      'avg(({__name__="tiny_ratio"} and {__name__="tiny_ratio"} > -Inf))',
    );
  });

  it("NEVER guards a counter — rate() needs a selector, not an expression", () => {
    // `rate((a and a > -Inf)[4m])` is not valid PromQL.
    const d = guarded("req_total", "counter");
    expect(d.supportsNanGuard).toBe(false);
    expect(d.defaultQuery).toBe('sum(rate({__name__="req_total"}[4m]))');
    expect(d.defaultQuery).not.toContain("-Inf");
  });

  it("never guards the other rate-based kinds either", () => {
    const histogram = guarded("lat_seconds_bucket", "histogram");
    expect(histogram.supportsNanGuard).toBe(false);
    expect(histogram.defaultQuery).not.toContain("-Inf");

    const meanPair = getMetricDefaults("lat_seconds_sum", "", undefined, {
      rateWindow: W,
      applyNanGuard: true,
      streamNames: streamNames("lat_seconds_count"),
    });
    expect(meanPair.supportsNanGuard).toBe(false);
    expect(meanPair.defaultQuery).not.toContain("-Inf");
  });

  it("guards summary quantiles, which aggregate without rate()", () => {
    const d = guarded("rpc_latency", "summary");
    expect(d.supportsNanGuard).toBe(true);
    expect(d.defaultQuery).toContain("> -Inf");
  });

  it("leaves the query untouched when the guard is not requested", () => {
    const d = getMetricDefaults("tiny_ratio", "gauge", undefined, {
      rateWindow: W,
    });
    expect(d.defaultQuery).toBe('avg({__name__="tiny_ratio"})');
  });
});

describe("percentile checkbox sets are honoured", () => {
  const gauge = () => getMetricDefaults("queue_depth", "gauge", undefined, { rateWindow: W });

  it("builds a query for EVERY percentile the dialog offers", () => {
    // The dialog renders a checkbox per `availablePercentiles`. Any offered
    // percentile without a matching query is a control that silently does
    // nothing — the subset filter empties and falls back to all of them.
    const variant = gauge().variants.find((v: any) => v.id === "percentiles");
    const offered = variant.availablePercentiles;
    const built = variant.queries.map((q: any) => Number(/^p(\d+)$/.exec(q.legendTemplate)![1]));
    expect(built.sort((a, b) => a - b)).toEqual([...offered].sort((a, b) => a - b));
  });

  it("resolves p75 to a real p75 query, not a silent fallback", () => {
    const r = resolveVariant(gauge(), "percentiles", { percentiles: [75] });
    expect(r?.queries).toHaveLength(1);
    expect(r?.queries[0].legendTemplate).toBe("p75");
    expect(r?.queries[0].expr).toBe(`quantile_over_time(0.75, {__name__="queue_depth"}[${PW}])`);
  });

  it("resolves a mixed subset exactly", () => {
    const r = resolveVariant(gauge(), "percentiles", { percentiles: [50, 95] });
    expect(r?.queries.map((q: any) => q.legendTemplate)).toEqual(["p50", "p95"]);
  });

  it("defaults to p50/p90/p99 out of the five offered", () => {
    const r = resolveVariant(gauge(), "percentiles");
    expect(r?.queries.map((q: any) => q.legendTemplate)).toEqual(["p50", "p90", "p99"]);
  });

  /**
   * `quantile(φ, v)` aggregates ACROSS the series present at each timestamp, so
   * on a single-series gauge every percentile returns that one series' own value
   * — three identical lines under three different legends. Percentiles for a
   * gauge are a question about TIME.
   */
  it("asks for percentiles over time, not across series", () => {
    const r = resolveVariant(gauge(), "percentiles", { percentiles: [50, 99] });
    for (const q of r!.queries) {
      expect(q.expr).toMatch(/^quantile_over_time\(/);
      expect(q.expr).toContain(`[${PW}]`);
    }
    // Distinct ratios — the whole point is that the series no longer coincide.
    expect(new Set(r!.queries.map((q: any) => q.expr)).size).toBe(2);
  });

  /**
   * A range vector may only be taken over a SELECTOR. The NaN-guard retry path
   * rewrites the selector into `(x and x > -Inf)`, and `(...)[5m]` does not
   * parse — nor does the subquery form `(...)[5m:]`, which the engine rejects
   * unless the inner expression is already a matrix. So the percentile queries
   * must be built from the UNGUARDED selector even in guarded mode.
   */
  it("keeps a parseable range vector when the NaN guard is on", () => {
    const guarded = getMetricDefaults("queue_depth", "gauge", undefined, {
      rateWindow: W,
      applyNanGuard: true,
    });
    const r = resolveVariant(guarded, "percentiles", { percentiles: [99] });

    expect(r!.queries[0].expr).toBe(`quantile_over_time(0.99, {__name__="queue_depth"}[${PW}])`);
    expect(r!.queries[0].expr).not.toContain("> -Inf");

    // The guard still applies to the variants that can carry it.
    const avg = resolveVariant(guarded, "avg");
    expect(avg!.queries[0].expr).toContain("> -Inf");
  });
});

describe("the card footer names the function actually in effect", () => {
  const counter = () =>
    getMetricDefaults("http_requests_total", "counter", undefined, {
      rateWindow: W,
    });

  it("reports the default function with no override", () => {
    expect(resolveVariant(counter(), undefined)?.footerLabel).toBe("sum(rate)");
  });

  it("reports the OVERRIDDEN function, not the card-kind default", () => {
    // The footer is the one thing a user checks to confirm a ⚙ change landed.
    // Deriving it from the card kind left it reading "sum(rate)" forever, so
    // switching to avg(rate) looked like it had done nothing.
    expect(resolveVariant(counter(), "rate-avg")?.footerLabel).toBe("avg(rate)");
    expect(resolveVariant(counter(), "increase")?.footerLabel).toBe("sum(increase)");
  });

  it("gives every variant of every card kind a footer label", () => {
    const kinds = [
      ["http_requests_total", "counter"],
      ["queue_depth", "gauge"],
      ["lat_seconds_bucket", "histogram"],
      ["rpc_latency", "summary"],
    ] as const;

    for (const [name, type] of kinds) {
      const defaults = getMetricDefaults(name, type, undefined, {
        rateWindow: W,
      });
      for (const variant of defaults.variants) {
        const resolved = resolveVariant(defaults, variant.id);
        expect(typeof resolved?.footerLabel).toBe("string");
      }
    }
  });
});

describe("units the chart actually needs (found in review)", () => {
  it("a histogram heatmap's CELLS are count/s, not the observation unit", () => {
    // `rate(X_bucket)` is observations per second whatever the observation is.
    // The cells used to inherit `seconds` from `lat_seconds_bucket`, so a latency
    // heatmap formatted every cell as a duration — wrong by a whole dimension, on
    // the colour scale and every tooltip.
    const d = getMetricDefaults("lat_seconds_bucket", "counter", "s", {
      streamNames: new Set(["lat_seconds_bucket", "lat_seconds_count"]),
      familyType: "histogram",
      rateWindow: W,
    });
    const heatmap = d.variants.find((v: any) => v.id === "heatmap");

    expect(heatmap.unit).toBe("count-per-sec");
    // ...and the `le` bounds keep the observation unit, on their own field.
    expect(d.bucketUnit).toBe("seconds");
  });

  it("honours a DECLARED unit the metric name cannot express", () => {
    // An OTLP `Cel` gauge, or a byte counter with no unit segment in its name.
    // Name inference alone cannot know either; the declared unit is the only
    // source, which is why dropping it silently degraded these to numbers/count.
    expect(getMetricDefaults("cpu_temperature", "gauge", "Cel", { rateWindow: W }).unit).toBe(
      "celsius",
    );

    expect(
      getMetricDefaults("network_ingress_total", "counter", "By", { rateWindow: W }).unit,
    ).toBe("bytes-per-sec");
  });
});

describe("buildBreakdownQuery", () => {
  const ctx = (metricName: string, extra: Record<string, any> = {}) => ({
    metricName,
    rateWindow: W,
    ...extra,
  });

  it("gauge: averages by the label", () => {
    expect(buildBreakdownQuery(CARD_KIND.GAUGE, ctx("node_load1"), "instance")).toBe(
      'avg by (instance) ({__name__="node_load1"})',
    );
  });

  it("gauge: keeps the NaN guard when the card needed it", () => {
    expect(
      buildBreakdownQuery(CARD_KIND.GAUGE, ctx("node_load1", { applyNanGuard: true }), "instance"),
    ).toBe('avg by (instance) (({__name__="node_load1"} and {__name__="node_load1"} > -Inf))');
  });

  it("counter: sums the rate by the label", () => {
    expect(buildBreakdownQuery(CARD_KIND.COUNTER_RATE, ctx("http_requests_total"), "route")).toBe(
      'sum by (route) (rate({__name__="http_requests_total"}[4m]))',
    );
  });

  it("classic histogram: a p90 line by the label, keeping le in the grouping", () => {
    expect(
      buildBreakdownQuery(CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS, ctx("lat_seconds_bucket"), "route"),
    ).toBe(
      'histogram_quantile(0.9, sum by (le, route) (rate({__name__="lat_seconds_bucket"}[4m])))',
    );
  });

  it("mean pair: divides sum by count, both grouped by the label", () => {
    expect(buildBreakdownQuery(CARD_KIND.MEAN_PAIR, ctx("lat_seconds_sum"), "route")).toBe(
      'sum by (route) (rate({__name__="lat_seconds_sum"}[4m])) / ' +
        'sum by (route) (rate({__name__="lat_seconds_count"}[4m]))',
    );
  });

  it("summary: averages the median through buildSelector, never by appending to sel", () => {
    expect(
      buildBreakdownQuery(
        CARD_KIND.SUMMARY_QUANTILES,
        ctx("rpc_seconds", { filters: [{ label: "job", value: "api" }] }),
        "route",
      ),
    ).toBe('avg by (route) ({__name__="rpc_seconds",job="api",quantile="0.5"})');
  });

  it("summary: NaN-guards the quantile selector like sel", () => {
    expect(
      buildBreakdownQuery(
        CARD_KIND.SUMMARY_QUANTILES,
        ctx("rpc_seconds", { applyNanGuard: true }),
        "route",
      ),
    ).toBe(
      'avg by (route) (({__name__="rpc_seconds",quantile="0.5"} and ' +
        '{__name__="rpc_seconds",quantile="0.5"} > -Inf))',
    );
  });

  it("info: counts series by the label", () => {
    expect(buildBreakdownQuery(CARD_KIND.INFO, ctx("target_info"), "version")).toBe(
      'count by (version) ({__name__="target_info"})',
    );
  });

  it("exponential-histogram fallback: rates the count stream by the label", () => {
    expect(
      buildBreakdownQuery(CARD_KIND.EXP_HISTOGRAM_FALLBACK, ctx("req_size_bucket"), "route"),
    ).toBe('sum by (route) (rate({__name__="req_size_count"}[4m]))');
  });

  it("carries the active filters into the selector", () => {
    expect(
      buildBreakdownQuery(
        CARD_KIND.COUNTER_RATE,
        ctx("http_requests_total", { filters: [{ label: "status", value: "500" }] }),
        "route",
      ),
    ).toBe('sum by (route) (rate({__name__="http_requests_total",status="500"}[4m]))');
  });

  it("keeps the values busiest over the whole window when capped, not a per-step topk", () => {
    expect(
      buildBreakdownQuery(CARD_KIND.COUNTER_RATE, ctx("http_requests_total"), "instance", {
        topk: 10,
        window: "1h",
      }),
    ).toBe(
      '(sum by (instance) (rate({__name__="http_requests_total"}[4m]))) and on (instance) ' +
        'topk(10, sum by (instance) (increase({__name__="http_requests_total",instance!=""}[1h] @ end())))',
    );
  });

  it("caps per step when no rank window is given, as an overview tile does", () => {
    expect(
      buildBreakdownQuery(CARD_KIND.COUNTER_RATE, ctx("http_requests_total"), "instance", {
        topk: 10,
      }),
    ).toBe('topk(10, sum by (instance) (rate({__name__="http_requests_total"}[4m])))');
  });

  it("has no breakdown for timestamp and other", () => {
    expect(buildBreakdownQuery(CARD_KIND.TIMESTAMP, ctx("x_created"), "route")).toBeNull();
    expect(buildBreakdownQuery(CARD_KIND.OTHER, ctx("x_bucket"), "route")).toBeNull();
  });

  it("refuses a label name that is not a valid PromQL identifier", () => {
    expect(buildBreakdownQuery(CARD_KIND.GAUGE, ctx("up"), "1bad")).toBeNull();
    expect(buildBreakdownQuery(CARD_KIND.GAUGE, ctx("up"), "a) or vector(1")).toBeNull();
  });
});

describe("buildBreakdownRank", () => {
  const ctx = { metricName: "m", rateWindow: W };

  it("distributes an OR-group union into each branch, @ end() on every range selector", () => {
    const filters = [
      { label: "job", value: "api" },
      { label: "a", value: "1", group: 1 },
      { label: "b", value: "2", group: 2 },
    ] as any[];
    const branch = (m: string) => `{__name__="m",az!="",job="api",${m}}[6h] @ end()`;
    const rank = `topk(10, sum by (az) (increase(${branch('a="1"')}) or increase(${branch('b="2"')})))`;
    expect(buildBreakdownRank(CARD_KIND.COUNTER_RATE, { ...ctx, filters }, "az", cap)).toBe(rank);
    expect(buildBreakdownQuery(CARD_KIND.COUNTER_RATE, { ...ctx, filters }, "az", cap)).toBe(
      `(sum by (az) (rate({__name__="m",job="api",a="1"}[4m]) or rate({__name__="m",job="api",b="2"}[4m]))) and on (az) ${rank}`,
    );
    const gauge = buildBreakdownQuery(CARD_KIND.GAUGE, { ...ctx, filters }, "az", cap)!;
    expect(gauge).toContain(
      `avg_over_time(${branch('a="1"')}) or avg_over_time(${branch('b="2"')})`,
    );
    expect(gauge).not.toMatch(/\)\[/);
  });
  const cap = { topk: 10, window: "6h" };
  const SEL = '{__name__="m",az!=""}[6h] @ end()';

  it.each([
    [CARD_KIND.GAUGE, `topk(10, avg by (az) (avg_over_time(${SEL})))`],
    [CARD_KIND.COUNTER_RATE, `topk(10, sum by (az) (increase(${SEL})))`],
    [
      CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS,
      'topk(10, sum by (az) (increase({__name__="m",az!="",le=~"[+]?[Ii]nf"}[6h] @ end())))',
    ],
    [
      CARD_KIND.MEAN_PAIR,
      'topk(10, sum by (az) (increase({__name__="m_count",az!=""}[6h] @ end())))',
    ],
    [
      CARD_KIND.EXP_HISTOGRAM_FALLBACK,
      'topk(10, sum by (az) (increase({__name__="m_count",az!=""}[6h] @ end())))',
    ],
    [
      CARD_KIND.SUMMARY_QUANTILES,
      'topk(10, avg by (az) (avg_over_time({__name__="m",az!="",quantile="0.5"}[6h] @ end())))',
    ],
    [CARD_KIND.INFO, `topk(10, count by (az) (last_over_time(${SEL})))`],
  ])("%s ranks once at the window's end, @ on the selector only", (kind, expected) => {
    expect(buildBreakdownRank(kind, ctx, "az", cap)).toBe(expected);
  });

  it("keeps the active filters", () => {
    expect(
      buildBreakdownRank(
        CARD_KIND.COUNTER_RATE,
        { ...ctx, filters: [{ label: "job", value: "api" }] },
        "az",
        cap,
      ),
    ).toBe('topk(10, sum by (az) (increase({__name__="m",az!="",job="api"}[6h] @ end())))');
  });

  it("never ranks over less than the rate window, and passes a panel's $__range through", () => {
    expect(buildBreakdownRank(CARD_KIND.COUNTER_RATE, ctx, "az", { topk: 5, window: "1m" })).toBe(
      'topk(5, sum by (az) (increase({__name__="m",az!=""}[4m] @ end())))',
    );
    expect(
      buildBreakdownRank(CARD_KIND.COUNTER_RATE, { ...ctx, rateWindow: "$__rate_interval" }, "az", {
        topk: 5,
        window: "$__range",
      }),
    ).toBe('topk(5, sum by (az) (increase({__name__="m",az!=""}[$__range] @ end())))');
  });

  it("has no rank where there is no breakdown", () => {
    expect(buildBreakdownRank(CARD_KIND.OTHER, ctx, "az", cap)).toBeNull();
    expect(buildBreakdownRank(CARD_KIND.GAUGE, ctx, "a z", cap)).toBeNull();
  });
});

describe("supportsBreakdown", () => {
  it("offers the tab for every charted kind", () => {
    for (const kind of [
      CARD_KIND.GAUGE,
      CARD_KIND.COUNTER_RATE,
      CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS,
      CARD_KIND.MEAN_PAIR,
      CARD_KIND.SUMMARY_QUANTILES,
      CARD_KIND.INFO,
      CARD_KIND.EXP_HISTOGRAM_FALLBACK,
    ]) {
      expect(supportsBreakdown(kind)).toBe(true);
    }
  });

  it("hides the tab for timestamp and other", () => {
    expect(supportsBreakdown(CARD_KIND.TIMESTAMP)).toBe(false);
    expect(supportsBreakdown(CARD_KIND.OTHER)).toBe(false);
  });
});

describe("breakdownLabelsOf", () => {
  it("offers only labels the breakdown query can group by", () => {
    const labels = breakdownLabelsOf(["1st_pod", "pod", "k8s.node", "zone"]);
    expect(labels).toEqual(["pod", "zone"]);
    for (const label of labels) {
      expect(buildBreakdownQuery(CARD_KIND.GAUGE, { metricName: "up" }, label)).not.toBeNull();
    }
    expect(buildBreakdownQuery(CARD_KIND.GAUGE, { metricName: "up" }, "1st_pod")).toBeNull();
  });

  it("drops le, quantile and internal labels, sorted alphabetically", () => {
    expect(
      breakdownLabelsOf(["route", "le", "quantile", "_ts", "__name__", "method", "instance"]),
    ).toEqual(["instance", "method", "route"]);
  });

  it("keeps only labels present on both operand streams", () => {
    expect(breakdownLabelsOf(["route", "method", "pod"], ["pod", "route"])).toEqual([
      "pod",
      "route",
    ]);
  });

  it("offers every label, however many the metric carries", () => {
    const many = Array.from({ length: 30 }, (_, i) => `l${String(i).padStart(2, "0")}`);
    expect(breakdownLabelsOf(many)).toEqual(many);
  });

  it("returns nothing when the labels are unknown", () => {
    expect(breakdownLabelsOf(undefined)).toEqual([]);
  });
});

describe("breakdownTitleKey", () => {
  it("names the measure each card kind's breakdown query charts", () => {
    expect(breakdownTitleKey(CARD_KIND.CLASSIC_HISTOGRAM_BUCKETS)).toBe(
      "metrics.explorer.detail.breakdown.titleP90",
    );
    expect(breakdownTitleKey(CARD_KIND.COUNTER_RATE)).toBe(
      "metrics.explorer.detail.breakdown.titleRate",
    );
    expect(breakdownTitleKey(CARD_KIND.EXP_HISTOGRAM_FALLBACK)).toBe(
      "metrics.explorer.detail.breakdown.titleRate",
    );
    expect(breakdownTitleKey(CARD_KIND.GAUGE)).toBe("metrics.explorer.detail.breakdown.titleAvg");
    expect(breakdownTitleKey(CARD_KIND.MEAN_PAIR)).toBe(
      "metrics.explorer.detail.breakdown.titleAvg",
    );
    expect(breakdownTitleKey(CARD_KIND.SUMMARY_QUANTILES)).toBe(
      "metrics.explorer.detail.breakdown.titleMedian",
    );
    expect(breakdownTitleKey(CARD_KIND.INFO)).toBe("metrics.explorer.detail.breakdown.titleCount");
  });
});

describe("heatmap breakdown queries", () => {
  const ctx = {
    metricName: "lat_bucket",
    filters: [{ label: "pod", operator: "=", value: "api-1" }],
    rateWindow: "4m",
  };

  it("splits the buckets by the label, in one query that keeps the filters and window", () => {
    expect(buildHeatmapBreakdownQuery(ctx, "az")).toBe(
      'sum by (le, az) (rate({__name__="lat_bucket",pod="api-1"}[4m]))',
    );
  });

  it("keeps only the values busiest over the whole window when capped, by their +Inf bucket", () => {
    expect(buildHeatmapBreakdownQuery(ctx, "az", { topk: 10, windowSeconds: 3600 })).toBe(
      'sum by (le, az) (rate({__name__="lat_bucket",pod="api-1"}[4m]))' +
        " and on (az) topk(10, sum by (az) " +
        '(increase({__name__="lat_bucket",az!="",le=~"[+]?[Ii]nf",pod="api-1"}[1h] @ end())))',
    );
  });

  it("ranks over the rate window when the displayed range is shorter, so one sample still counts", () => {
    expect(
      buildHeatmapBreakdownQuery({ ...ctx, rateWindow: "1m30s" }, "az", {
        topk: 10,
        windowSeconds: 30,
      }),
    ).toContain("[1m30s] @ end()");
    expect(
      buildHeatmapBreakdownQuery({ ...ctx, rateWindow: "1m30s" }, "az", {
        topk: 10,
        windowSeconds: 900,
      }),
    ).toContain("[15m] @ end()");
  });

  it("narrows the card's own heatmap to one value, beside the filters", () => {
    expect(buildHeatmapValueQuery({ ...ctx, rateWindow: "$__rate_interval" }, "az", 'us-"1"')).toBe(
      'sum by (le) (rate({__name__="lat_bucket",az="us-\\"1\\"",pod="api-1"}[$__rate_interval]))',
    );
  });

  it("falls back to the default window, and refuses a label that is not a label name", () => {
    expect(buildHeatmapBreakdownQuery({ metricName: "lat_bucket" }, "az")).toBe(
      'sum by (le, az) (rate({__name__="lat_bucket"}[1m]))',
    );
    expect(buildHeatmapBreakdownQuery(ctx, "a-b")).toBeNull();
    expect(buildHeatmapValueQuery(ctx, "a b", "x")).toBeNull();
  });
});

describe("breakdownQueryOf", () => {
  const S = '{__name__="http_requests_total"}';

  it("splits each aggregation of the configured function by the label", () => {
    expect(breakdownQueryOf(`sum(rate(${S}[4m]))`, "az")).toBe(`sum by (az) (rate(${S}[4m]))`);
    expect(breakdownQueryOf(`avg(rate(${S}[4m]))`, "az")).toBe(`avg by (az) (rate(${S}[4m]))`);
    expect(breakdownQueryOf(`sum(increase(${S}[4m]))`, "az")).toBe(
      `sum by (az) (increase(${S}[4m]))`,
    );
    expect(breakdownQueryOf("stddev(g)", "az")).toBe("stddev by (az) (g)");
    expect(breakdownQueryOf("count(info)", "az")).toBe("count by (az) (info)");
  });

  it("splits both sides of a ratio", () => {
    expect(breakdownQueryOf("sum(rate(a_sum[4m])) / sum(rate(a_count[4m]))", "az")).toBe(
      "sum by (az) (rate(a_sum[4m])) / sum by (az) (rate(a_count[4m]))",
    );
  });

  it("keeps le for a histogram quantile, so each label value gets its own quantile", () => {
    expect(breakdownQueryOf("histogram_quantile(0.95, sum by (le) (rate(b[4m])))", "az")).toBe(
      "histogram_quantile(0.95, sum by (le, az) (rate(b[4m])))",
    );
  });

  it("replaces a function's own grouping and topk: the breakdown is the split", () => {
    expect(breakdownQueryOf("topk(5, sum by (route) (rate(x[4m])))", "az")).toBe(
      "sum by (az) (rate(x[4m]))",
    );
  });

  it("averages a function that does not aggregate, per label value", () => {
    expect(breakdownQueryOf("quantile_over_time(0.95, g[20m])", "az")).toBe(
      "avg by (az) (quantile_over_time(0.95, g[20m]))",
    );
  });

  it("never rewrites inside a quoted label value", () => {
    expect(breakdownQueryOf('sum(rate({__name__="x",path="/sum(1)"}[4m]))', "az")).toBe(
      'sum by (az) (rate({__name__="x",path="/sum(1)"}[4m]))',
    );
  });

  it("keeps only the values a rank picks, matched on the label", () => {
    expect(breakdownQueryOf("sum(rate(x[4m]))", "az", { rank: "topk(10, r)" })).toBe(
      "(sum by (az) (rate(x[4m]))) and on (az) topk(10, r)",
    );
    expect(breakdownQueryOf("sum(rate(x[4m]))", "az", { rank: null })).toBe(
      "sum by (az) (rate(x[4m]))",
    );
  });

  it("caps per step with topk alone, and a rank wins over it", () => {
    expect(breakdownQueryOf("sum(rate(x[4m]))", "az", { topk: 10 })).toBe(
      "topk(10, sum by (az) (rate(x[4m])))",
    );
    expect(breakdownQueryOf("sum(rate(x[4m]))", "az", { topk: 10, rank: "topk(10, r)" })).toBe(
      "(sum by (az) (rate(x[4m]))) and on (az) topk(10, r)",
    );
  });

  it("refuses a label that is not a label name", () => {
    expect(breakdownQueryOf("sum(rate(x[4m]))", "a z")).toBeNull();
  });

  it("splits every line variant a counter, gauge and histogram offer", () => {
    const variants = [
      ...getMetricDefaults("http_requests_total", "counter", "").variants,
      ...getMetricDefaults("cpu_utilization_percent", "gauge", "").variants,
      ...getMetricDefaults("lat_seconds_bucket", "histogram", "seconds").variants,
    ].filter((v) => v.chartType === "line");
    for (const variant of variants) {
      const expr = breakdownQueryOf(variant.queries[0].expr, "az");
      expect.soft(expr, variant.id).toMatch(/by \((le, )?az\)/);
    }
  });
});
