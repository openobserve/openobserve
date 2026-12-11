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

import { describe, expect, it, vi } from "vitest";
import { convertPromQLData } from "./convertPromQLData";

vi.mock("./chartDimensionUtils", () => ({
  calculateOptimalFontSize: vi.fn(() => 14),
  calculateWidthText: vi.fn((text) => (text?.length || 0) * 8),
  calculateDynamicNameGap: vi.fn(() => 25),
  calculateRotatedLabelBottomSpace: vi.fn(() => 0),
  applyMeasuredYAxisLeftInset: vi.fn(),
}));

const seconds = (iso: string) => Date.parse(iso) / 1000;
const HOUR_MS = 3_600_000;
const DAY_STEP_META = [[{ step: 86_400 * 1e6 }]];
const SINGLE = { tooltip_mode: "single" };
const UTC_MIDNIGHTS = ["2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z"];

const matrix = (stamps: string[], job: string) => ({
  resultType: "matrix",
  result: [{ metric: { job }, values: stamps.map((s) => [seconds(s), "1"]) }],
});

const convertQueries = (results: any[], timezone: string, resultMetaData?: any, config: any = {}) =>
  convertPromQLData(
    { id: "p1", type: "line", config, queries: results.map(() => ({ config: {} })) },
    results,
    { state: { zoConfig: { max_dashboard_series: 100 }, timezone, theme: "light" } },
    { value: { offsetWidth: 500, offsetHeight: 300 } },
    null,
    [],
    null,
    resultMetaData,
    false,
    true,
  );

const convert = (stamps: string[], timezone: string, resultMetaData?: any, config: any = {}) =>
  convertQueries([matrix(stamps, "a")], timezone, resultMetaData, config);

const everyStep = (fromIso: string, count: number, stepMs: number) =>
  Array.from({ length: count }, (_, i) => new Date(Date.parse(fromIso) + i * stepMs).toISOString());

const tooltipHeader = (options: any, index: number) => {
  const point = options.series[0].data[index];
  const row = { data: point, value: point, seriesName: "a", marker: "", seriesIndex: 0 };
  return String(options.tooltip.formatter([row])).split(" <br/>")[0];
};

const chartMs = (options: any, index: number) =>
  new Date(options.series[0].data[index][0]).getTime();

const crosshairAt = (options: any, valueMs: number) =>
  options.tooltip.axisPointer.label.formatter({ axisDimension: "x", value: valueMs });

const crosshairLabel = (options: any, index: number) =>
  crosshairAt(options, chartMs(options, index));

