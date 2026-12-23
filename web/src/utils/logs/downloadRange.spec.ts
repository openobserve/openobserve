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
import { applyDownloadRange } from "@/utils/logs/downloadRange";

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1 }));

describe("applyDownloadRange", () => {
  it("keeps the rows the server already paged", () => {
    expect(applyDownloadRange(rows(50), 4, 50, 4)).toEqual(rows(50));
  });

  it("cuts the range out of a result the SQL paged itself", () => {
    expect(applyDownloadRange(rows(5), 2, 2, 0)).toEqual([{ id: 3 }, { id: 4 }]);
    expect(applyDownloadRange(rows(2000), 0, 500, 0)).toHaveLength(500);
  });

  it("returns what is left when the range runs past the result", () => {
    expect(applyDownloadRange(rows(2000), 1899, 500, 0)).toHaveLength(101);
    expect(applyDownloadRange(rows(10), 49, 5, 0)).toEqual([]);
  });
});
