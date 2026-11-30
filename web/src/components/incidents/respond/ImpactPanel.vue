<template>
  <div data-test="incident-impact">
    <RespondCardState
      :loading="loading || edgeLoading"
      :error="error || (impact?.availability === 'error' && !hidden.length) || edgeError"
      skeleton-class="h-35"
      @retry="retry"
    >
      <p v-if="lens === 'traffic'" class="text-text-secondary text-compact">
        {{ t("alerts.incidents.v2.respond.impact.unmeasured") }}
      </p>
      <p
        v-else-if="!impact || impact.availability === 'no_data' || impact.value === undefined"
        class="text-text-secondary text-compact"
      >
        {{ t("alerts.incidents.v2.respond.impact.missing") }}
      </p>
      <template v-else>
        <div class="text-compact flex flex-wrap items-baseline gap-x-2 tabular-nums">
          <span class="text-text-heading font-medium">{{ headline }}</span>
          <strong class="text-text-heading text-xl font-semibold">{{
            measurement(impact.value)
          }}</strong>
          <span v-if="impact.baseline !== undefined" class="text-text-secondary text-xs">
            {{
              t("alerts.incidents.v2.respond.impact.normal", {
                value: measurement(impact.baseline),
              })
            }}
          </span>
          <span
            v-if="impact.trend && impact.trend !== 'steady'"
            class="text-text-secondary text-xs"
          >
            · {{ t(`alerts.incidents.v2.respond.impact.trend.${impact.trend}`) }}
          </span>
        </div>
        <template v-if="lens === 'dependency'">
          <ul v-if="edges.length" class="text-compact mt-1 flex flex-col gap-1">
            <li
              v-for="edge in edges"
              :key="edge.label"
              class="grid grid-cols-[minmax(0,1fr)_5rem_3rem] items-center gap-2"
            >
              <span>{{ edge.label }}</span>
              <template v-if="edge.percent !== undefined">
                <OProgressBar :value="edge.percent / 100" variant="danger" />
                <span class="text-right tabular-nums">{{ percent(edge.percent) }}</span>
              </template>
            </li>
          </ul>
          <p
            v-if="edges.length === 0 || edges[0].percent !== undefined"
            class="text-text-secondary mt-1 text-xs"
          >
            {{
              t(
                edges.length
                  ? "alerts.incidents.v2.respond.impact.edgeShare"
                  : "alerts.incidents.v2.respond.impact.unmeasured",
              )
            }}
          </p>
        </template>
        <template v-else>
          <div
            v-if="impact.series?.length"
            ref="chartArea"
            class="mt-1 h-24 min-w-0 text-xs"
            :style="{ minHeight: markers.minHeight }"
          >
            <ChartRenderer :data="{ options: chart }" :label="chartLabel" />
          </div>
          <p v-if="source" class="text-text-secondary text-xs">{{ source }}</p>
        </template>
        <div v-if="scope.length" class="mt-1 flex flex-wrap gap-1">
          <OBadge
            v-for="label in scope"
            :key="label"
            variant="default-soft"
            size="xs"
            shape="rounded"
            >{{ label }}</OBadge
          >
        </div>
        <div v-if="brief?.evidence_against_impact?.length" class="text-text-secondary mt-2 text-xs">
          <p>{{ t("alerts.incidents.v2.respond.impact.against") }}</p>
          <ul>
            <li v-for="item in brief.evidence_against_impact" :key="sourceText(item.source)">
              {{ sourceText(item.source) }} · {{ measurement(item.value, item.source) }} ·
              {{
                t("alerts.incidents.v2.respond.impact.normal", {
                  value: measurement(item.baseline, item.source),
                })
              }}
            </li>
          </ul>
        </div>
      </template>
    </RespondCardState>
    <p v-for="stream in hidden" :key="stream" class="text-text-secondary mt-1 text-xs">
      {{ t("alerts.incidents.v2.respond.hidden", { stream }) }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed, defineAsyncComponent, useTemplateRef } from "vue";
import { useElementSize } from "@vueuse/core";
import type { EChartsOption } from "echarts";
import type {
  IncidentBrief,
  IncidentEvent,
  IncidentImpactSource,
  IncidentTopology,
} from "@/services/incidents";
import { useTheme } from "@/composables/useTheme";
import serviceGraph from "@/services/service_graph";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  impactHasPercent,
  impactMeasurement,
  impactPercent,
  respondTime,
  type StartedHereSource,
} from "@/utils/incidents/respondAdapter";
import { formatRespondMessage } from "@/utils/incidents/respondRules";
import type { RespondLayout } from "@/utils/incidents/respondRules.types";
import RespondCardState from "./RespondCardState.vue";
import { incidentChartMarkers } from "./incidentChartMarkers";

const ChartRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/panels/ChartRenderer.vue"),
);

