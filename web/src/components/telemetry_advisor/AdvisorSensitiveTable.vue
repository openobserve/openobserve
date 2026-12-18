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
        <OText variant="meta" wrap class="min-h-8.5 min-w-0 flex-1 content-center">
          {{ coverage }} {{ raw("·") }}
          <span data-test="telemetry-advisor-sensitive-not-proof">{{
            t("telemetryAdvisor.sensitive.notProof")
          }}</span>
        </OText>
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
        <AdvisorAboutButton
          :label="t('telemetryAdvisor.sensitive.about')"
          data-test="telemetry-advisor-sensitive-about"
        >
          <OText variant="meta" as="p">{{ t("telemetryAdvisor.sensitive.method") }}</OText>
          <OText variant="meta" as="p">{{ t("telemetryAdvisor.sensitive.note") }}</OText>
        </AdvisorAboutButton>
      </template>
      <template #cell-stream="{ row }">
        <!-- The router ignores the query when it marks a link current, so every stream link would match. -->
        <ONameLinkCell
          :to="streamLocation(orgId, row.stream_type, row.stream_name, 'sensitive')"
          aria-current="false"
        >
          {{ row.stream_name }}
        </ONameLinkCell>
      </template>
      <template #cell-field="{ row }">
        <OText variant="mono">{{ row.field }}</OText>
      </template>
      <template #cell-evidence="{ row }">
        <span class="line-clamp-2 whitespace-normal" data-o2-cell-clip>{{
          raw(row.evidence)
        }}</span>
      </template>
      <template #row-actions="{ row, index }">
        <span class="inline-flex items-center gap-1">
          <OTag
            v-if="redactionSet.has(redactionKey(row))"
            variant="success-soft"
            size="sm"
            data-test="telemetry-advisor-sensitive-redaction-set"
          >
            {{ t("telemetryAdvisor.sensitive.redactionSet") }}
            <OTooltip side="left" :content="t('telemetryAdvisor.sensitive.redactionSetHelp')" />
          </OTag>
          <OButton
            v-else
            variant="outline"
            size="xs"
            data-test="o2-table-row-action-redact"
            @click.stop="openRedaction(row)"
          >
            {{ t("regex_patterns.redact") }}
          </OButton>
          <OTableRowActions :actions="rowActions" :row="row" :index="index" />
        </span>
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
    <AdvisorRedactionDialog
      v-if="selected"
      v-model:open="redactOpen"
      :finding="selected"
      @saved="redactionSet.add(redactionKey($event))"
    />
  </div>
</template>

<script lang="ts">
import { reactive } from "vue";

// No field of a finding says a redaction was saved, so the mark lives until the page reloads.
const redactionSet = reactive(new Set<string>());
</script>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { keepPreviousData, useQuery } from "@tanstack/vue-query";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTablePaginationParams } from "@/lib/core/Table/OTable.types";
import OTableRowActions from "@/lib/core/Table/sub-components/OTableRowActions.vue";
import ONameLinkCell from "@/lib/core/Table/cells/ONameLinkCell.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { useAdvisorRights } from "@/composables/telemetryAdvisor/useAdvisorRights";
import { raw, useI18nTyped } from "@/types/i18n";
import { serverMessage, type FindingView } from "@/services/telemetry_advisor";
import { advisorFindingsQuery, advisorSummaryQuery } from "@/services/telemetry_advisor.queries";
import AdvisorAboutButton from "./AdvisorAboutButton.vue";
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

const openRedaction = (row: FindingView) => {
  selected.value = row;
  redactOpen.value = true;
};
/** A finding from a newer sample gets a new key, so an old mark never covers it. */
const redactionKey = (row: FindingView) =>
  JSON.stringify([orgId.value, row.finding_key, row.measured_at]);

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
