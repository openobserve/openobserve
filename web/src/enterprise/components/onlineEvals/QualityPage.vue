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

<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col" data-test="quality-page">
    <!-- With a config open the page header is the detail header, as on the other detail pages. -->
    <OPageHeader
      :title="!configId && sectionHeader ? sectionHeader.title : header.title"
      :subtitle="header.subtitle"
      :icon="configId ? undefined : (sectionHeader?.icon ?? 'star-rate')"
      :back="
        configId
          ? {
              label: t('onlineEvals.quality.detail.back'),
              onClick: closeConfig,
              dataTest: 'quality-detail-back',
            }
          : undefined
      "
      title-data-test="quality-page-title"
      :tabs-below="hasTabs && !configId"
      overflow-first
    >
      <!-- The config list's peer tabs; a config's detail has its back button instead. -->
      <template v-if="hasTabs && !configId" #tabs><AiSectionTabs /></template>
      <template v-if="configId" #title-trail>
        <div class="flex shrink-0 items-center gap-1.5" data-test="quality-detail-tags">
          <OTag v-if="header.dataType" type="evalDataType" :value="header.dataType" />
          <OTag
            v-if="header.version != null"
            variant="default-soft"
            shape="rounded"
            :label="raw(`v${header.version}`)"
          />
        </div>
      </template>
      <!-- One-click stays reachable once configs exist; the empty state offers it too. -->
      <template v-if="showOneClick" #actions-overflow>
        <OButton
          variant="outline"
          size="sm"
          data-test="quality-one-click-btn"
          @click="oneClickOpen = true"
        >
          {{
            agent ? t("oneClickEval.headerActionAgent", { agent }) : t("oneClickEval.headerAction")
          }}
        </OButton>
      </template>
      <template #actions>
        <OButton
          v-if="configId"
          variant="outline"
          size="sm"
          data-test="quality-detail-edit-config"
          @click="openEditConfig"
        >
          {{ t("onlineEvals.quality.detail.editConfig") }}
        </OButton>
        <slot name="header-actions" />
      </template>
    </OPageHeader>

    <OPageLockedBody>
      <section
        class="bg-card-glass-bg flex min-h-0 flex-1 flex-col overflow-hidden"
        data-test="quality-body"
      >
        <!-- Env, Agent and Version scope the list and the detail alike; the detail adds its scope toggle. -->
        <div
          class="px-page-edge flex shrink-0 flex-wrap items-center gap-2 py-2"
          data-test="quality-scope-bar"
        >
          <slot name="filters" />
          <OStatStrip
            v-if="!configId && (listLoading || tiles.total > 0)"
            :items="tileItems"
            :loading="listLoading"
            compact
            selectable
            :row="false"
            :selected-key="tileFilter ?? TILE_ALL"
            :default-key="TILE_ALL"
            class="max-md:order-last"
            data-test="quality-tiles"
            @select="onTileSelect"
          />
          <!-- Search and the picker wrap as one, so the picker never strands on a line of its own. -->
          <div v-if="!configId" class="flex min-w-48 flex-1 items-center gap-2">
            <OSearchInput
              v-model="search"
              class="min-w-0 flex-1"
              :placeholder="t('onlineEvals.quality.table.searchPlaceholder')"
              data-test="quality-configs-search"
            />
            <OTableColumnToggle
              :columns="qualityColumns"
              :column-visibility="columnVisibility"
              :has-resized-columns="configsTableRef?.hasResizedColumns ?? false"
              @update:column-visibility="setColumnVisibility"
              @reset:column-sizes="configsTableRef?.resetColumnSizes()"
            />
          </div>
          <OToggleGroup
            v-if="configId && scopeOptions.length > 2"
            :model-value="scope"
            mobile-dropdown
            class="ms-auto"
            data-test="quality-detail-scope"
            @update:model-value="
              (value) => updateQuery({ scope: value === 'all' ? undefined : (value as string) })
            "
          >
            <OToggleGroupItem
              v-for="option in scopeOptions"
              :key="option.value"
              :value="option.value"
              size="sm"
              :data-test="`quality-detail-scope-${option.value}`"
            >
              {{ option.label }}
              <span class="font-semibold tabular-nums">{{ formatCount(option.count) }}</span>
            </OToggleGroupItem>
          </OToggleGroup>
        </div>
        <AiCancelGate data-test="quality-cancelled">
          <QualityConfigDetail
            v-if="configId"
            :config-id="configId"
            :row="selectedRow"
            :config="selectedConfig"
            :scope="scope"
            :only="only"
            :date-window="dateWindow"
            :agent-params="agentParams"
            :enabled="enabled"
            :initial-page="restoredPage"
            :initial-score-id="restoredScoreId"
            :initial-filter="restoredFilter"
            @back="closeConfig"
            @update:only="(value) => updateQuery({ only: value === 'all' ? undefined : value })"
            @status="(status) => (detailStatus = status)"
            @position="updatePosition"
          />
          <QualityConfigsTable
            v-else
            ref="configsTableRef"
            v-model:tile-filter="tileFilter"
            v-model:search="search"
            :column-visibility="columnVisibility"
            :score-configs="scoreConfigs"
            :rows="visibleRows"
            :loading="listLoading"
            :forbidden="tableForbidden"
            :load-error="!!listQuery.error.value && listStatus !== 403"
            @open="openConfig"
            :agent="agent ?? null"
            @one-click="oneClickOpen = true"
            @retry="retryList"
          />
        </AiCancelGate>
      </section>
    </OPageLockedBody>
    <!-- Outside the header: the phone's More menu unmounts its content on close. -->
    <OneClickEvalDialog
      v-model:open="oneClickOpen"
      :agent="agent"
      :stream="agentStream || undefined"
      @created="emit('created')"
    />
  </div>
