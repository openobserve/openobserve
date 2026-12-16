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
        <OButton
          variant="outline"
          size="icon-sm"
          icon-left="refresh"
          :disabled="!selected"
          :loading="live.state.value === 'running'"
          :aria-label="t('telemetryAdvisor.refresh')"
          data-test="telemetry-advisor-values-refresh"
          @click="pick(selected)"
        >
          <OTooltip side="bottom" :content="t('telemetryAdvisor.refresh')" />
        </OButton>
        <AdvisorAboutButton
          :label="t('telemetryAdvisor.values.about')"
          data-test="telemetry-advisor-values-about"
        >
          <OText variant="meta" as="p">{{ t("telemetryAdvisor.values.fieldsLine") }}</OText>
        </AdvisorAboutButton>
      </div>
      <div class="px-page-edge flex min-h-0 flex-1 gap-4 overflow-y-auto py-3 max-md:flex-col">
        <div class="flex w-72 shrink-0 flex-col gap-2 max-md:w-full">
          <OTable
            :data="valueFields"
            :columns="fieldColumns"
            row-key="field"
            pagination="none"
            :fill-height="false"
            :show-global-filter="false"
            :loading="sampleLoading"
            :row-class="
              (row: FieldStats) => (row.field === selected ? 'bg-table-row-selected-bg' : '')
            "
            data-test="telemetry-advisor-value-fields"
            @row-click="(row: FieldStats) => pick(row.field)"
          >
            <template #empty>
              <OEmptyState
                size="inline"
                icon="info"
                :title="t('telemetryAdvisor.values.noFields')"
              />
            </template>
          </OTable>
        </div>
        <div class="flex min-w-0 flex-1 flex-col gap-2">
          <OBanner
            v-if="live.partial.value"
            variant="warning"
            dense
            data-test="telemetry-advisor-values-partial"
          >
            {{ t("telemetryAdvisor.live.partial") }}
          </OBanner>
          <OTable
            :data="live.groups.value"
            :columns="valueColumns"
            row-key="key"
            pagination="none"
            :fill-height="false"
            :show-global-filter="false"
            :loading="live.state.value === 'running' && !live.groups.value.length"
            :error="live.state.value === 'error' ? live.error.value : null"
            data-test="telemetry-advisor-values-table"
          >
            <template #cell-value="{ row }">
              <span v-if="row.other" class="text-text-secondary">{{
                t("telemetryAdvisor.values.other")
              }}</span>
              <span v-else-if="row.key === null" class="text-text-secondary">{{
                t("telemetryAdvisor.values.empty")
              }}</span>
              <OText v-else variant="mono" truncate>{{ row.key }}</OText>
            </template>
            <template #cell-share="{ row }">
              <OProgressBar :value="share(row.count)" size="sm" class="w-full" />
            </template>
            <template #cell-actions="{ row }">
              <OButton
                v-if="!row.other"
                variant="ghost"
                size="icon-sm"
                icon-left="block"
                :data-test="`telemetry-advisor-values-drop-${row.key}`"
                @click="openDrop(valueTarget(stream, selected, row.key))"
              >
                <OTooltip side="left" :content="t('telemetryAdvisor.actions.drop')" />
              </OButton>
              <OButton
                v-if="!row.other"
                variant="ghost"
                size="icon-sm"
                icon-left="search"
                :data-test="`telemetry-advisor-values-logs-${row.key}`"
                @click="openLogs(row.key)"
              >
                <OTooltip side="left" :content="t('telemetryAdvisor.values.viewRecords')" />
              </OButton>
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
                :description="raw(message)"
                @action="pick(selected)"
              />
            </template>
          </OTable>
          <section
            class="border-border-default flex flex-col gap-2 border-t pt-3"
            data-test="telemetry-advisor-values-condition"
          >
            <OText variant="label" as="h3">{{ t("telemetryAdvisor.rule.writeCondition") }}</OText>
            <OText variant="meta" as="p">{{ t("telemetryAdvisor.rule.writeConditionHelp") }}</OText>
            <AdvisorConditionEditor v-model="terms" :fields="valueFields.map((f) => f.field)">
              <template #actions>
                <OButton
                  variant="outline"
                  size="sm"
                  :disabled="!terms.every(isComplete)"
                  data-test="telemetry-advisor-values-condition-drop"
                  @click="dropCondition"
                >
                  {{ t("telemetryAdvisor.actions.drop") }}
                </OButton>
              </template>
            </AdvisorConditionEditor>
          </section>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRouter } from "vue-router";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import { type AdvisorStreamType, type FieldStats } from "@/services/telemetry_advisor";
