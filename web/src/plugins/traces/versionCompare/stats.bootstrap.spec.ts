// stats.bootstrap.spec.ts
import { describe, it, expect } from "vitest";
import { percentile, mean, bootstrapDiffCI, bootstrapPercentilesDiffCI } from "./stats";

describe("percentile", () => {
  it("computes p50/p95 with linear interpolation", () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100
    expect(percentile(xs, 0.5)).toBeCloseTo(50.5, 1);
    expect(percentile(xs, 0.95)).toBeGreaterThan(94);
  });
});

describe("bootstrapDiffCI (seeded → deterministic)", () => {
  const rngNormalish = (base: number, n: number, seed: number) => {
    // cheap deterministic pseudo-samples around `base`
    let s = seed;
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      out.push(base + (s % 1000) / 100);
    }
    return out;
  };
  it("CI excludes zero for a clearly higher A distribution", () => {
    const A = rngNormalish(200, 500, 1);
    const B = rngNormalish(100, 500, 2);
    const ci = bootstrapDiffCI(A, B, (xs) => percentile(xs, 0.95), 2000, 0.9, 42);
    expect(ci.delta).toBeGreaterThan(0);
    expect(ci.straddlesZero).toBe(false);
  });
  it("CI straddles zero for two identical-center distributions", () => {
    const A = rngNormalish(100, 400, 3);
    const B = rngNormalish(100, 400, 4);
    const ci = bootstrapDiffCI(A, B, mean, 2000, 0.9, 7);
    expect(ci.straddlesZero).toBe(true);
  });
  it("is deterministic under a fixed seed", () => {
    const A = rngNormalish(150, 300, 5),
      B = rngNormalish(120, 300, 6);
    const c1 = bootstrapDiffCI(A, B, mean, 1000, 0.9, 99);
    const c2 = bootstrapDiffCI(A, B, mean, 1000, 0.9, 99);
    expect(c1).toEqual(c2);
  });
});

describe("bootstrapPercentilesDiffCI", () => {
  it("matches exact point estimates, separates distinct distributions, and is deterministic", () => {
    const A = Array.from({ length: 200 }, (_, i) => 200 + (i % 25));
    const B = Array.from({ length: 200 }, (_, i) => 100 + (i % 25));
    const [p95, p50] = bootstrapPercentilesDiffCI(A, B, [0.95, 0.5], 2000, 0.9, 17);
    const repeat = bootstrapPercentilesDiffCI(A, B, [0.95, 0.5], 2000, 0.9, 17);

    expect([p95, p50]).toEqual(repeat);
    expect(p50.delta).toBeCloseTo(percentile(A, 0.5) - percentile(B, 0.5), 10);
    expect(p95.delta).toBeCloseTo(percentile(A, 0.95) - percentile(B, 0.95), 10);
    expect(p50.straddlesZero).toBe(false);
    expect(p95.straddlesZero).toBe(false);
    expect(p50.lower).toBeLessThanOrEqual(p50.delta);
    expect(p50.upper).toBeGreaterThanOrEqual(p50.delta);
  });

  it("straddles zero for identical distributions and handles empty samples", () => {
    const A = Array.from({ length: 150 }, (_, i) => i + 1);
    const [ci] = bootstrapPercentilesDiffCI(A, [...A], [0.5], 2000, 0.9, 5);
    expect(ci.delta).toBe(0);
    expect(ci.straddlesZero).toBe(true);

    expect(bootstrapPercentilesDiffCI([], A, [0.5, 0.95], 1000, 0.9, 1)).toEqual([
      { delta: 0, lower: 0, upper: 0, straddlesZero: true },
      { delta: 0, lower: 0, upper: 0, straddlesZero: true },
    ]);
  });

  it("matches the plain per-draw reference on overlapping ranks, repeated quantiles, ties, and unequal sizes", () => {
    const reference = (a: number[], b: number[], qs: number[], iters: number, seed: number) => {
      const sa = [...a].sort((x, y) => x - y);
      const sb = [...b].sort((x, y) => x - y);
      let s = seed >>> 0;
      const next = () => (s = (s * 1664525 + 1013904223) >>> 0) / 0x100000000;
      const diffs = qs.map(() => [] as number[]);
      for (let i = 0; i < iters; i++) {
        const ra = Array.from({ length: a.length }, () => a[(next() * a.length) | 0]);
        const rb = Array.from({ length: b.length }, () => b[(next() * b.length) | 0]);
        qs.forEach((q, k) => diffs[k].push(percentile(ra, q) - percentile(rb, q)));
      }
      return qs.map((q, k) => {
        const lower = percentile(diffs[k], 0.05);
        const upper = percentile(diffs[k], 0.95);
        return {
          delta: percentile(sa, q) - percentile(sb, q),
          lower,
          upper,
          straddlesZero: lower <= 0 && upper >= 0,
        };
      });
    };

    const [, p95] = bootstrapPercentilesDiffCI(
      [0, 100],
      [77, 87, 97, 107, 117],
      [0.5, 0.95],
      10_000,
      0.9,
      1,
    );
    expect(p95).toEqual({ delta: -20, lower: -117, upper: -2, straddlesZero: false });

    // Unsorted, as the server returns them: the draw picks an index before any ordering.
    const a = [40, 10, 20, 10];
    const b = [15, 90, 5, 15, 50, 30, 15];
    const qs = [0.95, 0.5, 0.5, 0.25, 0.75];
    const got = bootstrapPercentilesDiffCI(a, b, qs, 500, 0.9, 13);
    const exp = reference(a, b, qs, 500, 13);
    expect(got).toEqual(exp);
    // Same seed, same interval as the general bootstrap.
    expect(got[1]).toEqual(bootstrapDiffCI(a, b, (xs) => percentile(xs, 0.5), 500, 0.9, 13));
  });

  it("returns zero straddling CI for non-finite samples", () => {
    expect(bootstrapPercentilesDiffCI([1, Number.NaN], [1, 2], [0.5], 100, 0.9, 1)).toEqual([
      { delta: 0, lower: 0, upper: 0, straddlesZero: true },
    ]);
    expect(bootstrapDiffCI([1, Number.POSITIVE_INFINITY], [1, 2], mean, 100, 0.9, 1)).toEqual({
      delta: 0,
      lower: 0,
      upper: 0,
      straddlesZero: true,
    });
  });
});
