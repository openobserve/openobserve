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
import { buildValueSelection } from "./drilldownValueSelection";

describe("buildValueSelection", () => {
  it("quotes the column and the value, and marks it as a value pick the legend recognises", () => {
    expect(buildValueSelection({ field: 'we"ird', value: "it's" }, "Utf8")).toEqual({
      kind: "value",
      field: 'we"ird',
      value: "it's",
      sql: `"we""ird" = 'it''s'`,
      label: `we"ird = it's`,
    });
  });

  it("treats an unknown type as text", () => {
    expect(buildValueSelection({ field: "level", value: "error" }).sql).toBe(`"level" = 'error'`);
  });

  it("matches a missing or empty text value", () => {
    const empty = buildValueSelection({ field: "level", value: "" }, "Utf8");
    expect(empty.sql).toBe(`("level" IS NULL OR "level" = '')`);
    expect(empty.label).toBe("level = (empty)");
  });

  it("never compares a typed column with an empty string", () => {
    expect(buildValueSelection({ field: "code", value: "" }, "Int64").sql).toBe(`"code" IS NULL`);
    expect(buildValueSelection({ field: "ok", value: "" }, "Boolean").sql).toBe(`"ok" IS NULL`);
  });

  it("writes numbers and booleans as literals of their type", () => {
    expect(buildValueSelection({ field: "code", value: "503" }, "Int64").sql).toBe(`"code" = 503`);
    expect(buildValueSelection({ field: "ratio", value: "0.5" }, "Float64").sql).toBe(
      `"ratio" = 0.5`,
    );
    expect(buildValueSelection({ field: "ok", value: "true" }, "Boolean").sql).toBe(`"ok" = true`);
  });

  it("keeps an integer past 2^53 exactly as picked", () => {
    expect(buildValueSelection({ field: "id", value: "9007199254740993" }, "Int64").sql).toBe(
      `"id" = 9007199254740993`,
    );
    expect(buildValueSelection({ field: "id", value: "-18446744073709551615" }, "Int64").sql).toBe(
      `"id" = -18446744073709551615`,
    );
  });

  it("quotes a value that does not parse as its column type", () => {
    expect(buildValueSelection({ field: "code", value: "1; DROP" }, "Int64").sql).toBe(
      `"code" = '1; DROP'`,
    );
  });

  it("builds the chip label with the caller's localised format", () => {
    const pick = buildValueSelection(
      { field: "level", value: "" },
      "Utf8",
      (f, v) => `${f} is ${v}`,
    );
    expect(pick.label).toBe("level is (empty)");
  });
});
