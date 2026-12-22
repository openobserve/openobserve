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
      v-if="!sampleLoading && !sampled"
      :stream-type="streamType"
      :stream="stream"
      :reason="t('telemetryAdvisor.analyse.valuesReason')"
    />
    <template v-else>
      <div
        class="px-page-edge border-table-row-divider flex shrink-0 items-center gap-2 border-b py-2"
      >
        <OText variant="meta" as="p" class="min-h-8.5 min-w-0 flex-1 content-center">{{
          t("telemetryAdvisor.period.values")
        }}</OText>
        <ORefreshButton
          layout="inline"
          variant="outline"
          :last-run-at="ranAt"
          :disabled="!selected"
          :loading="live.state.value === 'running'"
          data-test="telemetry-advisor-values-refresh"
          @click="pick(selected)"
        />
      </div>
      <div class="flex min-h-0 flex-1 max-md:flex-col">
        <div
          class="border-border-default bg-surface-panel flex h-full w-72 shrink-0 flex-col border-e pt-2.5 [--spacing-page-edge:0.5rem] max-md:w-full"
        >
          <OFieldList
            v-model:search="search"
            :fields="fields"
            :search-placeholder="t('telemetryAdvisor.fields.search')"
            :loading="sampleLoading || schemaLoading"
            :show-pagination="false"
            keyboard
            @row-click="(row: FieldItem) => pick(row.name)"
          >
            <template #field-row="{ row }">
              <OFieldRow :highlight="row.name === selected">
                <OFieldLabel :field="row as FieldItem" show-type-icon />
              </OFieldRow>
            </template>
            <template #empty>
              <OEmptyState
                size="inline"
                :icon="search ? undefined : 'info'"
                :title="
                  search
                    ? t('telemetryAdvisor.fields.empty')
                    : t('telemetryAdvisor.values.noFields')
                "
                :filtered="!!search"
                :action-label="search ? t('emptyState.filtered.action') : undefined"
                @action="search = ''"
              />
            </template>
          </OFieldList>
        </div>
        <div class="flex min-w-0 flex-1 flex-col overflow-y-auto">
          <OBanner
            v-if="live.partial.value"
            variant="warning"
            dense
            data-test="telemetry-advisor-values-partial"
          >
            {{ t("telemetryAdvisor.live.partial") }}
          </OBanner>
          <OTable
            :data="rankedGroups"
            :columns="valueColumns"
            row-key="key"
            pagination="none"
            :fill-height="false"
            :show-global-filter="false"
            :frame="false"
            sorting="client"
            @column-visibility-change="(v: Record<string, boolean>) => (hidden = v)"
            :loading="
              sampleLoading || (live.state.value === 'running' && !live.groups.value.length)
            "
            :error="live.state.value === 'error' ? live.error.value : null"
            data-test="telemetry-advisor-values-table"
          >
            <template #cell-value="{ row }">
              <span v-if="row.key === null" class="text-text-secondary">{{
                t("telemetryAdvisor.values.empty")
              }}</span>
              <OText v-else variant="mono" truncate>{{ row.key }}</OText>
            </template>
            <template #cell-share="{ row }">
              <OProgressBar :value="share(row.count)" size="sm" class="w-full" />
            </template>
            <template #cell-actions="{ row }">
              <OButton
                variant="ghost"
                size="icon-sm"
                icon-left="block"
                :data-test="`telemetry-advisor-values-drop-${row.key}`"
                @click="openDrop(valueTarget(stream, selected, row.key))"
              >
                <OTooltip side="left" :content="t('telemetryAdvisor.actions.drop')" />
              </OButton>
              <OButton
                variant="ghost"
                size="icon-sm"
                icon-left="search"
                :data-test="`telemetry-advisor-values-logs-${row.key}`"
                @click="openLogs(row.key)"
              >
                <OTooltip side="left" :content="t('telemetryAdvisor.values.viewRecords')" />
              </OButton>
            </template>
            <template v-if="otherGroup" #body-end>
              <tr data-test="telemetry-advisor-values-other">
                <td
                  v-for="col in shownColumns"
                  :key="col.id"
                  :data-test="`telemetry-advisor-values-other-${col.id}`"
                  class="text-text-body border-table-row-divider px-2 py-2 align-middle first:ps-3.5"
                  :class="col.id === 'rows' || col.id === 'pct' ? 'text-end' : ''"
                >
                  <span v-if="col.id === 'value'" class="text-text-secondary">{{
                    t("telemetryAdvisor.values.other")
                  }}</span>
                  <OProgressBar
                    v-else-if="col.id === 'share'"
                    :value="share(otherGroup!.count)"
                    size="sm"
                    class="w-full"
                  />
                  <template v-else-if="col.id === 'rows'">{{
                    formatCount(otherGroup!.count)
                  }}</template>
                  <template v-else-if="col.id === 'pct'">{{
                    formatShare(share(otherGroup!.count))
                  }}</template>
                </td>
              </tr>
            </template>
            <template #empty>
              <OEmptyState
                v-if="live.state.value !== 'running'"
                size="inline"
                icon="info"
                :title="
                  selected ? t('telemetryAdvisor.values.noRows') : t('telemetryAdvisor.values.pick')
                "
              />
            </template>
            <template #error="{ message }">
              <OEmptyState
                preset="load-error"
                size="inline"
                :action-label="t('telemetryAdvisor.retry')"
                :description="raw(message)"
                @action="pick(selected)"
              />
            </template>
          </OTable>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useRouter } from "vue-router";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OFieldList from "@/lib/lists/FieldList/OFieldList.vue";
