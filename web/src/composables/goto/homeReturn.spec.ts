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
  armHomeReturn,
  decodeHomeReturn,
  encodeHomeReturn,
  homeReturnFor,
  type HomeReturnState,
} from "./homeReturn";

describe("homeReturn", () => {
  it.each<HomeReturnState>([
    {},
    { row: "service:checkout-api" },
    { row: "incident:01J", period: "1h", focus: "ask" },
    { row: "alert:a/b c", from: 1_700_000_000_000_000, to: 1_700_000_360_000_000 },
    { focus: "ask" },
  ])("round-trips %j", (state) => {
    expect(decodeHomeReturn(encodeHomeReturn(state))).toEqual(state);
  });

  it.each([
    ["a non-string", 3],
    ["an array", ["row=service:a"]],
    ["null", null],
    ["an unknown row kind", "row=user:a"],
    ["a row without an id", "row=service:"],
    ["a bad period", "period=soon"],
    ["period with from/to", "period=1h&from=1&to=2"],
    ["from without to", "from=1"],
    ["a non-numeric to", "from=1&to=x"],
    ["a reversed range", "from=5&to=2"],
    ["another focus", "focus=chat"],
  ])("decodes %s to null", (_label, value) => {
    expect(decodeHomeReturn(value)).toBeNull();
  });

  it("arms per sid and reads back a copy", () => {
    armHomeReturn("sid-a", { row: "service:a", period: "1h" });
    armHomeReturn("sid-b", { row: "incident:b" });
    expect(homeReturnFor("sid-a")).toEqual({ row: "service:a", period: "1h" });
    expect(homeReturnFor("sid-b")).toEqual({ row: "incident:b" });
    expect(homeReturnFor("sid-c")).toBeNull();
    const copy = homeReturnFor("sid-a");
    if (copy) copy.row = "service:z";
    expect(homeReturnFor("sid-a")?.row).toBe("service:a");
  });
});
