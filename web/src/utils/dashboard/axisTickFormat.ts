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

import { clampDecimals, formatUnitValue, getUnitValue } from "./convertDataIntoUnitValue";

const AXIS_TICK_EXTRA_DECIMALS = 3;
// toFixed and Intl.NumberFormat reject more than 100 fraction digits, and Decimals allows up to 100.
const MAX_FRACTION_DIGITS = 100;
// Rounding that moves a tick by less than this share of its value reads as the same tick, so main's label stays.
const AXIS_TICK_RELATIVE_TOLERANCE = 0.005;
// Three significant digits always land within the tolerance above.
const MAX_SIGNIFICANT_DIGITS = 3;
// Main's reference precision; below half a unit in that place a tick reads as 0.
const REFERENCE_EXTRA_DECIMALS = 4;
// A value this far below the axis step is float noise (0.1 + 0.2 - 0.3), drawn on the zero line.
const NOISE_SHARE_OF_STEP = 1e-9;
// Values this many steps out are not ticks of the axis, so a mispredicted step leaves their notation alone.
const MAX_STEPS_FROM_ZERO = 1000;
// Only this named allowlist falls back to significant digits, and only with the axis step; else main's label stays.
const SIGNIFICANT_DIGIT_UNITS = new Set<unknown>([
  undefined,
  null,
  "",
  "default",
  "numbers",
  "custom",
]);

const isCloseEnough = (rounded: number, target: number) =>
  Math.abs(rounded - target) <= Math.abs(target) * AXIS_TICK_RELATIVE_TOLERANCE;

const fewestSignificantDigits = (value: number): number => {
  for (let digits = 1; digits < MAX_SIGNIFICANT_DIGITS; digits++) {
    if (isCloseEnough(Number(value.toPrecision(digits)), value)) return digits;
  }
  return MAX_SIGNIFICANT_DIGITS;
};

const significantDigits = (value: number, exponent: boolean): string => {
  const digits = fewestSignificantDigits(value);
  const rounded = Number(value.toPrecision(digits));
  if (exponent) return rounded.toExponential();
  const places = digits - 1 - Math.floor(Math.log10(Math.abs(rounded)));
  return rounded.toFixed(Math.min(Math.max(places, 0), MAX_FRACTION_DIGITS));
};

/** Whether a value is float noise next to the axis step, so the axis draws it as zero. */
export const isAxisNoise = (value: number, step: number): boolean =>
  Math.abs(value) < step * NOISE_SHARE_OF_STEP;

/** Whether a unit's tiny ticks fall back to significant digits instead of keeping main's label. */
export const hasSignificantDigitFallback = (unit: unknown): boolean =>
  SIGNIFICANT_DIGIT_UNITS.has(unit);

/** A value-axis tick label: the configured decimals, raised only while rounding would visibly move the tick.
 * With the axis step, float noise reads as 0 and an allowlisted unit's tiny ticks take the step's notation. */
export const formatAxisTickValue = (
  value: any,
  unit: string,
  customUnit: string,
  decimals?: number | null,
  axisStep?: number | null,
) => {
  const configured = clampDecimals(decimals);
  const capped = configured + AXIS_TICK_EXTRA_DECIMALS;
  const step =
    typeof axisStep === "number" && axisStep > 0 && Number.isFinite(axisStep) ? axisStep : null;
  const tick = step !== null && isAxisNoise(Number(value), step) ? 0 : value;
  const numeric = Number(tick);
  const at = (places: number) =>
    getUnitValue(tick, unit, customUnit, Math.min(places, MAX_FRACTION_DIGITS));
  const significant =
    step !== null && hasSignificantDigitFallback(unit) && Number.isFinite(numeric) && numeric !== 0;
  // Every tick takes its step's notation, so one axis never mixes 2e-7 with 0.000001.
  const exponent =
    significant &&
    step !== null &&
    !isCloseEnough(Number(step.toFixed(Math.min(capped, MAX_FRACTION_DIGITS))), step);
  if (exponent && step !== null && Math.abs(numeric) < step * MAX_STEPS_FROM_ZERO) {
    return formatUnitValue({ ...at(capped), value: significantDigits(numeric, true) });
  }
  // Full precision, so an allowlisted tick far below the configured decimals is not mistaken for 0.
  const exact = at(significant ? MAX_FRACTION_DIGITS : capped + REFERENCE_EXTRA_DECIMALS);
  const target = Number(exact.value);
  for (let places = configured; places <= capped; places++) {
    const shown = at(places);
    const rounded = Number(shown.value);
    if (
      shown.unit !== exact.unit ||
      !Number.isFinite(rounded) ||
      !Number.isFinite(target) ||
      isCloseEnough(rounded, target)
    ) {
      return formatUnitValue(shown);
    }
  }
  const fallback = at(capped);
  if (!significant) return formatUnitValue(fallback);
  return formatUnitValue({ ...fallback, value: significantDigits(numeric, exponent) });
};

/** The fewest decimals, at most the extra ones, that keep a plain number within the tick tolerance; null if none do. */
export const fewestTickDecimals = (value: number): number | null => {
  for (let places = 0; places <= AXIS_TICK_EXTRA_DECIMALS; places++) {
    if (isCloseEnough(Number(value.toFixed(places)), value)) return places;
  }
  return null;
};