</template>

<script setup lang="ts">
import OPageLockedBody from "@/lib/core/PageLayout/OPageLockedBody.vue";
import { computed, ref, toRef, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useOrgId } from "@/composables/query/useOrgId";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import AiSectionTabs from "@/enterprise/components/AIObservability/AiSectionTabs.vue";
import AiCancelGate from "@/enterprise/components/AIObservability/AiCancelGate.vue";
import { useAiViewKey } from "@/enterprise/composables/useAiCancelView";
import { useAiSectionTabs } from "@/enterprise/components/AIObservability/aiSectionTabs";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import type {
  EvalTargetScope,
  QualityAgentParams,
  ScoreConfig,
} from "@/services/online-evals.service";
import {
  useQualityList,
  type DateWindow,
  type QualityTileFilter,
} from "./composables/useQualityList";
import { dataTypeOf, entityId } from "./utils/evalEntity";
import { thresholdForConfig } from "./utils/scoreThreshold";
import { parseTabFromRoute } from "./utils/routeSync";
import {
  QUALITY_SCOPES,
  chartFilterFromQuery,
  chartFilterToQuery,
  formatCount,
  scoreConfigLink,
  type QualityChartFilter,
  type QualityOnly,
  type QualityRow,
  type QualityScope,
} from "./utils/qualityFormat";
import QualityConfigsTable from "./quality/QualityConfigsTable.vue";
import { QUALITY_TABLE_ID, useQualityColumns } from "./quality/useQualityColumns";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTableColumnToggle from "@/lib/core/Table/sub-components/OTableColumnToggle.vue";
import useExternalColumnToggle from "@/composables/useExternalColumnToggle";
import QualityConfigDetail from "./quality/QualityConfigDetail.vue";
import OneClickEvalDialog from "./OneClickEvalDialog.vue";

const props = defineProps<{
  scoreConfigs: ScoreConfig[];
  configsLoading: boolean;
  /** The score config list was denied; Quality then lists only configs shared with the user. */
  configsForbidden?: boolean;
  dateWindow: DateWindow;
  agentParams: QualityAgentParams;
  /** False until the agent list first loads, so a deep-linked agent is applied before the first request. */
  enabled: boolean;
  /** The agent the Agent filter has selected; one-click evaluates it. */
  agent?: string | null;
  /** The selected agent's trace stream, preselected in one-click. */
  agentStream?: string;
  /** The scorer, score config or job list was denied: one-click creates all three. */
  createForbidden?: boolean;
}>();

const emit = defineEmits<{
  /** Oldest data time and fetch state of the reads on screen, for the header's last-refreshed label. */
  (e: "status", status: { updatedAt: number | null; fetching: boolean }): void;
  /** One-click created a score config, scorer and job: the evaluation lists are stale. */
  (e: "created"): void;
}>();

const { t } = useI18nTyped();
const { hasTabs, header: sectionHeader } = useAiSectionTabs();
const route = useRoute();
const router = useRouter();
const orgId = useOrgId();

