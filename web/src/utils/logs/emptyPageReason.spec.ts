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
import { emptyPageReason, searchFoundRows } from "@/utils/logs/emptyPageReason";

describe("emptyPageReason", () => {
  it("tells a page the VRL emptied from one past the last row and from a search without rows", () => {
    const search = (
      currentPage: number,
      fetched_rows: number,
      null_rows = 0,
      showPagination = true,
    ) => ({
      loading: false,
      meta: { runCancelled: { logs: false }, resultGrid: { showPagination } },
      data: {
        queryResults: { hits: [], fetched_rows, null_rows },
        resultGrid: { currentPage },
      },
    });
    const reason = (...page: Parameters<typeof search>) => emptyPageReason(search(...page));

    expect(reason(1, 20)).toBe("dropped");
    expect(reason(1, 20, 5, false)).toBe("dropped");
    expect(reason(1, 20, 20)).toBe("empty");
    expect(reason(1, 0)).toBeNull();
    expect(reason(3, 0)).toBe("empty");
    // An avg over no rows.
    expect(reason(1, 1, 1, false)).toBeNull();

    const cancelled = search(2, 20);
    cancelled.meta.runCancelled.logs = true;
    expect(emptyPageReason(cancelled)).toBe("cancelled");

    expect(searchFoundRows(search(1, 20))).toBe(true);
    expect(searchFoundRows(search(1, 0))).toBe(false);
  });
});
