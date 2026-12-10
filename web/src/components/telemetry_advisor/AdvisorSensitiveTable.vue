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
      data-test="telemetry-advisor-sensitive-table"
      :data="rows"
      :columns="columns"
      row-key="finding_key"
      pagination="server"
      :current-page="page"
      :page-size="pageSize"
      :page-size-options="PAGE_SIZES"
      :total-count="total"
      sorting="none"
      :show-global-filter="false"
      :loading="findingsQuery.isPending.value"
      :error="loadError"
      :row-actions="rowActions"
      @pagination-change="onPageChange"
    >
      <template #toolbar>
        <div class="flex min-w-0 flex-1 items-center gap-1">
          <OText variant="meta">{{ coverage }}</OText>
          <OPopover
            v-model:open="aboutOpen"
            side="bottom"
            align="start"
            :aria-label="t('telemetryAdvisor.sensitive.about')"
          >
            <template #trigger>
              <OButton
                variant="ghost"
                size="xs"
                icon-left="info-outline"
                data-test="telemetry-advisor-sensitive-about"
              >
                <span class="max-md:sr-only">{{ t("telemetryAdvisor.sensitive.about") }}</span>
              </OButton>
            </template>
            <div
              class="flex w-96 max-w-[calc(100vw-1.5rem)] flex-col gap-2 p-3 leading-5"
              data-test="telemetry-advisor-sensitive-caveat"
            >
              <OText variant="meta" as="p">{{ t("telemetryAdvisor.sensitive.caveat") }}</OText>
              <OText variant="meta" as="p">{{ t("telemetryAdvisor.sensitive.note") }}</OText>
            </div>
          </OPopover>
        </div>
      </template>
      <template #toolbar-trailing>
        <OButton
          variant="outline"
          size="icon-sm"
          icon-left="refresh"
          :loading="findingsQuery.isFetching.value"
          data-test="telemetry-advisor-sensitive-refresh"
          @click="refresh"
        >
          <OTooltip side="bottom" :content="t('telemetryAdvisor.refresh')" />
        </OButton>
      </template>
      <template #cell-stream="{ row }">
        <ONameLinkCell :to="streamLocation(orgId, row.stream_type, row.stream_name, 'sensitive')">
          {{ row.stream_name }}
        </ONameLinkCell>
      </template>
      <template #cell-field="{ row }">
        <OText variant="mono">{{ row.field }}</OText>
      </template>
      <template #cell-evidence="{ row }">
        {{ raw(row.evidence) }}
      </template>
      <template #empty>
        <OEmptyState
          v-if="!findingsQuery.isPending.value"
          size="block"
          illustration="box"
          :title="t('telemetryAdvisor.sensitive.empty')"
          :description="t('telemetryAdvisor.sensitive.emptyHelp')"
        />
      </template>
      <template #error="{ message }">
        <OEmptyState preset="load-error" :description="raw(message)" @action="refresh" />
      </template>
    </OTable>
    <AdvisorIgnoreDialog v-if="selected" v-model:open="ignoreOpen" :finding="selected" />
    <AdvisorRedactionDialog v-if="selected" v-model:open="redactOpen" :finding="selected" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { keepPreviousData, useQuery } from "@tanstack/vue-query";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTablePaginationParams } from "@/lib/core/Table/OTable.types";
import ONameLinkCell from "@/lib/core/Table/cells/ONameLinkCell.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { useAdvisorRights } from "@/composables/telemetryAdvisor/useAdvisorRights";
import { raw, useI18nTyped } from "@/types/i18n";
import { serverMessage, type FindingView } from "@/services/telemetry_advisor";
import { advisorFindingsQuery, advisorSummaryQuery } from "@/services/telemetry_advisor.queries";
import AdvisorIgnoreDialog from "./AdvisorIgnoreDialog.vue";
import AdvisorRedactionDialog from "./AdvisorRedactionDialog.vue";
import { logsLocation, patternWhere, streamLocation } from "./advisorRoute";

const PAGE_SIZES = [20, 50, 100];

/** With `stream` set, the table is that stream's Sensitive sub-tab. */
const props = defineProps<{ stream?: string }>();

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const { canPost } = useAdvisorRights();
const page = ref(1);
const pageSize = ref(20);
const aboutOpen = ref(false);

const summaryQuery = useQuery(() =>
  Object.assign(advisorSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
const findingsQuery = useQuery(() =>
  Object.assign(
    advisorFindingsQuery(orgId.value, {
      kind: "sensitive_field",
      stream_type: "logs",
      stream_name: props.stream,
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

const coverage = computed(() => {
  if (props.stream) return t("telemetryAdvisor.sensitive.sampleLine");
  const sampled = summaryQuery.data.value?.streams_sampled?.logs ?? 0;
  return t("telemetryAdvisor.sensitive.coverage", { count: sampled }, sampled);
});

const columns = computed<OTableColumnDef<FindingView>[]>(() => [
  ...(props.stream
    ? []
    : [{ id: "stream", header: t("telemetryAdvisor.columns.stream"), size: 220 }]),
  { id: "field", header: t("telemetryAdvisor.columns.field"), size: 200 },
  {
    id: "pattern",
    header: t("telemetryAdvisor.columns.pattern"),
    accessorFn: (row: FindingView) => row.pattern_name ?? "",
    size: 200,
  },
  { id: "evidence", header: t("telemetryAdvisor.columns.evidence"), size: 360 },
  { id: "actions", header: raw(""), isAction: true },
]);

const selected = ref<FindingView | null>(null);
const ignoreOpen = ref(false);
const redactOpen = ref(false);
const rowActions = computed(() => [
  {
    id: "records",
    label: t("telemetryAdvisor.sensitive.viewRecords"),
    icon: "search" as const,
    onSelect: (row: FindingView) =>
      router.push(
        logsLocation(
          orgId.value,
          row.stream_name,
          patternWhere(row.field, row.pattern_regex ?? ""),
        ),
      ),
  },
  {
    id: "redact",
    label: t("telemetryAdvisor.sensitive.configureRedaction"),
    icon: "shield" as const,
    onSelect: (row: FindingView) => {
      selected.value = row;
      redactOpen.value = true;
    },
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
