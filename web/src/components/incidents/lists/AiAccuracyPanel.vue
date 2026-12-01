<template>
  <section
    class="flex min-w-0 flex-col gap-2"
    :aria-label="t('alerts.incidents.accuracy.confidenceTitle')"
    data-test="incident-ai-accuracy"
  >
    <div class="grid gap-2 sm:grid-cols-3">
      <OStatCard :label="t('alerts.incidents.accuracy.runsGraded')" stacked>
        <template #value>
          {{ count(accuracy.graded) }}
          <small class="text-text-secondary text-xs font-normal">
            {{ t("alerts.incidents.accuracy.outOf", { total: count(accuracy.runs) }) }}
          </small>
        </template>
        <template v-if="accuracy.runs > 0" #chart>
          <p class="text-text-secondary text-xs">{{ percent(accuracy.graded / accuracy.runs) }}</p>
        </template>
      </OStatCard>
      <OStatCard :label="t('alerts.incidents.accuracy.hitRateTitle')" stacked>
        <template #value>
          {{
            hitRate === undefined
              ? t(
                  "alerts.incidents.accuracy.runs",
                  { count: count(accuracy.headline.n) },
                  accuracy.headline.n,
                )
              : percent(hitRate)
          }}
          <small v-if="hitRate !== undefined" class="text-text-secondary text-xs font-normal">
            {{ t("alerts.incidents.accuracy.hitBasis") }}
          </small>
        </template>
        <template v-if="headlineMean !== undefined" #chart>
          <p class="text-text-secondary text-xs">{{ mean(headlineMean) }}</p>
        </template>
      </OStatCard>
      <OStatCard :label="t('alerts.incidents.accuracy.gradedBy')" stacked>
        <template #value>
          {{ count(accuracy.by_source.person) }}
          <small class="text-text-secondary text-xs font-normal">
            {{ t("alerts.incidents.accuracy.people", accuracy.by_source.person) }}
          </small>
          · {{ count(accuracy.by_source.judge) }}
          <small class="text-text-secondary text-xs font-normal">
            {{ t("alerts.incidents.accuracy.judge") }}
          </small>
        </template>
        <template #chart>
          <p class="text-text-secondary text-xs">{{ t("alerts.incidents.accuracy.personWins") }}</p>
        </template>
      </OStatCard>
    </div>

    <div class="grid min-w-0 gap-2 xl:grid-cols-[minmax(0,5fr)_minmax(0,4fr)]">
      <OCard variant="outlined" class="min-w-0">
        <OCardSection role="header" dense class="flex-wrap justify-between">
          <h2 class="text-compact font-semibold">
            {{ t("alerts.incidents.accuracy.confidenceTitle") }}
          </h2>
          <ul class="text-text-secondary flex flex-wrap gap-2 text-xs">
            <li v-for="grade in grades" :key="grade.id" class="flex items-center gap-1">
              <span aria-hidden="true" class="size-2 rounded-sm" :class="grade.color" />
              {{ t(`alerts.incidents.accuracy.grade.${grade.id}`) }}
            </li>
          </ul>
        </OCardSection>
        <OTable
          :data="bandRows"
          :columns="columns"
          row-key="band"
          :scroll-label="t('alerts.incidents.accuracy.confidenceTitle')"
          :empty-message="t('alerts.incidents.insights.noData')"
          :frame="false"
          :default-columns="false"
          :show-global-filter="false"
          pagination="none"
          dense
          wrap
        />
        <OCardSection role="body" dense>
          <p class="text-text-secondary text-xs">
            {{
              t("alerts.incidents.accuracy.excluded", {
                cannotTell: count(accuracy.excluded.cannot_tell),
                disputed: count(accuracy.excluded.disputed),
              })
            }}
          </p>
        </OCardSection>
      </OCard>

      <OCard variant="outlined" class="min-w-0">
        <OCardSection role="header" dense class="flex-wrap justify-between">
          <h2 class="text-compact font-semibold">
            {{ t("alerts.incidents.accuracy.coverageTitle") }}
          </h2>
          <span class="text-text-secondary text-xs">
            {{ t("alerts.incidents.accuracy.coverageQuestion") }}
          </span>
        </OCardSection>
        <OCardSection role="body" dense>
          <ul class="flex flex-col gap-2">
            <li v-for="row in coverageRows" :key="row.label" class="text-compact">
              <span class="text-text-heading">{{ row.label }}</span>
              <p class="text-text-secondary text-xs">
                {{ t("alerts.incidents.accuracy.coverageCount", { count: count(row.n) }) }}
                <template v-if="row.score !== undefined"> · {{ mean(row.score) }} </template>
              </p>
            </li>
          </ul>
        </OCardSection>
      </OCard>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OStatCard from "@/lib/data/StatStrip/OStatCard.vue";
