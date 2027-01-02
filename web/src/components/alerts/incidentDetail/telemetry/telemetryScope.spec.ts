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
import type { AlertFiring } from "@/plugins/correlation/alertSignal";
import type { StreamInfo } from "@/services/service_streams";
import { narrowStreams, scopeTarget, type StreamColumn } from "./telemetryScope";

const firing = (fired_at: number, labels: Record<string, string>): AlertFiring => ({
  alert_id: "a",
  fired_at,
  labels,
});
const stream = (stream_name: string, filters: Record<string, string> = {}): StreamInfo => ({
  stream_name,
  stream_type: "logs",
  filters,
});
const columns = (...names: string[]): StreamColumn[] =>
  names.map((name) => ({ name, type: "Utf8" }));

describe("scopeTarget", () => {
  it("finds no target without a pod, instance, host or node", () => {
    expect(scopeTarget([firing(1, { service: "api", pod: " " })])).toBeNull();
    expect(scopeTarget([firing(1, { pod_uid: "u-1", "k8s-pod-ip": "10.0.0.1" })])).toBeNull();
  });

  it.each([
    ["pod", "pod"],
    ["k8s_pod_name", "pod"],
    ["k8s-pod-name", "pod"],
    ["service_k8s_pod_name", "pod"],
    ["kubernetes.pod.name", "pod"],
    ["instance", "instance"],
    ["hostname", "host"],
    ["k8s_node_name", "node"],
  ])("reads the label %s as a %s", (label, kind) => {
    expect(scopeTarget([firing(1, { [label]: "x" })])).toEqual({
      kind,
      label,
      value: "x",
      several: false,
    });
  });

  it("prefers the pod to where it runs, and takes the one that fired last", () => {
    const firings = [
      firing(20, { pod: "api-2", node: "n1" }),
      firing(10, { pod: "api-1", node: "n1" }),
    ];
    expect(scopeTarget(firings)).toMatchObject({ kind: "pod", value: "api-2", several: true });
  });
});

describe("narrowStreams", () => {
  const target = { kind: "pod", label: "k8s-pod-name", value: "api-1", several: false } as const;

  it("adds the pod under each stream's own field and names the streams without one", () => {
    const narrowed = narrowStreams(
      [stream("app", { service: "api" }), stream("edge")],
      target,
      new Map([
        ["app", columns("service", "k8s_pod_name", "k8s_pod_uid")],
        ["edge", columns("message", "pod_uid")],
      ]),
      [],
    );
    expect(narrowed).toEqual({
      streams: [stream("app", { service: "api", k8s_pod_name: "api-1" })],
      leftOut: ["edge"],
    });
  });

  it("uses the org's own spelling from its semantic group, never an id of it", () => {
    const groups = [{ id: "k8s-pod-name", display: "Pod", fields: ["podref_uid", "podref"] }];
    const narrowed = narrowStreams(
      [stream("app")],
      target,
      new Map([["app", columns("podref_uid", "podref")]]),
      groups,
    );
    expect(narrowed?.streams[0].filters).toEqual({ podref: "api-1" });
  });

  it("offers nothing when no stream can be narrowed or all are already", () => {
    expect(narrowStreams([stream("app")], target, new Map([["app", null]]), [])).toBeNull();
    expect(
      narrowStreams([stream("app", { k8s_pod_name: "api-1" })], target, new Map(), []),
    ).toBeNull();
  });

  it("leaves out a stream that is pinned to another pod", () => {
    const narrowed = narrowStreams(
      [stream("other", { pod: "db-0" }), stream("app")],
      target,
      new Map([["app", columns("pod")]]),
      [],
    );
    expect(narrowed?.leftOut).toEqual(["other"]);
  });
});
