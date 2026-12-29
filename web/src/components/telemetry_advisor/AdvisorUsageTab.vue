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
  <div class="flex min-h-0 flex-1 flex-col" data-test="telemetry-advisor-usage">
    <div
      class="px-page-edge border-table-row-divider flex shrink-0 items-center gap-2 border-b py-2"
    >
      <OText variant="meta" as="p" class="min-h-8.5 min-w-0 flex-1 content-center">{{
        usage ? t("telemetryAdvisor.period.queries", { days: usage.window_days }) : raw("")
      }}</OText>
      <ORefreshButton
        layout="inline"
        variant="outline"
        :last-run-at="usageQuery.dataUpdatedAt.value || null"
        :loading="usageQuery.isFetching.value"
        data-test="telemetry-advisor-usage-refresh"
        @click="refresh"
      />
      <AdvisorAboutButton
        v-if="usage"
        :label="t('telemetryAdvisor.usage.about')"
        data-test="telemetry-advisor-usage-about"
      >
        <OText variant="meta" as="p">{{
          t("telemetryAdvisor.usage.blindSpots", { kinds: objectKindList(usage.not_checked) })
        }}</OText>
      </AdvisorAboutButton>
    </div>
    <div class="px-page-edge flex min-h-0 flex-1 flex-col gap-3 overflow-auto py-3">
      <div v-if="usageQuery.isPending.value" class="flex flex-col gap-2">
        <OSkeleton class="rounded-default h-16 w-full" />
        <OSkeleton class="rounded-default h-32 w-full" />
      </div>
      <OEmptyState
        v-else-if="usageQuery.isError.value"
        preset="load-error"
        size="inline"
        :action-label="t('telemetryAdvisor.retry')"
        :description="raw(serverMessage(usageQuery.error.value))"
        @action="refresh"
      />
      <template v-else-if="usage">
        <div class="flex flex-col gap-2">
          <template v-if="totalQueries">
            <div class="flex items-baseline gap-2">
              <AdvisorSectionTitle>{{ t("telemetryAdvisor.usage.perDay") }}</AdvisorSectionTitle>
              <OText variant="meta">
                {{ t("telemetryAdvisor.usage.total", { count: totalQueries }, totalQueries) }}
              </OText>
            </div>
            <AdvisorDailyChart
              :days="chartDays"
              :value-line="queriesLine"
              data-test="telemetry-advisor-usage-chart"
            />
          </template>
          <OText v-else as="p" data-test="telemetry-advisor-usage-no-queries">{{
            t("telemetryAdvisor.usage.noQueries", { days: usage.window_days }, usage.window_days)
          }}</OText>
          <OText v-if="usage.unparsed_searches" variant="meta" as="p">
            {{
              t(
                "telemetryAdvisor.usage.unparsed",
                { count: usage.unparsed_searches },
                usage.unparsed_searches,
              )
            }}
          </OText>
        </div>

        <AdvisorSectionTitle>{{ t("telemetryAdvisor.usage.readBy") }}</AdvisorSectionTitle>
        <OTable
          v-if="usage.objects.length"
          :data="usage.objects"
          :columns="columns"
          row-key="object_id"
          class="shrink-0"
          :fill-height="false"
          pagination="none"
          :show-global-filter="false"
          data-test="telemetry-advisor-usage-objects"
        >
          <template #cell-kind="{ row }">
            <OTag variant="default-soft">{{ row.object_kind }}</OTag>
          </template>
          <template #cell-fields="{ row }">
            <span v-if="row.stream_only" class="text-text-secondary">{{
              t("telemetryAdvisor.usage.anyField")
            }}</span>
            <span v-else-if="!row.parsed" class="text-text-secondary">{{
              t("telemetryAdvisor.usage.notParsed")
            }}</span>
            <OText v-else-if="row.fields" variant="mono">{{ row.fields }}</OText>
            <span v-else class="text-text-muted">{{ raw("—") }}</span>
          </template>
        </OTable>
        <OEmptyState
          v-else
          size="inline"
          icon="info"
          :title="t('telemetryAdvisor.usage.noObjects')"
          data-test="telemetry-advisor-usage-none"
        />
        <OText
          v-if="usage.hidden_objects"
          variant="meta"
          as="p"
          data-test="telemetry-advisor-usage-hidden"
        >
          {{
            t(
              "telemetryAdvisor.usage.hidden",
              { count: usage.hidden_objects },
              usage.hidden_objects,
            )
          }}
        </OText>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OText from "@/lib/core/Typography/OText.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import AdvisorAboutButton from "./AdvisorAboutButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import {
  serverMessage,
  type AdvisorStreamType,
  type ObjectRef,
} from "@/services/telemetry_advisor";
import { advisorUsageQuery } from "@/services/telemetry_advisor.queries";
import { dailySeries, isObjectKind } from "./advisorFormat";
import AdvisorSectionTitle from "./AdvisorSectionTitle.vue";
import AdvisorDailyChart from "./AdvisorDailyChart.vue";

const props = defineProps<{ streamType: AdvisorStreamType; stream: string }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const usageQuery = useQuery(() =>
  Object.assign(advisorUsageQuery(orgId.value, props.streamType, props.stream), {
    enabled: !!orgId.value,
  }),
);
const usage = computed(() => usageQuery.data.value ?? null);
const chartDays = computed(() =>
  dailySeries(usage.value?.days ?? [], usage.value?.window_days ?? 0, Date.now()).map((d) => ({
    day: d.day,
    value: d.queries,
  })),
);
const kindLabel = (kind: string) =>
  isObjectKind(kind) ? t(`telemetryAdvisor.objectKinds.${kind}`) : raw(kind);
const objectKindList = (kinds: string[]) => raw(kinds.map(kindLabel).join(", "));
const queriesLine = (count: number) =>
  t("telemetryAdvisor.usage.dayQueries", { count: raw(formatCount(count)) }, count);
const totalQueries = computed(() =>
  (usage.value?.days ?? []).reduce((sum, d) => sum + d.queries, 0),
);

const columns = computed<OTableColumnDef<ObjectRef>[]>(() => [
  { id: "kind", header: t("telemetryAdvisor.columns.kind"), size: 140 },
  { id: "name", header: t("telemetryAdvisor.columns.name"), accessorKey: "object_name", size: 280 },
  { id: "fields", header: t("telemetryAdvisor.columns.fieldsNamed"), size: 360 },
]);

const refresh = () => void usageQuery.refetch();
</script>
