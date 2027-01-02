<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- Reads the attached scanner streams as they are, so the page is as fresh as the scanner. -->
<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { refDebounced } from "@vueuse/core";
import { isEqual, sortBy } from "lodash-es";
import { useStore } from "vuex";
import { useRoute, useRouter, type LocationQuery } from "vue-router";
import { getIntlLocale } from "@/locales";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { relativeTimeText } from "@/lib/core/Table/cells/relativeTime";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import { toast } from "@/lib/feedback/Toast/useToast";
import SecurityNotices, { type SecurityNotice } from "@/components/security/SecurityNotices.vue";
import SecurityAccessLock from "@/components/security/SecurityAccessLock.vue";
import SecurityVulnClusters from "@/components/security/SecurityVulnClusters.vue";
import SecurityVulnCveDrawer from "@/components/security/SecurityVulnCveDrawer.vue";
import SecurityVulnImageDrawer from "@/components/security/SecurityVulnImageDrawer.vue";
import {
  forbiddenReason,
  isForbiddenError,
  useSecurityAccess,
} from "@/composables/security/useSecurityAccess";
import { failedRequests, viewDenial } from "@/composables/useAccessStore";
import { useTableRowNavigation } from "@/composables/security/useTableRowNavigation";
import useBreakpoint from "@/composables/useBreakpoint";
import { useNow } from "@/composables/useNow";
import {
  goneVulnerabilitiesQuery,
  vulnDetectionQuery,
  vulnerabilitiesQuery,
} from "@/services/securityVulnerabilities.queries";
import { matchesAnyKey } from "@/utils/filterKeys";
import { formatEventCount, formatRefreshFailed } from "@/utils/formatters";
import { severityRailColor, severityTagValue } from "@/utils/security/severity";
import { shortList } from "@/utils/shortList";
import { securityDay, securityTime } from "@/utils/security/time";
import {
  LIST_LIMIT,
  RANK_TONE,
  SEEN_WINDOW_US,
  rankLabel,
  shortTitle,
  type ClusterRow,
  type ClusterSeen,
  type CveRow,
  type ImageRow,
} from "@/utils/security/vulnerabilities";

type View = "cves" | "images" | "clusters";
const FACETS = ["new", "critical", "high", "notRated"] as const;
type Facet = (typeof FACETS)[number];

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
const now = useNow();
const orgId = computed(() => store.state.selectedOrganization?.identifier ?? "");
const count = (n: number) => formatEventCount(n);

const search = ref("");
const facets = ref<Facet[]>([]);
const showGone = ref(false);
/** Turned on only to find a linked record, so it goes off again with that record. */
let goneForLink = false;
/** The open record by id, so a refresh shows its new numbers and a link opens it once rows are in. */
const cveId = ref("");
const imageId = ref("");
const requestedView = ref<View>("cves");
function adoptUrl(q: LocationQuery) {
  search.value = q.q ? String(q.q) : "";
  const severity = String(q.severity ?? "").split(",");
  facets.value = FACETS.filter((f) => severity.includes(f));
  showGone.value = q.gone === "1";
  goneForLink = false;
  cveId.value = q.cve ? String(q.cve) : "";
  imageId.value = !q.cve && q.image ? String(q.image) : "";
  const linked = cveId.value ? "cves" : imageId.value ? "images" : q.view;
  requestedView.value = linked === "images" || linked === "clusters" ? linked : "cves";
}
adoptUrl(route.query);

// ── Data ───────────────────────────────────────────────────────────────────
const page = useQuery(() => ({ ...vulnerabilitiesQuery(orgId.value), enabled: !!orgId.value }));
const snapshot = computed(() => page.data.value?.snapshot ?? null);
const lists = computed(() => page.data.value?.lists ?? null);
const gone = useQuery(() => ({
  ...goneVulnerabilitiesQuery(orgId.value, snapshot.value),
  enabled: showGone.value && !!snapshot.value,
}));
const goneLists = computed(() => (showGone.value ? (gone.data.value ?? null) : null));

const { canAuthor } = useSecurityAccess();
const detection = useQuery(() => ({
  ...vulnDetectionQuery(orgId.value),
  enabled: !!orgId.value && canAuthor.value,
}));
/** The first rows wait for the detection's answer, so its notice never moves rows already read. */
const pending = computed(
  () =>
    page.isPending.value ||
    (canAuthor.value && detection.isPending.value && !detection.failureCount.value),
);
const failed = computed(() => page.isError.value && !page.data.value);
const refusal = computed(() => (isForbiddenError(page.error.value) ? page.error.value : null));
const refreshing = ref(false);
const busy = computed(() => pending.value || refreshing.value || gone.isFetching.value);
async function refresh() {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    await page.refetch();
  } finally {
    refreshing.value = false;
  }
}

