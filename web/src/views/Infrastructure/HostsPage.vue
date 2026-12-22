<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<!--
  HostsPage — the Infra → Hosts fleet list (design 4.8). Filter/facet/sort/page
  state rides URL query params: flat routes get no keep-alive under
  MainLayout's bare router-view, so the page must survive remounts.
-->
<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch, type Ref } from "vue";
import { useStore } from "vuex";
import { useRoute, useRouter } from "vue-router";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import type { OTableColumnDef, OTableSortParams } from "@/lib/core/Table/OTable.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import DateTime from "@/components/DateTime.vue";
import DataSourceSetupCard from "@/components/ingestion/setupCard/DataSourceSetupCard.vue";
import HostDetailDrawer from "./HostDetailDrawer.vue";
import HostsDependenciesView from "./HostsDependenciesView.vue";
import HostLoadCell from "./HostLoadCell.vue";
import HostStatusCell from "./HostStatusCell.vue";
import HostsToolbar from "./HostsToolbar.vue";
import HostUsageCell from "./HostUsageCell.vue";
import HostPlaceBadges from "./HostPlaceBadges.vue";
import { osName } from "./hostsFormat";
import { isBetweenSamples, rowOfPod, type HostRow } from "./hostsModel";
import { useHostLink } from "./useHostLink";
import { DEFAULT_PAGE_SIZE, useHostsList, validPageSize } from "./useHostsList";
import { HOSTS_DEFAULT_RELATIVE_PERIOD, HOSTS_DEFAULT_WINDOW_US } from "./hostsQueries";
import { formatBytes } from "./kubernetes2/kubernetesModel";
import useBreakpoint from "@/composables/useBreakpoint";
import { useWorkloadDetection } from "@/composables/useWorkloadDetection";

const store = useStore();
const route = useRoute();
const router = useRouter();
const { t } = useI18nTyped();

const detection = useWorkloadDetection();
const list = useHostsList();
const {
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
  sortBy,
  sortDesc,
  activeSort,
  page,
  pageSize,
} = list;
const { isMobile } = useBreakpoint();

const hostsState = computed(() => detection.states.value.hosts);
const loading = ref(false);
/** Hosts are listed but none on this page yet, and a late name or cloud may still bring one. */
const awaitingRows = computed(
  () => settling.value && fleetSize.value > 0 && !pagedRows.value.length,
);

const nowUs = () => Date.now() * 1000;
const range = ref({ start: nowUs() - HOSTS_DEFAULT_WINDOW_US, end: nowUs(), relative: true });

const orgId = computed(() => store.state.selectedOrganization?.identifier ?? "");
const timezone = computed(() => store.state.timezone ?? "UTC");
/** The end of the range the rows were read for, which the picker may already have left. */
const endUs = computed(() => loadedRange.value?.end ?? range.value.end);

const dateTimePickerRef = ref<{ refresh?: () => void } | null>(null);

// Set when a reload on the Dependencies tab skipped the list, so the table catches up when shown.
let listStale = false;

// A refresh that replaces another must not lose the loading state to it.
let refreshRun = 0;

const refreshList = async () => {
  const run = ++refreshRun;
  listStale = false;
  loading.value = true;
  try {
    await list.refresh({ orgId: orgId.value, start: range.value.start, end: range.value.end });
  } finally {
    if (run === refreshRun) loading.value = false;
  }
};

// The Dependencies view loads on its own when shown and on an org switch. On its tab a reload refreshes
// only the map, which keeps the host names the list already loaded.
const refreshNonce = ref(0);
// The Dependencies view reports its own reloads, which the header's Refresh shows on that tab.
const mapLoading = ref(false);
const reload = () => {
  refreshNonce.value++;
  if (view.value === "dependencies") listStale = true;
  else refreshList();
};

// Set while picker.refresh() runs so its programmatic re-emit may fetch; the
// mount replay, which carries the same userChangedValue:false, still must not.
let reAnchoring = false;
let reAnchorFetched = false;

/**
 * Re-anchor before fetching: the picker defaults to a RELATIVE 3h, so replaying
 * the window captured at mount would never notice a host that died since.
 */
