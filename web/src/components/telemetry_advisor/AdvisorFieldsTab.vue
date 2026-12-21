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
  <div class="flex min-h-0 flex-1 flex-col">
    <AdvisorNotAnalysed
      v-if="fieldsView && !fieldsView.sampled"
      :stream-type="streamType"
      :stream="stream"
      :reason="
        labels
          ? t('telemetryAdvisor.analyse.labelsReason')
          : t('telemetryAdvisor.analyse.fieldsReason')
      "
    />
    <OBanner
      v-else-if="fieldsView?.sample && !fieldsView.sample.sizes_available"
      variant="info"
      dense
      class="mx-4 mt-3 shrink-0"
      data-test="telemetry-advisor-sizes-unavailable"
    >
      {{ t("telemetryAdvisor.fields.sizesUnavailable") }}
    </OBanner>
    <div class="card-container flex min-h-0 flex-1 flex-col overflow-hidden">
      <OTable
        :frame="false"
        :data-test="`telemetry-advisor-${labels ? 'labels' : 'fields'}-table`"
        :data="rows"
        :columns="columns"
        row-key="name"
        pagination="server"
        :current-page="page"
        :page-size="pageSize"
        :page-size-options="PAGE_SIZES"
        :total-count="total"
        sorting="server"
        :sort-by="sortBy"
        :sort-order="sortOrder"
        :sort-clearable="false"
        :sort-field-map="{ avg: 'avg_value' }"
        :show-global-filter="false"
        :loading="fieldsQuery.isPending.value"
        :loading-reset-key="`${flag}/${sortBy}/${sortOrder}`"
        :error="loadError"
        :row-actions="rowActions"
        :selection="labels ? 'multiple' : 'none'"
        v-model:selected-ids="selectedLabels"
        :is-row-selectable="canMerge"
        :persist-columns="true"
        :table-id="labels ? 'telemetry-advisor-labels' : 'telemetry-advisor-fields'"
        @pagination-change="onPageChange"
        @sort-change="onSortChange"
      >
        <template #toolbar>
          <div class="flex flex-1 items-center gap-2 max-md:contents">
            <OToggleGroup
              v-if="!labels"
              mobile-dropdown
              :model-value="flag"
              data-test="telemetry-advisor-fields-flag"
              @update:model-value="onFlag"
            >
              <OToggleGroupItem value="all" size="sm">{{
                t("telemetryAdvisor.fields.all")
              }}</OToggleGroupItem>
              <OToggleGroupItem value="unused" size="sm">{{
                t("telemetryAdvisor.fields.unused")
              }}</OToggleGroupItem>
              <OToggleGroupItem value="sensitive" size="sm">
                {{ t("telemetryAdvisor.fields.sensitive") }}
              </OToggleGroupItem>
            </OToggleGroup>
            <div class="min-w-0 flex-1 max-md:min-w-40">
              <OSearchInput
                v-model="search"
                class="w-full"
                :placeholder="
                  labels
                    ? t('telemetryAdvisor.fields.searchLabel')
                    : t('telemetryAdvisor.fields.search')
                "
                clearable
                data-test="telemetry-advisor-fields-search"
              />
            </div>
          </div>
        </template>
        <template #toolbar-trailing>
          <OButton
            variant="outline"
            size="icon-sm"
            icon-left="refresh"
            :loading="fieldsQuery.isFetching.value"
            data-test="telemetry-advisor-fields-refresh"
            @click="refresh"
          >
            <OTooltip side="bottom" :content="t('telemetryAdvisor.refresh')" />
          </OButton>
          <AdvisorAboutButton
            :label="t('telemetryAdvisor.fields.about')"
            data-test="telemetry-advisor-fields-about"
          >
            <OText variant="meta" as="p">{{ periodLine }}</OText>
          </AdvisorAboutButton>
        </template>
        <template v-if="labels" #selection-actions>
          <OButton
            variant="outline"
            size="sm"
            data-test="telemetry-advisor-labels-merge"
            @click="mergeOpen = true"
          >
            {{ t("telemetryAdvisor.merge.open") }}
          </OButton>
        </template>
        <template #cell-name="{ row }">
          <span class="inline-flex min-w-0 items-center gap-1.5">
            <OText variant="mono" truncate>{{ row.name }}</OText>
            <OTag v-if="row.unused" variant="amber-soft" size="sm">{{
              t("telemetryAdvisor.fields.unusedTag")
            }}</OTag>
            <OTag v-if="row.sensitive" variant="error-soft" size="sm">
              {{ t("telemetryAdvisor.fields.sensitiveTag") }}
            </OTag>
          </span>
        </template>
        <template #cell-index="{ row }">
          <span v-if="row.index_kinds.length">{{ row.index_kinds.join(", ") }}</span>
          <span v-else class="text-text-muted">{{ raw("—") }}</span>
        </template>
        <template #empty>
          <OEmptyState
            v-if="!fieldsQuery.isPending.value"
            size="block"
            illustration="box"
            :title="t('telemetryAdvisor.fields.empty')"
            :filtered="flag !== 'all' || !!search"
            @action="clearFilters"
          />
        </template>
        <template #error="{ message }">
          <OEmptyState preset="load-error" :description="raw(message)" @action="refresh" />
        </template>
      </OTable>
    </div>
    <AdvisorLabelMergeDrawer
      v-if="labels"
      v-model:open="mergeOpen"
      :stream="stream"
      :labels="selectedLabels"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import { keepPreviousData, useQuery } from "@tanstack/vue-query";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTablePaginationParams } from "@/lib/core/Table/OTable.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatBytes, formatCount, formatOrgTime } from "@/utils/formatters";