const { listQuery, rows, visibleRows, tiles, tileFilter, listStatus } = useQualityList({
  scoreConfigs: toRef(props, "scoreConfigs"),
  dateWindow: toRef(props, "dateWindow"),
  agentParams: toRef(props, "agentParams"),
  enabled: toRef(props, "enabled"),
});
const listLoading = computed(() => listQuery.isPending.value || props.configsLoading);

const TILE_ALL = "all";
const tileItems = computed<StatItem[]>(() => [
  {
    key: "attention",
    label: t("onlineEvals.quality.tiles.attention"),
    value: tiles.value.attention,
    icon: "report-problem",
    tone: tiles.value.attention > 0 ? "warning" : "neutral",
    description: t("onlineEvals.quality.tiles.attentionTooltip"),
    dataTest: "quality-tile-attention",
  },
  {
    key: "withoutResult",
    label: t("onlineEvals.quality.tiles.withoutResult"),
    value: tiles.value.withoutResult,
    icon: "help-outline",
    tone: tiles.value.withoutResult > 0 ? "warning" : "neutral",
    // No rows yet is not the all-clear.
    description: listLoading.value ? undefined : withoutResultReasons.value,
    dataTest: "quality-tile-without-result",
  },
  {
    key: TILE_ALL,
    label: t("onlineEvals.summaryAll"),
    value: tiles.value.total,
    icon: "format-list-bulleted",
    tone: "primary",
    dataTest: "quality-tile-all",
  },
]);
// One filter at a time: picking the active chip again, or All, clears it.
function onTileSelect(key: string) {
  const picked: QualityTileFilter | null =
    key === "attention" || key === "withoutResult" ? key : null;
  tileFilter.value = picked === tileFilter.value ? null : picked;
}

/** The non-zero reasons a config gives no result, or the all-clear line. */
const withoutResultReasons = computed(() => {
  const { noScores, noThreshold } = tiles.value;
  const parts = [
    noScores && t("onlineEvals.quality.tiles.noScores", { count: noScores }, noScores),
    noThreshold && t("onlineEvals.quality.tiles.noThreshold", { count: noThreshold }, noThreshold),
  ].filter((part): part is I18nText => !!part);
  return raw((parts.length ? parts : [t("onlineEvals.quality.tiles.allGiveResult")]).join(" · "));
});
// The quality read returns an empty list, not a 403, to users without config read.
const tableForbidden = computed(
  () => listStatus.value === 403 || (!!props.configsForbidden && rows.value.length === 0),
);
// Opened from the header or the empty state.
const oneClickOpen = ref(false);
const showOneClick = computed(
  () => !configId.value && !props.createForbidden && !tableForbidden.value,
);
// Back from adding a provider for it (`one_click`): the dialog reopens once.
watch(
  () => route.query.one_click,
  (flag) => {
    if (flag !== "1") return;
    oneClickOpen.value = true;
    const query = { ...route.query };
    delete query.one_click;
    router.replace({ query }).catch(() => {});
  },
  { immediate: true },
);

// The table unmounts while a config is open, so the page keeps its search, as it keeps the tile filter.
const search = ref("");
const qualityColumns = useQualityColumns();
const { columnVisibility, setColumnVisibility } = useExternalColumnToggle(QUALITY_TABLE_ID);
const configsTableRef = ref<InstanceType<typeof QualityConfigsTable> | null>(null);

// The detail view lives in the URL, so a reload or a shared link opens the same view.
const configId = computed(() => (typeof route.query.config === "string" ? route.query.config : ""));
const selectedRow = computed<QualityRow | null>(
  () => rows.value.find((row) => row.configId === configId.value) ?? null,
);
const selectedConfig = computed<ScoreConfig | null>(
  () => props.scoreConfigs.find((config) => entityId(config) === configId.value) ?? null,
);

// URL values the controls cannot show (a scope without scores, Unhealthy without a threshold) fall back to All.
const scope = computed<QualityScope>(() => {
  const value = route.query.scope as EvalTargetScope;
  if (!QUALITY_SCOPES.includes(value)) return "all";
  const counts = selectedRow.value?.scopeCounts;
  return counts && !counts[value] ? "all" : value;
});
const only = computed<QualityOnly>(() => {
  if (route.query.only !== "unhealthy") return "all";
  const row = selectedRow.value;
  const config = selectedConfig.value;
  if (row) return row.unhealthy === null ? "all" : "unhealthy";
  return config && !thresholdForConfig(config).label ? "all" : "unhealthy";
});

