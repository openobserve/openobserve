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
import {
  formatDrillDownBaseline,
  formatDrillDownCustom,
  parseDrillDownBaseline,
  parseDrillDownCustom,
  parseDrillDownPreset,
} from "./drillDownUrl";
import { b64EncodeUnicode } from "@/utils/formatters";

describe("parseDrillDownPreset", () => {
  it.each(["errors", "filter", "recent", "slow"])("accepts %s", (preset) => {
    expect(parseDrillDownPreset(preset)).toBe(preset);
  });

  it.each(["bogus", "", undefined, null, 1, ["recent"]])("rejects %j", (value) => {
    expect(parseDrillDownPreset(value)).toBeNull();
  });
});

describe("drilldown_custom", () => {
  const custom = { field: "service", value: "a'pi · é", stream: "app" };
  const encode = (value: unknown) => b64EncodeUnicode(JSON.stringify(value));

  it("round-trips the picked field, value and stream, and carries no SQL", () => {
    const written = formatDrillDownCustom(custom);
    expect(parseDrillDownCustom(written)).toEqual(custom);
    expect(
      JSON.parse(atob(written.replace(/-/g, "+").replace(/_/g, "/").replace(/\./g, "="))),
    ).not.toHaveProperty("sql");
  });

  it("keeps an empty value, which stands for a missing one", () => {
    expect(parseDrillDownCustom(formatDrillDownCustom({ ...custom, value: "" }))).toEqual({
      ...custom,
      value: "",
    });
  });

  it.each([
    ["not a string", 1],
    ["empty", ""],
    ["not base64 json", "%%%"],
    ["an array", encode([])],
    ["a raw SQL pick from an older build", encode({ sql: "a = 1", label: "a", stream: "app" })],
    ["another kind", encode({ ...custom, kind: "sql" })],
    ["no field", encode({ kind: "value", value: "x", stream: "app" })],
    ["no stream", encode({ kind: "value", field: "a", value: "x" })],
  ])("rejects %s", (_name, value) => {
    expect(parseDrillDownCustom(value)).toBeNull();
  });
});

describe("drilldown_baseline", () => {
  it.each([
    ["before", "before"],
    ["rest", "rest"],
    [undefined, "rest"],
    ["bogus", "rest"],
  ])("reads %s as %s", (value, mode) => {
    expect(parseDrillDownBaseline(value)).toBe(mode);
  });
});

describe("formatDrillDownBaseline", () => {
  const window = { start: 1000, end: 2000 };

  it("writes before only for a selected window", () => {
    expect(formatDrillDownBaseline("before", window)).toBe("before");
    expect(formatDrillDownBaseline("before", null)).toBeNull();
    expect(formatDrillDownBaseline("rest", window)).toBeNull();
  });
});
