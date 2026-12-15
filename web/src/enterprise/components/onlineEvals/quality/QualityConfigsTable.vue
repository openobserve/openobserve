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
  <div
    class="bg-card-glass-bg flex h-full min-h-0 min-w-0 flex-1 flex-col"
    data-test="quality-configs"
  >
    <OTable
      ref="tableRef"
      class="min-h-0 flex-1"
      data-test="quality-configs-table"
      :data="filteredRows"
      :columns="columns"
      row-key="configId"
      :loading="loading"
      :forbidden="forbidden"
      :show-global-filter="false"
      :default-columns="false"
      :enable-column-resize="true"
      :persist-columns="true"
      :table-id="QUALITY_TABLE_ID"
      :column-visibility="columnVisibility"
      sort-by="health"
      sort-order="asc"
      width="100%"
      @row-click="(row: QualityRow) => emit('open', row, 'all')"
    >
      <template #empty>
        <div class="flex items-center justify-center py-8" data-test="quality-configs-empty">
          <OEmptyState v-if="loadError" size="hero" preset="load-error" @action="emit('retry')" />
          <OEmptyState
            v-else
            size="hero"
            preset="no-score-configs"
            :filtered="!!search.trim() || !!tileFilter"
            :actions="search.trim() || tileFilter ? undefined : emptyActions"
            @action="onEmptyAction"
          />
        </div>
      </template>

      <template #cell-name="{ row }">
        <div class="flex min-w-0 flex-col gap-0.5">
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="text-text-heading truncate font-semibold">{{ row.name }}</span>
            <OTag type="evalDataType" :value="row.dataType" size="xs" />
          </div>
          <span v-if="row.description" class="text-text-secondary truncate text-xs">{{
            row.description
          }}</span>
        </div>
      </template>

      <template #cell-health="{ row }">
        <div class="flex min-w-0 flex-col items-start gap-0.5" data-test="quality-configs-health">
          <OTag type="qualityStatus" :value="row.status" />
          <span class="text-text-secondary max-w-full truncate text-xs">{{ healthLine(row) }}</span>
        </div>
      </template>

      <template #cell-typical="{ row }">
        <div v-if="typicalScore(row, t)" class="flex min-w-0 flex-col gap-0.5">
          <span class="text-text-heading truncate font-semibold">{{
            typicalScore(row, t)?.value
          }}</span>
          <span class="text-text-secondary truncate text-xs">{{ typicalScore(row, t)?.sub }}</span>
        </div>
        <span v-else class="text-text-muted">—</span>
      </template>

      <template #cell-unhealthy="{ row }">
        <OButton
          v-if="unhealthyShare(row) != null"
          variant="cell"
          :data-test="`quality-configs-unhealthy-${row.configId}`"
          @click.stop="emit('open', row, 'unhealthy')"
        >
          <OTooltip :content="t('onlineEvals.quality.table.openUnhealthy')" />
          <!-- Decorative: the text beside it states the share, and the minimum sliver would announce a wrong value. -->
          <OProgressBar
            :value="barShare(unhealthyShare(row))"
            :variant="unhealthyTone(unhealthyShare(row)) ?? 'default'"
            size="sm"
            aria-hidden="true"
          />
          <!-- Wraps rather than clips the percent when the counts run to six digits. -->
          <span class="flex flex-wrap items-baseline gap-x-1.5 text-xs">
            <span class="text-text-secondary">{{
              t("onlineEvals.quality.outOf", {
                count: formatCount(row.unhealthy ?? 0),
                total: formatCount(row.total),
              })
            }}</span>
            <span class="text-text-heading font-semibold">{{
              formatPercent(row.unhealthy ?? 0, row.total)
            }}</span>
          </span>
        </OButton>
        <span v-else class="text-text-muted">—</span>
      </template>

      <template #cell-scores="{ row }">
        <div class="flex min-w-0 flex-col gap-0.5">
          <span class="text-text-heading font-semibold tabular-nums">{{
            formatCount(row.total)
          }}</span>
          <span class="text-text-secondary truncate text-xs">{{
            scopeMixText(row.scopeCounts, t)
          }}</span>
        </div>
      </template>

      <template #cell-updated="{ row }">
        <OTimeCell
          :value="row.lastScoredAt"
          unit="us"
          :relative-cutoff-days="Infinity"
          :timezone="store.state.timezone"
        />
      </template>

      <template #cell-actions="{ row }">
        <span class="inline-flex items-center gap-1" @click.stop>
          <CreateAlertAction
            variant="icon"
            source="ai"
            :build="() => scoreDropAlert(row)"
            :disabled-reason="
              scoreRules.has(row.configId) ? null : t('onlineEvals.quality.pane.noThreshold')
            "
            :data-test="`quality-configs-alert-${row.configId}`"
          />
          <OButton
            variant="ghost"
            size="icon-sm"
            icon-left="tune"
            :aria-label="t('onlineEvals.quality.table.configLink')"
            :data-test="`quality-configs-config-link-${row.configId}`"
            @click.stop="openConfig(row)"
          >
            <OTooltip side="bottom" :content="t('onlineEvals.quality.table.configLink')" />
          </OButton>
        </span>
      </template>
    </OTable>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import { useRoute, useRouter } from "vue-router";
