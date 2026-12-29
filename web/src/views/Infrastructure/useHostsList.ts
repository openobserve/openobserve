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

// The picker's END anchors every value; its full range only bounds last-seen and which hosts are listed.

import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from "vue";
import searchService from "@/services/search";
import useHttpStreaming from "@/composables/useStreamingSearch";
import {
  HOSTS_CORES_QUERY,
  HOSTS_CPU_QUERY,
  HOSTS_DISK_TOTAL_QUERY,
  HOSTS_DISK_USED_QUERY,
  HOSTS_LAST_SEEN_LIMIT,
  HOSTS_LIVENESS_QUERY,
  HOSTS_LOAD_QUERY,
  HOSTS_LOAD_TREND_QUERY,
  HOSTS_MEMORY_USAGE_QUERY,
  HOSTS_MEMORY_UTILIZATION_QUERY,
  NODE_CPU_STREAM,
  NODE_INFO_STREAM,
  POD_NODES_LIMIT,
  hostsLastSeenSql,
  namesCluster,
  nodeCloudsSql,
  podNodesSql,
} from "./hostsQueries";
import { osName } from "./hostsFormat";
import {
  joinHosts,
  silenceUs,
  type HostRow,
  type HostStatus,
  type HostsAnswers,
  type LastSeenHit,
  type NodeCloudHit,
  type PodNodeHit,
  type VectorEntry,
} from "./hostsModel";
import {
  TREND_STEP,
  joinTrends,
  trendWindow,
  type LoadTrend,
  type RangeSeries,
  type TrendState,
} from "./hostsLoadTrend";
import { loadStreamColumns, streamRows, streamSeries } from "./hostsStreams";

export interface HostsRefreshArgs {
  orgId: string;
  start: number;
  end: number;
}

export interface HostsSort {
  by: string;
  desc: boolean;
}

export interface FacetCount<T extends string = string> {
  value: T;
  count: number;
}

export interface HostsFacet {
  /** False with none picked and fewer than two values; OS needs only one, so it stays findable. */
  visible: boolean;
  options: FacetCount[];
}

type LateAnswers = Pick<HostsAnswers, "nodeClouds" | "podNodes">;

export type HostsFacetId = "cloud" | "kubernetes" | "os";

export interface HostsFacets {
  /** Hosts under every filter but Status, the count of its All choice. */
  total: number;
  status: FacetCount<HostStatus>[];
  cloud: HostsFacet;
  kubernetes: HostsFacet;
  os: HostsFacet;
}

/** The sizes OTable's pager offers. */
const PAGE_SIZES = [20, 50, 100, 250, 500];

export const DEFAULT_PAGE_SIZE = 50;

const NAME_FILTER_DEBOUNCE_MS = 300;

const DEFAULT_SORT: HostsSort = { by: "cpu", desc: true };

// Ascending silence: the host that went quiet last comes first.
const INACTIVE_SORT: HostsSort = { by: "status", desc: false };

const NO_LATE: LateAnswers & { orgId: string } = { orgId: "", nodeClouds: [], podNodes: [] };

const NO_BANNERS = { liveness: false, lastSeen: false, capped: false, partial: false };

/** The Cloud filter's value for a host no cloud is known for. */
export const CLOUD_NOT_REPORTED = "not-reported";

export const validPageSize = (size: number) =>
  PAGE_SIZES.includes(size) ? size : DEFAULT_PAGE_SIZE;

