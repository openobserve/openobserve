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
import { compareBreakdownCategories } from "./breakdownOrder";

describe("compareBreakdownCategories", () => {
  it("stacks severities least severe first, case-insensitively, unknown values last", () => {
    expect(
      ["fatal", "zeta", "INFO", "debug", "Error", "alpha"].sort(compareBreakdownCategories),
    ).toEqual(["debug", "INFO", "Error", "fatal", "alpha", "zeta"]);
  });

  it("ranks Object.prototype member names as unknown values, never NaN", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(compareBreakdownCategories(name, "error")).toBeGreaterThan(0);
      expect(compareBreakdownCategories("info", name)).toBeLessThan(0);
      expect(Number.isNaN(compareBreakdownCategories(name, "zzz"))).toBe(false);
    }
    expect(["constructor", "error", "__proto__", "info"].sort(compareBreakdownCategories)).toEqual([
      "info",
      "error",
      "__proto__",
      "constructor",
    ]);
  });
});
