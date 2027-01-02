<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { securityTime } from "@/utils/security/time";
import { computed, onMounted, ref, watch } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import { useStore } from "vuex";
import { useRoute, useRouter } from "vue-router";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import SecurityNotices, { type SecurityNotice } from "@/components/security/SecurityNotices.vue";
import SecurityAccessLock from "@/components/security/SecurityAccessLock.vue";
import { failedRequests, viewDenial } from "@/composables/useAccessStore";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import SecurityRecordDrawer, {
  type RecordFact,
  type RecordTab,
} from "@/components/security/SecurityRecordDrawer.vue";
import { useSiemDetections } from "@/composables/security/useSiemDetections";
import {
  countsByAlert,
  useAlertHistorySummary,
} from "@/composables/security/useAlertHistorySummary";
import { useQuery } from "@tanstack/vue-query";
import { mitreCoverageQuery, sigmaCatalogQuery } from "@/services/securitySigma.queries";
import type {
  CatalogRule,
  TechniqueCell as CoverageCell,
  TechniqueState,
} from "@/services/securitySigma";
import {
  heatLevel,
  parentTechnique,
  techniqueUrl,
  type AttackTactic,
} from "@/utils/security/mitre";
import { severityTagValue, toneLabelKey, toneOfSigmaLevel } from "@/utils/security/severity";
import { formatEventCount } from "@/utils/formatters";
import { useSecurityAccess } from "@/composables/security/useSecurityAccess";

type TechniqueCell = Omit<CoverageCell, "catalogRules"> & { catalogRules: CatalogRule[] };

const STATE_RANK: Record<TechniqueState, number> = {
  firing: 0,
  covered: 1,
  available: 2,
  none: 3,
};

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
const orgId = computed(() => store.state.selectedOrganization?.identifier ?? "");
// Enabling a rule creates a detection, which is authoring.
const { canAuthor } = useSecurityAccess();

const RANGES = [
  { value: "1h", minutes: 60 },
  { value: "24h", minutes: 1440 },
  { value: "7d", minutes: 10080 },
  { value: "30d", minutes: 43200 },
] as const;
type RangeKey = (typeof RANGES)[number]["value"];
const range = ref<RangeKey>(
  RANGES.some((r) => r.value === route.query.period) ? (route.query.period as RangeKey) : "7d",
);
function onRangeChange(value: unknown) {
  if (!value || value === range.value) return;
  range.value = value as RangeKey;
  analytics.track("security_time_range_changed", { view: "mitre", range: range.value });
  router.replace({ query: { ...route.query, period: range.value } });
  void loadHistory();
}

const {
  siemRows,
  byId,
  loading: rulesLoading,
  error: rulesError,
  forbidden: rulesForbidden,
  failure: rulesFailure,
  load: loadDetections,
} = useSiemDetections();
const history = useAlertHistorySummary();
// Coverage is Security-gated, but firing counts need the alert reads; without them 0 would read as quiet.
// Set once both reads settle, so a reload holds the lock instead of flashing a false 0.
const refused = ref(false);
const denials = computed(() =>
  refused.value
    ? [viewDenial("alerts", "list", failedRequests(rulesFailure.value, history.failure.value))]
    : [],
);
const lastRunAt = ref<number | null>(null);
let detectionsReady: Promise<void> = Promise.resolve();

