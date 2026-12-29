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
      v-if="!patternsQuery.isPending.value && !view?.sampled"
      stream-type="logs"
      :stream="stream"
      :reason="t('telemetryAdvisor.analyse.patternsReason')"
    />
    <template v-else>
      <div
        class="px-page-edge border-table-row-divider flex shrink-0 items-center gap-2 border-b py-2"
      >
        <OText variant="meta" as="p" class="min-h-8.5 min-w-0 flex-1 content-center">{{
          periodLine
        }}</OText>
        <ORefreshButton
          layout="inline"
          variant="outline"
          :last-run-at="patternsQuery.dataUpdatedAt.value || null"
          :loading="patternsQuery.isFetching.value"
          data-test="telemetry-advisor-patterns-refresh"
          @click="refresh"
        />
        <AdvisorAboutButton
          :label="t('telemetryAdvisor.patterns.about')"
          data-test="telemetry-advisor-patterns-about"
        >
          <OText variant="meta" as="p">{{ t("telemetryAdvisor.patterns.aboutLine") }}</OText>
          <OText variant="meta" as="p">{{ t("telemetryAdvisor.patterns.estimateLine") }}</OText>
        </AdvisorAboutButton>
      </div>
      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- only moves focus between the buttons inside with the arrow keys -->
      <div
        class="px-page-edge flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto py-3"
        @keydown.left="moveInRow($event, -1)"
        @keydown.right="moveInRow($event, 1)"
      >
        <OBanner
          v-if="sample?.pattern_error"
          variant="warning"
          dense
          data-test="telemetry-advisor-patterns-error"
        >
          {{ t("telemetryAdvisor.patterns.failed", { message: raw(sample.pattern_error) }) }}
        </OBanner>
        <OBanner
          v-else-if="partlyMined"
          variant="info"
          dense
          data-test="telemetry-advisor-patterns-partial"
        >
          {{
            t("telemetryAdvisor.patterns.partlyMined", {
              mined: formatCount(sample?.mined_rows ?? 0),
              sampled: formatCount(sample?.rows_sampled ?? 0),
            })
          }}
        </OBanner>
        <OTable
          class="shrink-0"
          :data="patterns"
          :columns="columns"
          row-key="pattern_key"
          pagination="none"
          expansion="single"
          :expanded-ids="selectedKey ? [selectedKey] : []"
          :fill-height="false"
          :show-global-filter="false"
          :loading="patternsQuery.isPending.value"
          :error="patternsQuery.isError.value ? t('telemetryAdvisor.patterns.loadFailed') : null"
          :selected-ids="selectedKey ? [selectedKey] : []"
          :row-actions="isMobile ? rowActions : undefined"
          data-test="telemetry-advisor-patterns-table"
          @row-click="(row: PatternView) => open(row)"
          @update:expanded-ids="onExpand"
        >
          <template #cell-template="{ row }">
            <span class="flex min-w-0 flex-col">
              <OText variant="mono" truncate>{{ row.template }}</OText>
              <OText v-if="isCarried(row)" variant="meta" truncate>{{
                t("telemetryAdvisor.patterns.notInLatest", {
                  date: raw(formatOrgTime(row.last_seen / 1000)),
                })
              }}</OText>
            </span>
          </template>
          <template #cell-share="{ row }">
            <span class="flex min-w-0 items-center gap-2">
              <OProgressBar :value="row.pattern_share" size="sm" class="w-24 shrink-0" />
              <span class="tabular-nums">{{ formatShare(row.pattern_share) }}</span>
            </span>
          </template>
          <template #cell-estimate="{ row }">{{ estimate(row) }}</template>
          <template v-if="!isMobile" #cell-actions="{ row }">
            <OButton
              variant="ghost"
              size="icon-sm"
              icon-left="block"
              tabindex="-1"
              :data-test="`telemetry-advisor-patterns-drop-${row.pattern_key}`"
              @click.stop="openDrop(row.target, row.template)"
            >
              <OTooltip side="left" :content="t('telemetryAdvisor.actions.drop')" />
            </OButton>
            <OButton
              variant="ghost"
              size="icon-sm"
              icon-left="search"
              tabindex="-1"
              :data-test="`telemetry-advisor-patterns-logs-${row.pattern_key}`"
              @click.stop="openLogs(row)"
            >
              <OTooltip side="left" :content="t('telemetryAdvisor.values.viewRecords')" />
            </OButton>
          </template>
          <template #expansion="{ row }">
            <section
              class="flex flex-col gap-2 px-4 py-3 @max-4xl/page:sticky @max-4xl/page:start-0 @max-4xl/page:w-[calc(100cqw-1.625rem)]"
              data-test="telemetry-advisor-patterns-detail"
            >
              <OText
                variant="mono"
                as="p"
                wrap
                class="wrap-anywhere whitespace-pre-wrap"
                data-test="telemetry-advisor-patterns-full"
                >{{ row.template }}</OText
              >
              <OBanner
                v-if="count.state.value === 'error'"
                variant="warning"
                dense
                data-test="telemetry-advisor-patterns-count-error"
              >
                {{
                  t("telemetryAdvisor.patterns.countFailed", { message: raw(count.error.value) })
                }}
              </OBanner>
              <OBanner v-if="count.partial.value" variant="warning" dense>
                {{ t("telemetryAdvisor.live.partial") }}
              </OBanner>
              <OSkeleton
                v-if="count.state.value === 'running'"
                class="rounded-default h-32 w-full"
              />
              <template v-else-if="count.state.value === 'done'">
                <OText as="p" data-test="telemetry-advisor-patterns-count">{{
                  t(
                    "telemetryAdvisor.patterns.matched",
                    { count: formatCount(matched), share: formatShare(streamShare) },
                    matched,
                  )
                }}</OText>
                <AdvisorDailyChart
                  :days="matchedDays"
                  :value-line="dayLine"
                  data-test="telemetry-advisor-patterns-chart"
                />
              </template>
            </section>
          </template>
          <template #empty>
            <OEmptyState
              size="inline"
              icon="info"
              :title="
                sample?.text_field
                  ? t('telemetryAdvisor.patterns.none')
                  : t('telemetryAdvisor.patterns.noTextField')
              "
            />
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
        <OText
          v-if="patterns.length && restShare >= 0.01"
          variant="meta"
          as="p"
          data-test="telemetry-advisor-patterns-rest"
          >{{ t("telemetryAdvisor.patterns.rest", { share: formatShare(restShare) }) }}</OText
        >
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useQuery } from "@tanstack/vue-query";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatCount, formatOrgTime } from "@/utils/formatters";
import type { PatternView } from "@/services/telemetry_advisor";
import { advisorPatternsQuery } from "@/services/telemetry_advisor.queries";
import { useAdvisorSearch } from "@/composables/telemetryAdvisor/useAdvisorLiveSearch";
import AdvisorAboutButton from "./AdvisorAboutButton.vue";
import AdvisorNotAnalysed from "./AdvisorNotAnalysed.vue";
import AdvisorDailyChart from "./AdvisorDailyChart.vue";
import { dailyCounts, openDrop } from "./advisorRule";
import { formatShare } from "./advisorFormat";
import { logsLocation } from "./advisorRoute";

