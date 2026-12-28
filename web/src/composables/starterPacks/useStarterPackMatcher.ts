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

import { computed, onScopeDispose, ref } from "vue";

import { useAlertLibrary } from "@/composables/alerts/useAlertLibrary";
import { readQuery } from "@/composables/query/readQuery";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { workloadStateFromNames } from "@/composables/useWorkloadDetection";
import { STARTER_PACKS_ENABLED } from "@/constants/starterPacks";
import { streamNameListQuery } from "@/services/stream.queries";
import type { StreamsByType } from "@/types/alertLibrary";
import { generateTraceContext } from "@/utils/zincutils";
import {
  DETECTION_STREAMS,
  isEventsStream,
} from "@/views/Infrastructure/kubernetes2/kubernetesQueries";

import { detectedStreams } from "./packDetect";
import { nextStep, startPackCheck } from "./packChecks";
import {
  forgetFailedFields,
  isPackStream,
  matchPack,
  readCachedColumns,
  readOrgStreams,
  readSchemaColumns,
} from "./packMatchData";
import { packById } from "./usePackCatalog";
import { windowEnd } from "./useStreamValues";
import { FieldsUnknownError, type StarterPack } from "./types";

export type PackMatchState = "checking" | "matched" | "waiting" | "none" | "error";

interface Decision {
  next: PackMatchState;
  seen: string[];
  found: string[];
  types: Record<string, string>;
}

const MATCH_POLL_MS = 5_000;
const MATCH_PARTIAL_AFTER_MS = 3 * 60_000;

const CLUSTER_WINDOW_US = 24 * 60 * 60 * 1_000_000;
const CLUSTER_COLUMNS = ["k8s_cluster", "k8s_cluster_name"];

interface MatchOptions {
  /** Re-checks until the pack matches, for a guide waiting on new data; each check reads fresh lists. */
  poll?: boolean;
  /** Defaults to Kubernetes, the only pack with clusters to read. */
  pack?: StarterPack;
}

const readNames = async (org: string, type: string): Promise<string[]> =>
  (await readQuery(streamNameListQuery(org, type), true)).map((row) => row.name);

// Only the stream types the pack is detected by, so a metrics pack never lists traces.
const readDetectNames = async (org: string, pack: StarterPack): Promise<StreamsByType> => {
  const types = new Set([
    ...(pack.signals?.length ? ["metrics"] : []),
    ...(pack.detectStreams ?? []).map(({ type }) => type),
  ]);
  const lists = await Promise.all(
    [...types].map(async (type) => {
      const rows = await readQuery(streamNameListQuery(org, type), true);
      return [type, rows.filter((row) => isPackStream(row, type))] as const;
    }),
  );
  return Object.fromEntries(
    lists.map(([type, rows]) => [type, new Map(rows.map(({ name }) => [name, 0]))]),
  );
};

// Unknown fields leave the pack to match on names alone; a refused or failed schema read still ends the check.
const noneIfUnknown = (error: unknown): string[] => {
  if (error instanceof FieldsUnknownError) return [];
  throw error;
};

const typeOf = (streams: StreamsByType, name: string) =>
  Object.keys(streams).find((type) => streams[type]?.has(name)) ?? "metrics";

const kubernetesFit = (metrics: string[], logs: string[]) => {
  const present = DETECTION_STREAMS.filter((name) => metrics.includes(name));
  return [...present, ...logs.filter(isEventsStream)];
};

/** The org streams a pack's "Fits" line names; Home and the full match check both read them here. */
export const fitStreams = (
  org: string,
  pack: StarterPack,
  streams: StreamsByType,
  force = false,
  single = force,
): Promise<string[]> =>
  pack.detector === "kubernetes"
    ? Promise.resolve(
        kubernetesFit([...(streams.metrics?.keys() ?? [])], [...(streams.logs?.keys() ?? [])]),
      )
    : detectedStreams(
        pack,
        streams,
        (type, name) => readSchemaColumns(org, type, name, { force, single }),
        (type, name) => readCachedColumns(org, type, name, single),
      );