import {
  serverMessage,
  type AdvisorStreamType,
  type FieldParams,
  type FieldSort,
  type FieldView,
} from "@/services/telemetry_advisor";
import { advisorFieldsQuery } from "@/services/telemetry_advisor.queries";
import { useStreamSample } from "@/composables/telemetryAdvisor/useStreamSample";
import AdvisorAboutButton from "./AdvisorAboutButton.vue";
import AdvisorNotAnalysed from "./AdvisorNotAnalysed.vue";
import AdvisorLabelMergeDrawer from "./AdvisorLabelMergeDrawer.vue";
import { openDrop } from "./advisorRule";
import { PROTECTED_LABELS, formatShare } from "./advisorFormat";
import { useAdvisorSort } from "./useAdvisorSort";

const PAGE_SIZES = [20, 50, 100];

const props = defineProps<{ streamType: AdvisorStreamType; stream: string }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const labels = computed(() => props.streamType === "metrics");
const flag = ref<NonNullable<FieldParams["flag"]>>("all");
const search = ref("");
const q = ref("");
const page = ref(1);
const pageSize = ref(20);
const { sortBy, sortOrder, onSortChange } = useAdvisorSort<FieldSort>(page, "size", "desc");
const selectedLabels = ref<string[]>([]);
const mergeOpen = ref(false);
const canMerge = (row: FieldView) => !PROTECTED_LABELS.includes(row.name);
let timer: ReturnType<typeof setTimeout> | undefined;
watch(search, (value) => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    q.value = value.trim();
    page.value = 1;
  }, 300);
});
onScopeDispose(() => clearTimeout(timer));

useStreamSample(
  () => props.streamType,
  () => props.stream,
);
const fieldsQuery = useQuery(() =>
  Object.assign(
    advisorFieldsQuery(orgId.value, props.streamType, props.stream, {
      q: q.value || undefined,
      flag: flag.value,
      sort: sortBy.value,
      order: sortOrder.value,
      page: page.value,
      page_size: pageSize.value,
    }),
    { enabled: !!orgId.value, placeholderData: keepPreviousData },
  ),
);
const fieldsView = computed(() => fieldsQuery.data.value ?? null);
const rows = computed(() => fieldsView.value?.fields.items ?? []);
const total = computed(() => fieldsView.value?.fields.total ?? 0);
const loadError = computed(() =>
  fieldsQuery.isError.value ? (serverMessage(fieldsQuery.error.value) ?? "") : null,
);

const dash = "—";
const bytes = (n: number | null) => (n == null ? dash : formatBytes(n));
const count = (n: number | null) => (n == null ? dash : formatCount(n));

