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
  getCustomQueryColumnNames,
  isCustomQueryColumnMissing,
} from "@/utils/dashboard/customQueryColumns";

const columns = (...names: string[]) => names.map((name) => ({ name, type: "" }));

describe("getCustomQueryColumnNames", () => {
  it("returns the column names", () => {
    expect(getCustomQueryColumnNames(columns("family", "edits"))).toEqual(["family", "edits"]);
  });

  it("is empty when the columns are unknown", () => {
    expect(getCustomQueryColumnNames(undefined)).toEqual([]);
    expect(getCustomQueryColumnNames([])).toEqual([]);
  });

  it("adds a box plot's base alias for a complete summary set", () => {
    const summary = ["min", "q1", "median", "q3", "max", "count"].map((s) => `v_${s}`);
    expect(getCustomQueryColumnNames(columns("cat", ...summary), "boxplot")).toContain("v");
    expect(getCustomQueryColumnNames(columns("cat", ...summary), "table")).not.toContain("v");
  });
});

describe("isCustomQueryColumnMissing", () => {
  const names = ["family", "edits"];

  it("flags an alias the query does not return", () => {
    expect(isCustomQueryColumnMissing({ alias: "x_axis_1" }, names)).toBe(true);
  });

  it("accepts an alias the query returns", () => {
    expect(isCustomQueryColumnMissing({ alias: "edits" }, names)).toBe(false);
  });

  it("never flags when the columns are unknown, for VRL fields, or without an alias", () => {
    expect(isCustomQueryColumnMissing({ alias: "x_axis_1" }, [])).toBe(false);
    expect(isCustomQueryColumnMissing({ alias: "vrl", isDerived: true }, names)).toBe(false);
    expect(isCustomQueryColumnMissing({}, names)).toBe(false);
    expect(isCustomQueryColumnMissing(null, names)).toBe(false);
  });
});