const props = defineProps<{
  brief?: IncidentBrief;
  declaredSource?: StartedHereSource;
  service?: string;
  serviceKey?: string;
  topology?: IncidentTopology;
  events?: readonly IncidentEvent[];
  org: string;
  timezone: string;
  lens: RespondLayout["impactLens"];
  active?: boolean;
  loading?: boolean;
  error?: boolean;
}>();
const emit = defineEmits<{ retry: [] }>();
const { t } = useI18nTyped();
const { isDark } = useTheme();
const impact = computed(() => props.brief?.impact);
const headline = computed(() => {
  if (!impactHasPercent(impact.value?.source))
    return t("alerts.incidents.v2.respond.impact.signal");
  return props.service
    ? t("alerts.incidents.v2.respond.impact.headline", { service: props.service })
    : t("alerts.incidents.v2.respond.impact.genericHeadline");
});
const hidden = computed(() => [
  ...new Set(
    (props.brief?.hidden ?? [])
      .filter((item) => item.section === "impact")
      .map((item) => item.stream),
  ),
]);
const scope = computed(() => [
  ...new Set([
    ...(impact.value?.scope?.services ?? []),
    ...(impact.value?.scope?.envs ?? []),
    ...(impact.value?.scope?.regions ?? []),
  ]),
]);

const sourceText = (source: IncidentImpactSource) => {
  switch (source.kind) {
    case "slo":
      return t("alerts.incidents.v2.respond.impact.source.slo", { name: source.name });
    case "alert":
      return t("alerts.incidents.v2.respond.impact.source.alert");
    case "traces_red":
      return t("alerts.incidents.v2.respond.impact.source.traces_red", { service: source.service });
  }
};
const source = computed(() => {
  if (props.brief?.declared_no_alert && props.declaredSource?.target) {
    return t("alerts.incidents.v2.respond.impact.source.declared", {
      kind: t(`alerts.incidents.v2.respond.started.kind.${props.declaredSource.kind}`),
    });
  }
  return impact.value?.source ? sourceText(impact.value.source) : undefined;
});
const percent = (value: number) => formatRespondMessage(t, impactPercent(value), props.timezone);
const measurement = (value: number, source = impact.value?.source) =>
  formatRespondMessage(t, impactMeasurement(value, source), props.timezone);

const chartLabel = computed(() => {
  const data = impact.value;
  const first = data?.series?.[0]?.[0];
  const last = data?.series?.at(-1)?.[0];
  const onset = props.brief?.onset?.at;
  if (data?.value === undefined || first === undefined || last === undefined) return headline.value;
  const parts = [
    t("alerts.incidents.v2.respond.impact.chartRange", {
      headline: headline.value,
      start: respondTime(first, props.timezone),
      end: respondTime(last, props.timezone),
    }),
  ];
  if (onset !== undefined) {
    parts.push(
      t("alerts.incidents.v2.respond.impact.began", {
        time: respondTime(onset, props.timezone),
      }),
    );
  }
  parts.push(t("alerts.incidents.v2.respond.impact.latest", { value: measurement(data.value) }));
  if (data.baseline !== undefined) {
    parts.push(
      t("alerts.incidents.v2.respond.impact.normal", { value: measurement(data.baseline) }),
    );
  }
  if (data.trend && data.trend !== "steady") {
    parts.push(t(`alerts.incidents.v2.respond.impact.trend.${data.trend}`));
  }
  return raw(parts.join(". "));
});

const chartArea = useTemplateRef("chartArea");
const { width: chartWidth } = useElementSize(chartArea);
const chartGrid = { top: 20, right: 18, bottom: 20, left: 36 };
const horizontalTickCount = computed(() =>
  Math.max(1, Math.floor((chartWidth.value - chartGrid.left - chartGrid.right) / 64)),
);
const chartTime = computed(() => {
  const series = impact.value?.series ?? [];
  const first = (series[0]?.[0] ?? 0) / 1_000;
  const last = (series.at(-1)?.[0] ?? 0) / 1_000;
  return {
    start: first === last ? first - 30_000 : first,
    end: first === last ? last + 30_000 : last,
    first,
    last,
  };
});
const markers = computed(() => {
  const { start, end, first, last } = chartTime.value;
  const marks: { at: number; kind: "recorded" | "observed" | "began" }[] = [];
  for (const event of props.events ?? []) {
    if (event.type === "FixApplied") marks.push({ at: event.timestamp, kind: "recorded" });
    if (event.type === "RollbackObserved") {
      const at = event.data?.at;
      marks.push({ at: typeof at === "number" ? at : event.timestamp, kind: "observed" });
    }
  }
  marks.sort((left, right) => Number(left.kind === "observed") - Number(right.kind === "observed"));
  const onset = props.brief?.onset?.at;
  if (onset !== undefined) marks.push({ at: onset, kind: "began" });
  const labels = marks.flatMap(({ at, kind }) => {
    const time = at / 1_000;
    if (time < first || time > last) return [];
    return [
      {
        at: time,
        side: kind === "began" ? ("left" as const) : ("right" as const),
        label: t(`alerts.incidents.v2.respond.impact.${kind}`, {
          time: respondTime(at, props.timezone),
        }),
      },
    ];
  });
  return incidentChartMarkers(chartArea.value, chartWidth.value, chartGrid, { start, end }, labels);
});
const chart = computed<EChartsOption>(() => {
  const series = impact.value?.series ?? [];
  const colors = getComputedStyle(document.body);
  const errorColor = colors.getPropertyValue("--color-badge-error-soft-text").trim();
  const textColor = colors.getPropertyValue("--color-text-secondary").trim();
  const borderColor = colors.getPropertyValue("--color-border-subtle").trim();
  return {
    animation: false,
    backgroundColor: "transparent",
    textStyle: { color: textColor },
    grid: markers.value.grid,
    xAxis: {
      type: "time",
      min: chartTime.value.start,
      max: chartTime.value.end,
      splitNumber: Math.min(6, horizontalTickCount.value),
      axisLabel: {
        color: textColor,
        hideOverlap: true,
        formatter: (time: number) => respondTime(time * 1_000, props.timezone),
      },
      axisLine: { lineStyle: { color: borderColor } },
      axisTick: { show: false },
    },
    yAxis: {
      type: "value",
      splitNumber: 2,
      axisLabel: { color: textColor, formatter: (value: number) => measurement(value) },
      splitLine: { lineStyle: { color: borderColor } },
    },
    tooltip: {
      trigger: "axis",
      valueFormatter: (value) => (typeof value === "number" ? measurement(value) : String(value)),
    },
    series: [
      {
        type: "line",
        data: series.map(([time, value]) => [time / 1_000, value]),
        showSymbol: series.length === 1,
        itemStyle: { color: errorColor },
        lineStyle: { color: errorColor },
        areaStyle: { color: errorColor, opacity: isDark.value ? 0.16 : 0.08 },
        markLine: {
          symbol: "none",
          lineStyle: { color: textColor, type: "dashed" },
          data: [
            ...(impact.value?.baseline === undefined
              ? []
              : [
                  {
                    yAxis: impact.value.baseline,
                    label: { show: false },
                  },
                ]),
            ...markers.value.lines,
          ],
        },
      },
    ],
  };
});