const columns = computed<OTableColumnDef<FieldView>[]>(() => {
  const num = { align: "right" as const };
  const cols: OTableColumnDef<FieldView>[] = [
    {
      id: "name",
      header: labels.value
        ? t("telemetryAdvisor.columns.label")
        : t("telemetryAdvisor.columns.field"),
      size: 280,
      sortable: true,
    },
  ];
  if (!labels.value) {
    cols.push({
      id: "type",
      header: t("telemetryAdvisor.columns.type"),
      accessorKey: "data_type",
      size: 100,
      sortable: true,
      hideable: true,
    });
  }
  cols.push(
    {
      id: "size",
      header: t("telemetryAdvisor.columns.storedSize"),
      accessorFn: (r) => bytes(r.compressed_bytes),
      size: 120,
      sortable: true,
      meta: { ...num, headerTooltip: t("telemetryAdvisor.columns.storedSizeHelp") },
    },
    {
      id: "share",
      header: t("telemetryAdvisor.columns.share"),
      accessorFn: (r) => formatShare(r.share),
      size: 90,
      meta: num,
    },
    {
      id: "empty",
      header: t("telemetryAdvisor.columns.empty"),
      accessorFn: (r) => formatShare(r.empty_ratio),
      size: 90,
      sortable: true,
      meta: num,
    },
  );
  if (labels.value) {
    cols.push({
      id: "distinct",
      header: t("telemetryAdvisor.columns.distinct"),
      accessorFn: (r) => count(r.distinct_in_sample),
      size: 130,
      sortable: true,
      meta: { ...num, headerTooltip: t("telemetryAdvisor.columns.distinctHelp") },
    });
  } else {
    cols.push(
      {
        id: "avg",
        header: t("telemetryAdvisor.columns.avgValue"),
        accessorFn: (r) => bytes(r.avg_value_bytes == null ? null : Math.round(r.avg_value_bytes)),
        size: 100,
        sortable: true,
        hideable: true,
        meta: num,
      },
      { id: "index", header: t("telemetryAdvisor.columns.index"), size: 140, hideable: true },
    );
  }
  cols.push(
    {
      id: "filtered",
      header: t("telemetryAdvisor.columns.filterRefs"),
      accessorFn: (r) => formatCount(r.filtered),
      size: 120,
      sortable: true,
      meta: { ...num, headerTooltip: t("telemetryAdvisor.columns.filterRefsHelp") },
    },
    {
      id: "grouped",
      header: t("telemetryAdvisor.columns.grouped"),
      accessorFn: (r) => formatCount(r.grouped),
      size: 110,
      sortable: true,
      meta: { ...num, headerTooltip: t("telemetryAdvisor.columns.groupedHelp") },
    },
  );
  if (!labels.value) {
    cols.push({
      id: "selected",
      header: t("telemetryAdvisor.columns.selected"),
      accessorFn: (r) => formatCount(r.selected),
      size: 110,
      sortable: true,
      meta: { ...num, headerTooltip: t("telemetryAdvisor.columns.selectedHelp") },
    });
  }
  // A field rule needs the sample's figures, so an unsampled stream offers no Drop.
  if (!labels.value && fieldsView.value?.sampled) {
    cols.push({ id: "actions", header: raw(""), isAction: true });
  }
  return cols;
});

const rowActions = computed(() => [
  {
    id: "drop",
    label: t("telemetryAdvisor.actions.drop"),
    icon: "block" as const,
    inline: true,
    onSelect: (row: FieldView) =>
      openDrop({ kind: "field", stream_type: "logs", stream_name: props.stream, field: row.name }),
  },
]);

const periodLine = computed(() => {
  const view = fieldsView.value;
  const queries = t("telemetryAdvisor.period.queries", { days: view?.window_days ?? 30 });
  if (!view?.sample) return queries;
  return t("telemetryAdvisor.period.sizes", {
    queries,
    files: view.sample.files_sampled,
    time: raw(formatOrgTime(view.sample.measured_at / 1000)),
  });
});

const onFlag = (value: unknown) => {
  flag.value = (value as typeof flag.value) || "all";
  page.value = 1;
};
const clearFilters = () => {
  flag.value = "all";
  search.value = "";
};
const onPageChange = ({ page: next, size }: OTablePaginationParams) => {
  if (size !== pageSize.value) {
    pageSize.value = size;
    page.value = 1;
    return;
  }
  page.value = next;
};
const refresh = () => void fieldsQuery.refetch();
</script>
