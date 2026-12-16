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

import { describe, it, expect } from "vitest";
import { guardFormula } from "./csvFormulaGuard";

describe("guardFormula", () => {
  it.each(["=SUM(1)", "+cmd", "-x", "@A1", "\tx", "\rx"])("prefixes a quote to %j", (val) => {
    expect(guardFormula(val)).toBe(`'${val}`);
  });

  it.each([
    [-5, "-5"],
    ["-5", "-5"],
    ["+1.5", "+1.5"],
    ["(null)", "(null)"],
    ["(empty)", "(empty)"],
    ["plain", "plain"],
  ])("leaves %j unchanged", (val, expected) => {
    expect(guardFormula(val)).toBe(expected);
  });

  it("guards an array cell whose text is a formula", () => {
    expect(guardFormula(['=HYPERLINK("http://x")'])).toBe(`'=HYPERLINK("http://x")`);
  });

  it.each([
    [{ a: 1 }, "[object Object]"],
    [[-5], "-5"],
    [true, "true"],
    [-5n, "-5"],
  ])("leaves the %s cell's text unchanged", (val, expected) => {
    expect(guardFormula(val)).toBe(expected);
  });

  it("guards a blank cell that starts with a tab", () => {
    expect(guardFormula("\t")).toBe("'\t");
  });
});
