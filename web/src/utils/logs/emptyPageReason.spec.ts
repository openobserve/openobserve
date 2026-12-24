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
import { emptyPageReason } from "@/utils/logs/emptyPageReason";

describe("emptyPageReason", () => {
  it("tells a page the VRL emptied from one past the last row and from a search without rows", () => {
    const reason = (currentPage: number, total: number, query_fn?: string, counting = false) =>
      emptyPageReason({
        loading: false,
        loadingHistogram: counting,
        meta: { resultGrid: { rowsPerPage: 50 } },
        data: {
          queryResults: { hits: [], total },
          customDownloadQueryObj: { query: { query_fn } },
          resultGrid: { currentPage },
        },
      });

    expect(reason(1, 0, "LmEgPSAx", true)).toBe("counting");
    expect(reason(1, 180, "LmEgPSAx")).toBe("dropped");
    expect(reason(1, 0, "LmEgPSAx")).toBeNull();
    expect(reason(1, 0)).toBeNull();
    expect(reason(3, 100, "LmEgPSAx")).toBe("end");
    expect(reason(3, 100)).toBe("end");
  });
});
