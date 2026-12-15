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

// openobserve#9945: a joined stream of another type is read with its own type, not the panel's.

import { describe, it, expect, vi, beforeEach } from "vitest";

const mockGetStream = vi.hoisted(() => vi.fn());
const fetchFieldValues = vi.hoisted(() => vi.fn());

vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStream: mockGetStream }),
}));
vi.mock("./useValuesWebSocket", () => ({
  default: () => ({ fetchFieldValues, cancelTraceId: vi.fn() }),
}));

const mockStore = vi.hoisted(() => ({
  state: {
    selectedOrganization: { identifier: "myorg" },
    zoConfig: { timestamp_column: "_timestamp" },
  },
}));
vi.mock("vuex", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vuex")>();
  return { ...actual, useStore: vi.fn(() => mockStore) };
});

import useDashboardPanelData from "./useDashboardPanel";

const join = (stream: string, streamAlias: string, streamType?: string) => ({
  stream,
  streamAlias,
  joinType: "left",
  conditions: [],
  ...(streamType ? { streamType } : {}),
});

// Unique key per test: useDashboardPanelData is a singleton per key.
let keyN = 0;
const joinedPanel = () => {
  const p = useDashboardPanelData(`join-stream-types-${++keyN}`, ((k: string) => k) as any);
  const q = p.dashboardPanelData.data.queries[p.dashboardPanelData.layout.currentQueryIndex];
  q.fields.stream = "app_logs";
  q.fields.stream_type = "logs";
  q.customQuery = false;
  q.joins = [join("cpu", "stream_0", "metrics"), join("more_logs", "stream_1")];
  p.dashboardPanelData.meta.dateTime = {
    start_time: new Date(1_000_000),
    end_time: new Date(2_000_000),
  };
  return p;
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetStream.mockImplementation(async (name: string) => ({ name, schema: [] }));
});

describe("joined streams of another stream type", () => {
  it("loads each joined stream's fields with its own type", async () => {
    const p = joinedPanel();

    await p.updateGroupedFields();

    expect(mockGetStream).toHaveBeenCalledWith("app_logs", "logs", true);
    expect(mockGetStream).toHaveBeenCalledWith("cpu", "metrics", true);
    expect(mockGetStream).toHaveBeenCalledWith("more_logs", "logs", true);
  });

  it("hands each selected stream's type to the function field pickers", () => {
    const p = joinedPanel();

    expect(p.getAllSelectedStreams()).toEqual([
      { stream: "app_logs" },
      { stream: "cpu", streamAlias: "stream_0", streamType: "metrics" },
      { stream: "more_logs", streamAlias: "stream_1" },
    ]);
  });

  it("asks a joined stream's filter values with its own type", async () => {
    const p = joinedPanel();

    await p.loadFilterItem({ field: "host", streamAlias: "stream_0" });
    await p.loadFilterItem({ field: "host", streamAlias: "stream_1" });
    await p.loadFilterItem({ field: "host" });

    const sent = fetchFieldValues.mock.calls.map(([req]) => [req.stream_name, req.type]);
    expect(sent).toEqual([
      ["cpu", "metrics"],
      ["more_logs", "logs"],
      ["app_logs", "logs"],
    ]);
  });

  it("asks a joined stream's values with its own type when a filter is added from its field", async () => {
    const p = joinedPanel();

    await p.addFilteredItem({ name: "host", streamAlias: "stream_0", stream: "cpu" });

    expect(fetchFieldValues).toHaveBeenCalledWith(
      expect.objectContaining({ stream_name: "cpu", type: "metrics" }),
      expect.anything(),
      expect.anything(),
    );
  });
});