/** Whether this org's data fits the pack, and for Kubernetes which clusters it has seen. */
export function useStarterPackMatcher(
  org: string,
  { poll = false, pack = packById("kubernetes")! }: MatchOptions = {},
) {
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();
  const library = STARTER_PACKS_ENABLED ? useAlertLibrary() : null;
  const state = ref<PackMatchState>("checking");
  const forbidden = ref(false);
  const clusters = ref<string[]>([]);
  const streams = ref<string[]>([]);
  const streamTypes = ref<Record<string, string>>({});
  const waitingSinceMs = ref<number | null>(null);
  const nowMs = ref(Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let stopped = false;
  let clusterTrace: string | null = null;

  const waitedLong = computed(
    () =>
      state.value === "waiting" &&
      waitingSinceMs.value !== null &&
      nowMs.value - waitingSinceMs.value >= MATCH_PARTIAL_AFTER_MS,
  );

  // Ends at the stream's newest data, so a quiet cluster stream still names its clusters.
  const readClusters = (stream: string, type: string, column: string, lastIngested = 0) =>
    new Promise<string[]>((resolve) => {
      const traceId = generateTraceContext()?.traceId ?? "";
      const found = new Set<string>();
      const end = windowEnd(lastIngested, CLUSTER_WINDOW_US);
      clusterTrace = traceId;
      fetchQueryDataWithHttpStream(
        {
          queryReq: {
            query: {
              sql: `SELECT DISTINCT ${column} AS c FROM "${stream}"`,
              sql_mode: "full",
              start_time: end - CLUSTER_WINDOW_US,
              end_time: end,
              size: 100,
            },
          },
          type: "search",
          traceId,
          org_id: org,
          pageType: type,
          searchType: "UI",
        },
        {
          data: (_request, response) => {
            if (response.type !== "search_response_hits") return;
            for (const hit of response.content?.results?.hits ?? []) {
              if (hit.c) found.add(String(hit.c));
            }
          },
          // The scope line reads All clusters without a list, so this failure stays silent.
          error: () => resolve([...found]),
          complete: () => resolve([...found]),
        },
      );
    });

  const decideBySignals = async (): Promise<Decision> => {
    const streams = library ? await readOrgStreams(org, poll) : await readDetectNames(org, pack);
    const present = await fitStreams(org, pack, streams, !library, !library || poll);
    // Without a detected stream the pack cannot fit, so the Library match is not paid for.
    if (!present.length) return { next: "none", seen: [], found: [], types: {} };
    const matched = library
      ? (await matchPack(org, pack, streams, library, poll)).ready
      : (
          await Promise.all(
            present.map((name) =>
              readSchemaColumns(org, typeOf(streams, name), name, { force: true }),
            ),
          )
        ).some((columns) => columns.length > 0);
    // Only listed streams get a type, since typeOf's metrics fallback would mislabel the rest.
    const types = Object.fromEntries(
      present.flatMap((name) => {
        const type = Object.keys(streams).find((key) => streams[key]?.has(name));
        return type ? [[name, type]] : [];
      }),
    );
    if (matched) return { next: "matched", seen: [], found: present, types };
    return { next: present.length ? "waiting" : "none", seen: [], found: present, types };
  };

  /** `matchDone` frees the org for a full check before the cluster search, which only adds names. */
  const decide = async (matchDone: () => void): Promise<Decision> => {
    if (pack.detector !== "kubernetes") return decideBySignals();
    const orgStreams = library ? await readOrgStreams(org, poll) : null;
    const [metrics, logs] = orgStreams
      ? [[...(orgStreams.metrics?.keys() ?? [])], [...(orgStreams.logs?.keys() ?? [])]]
      : await Promise.all([readNames(org, "metrics"), readNames(org, "logs")]);
    const present = DETECTION_STREAMS.filter((name) => metrics.includes(name));
    const columns = await Promise.all(
      present.map((name) =>
        readSchemaColumns(org, "metrics", name, { force: !library, single: poll }).catch(
          noneIfUnknown,
        ),
      ),
    );
    const anchor = columns.findIndex((fields) => fields.length > 0);
    const found = kubernetesFit(metrics, logs);
    const types = Object.fromEntries(
      found.map((name) => [name, metrics.includes(name) ? "metrics" : "logs"]),
    );
    // Only a Kubernetes stream earns the offer; a dashboard panel on `default` must not.
    const matched =
      found.length > 0 &&
      (library && orgStreams
        ? (await matchPack(org, pack, orgStreams, library, poll)).ready
        : anchor >= 0);
    if (matched) {
      matchDone();
      if (anchor < 0) return { next: "matched", seen: [], found, types };
      const column = CLUSTER_COLUMNS.find((name) => columns[anchor].includes(name));
      const last = orgStreams?.metrics?.get(present[anchor]);
      const seen = column ? await readClusters(present[anchor], "metrics", column, last) : [];
      return { next: "matched", seen, found, types };
    }
    const arriving =
      present.length > 0 ||
      logs.some(isEventsStream) ||
      workloadStateFromNames("kubernetes", { metrics, logs }) === "detected";
    return { next: arriving ? "waiting" : "none", seen: [], found, types };
  };

  const schedule = () => {
    if (!poll || stopped || state.value === "matched") return;
    timer = setTimeout(() => void check(), MATCH_POLL_MS);
  };

  let matchStep = 0;

  async function check() {
    clearTimeout(timer);
    generation += 1;
    const run = generation;
    const step = nextStep();
    const matchDone = await startPackCheck(org);
    try {
      if (run !== generation || stopped) return;
      const { next, seen, found, types } = await decide(matchDone);
      if (run !== generation || stopped) return;
      nowMs.value = Date.now();
      if (next === "waiting") waitingSinceMs.value ??= nowMs.value;
      else waitingSinceMs.value = null;
      clusters.value = seen;
      streams.value = found;
      streamTypes.value = types;
      forbidden.value = false;
      if (next === "matched") matchStep = step;
      state.value = next;
    } catch (error: any) {
      if (run !== generation || stopped) return;
      // A failed re-check of a pack already matched keeps the good result other surfaces show.
      if (state.value !== "matched") {
        forbidden.value = error?.response?.status === 403;
        state.value = "error";
      }
    } finally {
      matchDone();
    }
    schedule();
  }

  let shared: Promise<void> | null = null;
  /** For surfaces sharing this matcher: joins a running check, else re-runs one not yet matched. */
  const checkShared = () => {
    if (!shared && state.value === "matched") return Promise.resolve();
    shared ??= check().finally(() => (shared = null));
    return shared;
  };

  const retry = () => {
    state.value = "checking";
    forgetFailedFields(org);
    return check();
  };

  const stop = () => {
    stopped = true;
    generation += 1;
    clearTimeout(timer);
    if (clusterTrace) {
      cancelStreamQueryBasedOnRequestId({ trace_id: clusterTrace, org_id: org });
    }
  };

  onScopeDispose(stop);

  return {
    state,
    forbidden,
    clusters,
    streams,
    streamTypes,
    waitedLong,
    check,
    checkShared,
    /** When the check that found the current match began. */
    matchStep: () => matchStep,
    retry,
    stop,
  };
}
