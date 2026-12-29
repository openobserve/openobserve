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

import { computed, ref, shallowRef } from "vue";
import useStreams from "@/composables/useStreams";
import { queryClient } from "@/composables/query/queryClient";
import { gt, type I18nKey } from "@/types/i18n";
import { k8sKeys } from "@/services/kubernetes.querykeys";
import { k8sInstantQuery, k8sSqlQuery } from "@/services/kubernetes.queries";
import {
  CLUSTER_QUERIES,
  DETECTION_STREAMS,
  EVENTS_STREAM,
  KIND_INFO,
  MAP_ANCHOR,
  POD_ANCHOR,
  QUERY_STREAM,
  SPARSE_STREAMS,
  VIEW_ANCHORS,
  VIEW_QUERIES,
  DETAIL_WITH_PODS,
  detailQueries,
  escapeLabel,
  familyOf,
  groupsPodsByNode,
  isEventsStream,
  mapQueries,
  queryText,
  type ClusterMatchers,
  type DetailKind,
  type QueryId,
  type View,
} from "./kubernetesQueries";
import {
  attachWarningEvents,
  buildInventory,
  clusterLabelOf,
  findRow,
  rowKey,
  type AnyRow,
  type QueryResults,
  type Series,
  type WarningEvent,
} from "./kubernetesModel";
import {
  clusterFallbackSql,
  detailEventsSql,
  eventCountsSql,
  eventClustersSql,
  eventsSql,
  parseEventClusters,
  parseEvents,
  parseEventCounts,
  parseWarnings,
  warningSql,
  type EventRow,
} from "./kubernetesEvents";
import {
  LIST_OBJECT_KINDS,
  MAP_COLUMNS,
  OVERVIEW_COLUMNS,
  joinObjects,
  objectDetailSql,
  objectListSql,
  parseObjects,
  type ObjectRecord,
} from "./kubernetesObjects";
import { registerStreamColumns, setStreamColumns } from "./kubernetesFlatten";
import { encodeDetails, type DetailsRef, type K8sUrlState } from "./kubernetesUrlState";
import { mapWithConcurrency } from "@/utils/rum/batching";

export type Detection = "unknown" | "error" | "undetected" | "detected";

export interface K8sTime {
  start: number;
  end: number;
  relative: boolean;
}

export interface K8sBanner {
  id: string;
  key: I18nKey;
  params?: Record<string, string>;
  variant: "warning" | "info";
}

interface SqlRequest {
  name: string;
  sql: string;
  start: number;
  end: number;
  size?: number;
}

interface Settled {
  results: QueryResults;
  sql: Map<string, any[]>;
  failed: Map<string, number | null>;
  firstError: string | null;
  // Network requests sent; synthetic empties for absent sparse streams are not requests.
  attempted: number;
  updatedAt: number;
}

const HOUR_US = 3_600_000_000;
const DAY_US = 24 * HOUR_US;
const LOOKUP_MAX_US = 7 * DAY_US;
// Caps the per-candidate schema reads and cluster lookups a refresh runs at once.
const CANDIDATE_CONCURRENCY = 5;
const W_SIZE = 20001;
const EVENTS_LIMIT = 1000;
const RECENT_EVENTS_LIMIT = 10;

const LIST_VIEW_KIND = Object.fromEntries(
  (Object.keys(KIND_INFO) as DetailKind[]).map((kind) => [KIND_INFO[kind].view, kind]),
) as Partial<Record<View, DetailKind>>;

const lookupName = (stream: string) => `CS:${stream}`;

const schemaName = (stream: string) => `SCHEMA:${stream}`;

const statusOf = (reason: any): number | null => reason?.response?.status ?? reason?.status ?? null;

