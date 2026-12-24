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
import type { HostRow } from "./hostsModel";
import { TREND_POINTS, joinTrends, type RangeSeries } from "./hostsLoadTrend";

const MINUTE = 60;
const START = 1_700_000_040;
const START_US = START * 1_000_000;

const pod = (host_name: string, ownsSamples = true) => ({
  host_name,
  status: "ACTIVE" as const,
  lastSeenUs: null,
  startUs: null,
  ownsSamples,
});

const row = (over: Partial<HostRow> & Pick<HostRow, "rowKey">): HostRow =>
  ({ cores: 4, hostNames: [pod(over.rowKey)], ...over }) as HostRow;

const at = (host_name: string, points: Array<[number, number | string]>): RangeSeries => ({
  metric: { host_name },
  values: points.map(([minute, value]) => [START + minute * MINUTE, String(value)]),
});

const join = (rows: HostRow[], series: RangeSeries[], rawFleet = true) =>
  joinTrends(rows, series, { startUs: START_US, rawFleet });

describe("joinTrends", () => {
  it("places each value by its time and leaves missing minutes empty", () => {
    const trend = join(
      [row({ rowKey: "a" })],
      [
        at("a", [
          [0, 4],
          [2, 8],
          [14, 2],
        ]),
      ],
    ).get("a")!;
    expect(trend.points).toHaveLength(TREND_POINTS);
    expect(trend.points.slice(0, 4)).toEqual([1, null, 2, null]);
    expect(trend.points[14]).toBe(0.5);
    expect(trend).toMatchObject({
      latest: 0.5,
      peak: 2,
      peakUs: START_US + 2 * MINUTE * 1_000_000,
    });
  });

  it("merges series that arrive in several chunks, in any order", () => {
    const chunks = [at("a", [[14, 4]]), at("a", [[0, 8]])];
    const trend = join([row({ rowKey: "a" })], chunks).get("a")!;
    expect([trend.points[0], trend.points[14]]).toEqual([2, 1]);
  });

  it("uses the newest value there is when the last minutes are missing", () => {
    const trend = join(
      [row({ rowKey: "a" })],
      [
        at("a", [
          [3, 4],
          [9, 8],
        ]),
      ],
    ).get("a")!;
    expect(trend.latest).toBe(2);
    expect(trend.points[14]).toBeNull();
  });

  it("drops NaN and out-of-window samples", () => {
    const series = [
      at("a", [
        [-1, 9],
        [0, "NaN"],
        [1, 4],
        [15, 9],
      ]),
    ];
    const trend = join([row({ rowKey: "a" })], series).get("a")!;
    expect(trend.points.filter((p) => p != null)).toEqual([1]);
  });

  it("does not divide a fleet whose collectors already did", () => {
    expect(join([row({ rowKey: "a" })], [at("a", [[0, 0.8]])], false).get("a")).toMatchObject({
      latest: 0.8,
      perCore: false,
    });
  });

  it("gives no trend without a core count, or without any sample", () => {
    const rows = [row({ rowKey: "a", cores: null }), row({ rowKey: "b" })];
    expect(join(rows, [at("a", [[0, 1]])]).size).toBe(0);
  });

  it("fills a restart's minutes from the older pod, the chosen pod winning where both have one", () => {
    const merged = row({ rowKey: "uid", hostNames: [pod("new"), pod("old")] });
    const trend = join(
      [merged],
      [
        at("old", [
          [0, 4],
          [1, 4],
        ]),
        at("new", [
          [1, 8],
          [3, 8],
        ]),
      ],
    ).get("uid")!;
    expect(trend.points.slice(0, 4)).toEqual([1, 2, null, 2]);
  });

  it("leaves out a pod whose samples belong to another machine", () => {
    const dead = row({ rowKey: "uid", hostNames: [pod("shared", false)] });
    expect(join([dead], [at("shared", [[0, 4]])]).size).toBe(0);
  });
});
