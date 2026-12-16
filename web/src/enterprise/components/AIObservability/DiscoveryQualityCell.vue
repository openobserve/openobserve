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
  <OTooltip v-if="issues.length" side="bottom" hoverable max-width="24rem">
    <span
      class="rounded-default focus-visible:ring-focus-ring-accent inline-flex max-w-full items-center gap-1.5 outline-none focus-visible:ring-2"
      role="img"
      tabindex="0"
      :aria-label="ariaLabel"
      data-test="discovery-quality-cell"
    >
      <OBadge
        size="sm"
        :variant="isMultiple ? 'error-soft' : 'warning-soft'"
        :icon="isMultiple ? 'report-problem' : 'warning-amber'"
      >
        {{ t("aiObservability.discovery.quality.failingCount", { count: failingCount }) }}
      </OBadge>
      <span class="text-text-secondary min-w-0 truncate text-xs">{{ names }}</span>
    </span>
    <template #content>
      <ul class="max-h-[50vh] space-y-1 overflow-y-auto text-xs">
        <li v-for="issue in issues" :key="issue.scoreConfigId">
          {{ formatDiscoveryIssue(issue, t) }}
        </li>
      </ul>
    </template>
  </OTooltip>
  <span
    v-else
    class="inline-flex max-w-full items-center gap-1 text-xs font-medium"
    :class="isMultiple ? 'text-status-error-text' : 'text-status-warning-text'"
    data-test="discovery-quality-cell"
  >
    <OIcon :name="isMultiple ? 'report-problem' : 'warning-amber'" size="sm" class="shrink-0" />
    {{
      isMultiple
        ? t("aiObservability.discovery.quality.multiple")
        : t("aiObservability.discovery.quality.issue")
    }}
    <span v-if="issueCount > 1" class="text-text-secondary text-2xs tabular-nums">
      {{ t("aiObservability.discovery.quality.issueCount", { count: issueCount }) }}
    </span>
  </span>
</template>

<script lang="ts">
import { raw, type TranslateFn } from "@/types/i18n";
import {
  formatExact,
  formatFailingScore,
} from "@/enterprise/components/onlineEvals/utils/qualityFormat";
import type { LlmDiscoveryIssue } from "@/services/llm-discovery.service";

export function formatDiscoveryIssue(issue: LlmDiscoveryIssue, t: TranslateFn) {
  const { healthy } = issue;
  const name = raw(issue.scoreConfigName);
  if (healthy.kind === "numeric") {
    // Direction flips per judge, so the line names it in words, not a ≥/≤ sign.
    const key =
      healthy.direction === "gte"
        ? "aiObservability.discovery.quality.failsAtLeast"
        : "aiObservability.discovery.quality.failsAtMost";
    return t(key, {
      name,
      value: raw(
        typeof issue.value === "number"
          ? formatFailingScore(issue.value, healthy)
          : String(issue.value),
      ),
      threshold: raw(formatExact(healthy.value)),
    });
  }
  const value = raw(String(issue.value));
  const rule =
    healthy.kind === "boolean"
      ? raw(String(healthy.value))
      : healthy.categories.length
        ? raw(healthy.categories.join(", "))
        : t("onlineEvals.quality.noHealthyValue");
  return t("aiObservability.discovery.quality.namedIssue", { name, value, rule });
}
</script>

<script setup lang="ts">
import { computed } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { DiscoveryQuality } from "@/services/llm-discovery.service";

defineOptions({ name: "DiscoveryQualityCell" });

const props = withDefaults(
  defineProps<{ quality: DiscoveryQuality; issueCount?: number; issues?: LlmDiscoveryIssue[] }>(),
  { issueCount: 1, issues: () => [] },
);

const { t } = useI18nTyped();

const isMultiple = computed(() => props.quality === "multiple");
const names = computed(() => props.issues.map((i) => i.scoreConfigName).join(", "));
// Malformed issues are dropped individually, so the list can be shorter than the target's count.
const failingCount = computed(() => Math.max(props.issueCount, props.issues.length));
const ariaLabel = computed(() =>
  t(
    "aiObservability.discovery.quality.failingScoresLabel",
    { count: failingCount.value, names: raw(names.value) },
    failingCount.value,
  ),
);
</script>