const notices = computed<SecurityNotice[]>(() => {
  const out: SecurityNotice[] = [];
  if (coverageQuery.error.value) {
    out.push({
      key: "coverage-error",
      tone: "error",
      text: t("siem.mitrePage.coverageError", { reason: coverageQuery.error.value.message }),
      dataTest: "security-mitre-coverage-error",
    });
  }
  if (rulesError.value) {
    out.push({
      key: "rules-error",
      tone: "error",
      text: t("siem.overview.rulesError", { reason: rulesError.value }),
      dataTest: "security-mitre-rules-error",
    });
  }
  if (history.error.value) {
    out.push({
      key: "history-error",
      tone: "error",
      text: t("siem.overview.historyError", { reason: history.error.value }),
      dataTest: "security-mitre-history-error",
    });
  }
  if (history.partial.value) {
    out.push({
      key: "summary-partial",
      tone: "warning",
      text: t("siem.mitrePage.summaryPartial"),
      dataTest: "security-mitre-summary-partial",
    });
  }
  if (history.effectiveStartMs.value) {
    out.push({
      key: "history-narrowed",
      tone: "warning",
      text: t("siem.mitrePage.historyNarrowed", {
        from: securityTime(history.effectiveStartMs.value),
      }),
      dataTest: "security-mitre-history-narrowed",
    });
  }
  return out;
});

async function loadHistory() {
  // The summary is scoped to SIEM alert ids, which are only known once detections land.
  await detectionsReady;
  const end = Date.now();
  const minutes = RANGES.find((r) => r.value === range.value)!.minutes;
  const alertIds = siemRows.value.map((row) => String(row.alert.id ?? "")).filter(Boolean);
  // Fine buckets keep each technique's "last fired" within minutes of the real firing.
  const bucketMs = Math.max(60_000, Math.ceil((minutes * 60_000) / 400));
  await history.load(orgId.value, end - minutes * 60_000, end, { alertIds, bucketMs });
  if (!rulesLoading.value && !history.loading.value) {
    refused.value = rulesForbidden.value || history.forbidden.value;
  }
  lastRunAt.value = Date.now();
}
const coverageQuery = useQuery(() => ({
  ...mitreCoverageQuery(orgId.value),
  enabled: !!orgId.value,
}));
const catalogQuery = useQuery(() => ({
  ...sigmaCatalogQuery(orgId.value),
  enabled: !!orgId.value,
}));
const catalog = computed<CatalogRule[]>(() => catalogQuery.data.value?.rules ?? []);

function refresh() {
  detectionsReady = loadDetections(orgId.value);
  void loadHistory();
  void coverageQuery.refetch();
}
onMounted(refresh);
watch(orgId, refresh);

const loading = computed(
  () => rulesLoading.value || history.loading.value || coverageQuery.isPending.value,
);
const attackVersion = computed(() => coverageQuery.data.value?.attackVersion ?? "");

/** One entry per detection that fired; `timeMs` is the start of its newest firing bucket. */
const firings = computed(() =>
  denials.value.length
    ? []
    : [...countsByAlert(history.rows.value)].flatMap(([alertId, counts]) => {
        const det = byId.value.get(alertId);
        return det && counts.firings
          ? [
              {
                id: alertId,
                name: det.meta.title,
                timeMs: counts.lastFiringMs ?? 0,
                techniques: det.meta.techniques,
                count: counts.firings,
              },
            ]
          : [];
      }),
);

/** Firings per technique, each detection counted once per technique it carries. */
const firingsByTechnique = computed(() => {
  const out = new Map<string, number>();
  for (const f of firings.value) {
    for (const tech of new Set(f.techniques.map((x) => x.trim().toUpperCase()))) {
      out.set(tech, (out.get(tech) ?? 0) + f.count);
    }
  }
  return out;
});

const byHeat = (a: TechniqueCell, b: TechniqueCell) =>
  STATE_RANK[a.state] - STATE_RANK[b.state] || b.firings - a.firings || a.id.localeCompare(b.id);

/** Newest firing per technique, for the drawer's "last fired". */
const lastFiredByTechnique = computed(() => {
  const out = new Map<string, number>();
  for (const f of firings.value) {
    for (const tech of new Set(f.techniques.map((x) => x.trim().toUpperCase()))) {
      out.set(tech, Math.max(out.get(tech) ?? 0, f.timeMs));
    }
  }
  return out;
});

