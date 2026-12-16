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

import { describe, it, expect, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import type * as Vuex from "vuex";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";

// Never settles: the card's queries are in flight until something cancels them.
const mockExecuteQuery = vi.fn(() => new Promise<unknown[]>(() => {}));
const mockCancelAll = vi.fn();
vi.mock("@/plugins/traces/composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery: mockExecuteQuery, cancelAll: mockCancelAll }),
}));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStream: vi.fn().mockResolvedValue({ schema: [] }) }),
}));
vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof Vuex>()),
  useStore: () => ({
    state: { timezone: "UTC", selectedOrganization: { identifier: "default" } },
  }),
}));

import ReleaseWatchCard from "./ReleaseWatchCard.vue";

const variant = (version: string, firstSeen: number) =>
  ({
    name: "omp",
    env: "production",
    version,
    source_stream: "s1",
    first_seen: firstSeen,
  }) as GenAiAgentListItem;

describe("ReleaseWatchCard", () => {
  it("cancels its in-flight queries when it unmounts", async () => {
    const wrapper = mount(ReleaseWatchCard, {
      props: {
        variants: [variant("1", 1_700_000_000_000_000), variant("2", 1_700_100_000_000_000)],
        stream: "s1",
      },
    });
    await flushPromises();
    expect(mockExecuteQuery).toHaveBeenCalled();
    expect(mockCancelAll).not.toHaveBeenCalled();

    wrapper.unmount();

    expect(mockCancelAll).toHaveBeenCalledTimes(1);
  });

  // Partitions stream each version's running totals; reading the first batch compared partial windows.
  it("takes each version window's last streamed batch", async () => {
    mockExecuteQuery.mockClear();
    mount(ReleaseWatchCard, {
      props: {
        variants: [variant("1", 1_700_000_000_000_000), variant("2", 1_700_100_000_000_000)],
        stream: "s1",
      },
    });
    await flushPromises();
    const calls = mockExecuteQuery.mock.calls as unknown[][];
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call[4]).toEqual({ replaceStreamingAggs: true });
  });
});
