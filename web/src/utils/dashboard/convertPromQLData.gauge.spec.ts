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

import { describe, it, expect, vi } from "vitest";
import { convertPromQLData } from "./convertPromQLData";

vi.mock("./chartDimensionUtils", () => ({
  calculateOptimalFontSize: vi.fn(() => 14),
  calculateWidthText: vi.fn((text) => (text?.length || 0) * 8),
  calculateDynamicNameGap: vi.fn(() => 25),
  calculateRotatedLabelBottomSpace: vi.fn(() => 0),
  applyMeasuredYAxisLeftInset: vi.fn(),
}));

const store = {
  state: { zoConfig: { max_dashboard_series: 100 }, timezone: "UTC", theme: "light" },
};

const matrix = (...series: string[][]) => ({
  resultType: "matrix",
  result: series.map((values, i) => ({
    metric: { pod: `p${i}` },
    values: values.map((v, t) => [1_700_000_000 + t * 60, v]),
  })),
});

const gaugesOf = async (
  responses: any[],
  config: any = {},
  queryConfigs: any[] = responses.map(() => ({ min: 0, max: 100 })),
  size = { offsetWidth: 500, offsetHeight: 300 },
) => {
  const panel = {
    id: "p1",
    type: "gauge",
    queryType: "promql",
    config,
    queries: queryConfigs.map((qc) => ({ query: "up", fields: {}, config: qc })),
  };
  const result: any = await convertPromQLData(panel, responses, store, { value: size }, null, []);
  return result.options.series.filter((s: any) => s?.type === "gauge" && !s.silent);
};

describe("convertPromQLData gauge values", () => {
  it("reads an instant query's value instead of showing 0", async () => {
    const [gauge] = await gaugesOf([
      { resultType: "vector", result: [{ metric: { pod: "a" }, value: [1_700_000_000, "42"] }] },
    ]);
    expect(gauge.data[0].value).toBe(42);
  });

  it("shows no value for a series without points", async () => {
    const [gauge] = await gaugesOf([matrix([])]);
    expect(gauge.data[0].value).toBeNull();
    expect(gauge.data[0].detail.formatter(gauge.data[0].value)).toBe("-");
  });

  it("applies the panel reducer, defaulting to the last point", async () => {
    const response = matrix(["10", "40", "20"]);
    expect((await gaugesOf([response]))[0].data[0].value).toBe(20);
    expect((await gaugesOf([response], { aggregation: "max" }))[0].data[0].value).toBe(40);
    expect((await gaugesOf([response], { aggregation: "avg" }))[0].data[0].value).toBeCloseTo(
      70 / 3,
    );
  });
});

describe("convertPromQLData gauge with a query that has no result", () => {
  const twoHosts = () => ({
    resultType: "vector",
    result: [
      { metric: { host: "web" }, value: [1_700_000_000, "75"] },
      { metric: { host: "db" }, value: [1_700_000_000, "25"] },
    ],
  });

  it("draws the other query's dials when the first query failed", async () => {
    const gauges = await gaugesOf([undefined, twoHosts()]);
    expect(gauges.map((g: any) => g.data[0].value)).toEqual([75, 25]);
  });

  it("skips a slot that holds no PromQL result, such as rows left from SQL", async () => {
    const gauges = await gaugesOf([[{ x_axis_1: "a", y_axis_1: 1 }], twoHosts()]);
    expect(gauges.map((g: any) => g.data[0].value)).toEqual([75, 25]);
  });
});

