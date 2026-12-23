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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, ref, shallowRef } from "vue";
import { flushPromises } from "@vue/test-utils";
import streamService from "@/services/stream";
import { b64DecodeUnicode } from "@/utils/formatters";
import type { HostPod, HostRow } from "./hostsModel";
import { useHostLink } from "./useHostLink";

vi.mock("@/services/stream", () => ({ default: { schema: vi.fn() } }));

const { fetchStreamMock, cancelStreamMock } = vi.hoisted(() => ({
  fetchStreamMock: vi.fn(),
  cancelStreamMock: vi.fn(),
}));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: fetchStreamMock,
    cancelStreamQueryBasedOnRequestId: cancelStreamMock,
  }),
}));

const schemaMock = vi.mocked(streamService.schema);
const DAY_US = 24 * 60 * 60 * 1_000_000;
const END = 1_700_000_900_000_000;

const pod = (host_name: string, over: Partial<HostPod> = {}): HostPod => ({
  host_name,
  status: "ACTIVE",
  lastSeenUs: END,
  startUs: null,
  ownsSamples: true,
  ...over,
});

const row = (rowKey: string, hostNames: HostPod[]): HostRow =>
  ({ rowKey, k8s_node_uid: rowKey, host_name: hostNames[0].host_name, hostNames }) as HostRow;

/** Answers the lookup with these machines, newest given last; `meta` is the server's note on the answer. */
const answer = (payload: any, handlers: any, hits: unknown[], meta: object = {}) => {
  handlers.data(payload, { type: "search_response_metadata", content: { results: meta } });
  handlers.data(payload, { type: "search_response_hits", content: { results: { hits } } });
  handlers.complete(payload, { type: "end", partial: false });
};

const reply = (hits: unknown[], meta?: object) =>
  fetchStreamMock.mockImplementation((payload: any, handlers: any) =>
    queueMicrotask(() => answer(payload, handlers, hits, meta)),
  );

const sqlOf = (call: number) =>
  b64DecodeUnicode(fetchStreamMock.mock.calls[call][0].queryReq.query.sql);

let orgCount = 0;

const setup = (host: string, hostId = "", rows: HostRow[] = [], loaded = true) => {
  const state = {
    // The stream's columns are cached per org, so each case reads its own.
    orgId: ref(`org-${orgCount++}`),
    rows: shallowRef(rows),
    loadedRange: shallowRef(loaded ? { start: 0, end: END } : null),
    host: ref(host),
    hostId: ref(hostId),
    listIncomplete: ref(false),
    chartAlways: ref(false),
  };
  const scope = effectScope();
  const link = scope.run(() => useHostLink(state))!;
  return { ...state, link, scope };
};

beforeEach(() => {
  vi.clearAllMocks();
  schemaMock.mockResolvedValue({ data: { schema: [{ name: "k8s_node_uid" }] } } as any);
  fetchStreamMock.mockImplementation((payload: any, handlers: any) =>
    queueMicrotask(() => answer(payload, handlers, [])),
  );
});

