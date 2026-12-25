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
import type { QueryAnnotationMarker } from "@/ts/interfaces/dashboard";
import { dropCrowdedLineEnds, fadeCrowdedMarkers } from "./annotationCrowding";

const START = 1_700_000_000_000_000;
const HOUR = 3_600_000_000;
const range = { start: START, end: START + HOUR };
const WIDTH = 1000;

const marker = (position: number, end: number | null = null): QueryAnnotationMarker => ({
  start_time: START + position * HOUR,
  end_time: end === null ? null : START + end * HOUR,
  title: "m",
  text: "",
  source: { id: "s1", name: "Deploys", color: "#34d399" },
});
const spread = (count: number, from = 0, to = 1) =>
  Array.from({ length: count }, (_, index) => marker(from + ((to - from) * (index + 0.5)) / count));

describe("fadeCrowdedMarkers", () => {
  it("returns the same array when the markers leave the series readable", () => {
    const sparse = [...spread(40), marker(0.2, 0.3), marker(0.6, 0.7)];
    expect(fadeCrowdedMarkers(sparse, range, WIDTH)).toBe(sparse);
  });

  it("fades 500 lines so that together they cover about a quarter of the plot", () => {
    const faded = fadeCrowdedMarkers(spread(500), range, WIDTH);
    const covered = faded.reduce((sum, { opacity = 1 }) => sum + 1.5 * opacity, 0) / WIDTH;
    expect(faded.every(({ opacity }) => opacity !== undefined && opacity < 0.5)).toBe(true);
    expect(covered).toBeGreaterThan(0.2);
    expect(covered).toBeLessThan(0.35);
  });

  it("keeps a lone marker solid next to a burst, and does not touch the input", () => {
    const burst = spread(100, 0, 0.1);
    const lone = marker(0.8);
    const faded = fadeCrowdedMarkers([...burst, lone], range, WIDTH);
    expect(faded.at(-1)).toBe(lone);
    expect(faded[0].opacity).toBeLessThan(1);
    expect(burst[0]).not.toHaveProperty("opacity");
  });

  it("fades shaded regions piled over the same stretch", () => {
    const piled = Array.from({ length: 30 }, () => marker(0.1, 0.9));
    expect(fadeCrowdedMarkers(piled, range, WIDTH)[0].opacity).toBeLessThan(0.1);
    const single = [marker(0.1, 0.9), marker(0.95)];
    expect(fadeCrowdedMarkers(single, range, WIDTH)).toBe(single);
  });

  it("depends on the room: the same markers crowd a narrow panel only", () => {
    const markers = spread(80);
    expect(fadeCrowdedMarkers(markers, range, 1600)).toBe(markers);
    expect(fadeCrowdedMarkers(markers, range, 300)[0].opacity).toBeLessThan(1);
  });

  it("ignores markers outside the window and an unknown window or width", () => {
    const outside = spread(500, 2, 3);
    expect(fadeCrowdedMarkers(outside, range, WIDTH)).toBe(outside);
    const markers = spread(500);
    expect(fadeCrowdedMarkers(markers, { start: 0, end: 0 }, WIDTH)).toBe(markers);
    expect(fadeCrowdedMarkers(markers, { start: NaN, end: NaN }, WIDTH)).toBe(markers);
    expect(fadeCrowdedMarkers(markers, range, 0)).toBe(markers);
  });
});

describe("dropCrowdedLineEnds", () => {
  const line = (opacity?: number) => ({
    xAxis: 5,
    type: "xAxis",
    annotationDetails: { ...marker(0.5), ...(opacity ? { opacity } : {}) },
  });
  const converted = (data: unknown[]) => ({
    extras: { a: 1 },
    options: { grid: {}, series: [{ type: "line" }, { type: "line", markLine: { z: 10, data } }] },
  });

  it("spells out both ends of a faded line, without symbols, and keeps its details", () => {
    const [faded, solid] = [line(0.2), line()];
    const result = dropCrowdedLineEnds(converted([faded, solid]));
    const { z, data } = result.options.series[1].markLine as { z: number; data: any[] };
    expect(z).toBe(10);
    expect(data[0]).toEqual([
      {
        type: "xAxis",
        annotationDetails: faded.annotationDetails,
        coord: [5, -Infinity],
        symbolSize: 0,
      },
      { coord: [5, Infinity], symbolSize: 0 },
    ]);
    expect(data[1]).toBe(solid);
    expect(result.extras).toEqual({ a: 1 });
  });

  it("returns the same object when no line is faded, or there is no chart", () => {
    const plain = converted([line(), { yAxis: 3 }]);
    expect(dropCrowdedLineEnds(plain)).toBe(plain);
    const table = { rows: [] };
    expect(dropCrowdedLineEnds(table)).toBe(table);
    expect(dropCrowdedLineEnds(undefined)).toBeUndefined();
  });
});