const incidentEdges = computed(() => {
  const pairs = new Map<string, { from: string; to: string }>();
  const topology = props.topology;
  for (const edge of topology?.edges ?? []) {
    if (edge.edge_type !== "service_dependency") continue;
    const from = topology?.nodes[edge.from_node_index]?.service_name;
    const to = topology?.nodes[edge.to_node_index]?.service_name;
    if (from && to) pairs.set(JSON.stringify([from, to]), { from, to });
  }
  return [...pairs.values()];
});
const edgeScope = computed(() => ({
  services: [
    ...new Set([
      ...(impact.value?.scope?.services ?? []),
      ...(props.topology?.nodes.map((node) => node.service_name) ?? []),
      ...(props.serviceKey ? [props.serviceKey] : []),
    ]),
  ],
  incidentEdges: incidentEdges.value,
  streamName: impact.value?.source?.kind === "traces_red" ? impact.value.source.stream : undefined,
  startTime: props.brief?.onset?.at,
  endTime: props.brief?.computed_at,
}));
const history = useQuery(() => ({
  queryKey: ["incident-respond-edges", props.org, edgeScope.value],
  enabled:
    props.active !== false &&
    props.lens === "dependency" &&
    impact.value?.availability === "measured" &&
    Boolean(
      edgeScope.value.services.length &&
      edgeScope.value.startTime !== undefined &&
      edgeScope.value.endTime &&
      edgeScope.value.endTime > edgeScope.value.startTime,
    ),
  retry: false,
  queryFn: async ({ signal }): Promise<{ from: string; to: string; errors?: number }[]> => {
    const { services, incidentEdges, ...range } = edgeScope.value;
    const org = props.org;
    if (!incidentEdges.length) {
      const response: { data: { edges: { from: string | null; to: string }[] } } =
        await serviceGraph.getCurrentTopology(org, range, signal);
      const pairs = new Map<string, { from: string; to: string }>();
      for (const { from, to } of response.data.edges) {
        if (from && services.includes(from)) pairs.set(JSON.stringify([from, to]), { from, to });
      }
      return [...pairs.values()];
    }
    return Promise.all(
      incidentEdges.map(async ({ from, to }) => {
        const { data } = await serviceGraph.getEdgeHistory(
          org,
          {
            client_service: from,
            server_service: to,
            start_time: range.startTime,
            end_time: range.endTime,
            stream_name: range.streamName,
          },
          signal,
        );
        return {
          from,
          to,
          errors: data.data_points.reduce((sum, point) => sum + point.failed_requests, 0),
        };
      }),
    );
  },
}));
const edges = computed(() => {
  const counts = history.data.value ?? [];
  const sum = counts.reduce((total, row) => total + (row.errors ?? 0), 0);
  return [...counts]
    .sort((a, b) => (b.errors ?? 0) - (a.errors ?? 0))
    .map(({ from, to, errors }) => ({
      label: t("alerts.incidents.v2.respond.impact.edge", { client: from, server: to }),
      percent: sum && errors !== undefined ? (errors / sum) * 100 : undefined,
    }));
});
const edgeLoading = computed(() => props.lens === "dependency" && history.isLoading.value);
const edgeError = computed(() => props.lens === "dependency" && history.isError.value);
function retry() {
  if (edgeError.value) void history.refetch();
  else emit("retry");
}
</script>