import type { AiAccuracy } from "@/ts/interfaces/incidentFieldsSurface";
import { useI18nTyped } from "@/types/i18n";

const props = defineProps<{ accuracy: AiAccuracy }>();
const { t, locale } = useI18nTyped();
const numberFormatter = computed(() => new Intl.NumberFormat(locale.value));
const scoreFormatter = computed(
  () => new Intl.NumberFormat(locale.value, { maximumFractionDigits: 0 }),
);
const percentFormatter = computed(() => new Intl.NumberFormat(locale.value, { style: "percent" }));
const count = (value: number) => numberFormatter.value.format(value);
const score = (value: number) => scoreFormatter.value.format(value);
const percent = (value: number) => percentFormatter.value.format(value);
const mean = (value: number) => t("alerts.incidents.accuracy.mean", { score: score(value) });

const grades = [
  { id: "bullseye", color: "bg-(--color-chart-series-1)" },
  { id: "on_target", color: "bg-(--color-chart-series-2)" },
  { id: "miss", color: "bg-(--color-chart-series-4)" },
  { id: "far", color: "bg-(--color-chart-series-5)" },
] as const;
const bands = ["high", "medium", "low", null] as const;
const dash = "—";
const minimumRuns = 10;
const hitRate = computed(() =>
  props.accuracy.headline.n >= minimumRuns
    ? (props.accuracy.headline.hit_rate ?? undefined)
    : undefined,
);
const headlineMean = computed(() =>
  props.accuracy.headline.n >= minimumRuns
    ? (props.accuracy.headline.mean_score ?? undefined)
    : undefined,
);

function combinedMetric<Row extends { n: number }>(
  rows: readonly Row[],
  value: (row: Row) => number | null | undefined,
) {
  const total = rows.reduce((sum, row) => sum + row.n, 0);
  if (total < minimumRuns) return undefined;
  let weighted = 0;
  for (const row of rows) {
    if (!row.n) continue;
    const metric = value(row);
    if (metric == null) return undefined;
    weighted += metric * row.n;
  }
  return weighted / total;
}

const bandRows = computed(() =>
  bands.flatMap((band) => {
    const rows = props.accuracy.by_band.filter((row) => row.band === band);
    if (!rows.length) return [];
    const n = rows.reduce((sum, row) => sum + row.n, 0);
    const rate = combinedMetric(rows, (row) => row.hit_rate);
    const meanScore = combinedMetric(rows, (row) => row.mean_score);
    return [
      {
        band: band ?? "none",
        label: t(`alerts.incidents.accuracy.band.${band ?? "none"}`),
        graded: count(n),
        hitRate:
          rate !== undefined
            ? percent(rate)
            : n < minimumRuns
              ? t("alerts.incidents.accuracy.runs", { count: count(n) }, n)
              : dash,
        meanScore: meanScore === undefined ? dash : score(meanScore),
        grades: dash,
      },
    ];
  }),
);
const columns = computed<OTableColumnDef<(typeof bandRows.value)[number]>[]>(() => [
  { id: "label", header: t("alerts.incidents.accuracy.bandClaimed") },
  { id: "graded", header: t("alerts.incidents.accuracy.graded") },
  { id: "hitRate", header: t("alerts.incidents.accuracy.hitRate") },
  { id: "meanScore", header: t("alerts.incidents.accuracy.meanScore") },
  { id: "grades", header: t("alerts.incidents.accuracy.grades") },
]);

const coverageRows = computed(() =>
  [true, false].map((complete) => {
    const rows = props.accuracy.by_coverage.filter((row) => row.complete === complete);
    return {
      label: t(
        complete
          ? "alerts.incidents.accuracy.coverageComplete"
          : "alerts.incidents.accuracy.coverageIncomplete",
      ),
      n: rows.reduce((sum, row) => sum + row.n, 0),
      score: combinedMetric(rows, (row) => row.mean_score),
    };
  }),
);
</script>