describe("convertPromQLData gauge range", () => {
  it("keeps the fixed range when range_mode is unset", async () => {
    const [gauge] = await gaugesOf([matrix(["5000"])]);
    expect([gauge.min, gauge.max]).toEqual([0, 100]);
  });

  it("keeps an explicit max of 0", async () => {
    const [gauge] = await gaugesOf([matrix(["-3"])], {}, [{ min: -10, max: 0 }]);
    expect([gauge.min, gauge.max]).toEqual([-10, 0]);
  });

  it("gives a single auto dial a round max above its samples instead of a full dial", async () => {
    const [gauge] = await gaugesOf([matrix(["1200", "30"])], {}, [{ range_mode: "auto" }]);
    expect(gauge.data[0].value).toBe(30);
    expect([gauge.min, gauge.max]).toEqual([0, 2000]);
  });

  it("derives the range from every dial for auto queries only", async () => {
    const gauges = await gaugesOf([matrix(["300"], ["1200"]), matrix(["4500"])], {}, [
      { range_mode: "auto", min: 0, max: 100 },
      { min: 0, max: 100 },
    ]);
    expect(gauges.map((g: any) => [g.min, g.max])).toEqual([
      [0, 4500],
      [0, 4500],
      [0, 100],
    ]);
  });
});

describe("convertPromQLData gauge display", () => {
  it("shows mapped text and colour, and the mapping colour beats a threshold step", async () => {
    const [gauge] = await gaugesOf([matrix(["2"])], {
      mappings: [{ type: "value", value: "2", text: "DOWN", color: "#ff0000", textColor: "#fff" }],
      thresholds: {
        mode: "absolute",
        baseColor: "#00ff00",
        steps: [{ value: 1, color: "#0000ff" }],
      },
    });
    const item = gauge.data[0];
    expect(item.detail.formatter(item.value)).toBe("DOWN");
    expect(item.detail.color).toBe("#fff");
    expect(item.itemStyle.color).toBe("#ff0000");
  });

  it("colours the dial by its threshold step when no mapping matches", async () => {
    const [gauge] = await gaugesOf([matrix(["2"])], {
      thresholds: {
        mode: "absolute",
        baseColor: "#00ff00",
        steps: [{ value: 1, color: "#0000ff" }],
      },
    });
    expect(gauge.data[0].itemStyle.color).toBe("#0000ff");
  });

  it("shades an instant query's dial from its value, not white", async () => {
    const instant = (pod: string, value: string) => ({
      metric: { pod },
      value: [1_700_000_000, value],
    });
    const gauges = await gaugesOf(
      [{ resultType: "vector", result: [instant("a", "10"), instant("b", "90")] }],
      {
        color: { mode: "shades", fixedColor: ["#204080"] },
      },
    );
    const colors = gauges.map((g: any) => g.data[0].itemStyle.color);
    expect(colors[0]).toBe("#204080");
    expect(colors[1]).not.toBe("#ffffff");
    expect(colors[1]).not.toBe(colors[0]);
  });

  it("gives every dial the same value font", async () => {
    const gauges = await gaugesOf([matrix(["5"], ["12345.67"])]);
    const fonts = gauges.map((g: any) => g.detail.fontSize);
    expect(new Set(fonts).size).toBe(1);
  });

  it("colours a reading of 0 like any other value", async () => {
    const [gauge] = await gaugesOf([matrix(["0"])], {
      color: { mode: "fixed", fixedColor: ["#123456"] },
    });
    expect(gauge.data[0].itemStyle.color).toBe("#123456");
  });

  it("labels min and max at the arc ends only when enabled", async () => {
    const [off] = await gaugesOf([matrix(["5"])]);
    expect(off.axisLabel.show).toBe(false);
    const [on] = await gaugesOf([matrix(["5"])], { show_gauge_end_labels: true });
    expect(on.splitNumber).toBe(1);
    expect(on.axisLabel.show).toBe(true);
    expect(on.axisLabel.formatter(100)).toBe("100.00");
  });

  it("scales the value and title text with the dial", async () => {
    const [small] = await gaugesOf([matrix(["5"])], {}, undefined, {
      offsetWidth: 60,
      offsetHeight: 60,
    });
    const [large] = await gaugesOf([matrix(["5"])], {}, undefined, {
      offsetWidth: 800,
      offsetHeight: 600,
    });
    // "5.00" is a little wider than a 60px ring at 12px, so it shrinks instead of being cut.
    expect([small.detail.fontSize, small.title.fontSize]).toEqual([11, 10]);
    expect(large.detail.fontSize).toBeGreaterThan(40);
    expect(large.title.fontSize).toBeGreaterThan(10);
  });
});
