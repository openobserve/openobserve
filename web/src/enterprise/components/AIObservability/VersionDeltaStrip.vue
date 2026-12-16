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
<!--
  VersionDeltaStrip — one cell per metric in a version-comparison CompareResult.
  Each cell shows the metric label, the dual A/B value (A in --color-accent,
  B in --color-series-b — the same series identity VersionOverlayChart uses),
  and the Δ%
  colored by verdict:
    - "higher" on an up-worse metric (errorRate, p50, p95, cost) = regression = crit.
    - "lower" on an up-worse metric = improvement = good.
    - "nochange", "insufficient", or a non-flagged metric (volume, p99) = neutral.
  P99 is display-only (flagged=false): value + Δ% render but never colored.
  Insufficient-sample cells add an "indicative" label next to the Δ.
  A tooltip on the Δ (when a CI is present) explains the interval + method, and
  phrases the verdict as associative ("higher/lower") or causal
  ("regressed/improved") depending on `associative`.
-->
<template>
  <!-- A narrow page holds three cards a row, so labels and values keep their width. -->
  <KpiCardRow
    :columns="result.metrics.length"
    class="@max-4xl/page:grid-cols-3!"
    data-test="version-delta-strip"
  >
    <div
      v-for="metric in result.metrics"
      :key="metric.key"
      class="bg-card-glass-bg rounded-default border-border-default flex min-w-0 flex-col gap-1 border px-3.5 py-2.5 max-lg:shrink-0 max-lg:basis-auto max-lg:gap-0.5 max-lg:px-2 max-lg:py-1.5"
      :data-test="`version-delta-strip-cell-${metric.key}`"
    >
      <div class="mb-1 flex items-center justify-between gap-2 max-lg:mb-0">
        <OTruncatedText as="div" class="text-2xs text-text-secondary leading-normal font-semibold">
          {{ metricLabel(metric.key) }}
        </OTruncatedText>
        <span
          class="rounded-default bg-surface-subtle text-text-secondary inline-flex h-6 w-6 shrink-0 items-center justify-center"
        >
          <OIcon :name="METRIC_ICONS[metric.key]" size="sm" />
        </span>
      </div>
      <div
        class="flex items-baseline gap-[0.2rem]"
        :data-test="`version-delta-strip-values-${metric.key}`"
      >
        <span class="text-text-secondary text-2xl leading-none font-bold max-lg:text-lg">
          {{ formatValue(metric.key, metric.b) }}
        </span>
        <span class="sr-only">{{ formatValue(metric.key, metric.a) }}</span>
      </div>
      <span
        class="text-2xs inline-flex flex-wrap items-baseline gap-1"
        :class="deltaColorClass(metric)"
        :data-test="`version-delta-strip-delta-${metric.key}`"
      >
        <OTooltip v-if="metric.ci" :content="raw(tooltipText(metric))" side="top">
          <span
            class="font-semibold"
            :data-test="`version-delta-strip-delta-value-${metric.key}`"
            >{{ formatDelta(metric) }}</span
          >
        </OTooltip>
        <span v-else class="font-semibold">{{ formatDelta(metric) }}</span>
        <span class="text-text-secondary">{{
          t("aiObservability.deltaStrip.vsValue", { value: formatValue(metric.key, metric.a) })
        }}</span>
        <span
          v-if="metric.verdict === 'insufficient'"
          class="text-text-muted"
          :data-test="`version-delta-strip-indicative-${metric.key}`"
        >
          {{ t("aiObservability.deltaStrip.insufficientLabel") }}
        </span>
      </span>
    </div>
  </KpiCardRow>
</template>

<script setup lang="ts">
import { formatCost } from "@/utils/llmUtils";
import { raw, useI18nTyped } from "@/types/i18n";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import KpiCardRow from "@/components/common/KpiCardRow.vue";
import type {
  CompareResult,
  MetricKey,
  MetricResult,
} from "@/plugins/traces/versionCompare/compareResult";
import { formatMicros } from "@/plugins/traces/versionCompare/formatDuration";

