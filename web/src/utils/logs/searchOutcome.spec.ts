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
import { searchFoundRows, searchOutcome } from "@/utils/logs/searchOutcome";

describe("searchOutcome", () => {
  it.each([
    // [case, page, pager, response, outcome]
    ["before any search", 1, true, undefined, "none"],
    ["emptied hits, no response", 1, true, { hits: [] }, "none"],
    ["stream switch on page 2", 2, true, { hits: [] }, "none"],
    ["rows", 1, true, { hits: [{}], fetched_rows: 1 }, "rows"],
    ["rows of a later page", 2, true, { hits: [{}], fetched_rows: 1 }, "rows"],
    ["rows, no pager", 1, false, { hits: [{}], fetched_rows: 1 }, "rows"],
    ["no match", 1, true, { hits: [], fetched_rows: 0 }, "noMatch"],
    ["no match, no pager", 1, false, { hits: [], fetched_rows: 0 }, "noMatch"],
    ["avg over no rows", 1, false, { hits: [], fetched_rows: 1, null_rows: 1 }, "noMatch"],
    ["round(avg) over no rows", 1, true, { hits: [], fetched_rows: 1, null_rows: 1 }, "noMatch"],
    ["VRL dropped page 1", 1, true, { hits: [], fetched_rows: 20 }, "emptyPage"],
    ["VRL dropped page 2", 2, true, { hits: [], fetched_rows: 20 }, "emptyPage"],
    [
      "VRL dropped all, no pager",
      1,
      false,
      { hits: [], fetched_rows: 20, null_rows: 5 },
      "emptyPage",
    ],
    [
      "full page of all-NULL rows",
      1,
      true,
      { hits: [], fetched_rows: 20, null_rows: 20 },
      "emptyPage",
    ],
    ["past the last page", 3, true, { hits: [], fetched_rows: 0 }, "emptyPage"],
  ])("%s", (_case, currentPage, showPagination, queryResults, outcome) => {
    const searchObj = {
      meta: { resultGrid: { showPagination, rowsPerPage: 20 } },
      data: { queryResults, resultGrid: { currentPage } },
    };
    expect(searchOutcome(searchObj)).toBe(outcome);
    expect(searchFoundRows(searchObj)).toBe(outcome === "rows" || outcome === "emptyPage");
  });
});