/** Adds the rows that are gone and, to the others, the clusters that no longer report them. */
function withGone<C extends ClusterSeen, T extends { id: string; clusters: C[] }>(
  current: T[],
  old: T[] = [],
  seenIn?: Map<string, C[]>,
): T[] {
  const ids = new Set(current.map((r) => r.id));
  const named = current.map((r) => {
    const names = new Set(r.clusters.map((c) => c.name));
    const left = (seenIn?.get(r.id) ?? []).filter((c) => c.goneSince && !names.has(c.name));
    return left.length ? { ...r, clusters: [...r.clusters, ...left] } : r;
  });
  return [...named, ...old.filter((r) => !ids.has(r.id))];
}
const cveRows = computed(() =>
  withGone(lists.value?.cves ?? [], goneLists.value?.cves, goneLists.value?.seenIn.cves),
);
const imageRows = computed(() =>
  withGone(lists.value?.images ?? [], goneLists.value?.images, goneLists.value?.seenIn.images),
);
const clusterRows = computed(() => lists.value?.clusters ?? []);
const stoppedClusters = computed(() => clusterRows.value.filter((c) => c.stopped));

const newestMs = computed(() => (snapshot.value?.newest ?? 0) / 1000);
/** Judged on the loaded data, so one missed daily scan does not read as a stopped scanner. */
const stale = computed(
  () => !!snapshot.value && snapshot.value.end - snapshot.value.newest > SEEN_WINDOW_US,
);
const freshness = computed(() => {
  if (!snapshot.value) return "";
  const names = clusterRows.value.filter((c) => !c.stopped);
  const when = stale.value
    ? securityTime(newestMs.value)
    : relativeTimeText(newestMs.value, now.value);
  return t("siem.vulnerabilities.freshness", {
    report: names.length
      ? t("siem.vulnerabilities.reportFrom", {
          when,
          from:
            names.length === 1
              ? raw(names[0].id)
              : t("siem.vulnerabilities.clusterCount", { n: names.length }, names.length),
        })
      : when,
  });
});

/** A detection someone turned off needs no destination. */
const untold = computed(() => {
  const d = detection.data.value;
  return canAuthor.value && !!lists.value && d?.enabled && !d.hasDestination ? d : null;
});
const chooseDestination = (d: { id: string; folderId: string }) =>
  router.push({
    name: "editAlert",
    params: { alert_id: d.id },
    query: { org_identifier: orgId.value, folder: d.folderId, section: "notify" },
  });

const openSources = () =>
  router.push({ name: "securitySources", query: { org_identifier: orgId.value } });
const notices = computed<SecurityNotice[]>(() => {
  const out: SecurityNotice[] = [];
  if (pending.value) return out;
  const add = (key: string, tone: SecurityNotice["tone"], text: I18nText, more = {}) =>
    out.push({ key, tone, text, dataTest: `security-vulnerabilities-notice-${key}`, ...more });
  if (page.isError.value && page.data.value)
    add(
      "refresh",
      "error",
      formatRefreshFailed(t, {
        failedAt: page.errorUpdatedAt.value,
        dataFrom: page.dataUpdatedAt.value,
      }),
      { actionLabel: t("siem.vulnerabilities.retry"), onAction: refresh },
    );
  if (showGone.value && gone.isError.value)
    add("gone", "error", t("siem.vulnerabilities.goneError"), {
      actionLabel: t("siem.vulnerabilities.retry"),
      onAction: () => gone.refetch(),
    });
  if (stale.value)
    add(
      "stale",
      "warning",
      t("siem.vulnerabilities.stale", { time: securityTime(newestMs.value) }),
      { actionLabel: t("siem.vulnerabilities.openSources"), onAction: openSources },
    );
  const stopped = stoppedClusters.value;
  if (stopped.length)
    add(
      "stopped-clusters",
      "warning",
      t(
        `siem.vulnerabilities.${showGone.value ? "stoppedIncluded" : "stopped"}`,
        {
          n: stopped.length,
          name: raw(stopped[0].id),
          day: securityDay(stopped[0].last / 1000),
          clusters: shortList(
            stopped.map((c) =>
              t("siem.vulnerabilities.clusterSince", {
                name: raw(c.id),
                day: securityDay(c.last / 1000),
              }),
            ),
            3,
            getIntlLocale(),
            (n) => t("siem.vulnerabilities.moreClusters", { n }),
          ),
        },
        stopped.length,
      ),
      showGone.value
        ? {}
        : { actionLabel: t("siem.vulnerabilities.includeStopped"), onAction: includeStopped },
    );
  if (lists.value?.partial || goneLists.value?.partial)
    add("partial", "warning", t("siem.vulnerabilities.partial"));
  if (lists.value?.capped || goneLists.value?.capped)
    add("capped", "warning", t("siem.vulnerabilities.capped", { n: count(LIST_LIMIT) }));
  const silent = untold.value;
  if (silent)
    add("no-destination", "info", t("siem.vulnerabilities.noDestination"), {
      actionLabel: t("siem.vulnerabilities.chooseDestination"),
      onAction: () => chooseDestination(silent),
    });
  return out;
});