const onRefreshClick = () => {
  const picker = dateTimePickerRef.value;
  if (!picker?.refresh) {
    reload();
    return;
  }
  reAnchoring = true;
  reAnchorFetched = false;
  try {
    picker.refresh();
  } finally {
    reAnchoring = false;
  }
  // DateTime.refresh() emits synchronously today; if that ever changes, the
  // window is merely stale rather than the button going dead.
  if (!reAnchorFetched) reload();
};

const onDateChange = (date: {
  startTime: number;
  endTime: number;
  valueType?: string;
  userChangedValue?: boolean;
}) => {
  range.value = {
    start: date.startTime,
    end: date.endTime,
    relative: date.valueType !== "absolute",
  };
  // DateTime replays on mount with userChangedValue:false — "do not fetch" (DateTime.vue contract).
  if (date.userChangedValue === false && !reAnchoring) return;
  if (!reAnchoring) {
    analytics.track("infra_time_range_changed", {
      page: "hosts",
      type: date.valueType === "absolute" ? "absolute" : "relative",
    });
  }
  // The picker re-emitted, so the window is current whether or not we fetch.
  if (reAnchoring) reAnchorFetched = true;
  if (hostsState.value !== "detected") return;
  reload();
};

// ── URL-carried state (design 4.7: flat routes remount, params persist) ─────
const first = (v: unknown): string | undefined => {
  const flat = [v].flat();
  return flat[0] != null ? String(flat[0]) : undefined;
};

// Bookmarks predating the Host column's rename still carry ?sort=host_name.
const LEGACY_SORT_FIELD: Record<string, string> = { host_name: "display_name" };

const SORT_FIELD_BY_COLUMN: Record<string, string> = {
  host: "display_name",
  os: "os_type",
  status: "status",
  cpu: "cpu",
  memory: "memoryPct",
  disk: "disk",
  load: "load",
};

const URL_FIELDS = [
  "name",
  "status",
  "cloud",
  "kubernetes",
  "os",
  "page",
  "pageSize",
  "sort",
  "desc",
] as const;

// Links made before Cloud and Kubernetes became two filters carry ?kind=.
const LEGACY_KIND: Record<string, string> = { kubernetes: "yes", other: "no" };

const all = (v: unknown): string[] => (v == null ? [] : [v].flat().map(String));

// A link can name both statuses, which together leave nothing out: that is All.
const statusOf = (v: unknown) => {
  const known = new Set(all(v).filter((s) => ["ACTIVE", "INACTIVE", "UNKNOWN"].includes(s)));
  return known.size === 1 ? [...known][0] : "";
};

const same = (a: unknown, b: unknown) =>
  Array.isArray(a) && Array.isArray(b) ? a.join("\n") === b.join("\n") : a === b;

/** Sets every field from the URL, absent ones to their defaults, and only where it differs. */
const applyQuery = (q: Record<string, unknown>) => {
  const set = <T,>(target: Ref<T>, value: T) => {
    if (!same(target.value, value)) target.value = value;
  };
  const pageParam = Number(first(q.page));
  const sort = first(q.sort) ?? "";
  const field = LEGACY_SORT_FIELD[sort] ?? sort;
  // A column that no longer exists sorts nothing, so its link opens on the default order.
  const sorted = Object.values(SORT_FIELD_BY_COLUMN).includes(field);
  set(nameFilter, first(q.name) ?? "");
  set(statusFilter, statusOf(q.status));
  set(cloudFilter, all(q.cloud));
  set(
    kubernetesFilter,
    (q.kubernetes == null
      ? all(q.kind).map((kind) => LEGACY_KIND[kind])
      : all(q.kubernetes)
    ).filter((value) => value === "yes" || value === "no"),
  );
  set(osFilter, all(q.os));
  set(pageSize, validPageSize(Number(first(q.pageSize))));
  set(page, Number.isInteger(pageParam) && pageParam > 1 ? pageParam : 1);
  set(sortBy, sorted ? field : null);
  set(sortDesc, !sorted || first(q.desc) !== "false");
};

