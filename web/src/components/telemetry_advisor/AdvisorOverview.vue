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
      persist-columns
      table-id="telemetry-advisor-overview"
      :loading="findingsQuery.isPending.value"
      :loading-reset-key="kind"
      :error="loadError"
      :row-actions="rowActions"
      @pagination-change="onPageChange"
      @sort-change="onSortChange"
    >
      <template #toolbar>
        <OStatStrip
          v-if="showChips"
          :items="chips"
          :loading="summaryQuery.isPending.value"
          selectable
          :row="false"
          default-key="all"
          :selected-key="kind"
          class="max-md:order-last"
          data-test="telemetry-advisor-overview-kind"
          @select="onKind"
        />
        <div class="flex-1 max-md:hidden" aria-hidden="true" />
      </template>
      <template #toolbar-trailing>
        <ORefreshButton
          layout="inline"
          variant="outline"
          :last-run-at="updatedAt"
          :loading="findingsQuery.isFetching.value"
          data-test="telemetry-advisor-overview-refresh"
          @click="refresh"
        />
      </template>
      <template #row-actions="{ row, index }">
        <OTableRowActions v-if="isMobile" :actions="rowActions" :row="row" :index="index" />
        <span v-else class="inline-flex items-center gap-1">
          <AdvisorRedactAction
            v-if="mainActionOf(row).id === 'redact'"
            :finding="row"
            @redact="openRedaction(row)"
          />
          <OButton
            v-else
            variant="outline"
            size="xs"
            :data-test="`o2-table-row-action-${mainActionOf(row).id}`"
            @click.stop="mainActionOf(row).onSelect(row)"
          >
            {{ mainActionOf(row).label }}
          </OButton>
          <ODropdown side="bottom" align="end">
            <template #trigger>
              <OButton
                variant="ghost"
                size="icon-xs-sq"
                icon-left="more-vert"
                :aria-label="t('common.moreActions')"
                data-test="o2-table-row-more-actions"
                @click.stop
              >
                <OTooltip :content="t('common.moreActions')" />
              </OButton>
            </template>
            <ODropdownItem
              v-for="action in menuActionsOf(row)"
              :key="action.id"
              :icon-left="action.icon"
              :disabled="!!action.disabled?.(row)"
              focusable-unavailable
              :description="action.disabled?.(row) || undefined"
              :data-test="`o2-table-row-action-${action.id}-menu`"
              @select="action.onSelect(row)"
            >
              <span>{{ action.label }}</span>
            </ODropdownItem>
          </ODropdown>
        </span>
      </template>
      <template #cell-kind="{ row }">
        <OTag
          type="advisorFindingKind"
          :value="row.kind"
          :variant="row.kind === 'sensitive_field' ? 'amber-soft' : undefined"
        />
      </template>
      <template #cell-target="{ row }">
        <AdvisorTarget :finding="row" />
      </template>
      <template #cell-evidence="{ row }">
        <span
          v-if="row.kind === 'unused_stream'"
          :data-test="`telemetry-advisor-overview-rows-${row.stream_name}`"
        >
          {{
            t(
              `telemetryAdvisor.overview.perDay.${row.stream_type}`,
              { count: raw(formatCount(row.est_rows_per_day)) },
              Math.round(row.est_rows_per_day),
            )
          }}
          <OTooltip :content="raw(row.evidence)" />
        </span>
        <template v-else>{{ raw(row.evidence) }}</template>
      </template>
      <template #cell-volume="{ row }">
        <span :class="row.est_bytes_per_day > 0 ? '' : 'text-text-muted'">
          {{ row.est_bytes_per_day > 0 ? formatBytes(row.est_bytes_per_day) : raw("—") }}
        </span>
      </template>
      <template #empty>
        <OEmptyState
          v-if="!findingsQuery.isPending.value"
          size="hero"
          illustration="box"
          :title="kind === 'all' ? t('telemetryAdvisor.overview.empty') : undefined"
          :description="kind === 'all' ? t('telemetryAdvisor.overview.emptyHelp') : undefined"
          :filtered="kind !== 'all'"
          @action="onKind('all')"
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
    <AdvisorIgnoreDialog v-if="selected" v-model:open="ignoreOpen" :finding="selected" />
    <AdvisorRedactionDialog
      v-if="selected?.kind === 'sensitive_field'"
      v-model:open="redactOpen"
      :finding="selected"
      @saved="markRedactionSet(orgId, $event)"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { keepPreviousData, useQuery } from "@tanstack/vue-query";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTablePaginationParams } from "@/lib/core/Table/OTable.types";
