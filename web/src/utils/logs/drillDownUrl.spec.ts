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
import { formatDrillDownCustom, parseDrillDownCustom, parseDrillDownPreset } from "./drillDownUrl";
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
  const custom = {
    sql: '"service" = \'api\' AND "code" >= 500',
    label: "service: api · é",
    stream: "app",
  };

  it("round-trips the predicate, label and stream", () => {
    expect(parseDrillDownCustom(formatDrillDownCustom(custom))).toEqual(custom);
  });

  it.each([
    ["not a string", 1],
    ["empty", ""],
    ["not base64 json", "%%%"],
    ["an array", b64EncodeUnicode("[]")],
    ["a blank predicate", b64EncodeUnicode(JSON.stringify({ ...custom, sql: " " }))],
    ["no stream", b64EncodeUnicode(JSON.stringify({ sql: "a = 1", label: "a" }))],
  ])("rejects %s", (_name, value) => {
    expect(parseDrillDownCustom(value)).toBeNull();
  });
});