import OFieldRow from "@/lib/lists/FieldList/OFieldRow.vue";
import OFieldLabel from "@/lib/lists/FieldList/OFieldLabel.vue";
import type { FieldItem } from "@/lib/lists/FieldList/OFieldList.types";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import type { AdvisorStreamType } from "@/services/telemetry_advisor";
import { streamSchemaQuery } from "@/services/stream.queries";
import { useStreamSample } from "@/composables/telemetryAdvisor/useStreamSample";
import {
  useAdvisorLiveSearch,
  valuesSearch,
  type LiveGroup,
} from "@/composables/telemetryAdvisor/useAdvisorLiveSearch";
import AdvisorNotAnalysed from "./AdvisorNotAnalysed.vue";
import { openDrop, valueTarget } from "./advisorRule";
import { formatShare, groupTotal } from "./advisorFormat";
import { logsLocation, valueWhere } from "./advisorRoute";

const props = defineProps<{ streamType: AdvisorStreamType; stream: string }>();

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const { sampled, loading: sampleLoading } = useStreamSample(
  () => props.streamType,
  () => props.stream,
);
const schemaQuery = useQuery(() => ({
  ...streamSchemaQuery(orgId.value, props.stream, props.streamType),
  enabled: !!orgId.value && sampled.value,
}));
const schemaLoading = computed(() => schemaQuery.isPending.value && sampled.value);
const search = ref("");
// The values query groups strings; other types are left out, as is the time column.
const fields = computed<FieldItem[]>(() =>
  ((schemaQuery.data.value?.schema ?? []) as { name: string; type: string }[])
    .filter((c) => c.type === "Utf8" && c.name !== "_timestamp")
    .sort((x, y) => x.name.localeCompare(y.name)),
);
const live = useAdvisorLiveSearch(() => orgId.value);
const ranAt = ref<number | null>(null);
watch(live.state, (state) => {
  if (state === "done") ranAt.value = Date.now();
});
const selected = ref("");

const pick = (field: string) => {
  selected.value = field;
  live.run(valuesSearch(props.stream, field));
};
watch(
  fields,
  (list) => {
    if (!selected.value && list.length) pick(list[0].name);
  },
  { immediate: true },
);

// "Other values" sits below the table, so no sort can move it off the last line.
const rankedGroups = computed(() => live.groups.value.filter((g) => !g.other));
const otherGroup = computed(() => live.groups.value.find((g) => g.other));
const total = computed(() => groupTotal(live.groups.value));
const share = (n: number) => (total.value ? n / total.value : 0);

const valueColumns = computed<OTableColumnDef<LiveGroup>[]>(() => [
  {
    id: "value",
    header: t("telemetryAdvisor.columns.valueOf", { field: raw(selected.value) }),
    accessorFn: (r) => r.key ?? "",
    sortable: true,
    size: 260,
  },
  { id: "share", header: raw(""), size: 160 },
  {
    id: "rows",
    header: t("telemetryAdvisor.columns.rows7d"),
    accessorFn: (r) => formatCount(r.count),
    sortable: true,
    sortingFn: (a, b) => a.count - b.count,
    size: 110,
    meta: { align: "right" },
  },
  {
    id: "pct",
    header: t("telemetryAdvisor.columns.share"),
    accessorFn: (r) => formatShare(share(r.count)),
    sortable: true,
    sortingFn: (a, b) => a.count - b.count,
    size: 80,
    meta: { align: "right" },
  },
  { id: "actions", header: t("common.actions"), isAction: true, meta: { actionCount: 2 } },
]);

const hidden = ref<Record<string, boolean>>({});
const shownColumns = computed(() => valueColumns.value.filter((c) => hidden.value[c.id] !== false));

const openLogs = (value: string | null) =>
  router.push(logsLocation(orgId.value, props.stream, valueWhere(selected.value, value)));
</script>
