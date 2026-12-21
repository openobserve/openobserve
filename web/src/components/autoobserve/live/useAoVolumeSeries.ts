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

import { computed, type MaybeRefOrGetter, toValue } from "vue";
import { useStore } from "vuex";
import { useQuery } from "@tanstack/vue-query";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import { autoobserveKeys } from "@/services/autoobserve.querykeys";
import autoobserveVolume, {
  VOLUME_MAX_IDS,
  type VolumeSeriesList,
} from "@/services/autoobserveVolume";
import { baselineStates, volumeId, type IssueBaselineState } from "./issueBaseline";
import type { IssueStream, IssueWindow } from "./issueSeries";

// A server without the route answers 404 or 405 for good, so that answer is cached as "no usual level".
const UNAVAILABLE = [404, 405];

const statusOf = (error: unknown): number | null =>
  (error as { response?: { status?: number } } | null)?.response?.status ?? null;

interface VolumeAsk {
  ids: string[];
  resolve: (list: VolumeSeriesList) => void;
  reject: (error: unknown) => void;
}

interface VolumeBatch {
  org: string;
  fromUs: number;
  toUs: number;
  asks: VolumeAsk[];
}

interface VolumeChunk {
  ids: string[];
  asks: VolumeAsk[];
}

// The route takes one window for all its ids, so only asks for the same window share a request.
const pending = new Map<string, VolumeBatch>();

/** Asks packed into requests of at most 50 ids; one ask never splits, as it names at most 50. */
const volumeChunks = (asks: VolumeAsk[]): VolumeChunk[] => {
  const out: { ids: Set<string>; asks: VolumeAsk[] }[] = [];
  for (const ask of asks) {
    let last = out[out.length - 1];
    const fresh = last ? ask.ids.filter((id) => !last.ids.has(id)) : ask.ids;
    if (!last || last.ids.size + fresh.length > VOLUME_MAX_IDS) {
      last = { ids: new Set(), asks: [] };
      out.push(last);
    }
    for (const id of ask.ids) last.ids.add(id);
    last.asks.push(ask);
  }
  return out.map((c) => ({ ids: [...c.ids], asks: c.asks }));
};

const sendChunk = async (batch: VolumeBatch, chunk: VolumeChunk) => {
  try {
    const { data } = await autoobserveVolume.streams(
      batch.org,
      chunk.ids,
      batch.fromUs,
      batch.toUs,
    );
    for (const ask of chunk.asks) {
      const wanted = new Set(ask.ids);
      ask.resolve({
        series: data.series.filter((s) => wanted.has(`${s.stream_type}/${s.stream_name}`)),
        denied: data.denied.filter((id) => wanted.has(id)),
      });
    }
  } catch (e) {
    // One stream can fail a shared request, so each card asks alone and fails only on its own error.
    if (chunk.asks.length === 1) chunk.asks[0].reject(e);
    else for (const ask of chunk.asks) void sendChunk(batch, { ids: ask.ids, asks: [ask] });
  }
};

const flushVolume = () => {
  const batches = [...pending.values()];
  pending.clear();
  for (const batch of batches) {
    for (const chunk of volumeChunks(batch.asks)) void sendChunk(batch, chunk);
  }
};

// Cards mounted in one render ask in the same tick, so the page sends one request per window.
const batchedVolume = (org: string, ids: string[], fromUs: number, toUs: number) =>
  new Promise<VolumeSeriesList>((resolve, reject) => {
    if (!pending.size) queueMicrotask(flushVolume);
    const key = `${org}|${fromUs}|${toUs}`;
    const batch = pending.get(key) ?? { org, fromUs, toUs, asks: [] };
    batch.asks.push({ ids, resolve, reject });
    pending.set(key, batch);
  });

/** The engine's usual level for up to 50 streams over one incident window, batched per window. */
export const useAoVolumeSeries = (
  streams: MaybeRefOrGetter<IssueStream[]>,
  window: MaybeRefOrGetter<IssueWindow | null>,
) => {
  const store = useStore();
  const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
  const asked = computed(() => toValue(streams).slice(0, VOLUME_MAX_IDS));
  const ids = computed(() => asked.value.map(volumeId));
  const query = useQuery(() => {
    const w = toValue(window);
    return {
      queryKey: autoobserveKeys.volumeSeries(
        org.value,
        ids.value.join(","),
        w?.startMs ?? 0,
        w?.endMs ?? 0,
      ),
      queryFn: async () => {
        try {
          return await batchedVolume(org.value, ids.value, w!.startMs * 1000, w!.endMs * 1000);
        } catch (e) {
          if (UNAVAILABLE.includes(statusOf(e) ?? 0)) return null;
          throw e;
        }
      },
      enabled: !!org.value && !!w && ids.value.length > 0,
      staleTime: w?.fixed ? Infinity : LIVE_STALE_TIME,
      retry: false,
    };
  });

  const states = computed(() => {
    const out = new Map<string, IssueBaselineState>();
    if (!toValue(window) || !asked.value.length) return out;
    if (query.isError.value) {
      const kind = statusOf(query.error.value) === 403 ? "denied" : "failed";
      for (const id of ids.value) out.set(id, { kind });
      return out;
    }
    const data = query.data.value;
    if (data === null) {
      for (const id of ids.value) out.set(id, { kind: "unavailable" });
      return out;
    }
    if (!data) {
      for (const id of ids.value) out.set(id, { kind: "loading" });
      return out;
    }
    return baselineStates(asked.value, data);
  });

  return {
    stateOf: (s: IssueStream | null): IssueBaselineState =>
      (s && states.value.get(volumeId(s))) || { kind: "unavailable" },
    retry: () => void query.refetch(),
  };
};
