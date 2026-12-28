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
import { searchFailed } from "./searchComplete";

describe("searchFailed", () => {
  const hits = [{ total_requests: 10, error_count: 0 }];

  it("accepts a whole response, with or without empty error fields", () => {
    expect(searchFailed({ hits })).toBe(false);
    expect(searchFailed({ hits: [], is_partial: false })).toBe(false);
    expect(searchFailed({ hits, function_error: [], error: "" })).toBe(false);
  });

  it("rejects a partial response that still carries rows", () => {
    expect(searchFailed({ hits, is_partial: true })).toBe(true);
  });

  it("rejects a response carrying a function error as a string or a list", () => {
    expect(searchFailed({ hits, function_error: "Query duration is modified" })).toBe(true);
    expect(searchFailed({ hits, function_error: ["", "partial data"] })).toBe(true);
  });

  it("rejects a response carrying a query error", () => {
    expect(searchFailed({ hits, error: "Search stopped" })).toBe(true);
  });
});
