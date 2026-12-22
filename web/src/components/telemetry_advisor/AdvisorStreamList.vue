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
      :data-test="`telemetry-advisor-${streamType}-table`"
      :data="rows"
      :columns="columns"
      row-key="stream_name"
      pagination="server"
      :current-page="page"
      :page-size="pageSize"
      :page-size-options="PAGE_SIZES"
      :total-count="total"
      sorting="server"
      :sort-by="sortBy"
      :sort-order="sortOrder"
      :sort-clearable="false"
      :sort-field-map="{ lastQueried: 'last_queried' }"
      :show-global-filter="false"
      persist-columns
      :table-id="`telemetry-advisor-${streamType}`"
      :loading="streamsQuery.isPending.value"
      :loading-reset-key="`${unused}`"
      :error="loadError"
      @pagination-change="onPageChange"
      @sort-change="onSortChange"
    >
      <template #toolbar>
        <div class="flex flex-1 items-center gap-2 max-md:contents">
          <OToggleGroup
            mobile-dropdown
            :model-value="unused ? 'unused' : 'all'"
            :data-test="`telemetry-advisor-${streamType}-filter`"
            @update:model-value="onFilter"
          >
            <OToggleGroupItem value="all" size="sm">
              {{ t("telemetryAdvisor.streams.all") }}
            </OToggleGroupItem>
            <OToggleGroupItem value="unused" size="sm">
              {{ t("telemetryAdvisor.streams.unused") }}
            </OToggleGroupItem>
          </OToggleGroup>
          <div class="min-w-0 flex-1 max-md:min-w-40">
            <OSearchInput
              v-model="search"
              class="w-full"
              :placeholder="
                streamType === 'metrics'
                  ? t('telemetryAdvisor.streams.searchMetric')
                  : t('telemetryAdvisor.streams.search')
              "
              clearable
              :data-test="`telemetry-advisor-${streamType}-search`"
            />
          </div>
        </div>
      </template>
      <template #toolbar-trailing>
        <ORefreshButton
          layout="inline"
          variant="outline"
          :last-run-at="updatedAt"
          :loading="streamsQuery.isFetching.value"
          :data-test="`telemetry-advisor-${streamType}-refresh`"
          @click="refresh"
        />
      </template>
      <template #cell-name="{ row }">
        <!-- The router ignores the query when it marks a link current, so every stream link would match. -->
        <ONameLinkCell
          :to="streamLocation(orgId, row.stream_type, row.stream_name)"
          aria-current="false"
        >
          <span class="text-text-body">{{ row.stream_name }}</span>
        </ONameLinkCell>
      </template>
      <template #cell-lastQueried="{ row }">
        <OTag
          v-if="neverQueried(row)"
          variant="amber-soft"
          :data-test="`telemetry-advisor-unused-${row.stream_name}`"
        >
          {{ t("telemetryAdvisor.streams.notQueried") }}
        </OTag>
        <span v-else-if="row.last_queried_at > 0">{{
          formatOrgDay(row.last_queried_at / 1000)
        }}</span>
        <span v-else class="text-text-muted">{{ raw("—") }}</span>
      </template>
      <template #cell-queries="{ row }">
        <span :class="row.query_count ? '' : 'text-text-muted'">{{
          row.query_count ? formatCount(row.query_count) : raw("—")
        }}</span>
      </template>
      <template #cell-objects="{ row }">
        <span :class="row.object_refs ? '' : 'text-text-muted'">{{
          row.object_refs ? formatCount(row.object_refs) : raw("—")
        }}</span>
      </template>
      <template #cell-open="{ row }">
        <OTooltip v-if="row.open_findings > 0" side="left">
          <span tabindex="0" :data-test="`telemetry-advisor-open-${row.stream_name}`">{{
            formatCount(row.open_findings)
          }}</span>
          <template #content>
            <span class="flex flex-col gap-1">
              <span
                v-for="line in openBreakdown(row.open_by_kind, row.stream_type)"
                :key="line.kind"
              >
                {{
                  t("telemetryAdvisor.streams.openLine", {
                    kind: t(`telemetryAdvisor.kind.${line.kind}`),
                    count: line.count,
                    tab: t(`telemetryAdvisor.sub.${line.sub}`),
                  })
                }}
              </span>
            </span>
          </template>
        </OTooltip>
        <span v-else class="text-text-muted">{{ raw("—") }}</span>
      </template>
      <template #empty>
        <OEmptyState
          v-if="!streamsQuery.isPending.value"
          size="hero"
          preset="no-streams"
          :title="filtered ? undefined : t('telemetryAdvisor.streams.none')"
          :description="filtered ? undefined : t('telemetryAdvisor.streams.noneHelp')"
          :actions="[]"
          :filtered="filtered"
          @action="clearFilters"
        />
      </template>
      <template #error="{ message }">
        <OEmptyState
          preset="load-error"
          size="hero"
          :description="raw(message)"
          @action="refresh"
        />
      </template>
    </OTable>
  </div>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import { keepPreviousData, useQuery } from "@tanstack/vue-query";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTablePaginationParams } from "@/lib/core/Table/OTable.types";