/** The server's coverage with the window's firing counts laid over it and re-sorted. */
const matrix = computed(() => {
  const coverage = coverageQuery.data.value;
  const rules = new Map(catalog.value.map((r) => [r.key, r]));
  const cells = new Map<string, TechniqueCell>();
  for (const cell of coverage?.matrix.cells ?? []) {
    const count = firingsByTechnique.value.get(cell.id) ?? 0;
    cells.set(cell.id, {
      ...cell,
      catalogRules: cell.catalogRules.flatMap((key) => rules.get(key) ?? []),
      firings: count,
      lastFiredMs: count ? (lastFiredByTechnique.value.get(cell.id) ?? null) : null,
      state: count > 0 ? "firing" : cell.state,
    });
  }
  const pick = (ids: string[]) => ids.flatMap((id) => cells.get(id) ?? []).sort(byHeat);
  return {
    columns: (coverage?.matrix.columns ?? []).map((col) => ({
      tactic: col.tactic as AttackTactic,
      cells: pick(col.cells),
    })),
    unmapped: pick(coverage?.matrix.unmapped ?? []),
    cells,
  };
});
const summary = computed(() => {
  const base = coverageQuery.data.value?.summary ?? {
    tacticsCovered: 0,
    tacticsTotal: 0,
    techniquesCovered: 0,
    techniquesTotal: 0,
    techniquesFiring: 0,
    gaps: 0,
  };
  const firing = [...matrix.value.cells.values()].filter((c) => c.firings > 0);
  return { ...base, techniquesFiring: new Set(firing.map((c) => parentTechnique(c.id))).size };
});

type View = "all" | "covered" | "gaps" | "firing";
const view = ref<View>("all");
const search = ref("");

function visible(cell: TechniqueCell): boolean {
  if (view.value === "covered" && cell.enabledCount === 0) return false;
  if (view.value === "gaps" && cell.enabledCount > 0) return false;
  if (view.value === "firing" && !denials.value.length && cell.firings === 0) return false;
  const q = search.value.trim().toLowerCase();
  if (!q) return true;
  return (
    cell.id.toLowerCase().includes(q) ||
    cell.catalogRules.some((r) => r.title.toLowerCase().includes(q)) ||
    cell.detections.some((d) => d.name.toLowerCase().includes(q))
  );
}

const columns = computed(() =>
  matrix.value.columns.map((col) => ({
    ...col,
    shown: col.cells.filter(visible),
    covered: col.cells.filter((c) => c.enabledCount > 0).length,
  })),
);
const unmapped = computed(() => matrix.value.unmapped.filter(visible));
const filtered = computed(() => view.value !== "all" || !!search.value.trim());

/** Reading order for next/previous: down each column, left to right. */
const order = computed(() => {
  const seen = new Set<string>();
  const out: TechniqueCell[] = [];
  for (const col of columns.value) {
    for (const cell of col.shown) {
      if (!seen.has(cell.id)) {
        seen.add(cell.id);
        out.push(cell);
      }
    }
  }
  for (const cell of unmapped.value) if (!seen.has(cell.id)) out.push(cell);
  return out;
});

const stats = computed<StatItem[]>(() => [
  {
    key: "firing",
    label: t("siem.mitrePage.stat.firing"),
    value: denials.value.length ? "—" : summary.value.techniquesFiring,
    icon: "local-fire-department",
    tone: "error",
    selectable: !denials.value.length,
    dataTest: "security-mitre-stat-firing",
  },
  {
    key: "gaps",
    label: t("siem.mitrePage.stat.gaps"),
    value: summary.value.gaps,
    icon: "grid-on",
    tone: "warning",
    dataTest: "security-mitre-stat-gaps",
  },
  {
    key: "covered",
    label: t("siem.mitrePage.stat.techniques", { total: summary.value.techniquesTotal }),
    value: summary.value.techniquesCovered,
    max: summary.value.techniquesTotal || undefined,
    icon: "verified-user",
    tone: "success",
    dataTest: "security-mitre-stat-covered",
  },
  {
    key: "tactics",
    label: t("siem.mitrePage.stat.tactics", { total: summary.value.tacticsTotal }),
    value: summary.value.tacticsCovered,
    max: summary.value.tacticsTotal,
    icon: "target",
    tone: "primary",
    selectable: false,
    dataTest: "security-mitre-stat-tactics",
  },
]);
const selectedStat = computed(() => (view.value === "all" ? null : view.value));
function onStat(key: string) {
  view.value = view.value === key ? "all" : (key as View);
}

