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
import { formatAxisTickValue } from "./axisTickFormat";
import { formatUnitValue, getUnitValue } from "./convertDataIntoUnitValue";
import { buildValueAxis, buildYAxis } from "./promql/shared/axisBuilder";
import { convertPromQLData } from "./convertPromQLData";

const ticks = (values: number[], unit: string, decimals?: number) =>
  values.map((v) => formatAxisTickValue(v, unit, "", decimals));

describe("formatAxisTickValue", () => {
  it("raises precision when rounding would make adjacent ticks collide", () => {
    expect(ticks([500, 1000, 1500, 2000], "milliseconds", 0)).toEqual([
      "500ms",
      "1s",
      "1.5s",
      "2s",
    ]);
    expect(ticks([0, 0.25, 0.5, 0.75, 1], "", 0)).toEqual(["0", "0.25", "0.5", "0.75", "1"]);
  });

  it("keeps the configured decimals whenever rounding is exact", () => {
    const cases: [number, string, number | undefined][] = [
      [1000, "milliseconds", 0],
      [1500, "milliseconds", 2],
      [2048, "bytes", 0],
      [40, "percent", 0],
      [12, "celsius", 1],
      [3, "", undefined],
      [1234, "currency-dollar", 0],
    ];
    for (const [value, unit, decimals] of cases) {
      expect(formatAxisTickValue(value, unit, "", decimals)).toBe(
        formatUnitValue(getUnitValue(value, unit, "", decimals ?? 2)),
      );
    }
  });

  it("keeps main's label when rounding barely moves the tick", () => {
    for (const value of [600000, 500000, 400000]) {
      expect(formatAxisTickValue(value, "bytes", "", 0)).toBe(
        formatUnitValue(getUnitValue(value, "bytes", "", 0)),
      );
    }
    expect(ticks([600000, 500000, 400000], "bytes", 0)).toEqual(["586KB", "488KB", "391KB"]);
  });

  it("drops float noise", () => {
    expect(formatAxisTickValue(0.1 + 0.2, "", "", 2)).toBe(
      formatUnitValue(getUnitValue(0.3, "", "", 2)),
    );
    expect(formatAxisTickValue(0.1 + 0.2, "", "", 0)).toBe("0.3");
  });

  it("caps the extra precision at three decimals", () => {
    expect(formatAxisTickValue(1 / 3, "", "", 0)).toBe("0.333");
  });

  it("without the axis step, keeps main's label for tiny ticks", () => {
    expect(ticks([0, 2e-7, 1e-6, 1.2e-6], "", 2)).toEqual([
      "0.00",
      "0.00000",
      "0.00000",
      "0.00000",
    ]);
    expect(formatAxisTickValue(1.5e-9, "custom", " req", 2)).toBe("0.00000 req");
  });

  it("keeps main's labels for tiny ticks outside the named allowlist", () => {
    expect(ticks([1e-12], "bytes", 2)).toEqual(["0.00B"]);
    expect(ticks([1e-12], "percent", 2)).toEqual(["0.00%"]);
    expect(ticks([1e-12], "currency-dollar", 2)).toEqual(["$0.00"]);
    expect(formatAxisTickValue(1e-12, "bytes", "", 2, 5e-13)).toBe("0.00B");
    expect(formatAxisTickValue(1e-12, "percent", "", 2, 5e-13)).toBe("0.00%");
    expect(ticks([1.5e-9], "bytes", 2)).toEqual(["0.00000B"]);
    expect(ticks([1.5e-9], "milliseconds", 2)).toEqual(["0.0015ns"]);
    expect(ticks([1.5e-9], "percent", 2)).toEqual(["0.00000%"]);
  });

  it("formats at the highest Decimals values without throwing", () => {
    for (const decimals of [94, 97, 100]) {
      expect(() => formatAxisTickValue(1 / 3, "", "", decimals), String(decimals)).not.toThrow();
      expect(
        () => formatAxisTickValue(1500, "bytes", "", decimals),
        String(decimals),
      ).not.toThrow();
    }
  });

  it("leaves text units alone", () => {
    expect(formatAxisTickValue(true, "boolean", "", 0)).toBe(
      formatUnitValue(getUnitValue(true, "boolean", "", 0)),
    );
  });
});