import OTableRowActions from "@/lib/core/Table/sub-components/OTableRowActions.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import OTag from "@/lib/core/Badge/OTag.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { useOrgId } from "@/composables/query";
import { useAdvisorRights } from "@/composables/telemetryAdvisor/useAdvisorRights";
import { raw, useI18nTyped } from "@/types/i18n";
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
import AdvisorRedactAction from "./AdvisorRedactAction.vue";
import AdvisorRedactionDialog from "./AdvisorRedactionDialog.vue";
import AdvisorTarget from "./AdvisorTarget.vue";
import { isRedactionSet, markRedactionSet } from "./advisorRedactionMarks";
import { streamLocation, streamSettingsLocation, subTabFor } from "./advisorRoute";
import { dropTargetOf, openDrop } from "./advisorRule";
import { useAdvisorSort } from "./useAdvisorSort";
import { useUpdatedAt } from "./useUpdatedAt";

const PAGE_SIZES = [20, 50, 100];

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const { canPost } = useAdvisorRights();
const { isMobile } = useBreakpoint();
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
const updatedAt = useUpdatedAt(findingsQuery.dataUpdatedAt);
const rows = computed(() => findingsQuery.data.value?.items ?? []);
const total = computed(() => findingsQuery.data.value?.total ?? 0);
const loadError = computed(() =>
  findingsQuery.isError.value ? (serverMessage(findingsQuery.error.value) ?? "") : null,
);

const openTotal = computed(() =>
  Object.values(summaryQuery.data.value?.open_by_kind ?? {}).reduce((sum, n) => sum + (n ?? 0), 0),
);
/** A zero from a failed load would read as "nothing found". */
const showChips = computed(
  () =>
    summaryQuery.isPending.value ||
    (!!summaryQuery.data.value && (openTotal.value > 0 || loadError.value === null)),
);

const chips = computed<StatItem[]>(() => {
  const summary = summaryQuery.data.value;
  const counts = summary?.open_by_kind ?? {};
  return [
    {
      key: "all",
      label: t("telemetryAdvisor.overview.all"),
      value: openTotal.value,
      dataTest: "telemetry-advisor-overview-kind-all",
    },
    // The picked kind keeps its chip at zero, or the strip would show All over a filtered list.
    ...FINDING_KINDS.filter((k) => counts[k] || k === kind.value).map((k) => ({
      key: k,
      label: t(`telemetryAdvisor.kind.${k}`),
      value: counts[k] ?? 0,
      description:
        k === "unused_stream" && summary
          ? t(
              "telemetryAdvisor.overview.unusedReason",
              { days: summary.window_days },
              summary.window_days,
            )
          : undefined,
      dataTest: `telemetry-advisor-overview-kind-${k}`,
    })),
  ];
});

const columns = computed<OTableColumnDef<FindingView>[]>(() => [
  {
    id: "kind",
    header: t("telemetryAdvisor.columns.kind"),
    size: 150,
    sortable: true,
    hideable: true,
  },
  { id: "target", header: t("telemetryAdvisor.columns.target"), size: 260, sortable: true },
  { id: "evidence", header: t("telemetryAdvisor.columns.evidence"), size: 420, hideable: true },
  {
    id: "volume",
    header: t("telemetryAdvisor.columns.estVolume"),
    size: 150,
    sortable: true,
    hideable: true,
    meta: { align: "right", headerTooltip: t("telemetryAdvisor.columns.estVolumeHelp") },
  },
  // The table budgets icon buttons; the named button needs more.
  { id: "actions", header: t("common.actions"), isAction: true, size: 200 },
]);

const selected = ref<FindingView | null>(null);
const ignoreOpen = ref(false);
const redactOpen = ref(false);
const openRedaction = (row: FindingView) => {
  selected.value = row;
  redactOpen.value = true;
};

/** In order: the first one a row can use is its named button, the rest are its menu. */
const rowActions = computed(() => [
  {
    id: "drop",
    label: t("telemetryAdvisor.actions.drop"),
    icon: "delete" as const,
    visible: (row: FindingView) => !!dropTargetOf(row),
    onSelect: (row: FindingView) => {
      const target = dropTargetOf(row);
      if (target) openDrop(target, null, row.evidence);
    },
  },
  {
    id: "redact",
    label: t("regex_patterns.redact"),
    icon: "shield" as const,
    visible: (row: FindingView) => row.kind === "sensitive_field",
    disabled: (row: FindingView) =>
      isRedactionSet(orgId.value, row) ? t("telemetryAdvisor.sensitive.redactionSet") : false,
    onSelect: openRedaction,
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
    id: "ignore",
    label: t("telemetryAdvisor.actions.ignore"),
    icon: "visibility-off" as const,
    disabled: () => (canPost.value ? false : t("telemetryAdvisor.noPostRight")),
    onSelect: (row: FindingView) => {
      selected.value = row;
      ignoreOpen.value = true;
    },
  },
]);
const actionsOf = (row: FindingView) => rowActions.value.filter((a) => a.visible?.(row) ?? true);
const mainActionOf = (row: FindingView) => actionsOf(row)[0];
const menuActionsOf = (row: FindingView) => actionsOf(row).slice(1);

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