describe("useHostLink", () => {
  const current = pod("pod-new");
  const older = pod("pod-old", { status: "INACTIVE", lastSeenUs: END - DAY_US / 24 });

  it("prefers the machine id over the pod name", () => {
    const rows = [row("uid-1", [pod("shared")]), row("uid-2", [pod("shared")])];
    const { link } = setup("shared", "uid-2", rows);
    expect(link.value.row?.rowKey).toBe("uid-2");
    expect(fetchStreamMock).not.toHaveBeenCalled();
  });

  it("charts a pod still in the range with its own status, and names the newer one", () => {
    const { link } = setup("pod-old", "", [row("uid-1", [current, older])]);
    expect(link.value).toMatchObject({
      state: "ready",
      pod: older,
      newerPod: "pod-new",
      missingPod: null,
    });
  });

  it("claims no newer pod while the pod in the link still reports", () => {
    const { link } = setup("b", "", [row("uid-1", [pod("a"), pod("b")])]);
    expect(link.value).toMatchObject({ pod: { host_name: "b" }, newerPod: null });
  });

  it("charts the current pod when the machine id is known but the pod is outside the range", () => {
    const { link } = setup("pod-gone", "uid-1", [row("uid-1", [current])]);
    expect(link.value).toMatchObject({ pod: current, missingPod: "pod-gone", newerPod: null });
    expect(fetchStreamMock).not.toHaveBeenCalled();
  });

  it("looks an unknown pod up once over 24 hours, taking the newest machine", async () => {
    fetchStreamMock.mockImplementation((payload: any, handlers: any) =>
      queueMicrotask(() =>
        answer(payload, handlers, [
          { k8s_node_uid: "uid-older", last_seen: 1 },
          { k8s_node_uid: "uid-1", last_seen: 2 },
        ]),
      ),
    );
    const { link, rows, host } = setup("pod-gone", "", [row("uid-1", [current])]);
    expect(link.value.state).toBe("looking");
    await flushPromises();
    expect(link.value).toMatchObject({ state: "ready", pod: current, missingPod: "pod-gone" });
    const { query } = fetchStreamMock.mock.calls[0][0].queryReq;
    expect(query).toMatchObject({ start_time: END - DAY_US, end_time: END });
    expect(b64DecodeUnicode(query.sql)).toContain("host_name = 'pod-gone'");
    // A refresh, closing and reopening ask nothing again.
    rows.value = [row("uid-1", [current])];
    host.value = "";
    await flushPromises();
    host.value = "pod-gone";
    await flushPromises();
    expect(fetchStreamMock).toHaveBeenCalledTimes(1);
  });

  it("says not found only when a finished lookup holds no sample of the pod", async () => {
    const { link } = setup("pod-gone", "", [row("uid-1", [current])]);
    await flushPromises();
    expect(link.value).toMatchObject({ state: "missing", row: null, notice: null });
  });

  it.each([
    ["a machine outside the list", [{ k8s_node_uid: "uid-9", last_seen: 1 }]],
    ["a host with no machine id", [{ host_name: "pod-gone", last_seen: 1 }]],
  ])("charts the linked pod when the lookup finds %s", async (_label, hits) => {
    reply(hits);
    const { link } = setup("pod-gone", "", [row("uid-1", [current])]);
    await flushPromises();
    expect(link.value).toMatchObject({ state: "ready", notice: "unlisted", row: null, pod: null });
  });

  it("asks by pod name alone when the stream has no machine id", async () => {
    schemaMock.mockResolvedValue({ data: { schema: [{ name: "host_name" }] } } as any);
    reply([{ host_name: "vm-1", last_seen: 1 }]);
    const { link } = setup("vm-1");
    await flushPromises();
    expect(sqlOf(0)).not.toContain("k8s_node_uid");
    expect(link.value).toMatchObject({ state: "ready", notice: "unlisted" });
  });

  it("follows the machine id even when a newer sample lacks it", async () => {
    reply([
      { k8s_node_uid: "uid-1", last_seen: 1 },
      { k8s_node_uid: null, last_seen: 2 },
    ]);
    const { link } = setup("pod-gone", "", [row("uid-1", [current])]);
    await flushPromises();
    expect(link.value).toMatchObject({ pod: current, missingPod: "pod-gone" });
  });

  it("charts the pod, unchecked, when the lookup fails", async () => {
    fetchStreamMock.mockImplementation((payload: any, handlers: any) =>
      queueMicrotask(() => handlers.error(payload, { content: { message: "down" } })),
    );
    const { link } = setup("pod-gone");
    await flushPromises();
    expect(link.value).toMatchObject({ state: "ready", notice: "unchecked" });
  });

  it("charts the pod, unchecked, when the lookup was shortened and holds nothing", async () => {
    reply([], { is_partial: true, new_start_time: END - 1 });
    const { link } = setup("pod-gone");
    await flushPromises();
    expect(link.value).toMatchObject({ state: "ready", notice: "unchecked" });
  });

  it("does not claim a host is gone from a list that is itself incomplete", async () => {
    const { link, listIncomplete } = setup("pod-gone", "", [row("uid-1", [current])]);
    listIncomplete.value = true;
    await flushPromises();
    expect(link.value).toMatchObject({ state: "ready", notice: "unchecked" });
  });

  it.each([
    ["the machine id in the link", "uid-1"],
    ["the lookup", ""],
  ])(
    "claims nothing about a pod missing from an incomplete list, its machine found by %s",
    async (_label, hostId) => {
      reply([{ k8s_node_uid: "uid-1", last_seen: 1 }]);
      const { link, listIncomplete } = setup("pod-gone", hostId, [row("uid-1", [current])]);
      listIncomplete.value = true;
      await flushPromises();
      expect(link.value).toMatchObject({
        state: "ready",
        notice: "pod-unchecked",
        row: { rowKey: "uid-1" },
        pod: null,
        missingPod: null,
        sharedPod: false,
      });
    },
  );

  it.each([false, true])(
    "says the name is shared when an incomplete list holds the pod on another machine, map open: %s",
    (map) => {
      const rows = [row("uid-1", [current]), row("uid-2", [pod("agent-0")])];
      const { link, listIncomplete, chartAlways } = setup("agent-0", "uid-1", rows);
      listIncomplete.value = true;
      chartAlways.value = map;
      expect(link.value).toMatchObject({
        state: "ready",
        notice: null,
        row: { rowKey: "uid-1" },
        pod: null,
      });
      expect(link.value.sharedPod).toBe(true);
    },
  );

  it("charts the linked pod without a note on the map, whose Refresh does not read the list", () => {
    const source = setup("pod-gone", "uid-1", [row("uid-1", [current])]);
    source.listIncomplete.value = true;
    source.chartAlways.value = true;
    expect(source.link.value).toMatchObject({ state: "ready", notice: null, pod: null });
  });

  it("still charts a pod an incomplete list does hold", () => {
    const { link, listIncomplete } = setup("pod-old", "uid-1", [row("uid-1", [current, older])]);
    listIncomplete.value = true;
    expect(link.value).toMatchObject({ notice: null, pod: older, newerPod: "pod-new" });
  });

  it("charts an unlisted host at once, asking nothing, when told never to refuse", async () => {
    const source = setup("net-only", "", [row("uid-1", [current])], false);
    source.chartAlways.value = true;
    source.loadedRange.value = { start: 0, end: END };
    await flushPromises();
    expect(source.link.value).toMatchObject({ state: "ready", notice: null, row: null });
    expect(fetchStreamMock).not.toHaveBeenCalled();
  });

  it("asks again after the list was read again", async () => {
    const { link, loadedRange } = setup("pod-gone");
    await flushPromises();
    expect(link.value.state).toBe("missing");
    reply([{ host_name: "pod-gone", last_seen: 1 }]);
    loadedRange.value = { start: 0, end: END + 5 };
    await flushPromises();
    expect(fetchStreamMock).toHaveBeenCalledTimes(2);
    expect(fetchStreamMock.mock.calls[1][0].queryReq.query.end_time).toBe(END + 5);
    expect(link.value).toMatchObject({ state: "ready", notice: "unlisted" });
  });

  it("drops the old org's answers, and one still on its way, on an org switch", async () => {
    let release = () => {};
    fetchStreamMock.mockImplementationOnce((payload: any, handlers: any) => {
      release = () => answer(payload, handlers, [{ k8s_node_uid: "uid-1", last_seen: 1 }]);
    });
    const { link, orgId } = setup("pod-gone", "", [row("uid-1", [current])]);
    await flushPromises();
    orgId.value = `org-${orgCount++}`;
    await flushPromises();
    expect(cancelStreamMock).toHaveBeenCalledTimes(1);
    release();
    await flushPromises();
    expect(fetchStreamMock.mock.calls[1][0].org_id).toBe(orgId.value);
    expect(link.value.state).toBe("missing");
  });

  it("names a newer pod of a silent machine only if it was seen later", () => {
    const silent = (name: string, minutes: number) =>
      pod(name, { status: "INACTIVE", lastSeenUs: END - minutes * 60_000_000 });
    const newer = (first: HostPod, second: HostPod) =>
      setup("b", "", [row("uid-1", [first, second])]).link.value.newerPod;
    expect(newer(silent("a", 20), silent("b", 40))).toBe("a");
    expect(newer(silent("a", 20), silent("b", 20))).toBeNull();
    expect(newer(silent("a", 40), silent("b", 20))).toBeNull();
  });

  it("says when another machine ran a pod of the same name", () => {
    const rows = [row("uid-1", [pod("shared")]), row("uid-2", [pod("shared"), pod("own")])];
    expect(setup("shared", "uid-1", rows).link.value.sharedPod).toBe(true);
    expect(setup("own", "uid-2", rows).link.value.sharedPod).toBe(false);
  });

  it("says so when the machine in the link is gone and another runs a pod of that name", () => {
    const rows = [row("uid-2", [pod("shared")]), row("uid-3", [pod("own")])];
    expect(setup("shared", "uid-1", rows).link.value).toMatchObject({
      row: { rowKey: "uid-2" },
      sharedPod: true,
    });
    expect(setup("shared", "", rows).link.value.sharedPod).toBe(false);
  });

  it("does not take a host without a machine id for another machine", () => {
    const host = { ...row("vm-1", [pod("vm-1")]), k8s_node_uid: null } as HostRow;
    expect(setup("vm-1", "uid-1", [host]).link.value.sharedPod).toBe(false);
  });

  it("waits for the list, charting the pod in the link meanwhile", async () => {
    const { link, loadedRange } = setup("pod-gone", "", [], false);
    await flushPromises();
    expect(link.value).toMatchObject({ state: "ready", row: null, pod: null });
    expect(fetchStreamMock).not.toHaveBeenCalled();
    loadedRange.value = { start: 0, end: END };
    await flushPromises();
    expect(fetchStreamMock).toHaveBeenCalledTimes(1);
  });

  it("does not apply a late answer to another host", async () => {
    let release = () => {};
    fetchStreamMock.mockImplementationOnce((payload: any, handlers: any) => {
      release = () => answer(payload, handlers, [{ k8s_node_uid: "uid-1", last_seen: 1 }]);
    });
    const { link, host } = setup("pod-gone", "", [row("uid-1", [current])]);
    await flushPromises();
    host.value = "pod-other";
    await flushPromises();
    release();
    await flushPromises();
    expect(link.value.state).toBe("missing");
    host.value = "";
    expect(link.value).toMatchObject({ row: null, pod: null });
  });

  it("cancels a running lookup when the page closes", async () => {
    fetchStreamMock.mockImplementation(() => {});
    const { scope } = setup("pod-gone");
    await flushPromises();
    scope.stop();
    expect(cancelStreamMock).toHaveBeenCalledTimes(1);
  });
});