export function useKubernetesInventory(
  state: () => K8sUrlState,
  time: () => K8sTime,
  orgId: () => string,
) {
  const { getStreams, getStream } = useStreams(gt);

  const metricStreams = ref<Set<string> | null>(null);
  const logStreams = ref<Set<string> | null>(null);
  // Readable events streams whose schema loaded, and those of them that carry k8s_cluster.
  const eventCandidates = shallowRef<string[]>([]);
  const scopedStreams = shallowRef<ReadonlySet<string>>(new Set());
  // Cluster -> the candidate stream with its newest rows; only filled when several candidates exist.
  const clusterStreams = shallowRef<ReadonlyMap<string, string>>(new Map());
  // Failed cluster lookups by query name: those streams may hold clusters the map does not list.
  const lookupFailed = shallowRef<ReadonlyMap<string, number | null>>(new Map());
  // Candidates whose schema fetch failed while others loaded: their events are not searched.
  const schemaFailed = shallowRef<ReadonlyMap<string, number | null>>(new Map());
  const streamsError = ref(false);
  const clusterResults = shallowRef<QueryResults>(new Map());
  const fallbackClusters = ref<string[]>([]);
  const results = shallowRef<QueryResults>(new Map());
  const sql = shallowRef<Map<string, any[]>>(new Map());
  // Kept apart from sql so the drawer events landing does not rebuild the inventory.
  const detailEventHits = shallowRef<any[] | null>(null);
  // Off the critical path: the sidebar badge fills in after the page has rendered.
  const eventCountHits = shallowRef<any[] | undefined>(undefined);
  const failed = shallowRef<Map<string, number | null>>(new Map());
  const pageError = ref<string | null>(null);
  const loading = ref(false);
  const loaded = ref(false);
  const detailLoading = ref(false);
  const lastUpdatedAt = ref<number | null>(null);
  const refreshNonce = ref(0);
  // What the last load was for, so derived values read the time and cluster their data belongs to.
  const loadedFor = shallowRef<{
    cluster: string | null;
    end: number;
    details: DetailsRef | null;
    viewKey: string;
    scope: string;
    stream: string | null;
  } | null>(null);
  // What each load's object query depends on: a refresh, a new time or another scope changes it.
  const pendingObjects = ref<string | null>(null);
  const loadedObjects = ref<string | null>(null);

  // Nothing cancels a superseded query, so its response is dropped by generation.
  let generation = 0;
  // Separate from generation so a drawer toggle does not discard the deferred event count.
  let countsGeneration = 0;
  // The drawer a details-only load is fetching, so closing it before it lands is still a drawer toggle.
  let detailsTarget: DetailsRef | null | undefined;
  let streamsGeneration = 0;

  const has = (stream: string) => metricStreams.value?.has(stream) ?? false;
  const metricsDetected = computed(() => DETECTION_STREAMS.some((s) => has(s)));

  const detection = computed<Detection>(() => {
    if (streamsError.value) return "error";
    if (!metricStreams.value || !logStreams.value) return "unknown";
    return metricsDetected.value || eventCandidates.value.length > 0 ? "detected" : "undetected";
  });

  const metricClusters = computed(() => {
    const all = new Set<string>();
    for (const series of clusterResults.value.values()) {
      for (const s of series) {
        const c = s.metric.k8s_cluster || s.metric.k8s_cluster_name;
        if (c) all.add(c);
      }
    }
    return [...all].sort((a, b) => a.localeCompare(b));
  });

  const clusters = computed(() =>
    metricClusters.value.length ? metricClusters.value : fallbackClusters.value,
  );

  const effectiveCluster = computed(() => state().cluster ?? clusters.value[0] ?? null);

  const streamFor = (cluster: string | null): string | null => {
    const candidates = eventCandidates.value;
    if (candidates.length <= 1) return candidates[0] ?? null;
    const mapped = cluster ? clusterStreams.value.get(cluster) : undefined;
    // A lookup that began before the candidates changed may map to a stream that is gone.
    if (mapped && candidates.includes(mapped)) return mapped;
    const scoped = candidates.filter((c) => scopedStreams.value.has(c));
    const unknown = scoped.filter((c) => lookupFailed.value.has(lookupName(c))).sort();
    if (unknown.length) return unknown[0];
    if (candidates.includes(EVENTS_STREAM)) return EVENTS_STREAM;
    return scoped[0] ?? candidates[0];
  };
  const eventsStream = computed(() => streamFor(effectiveCluster.value));
  const hasEvents = computed(() => eventsStream.value !== null);
  const eventsScoped = computed(
    () => !!eventsStream.value && scopedStreams.value.has(eventsStream.value),
  );
  // Without a cluster label an event's object may live in another cluster, unless only one exists.
  const eventLinksEnabled = computed(() => eventsScoped.value || metricClusters.value.length === 1);

  const gate = (id: QueryId): "send" | "empty" | "absent" => {
    // P5 also serves ReplicaSet owners, so it does not depend on the pod anchor.
    if (/^P\d+$/.test(id) && id !== "P5" && !has(POD_ANCHOR)) return "absent";
    if (has(QUERY_STREAM[id])) return "send";
    return SPARSE_STREAMS.has(QUERY_STREAM[id]) ? "empty" : "absent";
  };

  const anchorMissing = (view: View): string | null => {
    if (view === "events") return hasEvents.value ? null : EVENTS_STREAM;
    const s = state();
    const anchors = view === "map" ? [MAP_ANCHOR[s.entity]] : VIEW_ANCHORS[view];
    if (!anchors || anchors.some((a) => has(a))) return null;
    return anchors[0];
  };

  const viewIds = (s: K8sUrlState): QueryId[] => {
    if (anchorMissing(s.view)) return [];
    return s.view === "map" ? mapQueries(s.entity, s.group) : [...VIEW_QUERIES[s.view]];
  };

  const neededIds = (s: K8sUrlState): QueryId[] => {
    const ids = new Set<QueryId>([...viewIds(s), "NS1"]);
    if (s.details) for (const id of detailQueries(s.details.kind)) ids.add(id);
    return [...ids];
  };

  const loadStreams = async ({ force = false }: { force?: boolean } = {}) => {
    const gen = ++streamsGeneration;
    try {
      const [metrics, logs]: any[] = await Promise.all([
        getStreams("metrics", false, false, force),
        getStreams("logs", false, false, force),
      ]);
      const logNames = new Set(((logs?.list ?? []) as Array<{ name: string }>).map((s) => s.name));
      const { schemas, dropped } = await readEventSchemas(
        [...logNames].filter(isEventsStream).sort(),
      );
      if (gen !== streamsGeneration) return;
      applyEventSchemas(schemas, dropped);
      metricStreams.value = new Set(
        ((metrics?.list ?? []) as Array<{ name: string }>).map((s) => s.name),
      );
      logStreams.value = logNames;
      streamsError.value = false;
    } catch {
      if (gen !== streamsGeneration) return;
      applyEventSchemas(new Map());
      metricStreams.value = null;
      logStreams.value = null;
      streamsError.value = true;
    }
  };

  // A failed lookup must not read as "no k8s_cluster field", which would run events unscoped.
  // So a candidate that fails is dropped, and only when none is left does the page report the error.
  const readEventSchemas = async (names: string[]) => {
    const outcomes = await mapWithConcurrency(names, CANDIDATE_CONCURRENCY, async (name) => {
      const [outcome] = await Promise.allSettled([
        (async () => {
          const schema: any = await getStream(name, "logs", true);
          return [
            name,
            ((schema?.schema ?? []) as Array<{ name: string }>).map((f) => f.name),
          ] as const;
        })(),
      ]);
      return outcome;
    });
    const failedOutcome = outcomes.find((o): o is PromiseRejectedResult => o.status === "rejected");
    if (failedOutcome && (names.length === 1 || outcomes.every((o) => o.status === "rejected"))) {
      throw failedOutcome.reason;
    }
    const dropped = new Map<string, number | null>();
    outcomes.forEach((o, i) => {
      if (o.status === "rejected") dropped.set(schemaName(names[i]), statusOf(o.reason));
    });
    const schemas = new Map(outcomes.flatMap((o) => (o.status === "fulfilled" ? [o.value] : [])));
    return { schemas, dropped };
  };

  const applyEventSchemas = (
    schemas: Map<string, string[]>,
    dropped: Map<string, number | null> = new Map(),
  ) => {
    setStreamColumns(null);
    for (const [name, columns] of schemas) registerStreamColumns(name, columns);
    const names = [...schemas.keys()];
    const scoped = new Set(
      [...schemas].filter(([, columns]) => columns.includes("k8s_cluster")).map(([name]) => name),
    );
    // Only bridges loadStreams to the next load, which re-resolves the map and may pick another stream.
    const unchanged =
      names.length === eventCandidates.value.length &&
      names.every((n, i) => n === eventCandidates.value[i]) &&
      scoped.size === scopedStreams.value.size &&
      [...scoped].every((n) => scopedStreams.value.has(n));
    eventCandidates.value = names;
    scopedStreams.value = scoped;
    if (!unchanged) {
      clusterStreams.value = new Map();
      lookupFailed.value = new Map();
    }
    schemaFailed.value = dropped;
  };

  // An org switch must never query or render with the previous org's streams or rows.
  const reset = () => {
    generation++;
    countsGeneration++;
    detailsTarget = undefined;
    streamsGeneration++;
    applyEventSchemas(new Map());
    metricStreams.value = null;
    logStreams.value = null;
    streamsError.value = false;
    clusterResults.value = new Map();
    fallbackClusters.value = [];
    results.value = new Map();
    sql.value = new Map();
    detailEventHits.value = null;
    eventCountHits.value = undefined;
    failed.value = new Map();
    pageError.value = null;
    loading.value = false;
    loaded.value = false;
    detailLoading.value = false;
    loadedFor.value = null;
  };

  const instant = (org: string, t: K8sTime, id: QueryId, matchers: ClusterMatchers | null) =>
    queryClient.fetchQuery(k8sInstantQuery(org, id, queryText(id, matchers), t.end, t.relative));

  const sqlRead = (org: string, t: K8sTime, r: SqlRequest) =>
    queryClient.fetchQuery(k8sSqlQuery(org, r.name, r.sql, r.start, r.end, t.relative, r.size));

  const settle = async (
    org: string,
    t: K8sTime,
    ids: QueryId[],
    matchers: ClusterMatchers | null,
    requests: SqlRequest[],
  ): Promise<Settled> => {
    const send = ids.filter((id) => gate(id) === "send");
    const settled = await Promise.allSettled([
      ...send.map((id) => instant(org, t, id, matchers)),
      ...requests.map((r) => sqlRead(org, t, r)),
    ]);
    const out: Settled = {
      results: new Map(),
      sql: new Map(),
      failed: new Map(),
      firstError: null,
      attempted: settled.length,
      updatedAt: Date.now(),
    };
    for (const id of ids) if (gate(id) === "empty") out.results.set(id, []);
    settled.forEach((outcome, i) => {
      const name = i < send.length ? send[i] : requests[i - send.length].name;
      if (outcome.status === "rejected") {
        out.failed.set(name, statusOf(outcome.reason));
        out.firstError ||= outcome.reason?.message || String(outcome.reason);
      } else if (i < send.length) out.results.set(send[i], outcome.value as Series[]);
      else out.sql.set(name, outcome.value as any[]);
    });
    return out;
  };

  const matchersFor = (cluster: string | null, cl: QueryResults): ClusterMatchers => {
    const pick = (ids: QueryId[]) => {
      let label: string | null = null;
      for (const id of ids) {
        for (const s of cl.get(id) ?? []) {
          // An unlabelled family is fetched for every cluster and filtered here instead.
          if (!clusterLabelOf(s.metric)) return null;
          if ((s.metric.k8s_cluster || s.metric.k8s_cluster_name) === cluster) {
            label = label ?? clusterLabelOf(s.metric);
          }
        }
      }
      return label && cluster ? `${label}="${escapeLabel(cluster)}"` : null;
    };
    return { ksm: pick(["CL1N", "CL1P", "CL1D"]), kubelet: pick(["CL2N", "CL2P"]) };
  };

  const resolveClusterStreams = async (org: string, t: K8sTime, gen: number) => {
    const names = eventCandidates.value.filter((c) => scopedStreams.value.has(c));
    // At least the last day, widening with the range but never past a week.
    const start = Math.max(Math.min(t.start, t.end - DAY_US), t.end - LOOKUP_MAX_US);
    const reads = await mapWithConcurrency(names, CANDIDATE_CONCURRENCY, (name) =>
      settle(org, t, [], null, [
        { name: lookupName(name), sql: eventClustersSql(name), start, end: t.end },
      ]),
    );
    const read = {
      sql: new Map(reads.flatMap((r) => [...r.sql])),
      failed: new Map(reads.flatMap((r) => [...r.failed])),
    };
    if (gen !== generation) return;
    const newest = new Map<string, { stream: string; at: number }>();
    for (const name of names) {
      for (const [cluster, at] of parseEventClusters(read.sql.get(lookupName(name)))) {
        const best = newest.get(cluster);
        if (!best || at > best.at) newest.set(cluster, { stream: name, at });
      }
    }
    lookupFailed.value = read.failed;
    clusterStreams.value = new Map([...newest].map(([cluster, { stream }]) => [cluster, stream]));
  };

  const sqlRequests = (s: K8sUrlState, t: K8sTime, cluster: string | null): SqlRequest[] => {
    const stream = streamFor(cluster);
    if (!stream) return [];
    const out: SqlRequest[] = [];
    const window = { start: t.start, end: t.end };
    const hour = { start: t.end - HOUR_US, end: t.end };
    const day = { start: t.end - DAY_US, end: t.end };
    if (!scopedStreams.value.has(stream)) {
      if (s.view === "events") {
        out.push({
          name: "E",
          sql: eventsSql({ cluster: null, namespaces: s.namespaces }, EVENTS_LIMIT, stream),
          ...window,
        });
      }
      return out;
    }
    if (!cluster) return out;
    const scope = { cluster, namespaces: s.namespaces };
    out.push({ name: "EC", sql: eventCountsSql(cluster, stream), ...window });
    const warn = (kind: DetailKind | null) => {
      const info = kind ? KIND_INFO[kind] : null;
      out.push({
        name: `W:${info?.kind ?? "*"}`,
        sql: warningSql(scope, info?.kind ?? null, !!info?.namespaced, stream),
        ...hour,
        size: W_SIZE,
      });
    };
    const objects = (kind: DetailKind) => {
      if (LIST_OBJECT_KINDS.includes(kind)) {
        const sql = objectListSql(kind, cluster, s.namespaces, undefined, stream);
        out.push({ name: `O:${kind}`, sql, ...day });
      }
    };
    const viewKind = LIST_VIEW_KIND[s.view];
    if (!anchorMissing(s.view)) {
      if (s.view === "cluster") {
        warn(null);
        // The Needs attention rows read how long a pod or node has been in its state from the object.
        for (const kind of ["pod", "node"] as const) {
          const sql = objectListSql(kind, cluster, [], OVERVIEW_COLUMNS[kind], stream);
          out.push({ name: `O:${kind}`, sql, ...day });
        }
      }
      if (s.view === "map") {
        const kind = s.entity === "nodes" ? "node" : "pod";
        warn(kind);
        const sql = objectListSql(kind, cluster, s.namespaces, MAP_COLUMNS[kind], stream);
        out.push({ name: `O:${kind}`, sql, ...day });
      }
      if (viewKind) {
        warn(viewKind);
        objects(viewKind);
      }
    }
    if (s.view === "events") {
      out.push({ name: "E", sql: eventsSql(scope, EVENTS_LIMIT, stream), ...window });
    }
    if (s.view === "workloads") {
      out.push({ name: "E", sql: eventsSql(scope, RECENT_EVENTS_LIMIT, stream), ...window });
    }
    if (s.details) {
      const kind = s.details.kind;
      warn(kind);
      if (DETAIL_WITH_PODS.has(kind)) warn("pod");
    }
    return dedupe(out);
  };

  const detailRequests = (
    s: K8sUrlState,
    t: K8sTime,
    cluster: string | null,
    row: AnyRow | null,
    phase: "object" | "events",
  ): SqlRequest[] => {
    const d = s.details;
    const stream = streamFor(cluster);
    if (!d || !stream || !scopedStreams.value.has(stream) || !cluster) return [];
    if (phase === "object") {
      if (d.kind === "pod" && !row?.uid) return [];
      return [
        {
          name: "O1obj",
          sql: objectDetailSql(d.kind, cluster, { ...d, uid: row?.uid ?? null }, stream),
          start: t.end - DAY_US,
          end: t.end,
        },
      ];
    }
    return [
      {
        name: "DE",
        sql: detailEventsSql(cluster, { ...d, uid: row?.uid ?? null }, stream),
        start: t.start,
        end: t.end,
      },
    ];
  };

  // A drawer open/close/switch on a committed page must not redo the page's queries.
  const isDetailsOnly = (s: K8sUrlState, t: K8sTime, cluster: string | null) => {
    const prior = loadedFor.value;
    if (loading.value || !loaded.value || pageError.value !== null || !prior) return false;
    if (prior.end !== t.end || prior.cluster !== cluster) return false;
    if (prior.scope !== scopeKeyOf(s, cluster)) return false;
    const shown = detailsTarget === undefined ? prior.details : detailsTarget;
    return encodeDetailsOrNull(shown) !== encodeDetailsOrNull(s.details);
  };

  const loadDetailsOnly = async (
    gen: number,
    org: string,
    t: K8sTime,
    s: K8sUrlState,
    cluster: string | null,
    prior: NonNullable<typeof loadedFor.value>,
  ) => {
    const plan = (d: DetailsRef | null) => {
      const at = { ...s, details: d };
      return {
        ids: neededIds(at),
        requests: sqlRequests(at, t, cluster).filter(notCounts),
      };
    };
    detailsTarget = s.details;
    const old = plan(prior.details);
    const next = plan(s.details);
    const keep = new Set<string>([...next.ids, ...next.requests.map((r) => r.name)]);
    const drop = new Set<string>(["O1obj", "DE", ...old.ids, ...old.requests.map((r) => r.name)]);
    for (const name of keep) drop.delete(name);
    const without = <K extends string, V>(m: Map<K, V>) =>
      new Map([...m].filter(([k]) => !drop.has(k)));
    detailEventHits.value = null;
    const commitScope = (r: QueryResults, q: Map<string, any[]>, f: Map<string, number | null>) => {
      results.value = r;
      sql.value = q;
      failed.value = f;
      loadedFor.value = { ...prior, details: s.details, viewKey: viewKeyOf(s) };
    };
    if (!s.details) {
      commitScope(without(results.value), without(sql.value), without(failed.value));
      detailLoading.value = false;
      return;
    }
    detailLoading.value = true;
    const missingIds = next.ids.filter((id) => !results.value.has(id));
    const missingSql = next.requests.filter((r) => !sql.value.has(r.name));
    const earlyObject =
      s.details.kind !== "pod"
        ? settle(org, t, [], null, detailRequests(s, t, cluster, null, "object"))
        : null;
    const extra = await settle(
      org,
      t,
      missingIds,
      matchersFor(cluster, clusterResults.value),
      missingSql,
    );
    if (gen !== generation) return;
    commitScope(
      new Map([...without(results.value), ...extra.results]),
      new Map([...without(sql.value), ...extra.sql]),
      new Map([
        ...[...without(failed.value)].filter(
          ([k]) => !extra.results.has(k as QueryId) && !extra.sql.has(k),
        ),
        ...extra.failed,
      ]),
    );
    const detail = s.details;
    const rowOf = () =>
      findRow(
        inventory.value,
        detail.kind,
        rowKey(detail.kind, detail.cluster, detail.namespace, detail.name),
      );
    const obj =
      (await earlyObject) ??
      (await settle(org, t, [], null, detailRequests(s, t, cluster, rowOf(), "object")));
    if (gen !== generation) return;
    mergeSql(obj);
    const events = await settle(org, t, [], null, detailRequests(s, t, cluster, rowOf(), "events"));
    if (gen !== generation) return;
    detailEventHits.value = events.sql.get("DE") ?? null;
    if (events.failed.size) failed.value = new Map([...failed.value, ...events.failed]);
    const parts = [extra, obj, events];
    const attempted = parts.reduce((n, p) => n + p.attempted, 0);
    // Every drawer request failing is an outage, which the page reports with its retry like a full load does.
    if (attempted > 0 && parts.reduce((n, p) => n + p.failed.size, 0) === attempted) {
      fail(parts.find((p) => p.firstError)?.firstError ?? null);
      return;
    }
    detailLoading.value = false;
  };

  const load = async ({ force = false }: { force?: boolean } = {}) => {
    if (detection.value !== "detected") return;
    const org = orgId();
    const t = time();
    const s = state();
    const resolved = s.cluster ?? clusters.value[0] ?? null;
    const detailsOnly = !force && isDetailsOnly(s, t, resolved);
    const gen = ++generation;
    if (detailsOnly) return loadDetailsOnly(gen, org, t, s, resolved, loadedFor.value!);
    const countsGen = ++countsGeneration;
    detailsTarget = undefined;
    loading.value = true;
    detailLoading.value = !!s.details;
    if (force) {
      await queryClient.invalidateQueries({ queryKey: k8sKeys.all(org), refetchType: "none" });
      refreshNonce.value++;
    }
    const objectsKey = JSON.stringify([
      s.view,
      s.entity,
      effectiveCluster.value,
      s.entity === "pods" ? s.namespaces : [],
      t.end,
      refreshNonce.value,
    ]);
    pendingObjects.value = objectsKey;
    // The cluster queries do not depend on the lookup, so they run while it resolves.
    const lookup =
      eventCandidates.value.length > 1 ? resolveClusterStreams(org, t, gen) : Promise.resolve();
    const clPending = settle(
      org,
      t,
      CLUSTER_QUERIES.filter((id) => has(QUERY_STREAM[id])),
      null,
      [],
    );
    // SQL needs only the cluster name, so a cluster already in the URL lets it overlap the cluster queries.
    const planEarly = (cluster: string) => {
      const stream = streamFor(cluster);
      const requests = sqlRequests(s, t, cluster);
      return {
        stream,
        requests,
        batch: settle(org, t, [], null, requests.filter(notCounts)),
        // Kept out of the page batch so a drawer read cannot mask every list query failing.
        object:
          s.details && s.details.kind !== "pod"
            ? settle(org, t, [], null, detailRequests(s, t, cluster, null, "object"))
            : null,
      };
    };
    // A mapped cluster is planned before the lookup lands; one it moves to another stream is re-planned below.
    const mapped = s.cluster ? clusterStreams.value.get(s.cluster) : undefined;
    let plan =
      s.cluster &&
      (eventCandidates.value.length <= 1 || (mapped && eventCandidates.value.includes(mapped)))
        ? planEarly(s.cluster)
        : null;
    await lookup;
    if (gen !== generation) return;
    if (s.cluster && plan?.stream !== streamFor(s.cluster)) plan = planEarly(s.cluster);
    const plannedStream = plan?.stream ?? null;
    const planned = plan?.requests ?? null;
    const early = plan?.batch ?? null;
    const earlyObject = plan?.object ?? null;
    const cl = await clPending;
    if (gen !== generation) return;
    // Without the cluster list nothing can be scoped, so no rows are shown rather than every cluster's.
    if (cl.failed.size > 0 && cl.results.size === 0) {
      fail(cl.firstError);
      return;
    }
    clusterResults.value = cl.results;
    const listed = metricClusters.value;
    const [only] = eventCandidates.value;
    if (!listed.length && eventCandidates.value.length > 1) {
      fallbackClusters.value = [...clusterStreams.value.keys()].sort((a, b) => a.localeCompare(b));
    } else if (!listed.length && only && scopedStreams.value.has(only)) {
      const fb = await settle(org, t, [], null, [
        { name: "CLF", sql: clusterFallbackSql(only), start: t.end - DAY_US, end: t.end },
      ]);
      if (gen !== generation) return;
      fallbackClusters.value = [
        ...new Set((fb.sql.get("CLF") ?? []).map((h: any) => String(h.c ?? "")).filter(Boolean)),
      ].sort((a, b) => a.localeCompare(b));
    }
    const cluster = s.cluster ?? clusters.value[0] ?? null;
    const stream = plannedStream ?? streamFor(cluster);
    const requests = planned ?? sqlRequests(s, t, cluster);
    const blocking = requests.filter(notCounts);
    // Same cluster as the early batch, so its SQL is already in flight and only the PromQL is left.
    const main = early
      ? mergeSettled(
          await settle(org, t, neededIds(s), matchersFor(cluster, cl.results), []),
          await early,
        )
      : await settle(org, t, neededIds(s), matchersFor(cluster, cl.results), blocking);
    if (gen !== generation) return;
    if (main.attempted > 0 && main.failed.size === main.attempted) {
      fail(main.firstError);
      return;
    }
    commit(main, cluster, t, s, stream);
    loadedObjects.value = objectsKey;
    const counts = requests.filter((r) => r.name === "EC");
    if (!counts.length) eventCountHits.value = undefined;
    else {
      void settle(org, t, [], null, counts).then((ec) => {
        if (countsGen !== countsGeneration) return;
        eventCountHits.value = ec.sql.get("EC");
        if (ec.failed.size) failed.value = new Map([...failed.value, ...ec.failed]);
      });
    }
    const detail = s.details;
    if (detail) {
      const row = findRow(
        inventory.value,
        detail.kind,
        rowKey(detail.kind, detail.cluster, detail.namespace, detail.name),
      );
      // A non-pod object needs no row, so the early batch has already read it.
      const obj =
        (await earlyObject) ??
        (await settle(org, t, [], null, detailRequests(s, t, cluster, row, "object")));
      if (gen !== generation) return;
      mergeSql(obj);
      const enriched = findRow(
        inventory.value,
        detail.kind,
        rowKey(detail.kind, detail.cluster, detail.namespace, detail.name),
      );
      const events = await settle(
        org,
        t,
        [],
        null,
        detailRequests(s, t, cluster, enriched, "events"),
      );
      if (gen !== generation) return;
      detailEventHits.value = events.sql.get("DE") ?? null;
      if (events.failed.size) failed.value = new Map([...failed.value, ...events.failed]);
    }
    detailLoading.value = false;
  };

  const fail = (error: string | null) => {
    pageError.value = error;
    results.value = new Map();
    sql.value = new Map();
    detailEventHits.value = null;
    eventCountHits.value = undefined;
    failed.value = new Map();
    loading.value = false;
    detailLoading.value = false;
  };

  const commit = (
    main: Settled,
    cluster: string | null,
    t: K8sTime,
    s: K8sUrlState,
    stream: string | null,
  ) => {
    pageError.value = null;
    results.value = main.results;
    sql.value = main.sql;
    detailEventHits.value = null;
    // The last count stays until the new one lands; another cluster's count never shows.
    if (loadedFor.value?.cluster !== cluster) eventCountHits.value = undefined;
    failed.value = new Map([...main.failed, ...lookupFailed.value, ...schemaFailed.value]);
    loadedFor.value = {
      cluster,
      end: t.end,
      details: s.details,
      viewKey: viewKeyOf(s),
      scope: scopeKeyOf(s, cluster),
      stream,
    };
    lastUpdatedAt.value = main.updatedAt;
    loading.value = false;
    loaded.value = true;
  };

  const mergeSql = (extra: Settled) => {
    sql.value = new Map([...sql.value, ...extra.sql]);
    if (extra.failed.size) failed.value = new Map([...failed.value, ...extra.failed]);
  };

  const warnings = computed(() => {
    const cluster = loadedFor.value?.cluster ?? "";
    const end = loadedFor.value?.end ?? 0;
    const seen = new Map<string, WarningEvent>();
    let truncated = false;
    for (const [name, hits] of sql.value) {
      if (!name.startsWith("W:")) continue;
      const parsed = parseWarnings(hits, cluster);
      truncated ||= parsed.truncated;
      for (const row of parsed.rows) {
        // The hour is the window W asked for; anything older is not current trouble.
        if (row.lastSeen < end - HOUR_US) continue;
        seen.set(`${row.kind}|${row.namespace}|${row.name}|${row.uid}`, row);
      }
    }
    return { rows: [...seen.values()], truncated };
  });

  const eventCounts = computed(() => parseEventCounts(eventCountHits.value));

  // Parsed once per hits array: the inventory, banners and drawer all read them, across drawer merges.
  const parsed = new WeakMap<any[], ObjectRecord[]>();
  const objectRecords = computed(() => {
    const out = new Map<string, ObjectRecord[]>();
    for (const [name, hits] of sql.value) {
      if (!name.startsWith("O:") && name !== "O1obj") continue;
      let records = parsed.get(hits);
      if (!records) parsed.set(hits, (records = parseObjects(hits)));
      out.set(name, records);
    }
    return out;
  });

  const inventory = computed(() => {
    const inv = buildInventory(results.value);
    const cluster = loadedFor.value?.cluster ?? "";
    for (const [name, records] of objectRecords.value) {
      if (name.startsWith("O:")) joinObjects(inv, name.slice(2) as DetailKind, cluster, records);
    }
    const detailKind = loadedFor.value?.details?.kind;
    const one = objectRecords.value.get("O1obj");
    if (detailKind && one) joinObjects(inv, detailKind, cluster, one);
    attachWarningEvents(inv, warnings.value.rows);
    return inv;
  });

  const events = computed<EventRow[]>(() => parseEvents(sql.value.get("E") ?? []));

  const eventsCapped = computed(() => (sql.value.get("E") ?? []).length >= EVENTS_LIMIT);

  // A drawer swapped in place must not show the previous object's data while its own loads.
  const detailCurrent = computed(() => {
    const loadedDetails = loadedFor.value?.details;
    const current = state().details;
    return !!loadedDetails && !!current && encodeDetails(loadedDetails) === encodeDetails(current);
  });

  const detailEvents = computed<EventRow[] | null>(() => {
    const hits = detailEventHits.value;
    return hits && detailCurrent.value ? parseEvents(hits) : null;
  });

  const objectsPending = computed(
    () => loading.value && pendingObjects.value !== loadedObjects.value,
  );

  // Rows on screen belong to another view or scope until the current one commits.
  const viewStale = computed(() => loadedFor.value?.viewKey !== viewKeyOf(state()));

  const eventsEmpty = computed(() => {
    const at = loadedFor.value;
    if (!at?.stream || !at.cluster || loading.value || viewStale.value) return null;
    if (!sql.value.has("E")) return null;
    return events.value.length ? null : { cluster: at.cluster, stream: at.stream };
  });

  const detailEventsFailed = computed(() => detailCurrent.value && failed.value.has("DE"));

  const detailObserved = computed(
    () => detailCurrent.value && (objectRecords.value.get("O1obj") ?? []).some((r) => !r.deleted),
  );

  const namespaceOptions = computed(() => {
    const names = new Set(state().namespaces);
    for (const row of inventory.value.namespaces) {
      if (row.cluster === effectiveCluster.value) names.add(row.name);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  });

  const forbidden = computed(() => {
    const s = state();
    const anchors = s.view === "map" ? [MAP_ANCHOR[s.entity]] : (VIEW_ANCHORS[s.view] ?? []);
    for (const [name, status] of failed.value) {
      if (status !== 403) continue;
      if (name === "E" && s.view === "events") return true;
      if (anchors.includes(QUERY_STREAM[name as QueryId])) return true;
    }
    return false;
  });

  const banners = computed<K8sBanner[]>(() => {
    if (!metricStreams.value) return [];
    const s = state();
    const out: K8sBanner[] = [];
    for (const id of viewIds(s)) {
      if (familyOf(id) === "kubeletstats" && !has(QUERY_STREAM[id])) {
        out.push({
          id: `usage-${QUERY_STREAM[id]}`,
          key: "infra.k8s2.usageMissing",
          params: { stream: QUERY_STREAM[id] },
          variant: "warning",
        });
      }
    }
    for (const family of inventory.value.unlabelledFamilies) {
      out.push({
        id: `no-cluster-${family}`,
        key: "infra.k8s2.noClusterLabelScoped",
        params: { family },
        variant: "warning",
      });
    }
    if (failed.value.size > 0) {
      out.push({ id: "partial-failure", key: "infra.k8s2.partialFailure", variant: "warning" });
    }
    if (warnings.value.truncated) {
      out.push({
        id: "warnings-truncated",
        key: "infra.k8s2.warningsIncomplete",
        variant: "warning",
      });
    }
    const kind = LIST_VIEW_KIND[s.view];
    const objects = kind ? objectRecords.value.get(`O:${kind}`) : undefined;
    if (objects && objects.every((r) => r.deleted)) {
      out.push({
        id: "objects-not-observed",
        key: "infra.k8s2.objectsNotObserved",
        variant: "info",
      });
    }
    return [...new Map(out.map((b) => [b.id, b])).values()];
  });

  return {
    detection,
    metricsDetected,
    hasEvents,
    eventsScoped,
    eventsStream,
    eventsEmpty,
    eventLinksEnabled,
    loading,
    loaded,
    detailLoading,
    pageError,
    lastUpdatedAt,
    refreshNonce,
    results,
    sql,
    failed,
    forbidden,
    clusters,
    clusterResults,
    metricClusters,
    effectiveCluster,
    inventory,
    warnings,
    eventCounts,
    events,
    eventsCapped,
    detailEvents,
    detailEventsFailed,
    detailObserved,
    viewStale,
    objectsPending,
    namespaceOptions,
    banners,
    has,
    anchorMissing,
    loadStreams,
    load,
    reset,
  };
}

function viewKeyOf(s: K8sUrlState) {
  const byNode = s.view === "map" && groupsPodsByNode(s.entity, s.group);
  return JSON.stringify([s.view, s.cluster, s.namespaces, s.entity, byNode]);
}

// The drawer can set the cluster the page defaulted to, which is not a scope change.
function scopeKeyOf(s: K8sUrlState, cluster: string | null) {
  return viewKeyOf({ ...s, cluster });
}

const encodeDetailsOrNull = (d: DetailsRef | null) => (d ? encodeDetails(d) : null);

const notCounts = (r: SqlRequest) => r.name !== "EC";

function mergeSettled(a: Settled, b: Settled): Settled {
  return {
    results: new Map([...a.results, ...b.results]),
    sql: new Map([...a.sql, ...b.sql]),
    failed: new Map([...a.failed, ...b.failed]),
    firstError: a.firstError ?? b.firstError,
    attempted: a.attempted + b.attempted,
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
  };
}

function dedupe(requests: SqlRequest[]): SqlRequest[] {
  return [...new Map(requests.map((r) => [r.name, r])).values()];
}