// ── Lists ──────────────────────────────────────────────────────────────────
const view = computed<View>(() =>
  requestedView.value === "clusters" && !pending.value && clusterRows.value.length < 2
    ? "cves"
    : requestedView.value,
);
/** The tabs and tiles count what the search finds; the tiles' own filter is left out, as on Incidents. */
const tabs = computed(() => {
  const all: { key: View; icon: IconName; n: number }[] = [
    { key: "cves", icon: "bug-report", n: searchedCves.value.length },
    { key: "images", icon: "deployed-code", n: shownImages.value.length },
  ];
  // One cluster is named in the header, so a list of it would say nothing more.
  if (clusterRows.value.length > 1 || view.value === "clusters")
    all.push({ key: "clusters", icon: "hub", n: clusterRows.value.length });
  return all;
});

const hasFacet = (r: CveRow, f: Facet) =>
  f === "new" ? r.isNew : f === "critical" ? r.sev === 4 : f === "high" ? r.sev === 3 : !r.sev;
const needle = computed(() => search.value.trim().toLowerCase());
/** A cluster's own name finds only that cluster, so its row and its lists count the same. */
const oneCluster = computed(() =>
  clusterRows.value.some((c) => c.id.toLowerCase() === needle.value),
);
function matches(clusters: ClusterSeen[], others: string[]) {
  const names = clusters.map((c) => c.name.toLowerCase());
  return oneCluster.value
    ? names.includes(needle.value)
    : [...others.map((v) => v.toLowerCase()), ...names].some((v) => v.includes(needle.value));
}
/** The cluster someone searched for leads its line, so it is never behind "+N more". */
const foundFirst = (clusters: ClusterSeen[]) => {
  const found = (c: ClusterSeen) => c.name.toLowerCase().includes(needle.value);
  return needle.value ? sortBy(clusters, (c) => !found(c)) : clusters;
};
const searchedCves = computed(() =>
  cveRows.value.filter(
    (r) => !needle.value || matches(r.clusters, [r.id, r.title, ...r.packages.map((p) => p.name)]),
  ),
);
const shownCves = computed(() =>
  searchedCves.value.filter((r) => matchesAnyKey(facets.value, r, hasFacet)),
);
const shownImages = computed(() =>
  imageRows.value.filter((r) => !needle.value || matches(r.clusters, [r.id])),
);
const facetCount = (f: Facet) =>
  lists.value ? searchedCves.value.filter((r) => hasFacet(r, f)).length : "—";
const stats = computed<StatItem[]>(() => [
  {
    key: "new",
    label: t("siem.vulnerabilities.stat.new"),
    description: t("siem.vulnerabilities.stat.newHint"),
    value: facetCount("new"),
    icon: "schedule",
    tone: "primary",
  },
  {
    key: "critical",
    label: t("siem.severity.critical"),
    value: facetCount("critical"),
    icon: "emergency",
    tone: "error",
  },
  {
    key: "high",
    label: t("siem.severity.high"),
    value: facetCount("high"),
    icon: "warning",
    tone: "orange",
  },
  {
    key: "notRated",
    label: t("siem.vulnerabilities.notRated"),
    description: t("siem.vulnerabilities.stat.notRatedHint"),
    value: facetCount("notRated"),
    icon: "help",
    tone: "neutral",
  },
]);