import { raw, useI18nTyped } from "@/types/i18n";
import { useOrgId } from "@/composables/query/useOrgId";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import type { OTableExposed } from "@/lib/core/Table/OTable.types";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import type { EmptyStateAction } from "@/lib/core/EmptyState/presets";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { QUALITY_TABLE_ID, useQualityColumns } from "./useQualityColumns";
import CreateAlertAction from "@/components/alerts/CreateAlertAction.vue";
import { queryClient } from "@/composables/query/queryClient";
import { scoreConfigsQuery } from "@/services/online-evals.service.queries";
import type { ScoreConfig } from "@/services/online-evals.service";
import type { ScoreDropRule } from "@/utils/alerts/aiAgentsPack";
import { buildScoreDropPrefill } from "@/utils/alerts/prefill/fromAi";
import { scoreDropRules } from "../utils/scoreDropRules";
import type { QualityTileFilter } from "../composables/useQualityList";
import {
  barShare,
  formatCount,
  formatPercent,
  scopeMixText,
  scoreConfigLink,
  typicalScore,
  unhealthyShare,
  unhealthyTone,
  type QualityOnly,
  type QualityRow,
} from "../utils/qualityFormat";

const props = defineProps<{
  rows: QualityRow[];
  /** The tile filtering the table, if any; one at a time. */
  tileFilter: QualityTileFilter | null;
  loading: boolean;
  forbidden: boolean;
  loadError: boolean;
  /** The agent the Quality filter has selected, if any; names the one-click action. */
  agent: string | null;
  /** Owned by the page, whose filter row holds the column picker. */
  columnVisibility: Record<string, boolean>;
}>();

const emit = defineEmits<{
  (e: "update:tileFilter", value: QualityTileFilter | null): void;
  (e: "open", row: QualityRow, only: QualityOnly): void;
  (e: "retry"): void;
  /** The empty state's one-click action; the page owns the dialog it opens. */
  (e: "one-click"): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
// Owned by the page, like the tile filter, so it survives opening a config and coming back.
const search = defineModel<string>("search", { default: "" });

const filteredRows = computed(() => {
  const query = search.value.trim().toLowerCase();
  if (!query) return props.rows;
  return props.rows.filter(
    (row) =>
      row.name.toLowerCase().includes(query) || row.description.toLowerCase().includes(query),
  );
});

const columns = useQualityColumns();

const tableRef = ref<OTableExposed | null>(null);
defineExpose({
  hasResizedColumns: computed(() => tableRef.value?.hasResizedColumns ?? false),
  resetColumnSizes: () => tableRef.value?.resetColumnSizes(),
});

function healthLine(row: QualityRow) {
  if (row.status === "no_data") return t("onlineEvals.quality.noScoresInWindow");
  if (row.unhealthy == null) return t("onlineEvals.quality.setThreshold");
  return row.thresholdLabel
    ? t("onlineEvals.quality.healthyIf", { rule: row.thresholdLabel })
    : raw("");
}

const orgId = useOrgId();

// Each config's own healthy rule, so its alert fails scores the way Quality does.
const scoreRules = ref(new Map<string, ScoreDropRule>());
watch(
  orgId,
  async (org) => {
    if (!org) return;
    const configs = await queryClient
      .fetchQuery(scoreConfigsQuery(org))
      .catch(() => [] as ScoreConfig[]);
    if (org === orgId.value) {
      scoreRules.value = new Map(scoreDropRules(configs).map((r) => [r.configId, r]));
    }
  },
  { immediate: true },
);

function scoreDropAlert(row: QualityRow) {
  return buildScoreDropPrefill(scoreRules.value.get(row.configId)!, row.name);
}

// Same tab: browser Back returns to this view with its URL state.
function openConfig(row: QualityRow) {
  router
    .push(scoreConfigLink(String(route.name), orgId.value, row.configId, "view"))
    .catch(() => {});
}

const emptyActions = computed<EmptyStateAction[]>(() => [
  {
    id: "one-click",
    icon: "auto-awesome",
    titleKey: "oneClickEval.evaluate",
    titleParams: { agent: props.agent ?? t("oneClickEval.anAgent") },
    descriptionKey: "oneClickEval.emptyActionDesc",
  },
  {
    id: "create",
    icon: "add",
    titleKey: "emptyState.noScoreConfigs.action",
    descriptionKey: "emptyState.noScoreConfigs.actionDesc",
  },
]);

function onEmptyAction(id?: string) {
  if (id === "one-click") {
    emit("one-click");
    return;
  }
  if (id === "clear-filters") {
    search.value = "";
    emit("update:tileFilter", null);
    return;
  }
  if (id !== "create") return;
  router
    .push({
      name: route.name as string,
      query: { org_identifier: orgId.value, tab: "scoreConfigs", action: "add" },
    })
    .catch(() => {});
}
</script>
