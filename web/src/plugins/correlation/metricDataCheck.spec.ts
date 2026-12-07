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
import {
  DATA_CHECK_BUDGET_MS,
  findNoDataMetricStreams,
  metricExistenceSql,
  metricProbeTargets,
  withServerDataCheck,
} from "./metricDataCheck";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import type { StreamInfo } from "@/services/service_streams";

const stream = (name: string, has_data?: boolean): StreamInfo => ({
  stream_name: name,
  stream_type: "metrics",
  ...(has_data === undefined ? {} : { has_data }),
});

describe("metricExistenceSql", () => {
  it("reads one row under the chart's WHERE", () => {
    expect(metricExistenceSql("cpu", "a = 'x'")).toBe(
      `SELECT _timestamp FROM "cpu" WHERE a = 'x' LIMIT 1`,
    );
    expect(metricExistenceSql("cpu", "")).toBe(`SELECT _timestamp FROM "cpu" LIMIT 1`);
  });
});

describe("findNoDataMetricStreams", () => {
  it("trusts has_data false and true without probing", async () => {
    const probe = vi.fn();
    const result = await findNoDataMetricStreams({
      streams: [stream("empty", false), stream("full", true)],
      probe,
    });
    expect([...(result ?? [])]).toEqual(["empty"]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("probes only streams without has_data", async () => {
    const probe = vi.fn(async (s: StreamInfo) => s.stream_name === "a");
    const result = await findNoDataMetricStreams({
      streams: [stream("a"), stream("b"), stream("c", true)],
      probe,
    });
    expect([...(result ?? [])]).toEqual(["b"]);
    expect(probe.mock.calls.map((c) => c[0].stream_name).sort()).toEqual(["a", "b"]);
  });

  it("returns null when every probe fails, so the selection stays as today", async () => {
    const result = await findNoDataMetricStreams({
      streams: [stream("a"), stream("b")],
      probe: async () => {
        throw new Error("boom");
      },
    });
    expect(result).toBeNull();
  });

  it("keeps a stream whose probe failed out of the no-data set", async () => {
    const result = await findNoDataMetricStreams({
      streams: [stream("a"), stream("b")],
      probe: async (s) => {
        if (s.stream_name === "a") throw new Error("boom");
        return false;
      },
    });
    expect([...(result ?? [])]).toEqual(["b"]);
  });

  it("runs at most `concurrency` probes at once", async () => {
    let inFlight = 0;
    let peak = 0;
    await findNoDataMetricStreams({
      streams: Array.from({ length: 9 }, (_, i) => stream(`s${i}`)),
      concurrency: 3,
      probe: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
        return true;
      },
    });
    expect(peak).toBe(3);
  });

  it("stops at the check budget, keeping the answers so far and leaving the rest unknown", async () => {
    vi.useFakeTimers();
    const late: AbortSignal[] = [];
    const result = findNoDataMetricStreams({
      streams: [stream("a"), stream("b")],
      probe: (s, signal) => {
        if (s.stream_name === "a") return Promise.resolve(false);
        late.push(signal);
        return new Promise((resolve) => setTimeout(() => resolve(false), DATA_CHECK_BUDGET_MS * 2));
      },
    });
    await vi.advanceTimersByTimeAsync(DATA_CHECK_BUDGET_MS);
    const found = await result;
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    expect([...(found ?? [])]).toEqual(["a"]);
    expect(late[0].aborted).toBe(true);
  });

  it("returns null once aborted", async () => {
    const controller = new AbortController();
    const result = await findNoDataMetricStreams({
      streams: [stream("a"), stream("b")],
      signal: controller.signal,
      probe: async () => {
        controller.abort();
        return false;
      },
    });
    expect(result).toBeNull();
  });
});

describe("metricProbeTargets", () => {
  const groups = [{ id: "k8s-pod", display: "Pod", fields: ["k8s_pod_name", "pod_name"] }];
  const served: StreamInfo = {
    stream_name: "cpu",
    stream_type: "metrics",
    filters: { k8s_pod_name: "p1" },
    has_data: false,
  };

  it.each([
    { name: "keeps the server's answer without edits", edits: {}, value: "'p1'", has_data: false },
    { name: "probes an edited value", edits: { "k8s-pod": "p2" }, value: "'p2'" },
    { name: "probes a filter the user widened", edits: { "k8s-pod": SELECT_ALL_VALUE } },
  ])("$name", ({ edits, value, has_data }) => {
    const [target] = metricProbeTargets([served], { userEdits: edits, semanticGroups: groups });
    expect(target.where).toBe(value ? `"k8s_pod_name" = ${value}` : "");
    expect(target.stream.has_data).toBe(has_data);
  });

  it("takes the server's later answer only for the same filters", () => {
    const answer = { ...served, filters: { k8s_pod_name: "p9" } };
    const listed = { ...served, has_data: undefined };
    expect(withServerDataCheck([listed], [served])[0].has_data).toBe(false);
    expect(withServerDataCheck([listed], [answer])[0].has_data).toBeUndefined();
  });
});
