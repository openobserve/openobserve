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
import {
  incidentBriefQuery,
  incidentEventsQuery,
  incidentRecoveryChecksQuery,
} from "./incidents.queries";

vi.mock("./incidents", () => ({
  default: { getBrief: vi.fn(), getRecoveryChecks: vi.fn(), getEvents: vi.fn() },
}));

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

describe("incidentRecoveryChecksQuery", () => {
  it("sends the check ETag on the next poll and keeps the previous body on 304", async () => {
    const path = ["test-org", "incident-1"] as const;
    const body = { checks: [], due_at: 1_700_000_000_000_000 };
    const etag = '"checks-1"';
    const getChecks = vi.mocked(incidents.getRecoveryChecks);
    getChecks
      .mockResolvedValueOnce({ ...axiosReply(body), headers: { etag } })
      .mockResolvedValueOnce({ ...axiosReply(undefined), status: 304 });

    const observer = new QueryObserver(queryClient, incidentRecoveryChecksQuery(...path));
    try {
      const first = await observer.refetch();
      const second = await observer.refetch();
      expect(getChecks).toHaveBeenNthCalledWith(
        1,
        ...path,
        undefined,
        expect.objectContaining({ aborted: false }),
      );
      expect(getChecks).toHaveBeenLastCalledWith(
        ...path,
        etag,
        expect.objectContaining({ aborted: false }),
      );
      expect(first.data).toEqual(body);
      expect(second.data).toBe(first.data);
    } finally {
      observer.destroy();
    }
  });

  it("replaces a forbidden snapshot and retries without its ETag", async () => {
    const org = "test-org";
    const id = "denied-checks";
    const etag = '"readable"';
    const query = incidentRecoveryChecksQuery(org, id);
    const getChecks = vi.mocked(incidents.getRecoveryChecks);
    const body = { checks: [{ check_id: "check", last_value: 42 }], due_at: 1 };
    getChecks
      .mockResolvedValueOnce({ ...axiosReply(body), headers: { etag } })
      .mockRejectedValueOnce({ isAxiosError: true, response: { status: 403 } })
      .mockResolvedValueOnce(axiosReply(body));

    const observer = new QueryObserver(queryClient, query);
    try {
      expect((await observer.refetch()).data).toEqual(body);
      expect((await observer.refetch()).data).toEqual({
        accessDenied: true,
        checks: [],
        due_at: null,
      });
      expect(queryClient.getQueryData(query.queryKey)).toEqual({
        body: { accessDenied: true, checks: [], due_at: null },
      });
      expect((await observer.refetch()).data).toEqual(body);
      expect(getChecks).toHaveBeenLastCalledWith(
        org,
        id,
        undefined,
        expect.objectContaining({ aborted: false }),
      );
    } finally {
      observer.destroy();
    }
  });
});

describe("incidentEventsQuery", () => {
  it("replaces a cached incremental timeline when move history returns a full response", async () => {
    const getEvents = vi.mocked(incidents.getEvents);
    const prior = { timestamp: 1, seq: 3, type: "Alert", data: { alert_id: "moved" } };
    const merged = {
      timestamp: 2,
      seq: 4,
      type: "Merged",
      data: { source: "from", target: "into", actor: "lead", transition_id: "move" },
    };
    getEvents
      .mockResolvedValueOnce(axiosReply({ events: [prior], seq: 3 }))
      .mockResolvedValueOnce(axiosReply({ events: [merged], seq: 4, delta: false }))
      .mockResolvedValueOnce(axiosReply({ events: [merged], seq: 4, delta: false }));
    const observer = new QueryObserver(queryClient, incidentEventsQuery("org", "from", true));
    try {
      expect((await observer.refetch()).data).toEqual([prior]);
      expect((await observer.refetch()).data).toEqual([merged]);
      expect((await observer.refetch()).data).toEqual([merged]);
      expect(getEvents).toHaveBeenLastCalledWith("org", "from", 4, 4, expect.any(AbortSignal));
    } finally {
      observer.destroy();
    }
  });
});
