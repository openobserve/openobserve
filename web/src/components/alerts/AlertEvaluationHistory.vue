<!-- Copyright 2026 OpenObserve Inc.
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
// along with this program.  If not, see <http://www.gnu.org/licenses/>. -->

<!--
  Per-EVALUATION history for one alert — one row per scheduled run, sourced
  from the triggers/usage stream via GET /api/v2/{org}/alerts/history (D8),
  the same endpoint the org-wide history page and the overview drawer use.

  This is the complement of AlertGroupHistory, not a replacement: the
  transitions table is write-on-change, so an alert that has been Critical
  for an hour has ONE transition but sixty evaluations. Operators asking
  "did it actually run every minute, and what did it measure?" need this
  view; "when did it change level?" is the transitions view.
-->
<template>
  <div v-if="mode === 'inSecurity'" class="p-3" data-test="alerts-alertevaluationhistory-siem">
    <SiemRunsNote :detection-id="alertId" />
  </div>
  <OTable
    v-else
    :data="rows"
    :columns="columns"
    row-key="rowKey"
    pagination="server"
    v-model:current-page="currentPage"
    v-model:page-size="pageSize"
    :total-count="totalCount"
    :loading="loading"
    :loading-reset-key="alertId"
    :frame="false"
    :show-global-filter="false"
    :persist-columns="true"
    table-id="alert-evaluation-history"
    :enable-column-resize="true"
    class="h-full min-h-0"
    data-test="alerts-alertevaluationhistory-table"
    @pagination-change="onPaginationChange"
  >
    <template #toolbar>
      <OToggleGroup
        :model-value="range"
        data-test="alerts-alertevaluationhistory-range"
        @update:model-value="onRangeChange"
      >
        <OToggleGroupItem
          v-for="option in rangeOptions"
          :key="option.value"
          :value="option.value"
          size="sm"
        >
          {{ option.label }}
        </OToggleGroupItem>
      </OToggleGroup>
    </template>

    <template #toolbar-trailing>
      <ORefreshButton
        layout="inline"
        variant="outline"
        :last-run-at="lastUpdatedAt"
        :loading="loading"
        data-test="alerts-alertevaluationhistory-refresh"
        @click="refreshHistory"
      />
    </template>

    <template #cell-timestamp="{ row }">
      <OTimeCell
        :value="row.timestamp"
        unit="us"
        mode="relative"
        :timezone="store.state.timezone"
      />
    </template>

    <template #cell-status="{ row }">
      <span class="inline-flex">
        <OTag
          type="alertState"
          :value="historyStatusOf(row)"
          size="sm"
          data-test="alerts-alertevaluationhistory-status"
        />
        <OTooltip v-if="row.error" :content="row.error" />
      </span>
    </template>

    <!-- T-10 value context: what was observed, against what, and the level it
         classified to. Rows written before those fields existed render "—". -->
    <template #cell-condition="{ row }">
      <div class="flex min-w-0 items-center gap-1.5">
        <span class="text-compact font-mono whitespace-nowrap tabular-nums">
          {{ conditionText(row) }}
        </span>
        <template v-if="row.level">
          <span class="text-2xs text-text-secondary shrink-0">→</span>
          <OTag type="alertLevel" :value="row.level" size="sm" class="shrink-0" />
        </template>
      </div>
    </template>

    <template #cell-retries="{ row }">
      <span class="text-compact tabular-nums" data-test="alerts-alertevaluationhistory-retries">
        {{ row.retries != null ? row.retries : "—" }}
      </span>
    </template>

    <template #cell-evaluation_time="{ row }">
      <span class="text-compact tabular-nums">
        {{
          row.evaluation_took_in_secs != null ? row.evaluation_took_in_secs.toFixed(3) + "s" : "—"
        }}
      </span>
    </template>

    <template #cell-anomaly_count="{ row }">
      <span
        class="text-compact tabular-nums"
        :class="row.anomaly_count > 0 ? 'text-status-error-text font-medium' : ''"
      >
        {{ row.anomaly_count ?? "—" }}
      </span>
    </template>

    <template #cell-query_time="{ row }">
      <span class="text-compact tabular-nums">
        {{ row.query_took != null ? row.query_took + "ms" : "—" }}
      </span>
    </template>

    <template #cell-error="{ row }">
      <span v-if="row.error" class="text-compact">{{ row.error }}</span>
      <span v-else class="text-compact">—</span>
    </template>

    <template #empty>
      <OEmptyState
        v-if="!loading"
        size="hero"
        :title="t('alerts.groups.noEvaluationsTitle')"
        :description="t('alerts.groups.noEvaluationsDescription')"
        data-test="alerts-alertevaluationhistory-empty"
      />
    </template>
  </OTable>
</template>

<script setup lang="ts">
import { alertHistoryQuery } from "@/services/alerts.queries";
import { queryClient } from "@/composables/query/queryClient";
import { computed, onMounted, ref, watch } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";

import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import SiemRunsNote from "@/components/alerts/SiemRunsNote.vue";
import { useSiemRuns } from "@/composables/alerts/useSiemRuns";
import { conditionSummary } from "@/utils/alerts/runOutcome";
import { historyStatusOf } from "@/utils/alerts/ackState";

const props = withDefaults(
  defineProps<{
    alertId: string;
    isComposite?: boolean;
    isAnomaly?: boolean;
    /** A Security detection, whose runs are read from Security's run stream. */
    isSiem?: boolean;
  }>(),
  { isComposite: false, isAnomaly: false, isSiem: false },
);

const { t } = useI18nTyped();
const store = useStore();
const { mode } = useSiemRuns(() => props.isSiem);

