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
  <div class="card-container flex min-h-0 flex-1 flex-col overflow-hidden">
    <OTable
      :frame="false"
      data-test="telemetry-advisor-overview-table"
      :data="rows"
      :columns="columns"
      row-key="finding_key"
      pagination="server"
      :current-page="page"
      :page-size="pageSize"
      :page-size-options="PAGE_SIZES"
      :total-count="total"
      sorting="server"
      :sort-by="sortBy"
      :sort-order="sortOrder"
      :sort-clearable="false"
      :sort-field-map="{ target: 'stream' }"
      :show-global-filter="false"
      :loading="findingsQuery.isPending.value"
      :loading-reset-key="kind"
      :error="loadError"
      :row-actions="rowActions"
      @pagination-change="onPageChange"
      @sort-change="onSortChange"
    >
      <template #toolbar>
        <div class="flex flex-1 items-center gap-2 max-md:contents">
          <OToggleGroup
            mobile-dropdown
            :model-value="kind"
            data-test="telemetry-advisor-overview-kind"
            @update:model-value="onKind"
          >
            <OToggleGroupItem
              v-for="chip in chips"
              :key="chip.value"
              :value="chip.value"
              size="sm"
              :data-test="`telemetry-advisor-overview-kind-${chip.value}`"
            >
              {{ chip.label }}
            </OToggleGroupItem>
          </OToggleGroup>
        </div>
      </template>
      <template #toolbar-trailing>
        <OButton
          variant="outline"
          size="icon-sm"
          icon-left="refresh"
          :loading="findingsQuery.isFetching.value"
          data-test="telemetry-advisor-overview-refresh"
          @click="refresh"
        >
          <OTooltip side="bottom" :content="t('telemetryAdvisor.refresh')" />
        </OButton>
      </template>
      <template #cell-kind="{ row }">
        <OTag type="advisorFindingKind" :value="row.kind" />
      </template>
      <template #cell-target="{ row }">
        <AdvisorTarget :finding="row" />
      </template>
      <template #cell-evidence="{ row }">
        {{ formatMixedSignalsEvidence(row, t) }}
      </template>
      <template #cell-volume="{ row }">
        <span :class="row.est_bytes_per_day > 0 ? '' : 'text-text-muted'">
          {{ row.est_bytes_per_day > 0 ? formatBytes(row.est_bytes_per_day) : raw("—") }}
        </span>
      </template>
      <template #empty>
        <OEmptyState
          v-if="!findingsQuery.isPending.value"
          size="block"
          illustration="box"
          :title="t('telemetryAdvisor.overview.empty')"
          :description="t('telemetryAdvisor.overview.emptyHelp')"
          :filtered="kind !== 'all'"
          @action="onKind('all')"
        />
      </template>
      <template #error="{ message }">
        <OEmptyState preset="load-error" :description="raw(message)" @action="refresh" />
      </template>
    </OTable>
    <AdvisorIgnoreDialog v-if="ignoring" v-model:open="ignoreOpen" :finding="ignoring" />
    <SplitMixedStreamDialog v-if="splitting" v-model:open="splitOpen" :finding="splitting" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { keepPreviousData, useQuery } from "@tanstack/vue-query";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTablePaginationParams } from "@/lib/core/Table/OTable.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { useAdvisorRights } from "@/composables/telemetryAdvisor/useAdvisorRights";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatBytes, formatCount } from "@/utils/formatters";
import {
  FINDING_KINDS,
  serverMessage,
  type FindingKind,
  type FindingSort,
  type FindingView,
} from "@/services/telemetry_advisor";
import { advisorFindingsQuery, advisorSummaryQuery } from "@/services/telemetry_advisor.queries";
import AdvisorIgnoreDialog from "./AdvisorIgnoreDialog.vue";
import SplitMixedStreamDialog from "./SplitMixedStreamDialog.vue";
import AdvisorTarget from "./AdvisorTarget.vue";
import { streamLocation, streamSettingsLocation, subTabFor } from "./advisorRoute";
import { dropTargetOf, openDrop } from "./advisorRule";
import { formatMixedSignalsEvidence } from "./advisorSplitPipeline";
import { useAdvisorSort } from "./useAdvisorSort";

const PAGE_SIZES = [20, 50, 100];

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const { canPost } = useAdvisorRights();
const kind = ref<FindingKind | "all">("all");
const page = ref(1);
const pageSize = ref(20);
const { sortBy, sortOrder, onSortChange } = useAdvisorSort<FindingSort>(page, "volume", "desc");

