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
  <span
    class="inline-flex max-w-full items-center gap-1 text-xs font-medium"
    :class="isMultiple ? 'text-status-error-text' : 'text-status-warning-text'"
    data-test="discovery-quality-cell"
  >
    <OIcon :name="isMultiple ? 'report-problem' : 'warning-amber'" size="sm" class="shrink-0" />
    <OPopover
      v-if="issues.length"
      :aria-label="t('aiObservability.discovery.quality.failingScores')"
    >
      <template #trigger>
        <OButton
          variant="ghost-neutral"
          size="xs"
          icon-right="expand-more"
          class="min-w-0"
          :aria-label="
            t('aiObservability.discovery.quality.showIssueDetails', {
              summary: raw(issueSummary.label + issueSummary.remainder),
            })
          "
          data-test="discovery-quality-details-trigger"
          @click.stop
        >
          <span class="flex min-w-0 items-baseline">
            <OTruncatedText :tooltip="false">{{ issueSummary.label }}</OTruncatedText>
            <span v-if="issueSummary.remainder" class="shrink-0 whitespace-pre">
              {{ issueSummary.remainder }}
            </span>
          </span>
        </OButton>
      </template>
      <ul
        class="text-text-body max-h-[min(50vh,var(--reka-popper-available-height,50vh))] w-96 max-w-[calc(100vw-1.5rem)] space-y-1 overflow-y-auto p-3 text-sm wrap-anywhere"
        tabindex="0"
      >
        <li v-for="issue in issues" :key="issue.scoreConfigId">
          {{ formatDiscoveryIssue(issue, t) }}
        </li>
      </ul>
    </OPopover>
    <template v-else>
      {{
        isMultiple
          ? t("aiObservability.discovery.quality.multiple")
          : t("aiObservability.discovery.quality.issue")
      }}
      <span v-if="issueCount > 1" class="text-text-secondary text-2xs tabular-nums">
        {{ t("aiObservability.discovery.quality.issueCount", { count: issueCount }) }}
      </span>
    </template>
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
    return t("aiObservability.discovery.quality.numericIssue", {
      name,
      value: raw(
        typeof issue.value === "number"
          ? formatFailingScore(issue.value, healthy)
          : String(issue.value),
      ),
      operator: raw(healthy.direction === "gte" ? "≥" : "≤"),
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
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import type { DiscoveryQuality } from "@/services/llm-discovery.service";

defineOptions({ name: "DiscoveryQualityCell" });

const props = withDefaults(
  defineProps<{ quality: DiscoveryQuality; issueCount?: number; issues?: LlmDiscoveryIssue[] }>(),
  { issueCount: 1, issues: () => [] },
);

const { t, locale } = useI18nTyped();

const isMultiple = computed(() => props.quality === "multiple");
const listFormatter = computed(() => new Intl.ListFormat(locale.value, { type: "conjunction" }));
const issueSummary = computed(() => {
  const [first, second] = props.issues;
  if (!second) return { label: formatDiscoveryIssue(first, t), remainder: "" };
  const names = [first.scoreConfigName, second.scoreConfigName];
  const count = props.issues.length - 2;
  if (!count) return { label: raw(listFormatter.value.format(names)), remainder: "" };

  names.push(t("aiObservability.discovery.quality.moreIssues", { count }, count));
  let label = "";
  let remainder = "";
  let namesSeen = 0;
  for (const part of listFormatter.value.formatToParts(names)) {
    if (namesSeen < 2) label += part.value;
    else remainder += part.value;
    if (part.type === "element") namesSeen++;
  }
  return { label: raw(label), remainder: raw(remainder) };
});
</script>