describe("formatAxisTickValue with the axis step", () => {
  const axis = (values: number[], step: number, unit = "", customUnit = "") =>
    values.map((v) => formatAxisTickValue(v, unit, customUnit, 2, step));

  it("switches to significant digits when the capped decimals cannot tell tiny ticks apart", () => {
    expect(axis([0, 5e-10, 1e-9, 1.5e-9], 5e-10)).toEqual(["0.00", "5e-10", "1e-9", "1.5e-9"]);
    expect(axis([-1.5e-9, 1.25e-9], 2.5e-10, "default")).toEqual(["-1.5e-9", "1.25e-9"]);
    expect(axis([1.5e-9], 5e-10, "custom", " req")).toEqual(["1.5e-9 req"]);
    expect(formatAxisTickValue(1.5e-9, "numbers", "", 0, 5e-10)).toBe("1.5e-9");
  });

  it("reads float noise far below the step as zero", () => {
    expect(axis([-2.7755575615628914e-17, 0.2], 0.2)).toEqual(["0.00", "0.20"]);
    expect(axis([-2.7755575615628914e-17], 0.2, "custom", " req")).toEqual(["0.00 req"]);
    expect(axis([-2.7755575615628914e-17], 0.2, "bytes")).toEqual(["0.00B"]);
  });

  it("uses exponent form for every tick when the step needs it", () => {
    expect(axis([0, 2e-7, 4e-7, 6e-7, 8e-7, 1e-6, 1.2e-6], 2e-7)).toEqual([
      "0.00",
      "2e-7",
      "4e-7",
      "6e-7",
      "8e-7",
      "1e-6",
      "1.2e-6",
    ]);
    expect(axis([0, 5e-6, 1e-5, 1.5e-5, 2e-5], 5e-6)).toEqual([
      "0.00",
      "5e-6",
      "1e-5",
      "1.5e-5",
      "2e-5",
    ]);
    expect(axis([2e-7, 1e-6], 2e-7, "custom", " req")).toEqual(["2e-7 req", "1e-6 req"]);
  });

  it("uses plain notation for every tick when the step has it", () => {
    expect(axis([0, 3e-7, 1e-4, 2e-4], 1e-4)).toEqual(["0.00", "0.0000003", "0.0001", "0.0002"]);
  });

  it("leaves values far from a mispredicted step to the per-value rule", () => {
    expect(axis([0.2, 1], 5e-10)).toEqual(["0.20", "1.00"]);
  });
});

describe("value axes use it", () => {
  const panel = {
    type: "line",
    queries: [{ fields: { y: [] } }],
    config: { unit: "milliseconds", decimals: 0 },
  };

  it("PromQL y axis and value axis", () => {
    expect(buildYAxis(panel, 0, { state: { theme: "light" } }).axisLabel.formatter(1500)).toBe(
      "1.5s",
    );
    expect(buildValueAxis(panel, { state: { theme: "light" } }).axisLabel.formatter(1500)).toBe(
      "1.5s",
    );
  });

  it("PromQL line through the real converter", async () => {
    const promPanel = {
      id: "p",
      type: "line",
      queryType: "promql",
      queries: [
        {
          query: "up",
          customQuery: true,
          fields: { stream: "up", stream_type: "metrics", x: [], y: [], z: [], breakdown: [] },
          config: { promql_legend: "" },
        },
      ],
      config: { show_legends: true, unit: "milliseconds", decimals: 0 },
    };
    const data = [
      {
        resultType: "matrix",
        result: [
          {
            metric: { job: "a" },
            values: [
              [1704067200, "500"],
              [1704067800, "1500"],
            ],
          },
        ],
      },
    ];
    const result: any = await convertPromQLData(
      promPanel,
      data,
      {
        state: {
          theme: "light",
          timezone: "UTC",
          zoConfig: { timestamp_column: "_timestamp", max_dashboard_series: 1000 },
          selectedOrganization: { identifier: "default" },
        },
      },
      { value: { offsetWidth: 800, offsetHeight: 400 } },
      { value: null },
      { value: [] },
      null,
      [],
      false,
    );
    const yAxis = [result.options.yAxis].flat()[0];
    expect([1000, 1500].map((v) => yAxis.axisLabel.formatter(v))).toEqual(["1s", "1.5s"]);
  });
});

describe("formatAxisTickValue with a saved Decimals outside 0–100", () => {
  it.each([-1, -3, -4, -10, 101, 500])(
    "labels ticks with the axis step for decimals %d",
    (decimals) => {
      for (const [value, step] of [
        [0.5, 0.1],
        [20, 10],
        [0.0002, 0.0001],
      ]) {
        expect(() => formatAxisTickValue(value, "default", "", decimals, step)).not.toThrow();
      }
    },
  );
});
