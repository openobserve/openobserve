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

import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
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
  hostsLastSeenSql,
} from "./hostsQueries";
import {
  joinHosts,
  silenceUs,
  type HostRow,
  type LastSeenHit,
  type VectorEntry,
} from "./hostsModel";
import {
  TREND_STEP,
  joinTrends,
  trendWindow,
  type LoadTrend,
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

export interface FacetCount {
  value: string;
  count: number;
}

export interface HostsFacet {
  /** False with none picked and fewer than two values; OS needs only one, so it stays findable. */
  visible: boolean;
  options: FacetCount[];
}

export type HostsFacetId = "kind" | "os";

export interface HostsFacets {
  /** Hosts under every filter but Status, the count of its All choice. */
  total: number;
  status: FacetCount[];
  kind: HostsFacet;
  os: HostsFacet;
}

/** The sizes OTable's pager offers. */
const PAGE_SIZES = [20, 50, 100, 250, 500];

export const DEFAULT_PAGE_SIZE = 50;

const NAME_FILTER_DEBOUNCE_MS = 300;

const DEFAULT_SORT: HostsSort = { by: "cpu", desc: true };

// Ascending silence: the host that went quiet last comes first.
const INACTIVE_SORT: HostsSort = { by: "status", desc: false };

const NO_BANNERS = { liveness: false, lastSeen: false, capped: false, partial: false };

const FACET_VALUE: Record<HostsFacetId, (row: HostRow) => string | null> = {
  kind: (row) => row.kind,
  os: (row) => row.os_type,
};

/** Threshold tint for the % columns; the value is always printed alongside. */
export function utilizationTint(value: number | null): "" | "warn" | "critical" {
  if (value == null) return "";
  if (value >= 90) return "critical";
  if (value >= 70) return "warn";
  return "";
}

export const validPageSize = (size: number) =>
  PAGE_SIZES.includes(size) ? size : DEFAULT_PAGE_SIZE;

export function useHostsList() {
  const stream = useHttpStreaming();

  const rows = shallowRef<HostRow[]>([]);
  /** The window the rows were read for; null until a load succeeds. */
  const loadedRange = shallowRef<{ start: number; end: number } | null>(null);
  const banners = ref({ ...NO_BANNERS });
  const pageError = ref<string | null>(null);
  const trends = shallowRef<Map<string, LoadTrend>>(new Map());
  const trendState = ref<TrendState>("idle");
  /** The Load 15m query failed, so a missing value does not mean a silent host. */
  const loadFailed = ref(false);

  const nameFilter = ref("");
  /** One status, or "" for all. */
  const statusFilter = ref("");
  const kindFilter = ref<string[]>([]);
  const osFilter = ref<string[]>([]);
  /** The field the user sorted by; null leaves the choice to the list. */
  const sortBy = ref<string | null>(null);
  const sortDesc = ref(true);
  const page = ref(1);
  const pageSize = ref(DEFAULT_PAGE_SIZE);

  let generation = 0;
  let requests = new AbortController();

  const supersede = () => {
    requests.abort();
    requests = new AbortController();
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
      trends.value = joinTrends(rows.value, series, { startUs: range.start, rawFleet });
      trendState.value = "ready";
    } catch {
      if (gen === generation) trendState.value = "error";
    }
  };

  const refresh = async (args: HostsRefreshArgs) => {
    const { orgId, start, end } = args;
    const run = supersede();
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

    trends.value = new Map();
    trendState.value = "idle";
    loadFailed.value = load.status === "rejected";
    const failed = [lastSeen, liveness, load, ...metrics].every((r) => r.status === "rejected");
    if (failed) {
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
    const joined = joinHosts({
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
    });
    pageError.value = null;
    banners.value = {
      liveness: livenessFailed,
      lastSeen: lastSeen.status === "rejected",
      capped,
      partial,
    };
    loadedRange.value = { start, end };
    rows.value = joined.rows;
    // Not awaited: the table must never wait for, or fail with, the trend.
    if (joined.rows.length) void loadTrend(args, joined.rawFleet, run);
  };

  /** Drops the fleet and every request in flight, for a switch to another org. */
  const reset = () => {
    supersede();
    rows.value = [];
    loadedRange.value = null;
    banners.value = { ...NO_BANNERS };
    pageError.value = null;
    trends.value = new Map();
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

  const picked: Record<HostsFacetId, typeof kindFilter> = {
    kind: kindFilter,
    os: osFilter,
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
          picked[id].value.includes(FACET_VALUE[id](row) ?? ""),
      );
    });
  };

  const facetOf = (id: HostsFacetId): HostsFacet => {
    const valuesIn = (list: HostRow[]) =>
      list.map(FACET_VALUE[id]).filter((value): value is string => !!value);
    const fleet = new Set(valuesIn(rows.value));
    const counts = new Map([...fleet, ...picked[id].value].sort().map((value) => [value, 0]));
    for (const value of valuesIn(rowsUnder(id))) counts.set(value, (counts.get(value) ?? 0) + 1);
    return {
      visible: fleet.size > (id === "os" ? 0 : 1) || picked[id].value.length > 0,
      options: [...counts].map(([value, count]) => ({ value, count })),
    };
  };

  const facets = computed<HostsFacets>(() => {
    const underOthers = rowsUnder("status");
    const statusCount = (value: string) => ({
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
      kind: facetOf("kind"),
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
  // first load the list is empty for another reason, and a page from the link has to survive that.
  const clampPage = () => {
    if (!loadedRange.value) return;
    const lastPage = Math.max(1, Math.ceil(filteredRows.value.length / pageSize.value));
    if (page.value > lastPage) page.value = lastPage;
  };
  // After the page's own watchers, or a filter change would land on the last page instead of the first.
  watch([filteredRows, pageSize], clampPage, { flush: "post" });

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
    nameFilter,
    statusFilter,
    kindFilter,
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