const PATTERN_DAYS = 7;

const props = defineProps<{ stream: string }>();

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const { isMobile } = useBreakpoint();
const patternsQuery = useQuery(() =>
  Object.assign(advisorPatternsQuery(orgId.value, props.stream), { enabled: !!orgId.value }),
);
const view = computed(() => patternsQuery.data.value);
const sample = computed(() => view.value?.sample ?? null);
const patterns = computed(() => view.value?.patterns ?? []);
const latestSeen = computed(() => Math.max(0, ...patterns.value.map((p) => p.last_seen)));
const isCarried = (row: PatternView) => row.last_seen < latestSeen.value;
const partlyMined = computed(
  () => !!sample.value?.mined_rows && sample.value.mined_rows < sample.value.rows_sampled,
);
const restShare = computed(() =>
  Math.max(
    0,
    1 - patterns.value.filter((p) => !isCarried(p)).reduce((sum, p) => sum + p.pattern_share, 0),
  ),
);
const periodLine = computed(() => {
  if (!view.value) return raw("");
  return sample.value?.text_field
    ? t("telemetryAdvisor.patterns.period", {
        field: raw(sample.value.text_field),
        rows: formatCount(sample.value.mined_rows ?? sample.value.rows_sampled),
        time: raw(formatOrgTime(sample.value.measured_at / 1000)),
      })
    : t("telemetryAdvisor.patterns.periodNoField");
});