describe("PromQL time tooltip and crosshair label follow the step", () => {
  it("shows only the date for a daily step on UTC midnights in the UTC view", async () => {
    const { options } = await convert(UTC_MIDNIGHTS, "UTC", DAY_STEP_META);
    expect(tooltipHeader(options, 1)).toBe("2026-12-02");
    expect(crosshairLabel(options, 1)).toBe("2026-12-02");
  });

  it.each(["Asia/Kolkata", "America/New_York"])(
    "shows only the UTC date for a daily step in %s, as for a SQL day bucket",
    async (timezone) => {
      const { options } = await convert(UTC_MIDNIGHTS, timezone, DAY_STEP_META);
      expect(tooltipHeader(options, 1)).toBe("2026-12-02");
      expect(crosshairLabel(options, 1)).toBe("2026-12-02");
    },
  );

  it("keeps the viewer's clock for an hourly step in Kolkata", async () => {
    const hours = ["2026-12-07T10:00:00Z", "2026-12-07T11:00:00Z", "2026-12-07T12:00:00Z"];
    const { options } = await convert(hours, "Asia/Kolkata", [[{ step: 3_600 * 1e6 }]]);
    expect(tooltipHeader(options, 1)).toBe("2026-12-07 16:30");
    expect(crosshairLabel(options, 1)).toBe("2026-12-07 16:30");
  });

  it.each([
    ["UTC", "date_time", "2026-12-02 00:00:00"],
    ["UTC", "time", "00:00:00"],
    ["Asia/Kolkata", "date", "2026-12-02"],
  ])(
    "in %s the panel's tooltip time format %s replaces the step's label",
    async (timezone, choice, expected) => {
      const config = { tooltip_time_format: choice };
      const { options } = await convert(UTC_MIDNIGHTS, timezone, DAY_STEP_META, config);
      expect(tooltipHeader(options, 1)).toBe(expected);
      expect(crosshairLabel(options, 1)).toBe(expected);
    },
  );

  // The backend aligns steps to the epoch, so a daily sample starts a UTC day, as a SQL day bucket does.
  it.each(["America/New_York", "Asia/Kolkata", "UTC"])(
    "Date only names a daily step by its own date in %s, not the evening before",
    async (timezone) => {
      const config = { tooltip_time_format: "date" };
      const { options } = await convert(UTC_MIDNIGHTS, timezone, DAY_STEP_META, config);
      expect(tooltipHeader(options, 1)).toBe("2026-12-02");
      expect(crosshairLabel(options, 1)).toBe("2026-12-02");
    },
  );

  it("names a lone sample of a one-day step by its date", async () => {
    const { options } = await convert(["2026-12-02T00:00:00Z"], "UTC", DAY_STEP_META);
    expect(tooltipHeader(options, 0)).toBe("2026-12-02");
    expect(crosshairLabel(options, 0)).toBe("2026-12-02");
  });

  it.each([
    ["left", -11 * HOUR_MS],
    ["right", 5 * HOUR_MS],
  ])("names the sample nearest a single-mode crosshair on its %s", async (_, offsetMs) => {
    const { options } = await convert(UTC_MIDNIGHTS, "UTC", DAY_STEP_META, SINGLE);
    expect(crosshairAt(options, chartMs(options, 1) + offsetMs)).toBe("2026-12-02");
  });

  it("keeps the exact time under a single-mode crosshair when the step is unknown", async () => {
    const { options } = await convert(UTC_MIDNIGHTS, "UTC", undefined, SINGLE);
    expect(crosshairAt(options, chartMs(options, 1) - 60_000)).toBe("2026-12-01 23:59:00");
  });

  // Samples are evenly spaced in real time, so after a DST change they sit an hour off the wall clock.
  it.each([
    ["a 2 hour step across the March change", everyStep("2026-03-07T05:00:00Z", 30, 2 * HOUR_MS)],
    ["a daily step across the November change", everyStep("2026-10-29T00:00:00Z", 6, 24 * HOUR_MS)],
  ])("names each sample under a single-mode crosshair in New York with %s", async (_, stamps) => {
    const stepUs = (Date.parse(stamps[1]) - Date.parse(stamps[0])) * 1000;
    const { options } = await convert(stamps, "America/New_York", [[{ step: stepUs }]], SINGLE);
    stamps.forEach((_, index) => {
      const header = tooltipHeader(options, index);
      expect(crosshairAt(options, chartMs(options, index))).toBe(header);
      expect(crosshairAt(options, chartMs(options, index) - 60_000)).toBe(header);
    });
  });

  it.each([
    ["UTC", "2026-12-02 11:00:00"],
    ["America/New_York", "2026-12-02 06:00:00"],
    ["Asia/Kolkata", "2026-12-02 16:30:00"],
  ])(
    "keeps the exact time under a single-mode crosshair over daily and hourly queries in %s",
    async (timezone, exactTime) => {
      const hours = everyStep("2026-12-02T10:00:00Z", 3, HOUR_MS);
      const { options } = await convertQueries(
        [matrix(UTC_MIDNIGHTS, "daily"), matrix(hours, "hourly")],
        timezone,
        [[{ step: 86_400 * 1e6 }], [{ step: 3_600 * 1e6 }]],
        SINGLE,
      );
      const hourly = options.series.find((series: any) => series.name?.includes("hourly"));
      const sample = hourly.data.filter((point: any) => point?.[1] != null)[1];
      expect(crosshairAt(options, new Date(sample[0]).getTime())).toBe(exactTime);
    },
  );

  it("names the nearest sample under a single-mode crosshair when every query shares the step", async () => {
    const hours = everyStep("2026-12-02T10:00:00Z", 3, HOUR_MS);
    const { options } = await convertQueries(
      [matrix(hours, "a"), matrix(hours, "b")],
      "UTC",
      [[{ step: 3_600 * 1e6 }], [{ step: 3_600 * 1e6 }]],
      SINGLE,
    );
    expect(crosshairAt(options, chartMs(options, 1) - 60_000)).toBe("2026-12-02 11:00");
  });

  it("drops the seconds from an hourly step", async () => {
    const { options } = await convert(
      ["2026-12-07T10:00:00Z", "2026-12-07T11:00:00Z", "2026-12-07T12:00:00Z"],
      "UTC",
    );
    expect(tooltipHeader(options, 1)).toBe("2026-12-07 11:00");
    expect(crosshairLabel(options, 1)).toBe("2026-12-07 11:00");
  });

  it("keeps the full time for a 15 second step", async () => {
    const { options } = await convert(
      ["2026-12-07T10:00:00Z", "2026-12-07T10:00:15Z", "2026-12-07T10:00:30Z"],
      "UTC",
    );
    expect(tooltipHeader(options, 1)).toBe("2026-12-07 10:00:15");
    expect(crosshairLabel(options, 1)).toBe("2026-12-07 10:00:15");
  });
});
