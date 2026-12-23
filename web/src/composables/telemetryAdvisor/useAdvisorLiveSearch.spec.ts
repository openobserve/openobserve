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
import { effectScope } from "vue";

const fetchStream = vi.fn();
const cancelStream = vi.fn();

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: fetchStream,
    cancelStreamQueryBasedOnRequestId: cancelStream,
  }),
}));

import { READ_CAP } from "@/components/telemetry_advisor/advisorFormat";
import {
  type AdvisorSearch,
  traceVolumeSearch,
  useAdvisorLiveSearch,
  useAdvisorSearch,
  valuesSearch,
} from "./useAdvisorLiveSearch";

const search: AdvisorSearch = { streamType: "logs", sql: "SELECT 1", startTime: 0, endTime: 1 };

describe("useAdvisorSearch", () => {
  it("a cancelled count is idle, and a second run reaches done", () => {
    const scope = effectScope();
    const count = scope.run(() => useAdvisorSearch(() => "default"))!;

    count.run(search);
    expect(count.state.value).toBe("running");
    count.cancel();
    expect(cancelStream).toHaveBeenCalledTimes(1);
    expect(count.state.value).toBe("idle");

    count.run(search);
    const handlers = fetchStream.mock.calls[1][1];
    handlers.complete({}, { partial: false });
    expect(fetchStream).toHaveBeenCalledTimes(2);
    expect(count.state.value).toBe("done");
    scope.stop();
  });

  const page = (hits: unknown[]) => ({
    type: "search_response_hits",
    content: { results: { hits } },
  });
  const start = (request: AdvisorSearch) => {
    const scope = effectScope();
    const state = scope.run(() => useAdvisorSearch(() => "default"))!;
    fetchStream.mockClear();
    state.run(request);
    const [params, handlers] = fetchStream.mock.calls[0];
    return { state, params, handlers, scope };
  };

  it("appends plain row pages, cuts them to the size and does not call that partial", () => {
    const { state, params, handlers, scope } = start({ ...search, rows: 3 });
    expect(params.queryReq.query.size).toBe(3);

    handlers.data({}, page([{ n: 1 }, { n: 2 }]));
    handlers.data({}, page([{ n: 3 }, { n: 4 }]));
    handlers.complete({}, { partial: false });

    expect(state.hits.value).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(state.partial.value).toBe(false);
    expect(state.state.value).toBe("done");
    scope.stop();
  });

  it("keeps an aggregate search as it was: each page replaces the last at the read cap", () => {
    const { state, params, handlers, scope } = start(search);
    expect(params.queryReq.query.size).toBe(READ_CAP);

    handlers.data({}, page([{ n: 1 }]));
    handlers.data({}, page([{ n: 1 }, { n: 2 }]));
    expect(state.hits.value).toEqual([{ n: 1 }, { n: 2 }]);
    expect(state.partial.value).toBe(false);

    handlers.data({}, page(Array.from({ length: READ_CAP }, (_, n) => ({ n }))));
    expect(state.partial.value).toBe(true);
    scope.stop();
  });

  it("looks back 7 days for values and 1 day for every other live search", () => {
    const DAY = 86_400_000_000;
    const window = (live: Parameters<ReturnType<typeof useAdvisorLiveSearch>["run"]>[0]) => {
      const scope = effectScope();
      const state = scope.run(() => useAdvisorLiveSearch(() => "default"))!;
      fetchStream.mockClear();
      state.run(live);
      const { start_time, end_time } = fetchStream.mock.calls[0][0].queryReq.query;
      scope.stop();
      return Math.round((end_time - start_time) / DAY);
    };
    expect(window(valuesSearch("app", "event"))).toBe(7);
    expect(window(traceVolumeSearch("app"))).toBe(1);
  });
});