const HEAT_CLASS = [
  "",
  "bg-badge-orange-soft-bg text-badge-orange-soft-text border-transparent",
  "bg-badge-error-soft-bg text-badge-error-soft-text border-transparent",
  "bg-badge-error-solid-bg text-badge-error-solid-text border-transparent",
];
function cellClass(cell: TechniqueCell): string {
  if (cell.firings > 0) return HEAT_CLASS[heatLevel(cell.firings)];
  if (cell.enabledCount > 0)
    return "bg-badge-success-soft-bg text-badge-success-soft-text border-transparent";
  if (cell.state === "none") return "bg-surface-base text-text-secondary border-border-subtle";
  return "bg-surface-base text-text-secondary border-border-default border-dashed";
}

function cellCaption(cell: TechniqueCell) {
  if (cell.enabledCount) return t("siem.mitrePage.cellEnabled", cell.enabledCount);
  if (cell.catalogRules.length) {
    return t("siem.mitrePage.cellAvailable", cell.catalogRules.length);
  }
  return t("siem.mitrePage.cellNone");
}

const selectedId = ref<string | null>(null);
const selected = computed(() =>
  selectedId.value ? (matrix.value.cells.get(selectedId.value) ?? null) : null,
);
const selectedIndex = computed(() => {
  const i = order.value.findIndex((c) => c.id === selectedId.value);
  return i === -1 ? null : i;
});
const drawerTab = ref("detections");

function openCell(cell: TechniqueCell) {
  if (!selectedId.value) analytics.track("security_detail_opened", { view: "mitre" });
  selectedId.value = cell.id;
}
function step(delta: number) {
  const i = selectedIndex.value;
  if (i === null) return;
  const next = order.value[i + delta];
  if (next) selectedId.value = next.id;
}

const installed = computed(
  () => new Set(siemRows.value.map((row) => row.meta.sigmaId).filter(Boolean)),
);
const availableRules = computed(() =>
  (selected.value?.catalogRules ?? []).filter((r) => !r.id || !installed.value.has(r.id)),
);
const recentFirings = computed(() =>
  selected.value
    ? firings.value
        .filter((f) => f.techniques.some((x) => x.toUpperCase() === selected.value!.id))
        .sort((a, b) => b.timeMs - a.timeMs)
        .slice(0, 50)
    : [],
);

const drawerTone = computed(() => {
  const cell = selected.value;
  if (!cell) return "neutral" as const;
  if (cell.firings > 0)
    return heatLevel(cell.firings) >= 2 ? ("critical" as const) : ("high" as const);
  return cell.enabledCount > 0 ? ("success" as const) : ("neutral" as const);
});

const drawerFacts = computed<RecordFact[]>(() => {
  const cell = selected.value;
  if (!cell) return [];
  return [
    { label: t("siem.mitrePage.fact.state"), value: t(`siem.mitrePage.state.${cell.state}`) },
    { label: t("siem.mitrePage.fact.enabled"), value: cell.enabledCount },
    { label: t("siem.mitrePage.fact.catalog"), value: cell.catalogRules.length },
    {
      label: t("siem.mitrePage.fact.firings", { range: t(`siem.range.${range.value}`) }),
      value: denials.value.length ? "—" : formatEventCount(cell.firings),
    },
  ];
});

