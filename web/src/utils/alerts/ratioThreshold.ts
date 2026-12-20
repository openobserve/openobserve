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

/** The lowest and highest value a preview drew, and whether any had a fraction. */
export interface ValueRange {
  min: number;
  max: number;
  fractional: boolean;
  /** Some windows drew no point, so what their checks read is not in the range. */
  gaps?: boolean;
}

/** The range a chart covers and the window each of its points stands for, in true milliseconds. */
export interface ChartWindows {
  startMs: number;
  endMs: number;
  bucketMs: number;
  /** A drawn x value as a true time. */
  toMs: (drawn: unknown) => number | null;
}

// A utilisation ratio can pass 1 (a pod over its limit), so up to 2 still reads as a ratio.
const RATIO_CEILING = 2;

const numberOf = (point: unknown): number => {
  const value = Array.isArray(point) ? point[1] : point;
  return value === null || value === undefined || value === "" ? NaN : Number(value);
};

/**
 * The range across every numeric `[time, value]` point of the drawn series; null when none is a number.
 * With `windows`, a point whose window the chart covers only in part is left out.
 */
export function seriesValueRange(
  series: ReadonlyArray<{ data?: unknown }>,
  windows?: ChartWindows,
): ValueRange | null {
  const starts: number[] = [];
  const whole = (point: unknown): boolean => {
    const at = windows && Array.isArray(point) ? windows.toMs(point[0]) : null;
    if (!windows || at === null) return true;
    if (at < windows.startMs || at + windows.bucketMs > windows.endMs) return false;
    starts.push(at);
    return true;
  };
  const perSeries = series.map(({ data }) =>
    (Array.isArray(data) ? data : [])
      .filter((point) => Number.isFinite(numberOf(point)) && whole(point))
      .map(numberOf),
  );
  const numbers = perSeries.flat();
  if (!numbers.length) return null;
  const first = starts[0];
  const expected =
    windows && first !== undefined
      ? Math.floor((first - windows.startMs) / windows.bucketMs) +
        Math.floor((windows.endMs - first) / windows.bucketMs)
      : 0;
  // A reduce, not Math.min(...): a 500-series preview passes the engine's argument limit.
  return {
    min: numbers.reduce((a, b) => Math.min(a, b)),
    max: numbers.reduce((a, b) => Math.max(a, b)),
    fractional: numbers.some((value) => !Number.isInteger(value)),
    ...(perSeries.some((values) => values.length < expected) ? { gaps: true } : {}),
  };
}

/**
 * The ratio a typed threshold means when it reads as a percent (2 to 100) but the values are a
 * 0-1 ratio, by their declared unit or by what the preview drew; null when nothing suggests one.
 */
export function ratioThresholdFix(input: {
  value: unknown;
  declaredRatio: boolean;
  range: ValueRange | null;
}): number | null {
  const typed = input.value === "" || input.value === null ? NaN : Number(input.value);
  if (!Number.isFinite(typed) || typed <= RATIO_CEILING || typed > 100) return null;
  const { range } = input;
  if (range) {
    if (range.min < 0 || range.max > RATIO_CEILING || !range.fractional) return null;
  } else if (!input.declaredRatio) {
    return null;
  }
  return Math.round(typed * 100) / 10000;
}
