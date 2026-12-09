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
import { fillMissingValues } from "./sqlMissingValueFiller";

const HOUR_MS = 3_600_000;
const END_MS = Date.UTC(2026, 11, 8, 12, 0, 0);
const START_MS = END_MS - 24 * HOUR_MS;

const sql = (zone: string | null) =>
  `SELECT histogram(_timestamp, '1 hour'${zone === null ? "" : `, '${zone}'`}) AS x_axis_1, count(*) AS y_axis_1 FROM "logs" GROUP BY x_axis_1`;

const key = (ms: number) => new Date(ms).toISOString().slice(0, 19);

// The backend shifts each timestamp by the zone offset and bins it on the UTC-midnight grid.
const rowsFor = (offsetMs: number) => {
  const first = Math.floor((START_MS + offsetMs) / HOUR_MS) * HOUR_MS;
  const last = Math.floor((END_MS + offsetMs) / HOUR_MS) * HOUR_MS;
  const rows = [];
  for (let t = first; t <= last; t += HOUR_MS) rows.push({ x_axis_1: key(t), y_axis_1: 1 });
  return rows;
};

const fill = (
  zone: string | null,
  rows: { x_axis_1: string; y_axis_1: number }[],
  query = sql(zone),
) =>
  fillMissingValues(
    rows,
    { type: "line", queries: [{ customQuery: true, query: sql(zone) }] },
    [{ histogram_interval: 3600 }],
    { queries: [{ startTime: START_MS * 1000, endTime: END_MS * 1000, query }] },
    ["x_axis_1"],
    ["y_axis_1"],
    [],
    [],
    null,
    false,
  );

describe("fillMissingValues on a zoned histogram", () => {
  it.each([
    ["+05:30", 5.5 * HOUR_MS],
    ["America/New_York", -5 * HOUR_MS],
  ])("last 24h in %s, 1 hour: keeps every bucket, the newest included", (zone, offsetMs) => {
    const rows = rowsFor(offsetMs);
    const filled = fill(zone, rows);
    expect(filled.map((r: { x_axis_1: string }) => r.x_axis_1)).toEqual(
      rows.map((r) => r.x_axis_1),
    );
    expect(filled.every((r: { y_axis_1: number | null }) => r.y_axis_1 === 1)).toBe(true);
  });

  it("reads the zone from the executed SQL when a variable names it", () => {
    const rows = rowsFor(5.5 * HOUR_MS);
    const filled = fill("$tz", rows, sql("Asia/Kolkata"));
    expect(filled.at(-1)?.x_axis_1).toBe(rows.at(-1)?.x_axis_1);
    expect(filled).toHaveLength(rows.length);
  });

  it("keeps the UTC grid when the zoned histogram is only commented out", () => {
    const rows = rowsFor(0);
    const commented = `SELECT /* histogram(_timestamp, '1 hour', '+05:30') AS x_axis_1, */ ${sql(null).slice(7)}`;
    const filled = fill(null, rows, commented);
    expect(filled.map((r: { x_axis_1: string }) => r.x_axis_1)).toEqual(
      rows.map((r) => r.x_axis_1),
    );
  });

  it("keeps the UTC grid for a histogram without a zone", () => {
    const rows = rowsFor(0).filter((_, i) => i % 2 === 0);
    const filled = fill(null, rows);
    expect(filled.map((r: { x_axis_1: string }) => r.x_axis_1)).toEqual(
      rowsFor(0).map((r) => r.x_axis_1),
    );
    expect(filled.filter((r: { y_axis_1: number | null }) => r.y_axis_1 === null)).toHaveLength(12);
  });
});
