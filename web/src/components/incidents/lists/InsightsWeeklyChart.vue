<template>
  <OCard variant="outlined" class="min-w-0">
    <OCardSection role="header" dense>
      <h2 class="text-compact font-semibold">{{ t("alerts.incidents.insights.weekly") }}</h2>
      <div class="ms-auto flex flex-wrap gap-1" aria-hidden="true">
        <OTag
          v-for="severity in insightSeverities"
          :key="severity"
          type="incidentPriority"
          :value="severity"
          size="sm"
        />
      </div>
    </OCardSection>
    <OCardSection role="body" dense>
      <div class="overflow-x-auto">
        <div class="h-40" :style="{ minWidth: `${weeks.length * 2.4}rem` }" aria-hidden="true">
          <ChartRenderer :data="{ options }" :context-menu-alert="false" />
        </div>
      </div>
      <ul class="sr-only">
        <li v-for="row in data" :key="row.week">
          {{ t("alerts.incidents.insights.weekOf", { date: dateLabel(row.week) }) }}
          <span v-for="severity in insightSeverities" :key="severity">
            {{ t("alerts.incidents.insights.segment", { severity, count: row[severity] }) }}
          </span>
        </li>
      </ul>
    </OCardSection>
  </OCard>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { DateTime } from "luxon";
import type { BarSeriesOption, EChartsOption } from "echarts";
import { useThemeRevision } from "@/composables/useTheme";
import OTag from "@/lib/core/Badge/OTag.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import type { IncidentInsightsParams, IncidentInsightsResponse } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { chartColor, chartGridLine, chartTextColor } from "@/utils/chartTheme";
import { insightSeverities } from "./incidentInsights";

// Fixed week categories retain empty weeks through the selected range.
const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

const props = defineProps<{
  data: IncidentInsightsResponse["by_severity_week"];
  range: IncidentInsightsParams;
}>();
const { t, locale } = useI18nTyped();
const themeRevision = useThemeRevision();
const dateFormatter = computed(
  () =>
    new Intl.DateTimeFormat(locale.value, {
      day: "numeric",
      month: "short",
      timeZone: "UTC",
    }),
);
const dateLabel = (at: number) => dateFormatter.value.format(at / 1_000);
const weeks = computed(() => {
  const data = new Map(props.data.map((row) => [row.week, row]));
  const first = DateTime.fromMillis(props.range.start_time / 1_000, { zone: "UTC" }).startOf(
    "week",
  );
  const weekUs = 604_800_000_000;
  const rows: IncidentInsightsResponse["by_severity_week"] = [];
  for (let week = first.toMillis() * 1_000; week <= props.range.end_time; week += weekUs) {
    rows.push(data.get(week) ?? { week, P1: 0, P2: 0, P3: 0, P4: 0, impacting: 0, no_impact: 0 });
  }
  return rows;
});

const options = computed<EChartsOption>(() => {
  void themeRevision.value;
  const text = chartTextColor();
  return {
    animation: false,
    grid: { top: 12, bottom: 24, left: 26, right: 8 },
    tooltip: { trigger: "axis", renderMode: "richText" },
    xAxis: {
      type: "category",
      data: weeks.value.map(({ week }) => dateLabel(week)),
      axisLabel: { color: text, hideOverlap: true },
      axisTick: { show: false },
    },
    yAxis: {
      type: "value",
      minInterval: 1,
      min: 0,
      axisLabel: { color: text },
      splitLine: { lineStyle: { color: chartGridLine() } },
    },
    series: insightSeverities.map<BarSeriesOption>((severity) => ({
      type: "bar",
      name: severity,
      stack: "severity",
      barMaxWidth: 48,
      data: weeks.value.map((row) => row[severity]),
      itemStyle: {
        color: chartColor(`--color-priority-${severity.toLowerCase()}`),
        borderColor: severity === "P3" ? chartColor("--color-black") : undefined,
        borderWidth: severity === "P3" ? 1 : 0,
      },
      label: {
        show: true,
        position: "inside",
        color: chartColor(
          severity === "P2" || severity === "P3" ? "--color-black" : "--color-text-inverse",
        ),
        formatter: ({ value }) =>
          value ? t("alerts.incidents.insights.segment", { severity, count: value }) : "",
      },
    })),
  };
});
</script>
