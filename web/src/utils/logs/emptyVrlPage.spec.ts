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
import { emptyVrlPage } from "@/utils/logs/emptyVrlPage";

describe("emptyVrlPage", () => {
  it("tells a page the VRL emptied from one still being counted", () => {
    const page = (counted: number, loadingHistogram: boolean, query_fn?: string) =>
      emptyVrlPage({
        loading: false,
        loadingHistogram,
        data: {
          queryResults: { hits: [], total: 0, rowCount: { value: counted, done: true } },
          customDownloadQueryObj: { query: { query_fn } },
        },
      });

    expect(page(0, true, "LmEgPSAx")).toBe("counting");
    expect(page(180, false, "LmEgPSAx")).toBe("dropped");
    expect(page(0, false, "LmEgPSAx")).toBeNull();
    expect(page(180, false)).toBeNull();
  });
});
