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
  Power attribution: one bar from the site's energy to what the GPUs did with
  it, then the consistency checks that say whether the attribution can be
  trusted. A bucket with missing inputs is "not measured", never zero.
-->
<template>
  <div class="flex flex-col gap-3" data-test="ai-factory-attribution">
    <div class="text-text-secondary flex flex-wrap gap-x-4 text-xs">
      <span
        >{{ t("aiFactory.overview.attribution.site") }}
        <b class="text-text-heading tabular-nums">{{ formatMwh(attribution.site_mwh) }}</b></span
      >
      <span
        >{{ t("aiFactory.overview.attribution.it") }}
        <b class="text-text-heading tabular-nums">{{ formatMwh(attribution.it_mwh) }}</b></span
      >
      <span
        >{{ t("aiFactory.overview.attribution.gpu") }}
        <b class="text-text-heading tabular-nums">{{ formatMwh(attribution.gpu_mwh) }}</b></span
      >
      <span v-if="attribution.racks_total > 0" data-test="ai-factory-attribution-racks">{{
        t("aiFactory.overview.attribution.racksMetered", {
          metered: attribution.racks_metered,
          total: attribution.racks_total,
        })
      }}</span>
    </div>

    <div class="bg-surface-subtle rounded-default flex h-4 w-full overflow-hidden">
      <div
        v-for="bucket in measured"
        :key="bucket.key"
        class="h-full"
        :style="{ width: `${shareOf(bucket.mwh, total)}%`, background: colour(bucket.key) }"
        :data-test="`ai-factory-attribution-segment-${bucket.key}`"
      >
        <OTooltip side="top" :content="raw(`${label(bucket.key)}: ${formatMwh(bucket.mwh)}`)" />
      </div>
    </div>

    <ul class="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
      <li
        v-for="bucket in attribution.buckets"
        :key="bucket.key"
        class="flex items-center gap-1.5"
        :data-test="`ai-factory-attribution-bucket-${bucket.key}`"
      >
        <span
          class="rounded-default inline-block size-2 shrink-0"
          :style="{ background: colour(bucket.key) }"
        />
        <span class="text-text-secondary truncate">{{ label(bucket.key) }}</span>
        <span class="text-text-heading ms-auto tabular-nums">{{
          bucket.measured && bucket.mwh != null
            ? formatMwh(bucket.mwh)
            : t("aiFactory.common.notMeasured")
        }}</span>
      </li>
    </ul>

    <div
      class="border-border-default flex flex-col gap-1 border-t pt-2"
      data-test="ai-factory-checks"
    >
      <div class="text-text-heading text-xs font-semibold">
        {{ t("aiFactory.overview.attribution.checks") }}
      </div>
      <div
        v-for="check in checks"
        :key="check.key"
        class="flex items-center gap-2 text-xs"
        :data-test="`ai-factory-check-${check.key}`"
      >
        <OTag :variant="TONE_VARIANT[check.tone]" size="sm">{{
          t(`aiFactory.overview.attribution.${check.tone}`)
        }}</OTag>
        <span class="text-text-secondary">{{ check.label }}</span>
        <span class="text-text-heading ms-auto tabular-nums">{{ formatPct(check.pct) }}</span>
      </div>
      <div
        v-if="failingRacks.length"
        class="text-status-negative text-xs"
        data-test="ai-factory-check-failing-racks"
      >
        {{
          t("aiFactory.overview.attribution.failingRacks", { racks: raw(failingRacks.join(", ")) })
        }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";

import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { AttributionBody, AttributionKey } from "@/services/ai_factory";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  checkTone,
  formatMwh,
  formatPct,
  shareOf,
  STATE_COLOR_TOKEN,
  type CheckTone,
} from "@/utils/aiFactory/format";

const props = defineProps<{ attribution: AttributionBody }>();

const { t } = useI18nTyped();

const TONE_VARIANT = { pass: "success-soft", fail: "error-soft", unknown: "default-soft" } as const;

const GPU_COLOUR: Partial<Record<AttributionKey, string>> = {
  gpu_productive: `var(${STATE_COLOR_TOKEN.productive})`,
  gpu_throttled: `var(${STATE_COLOR_TOKEN.throttled})`,
  gpu_idle: `var(${STATE_COLOR_TOKEN.idle})`,
  gpu_fault: `var(${STATE_COLOR_TOKEN.fault})`,
};

const FACILITY_COLOUR: Partial<Record<AttributionKey, string>> = {
  cooling: "var(--color-chart-series-5)",
  other_facility: "var(--color-chart-series-4)",
  non_gpu_it: "var(--color-chart-series-9)",
};

const colour = (key: AttributionKey) =>
  GPU_COLOUR[key] ?? FACILITY_COLOUR[key] ?? "var(--color-border-strong)";
const label = (key: AttributionKey) => t(`aiFactory.overview.attribution.buckets.${key}`);

const measured = computed(() =>
  props.attribution.buckets.filter((b) => b.measured && b.mwh != null && b.mwh > 0),
);
const total = computed(() => measured.value.reduce((sum, b) => sum + (b.mwh ?? 0), 0));

const checks = computed<{ key: string; label: string; pct: number | null; tone: CheckTone }[]>(
  () => {
    const c = props.attribution.checks;
    return [
      {
        key: "gpu_le_it",
        label: t("aiFactory.overview.attribution.checkGpuLeIt"),
        pct: c?.gpu_le_it?.pass_pct ?? null,
      },
      {
        key: "it_le_site",
        label: t("aiFactory.overview.attribution.checkItLeSite"),
        pct: c?.it_le_site?.pass_pct ?? null,
      },
      {
        key: "meter_coverage",
        label: t("aiFactory.overview.attribution.checkCoverage"),
        pct: c?.meter_coverage_pct ?? null,
      },
    ].map((check) => ({ ...check, tone: checkTone(check.pct) }));
  },
);

const failingRacks = computed(() => props.attribution.checks?.gpu_le_it?.failing_racks ?? []);
</script>