const history = ref<any[]>([]);
const loading = ref(false);
const lastUpdatedAt = ref<number | null>(null);
const totalCount = ref(0);
const currentPage = ref(1);
const pageSize = ref(25);

// Same range vocabulary as the evaluation chart above this table, so the two
// answer for the same window by default.
const range = ref<string>("1h");
const rangeOptions = computed(() => [
  { value: "1h", label: t("alerts.groups.range1h") },
  { value: "6h", label: t("alerts.groups.range6h") },
  { value: "24h", label: t("alerts.groups.range24h") },
]);
const RANGE_MS: Record<string, number> = {
  "1h": 60 * 60 * 1000,
  "6h": 6 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
};

// Newest first within the fetched page — the endpoint pages but does not
// promise an order this view can rely on.
const rows = computed(() =>
  [...history.value]
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
    .map((row, index) => ({ ...row, rowKey: `${row.timestamp}-${index}` })),
);

// A composite's `actual_value` is the boolean expression result (1/0) with no
// threshold; render it as true/false rather than a bare 1/0.
const conditionText = (row: Record<string, unknown>): string => {
  if (props.isComposite) {
    if (row.actual_value === 1) return "true";
    if (row.actual_value === 0) return "false";
    return "—";
  }
  return conditionSummary(row);
};

// Named handler: binding fetchHistory straight to @click would put the
// MouseEvent in `force`.
const refreshHistory = () => fetchHistory(true);

const fetchHistory = async (force = false) => {
  const orgId = store.state.selectedOrganization?.identifier;
  if (!orgId || !props.alertId || mode.value === "inSecurity" || mode.value === "pending") return;
  loading.value = true;
  try {
    const endTime = Date.now() * 1000;
    const startTime = endTime - (RANGE_MS[range.value] ?? RANGE_MS["1h"]) * 1000;
    const read = <T,>(options: any): Promise<T> => {
      if (force) {
        void queryClient.invalidateQueries({
          queryKey: options.queryKey,
          exact: true,
          refetchType: "none",
        });
      }
      return queryClient.fetchQuery(options);
    };
    const opts = alertHistoryQuery(orgId, {
      // An anomaly id fails the endpoint's `alert_id` existence check outright.
      ...(props.isAnomaly ? { anomaly_id: props.alertId } : { alert_id: props.alertId }),
      ...(mode.value === "siem" ? { siem: true } : {}),
      start_time: startTime,
      end_time: endTime,
      from: (currentPage.value - 1) * pageSize.value,
      size: pageSize.value,
    });
    const data = await read<any>(opts);
    // The cache records the fetch time; fetchQuery does not hand it back, so read it here.
    lastUpdatedAt.value = queryClient.getQueryState(opts.queryKey)?.dataUpdatedAt ?? Date.now();
    history.value = data?.hits || [];
    totalCount.value = data?.total || 0;
  } catch {
    history.value = [];
    totalCount.value = 0;
  } finally {
    loading.value = false;
  }
};

const onRangeChange = (value: unknown) => {
  if (!value) return;
  range.value = String(value);
  currentPage.value = 1;
  fetchHistory();
};

const onPaginationChange = (params: { page: number; size: number }) => {
  currentPage.value = params.page;
  pageSize.value = params.size;
  fetchHistory();
};

watch(
  () => props.alertId,
  () => {
    currentPage.value = 1;
    fetchHistory();
  },
);
// Security access answers after mount, and only then is a detection's run stream known.
watch(mode, (now, before) => {
  if (before === "pending") fetchHistory();
});

onMounted(fetchHistory);

const columns = computed<OTableColumnDef[]>(() => [
  {
    id: "timestamp",
    accessorKey: "timestamp",
    header: t("alerts.historyTable.timestamp"),
    cell: " ",
    size: 150,
    resizable: true,
    meta: { align: "left" },
  },
  {
    id: "status",
    accessorKey: "status",
    header: t("alerts.historyTable.status"),
    cell: " ",
    size: 140,
    resizable: true,
    meta: { align: "left" },
  },
  // An anomaly run reports no threshold and no query timing, but does report a count.
  ...(props.isAnomaly
    ? [
        {
          id: "anomaly_count",
          accessorKey: "anomaly_count",
          header: t("alerts.historyTable.anomalies"),
          cell: " ",
          size: 140,
          resizable: true,
          meta: { align: "left" },
        } as OTableColumnDef,
      ]
    : [
        {
          id: "condition",
          accessorKey: "actual_value",
          header: t("alerts.historyTable.condition"),
          cell: " ",
          resizable: true,
          meta: { align: "left", flex: true },
        } as OTableColumnDef,
      ]),
  {
    id: "retries",
    accessorKey: "retries",
    header: t("alerts.retries"),
    cell: " ",
    size: 90,
    resizable: true,
    hideable: true,
    meta: { align: "left" },
  },
  {
    id: "evaluation_time",
    accessorKey: "evaluation_took_in_secs",
    header: t("alerts.historyTable.evaluationTime"),
    cell: " ",
    size: 140,
    resizable: true,
    hideable: true,
    meta: { align: "left" },
  },
  ...(props.isAnomaly
    ? []
    : [
        {
          id: "query_time",
          accessorKey: "query_took",
          header: t("alerts.historyTable.queryTime"),
          cell: " ",
          size: 120,
          resizable: true,
          hideable: true,
          meta: { align: "left" },
        } as OTableColumnDef,
      ]),
  {
    id: "error",
    accessorKey: "error",
    header: t("alerts.historyTable.error"),
    cell: " ",
    size: 220,
    resizable: true,
    hideable: true,
    meta: { align: "left" },
  },
]);
</script>
