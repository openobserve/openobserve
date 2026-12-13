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

import { type AdvisorSearch, useAdvisorSearch } from "./useAdvisorLiveSearch";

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
});