const drawerTabs = computed<RecordTab[]>(() => [
  {
    name: "detections",
    label: t("siem.mitrePage.tab.detections"),
    icon: "shield-alert-outline",
    count: (selected.value?.detections.length ?? 0) + availableRules.value.length,
  },
  {
    name: "firings",
    label: t("siem.mitrePage.tab.firings"),
    icon: "local-fire-department",
    count: selected.value?.firings ?? 0,
  },
  { name: "reference", label: t("siem.mitrePage.tab.reference"), icon: "menu-book" },
]);

function enableRule(ruleId: string | undefined) {
  if (!canAuthor.value) return;
  router.push({
    path: "/security/detections",
    query: { org_identifier: orgId.value, ...(ruleId ? { sigma_id: ruleId } : {}) },
  });
}
function openDetections() {
  router.push({ path: "/security/detections", query: { org_identifier: orgId.value } });
}
</script>

<template>
  <OPageLayout
    :title="t('siem.mitrePage.title')"
    :subtitle="t('siem.mitrePage.subtitle')"
    icon="grid-on"
    scroll
    pad-y
    title-data-test="security-mitre-title"
  >
    <template #actions>
      <div class="flex items-center gap-2">
        <OToggleGroup
          :model-value="range"
          data-test="security-mitre-range"
          @update:model-value="onRangeChange"
        >
          <OToggleGroupItem
            v-for="r in RANGES"
            :key="r.value"
            :value="r.value"
            size="sm"
            :data-test="`security-mitre-range-${r.value}`"
          >
            {{ t(`siem.range.${r.value}`) }}
          </OToggleGroupItem>
        </OToggleGroup>
        <ORefreshButton
          :last-run-at="lastRunAt"
          :loading="loading"
          data-test="security-mitre-refresh"
          @click="refresh"
        />
      </div>
    </template>

    <div class="flex flex-col gap-4 pb-4">
      <SecurityNotices :notices="notices" data-test="security-mitre-notices" />
      <SecurityAccessLock
        v-if="denials.length"
        :denials="denials"
        data-test="security-mitre-access-lock"
      />

      <OStatStrip
        compact-values
        :items="stats"
        :loading="(rulesLoading && !siemRows.length) || lastRunAt === null"
        selectable
        :row="false"
        :selected-key="selectedStat"
        data-test="security-mitre-stats"
        @select="onStat"
      />

      <div class="flex flex-wrap items-center gap-3">
        <OToggleGroup
          :model-value="view"
          data-test="security-mitre-view"
          @update:model-value="(v: unknown) => (view = (v as View) || 'all')"
        >
          <OToggleGroupItem value="all" size="sm" data-test="security-mitre-view-all">{{
            t("siem.mitrePage.view.all")
          }}</OToggleGroupItem>
          <OToggleGroupItem value="covered" size="sm" data-test="security-mitre-view-covered">{{
            t("siem.mitrePage.view.covered")
          }}</OToggleGroupItem>
          <OToggleGroupItem value="gaps" size="sm" data-test="security-mitre-view-gaps">{{
            t("siem.mitrePage.view.gaps")
          }}</OToggleGroupItem>
          <OToggleGroupItem
            value="firing"
            size="sm"
            :disabled="!!denials.length"
            data-test="security-mitre-view-firing"
            >{{ t("siem.mitrePage.view.firing") }}</OToggleGroupItem
          >
        </OToggleGroup>
        <div class="w-72">
          <OSearchInput
            v-model="search"
            :placeholder="t('siem.mitrePage.search')"
            size="sm"
            data-test="security-mitre-search"
          />
        </div>
        <div class="flex-1" />
        <div class="text-2xs text-text-secondary flex flex-wrap items-center gap-3 max-md:gap-y-1">
          <span class="flex items-center gap-1.5">
            <span class="flex items-center gap-0.5">
              <span class="bg-badge-orange-soft-bg rounded-default size-3" />
              <span class="bg-badge-error-soft-bg rounded-default size-3" />
              <span class="bg-badge-error-solid-bg rounded-default size-3" />
            </span>
            {{ t("siem.mitrePage.legend.firing") }}
          </span>
          <span class="flex items-center gap-1.5">
            <span class="bg-badge-success-soft-bg rounded-default size-3" />
            {{ t("siem.mitrePage.legend.covered") }}
          </span>
          <span class="flex items-center gap-1.5">
            <span class="border-border-default rounded-default size-3 border border-dashed" />
            {{ t("siem.mitrePage.legend.available") }}
          </span>
          <span class="flex items-center gap-1.5">
            <span class="border-border-subtle rounded-default size-3 border" />
            {{ t("siem.mitrePage.legend.none") }}
          </span>
        </div>
      </div>

      <div
        class="bg-card-glass-bg border-border-default rounded-surface overflow-x-auto border"
        data-test="security-mitre-matrix"
      >
        <div class="grid grid-cols-[repeat(14,minmax(6.5rem,1fr))] gap-px">
          <div
            v-for="col in columns"
            :key="col.tactic"
            class="flex min-w-0 flex-col"
            :data-test="`security-mitre-column-${col.tactic}`"
          >
            <div
              class="border-border-default bg-surface-panel sticky top-0 flex min-h-16 flex-col justify-between border-b px-2 py-2"
            >
              <div class="text-text-heading text-xs leading-tight font-semibold">
                {{ t(`siem.mitre.tactics.${col.tactic}`) }}
              </div>
              <div class="text-2xs text-text-secondary tabular-nums">
                {{
                  t("siem.mitrePage.columnCount", { covered: col.covered, total: col.cells.length })
                }}
              </div>
            </div>
            <div class="flex flex-col gap-1.5 p-1">
              <template v-if="rulesLoading && !siemRows.length">
                <OSkeleton v-for="n in 3" :key="n" class="h-12" />
              </template>
              <template v-else>
                <div
                  v-for="cell in col.shown"
                  :key="cell.id"
                  role="button"
                  tabindex="0"
                  class="rounded-default hover:border-accent focus-visible:border-accent flex cursor-pointer flex-col gap-0.5 border px-1.5 py-1.5 transition-colors"
                  :class="[cellClass(cell), { '!border-accent': selectedId === cell.id }]"
                  :data-test="`security-mitre-cell-${cell.id}`"
                  @click="openCell(cell)"
                  @keydown.enter="openCell(cell)"
                  @keydown.space.prevent="openCell(cell)"
                >
                  <div class="flex items-center justify-between gap-1">
                    <span class="font-mono text-xs font-semibold">{{ cell.id }}</span>
                    <span v-if="cell.firings" class="text-2xs font-semibold tabular-nums">
                      {{ formatEventCount(cell.firings) }}
                    </span>
                  </div>
                  <span class="text-2xs truncate opacity-80">{{ cellCaption(cell) }}</span>
                  <OTooltip
                    :content="
                      raw(
                        [cell.name, ...cell.catalogRules.map((r) => r.title)]
                          .filter(Boolean)
                          .join(' · '),
                      )
                    "
                  />
                </div>
              </template>
              <span
                v-if="!col.shown.length && !(rulesLoading && !siemRows.length)"
                class="text-2xs text-text-secondary px-1 py-2 text-center"
                >—</span
              >
            </div>
          </div>
        </div>
      </div>

      <OEmptyState
        v-if="filtered && !order.length && !rulesLoading"
        size="block"
        icon="search-off"
        :title="t('siem.mitrePage.noMatch')"
        filtered
        data-test="security-mitre-empty"
        @action="
          () => {
            view = 'all';
            search = '';
          }
        "
      />

      <div v-if="unmapped.length" class="flex flex-col gap-2" data-test="security-mitre-unmapped">
        <span class="text-text-secondary text-xs font-semibold">{{
          t("siem.mitrePage.unmapped")
        }}</span>
        <div class="flex flex-wrap gap-1.5">
          <OTag
            v-for="cell in unmapped"
            :key="cell.id"
            clickable
            variant="default-soft"
            shape="rounded"
            size="sm"
            :data-test="`security-mitre-unmapped-${cell.id}`"
            @click="openCell(cell)"
            >{{ cell.id }}</OTag
          >
        </div>
      </div>

      <p class="text-2xs text-text-secondary">
        {{
          t("siem.mitrePage.footnote", {
            n: catalog.length,
            total: summary.techniquesTotal,
            version: attackVersion,
          })
        }}
      </p>
    </div>

    <SecurityRecordDrawer
      v-if="selected"
      :open="!!selected"
      v-model:tab="drawerTab"
      :title="selected.name ? raw(`${selected.id} ${selected.name}`) : raw(selected.id)"
      :eyebrow="t('siem.mitrePage.drawerEyebrow')"
      :subtitle="selected.tactics.map((x) => t(`siem.mitre.tactics.${x}`)).join(' · ')"
      icon="grid-on"
      :tone="drawerTone"
      :facts="drawerFacts"
      :tabs="drawerTabs"
      :index="selectedIndex"
      :total="order.length"
      data-test="security-mitre-drawer"
      @close="selectedId = null"
      @prev="step(-1)"
      @next="step(1)"
    >
      <template #chips>
        <OTag
          :variant="
            selected.state === 'firing'
              ? 'error-soft'
              : selected.state === 'covered'
                ? 'success-soft'
                : 'default-soft'
          "
          size="sm"
          >{{ t(`siem.mitrePage.state.${selected.state}`) }}</OTag
        >
        <OTag v-for="tactic in selected.tactics" :key="tactic" variant="primary-soft" size="sm">{{
          t(`siem.mitre.tactics.${tactic}`)
        }}</OTag>
        <OTag
          v-if="parentTechnique(selected.id) !== selected.id"
          variant="default-soft"
          size="sm"
          class="font-mono"
          >{{ t("siem.mitrePage.subOf", { id: parentTechnique(selected.id) }) }}</OTag
        >
      </template>

      <template #tab-detections>
        <div class="flex flex-col gap-2">
          <span class="text-text-secondary text-xs font-semibold tracking-wide uppercase">{{
            t("siem.mitrePage.yourDetections")
          }}</span>
          <div
            v-for="det in selected.detections"
            :key="det.name"
            class="border-border-default rounded-surface flex items-center gap-2 border p-3"
            :data-test="`security-mitre-detection-${det.name}`"
          >
            <OTag
              type="severity"
              :value="severityTagValue(toneOfSigmaLevel(det.level))"
              :label="t(toneLabelKey(toneOfSigmaLevel(det.level)))"
              size="xs"
            />
            <span class="text-text-heading min-w-0 flex-1 truncate text-sm font-medium">{{
              det.name
            }}</span>
            <OTag :variant="det.enabled ? 'success-soft' : 'default-soft'" size="xs">
              {{ det.enabled ? t("siem.mitrePage.enabled") : t("siem.mitrePage.disabled") }}
            </OTag>
          </div>
          <OEmptyState
            v-if="!selected.detections.length"
            size="inline"
            icon="shield-alert-outline"
            :title="t('siem.mitrePage.noDetections')"
          />
        </div>

        <div v-if="availableRules.length" class="flex flex-col gap-2">
          <span class="text-text-secondary text-xs font-semibold tracking-wide uppercase">{{
            t("siem.mitrePage.inCatalog")
          }}</span>
          <div
            v-for="rule in availableRules"
            :key="rule.key"
            class="border-border-default rounded-surface flex items-start gap-3 border border-dashed p-3"
            :data-test="`security-mitre-catalog-${rule.id}`"
          >
            <div class="flex min-w-0 flex-1 flex-col gap-1">
              <div class="flex items-center gap-2">
                <OTag
                  type="severity"
                  :value="severityTagValue(toneOfSigmaLevel(rule.level))"
                  :label="t(toneLabelKey(toneOfSigmaLevel(rule.level)))"
                  size="xs"
                />
                <span class="text-text-heading min-w-0 truncate text-sm font-medium">{{
                  rule.title
                }}</span>
              </div>
              <span class="text-text-secondary font-mono text-xs">{{ rule.logsourceLabel }}</span>
              <p v-if="rule.description" class="text-text-secondary line-clamp-2 text-xs">
                {{ rule.description }}
              </p>
            </div>
            <OButton
              v-if="canAuthor"
              variant="outline"
              size="sm"
              icon-left="add"
              :data-test="`security-mitre-enable-${rule.id}`"
              @click="enableRule(rule.key)"
            >
              {{ t("siem.mitrePage.enable") }}
            </OButton>
          </div>
        </div>
      </template>

      <template #tab-firings>
        <SecurityAccessLock
          v-if="denials.length"
          :denials="denials"
          data-test="security-mitre-firings-access-lock"
        />
        <OEmptyState
          v-else-if="!recentFirings.length"
          size="inline"
          icon="task-alt"
          :title="t('siem.mitrePage.noFirings', { range: t(`siem.range.${range}`) })"
        />
        <div v-else class="border-border-default rounded-surface overflow-hidden border">
          <div
            v-for="f in recentFirings"
            :key="f.id"
            class="border-border-subtle flex items-center gap-3 border-b px-3 py-2 last:border-b-0"
          >
            <OIcon name="local-fire-department" size="xs" class="text-status-error-text shrink-0" />
            <span class="text-text-heading min-w-0 flex-1 truncate text-sm">{{ f.name }}</span>
            <span class="text-text-secondary text-xs tabular-nums">{{
              t("siem.overview.firingsCount", { n: formatEventCount(f.count) }, f.count)
            }}</span>
            <OTimeCell :value="f.timeMs" unit="ms" class="text-xs" />
          </div>
        </div>
      </template>

      <template #tab-reference>
        <div class="bg-surface-subtle rounded-surface flex flex-col gap-2 p-3">
          <span class="text-text-heading text-sm font-semibold">{{ selected.id }}</span>
          <p class="text-text-secondary text-xs leading-relaxed">
            {{ t("siem.mitrePage.referenceHint") }}
          </p>
          <div class="flex flex-wrap gap-2">
            <OButton
              as="a"
              :href="techniqueUrl(selected.id)"
              target="_blank"
              rel="noopener"
              variant="outline"
              size="sm"
              icon-right="open-in-new"
              data-test="security-mitre-reference-link"
              >{{ t("siem.mitrePage.openTechnique", { id: selected.id }) }}</OButton
            >
            <OButton
              v-if="parentTechnique(selected.id) !== selected.id"
              as="a"
              :href="techniqueUrl(parentTechnique(selected.id))"
              target="_blank"
              rel="noopener"
              variant="ghost"
              size="sm"
              icon-right="open-in-new"
              data-test="security-mitre-reference-parent"
              >{{
                t("siem.mitrePage.openTechnique", { id: parentTechnique(selected.id) })
              }}</OButton
            >
          </div>
        </div>
      </template>

      <template #footer>
        <OButton
          as="a"
          :href="techniqueUrl(selected.id)"
          target="_blank"
          rel="noopener"
          variant="outline"
          size="sm-action"
          icon-right="open-in-new"
          data-test="security-mitre-drawer-attack"
          >{{ t("siem.mitrePage.viewOnAttack") }}</OButton
        >
        <OButton
          variant="primary"
          size="sm-action"
          data-test="security-mitre-drawer-detections"
          @click="openDetections"
          >{{ t("siem.mitrePage.manageDetections") }}</OButton
        >
      </template>
    </SecurityRecordDrawer>
  </OPageLayout>
</template>