const syncQuery = () => {
  const { kind: _kind, ...q }: Record<string, any> = route.query;
  const put = (key: (typeof URL_FIELDS)[number], value: any, isDefault: boolean) => {
    if (isDefault) delete q[key];
    else q[key] = value;
  };
  put("name", nameFilter.value, !nameFilter.value);
  put("status", statusFilter.value, !statusFilter.value);
  put("cloud", cloudFilter.value, !cloudFilter.value.length);
  put("kubernetes", kubernetesFilter.value, !kubernetesFilter.value.length);
  put("os", osFilter.value, !osFilter.value.length);
  put("page", String(page.value), page.value <= 1);
  put("pageSize", String(pageSize.value), pageSize.value === DEFAULT_PAGE_SIZE);
  put("sort", sortBy.value, !sortBy.value);
  put("desc", String(sortDesc.value), !sortBy.value);
  router.replace({ query: q });
};

// Suppressed during the org-switch reset so state watchers don't re-add stale params.
let suppressQuerySync = false;
const filterState = () => [
  nameFilter.value,
  statusFilter.value,
  cloudFilter.value,
  kubernetesFilter.value,
  osFilter.value,
];
watch([filterState, page, pageSize, sortBy, sortDesc], ([filters, pg], [oldFilters, oldPg]) => {
  if (suppressQuerySync) return;
  const filterChanged = filters.some((value, i) => value !== oldFilters[i]);
  // A filter change invalidates the page; a same-tick page write (URL restore) wins.
  if (filterChanged && pg === oldPg && pg !== 1) {
    page.value = 1;
    return;
  }
  syncQuery();
});

// Back and Forward between the tabs move the URL without remounting, so the table's state follows it, and the
// page's own URL writes change nothing.
const ownRoute = route.name;
watch(
  () => route.query,
  async (q) => {
    if (route.name !== ownRoute) return;
    suppressQuerySync = true;
    applyQuery(q);
    // The state watchers run before this resumes, so they see the restore as their own and write nothing back.
    await nextTick();
    suppressQuerySync = false;
    if (q.kind != null) syncQuery();
  },
);

// ── Org switching — flat routes get no remount for free (design 4.8) ────────
watch(
  () => store.state.selectedOrganization?.identifier,
  async (next, prev) => {
    if (!next || next === prev) return;
    const run = ++refreshRun;
    // The old org's hosts must not stand under the new one's name while detection runs.
    list.reset();
    loading.value = true;
    suppressQuerySync = true;
    applyQuery({});
    const q: Record<string, any> = { ...route.query };
    for (const key of ["host", "host_id", "kind", ...URL_FIELDS]) delete q[key];
    await router.replace({ query: q });
    suppressQuerySync = false;
    // The new org's fan-out only runs once detection confirms host streams exist there.
    await detection.refresh();
    // A changed run means the watcher below, or a later org switch, already took over.
    if (run !== refreshRun) return;
    if (hostsState.value === "detected") refreshList();
    else loading.value = false;
  },
);

// Empty→live flip: the list loads the moment detection turns detected.
watch(hostsState, (state, prev) => {
  if (state === "detected" && prev !== "detected") refreshList();
});

onMounted(() => {
  applyQuery(route.query);
  detection.refresh();
  if (hostsState.value === "detected") refreshList();
});

// ── View — ?view=dependencies swaps the table for the dependency map ─────────
const view = computed(() =>
  first(route.query.view) === "dependencies" ? "dependencies" : "table",
);
const knownHosts = computed(() => [
  ...new Set(list.rows.value.flatMap((row) => row.hostNames.map((pod) => pod.host_name))),
]);
watch(view, (next) => {
  if (next === "table" && listStale && hostsState.value === "detected") refreshList();
});
const onViewChange = (name: string | number) => {
  // The map's low-traffic switch goes with the map, as on Kubernetes.
  const { view: _view, lowTraffic: _lowTraffic, ...rest } = route.query;
  // A history entry per tab, so Back returns to the other one.
  router.push({ query: name === "dependencies" ? { ...rest, view: "dependencies" } : rest });
  analytics.track("infra_hosts_view_changed", {
    view: name === "dependencies" ? "dependencies" : "table",
  });
};

// The map's low-traffic switch, kept in the URL like the view.
const onLowTraffic = (show: boolean) => {
  const { lowTraffic: _lowTraffic, ...rest } = route.query;
  router.replace({ query: show ? { ...rest, lowTraffic: "true" } : rest });
};