const col = (key: string) => t(`siem.vulnerabilities.col.${key}`);
/** Every current row is from the last 48 hours, so only older rows make it worth reading. */
const lastColumn = computed(() => ({
  id: "last",
  header: col("last"),
  accessorKey: "last" as const,
  size: 144,
  sortable: true,
  hideable: true,
}));
/** At 1280 px every column fits, "Last seen" included, only with a narrower package. */
const { xl2Up } = useBreakpoint();
const cveColumns = computed<OTableColumnDef<CveRow>[]>(() => [
  { id: "severity", header: col("severity"), accessorKey: "sev", size: 92, sortable: true },
  { id: "id", header: col("cve"), accessorKey: "id", size: 172, sortable: true },
  {
    id: "title",
    header: col("title"),
    accessorFn: (r: CveRow) => shortTitle(r.title, r.packages) || "—",
    minSize: 140,
    meta: { isName: true, flex: true },
  },
  {
    id: "clusters",
    header: col("clustersAtRisk"),
    accessorFn: (r) => r.clusters.map((c) => c.name).join(", "),
    minSize: 200,
    meta: { flex: true, headerTooltip: t("siem.vulnerabilities.clustersAtRiskHint") },
  },
  {
    id: "package",
    header: col("package"),
    accessorFn: (r) => r.packages.map((p) => p.name).join(", "),
    size: xl2Up.value ? 184 : 140,
    hideable: true,
  },
  {
    id: "fixed",
    header: col("fixed"),
    accessorFn: (r) => r.fixed.join(", "),
    size: 136,
    hideable: true,
  },
  {
    id: "images",
    header: col("images"),
    accessorKey: "images",
    size: 80,
    sortable: true,
    meta: { align: "right" },
  },
  {
    id: "score",
    header: col("score"),
    accessorKey: "score",
    size: 72,
    sortable: true,
    hideable: true,
    meta: { align: "right" },
  },
  ...(showGone.value ? [lastColumn.value] : []),
]);
const IMAGE_COUNTS = [
  ["critical", 80],
  ["high", 68],
  ["notRated", 92],
  ["cves", 88],
  ["packages", 144],
  ["workloads", 100],
] as const;
const imageColumns = computed<OTableColumnDef<ImageRow>[]>(() => [
  {
    id: "id",
    header: col("image"),
    accessorKey: "id",
    sortable: true,
    minSize: 240,
    meta: { isName: true, flex: true },
  },
  {
    id: "clusters",
    header: col("clusters"),
    accessorFn: (r) => r.clusters.map((c) => c.name).join(", "),
    minSize: 200,
    meta: { flex: true },
  },
  ...IMAGE_COUNTS.map(([id, size]) => ({
    id,
    header: col(id),
    accessorKey: id,
    size,
    sortable: true,
    hideable: id === "packages" || id === "workloads",
    meta: { align: "right" as const },
  })),
  ...(showGone.value ? [lastColumn.value] : []),
]);
const clusterColumns = computed<OTableColumnDef<ClusterRow>[]>(() => [
  { id: "id", header: col("cluster"), accessorKey: "id", size: 420, meta: { isName: true } },
  { id: "last", header: col("lastReport"), accessorKey: "last", size: 220 },
  {
    id: "images",
    header: col("clusterImages"),
    accessorKey: "images",
    size: 220,
    meta: { align: "right" },
  },
]);
/** A count nobody gave must not read as zero. */
const imageCount = (r: ImageRow, key: (typeof IMAGE_COUNTS)[number][0]) =>
  (key === "workloads" ? r.workloads > 0 : r.counted) ? count(r[key]) : "—";

const filtered = computed(
  () => !!needle.value || (view.value === "cves" && facets.value.length > 0),
);
function clearFilters() {
  search.value = "";
  facets.value = [];
}

// ── The open record and the URL ────────────────────────────────────────────
const cve = computed(() => cveRows.value.find((r) => r.id === cveId.value) ?? null);
const image = computed(() => imageRows.value.find((r) => r.id === imageId.value) ?? null);
// OTable is generic, so its instance type is taken structurally: only `table` is used.
const cveTable = ref<{ table?: unknown } | null>(null);
const imageTable = ref<{ table?: unknown } | null>(null);
const cveNav = useTableRowNavigation<CveRow>(cveTable, shownCves, (r) => r.id);
const imageNav = useTableRowNavigation<ImageRow>(imageTable, shownImages, (r) => r.id);
const total = ref(0);
function relocate() {
  const nav = view.value === "images" ? imageNav : cveNav;
  cveNav.locate(cve.value);
  imageNav.locate(image.value);
  total.value = nav.total();
}
// Immediate: on return the rows come from the cache, so nothing changes after setup.
watch([shownCves, shownImages, cve, image], () => void nextTick(relocate), { immediate: true });

