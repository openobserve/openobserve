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
  readServiceGraphFilterQuery,
  toHealthLevels,
  writeServiceGraphFilterQuery,
} from "./serviceGraphFilterQuery";

describe("serviceGraphFilterQuery", () => {
  it("reads valid filters and drops invalid ones", () => {
    expect(
      readServiceGraphFilterQuery({
        sgHealth: "warning,nope,healthy,warning",
        sgErrorsOnly: "true",
        sgSearch: ["  api ", "ignored"],
      }),
    ).toEqual({ health: ["healthy", "warning"], errorsOnly: true, search: "api" });
    expect(readServiceGraphFilterQuery({ sgErrorsOnly: "1", sgHealth: "" })).toEqual({
      health: [],
      errorsOnly: false,
      search: "",
    });
  });

  it("writes only active filters and keeps unrelated keys", () => {
    const base = { stream: "default", sgSearch: "old", sgHealth: "critical" };
    expect(
      writeServiceGraphFilterQuery(base, { health: [], errorsOnly: true, search: " db " }),
    ).toEqual({ stream: "default", sgErrorsOnly: "true", sgSearch: "db" });
    expect(
      writeServiceGraphFilterQuery(base, { health: [], errorsOnly: false, search: "" }),
    ).toEqual({ stream: "default" });
  });

  it("accepts only arrays of known health levels", () => {
    expect(toHealthLevels("critical")).toEqual([]);
    expect(toHealthLevels(["critical", 3, "degraded"])).toEqual(["degraded", "critical"]);
  });
});