import ONameLinkCell from "@/lib/core/Table/cells/ONameLinkCell.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatBytes, formatCount, formatOrgDay } from "@/utils/formatters";
import {
  serverMessage,
  type AdvisorStreamType,
  type StreamSort,
  type StreamView,
} from "@/services/telemetry_advisor";
import { advisorStreamsQuery, advisorSummaryQuery } from "@/services/telemetry_advisor.queries";
import { openBreakdown, streamLocation } from "./advisorRoute";
import { useAdvisorSort } from "./useAdvisorSort";
import { useUpdatedAt } from "./useUpdatedAt";

const PAGE_SIZES = [20, 50, 100];

const props = defineProps<{ streamType: AdvisorStreamType }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const unused = ref(false);
const search = ref("");
const q = ref("");
const page = ref(1);
const pageSize = ref(20);
const { sortBy, sortOrder, onSortChange } = useAdvisorSort<StreamSort>(page, "volume", "desc");
let timer: ReturnType<typeof setTimeout> | undefined;
watch(search, (value) => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    q.value = value.trim();
    page.value = 1;
  }, 300);
});
onScopeDispose(() => clearTimeout(timer));

const summaryQuery = useQuery(() =>
  Object.assign(advisorSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
const streamsQuery = useQuery(() =>
  Object.assign(
    advisorStreamsQuery(orgId.value, {
      stream_type: props.streamType,
      q: q.value || undefined,
      unused: unused.value || undefined,
      sort: sortBy.value,
      order: sortOrder.value,
      page: page.value,
      page_size: pageSize.value,
    }),
    { enabled: !!orgId.value, placeholderData: keepPreviousData },
  ),
);
const updatedAt = useUpdatedAt(streamsQuery.dataUpdatedAt);
const rows = computed(() => streamsQuery.data.value?.items ?? []);
const total = computed(() => streamsQuery.data.value?.total ?? 0);
const loadError = computed(() =>
  streamsQuery.isError.value ? (serverMessage(streamsQuery.error.value) ?? "") : null,
);
const filtered = computed(() => unused.value || !!search.value);
const windowDays = computed(() => summaryQuery.data.value?.window_days);

const columns = computed<OTableColumnDef<StreamView>[]>(() => [
  {
    id: "name",
    header:
      props.streamType === "metrics"
        ? t("telemetryAdvisor.columns.metric")
        : t("telemetryAdvisor.columns.stream"),
    size: 280,
    sortable: true,
    meta: { isName: true },
  },
  {
    id: "volume",
    header: t("telemetryAdvisor.columns.volumePerDay"),
    accessorFn: (row) => formatBytes(row.bytes_per_day),
    size: 140,
    sortable: true,
    hideable: true,
    meta: { align: "right" },
  },
  {
    id: "rows",
    header:
      props.streamType === "traces"
        ? t("telemetryAdvisor.columns.spansPerDay")
        : props.streamType === "metrics"
          ? t("telemetryAdvisor.columns.samplesPerDay")
          : t("telemetryAdvisor.columns.rowsPerDay"),
    accessorFn: (row) => formatCount(row.rows_per_day),
    size: 130,
    sortable: true,
    hideable: true,
    meta: { align: "right" },
  },
  {
    id: "lastQueried",
    header: t("telemetryAdvisor.columns.lastQueried"),
    size: 140,
    sortable: true,
    hideable: true,
  },
  {
    id: "queries",
    header: windowDays.value
      ? t("telemetryAdvisor.columns.queries", { days: windowDays.value })
      : t("telemetryAdvisor.columns.queriesPlain"),
    accessorFn: (row) => formatCount(row.query_count),
    size: 130,
    sortable: true,
    hideable: true,
    meta: { align: "right" },
  },
  {
    id: "objects",
    header: t("telemetryAdvisor.columns.savedObjects"),
    accessorFn: (row) => formatCount(row.object_refs),
    size: 120,
    sortable: true,
    hideable: true,
    meta: { align: "right" },
  },
  {
    id: "open",
    header: t("telemetryAdvisor.columns.recommendations"),
    size: 150,
    sortable: true,
    hideable: true,
    meta: { align: "right" },
  },
]);

const neverQueried = (row: StreamView) => row.unused || (!row.last_queried_at && !row.query_count);

const onFilter = (value: unknown) => {
  unused.value = value === "unused";
  page.value = 1;
};
const clearFilters = () => {
  unused.value = false;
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
const refresh = () => {
  void streamsQuery.refetch();
  void summaryQuery.refetch();
};
</script>