// Browsers limit rapid history writes, so typing reaches the URL once it pauses.
const urlSearch = refDebounced(
  computed(() => search.value.trim()),
  300,
);
const urlQuery = computed(() => {
  const query: Record<string, string> = { org_identifier: orgId.value };
  if (view.value !== "cves") query.view = view.value;
  if (urlSearch.value) query.q = urlSearch.value;
  if (facets.value.length) query.severity = facets.value.join(",");
  if (showGone.value) query.gone = "1";
  if (cveId.value) query.cve = cveId.value;
  if (imageId.value) query.image = imageId.value;
  return query;
});
let written: Record<string, string> | null = null;
/** Following a link to another list leaves a history entry, so Back returns to where it was followed. */
let followed = false;
watch(urlQuery, (query) => {
  written = query;
  void (followed ? router.push({ query }) : router.replace({ query }));
  followed = false;
});
// The menu entry and Back change the query without leaving the page.
watch(
  () => route.query,
  (query) => {
    if (route.name === "securityVulnerabilities" && !isEqual(query, written)) adoptUrl(query);
  },
);
/** Names only the record: the sender's search and filters could hide its neighbours from the reader. */
const shareUrl = computed(() => {
  const query: Record<string, string> = { org_identifier: orgId.value };
  if (imageId.value) Object.assign(query, { view: "images", image: imageId.value });
  else query.cve = cveId.value;
  return new URL(router.resolve({ name: "securityVulnerabilities", query }).href, location.origin)
    .href;
});

function openRecord(kind: "cves" | "images", id: string) {
  if (!cveId.value && !imageId.value)
    analytics.track("security_detail_opened", { view: "vulnerabilities" });
  if (requestedView.value !== kind) {
    // A record reached from the other kind's drawer must not be hidden by that list's filters.
    facets.value = [];
    const found: { id: string }[] = kind === "cves" ? searchedCves.value : shownImages.value;
    if (!found.some((r) => r.id === id)) search.value = "";
    followed = true;
  }
  requestedView.value = kind;
  cveId.value = kind === "cves" ? id : "";
  imageId.value = kind === "images" ? id : "";
}
function setGone(on: boolean) {
  goneForLink = false;
  showGone.value = on;
}
/** The Clusters tab lists no images, so the ones just included are shown on theirs. */
function includeStopped() {
  if (view.value === "clusters") onView("images");
  setGone(true);
}
const imageSearch = ref<{ $el?: HTMLElement } | null>(null);
function openCluster(c: ClusterRow, event?: Event) {
  followed = true;
  requestedView.value = "images";
  search.value = c.id;
  if (c.stopped) setGone(true);
  // Enter on the row removes it with its table, which would leave a keyboard user at the page's start.
  if (event && !(event as UIEvent).detail)
    void nextTick(() => imageSearch.value?.$el?.querySelector?.("input")?.focus());
}
function closeRecord() {
  if (goneForLink) setGone(false);
  cveId.value = "";
  imageId.value = "";
}
function step(delta: number) {
  const next =
    view.value === "images"
      ? imageNav.neighbour(image.value, delta)
      : cveNav.neighbour(cve.value, delta);
  if (next) openRecord(view.value === "images" ? "images" : "cves", next.id);
}
// A link can name a record that was not reported for 48 hours, so that list is read before giving up.
watch(
  [cve, image, cveId, imageId, lists, () => gone.isFetching.value, showGone],
  () => {
    if (!(cveId.value || imageId.value) || cve.value || image.value || !lists.value) return;
    if (!showGone.value) {
      showGone.value = true;
      goneForLink = true;
    } else if (gone.isSuccess.value && !gone.isFetching.value) {
      toast({
        variant: "info",
        message: t("siem.vulnerabilities.notFound", { name: raw(cveId.value || imageId.value) }),
      });
      closeRecord();
    }
  },
  { immediate: true },
);

function onView(value: string | number) {
  requestedView.value = value as View;
  facets.value = [];
  // CVEs and Images search the same way; Clusters has no search box to show or clear one.
  if (value === "clusters") search.value = "";
  closeRecord();
  analytics.track("security_tab_switched", { view: "vulnerabilities", tab: String(value) });
}
watch(orgId, () => {
  clearFilters();
  closeRecord();
});
</script>

