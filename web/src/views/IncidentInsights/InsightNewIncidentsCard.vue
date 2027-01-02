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

<!-- How many incidents opened on each UTC day, or in each week of a long range. -->
<template>
  <InsightCard
    :title="
      weekly
        ? t('alerts.incidents.v8.insights.newPerWeek')
        : t('alerts.incidents.v8.insights.newPerDay')
    "
    :caption="t('alerts.incidents.v8.insights.lastDaysUtc', { days: range })"
    :loading="loading"
    :empty-text="total ? undefined : t('alerts.incidents.v8.insights.newNone')"
    test="incident-insights-new"
  >
    <AiFactoryChart
      :options="options"
      :label="summary"
      :height="200"
      data-test="incident-insights-new-chart"
    />
    <table class="sr-only" :aria-label="summary" data-test="incident-insights-new-table">
      <thead>
        <tr>
          <th scope="col">
            {{
              weekly
                ? t("alerts.incidents.v8.insights.week")
                : t("alerts.incidents.v8.insights.day")
            }}
          </th>
          <th scope="col">{{ t("alerts.incidents.v8.insights.newIncidents") }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="point in points" :key="point.start">
          <th scope="row">{{ pointName(t, point, weekly) }}</th>
          <td>{{ formatCount(point.count) }}</td>
        </tr>
      </tbody>
    </table>
  </InsightCard>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import AiFactoryChart from "@/components/aiFactory/AiFactoryChart.vue";
import type { IncidentInsights, IncidentInsightsDays } from "@/services/incidentInsights";
import { useI18nTyped } from "@/types/i18n";
import { chartColor, chartGridLine, chartTextColor } from "@/utils/chartTheme";
import { formatCount } from "@/utils/formatters";
import InsightCard from "./InsightCard.vue";
import { isWeekly, newIncidentsPoints } from "./insightsModel";
import { newIncidentsOption, pointName } from "./newIncidentsChart";

const props = defineProps<{
  days: IncidentInsights["new_per_day"];
  range: IncidentInsightsDays;
  loading?: boolean;
}>();

const { t } = useI18nTyped();
const store = useStore();

const weekly = computed(() => isWeekly(props.range));
const points = computed(() => newIncidentsPoints(props.days, props.range));
const total = computed(() => points.value.reduce((sum, point) => sum + point.count, 0));
const summary = computed(() =>
  t(
    "alerts.incidents.v8.insights.newInDays",
    { count: formatCount(total.value), days: props.range },
    total.value,
  ),
);

const options = computed(() => {
  void store.state.theme; // The resolved colours are not reactive, so re-read them on a theme flip.
  return newIncidentsOption(t, points.value, weekly.value, {
    bar: chartColor("--color-accent"),
    text: chartTextColor(),
    label: chartColor("--color-text-heading"),
    line: chartGridLine(),
    tooltipBg: chartColor("--color-tooltip-bg"),
    tooltipBorder: chartColor("--color-tooltip-border"),
  });
});
</script>