export function useHostsList() {
  const stream = useHttpStreaming();

  const rows = shallowRef<HostRow[]>([]);
  /** The window the rows were read for; null until a load succeeds. */
  const loadedRange = shallowRef<{ start: number; end: number } | null>(null);
  const banners = ref({ ...NO_BANNERS });
  const pageError = ref<string | null>(null);
  const trendAnswer = shallowRef<{
    series: RangeSeries[];
    startUs: number;
    rawFleet: boolean;
  } | null>(null);
  /** From the rows on show, since a late node name can change a row's key. */
  const trends = computed<Map<string, LoadTrend>>(() =>
    trendAnswer.value
      ? joinTrends(rows.value, trendAnswer.value.series, trendAnswer.value)
      : new Map(),
  );
  const trendState = ref<TrendState>("idle");
  /** The Load 15m query failed, so a missing value does not mean a silent host. */
  const loadFailed = ref(false);
  /** An org's first names or clouds may still land, so a filter that matches nothing yet may match later. */
  const settling = ref(false);

  const nameFilter = ref("");
  /** One status, or "" for all. */
  const statusFilter = ref("");
  const cloudFilter = ref<string[]>([]);
  /** "yes" for a Kubernetes node, "no" for any other host. */
  const kubernetesFilter = ref<string[]>([]);
  const osFilter = ref<string[]>([]);
  /** The field the user sorted by; null leaves the choice to the list. */
  const sortBy = ref<string | null>(null);
  const sortDesc = ref(true);
  const page = ref(1);
  const pageSize = ref(DEFAULT_PAGE_SIZE);

  let generation = 0;
  let requests = new AbortController();

  /** What the rows on show were joined from; null until the running refresh shows its own. */
  let answers: Omit<HostsAnswers, keyof LateAnswers> | null = null;
  /** Outlives a refresh, so rows keep their names and clouds until its own late answers land. */
  let late = NO_LATE;

  const supersede = () => {
    requests.abort();
    requests = new AbortController();
    answers = null;
    return { gen: ++generation, signal: requests.signal };
  };

  const loadTrend = async (
    { orgId, end }: HostsRefreshArgs,
    rawFleet: boolean,
    { gen, signal }: { gen: number; signal: AbortSignal },
  ) => {
    const range = trendWindow(end);
    trendState.value = "loading";
    try {
      const series = await streamSeries(
        stream,
        { orgId, ...range, query: HOSTS_LOAD_TREND_QUERY, step: TREND_STEP },
        signal,
      );
      if (gen !== generation) return;
      trendAnswer.value = { series, startUs: range.start, rawFleet };
      trendState.value = "ready";
    } catch {
      if (gen === generation) trendState.value = "error";
    }
  };

  const landLate = (gen: number, found: Partial<LateAnswers>) => {
    if (gen !== generation) return;
    late = { ...late, ...found };
    if (answers) rows.value = joinHosts({ ...answers, ...late }).rows;
  };

  /** Reads the provider ID of every node, which names the cloud of a host that does not. */
  const fillClouds = async (
    { orgId, start, end }: HostsRefreshArgs,
    { gen, signal }: { gen: number; signal: AbortSignal },
  ) => {
    try {
      if (!namesCluster(await loadStreamColumns(orgId))) return;
      const sql = nodeCloudsSql(await loadStreamColumns(orgId, NODE_INFO_STREAM));
      if (!sql) return;
      const { hits } = await streamRows<NodeCloudHit>(
        stream,
        { orgId, start, end, sql, size: HOSTS_LAST_SEEN_LIMIT },
        signal,
      );
      landLate(gen, { nodeClouds: hits });
    } catch {
      // The rows only lack a cloud, so the list stays as it is.
    }
  };

  /** Names the nodes of Kubernetes rows whose own samples name none, then joins the list again. */
  const fillNodes = async (
    { orgId, start, end }: HostsRefreshArgs,
    ownRows: HostRow[],
    { gen, signal }: { gen: number; signal: AbortSignal },
  ) => {
    const pods = ownRows
      .filter((row) => row.kubernetes && !row.k8s_node_name)
      .flatMap((row) => row.hostNames)
      // By name, not by last sample: with more pods than the limit, each refresh would name different rows.
      .sort(
        (a, b) =>
          Number(b.status === "ACTIVE") - Number(a.status === "ACTIVE") ||
          a.host_name.localeCompare(b.host_name),
      )
      .slice(0, POD_NODES_LIMIT)
      .map((pod) => pod.host_name);
    if (!pods.length) return;
    try {
      const sql = podNodesSql(pods, await loadStreamColumns(orgId, NODE_CPU_STREAM));
      if (!sql) return;
      const { hits } = await streamRows<PodNodeHit>(
        stream,
        { orgId, start, end, sql, size: HOSTS_LAST_SEEN_LIMIT },
        signal,
      );
      landLate(gen, { podNodes: hits });
    } catch {
      // The rows only lack a name and a cloud, so the list stays as it is.
    }
  };

  const refresh = async (args: HostsRefreshArgs) => {
    const { orgId, start, end } = args;
    const run = supersede();
    if (late.orgId !== orgId) {
      late = { ...NO_LATE, orgId };
      settling.value = true;
    }
    // Values are the latest sample at the window's END: /api/v1/query takes no range, and this engine
    // cannot evaluate the subquery that wrapping `irate` in max_over_time needs.
    const instant = (query: string) =>
      searchService.metrics_query({
        org_identifier: orgId,
        // metrics_query interpolates the query RAW into the URL, so encode here.
        query: encodeURIComponent(query),
        end_time: end,
        signal: run.signal,
      });
    const readLastSeen = async () => {
      // Fails with the schema: without the machine id a restarted host's old pod would read as a second host.
      const columns = await loadStreamColumns(orgId);
      return streamRows<LastSeenHit>(
        stream,
        { orgId, start, end, sql: hostsLastSeenSql(columns), size: HOSTS_LAST_SEEN_LIMIT },
        run.signal,
      );
    };
    // Not awaited: this read can take far longer than the rest.
    const clouds = fillClouds(args, run);
    const [lastSeen, liveness, load, ...metrics] = await Promise.allSettled([
      readLastSeen(),
      instant(HOSTS_LIVENESS_QUERY),
      instant(HOSTS_LOAD_QUERY),
      instant(HOSTS_CPU_QUERY),
      instant(HOSTS_MEMORY_UTILIZATION_QUERY),
      instant(HOSTS_MEMORY_USAGE_QUERY),
      instant(HOSTS_DISK_USED_QUERY),
      instant(HOSTS_DISK_TOTAL_QUERY),
      instant(HOSTS_CORES_QUERY),
    ]);
    if (run.gen !== generation) return;

    trendAnswer.value = null;
    trendState.value = "idle";
    loadFailed.value = load.status === "rejected";
    const failed = [lastSeen, liveness, load, ...metrics].every((r) => r.status === "rejected");
    if (failed) {
      // The retry is a first load again.
      late = NO_LATE;
      settling.value = false;
      rows.value = [];
      loadedRange.value = null;
      banners.value = { ...NO_BANNERS };
      pageError.value = (liveness as PromiseRejectedResult).reason?.message ?? "error";
      return;
    }

    const [cpu, memUtilization, memUsage, diskUsed, diskTotal, cores] = metrics.map(vectorOf);
    const { hits, partial } =
      lastSeen.status === "fulfilled" ? lastSeen.value : { hits: [], partial: false };
    const capped = hits.length >= HOSTS_LAST_SEEN_LIMIT;
    const livenessFailed = liveness.status === "rejected";
    answers = {
      start,
      end,
      livenessFailed,
      liveness: vectorOf(liveness),
      lastSeen: hits,
      cut: capped || partial,
      cpu,
      memUtilization,
      memUsage,
      diskUsed,
      diskTotal,
      load: vectorOf(load),
      cores,
    };
    const joined = joinHosts({ ...answers, ...late });
    // A name known only from the last lookup is asked for again, or it could never change.
    const ownRows = late.podNodes.length
      ? joinHosts({ ...answers, ...late, podNodes: [] }).rows
      : joined.rows;
    pageError.value = null;
    banners.value = {
      liveness: livenessFailed,
      lastSeen: lastSeen.status === "rejected",
      capped,
      partial,
    };
    loadedRange.value = { start, end };
    rows.value = joined.rows;
    // Not awaited: the table must never wait for, or fail with, the trend or the node names.
    if (joined.rows.length) void loadTrend(args, joined.rawFleet, run);
    void Promise.all([clouds, fillNodes(args, ownRows, run)]).then(() => {
      if (run.gen === generation) settling.value = false;
    });
  };

  /** Drops the fleet and every request in flight, for a switch to another org. */
  const reset = () => {
    supersede();
    late = NO_LATE;
    settling.value = false;
    rows.value = [];
    loadedRange.value = null;
    banners.value = { ...NO_BANNERS };
    pageError.value = null;
    trendAnswer.value = null;
    trendState.value = "idle";
    loadFailed.value = false;
  };

  const debouncedName = ref("");
  let nameTimer: ReturnType<typeof setTimeout> | null = null;
  const stopNameTimer = () => {
    if (nameTimer) clearTimeout(nameTimer);
  };
  watch(nameFilter, (value) => {
    stopNameTimer();
    nameTimer = setTimeout(() => {
      debouncedName.value = value;
    }, NAME_FILTER_DEBOUNCE_MS);
  });

  onScopeDispose(() => {
    stopNameTimer();
    supersede();
  });

  const picked: Record<HostsFacetId, Ref<string[]>> = {
    cloud: cloudFilter,
    kubernetes: kubernetesFilter,
    os: osFilter,
  };

  const facetValue: Record<HostsFacetId, (row: HostRow) => string | null> = {
    // Null while a node's cloud may still land: it is not known to be missing yet.
    cloud: (row) => row.cloud ?? (settling.value && row.kubernetes ? null : CLOUD_NOT_REPORTED),
    kubernetes: (row) => (row.kubernetes ? "yes" : "no"),
    os: (row) => row.os_type,
  };

  // The Status chips are hidden while liveness is down, and a filter nobody can see must not apply.
  const activeStatus = computed(() => (banners.value.liveness ? "" : statusFilter.value));

  const rowsUnder = (except?: HostsFacetId | "status") => {
    const name = debouncedName.value.trim().toLowerCase();
    const named = (text: string) => text.toLowerCase().includes(name);
    return rows.value.filter((row) => {
      if (name && !named(row.display_name) && !row.hostNames.some((pod) => named(pod.host_name)))
        return false;
      if (except !== "status" && activeStatus.value && row.status !== activeStatus.value)
        return false;
      return (Object.keys(picked) as HostsFacetId[]).every(
        (id) =>
          id === except ||
          !picked[id].value.length ||
          picked[id].value.includes(facetValue[id](row) ?? ""),
      );
    });
  };

  const facetOf = (id: HostsFacetId): HostsFacet => {
    const chosen = picked[id].value;
    const valuesIn = (list: HostRow[]) =>
      list.map(facetValue[id]).filter((value): value is string => !!value);
    const fleet = new Set(valuesIn(rows.value));
    const counts = new Map([...fleet, ...chosen].map((value) => [value, 0]));
    for (const value of valuesIn(rowsUnder(id))) counts.set(value, (counts.get(value) ?? 0) + 1);
    return {
      visible: fleet.size > (id === "os" ? 0 : 1) || chosen.length > 0,
      options: [...counts].map(([value, count]) => ({ value, count })),
    };
  };

  const facets = computed<HostsFacets>(() => {
    const underOthers = rowsUnder("status");
    const statusCount = (value: HostStatus) => ({
      value,
      count: underOthers.filter((row) => row.status === value).length,
    });
    const status = [statusCount("ACTIVE"), statusCount("INACTIVE")];
    // UNKNOWN is a choice only while a host has it or a link picked it.
    const unknown = rows.value.some((row) => row.status === "UNKNOWN");
    if (unknown || statusFilter.value === "UNKNOWN") status.push(statusCount("UNKNOWN"));
    return {
      total: underOthers.length,
      status,
      cloud: facetOf("cloud"),
      kubernetes: facetOf("kubernetes"),
      os: facetOf("os"),
    };
  });

  const fleetSize = computed(() => rows.value.length);

  const multiCluster = computed(
    () => new Set(rows.value.map((row) => row.cluster).filter(Boolean)).size > 1,
  );

  const filterCount = computed(
    () =>
      Object.values(picked).filter((values) => values.value.length).length +
      (activeStatus.value ? 1 : 0),
  );

  const filtered = computed(() => !!nameFilter.value || filterCount.value > 0);

  const clearFilters = () => {
    nameFilter.value = "";
    debouncedName.value = "";
    statusFilter.value = "";
    for (const values of Object.values(picked)) values.value = [];
  };

  const activeSort = computed<HostsSort>(() => {
    if (sortBy.value) return { by: sortBy.value, desc: sortDesc.value };
    return activeStatus.value === "INACTIVE" ? INACTIVE_SORT : DEFAULT_SORT;
  });

  const filteredRows = computed(() => {
    const { by, desc } = activeSort.value;
    const end = loadedRange.value?.end ?? 0;
    const sortValue = (row: HostRow) => {
      // A raw {thread} count is incomparable across a fleet of 1 to 32 cores, so Load ranks per core.
      if (by === "load") return row.loadPerCore ?? row.load;
      if (by === "os_type") return row.os_type && osName(row.os_type);
      if (by === "status") return silenceUs(row, end);
      return row[by as keyof HostRow];
    };
    const dir = desc ? -1 : 1;
    return rowsUnder().sort((a, b) => {
      const av = sortValue(a);
      const bv = sortValue(b);
      // A blanked sort column sorts last regardless of direction.
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
      return String(av).localeCompare(String(bv)) * dir;
    });
  });

  const pagedRows = computed(() =>
    filteredRows.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value),
  );

  const setPageSize = (size: number) => {
    pageSize.value = validPageSize(size);
    page.value = 1;
  };

  // A refresh or filter that shrinks the list must never strand the pager on an empty page. Before the
  // first load, or while names and clouds are on their way, a page from the link has to survive a short list.
  const clampPage = () => {
    if (!loadedRange.value || settling.value) return;
    const lastPage = Math.max(1, Math.ceil(filteredRows.value.length / pageSize.value));
    if (page.value > lastPage) page.value = lastPage;
  };
  // After the page's own watchers, or a filter change would land on the last page instead of the first.
  watch([filteredRows, pageSize, settling], clampPage, { flush: "post" });

  return {
    rows,
    loadedRange,
    filteredRows,
    pagedRows,
    facets,
    fleetSize,
    multiCluster,
    banners,
    pageError,
    trends,
    trendState,
    loadFailed,
    settling,
    nameFilter,
    statusFilter,
    cloudFilter,
    kubernetesFilter,
    osFilter,
    filterCount,
    filtered,
    clearFilters,
    sortBy,
    sortDesc,
    activeSort,
    page,
    pageSize,
    setPageSize,
    refresh,
    reset,
  };
}

const vectorOf = (settled: PromiseSettledResult<unknown>): VectorEntry[] => {
  if (settled.status === "rejected") return [];
  const answer = settled.value as { data?: { data?: { result?: VectorEntry[] } } } | undefined;
  return answer?.data?.data?.result ?? [];
};