const summaryQuery = useQuery(() =>
  Object.assign(advisorSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
const findingsQuery = useQuery(() =>
  Object.assign(
    advisorFindingsQuery(orgId.value, {
      kind: kind.value === "all" ? undefined : kind.value,
      sort: sortBy.value,
      order: sortOrder.value,
      page: page.value,
      page_size: pageSize.value,
    }),
    { enabled: !!orgId.value, placeholderData: keepPreviousData },
  ),
);
const rows = computed(() => findingsQuery.data.value?.items ?? []);
const total = computed(() => findingsQuery.data.value?.total ?? 0);
const loadError = computed(() =>
  findingsQuery.isError.value ? (serverMessage(findingsQuery.error.value) ?? "") : null,
);

const chips = computed(() => {
  const counts = summaryQuery.data.value?.open_by_kind ?? {};
  const all = Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0);
  const label = (text: I18nText, n: number) =>
    t("telemetryAdvisor.overview.chip", { label: text, count: raw(formatCount(n)) });
  return [
    { value: "all" as const, label: label(t("telemetryAdvisor.overview.all"), all) },
    ...FINDING_KINDS.filter((k) => counts[k]).map((k) => ({
      value: k,
      label: label(t(`telemetryAdvisor.kind.${k}`), counts[k] ?? 0),
    })),
  ];
});

const columns = computed<OTableColumnDef<FindingView>[]>(() => [
  { id: "kind", header: t("telemetryAdvisor.columns.kind"), size: 150, sortable: true },
  { id: "target", header: t("telemetryAdvisor.columns.target"), size: 260, sortable: true },
  { id: "evidence", header: t("telemetryAdvisor.columns.evidence"), size: 420 },
  {
    id: "volume",
    header: t("telemetryAdvisor.columns.estVolume"),
    size: 150,
    sortable: true,
    meta: { align: "right", headerTooltip: t("telemetryAdvisor.columns.estVolumeHelp") },
  },
  { id: "actions", header: raw(""), isAction: true },
]);

const ignoring = ref<FindingView | null>(null);
const ignoreOpen = ref(false);
const splitting = ref<FindingView | null>(null);
const splitOpen = ref(false);
const rowActions = computed(() => [
  {
    id: "split",
    label: t("telemetryAdvisor.actions.splitStream"),
    icon: "alt-route" as const,
    inline: true,
    visible: (row: FindingView) => row.kind === "mixed_signals",
    onSelect: (row: FindingView) => {
      splitting.value = row;
      splitOpen.value = true;
    },
  },
  {
    id: "open",
    label: t("telemetryAdvisor.actions.open"),
    icon: "arrow-forward" as const,
    onSelect: (row: FindingView) =>
      router.push(
        streamLocation(
          orgId.value,
          row.stream_type,
          row.stream_name,
          subTabFor(row.kind, row.stream_type),
        ),
      ),
  },
  {
    id: "drop",
    label: t("telemetryAdvisor.actions.drop"),
    icon: "block" as const,
    inline: true,
    visible: (row: FindingView) => !!dropTargetOf(row),
    onSelect: (row: FindingView) => {
      const target = dropTargetOf(row);
      if (target) openDrop(target);
    },
  },
  {
    id: "retention",
    label: t("telemetryAdvisor.actions.shortenRetention"),
    icon: "history-toggle-off" as const,
    visible: (row: FindingView) => row.kind === "unused_stream",
    onSelect: (row: FindingView) =>
      router.push(
        streamSettingsLocation(orgId.value, row.stream_type, row.stream_name, "configuration"),
      ),
  },
  {
    id: "ignore",
    label: t("telemetryAdvisor.actions.ignore"),
    icon: "visibility-off" as const,
    disabled: () => (canPost.value ? false : t("telemetryAdvisor.noPostRight")),
    onSelect: (row: FindingView) => {
      ignoring.value = row;
      ignoreOpen.value = true;
    },
  },
]);

const onKind = (value: unknown) => {
  kind.value = (value as FindingKind | "all") || "all";
  page.value = 1;
};
const onPageChange = ({ page: next, size }: OTablePaginationParams) => {
  if (size !== pageSize.value) {
    pageSize.value = size;
    page.value = 1;
    return;
  }
  page.value = next;
};
const refresh = () => {
  void findingsQuery.refetch();
  void summaryQuery.refetch();
};
</script>
