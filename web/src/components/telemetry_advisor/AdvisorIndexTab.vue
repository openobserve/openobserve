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
    class="card-container flex min-h-0 flex-1 flex-col overflow-hidden"
    data-test="telemetry-advisor-index"
  >
    <OTable
      :frame="false"
      :data="rows"
      :columns="columns"
      row-key="finding_key"
      pagination="server"
      :current-page="page"
      :page-size="pageSize"
      :page-size-options="PAGE_SIZES"
      :total-count="total"
      :show-global-filter="false"
      :loading="findingsQuery.isPending.value"
      :error="loadError"
      :row-actions="rowActions"
      :persist-columns="true"
      table-id="telemetry-advisor-index"
      data-test="telemetry-advisor-index-table"
      @pagination-change="onPageChange"
    >
      <template #toolbar>
        <OText variant="meta" as="p" class="min-h-8.5 min-w-0 flex-1 content-center">{{
          patternDays != null && patternDays < windowDays
            ? t("telemetryAdvisor.period.patternCoverage", {
                covered: patternDays,
                days: windowDays,
              })
            : t("telemetryAdvisor.period.queries", { days: windowDays })
        }}</OText>
      </template>
      <template #toolbar-trailing>
        <ORefreshButton
          layout="inline"
          variant="outline"
          :last-run-at="findingsQuery.dataUpdatedAt.value || null"
          :loading="findingsQuery.isFetching.value"
          data-test="telemetry-advisor-index-refresh"
          @click="refresh"
        />
      </template>
      <template #cell-kind="{ row }">
        {{ t(`telemetryAdvisor.kind.${row.kind}`) }}
      </template>
      <template #cell-field="{ row }">
        <OText variant="mono">{{ row.field }}</OText>
      </template>
      <template #cell-evidence="{ row }">
        {{ raw(row.evidence) }}
      </template>
      <template #cell-effect="{ row }">
        <span class="text-text-secondary">
          {{ effects[row.kind] }}
        </span>
      </template>
      <template #row-actions="{ row, index }">
        <span class="inline-flex items-center gap-1">
          <OButton
            v-if="!isMobile"
            variant="outline"
            size="xs"
            :data-test="`telemetry-advisor-index-open-${row.field}`"
            @click.stop="openAdvice(row)"
          >
            {{ openLabel(row) }}
          </OButton>
          <OTableRowActions :actions="rowActions" :row="row" :index="index" />
        </span>
      </template>
      <template #empty>
        <OEmptyState size="inline" icon="info" :title="t('telemetryAdvisor.index.empty')" />
      </template>
      <template #error="{ message }">
        <OEmptyState
          preset="load-error"
          size="inline"
          :action-label="t('telemetryAdvisor.retry')"
          :description="raw(message)"
          @action="refresh"
        />
      </template>
    </OTable>
    <AdvisorIgnoreDialog v-if="ignoring" v-model:open="ignoreOpen" :finding="ignoring" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useQuery } from "@tanstack/vue-query";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTablePaginationParams } from "@/lib/core/Table/OTable.types";
import OTableRowActions from "@/lib/core/Table/sub-components/OTableRowActions.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  serverMessage,
  type AdvisorStreamType,
  type FindingKind,
  type FindingView,
} from "@/services/telemetry_advisor";
import { advisorFindingsQuery } from "@/services/telemetry_advisor.queries";
import { useAdvisorRights } from "@/composables/telemetryAdvisor/useAdvisorRights";
import AdvisorIgnoreDialog from "./AdvisorIgnoreDialog.vue";
import { logsLocation, streamSettingsLocation, subTabFor } from "./advisorRoute";

const props = defineProps<{
  streamType: AdvisorStreamType;
  stream: string;
  windowDays: number;
  patternDays?: number | null;
}>();

const PAGE_SIZES = [20, 50, 100];

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const { canPost } = useAdvisorRights();
const { isMobile } = useBreakpoint();
const page = ref(1);
const pageSize = ref(PAGE_SIZES[0]);
const findingsQuery = useQuery(() =>
  Object.assign(
    advisorFindingsQuery(orgId.value, {
      group: "index_advice",
      stream_type: props.streamType,
      stream_name: props.stream,
      page: page.value,
      page_size: pageSize.value,
    }),
    { enabled: !!orgId.value },
  ),
);
const rows = computed(() =>
  (findingsQuery.data.value?.items ?? []).filter(
    (f) => !f.ignore && subTabFor(f.kind, f.stream_type) === "index",
  ),
);
const total = computed(() => findingsQuery.data.value?.total ?? 0);
const loadError = computed(() =>
  findingsQuery.isError.value ? (serverMessage(findingsQuery.error.value) ?? "") : null,
);

watch(
  () => findingsQuery.data.value,
  (result) => {
    if (!result || result.items.length > 0) return;
    page.value = Math.min(page.value, Math.max(1, Math.ceil(result.total / pageSize.value)));
  },
);
const effects = computed<Partial<Record<FindingKind, I18nText>>>(() => ({
  index_remove: t("telemetryAdvisor.index.removeEffect"),
  index_add: t("telemetryAdvisor.index.addEffect"),
  index_add_full_text: t("telemetryAdvisor.index.fullTextEffect"),
  query_use_str_match: t("telemetryAdvisor.index.strMatchEffect"),
  query_use_match_all: t("telemetryAdvisor.index.matchAllEffect"),
}));

const columns = computed<OTableColumnDef<FindingView>[]>(() => [
  { id: "kind", header: t("telemetryAdvisor.columns.advice"), size: 140 },
  { id: "field", header: t("telemetryAdvisor.columns.field"), size: 180 },
  { id: "evidence", header: t("telemetryAdvisor.columns.evidence"), size: 380, hideable: true },
  { id: "effect", header: t("telemetryAdvisor.columns.effect"), size: 220, hideable: true },
  { id: "actions", header: t("common.actions"), isAction: true, size: 220 },
]);

const ignoring = ref<FindingView | null>(null);
const ignoreOpen = ref(false);
const isQueryAdvice = (row: FindingView) =>
  row.kind === "query_use_str_match" || row.kind === "query_use_match_all";
const openLabel = (row: FindingView) =>
  isQueryAdvice(row)
    ? t("telemetryAdvisor.actions.openLogs")
    : t("telemetryAdvisor.index.openSettings");
const openAdvice = (row: FindingView) =>
  router.push(
    isQueryAdvice(row)
      ? logsLocation(orgId.value, props.stream)
      : streamSettingsLocation(orgId.value, props.streamType, props.stream),
  );
const rowActions = computed(() => [
  {
    // On a phone the column holds only the row menu, so the named button moves into it.
    id: "open",
    label: openLabel,
    icon: (row: FindingView) => (isQueryAdvice(row) ? ("search" as const) : ("tune" as const)),
    visible: () => isMobile.value,
    onSelect: openAdvice,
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

const onPageChange = ({ page: next, size }: OTablePaginationParams) => {
  if (size !== pageSize.value) {
    pageSize.value = size;
    page.value = 1;
    return;
  }
  page.value = next;
};
const refresh = () => void findingsQuery.refetch();
</script>