// ── Drawer — deep-linked via ?host= (and the machine's ?host_id=) so it survives reload ──
const drawerHost = computed(() => first(route.query.host) ?? "");
const drawerLink = useHostLink({
  orgId,
  rows: list.rows,
  loadedRange,
  host: drawerHost,
  hostId: computed(() => first(route.query.host_id) ?? ""),
  listIncomplete: computed(
    () => banners.value.lastSeen || banners.value.capped || banners.value.partial,
  ),
  chartAlways: computed(() => view.value === "dependencies"),
});
const drawerPod = computed(() => drawerLink.value.pod?.host_name ?? drawerHost.value);

const openDrawer = (host: string, row: HostRow | null) => {
  const { host_id: _hostId, ...rest } = route.query;
  const uid = row?.k8s_node_uid;
  router.replace({ query: { ...rest, host, ...(uid ? { host_id: uid } : {}) } });
  analytics.track("infra_host_detail_opened", { view: view.value });
};
const openRow = (row: HostRow) => openDrawer(row.host_name, row);
const openFromMap = (host: string) => openDrawer(host, rowOfPod(list.rows.value, host));
const closeDrawer = () => {
  const { host: _host, host_id: _hostId, ...rest } = route.query;
  router.replace({ query: rest });
};

// ── Table ─────────────────────────────────────────────────────────────────────
const usageColumn = (id: string, header: I18nText, accessorKey: string) => ({
  id,
  header,
  accessorKey,
  size: 160,
  minSize: 120,
  sortable: true,
  meta: { align: "right" as const },
});

const columns = computed<OTableColumnDef<HostRow>[]>(() => [
  {
    id: "host",
    header: t("infra.hosts.columnHost"),
    accessorKey: "display_name",
    size: 450,
    minSize: 160,
    sortable: true,
  },
  { id: "os", header: t("infra.hosts.columnOs"), accessorKey: "os_type", size: 80, sortable: true },
  // On a phone the status sits under the host name, where no sideways scroll hides it.
  ...(isMobile.value
    ? []
    : [
        {
          id: "status",
          header: t("infra.hosts.columnStatus"),
          accessorKey: "status",
          size: 150,
          sortable: true,
        },
      ]),
  usageColumn("cpu", t("infra.hosts.columnCpuUsage"), "cpu"),
  usageColumn("memory", t("infra.hosts.columnMemoryUsage"), "memoryPct"),
  usageColumn("disk", t("infra.hosts.columnDiskUsage"), "disk"),
  { ...usageColumn("load", t("infra.hosts.columnLoadTrend"), "load"), size: 190 },
]);

const onSortChange = (params: OTableSortParams) => {
  sortBy.value = SORT_FIELD_BY_COLUMN[params.column] ?? null;
  sortDesc.value = params.order === "desc";
};

const pageBanners = computed(() =>
  [
    { id: "liveness", shown: banners.value.liveness, text: t("infra.hosts.livenessBanner") },
    { id: "lastseen", shown: banners.value.lastSeen, text: t("infra.hosts.lastSeenBanner") },
    { id: "partial", shown: banners.value.partial, text: t("infra.hosts.partialBanner") },
    { id: "capped", shown: banners.value.capped, text: t("infra.hosts.cappedBanner") },
  ].filter((banner) => banner.shown),
);

const sortColumnId = computed(
  () =>
    Object.entries(SORT_FIELD_BY_COLUMN).find(([, f]) => f === activeSort.value.by)?.[0] ?? "cpu",
);

const absolute = (used: number | null, total: number | null) =>
  used != null && total != null
    ? t("infra.hosts.memoryAbsolute", { used: formatBytes(used), total: formatBytes(total) })
    : undefined;

const coresInUse = (row: HostRow) =>
  row.cpu != null && row.cores
    ? t(
        "infra.hosts.coresInUse",
        { used: ((row.cpu / 100) * row.cores).toFixed(1), total: row.cores },
        row.cores,
      )
    : undefined;