defineProps<{
  result: CompareResult;
}>();

const { t } = useI18nTyped();

const metricLabel = (key: MetricKey) => t(`aiObservability.deltaStrip.metricLabel.${key}`);

const METRIC_ICONS: Record<MetricKey, string> = {
  volume: "account-tree",
  errorRate: "error",
  p50: "schedule",
  p95: "schedule",
  p99: "schedule",
  cost: "payments",
};

const PERCENT_KEYS: MetricKey[] = ["errorRate"];
const MS_KEYS: MetricKey[] = ["p50", "p95", "p99"];
const COST_KEYS: MetricKey[] = ["cost"];

function formatValue(key: MetricKey, value: number): string {
  if (PERCENT_KEYS.includes(key)) return `${(value * 100).toFixed(2)}%`;
  // p50/p95/p99 arrive in MICROSECONDS (span `duration` unit) — humanize to
  // µs/ms/s/m rather than printing the raw µs count as a giant "ms" number.
  if (MS_KEYS.includes(key)) return formatMicros(value);
  if (COST_KEYS.includes(key)) return `$${formatCost(value)}`;
  return value.toFixed(1);
}

function formatDelta(metric: MetricResult): string {
  if (metric.deltaPct === null) return "—";
  const sign = metric.deltaPct > 0 ? "+" : "";
  return `${sign}${metric.deltaPct.toFixed(1)}%`;
}

// Up is worse for every metric but traffic, which is neither good nor bad.
function deltaColorClass(metric: MetricResult): string {
  if (metric.key === "volume") return "text-text-secondary";
  const dir = metric.deltaPct ?? metric.b - metric.a;
  if (dir > 0) return "text-error-600"; // rose → worse
  if (dir < 0) return "text-success-600"; // fell → better
  return "text-text-secondary";
}

function tooltipText(metric: MetricResult): string {
  if (!metric.ci) return "";
  const level = 90;
  // Format the CI bounds in the metric's own unit: latency bounds are µs diffs
  // (humanize), cost bounds are dollars, everything else is a plain number.
  const fmtBound = (v: number): string => {
    if (MS_KEYS.includes(metric.key))
      // The result is spliced into the translated ciRange sentence, so the direction
      // word has to come from the catalogue rather than being appended in English.
      return v < 0
        ? t("aiObservability.deltaStrip.tooltip.boundFaster", {
            value: formatMicros(Math.abs(v)),
          })
        : t("aiObservability.deltaStrip.tooltip.boundSlower", {
            value: formatMicros(Math.abs(v)),
          });
    if (COST_KEYS.includes(metric.key)) return v < 0 ? `-$${formatCost(-v)}` : `$${formatCost(v)}`;
    return v.toFixed(4);
  };
  const range = t("aiObservability.deltaStrip.tooltip.ciRange", {
    level,
    lower: fmtBound(metric.ci.lower),
    upper: fmtBound(metric.ci.upper),
  });
  const method = t("aiObservability.deltaStrip.tooltip.method", {
    method:
      metric.key === "errorRate"
        ? t("aiObservability.deltaStrip.tooltip.methodNewcombe")
        : t("aiObservability.deltaStrip.tooltip.methodBootstrap"),
  });
  const verdictText = verdictWording(metric);
  return [verdictText, range, method].filter(Boolean).join(" ");
}

function verdictWording(metric: MetricResult): string {
  if (metric.verdict === "insufficient")
    return t("aiObservability.deltaStrip.tooltip.insufficient");
  if (metric.verdict === "nochange") return "";
  if (metric.associative) {
    return metric.verdict === "higher"
      ? t("aiObservability.deltaStrip.tooltip.associativeHigher")
      : t("aiObservability.deltaStrip.tooltip.associativeLower");
  }
  return metric.verdict === "higher"
    ? t("aiObservability.deltaStrip.tooltip.causalRegressed")
    : t("aiObservability.deltaStrip.tooltip.causalImproved");
}
</script>