<template>
  <OPageLayout
    :title="t('siem.vulnerabilities.title')"
    :subtitle="t('siem.vulnerabilities.subtitle')"
    icon="bug-report"
    bleed
    title-data-test="security-vulnerabilities-title"
  >
    <template v-if="freshness" #actions>
      <span class="text-text-secondary text-xs" data-test="security-vulnerabilities-freshness">{{
        freshness
      }}</span>
    </template>
    <template v-if="pending || failed || page.data.value?.state === 'ready'" #subnav>
      <OTabs
        v-if="!refusal"
        :model-value="view"
        data-test="security-vulnerabilities-view"
        @update:model-value="onView"
      >
        <OTab
          v-for="v in tabs"
          :key="v.key"
          :name="v.key"
          :data-test="`security-vulnerabilities-view-${v.key}`"
        >
          <span class="flex items-center gap-1.5">
            <OIcon :name="v.icon" size="sm" />
            {{ t(`siem.vulnerabilities.view.${v.key}`) }}
            <span
              class="bg-surface-subtle text-text-secondary text-2xs min-w-11 rounded-full px-1.5 text-center font-semibold tabular-nums"
              :class="{ invisible: !lists }"
              >{{ count(v.n) }}</span
            >
          </span>
        </OTab>
      </OTabs>
    </template>

    <SecurityAccessLock
      v-if="refusal"
      :denials="[viewDenial('streams', 'list', failedRequests(refusal))]"
      :reason="raw(forbiddenReason(refusal))"
      size="hero"
      data-test="security-vulnerabilities-access-lock"
    />
    <div
      v-else-if="page.data.value && page.data.value.state !== 'ready'"
      class="flex min-h-0 flex-1 items-center justify-center"
    >
      <OEmptyState
        size="hero"
        icon="bug-report"
        :title="t(`siem.vulnerabilities.${page.data.value.state}.title`)"
        :description="t(`siem.vulnerabilities.${page.data.value.state}.hint`)"
        :action-label="t('siem.vulnerabilities.openSources')"
        action-icon="cloud-upload"
        :data-test="`security-vulnerabilities-${page.data.value.state}`"
        @action="openSources"
      />
    </div>
    <div v-else class="flex min-h-0 flex-1 flex-col">
      <OTable
        v-if="view === 'cves'"
        ref="cveTable"
        :data="shownCves"
        :columns="cveColumns"
        row-key="id"
        :loading="busy"
        :error="failed ? t('siem.vulnerabilities.loadErrorHint') : null"
        :page-size="50"
        :page-size-options="[50, 100, 250]"
        :show-global-filter="false"
        :persist-columns="true"
        table-id="security-vulnerabilities-cves"
        :default-columns="false"
        enable-column-resize
        :get-row-status-color="(r: CveRow) => severityRailColor(RANK_TONE[r.sev])"
        :row-class="(r: CveRow) => (cveId === r.id ? '!bg-table-row-selected-bg' : '')"
        class="min-h-0 flex-1"
        data-test="security-vulnerabilities-cves"
        @row-click="(r: CveRow) => openRecord('cves', r.id)"
        @sort-change="() => nextTick(relocate)"
      >
        <template #toolbar>
          <div class="contents">
            <OSearchInput
              v-model="search"
              :placeholder="t('siem.vulnerabilities.searchCves')"
              class="min-w-0 flex-1 md:min-w-48"
              data-test="security-vulnerabilities-search"
            />
            <OStatStrip
              compact-values
              :items="stats"
              :loading="pending"
              selectable
              :row="false"
              class="max-md:order-last [&_[data-test=o-stat-card-value]]:min-w-9"
              multiple
              :selected-keys="facets"
              data-test="security-vulnerabilities-stats"
              @update:selected-keys="facets = $event as Facet[]"
            />
            <OSwitch
              :model-value="showGone"
              @update:model-value="setGone(!!$event)"
              :label="t('siem.vulnerabilities.includeGone')"
              size="sm"
              data-test="security-vulnerabilities-include-gone"
            />
          </div>
        </template>
        <template #toolbar-trailing>
          <OButton
            variant="outline"
            size="icon-sm"
            icon-left="refresh"
            :loading="busy"
            :aria-label="t('siem.vulnerabilities.refresh')"
            data-test="security-vulnerabilities-refresh"
            @click="refresh"
          >
            <OTooltip side="bottom" :content="t('siem.vulnerabilities.refresh')" />
          </OButton>
        </template>
        <template #subheader>
          <SecurityNotices
            :notices="notices"
            class="mx-page-edge my-2"
            data-test="security-vulnerabilities-notices"
          />
        </template>
        <template #cell-severity="{ row }">
          <OTag
            type="severity"
            :value="severityTagValue(RANK_TONE[row.sev])"
            :label="rankLabel(t, row.sev)"
            size="xs"
          />
        </template>
        <template #cell-id="{ row }">
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="text-text-heading truncate font-mono text-xs font-semibold">{{
              row.id
            }}</span>
            <OTag v-if="row.isNew" variant="primary-soft" size="xs" class="shrink-0"
              >{{ t("siem.vulnerabilities.new")
              }}<OTooltip
                :content="
                  t(`siem.vulnerabilities.${row.sev >= 3 ? 'newHint' : 'newScoredHint'}`, {
                    day: securityDay(row.since! / 1000),
                  })
                "
            /></OTag>
          </div>
        </template>
        <template #cell-clusters="{ row }">
          <SecurityVulnClusters :clusters="foundFirst(row.clusters)" one-line />
        </template>
        <template #cell-package="{ row }">
          <div v-if="row.packages.length" class="flex min-w-0 items-center gap-1">
            <OTruncatedText class="font-mono text-xs">{{ row.packages[0].name }}</OTruncatedText>
            <OTag
              v-if="row.packages.length > 1"
              type="countChip"
              value="neutral"
              class="shrink-0"
              data-test="security-vulnerability-packages-more"
              >{{ raw(`+${row.packages.length - 1}`)
              }}<OTooltip max-width="28rem">
                <template #content>
                  <div v-for="p in row.packages" :key="p.name" class="font-mono wrap-anywhere">
                    {{ p.name }}
                  </div>
                </template>
              </OTooltip></OTag
            >
          </div>
          <span v-else class="text-text-secondary">—</span>
        </template>
        <template #cell-fixed="{ row }">
          <span v-if="row.fixed.length === 1" class="truncate font-mono text-xs">{{
            row.fixed[0]
          }}</span>
          <span v-else-if="row.fixed.length" class="text-xs"
            >{{ t("siem.vulnerabilities.versionCount", { n: row.fixed.length }, row.fixed.length)
            }}<OTooltip max-width="36rem">
              <template #content>
                <div class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 font-mono">
                  <template v-for="p in row.packages" :key="p.name">
                    <span class="wrap-anywhere">{{ p.name }}</span>
                    <span class="wrap-anywhere">{{ p.fixed.join(", ") || "—" }}</span>
                  </template>
                </div>
              </template>
            </OTooltip></span
          >
          <span v-else class="text-text-secondary">—</span>
        </template>
        <template #cell-images="{ row }">
          <span class="tabular-nums">{{ count(row.images) }}</span>
        </template>
        <template #cell-score="{ row }">
          <span v-if="row.score" class="tabular-nums">{{ row.score.toFixed(1) }}</span>
          <span v-else class="text-text-secondary">—</span>
        </template>
        <template #cell-last="{ row }">
          <span v-if="row.gone || stale" class="text-xs">{{
            t("siem.vulnerabilities.notSeenSince", { day: securityDay(row.last / 1000) })
          }}</span>
          <OTimeCell v-else :value="row.last" unit="us" :now="now" />
        </template>
        <template #error="{ message }">
          <OEmptyState
            size="block"
            icon="error-outline"
            :title="t('siem.vulnerabilities.loadError')"
            :description="raw(message)"
            :action-label="t('siem.vulnerabilities.retry')"
            data-test="security-vulnerabilities-error"
            @action="refresh"
          />
        </template>
        <template #empty>
          <OEmptyState
            v-if="!busy"
            size="block"
            :icon="filtered ? 'search-off' : 'bug-report'"
            :title="t(`siem.vulnerabilities.${filtered ? 'noCveMatch' : 'noCves'}`)"
            :description="filtered ? undefined : t('siem.vulnerabilities.noCvesHint')"
            :filtered="filtered"
            data-test="security-vulnerabilities-empty"
            @action="clearFilters"
          />
        </template>
      </OTable>

      <OTable
        v-else-if="view === 'images'"
        ref="imageTable"
        :data="shownImages"
        :columns="imageColumns"
        row-key="id"
        :loading="busy"
        :error="failed ? t('siem.vulnerabilities.loadErrorHint') : null"
        :page-size="50"
        :page-size-options="[50, 100, 250]"
        :show-global-filter="false"
        :persist-columns="true"
        table-id="security-vulnerabilities-images"
        :default-columns="false"
        enable-column-resize
        :row-class="(r: ImageRow) => (imageId === r.id ? '!bg-table-row-selected-bg' : '')"
        class="min-h-0 flex-1"
        data-test="security-vulnerabilities-images"
        @row-click="(r: ImageRow) => openRecord('images', r.id)"
        @sort-change="() => nextTick(relocate)"
      >
        <template #toolbar>
          <div class="contents">
            <OSearchInput
              ref="imageSearch"
              v-model="search"
              :placeholder="t('siem.vulnerabilities.searchImages')"
              class="min-w-0 flex-1 md:min-w-48"
              data-test="security-vulnerabilities-search"
            />
            <OSwitch
              :model-value="showGone"
              @update:model-value="setGone(!!$event)"
              :label="t('siem.vulnerabilities.includeGone')"
              size="sm"
              data-test="security-vulnerabilities-include-gone"
            />
          </div>
        </template>
        <template #toolbar-trailing>
          <OButton
            variant="outline"
            size="icon-sm"
            icon-left="refresh"
            :loading="busy"
            :aria-label="t('siem.vulnerabilities.refresh')"
            data-test="security-vulnerabilities-refresh"
            @click="refresh"
          >
            <OTooltip side="bottom" :content="t('siem.vulnerabilities.refresh')" />
          </OButton>
        </template>
        <template #subheader>
          <SecurityNotices
            :notices="notices"
            class="mx-page-edge my-2"
            data-test="security-vulnerabilities-notices"
          />
        </template>
        <template #cell-id="{ row }">
          <span
            class="text-text-heading block font-mono text-xs font-semibold wrap-anywhere whitespace-normal"
            >{{ row.id }}</span
          >
        </template>
        <template #cell-clusters="{ row }">
          <SecurityVulnClusters :clusters="foundFirst(row.clusters)" one-line />
        </template>
        <template v-for="[key] in IMAGE_COUNTS" :key="key" #[`cell-${key}`]="{ row }">
          <span
            class="tabular-nums"
            :class="
              !row[key]
                ? 'text-text-secondary'
                : key === 'critical'
                  ? 'text-status-error-text font-semibold'
                  : ''
            "
            >{{ imageCount(row, key) }}</span
          >
        </template>
        <template #cell-last="{ row }">
          <span v-if="row.gone || stale" class="text-xs">{{
            t("siem.vulnerabilities.notSeenSince", { day: securityDay(row.last / 1000) })
          }}</span>
          <OTimeCell v-else :value="row.last" unit="us" :now="now" />
        </template>
        <template #error="{ message }">
          <OEmptyState
            size="block"
            icon="error-outline"
            :title="t('siem.vulnerabilities.loadError')"
            :description="raw(message)"
            :action-label="t('siem.vulnerabilities.retry')"
            data-test="security-vulnerabilities-error"
            @action="refresh"
          />
        </template>
        <template #empty>
          <OEmptyState
            v-if="!busy"
            size="block"
            icon="search-off"
            :title="t('siem.vulnerabilities.noImageMatch')"
            :filtered="filtered"
            data-test="security-vulnerabilities-empty"
            @action="clearFilters"
          />
        </template>
        <template v-if="lists" #footer-note>
          <span class="text-text-secondary text-xs">{{
            t("siem.vulnerabilities.imagesNote")
          }}</span>
        </template>
      </OTable>

      <OTable
        v-else
        :data="clusterRows"
        :columns="clusterColumns"
        row-key="id"
        :loading="busy"
        :error="failed ? t('siem.vulnerabilities.loadErrorHint') : null"
        :show-global-filter="false"
        class="min-h-0 flex-1"
        data-test="security-vulnerabilities-clusters"
        @row-click="openCluster"
      >
        <template #subheader>
          <SecurityNotices
            :notices="notices"
            class="mx-page-edge my-2"
            data-test="security-vulnerabilities-notices"
          />
        </template>
        <template #cell-id="{ row }">
          <span class="text-text-heading truncate font-medium">{{ row.id }}</span>
        </template>
        <template #cell-last="{ row }">
          <OTimeCell :value="row.last" unit="us" :now="now" />
        </template>
        <template #cell-images="{ row }">
          <span class="tabular-nums">{{ count(row.images) }}</span>
        </template>
        <template #error="{ message }">
          <OEmptyState
            size="block"
            icon="error-outline"
            :title="t('siem.vulnerabilities.loadError')"
            :description="raw(message)"
            :action-label="t('siem.vulnerabilities.retry')"
            data-test="security-vulnerabilities-error"
            @action="refresh"
          />
        </template>
        <template v-if="lists" #footer-note>
          <span class="text-text-secondary text-xs">{{
            t("siem.vulnerabilities.clustersNote")
          }}</span>
        </template>
      </OTable>
    </div>

    <SecurityVulnCveDrawer
      v-if="cve && snapshot"
      :org-id="orgId"
      :snapshot="snapshot"
      :cve="cve"
      :stale="stale"
      :include-gone="showGone"
      :index="cveNav.index.value"
      :total="total"
      :share-url="shareUrl"
      @close="closeRecord"
      @step="step"
      @image="openRecord('images', $event)"
    />
    <SecurityVulnImageDrawer
      v-else-if="image && snapshot"
      :org-id="orgId"
      :snapshot="snapshot"
      :image="image"
      :stale="stale"
      :index="imageNav.index.value"
      :total="total"
      :share-url="shareUrl"
      @close="closeRecord"
      @step="step"
      @cve="openRecord('cves', $event)"
    />
  </OPageLayout>
</template>