import { useStreamSample } from "@/composables/telemetryAdvisor/useStreamSample";
import {
  useAdvisorLiveSearch,
  valuesSearch,
  type LiveGroup,
} from "@/composables/telemetryAdvisor/useAdvisorLiveSearch";
import AdvisorAboutButton from "./AdvisorAboutButton.vue";
import AdvisorNotAnalysed from "./AdvisorNotAnalysed.vue";
import AdvisorConditionEditor from "./AdvisorConditionEditor.vue";
import { isComplete, openDrop, toCondition, valueTarget, type EditableTerm } from "./advisorRule";
import { formatShare, groupTotal } from "./advisorFormat";
import { logsLocation, valueWhere } from "./advisorRoute";

const props = defineProps<{ streamType: AdvisorStreamType; stream: string }>();

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const {
  sampleQuery,
  sampled,
  loading: sampleLoading,
} = useStreamSample(
  () => props.streamType,
  () => props.stream,
);
const valueFields = computed(() => sampleQuery.data.value?.fields ?? []);
const live = useAdvisorLiveSearch(() => orgId.value);
const selected = ref("");

const pick = (field: string) => {
  selected.value = field;
  live.run(valuesSearch(props.stream, field));
};
watch(
  valueFields,
  (fields) => {
    if (!selected.value && fields.length) pick(fields[0].field);
  },
  { immediate: true },
);

const total = computed(() => groupTotal(live.groups.value));
const share = (n: number) => (total.value ? n / total.value : 0);

const fieldColumns = computed<OTableColumnDef<FieldStats>[]>(() => [
  { id: "field", header: t("telemetryAdvisor.columns.field"), accessorKey: "field", size: 180 },
  {
    id: "distinct",
    header: t("telemetryAdvisor.columns.values"),
    accessorFn: (r) => formatCount(r.distinct_in_sample),
    size: 80,
    meta: { align: "right", headerTooltip: t("telemetryAdvisor.columns.valuesHelp") },
  },
]);
const valueColumns = computed<OTableColumnDef<LiveGroup>[]>(() => [
  {
    id: "value",
    header: t("telemetryAdvisor.columns.valueOf", { field: raw(selected.value) }),
    size: 260,
  },
  { id: "share", header: raw(""), size: 160 },
  {
    id: "rows",
    header: t("telemetryAdvisor.columns.rows24h"),
    accessorFn: (r) => formatCount(r.count),
    size: 110,
    meta: { align: "right" },
  },
  {
    id: "pct",
    header: t("telemetryAdvisor.columns.share"),
    accessorFn: (r) => formatShare(share(r.count)),
    size: 80,
    meta: { align: "right" },
  },
  { id: "actions", header: raw(""), isAction: true, meta: { actionCount: 2 } },
]);

const terms = ref<EditableTerm[]>([{ column: "", operator: "=", value: "" }]);
const dropCondition = () =>
  openDrop({
    kind: "rows",
    stream_type: "logs",
    stream_name: props.stream,
    condition: toCondition(terms.value),
  });

const openLogs = (value: string | null) =>
  router.push(logsLocation(orgId.value, props.stream, valueWhere(selected.value, value)));
</script>