// One count(*) per day for the stream gives every estimate; a pattern's own count runs on open.
const total = useAdvisorSearch(() => orgId.value);
const count = useAdvisorSearch(() => orgId.value);
const runTotal = () => {
  const query = view.value?.total;
  if (!query || !patterns.value.length) return;
  total.run({
    streamType: "logs",
    sql: query.sql,
    startTime: query.start_time,
    endTime: query.end_time,
  });
};
watch(view, runTotal, { immediate: true });
const totalRows = computed(() =>
  total.state.value === "done"
    ? total.hits.value.reduce((sum, hit) => sum + Number(hit.total ?? 0), 0)
    : null,
);

const selectedKey = ref("");
const selected = computed(
  () => patterns.value.find((p) => p.pattern_key === selectedKey.value) ?? null,
);
const open = (row: PatternView) => {
  if (selectedKey.value === row.pattern_key) {
    selectedKey.value = "";
    count.cancel();
    return;
  }
  selectedKey.value = row.pattern_key;
  count.run({
    streamType: "logs",
    sql: row.count.sql,
    startTime: row.count.start_time,
    endTime: row.count.end_time,
  });
};
// The expand arrow stops the row click, so it reaches open() through this event.
const onExpand = (ids: string[]) => {
  const key = ids[0] ?? selectedKey.value;
  const row = patterns.value.find((p) => p.pattern_key === key);
  if (row) open(row);
};
/** The row's actions are out of the Tab order, so Left and Right reach them from the row. */
const moveInRow = (event: KeyboardEvent, step: 1 | -1) => {
  const row = (event.target as HTMLElement).closest<HTMLElement>("tr[data-test^='o2-table-row-']");
  if (!row) return;
  const stops = [row, ...row.querySelectorAll<HTMLElement>("button")];
  const next = stops[stops.indexOf(event.target as HTMLElement) + step];
  if (!next) return;
  event.preventDefault();
  next.focus();
};
const matchedDays = computed(() => {
  const query = selected.value?.count;
  return query ? dailyCounts(count.hits.value, "matched", query.start_time, query.end_time) : [];
});
const matched = computed(() => matchedDays.value.reduce((sum, d) => sum + d.value, 0));
const streamShare = computed(() => (totalRows.value ? matched.value / totalRows.value : null));
const dayLine = (value: number) =>
  t("telemetryAdvisor.patterns.dayValue", { count: formatCount(value) }, value);

const estimate = (row: PatternView) =>
  totalRows.value === null
    ? "—"
    : t("telemetryAdvisor.patterns.estimate", {
        count: formatCount(Math.round(row.pattern_share * totalRows.value)),
      });

const refresh = () => {
  void patternsQuery.refetch().then(() => {
    runTotal();
    if (selected.value) open(selected.value);
  });
};

const openLogs = (row: PatternView) =>
  router.push(logsLocation(orgId.value, props.stream, row.logs_filter, PATTERN_DAYS));

const rowActions = computed<OTableRowAction<PatternView>[]>(() => [
  {
    id: "drop",
    label: t("telemetryAdvisor.actions.drop"),
    icon: "block",
    dataTest: (row) => `telemetry-advisor-patterns-drop-${row.pattern_key}`,
    onSelect: (row) => openDrop(row.target, row.template),
  },
  {
    id: "logs",
    label: t("telemetryAdvisor.values.viewRecords"),
    icon: "search",
    dataTest: (row) => `telemetry-advisor-patterns-logs-${row.pattern_key}`,
    onSelect: (row) => openLogs(row),
  },
]);

const columns = computed<OTableColumnDef<PatternView>[]>(() => [
  { id: "template", header: t("telemetryAdvisor.columns.template"), size: 480 },
  { id: "share", header: t("telemetryAdvisor.columns.sampleShare"), size: 180 },
  {
    id: "estimate",
    header: t("telemetryAdvisor.columns.estRows7d"),
    size: 130,
    meta: { align: "right", headerTooltip: t("telemetryAdvisor.columns.estRows7dHelp") },
  },
  { id: "actions", header: t("common.actions"), isAction: true, meta: { actionCount: 2 } },
]);
</script>
