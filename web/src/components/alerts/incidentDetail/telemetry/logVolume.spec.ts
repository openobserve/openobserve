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
import {
  alertOrder,
  levelField,
  linesWithin,
  snapRange,
  volumeBars,
  volumeMarks,
  volumeSql,
  volumeStep,
} from "./logVolume";
import { fromChartTime, seriesSlot, toChartTime, volumeChart } from "./logVolumeChart";

const MIN = 60_000_000;
const START = Date.UTC(2026, 11, 9, 18, 0) * 1000;
const range = { startTime: START, endTime: START + 60 * MIN };
const step = volumeStep(range);
const firing = (alert_id: string, minute: number) => ({
  alert_id,
  fired_at: START + minute * MIN,
  labels: {},
});

describe("volumeStep", () => {
  it("keeps at most 60 bars", () => {
    expect(step).toMatchObject({ count: 1, unit: "minute" });
    expect(volumeStep({ startTime: 0, endTime: 24 * 60 * MIN })).toMatchObject({
      count: 30,
      unit: "minute",
    });
    expect(volumeStep({ startTime: 0, endTime: 3650 * 24 * 60 * MIN })).toMatchObject({
      count: 7,
      unit: "day",
    });
  });
});

describe("volumeSql", () => {
  const search = { stream: "app", where: `"service" = 'api'` };

  it("counts lines per bar, and errors only when the stream has a text level", () => {
    const plain = volumeSql(search, step, null, "_timestamp");
    expect(plain).toBe(
      `SELECT histogram(_timestamp, '1 minute') AS zo_key, COUNT(*) AS zo_cnt FROM "app" WHERE "service" = 'api' GROUP BY zo_key ORDER BY zo_key`,
    );
    expect(volumeSql(search, step, "level", "_timestamp")).toContain(`lower("level") IN ('error'`);
  });

  it("skips a numeric severity, whose scale is unknown", () => {
    expect(levelField([{ name: "severity", type: "Int64" }])).toBeNull();
    expect(
      levelField([
        { name: "severity", type: "Int64" },
        { name: "level", type: "Utf8View" },
      ]),
    ).toBe("level");
    expect(levelField(null)).toBeNull();
  });
});

describe("volumeBars", () => {
  it("adds the streams up and fills the bars without lines", () => {
    const bars = volumeBars(
      [
        [{ zo_key: "2026-12-09T18:01:00", zo_cnt: 5, zo_err: 2 }],
        [
          { zo_key: "2026-12-09T18:01:00Z", zo_cnt: 3 },
          { zo_key: "nonsense", zo_cnt: 9 },
        ],
      ],
      range,
      step,
    );
    expect(bars).toHaveLength(60);
    expect(bars[0]).toEqual({ at: START, lines: 0, errors: 0 });
    expect(bars[1]).toEqual({ at: START + MIN, lines: 8, errors: 2 });
    expect(linesWithin(bars, { startTime: START, endTime: START + MIN }, step)).toBe(0);
    expect(linesWithin(bars, { startTime: START + MIN, endTime: START + 2 * MIN }, step)).toBe(8);
  });

  it("has no bars when nothing came in", () => {
    expect(volumeBars([[], []], range, step)).toEqual([]);
  });
});

describe("firing marks", () => {
  it("draws firings of one alert that fall together as one mark with a count", () => {
    const firings = [firing("b", 10), firing("a", 5), firing("a", 5.2), firing("a", 90)];
    expect(volumeMarks(firings, range)).toEqual([
      { alertId: "a", at: START + 5 * MIN, count: 2 },
      { alertId: "b", at: START + 10 * MIN, count: 1 },
    ]);
    expect(alertOrder(firings)).toEqual(["a", "b"]);
  });
});

describe("snapRange", () => {
  const bars = volumeBars([[{ zo_key: "2026-12-09T18:00:00", zo_cnt: 1 }]], range, step);

  it("widens a drag in either direction to whole bars", () => {
    const picked = { startTime: START + 2 * MIN, endTime: START + 5 * MIN };
    expect(snapRange(START + 2.4 * MIN, START + 4.1 * MIN, bars, range, step)).toEqual(picked);
    expect(snapRange(START + 4.1 * MIN, START + 2.4 * MIN, bars, range, step)).toEqual(picked);
  });

  it("is no choice when it covers the whole chart or lies outside it", () => {
    expect(snapRange(START - MIN, START + 90 * MIN, bars, range, step)).toBeNull();
    expect(snapRange(START + 90 * MIN, START + 95 * MIN, bars, range, step)).toBeNull();
    expect(snapRange(Number.NaN, START, bars, range, step)).toBeNull();
    expect(snapRange(START, START + MIN, [], range, step)).toBeNull();
  });
});

describe("volumeChart", () => {
  const bars = volumeBars([[{ zo_key: "2026-12-09T18:01:00", zo_cnt: 8, zo_err: 2 }]], range, step);
  const options = (over = {}) =>
    volumeChart({
      bars,
      width: MIN,
      marks: [{ alertId: "a", at: START + 5 * MIN, count: 1 }],
      alerts: ["a"],
      range,
      selection: null,
      hovered: null,
      showErrors: true,
      zone: "Asia/Kolkata",
      words: {
        lines: "Lines",
        errors: "Errors",
        span: () => "18:01",
        firings: () => [{ text: "<b>CPU</b> fired", series: 1 }],
      },
      ...over,
    }) as any;

  it("stacks errors on the other lines, so a bar's height is all its lines", () => {
    const { series } = options();
    expect(series[0].data[1][1] + series[1].data[1][1]).toBe(8);
    expect(options({ showErrors: false }).series).toHaveLength(1);
  });

  it("keeps the picked range and the hovered line's bar marked", () => {
    expect(options().series[0].markArea.data).toHaveLength(0);
    const selection = { startTime: START, endTime: START + 3 * MIN };
    const { data } = options({ selection, hovered: START + 1.5 * MIN }).series[0].markArea;
    expect(data).toHaveLength(2);
    expect(fromChartTime(data[0][1].xAxis, "Asia/Kolkata")).toBe(selection.endTime);
  });

  it("marks each firing in its alert's colour, twelve colours round", () => {
    expect(options().series[0].markLine.data).toHaveLength(1);
    expect([seriesSlot(0), seriesSlot(11), seriesSlot(12), seriesSlot(-1)]).toEqual([1, 12, 1, 1]);
  });

  it("names the firings in the tooltip and escapes their names", () => {
    const html = options().tooltip.formatter([{ dataIndex: 1 }]);
    expect(html).toContain("Lines: 8");
    expect(html).toContain("Errors: 2");
    expect(html).toContain("&lt;b&gt;CPU");
    expect(options().tooltip.formatter([])).toBe("");
  });

  it("moves a moment to the zone's clock and back", () => {
    expect(fromChartTime(toChartTime(START, "America/New_York"), "America/New_York")).toBe(START);
  });
});
