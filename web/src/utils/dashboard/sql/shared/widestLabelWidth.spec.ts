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

vi.mock("../../chartDimensionUtils", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // Wide capitals measure wider than narrow ones of the same count.
  calculateWidthText: (text: string) =>
    [...text].reduce((sum, ch) => sum + (/[EMWR]/.test(ch) ? 9 : 6), 0),
}));

import { largestLabel, widestLabelWidth } from "./contextBuilder";

describe("widestLabelWidth", () => {
  it("measures every label, so an equal-length but wider one sets the width", () => {
    expect(largestLabel(["UNSET", "OK", "ERROR"])).toBe("UNSET");
    expect(widestLabelWidth(["UNSET", "OK", "ERROR"])).toBe(9 * 4 + 6);
  });

  it("is zero for no labels", () => {
    expect(widestLabelWidth([])).toBe(0);
  });
});
