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

// Resolves the host a link names: its machine id first, then any pod in the list, then one 24 h lookup.

import { computed, onScopeDispose, shallowReactive, watch, type Ref } from "vue";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { rowOfPod, type HostPod, type HostRow } from "./hostsModel";
import { hostSeenSql } from "./hostsQueries";
import { loadStreamColumns, streamRows } from "./hostsStreams";

export type HostLinkState = "ready" | "looking" | "missing";

/** Why the charted pod has no row: "unlisted" sent nothing in the range, "unchecked" could not be checked,
 * and "pod-unchecked" is a pod that could not be checked on a machine the list does hold. */
export type HostLinkNotice = "unlisted" | "unchecked" | "pod-unchecked";

export interface HostLink {
  state: HostLinkState;
  notice: HostLinkNotice | null;
  row: HostRow | null;
  /** The pod to chart; null while the list cannot vouch for the pod in the link. */
  pod: HostPod | null;
  /** The pod that took over from the one charted. */
  newerPod: string | null;
  /** The link's own pod, when the range no longer holds it. */
  missingPod: string | null;
  /** Charts select by pod name, so they mix in any other machine that ran a pod of that name. */
  sharedPod: boolean;
}

interface HostLinkSource {
  orgId: Ref<string>;
  rows: Ref<HostRow[]>;
  loadedRange: Ref<{ start: number; end: number } | null>;
  /** The pod name in the link, "" when it names none. */
  host: Ref<string>;
  hostId: Ref<string>;
  /** The list may lack hosts, so a host absent from it proves nothing. */
  listIncomplete: Ref<boolean>;
  /** The dependency map knows hosts by network data alone, so there a link is never refused. */
  chartAlways: Ref<boolean>;
}

type Lookup = { state: "looking" | "failed" | "nothing" } | { state: "found"; uid: string | null };

const LOOKUP_WINDOW_US = 24 * 60 * 60 * 1_000_000;

// More machines than one pod name can plausibly have run on in a day.
const LOOKUP_ROWS = 100;

const NO_ROW = {
  notice: null,
  row: null,
  pod: null,
  newerPod: null,
  missingPod: null,
  sharedPod: false,
};

export function useHostLink({
  orgId,
  rows,
  loadedRange,
  host,
  hostId,
  listIncomplete,
  chartAlways,
}: HostLinkSource) {
  const stream = useHttpStreaming();
  // Kept per host until the list is read again, so a reopened link asks nothing twice.
  const lookups = shallowReactive(new Map<string, Lookup>());
  let requests = new AbortController();

  const listed = computed(
    () => rows.value.find((row) => row.rowKey === hostId.value) ?? rowOfPod(rows.value, host.value),
  );

  const onAnotherMachine = (row: HostRow, name: string) =>
    rows.value.some((other) => other !== row && other.hostNames.some((p) => p.host_name === name));

  const withoutRow = (lookup: Lookup | undefined): HostLink => {
    if (chartAlways.value) return { ...NO_ROW, state: "ready" };
    if (!lookup || lookup.state === "looking") return { ...NO_ROW, state: "looking" };
    if (lookup.state === "failed" || listIncomplete.value)
      return { ...NO_ROW, state: "ready", notice: "unchecked" };
    if (lookup.state === "nothing") return { ...NO_ROW, state: "missing" };
    return { ...NO_ROW, state: "ready", notice: "unlisted" };
  };

  const link = computed<HostLink>(() => {
    // Until the list is there the pod in the link is all we know, and its charts need nothing more.
    if (!host.value || !loadedRange.value) return { ...NO_ROW, state: "ready" };
    const lookup = lookups.get(host.value);
    const uid = lookup?.state === "found" ? lookup.uid : null;
    const row = listed.value ?? rows.value.find((r) => r.rowKey === uid);
    if (!row) return withoutRow(lookup);
    const linked = row.hostNames.find((pod) => pod.host_name === host.value);
    // The machine is known, but an incomplete list cannot show that this pod had no data in the range.
    if (!linked && listIncomplete.value) {
      const sharedPod = onAnotherMachine(row, host.value);
      const notice = sharedPod || chartAlways.value ? null : "pod-unchecked";
      return { ...NO_ROW, state: "ready", notice, row, sharedPod };
    }
    const [current] = row.hostNames;
    // The machine in the link is not listed; this one only runs a pod of the same name.
    const otherMachine =
      !!linked && !!hostId.value && !!row.k8s_node_uid && row.k8s_node_uid !== hostId.value;
    const pod = linked ?? current;
    // Two pods can report at once, and then neither is the newer one.
    const replaced =
      pod.status !== "ACTIVE" &&
      (current.status === "ACTIVE" || (current.lastSeenUs ?? 0) > (pod.lastSeenUs ?? 0));
    return {
      state: "ready",
      notice: null,
      row,
      pod,
      newerPod: replaced ? current.host_name : null,
      missingPod: linked ? null : host.value,
      sharedPod: otherMachine || onAnotherMachine(row, pod.host_name),
    };
  });

  const lookUp = async (name: string, end: number) => {
    const { signal } = requests;
    lookups.set(name, { state: "looking" });
    try {
      const columns = await loadStreamColumns(orgId.value);
      const { hits, partial } = await streamRows<{ k8s_node_uid?: string; last_seen?: number }>(
        stream,
        {
          orgId: orgId.value,
          start: end - LOOKUP_WINDOW_US,
          end,
          sql: hostSeenSql(name, columns),
          size: LOOKUP_ROWS,
        },
        signal,
      );
      if (signal.aborted) return;
      hits.sort((a, b) => Number(b.last_seen) - Number(a.last_seen));
      const uid = hits.find((hit) => hit.k8s_node_uid)?.k8s_node_uid ?? null;
      if (hits.length) lookups.set(name, { state: "found", uid });
      else lookups.set(name, { state: partial ? "failed" : "nothing" });
    } catch {
      if (!signal.aborted) lookups.set(name, { state: "failed" });
    }
  };

  const forget = () => {
    requests.abort();
    requests = new AbortController();
    lookups.clear();
  };

  const unlisted = computed(() => (listed.value || chartAlways.value ? "" : host.value));

  watch(
    [unlisted, loadedRange, orgId],
    ([name, range, org], [, oldRange, oldOrg]) => {
      if (range !== oldRange || org !== oldOrg) forget();
      if (name && range && !lookups.has(name)) void lookUp(name, range.end);
    },
    { immediate: true },
  );

  onScopeDispose(() => requests.abort());

  return link;
}