/** The module title on the list; the config's name, description, type and version on the detail. */
const header = computed(() => {
  if (!configId.value) {
    return {
      title: t("aiObservability.nav.quality"),
      subtitle: undefined,
      dataType: null,
      version: null,
    };
  }
  const row = selectedRow.value;
  const config = selectedConfig.value;
  return {
    title: raw(row?.name ?? config?.name ?? configId.value),
    subtitle: raw(row?.description || config?.description || ""),
    dataType: row?.dataType ?? (config ? dataTypeOf(config) : null),
    version: row?.version ?? config?.version ?? null,
  };
});

useAiViewKey(() => [configId.value, scope.value, only.value]);

/** All, then each scope with scores; the toggle shows only when there are two or more. */
const scopeOptions = computed(() => {
  const counts = selectedRow.value?.scopeCounts;
  if (!counts) return [];
  return [
    {
      value: "all",
      label: t("onlineEvals.quality.scopes.all"),
      count: selectedRow.value?.total ?? 0,
    },
    ...QUALITY_SCOPES.filter((value) => counts[value] > 0).map((value) => ({
      value,
      label: t(`onlineEvals.quality.scopes.${value}`),
      count: counts[value],
    })),
  ];
});

function openEditConfig() {
  router
    .push(scoreConfigLink(String(route.name), orgId.value, configId.value, "update"))
    .catch(() => {});
}

// Patches the route does not show yet, so two replaces in one tick do not drop each other's keys.
let pendingPatch: Record<string, string | undefined> = {};
watch(
  () => route.query,
  () => (pendingPatch = {}),
);

function updateQuery(patch: Record<string, string | undefined>, push = false) {
  pendingPatch = { ...pendingPatch, ...patch };
  const query: Record<string, any> = { ...route.query, ...pendingPatch };
  for (const key of Object.keys(pendingPatch))
    if (pendingPatch[key] === undefined) delete query[key];
  if (!push && sameQuery(query, route.query)) return;
  const location = { name: route.name as string, query };
  (push ? router.push(location) : router.replace(location)).catch(() => {});
}

const sameQuery = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

// The scores page (1-based) and selected score live in the URL, so Back from a link reopens the same score.
const restoredPage = computed(() => {
  const value = Number(route.query.page);
  return Number.isInteger(value) && value > 1 ? value - 1 : 0;
});
const restoredScoreId = computed(() =>
  typeof route.query.score === "string" && route.query.score ? route.query.score : null,
);
// The chart filter travels with them: a page and score restored without it point into the wrong list.
const restoredFilter = computed(() => chartFilterFromQuery(route.query));

function updatePosition(position: {
  page: number;
  scoreId: string | null;
  filter: QualityChartFilter | null;
}) {
  updateQuery({
    page: position.page > 0 ? String(position.page + 1) : undefined,
    score: position.scoreId ?? undefined,
    bucket: undefined,
    value: undefined,
    ...chartFilterToQuery(position.filter),
  });
}

function openConfig(row: QualityRow, onlyValue: QualityOnly) {
  updateQuery(
    {
      config: row.configId,
      scope: undefined,
      only: onlyValue === "all" ? undefined : onlyValue,
      page: undefined,
      score: undefined,
      bucket: undefined,
      value: undefined,
    },
    true,
  );
}

// "All configs" steps back when the entry before is the list, so it matches the browser Back button, even after a round trip through a link.
function previousIsList() {
  const back = window.history.state?.back;
  if (typeof back !== "string") return false;
  const previous = router.resolve(back);
  return (
    previous.name === route.name &&
    parseTabFromRoute(previous.query.tab) === "quality" &&
    !previous.query.config
  );
}

function closeConfig() {
  if (previousIsList()) {
    router.back();
    return;
  }
  updateQuery({
    config: undefined,
    scope: undefined,
    only: undefined,
    page: undefined,
    score: undefined,
    bucket: undefined,
    value: undefined,
  });
}

function retryList() {
  void listQuery.refetch();
}

const detailStatus = ref<{ updatedAt: number; fetching: boolean } | null>(null);
watch(configId, (id) => {
  if (!id) detailStatus.value = null;
});

watch(
  () => {
    const times = [listQuery.dataUpdatedAt.value];
    if (configId.value && detailStatus.value) times.push(detailStatus.value.updatedAt);
    const loaded = times.filter((time) => time > 0);
    return {
      updatedAt: loaded.length ? Math.min(...loaded) : null,
      fetching: listQuery.isFetching.value || (!!configId.value && !!detailStatus.value?.fetching),
    };
  },
  (status) => emit("status", status),
  { immediate: true, deep: true },
);
</script>
