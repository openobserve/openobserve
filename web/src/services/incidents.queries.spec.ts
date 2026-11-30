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

import { describe, expect, it, vi } from "vitest";
import { QueryObserver } from "@tanstack/query-core";
import { queryClient } from "@/composables/query/queryClient";
import { axiosReply } from "@/test/unit/helpers/mockService";
import incidents from "./incidents";
import { incidentBriefQuery } from "./incidents.queries";

vi.mock("./incidents", () => ({ default: { getBrief: vi.fn() } }));

describe("incidentBriefQuery", () => {
  it("reuses the cached brief when its ETag returns a 304", async () => {
    const body = { computed_at: 1_700_000_000_000_000, changes: [] };
    const etag = '"1700000000000000"';
    const getBrief = vi.mocked(incidents.getBrief);
    getBrief
      .mockResolvedValueOnce({ ...axiosReply(body), headers: { etag } })
      .mockResolvedValueOnce({ ...axiosReply(undefined), status: 304 });

    const observer = new QueryObserver(queryClient, incidentBriefQuery("test-org", "incident-1"));
    const first = await observer.refetch();
    const second = await observer.refetch();

    expect(getBrief).toHaveBeenCalledTimes(2);
    expect(getBrief).toHaveBeenLastCalledWith(
      "test-org",
      "incident-1",
      etag,
      expect.objectContaining({ aborted: false }),
    );
    expect(first.data).toEqual(body);
    expect(second.isSuccess).toBe(true);
    expect(second.data).toBe(first.data);
    observer.destroy();
  });
});
