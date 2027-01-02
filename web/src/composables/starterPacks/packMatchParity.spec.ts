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

import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent } from "vue";

import {
  busyOrgStreams,
  fakeAlertLibrary,
  fakeOrgServer,
  type FakeOrgServer,
  type OrgStream,
} from "@/components/starterPacks/starterPackTestOrg";
import { queryClient } from "@/composables/query/queryClient";
import { loadCatalogFixture } from "@/test/unit/helpers/starterPacksCatalog";

const fake = vi.hoisted(() => ({ server: null as unknown }));
vi.mock("@/services/http", () => ({ default: () => (fake.server as FakeOrgServer).client }));
vi.mock("@/constants/starterPacks", () => ({ STARTER_PACKS_ENABLED: true }));
vi.mock("@/composables/alerts/useAlertLibrary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/alerts/useAlertLibrary")>()),
  useAlertLibrary: () => fakeAlertLibrary(() => packs()),
}));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: async (request: any, handlers: any) =>
      handlers.complete(request, {}),
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

import { matchPack, readOrgStreams } from "./packMatchData";
import { packs } from "./usePackCatalog";
import { useStarterPackMatcher } from "./useStarterPackMatcher";

const ORG = "org";
type Metrics = Record<string, OrgStream>;

let server: FakeOrgServer;

const rename = (metrics: Metrics, from: string, to: string) => {
  metrics[to] = metrics[from];
  delete metrics[from];
};

const CASES: Array<[string, () => void]> = [
  ["an org sending several sources", () => {}],
  [
    "fields blanked for a user who may not read them",
    () => {
      const { metrics, traces } = server.state.streams;
      for (const name of Object.keys(metrics).filter((key) => /^(kube|k8s)_/.test(key))) {
        metrics[name] = { ...metrics[name], listed: [], schemaStatus: 403 };
      }
      traces.default = { ...traces.default, listed: [], schemaStatus: 403 };
    },
  ],
  [
    "a log stream whose schema answers 404 while the list keeps its fields",
    () => {
      const { logs } = server.state.streams;
      logs.k8s_events = { ...logs.k8s_events, empty: true, schemaStatus: 404 };
      logs.githubactions = { fields: ["run_id", "job_id", "log"], empty: true, schemaStatus: 404 };
    },
  ],
  [
    "a renamed metric",
    () => rename(server.state.streams.metrics, "postgresql_backends", "postgresql_backends_total"),
  ],
  [
    "a family of more than 500 streams",
    () => {
      for (let index = 0; index < 501; index += 1) {
        server.state.streams.metrics[`kube_more_${index}`] = { fields: ["_timestamp", "value"] };
      }
    },
  ],
  [
    "a stream that lacks a field its pack reads",
    () => {
      server.state.streams.traces.default = { fields: ["_timestamp", "service_name"] };
    },
  ],
];

/** Every pack's items and state, read stream by stream when `single`, as a poll does. */
const verdicts = async (single: boolean) => {
  queryClient.clear();
  server.state.urls = [];
  const library = fakeAlertLibrary(() => packs());
  const streams = await readOrgStreams(ORG, single);
  const matches = [];
  for (const pack of packs()) {
    const match = await matchPack(ORG, pack, streams, library as never, single);
    matches.push([
      pack.id,
      match.ready,
      [...match.dashboards].sort(),
      [...match.alerts].sort(),
      [...match.views].sort(),
    ]);
  }
  queryClient.clear();
  let matchers!: Array<ReturnType<typeof useStarterPackMatcher>>;
  const wrapper = mount(
    defineComponent({
      setup() {
        matchers = packs().map((pack) => useStarterPackMatcher(ORG, { pack, poll: single }));
        return () => null;
      },
    }),
  );
  await Promise.all(matchers.map((matcher) => matcher.check()));
  await flushPromises();
  const states = matchers.map(({ state, forbidden, streams: found }) => [
    state.value,
    forbidden.value,
    [...found.value].sort(),
  ]);
  wrapper.unmount();
  return { matches, states, calls: server.calls() };
};

describe("bulk field reads against one schema read per stream", () => {
  beforeEach(() => {
    loadCatalogFixture();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    server = fakeOrgServer();
    fake.server = server;
    server.state.streams = busyOrgStreams();
  });

  it.each(CASES)("gives the same packs and items for %s", async (_name, arrange) => {
    arrange();
    const single = await verdicts(true);
    const bulk = await verdicts(false);
    expect(single.calls.fields).toBe(0);
    expect(bulk.calls.fields).toBeGreaterThan(0);
    expect(bulk.matches).toEqual(single.matches);
    expect(bulk.states).toEqual(single.states);
  });

  /** The reads of each match in turn, for a pack whose every alert groups by a field that has not arrived. */
  const readsWhileWaiting = async (org: string, waitsMs: number[], live: boolean) => {
    const kubernetes = packs().find(({ id }) => id === "kubernetes")!;
    server.state.streams = {
      metrics: { kube_pod_status_phase: { fields: ["_timestamp"] } },
      logs: {},
      traces: {},
    };
    const library = {
      ...fakeAlertLibrary(() => packs()),
      loadAlertFile: async () => ({
        query_condition: { type: "promql", promql: "sum by (late) (kube_pod_status_phase)" },
      }),
    };
    queryClient.clear();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const reads: Array<{ schemas: number; fields: number }> = [];
    for (const waitMs of waitsMs) {
      now += waitMs;
      const before = server.calls();
      const match = await matchPack(
        org,
        { ...kubernetes, dashboards: [], savedViews: [] },
        await readOrgStreams(org, live),
        library as never,
        live,
      );
      expect(match.ready).toBe(false);
      const { schemas, fields } = server.calls();
      reads.push({ schemas: schemas - before.schemas, fields: fields - before.fields });
    }
    clock.mockRestore();
    return reads;
  };

  it("reads each schema of a waiting poll once in two minutes, not on every tick", async () => {
    const reads = await readsWhileWaiting(ORG, [0, 5_000, 5_000, 120_000], true);
    expect(reads.map(({ schemas }) => schemas)).toEqual([1, 0, 0, 1]);
    expect(server.calls().fields).toBe(0);
  });

  it("reads a family again for a missing field once its bulk read is two minutes old (A3)", async () => {
    const reads = await readsWhileWaiting("aged", [0, 119_000, 2_000], false);
    expect(reads.map(({ fields }) => fields)).toEqual([1, 0, 1]);
    expect(server.calls().schemas).toBe(0);
  });

  it("finds something in the org the cases share, so the comparison is not empty", async () => {
    const { matches, states } = await verdicts(false);
    expect(matches.filter(([, ready]) => ready).map(([id]) => id)).toContain("kubernetes");
    expect(states.filter(([state]) => state === "matched").length).toBeGreaterThan(2);
  });
});