/** Why an active host shows a dash; undefined when the value is there or missing for another reason. */
const dashTip = (row: HostRow, value: number | null) =>
  value == null && isBetweenSamples(row, endUs.value) ? t("infra.hosts.betweenSamples") : undefined;

const diskTip = (row: HostRow) =>
  row.diskMount
    ? t("infra.hosts.diskMount", { mount: raw(row.diskMount), device: raw(row.diskDevice ?? "—") })
    : dashTip(row, row.disk);

const secondLine = (row: HostRow) => {
  if (!row.kubernetes && !row.cloud) return t("infra.hosts.cloudNotReported");
  const parts = row.kubernetes
    ? [
        multiCluster.value ? row.cluster : null,
        row.host_name !== row.display_name ? row.host_name : null,
      ]
    : [row.machineSize, row.region];
  return raw(parts.filter(Boolean).join(" · "));
};

// ── Empty-state onboarding (design 4.8: empty-state-as-onboarding) ──────────
const OS_SLUGS = ["linux", "windows", "macos"] as const;
const osSlug = ref<(typeof OS_SLUGS)[number]>("linux");
const osToggleLabel = (slug: string) =>
  slug === "linux" ? raw("Linux") : slug === "windows" ? raw("Windows") : raw("macOS");
</script>

<template>
  <OPageLayout :title="t('menu.hosts')" icon="dns" bleed tabs-below>
    <template v-if="hostsState === 'detected'" #header-tabs>
      <OTabs :model-value="view" align="left" data-test="hosts-view-tabs" @change="onViewChange">
        <OTab
          name="table"
          :label="t('infra.hosts.viewTable')"
          icon="table-chart"
          data-test="hosts-view-table"
        />
        <OTab
          name="dependencies"
          :label="t('infra.hosts.viewDependencies')"
          icon="account-tree"
          data-test="hosts-view-dependencies"
        />
      </OTabs>
    </template>
    <template #actions>
      <div class="flex items-center gap-2">
        <template v-if="hostsState === 'detected'">
          <OButton
            variant="ghost"
            size="icon-xs"
            icon-left="info"
            :aria-label="t('infra.hosts.aboutList')"
            data-test="hosts-range-note"
          >
            <OTooltip :content="t('infra.hosts.rangeInfo')" max-width="24rem" />
          </OButton>
          <OText
            v-if="loadedRange"
            variant="meta"
            class="max-md:hidden"
            data-test="hosts-fleet-count"
            >{{ t("infra.hosts.fleetSize", { count: fleetSize }, fleetSize) }}</OText
          >
          <OSkeleton v-else-if="loading" class="h-4 w-16 max-md:hidden" />
        </template>
        <DateTime
          ref="dateTimePickerRef"
          auto-apply
          menu-align="end"
          default-type="relative"
          :default-relative-time="HOSTS_DEFAULT_RELATIVE_PERIOD"
          data-test-name="hosts-date-time"
          @on:date-change="onDateChange"
        />
        <!-- Icon-only on phones so the actions share the title row; sr-only keeps the button named. -->
        <OButton
          variant="outline"
          size="sm-action"
          icon-left="refresh"
          class="max-md:min-w-0 max-md:ps-2 max-md:pe-2"
          data-test="hosts-refresh"
          :loading="view === 'dependencies' ? mapLoading : loading"
          @click="onRefreshClick"
        >
          <span class="max-md:sr-only">{{ t("infra.hosts.refresh") }}</span>
        </OButton>
      </div>
    </template>

    <!-- Detection unresolved: a spinner, never a false "set up" flash. -->
    <div v-if="hostsState === 'unknown'" class="flex min-h-60 items-center justify-center">
      <OSpinner size="lg" />
    </div>

    <!-- Undetected: onboarding, not a dead end — the embedded card carries the auto-import wiring. -->
    <div v-else-if="hostsState !== 'detected'" class="min-h-0 flex-1 overflow-y-auto">
      <div
        class="max-lg:px-page-edge mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-3 py-6"
        data-test="hosts-empty-state"
      >
        <OText tag="h2" class="text-xl font-semibold">{{ t("infra.hosts.emptyHeadline") }}</OText>
        <OText variant="meta">{{ t("infra.hosts.emptyRbacHint") }}</OText>
        <div class="flex items-center gap-2 pt-2">
          <OButton
            v-for="slug in OS_SLUGS"
            :key="slug"
            :variant="osSlug === slug ? 'primary' : 'outline'"
            size="sm-action"
            :data-test="`hosts-os-toggle-${slug}`"
            @click="osSlug = slug"
          >
            {{ osToggleLabel(slug) }}
          </OButton>
        </div>
        <!-- Detection connecting inside the embedded card must flip this page live (design 4.8). -->
        <DataSourceSetupCard :slug="osSlug" @detected="detection.refresh({ force: true })" />
      </div>
    </div>

    <!-- Labelled by name: the tab buttons carry generated ids and no aria-controls without a tab-content
         primitive, which would re-nest every branch below. -->
    <HostsDependenciesView
      v-else-if="view === 'dependencies'"
      role="tabpanel"
      :aria-label="t('infra.hosts.viewDependencies')"
      :org-id="orgId"
      :range="range"
      :refresh-nonce="refreshNonce"
      :known-hosts="knownHosts"
      :low-traffic="first(route.query.lowTraffic) === 'true'"
      @open="openFromMap"
      @update:low-traffic="onLowTraffic"
      @refresh="onRefreshClick"
      @loading="(now: boolean) => (mapLoading = now)"
    />

    <!-- Total failure: ONE page-level surface, never stacked column warnings. -->
    <div
      v-else-if="pageError"
      role="tabpanel"
      :aria-label="t('infra.hosts.viewTable')"
      class="flex min-h-60 flex-col items-center justify-center gap-2"
      data-test="hosts-page-error"
    >
      <OText class="text-lg font-semibold">{{ t("infra.hosts.pageError") }}</OText>
      <OText variant="meta">{{ raw(pageError) }}</OText>
      <OButton variant="outline" size="sm-action" data-test="hosts-retry" @click="refreshList">
        {{ t("infra.hosts.retry") }}
      </OButton>
    </div>

    <div
      v-else
      role="tabpanel"
      :aria-label="t('infra.hosts.viewTable')"
      class="flex h-full min-h-0 flex-col gap-2"
    >
      <div v-if="pageBanners.length" class="px-page-edge flex flex-col gap-2 pt-2">
        <OBanner
          v-for="banner in pageBanners"
          :key="banner.id"
          variant="warning"
          dense
          inline-actions
          :content="banner.text"
          :data-test="`hosts-${banner.id}-banner`"
        >
          <template v-if="banner.id === 'liveness'" #actions>
            <OButton
              variant="outline"
              size="sm-action"
              data-test="hosts-retry"
              @click="refreshList"
            >
              {{ t("infra.hosts.retry") }}
            </OButton>
          </template>
        </OBanner>
      </div>

      <div class="min-h-0 flex-1">
        <OTable
          :data="pagedRows"
          :columns="columns"
          :loading="loading || awaitingRows"
          :skeleton-on-refetch="awaitingRows"
          :loading-reset-key="orgId"
          row-key="rowKey"
          sorting="server"
          :sort-clearable="false"
          :sort-by="sortColumnId"
          :sort-order="activeSort.desc ? 'desc' : 'asc'"
          pagination="server"
          :page-size="pageSize"
          v-model:current-page="page"
          :total-count="filteredRows.length"
          :show-global-filter="false"
          :frame="false"
          sticky-header
          table-id="infra-hosts"
          persist-columns
          enable-column-resize
          @sort-change="onSortChange"
          @update:page-size="list.setPageSize"
          @row-click="openRow"
        >
          <template #toolbar>
            <HostsToolbar
              v-model:name="nameFilter"
              v-model:status="statusFilter"
              v-model:cloud="cloudFilter"
              v-model:kubernetes="kubernetesFilter"
              v-model:os="osFilter"
              :facets="facets"
              :loaded="!!loadedRange"
              :hide-status="banners.liveness"
              :filtered="filtered"
              :filter-count="filterCount"
              :matches="filteredRows.length"
              @clear="list.clearFilters"
            />
          </template>
          <template #empty>
            <OEmptyState
              v-if="filtered && fleetSize"
              size="block"
              filtered
              :title="t('infra.hosts.noMatchTitle')"
              :description="t('infra.hosts.noMatchDescription')"
              data-test="hosts-empty-match"
              @action="list.clearFilters"
            />
            <OEmptyState
              v-else
              size="block"
              :title="t('infra.hosts.noHostsTitle')"
              :description="t('infra.hosts.noHostsDescription')"
              hide-action
              data-test="hosts-empty-range"
            />
          </template>
          <template #cell-host="{ row }">
            <div
              class="flex min-w-0 flex-col items-start max-md:py-1"
              :data-test="`hosts-cell-host-${row.host_name}`"
            >
              <!-- The badges wrap and, on a phone, the name too: cut names make hosts look alike. -->
              <div class="flex max-w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <div class="max-w-full min-w-0">
                  <OButton
                    variant="cell"
                    size="xs"
                    :data-test="`hosts-row-${row.host_name}`"
                    @click="openRow(row)"
                  >
                    <span
                      class="text-button-ghost-primary-text font-medium max-md:wrap-anywhere md:truncate"
                      >{{ raw(row.display_name) }}</span
                    >
                  </OButton>
                </div>
                <HostPlaceBadges
                  :cloud="row.cloud"
                  :kubernetes="row.kubernetes"
                  size="xs"
                  :cloud-data-test="`hosts-cloud-${row.host_name}`"
                  :kubernetes-data-test="`hosts-kubernetes-${row.host_name}`"
                />
              </div>
              <OText
                v-if="secondLine(row)"
                variant="meta"
                class="text-2xs max-w-full truncate"
                :data-test="`hosts-pod-${row.host_name}`"
                >{{ secondLine(row) }}</OText
              >
              <HostStatusCell v-if="isMobile" :row="row" :end-us="endUs" :timezone="timezone" />
            </div>
          </template>
          <template #cell-os="{ row }">
            <span :data-test="`hosts-os-${row.host_name}`">{{
              row.os_type ? osName(row.os_type) : raw("—")
            }}</span>
          </template>
          <template #cell-status="{ row }">
            <HostStatusCell :row="row" :end-us="endUs" :timezone="timezone" />
          </template>
          <template #cell-cpu="{ row }">
            <HostUsageCell
              metric="cpu"
              :host-name="row.host_name"
              :value="row.cpu"
              :absolute="coresInUse(row)"
              :tip="dashTip(row, row.cpu)"
            />
          </template>
          <template #cell-memory="{ row }">
            <HostUsageCell
              metric="memory"
              :host-name="row.host_name"
              :value="row.memoryPct"
              :absolute="absolute(row.memoryUsedBytes, row.memoryTotalBytes)"
              :tip="dashTip(row, row.memoryPct)"
            />
          </template>
          <template #cell-disk="{ row }">
            <HostUsageCell
              metric="disk"
              :host-name="row.host_name"
              :value="row.disk"
              :absolute="absolute(row.diskUsedBytes, row.diskTotalBytes)"
              :tip="diskTip(row)"
            />
          </template>
          <template #cell-load="{ row }">
            <HostLoadCell
              :row="row"
              :trend="trends.get(row.rowKey) ?? null"
              :trend-state="trendState"
              :load-failed="loadFailed"
              :end-us="endUs"
              :timezone="timezone"
            />
          </template>
        </OTable>
      </div>
    </div>

    <HostDetailDrawer
      v-if="drawerHost"
      :host-name="drawerPod"
      :display-name="drawerLink.row?.display_name ?? drawerHost"
      :status="drawerLink.pod?.status ?? 'UNKNOWN'"
      :row="drawerLink.row"
      :last-seen-us="drawerLink.pod?.lastSeenUs"
      :end-us="endUs"
      :state="drawerLink.state"
      :notice="drawerLink.notice"
      :newer-pod="drawerLink.newerPod"
      :missing-pod="drawerLink.missingPod"
      :shared-pod="drawerLink.sharedPod"
      :pod-start-us="drawerLink.pod?.startUs"
      :listed-from-us="loadedRange?.start"
      :settling="settling"
      :range="{ from: range.start, to: range.end }"
      @close="closeDrawer"
    />
  </OPageLayout>
</template>
