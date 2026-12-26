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
  <div>
    <ODrawer
      data-test="pattern-details-dialog"
      bleed
      :open="modelValue"
      @update:open="$emit('update:modelValue', $event)"
      :width="90"
      :title="t('search.patternDetailsTitle')"
      :subTitle="
        selectedPattern
          ? t('search.patternXofY', { index: selectedPattern.index + 1, total: totalPatterns })
          : undefined
      "
    >
      <template #header>
        <div class="flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden">
          <!-- Row 1: level badge · title · token & slot OBadges (right of title) -->
          <div class="flex min-w-0 items-center gap-2">
            <span
              v-if="patternLevelInfo"
              class="rounded-default inline-flex shrink-0 items-center px-1.5 py-0.5 text-xs font-semibold tracking-wide text-white uppercase"
              :style="{ backgroundColor: patternLevelInfo.color }"
            >
              {{ patternLevelInfo.level }}
            </span>
            <OTruncatedText
              as="h4"
              class="text-text-heading m-0 text-base leading-tight font-semibold"
            >
              {{ selectedPattern?.pattern?.description || t("search.patternDetailsTitle") }}
            </OTruncatedText>
            <template v-if="selectedPattern">
              <OTag type="countChip" value="neutral" class="shrink-0">
                {{ selectedTemplateTokens.length }}
                {{
                  selectedTemplateTokens.length === 1
                    ? t("logs.patternDetailsDialog.token")
                    : t("logs.patternDetailsDialog.tokens")
                }}
              </OTag>
              <OTag type="countChip" value="neutral" class="shrink-0">
                {{ patternWildcardCount }}
                {{
                  patternWildcardCount === 1
                    ? t("logs.patternDetailsDialog.variableSlot")
                    : t("logs.patternDetailsDialog.variableSlots")
                }}
              </OTag>
            </template>
          </div>
          <!-- Row 2: full-width module path, truncates at edge -->
          <OTruncatedText
            v-if="selectedPattern && patternPathToken"
            as="code"
            :tooltip="false"
            class="text-text-code text-2xs text-text-secondary block w-full font-mono"
            >{{ patternPathToken }}</OTruncatedText
          >
        </div>
      </template>
      <div class="px-5 py-3">
        <template v-if="selectedPattern">
          <!-- Actions (moved here from each row) — highlighted bar with prominent,
             semantically-colored buttons so they're impossible to miss. -->
          <div
            class="rounded-surface bg-surface-subtle border-card-glass-border mb-4 flex items-center gap-2 border border-solid p-2.5"
            data-test="pattern-detail-actions"
          >
            <span class="text-text-secondary me-1 text-xs font-medium tracking-wide uppercase">
              {{ t("logs.patternList.actionsLabel") }}
            </span>
            <OButton
              variant="primary"
              size="xs"
              :disabled="!canFilter"
              focusable-unavailable
              data-test="pattern-detail-include-btn"
              @click="onInclude"
            >
              <template #icon-left><EqualIcon class="size-2.5" /></template>
              {{ t("logs.patternList.includeInQuery") }}
              <OTooltip v-if="!canFilter" :content="filterBlockedTooltip" />
              <template #unavailable-reason>{{ filterBlockedTooltip }}</template>
            </OButton>
            <OButton
              variant="outline-destructive"
              size="xs"
              :disabled="!canFilter"
              focusable-unavailable
              data-test="pattern-detail-exclude-btn"
              @click="onExclude"
            >
              <template #icon-left><NotEqualIcon class="size-2.5" /></template>
              {{ t("logs.patternList.excludeFromQuery") }}
              <OTooltip v-if="!canFilter" :content="filterBlockedTooltip" />
              <template #unavailable-reason>{{ filterBlockedTooltip }}</template>
            </OButton>
            <OTooltip v-if="alertsLocked" :content="alertsLockedReason">
              <span class="inline-flex">
                <OButton
                  variant="warning"
                  size="xs"
                  disabled
                  data-test="pattern-detail-create-alert-btn"
                >
                  <template #icon-left>
                    <OIcon
                      name="lock"
                      class="lock-chip"
                      size="sm"
                      data-test="pattern-detail-create-alert-lock"
                    />
                  </template>
                  {{ t("logs.patternList.createAlertAction") }}
                </OButton>
              </span>
            </OTooltip>
            <OButton
              v-else
              variant="warning"
              size="xs"
              icon-left="notifications"
              :disabled="!canFilter"
              focusable-unavailable
              data-test="pattern-detail-create-alert-btn"
              @click="onCreateAlert"
            >
              {{ t("logs.patternList.createAlertAction") }}
              <OTooltip v-if="!canFilter" :content="filterBlockedTooltip" />
              <template #unavailable-reason>{{ filterBlockedTooltip }}</template>
            </OButton>
          </div>

          <!-- Statistics -->
          <div class="mb-4">
            <div class="mb-1.5 text-sm font-medium">
              {{ t("search.patternStatistics") }}
            </div>
            <div class="flex gap-3">
              <div class="w-1/2">
                <OCard class="bg-card-glass-solid border-card-glass-border border border-solid">
                  <OCardSection class="p-1.5">
                    <div class="text-xs" :class="'text-text-secondary'">
                      {{ t("search.patternOccurrences") }}
                    </div>
                    <div
                      class="text-primary mt-1 text-2xl font-bold font-semibold"
                      :title="
                        volumeCount !== null
                          ? t('logs.patternList.exactCountTooltip', {
                              count: volumeCount.toLocaleString(),
                            })
                          : undefined
                      "
                      data-test="pattern-detail-occurrences"
                    >
                      <span
                        v-if="volumeUnavailableTitle"
                        class="cursor-help underline decoration-dotted underline-offset-4"
                      >
                        {{ occurrencesLabel }}
                        <OTooltip :content="volumeUnavailableTitle" max-width="22rem" />
                      </span>
                      <template v-else>{{ occurrencesLabel }}</template>
                    </div>
                  </OCardSection>
                </OCard>
              </div>
              <div class="w-1/2">
                <OCard class="bg-card-glass-solid border-card-glass-border border border-solid">
                  <OCardSection class="p-1.5">
                    <div class="text-xs" :class="'text-text-secondary'">
                      {{ t("search.patternPercentage") }}
                    </div>
                    <div class="text-primary mt-1 text-2xl font-bold font-semibold">
                      {{ selectedPattern.pattern.percentage.toFixed(2) }}%
                    </div>
                  </OCardSection>
                </OCard>
              </div>
            </div>
            <div v-if="selectedPattern.pattern.is_anomaly" class="mt-3">
              <div
                class="rounded-default border-status-error-text bg-surface-base flex items-start gap-3 border border-solid px-3 py-2"
              >
                <OIcon name="warning" size="sm" class="mt-0.5 shrink-0" />
                <div>
                  <div class="text-status-error-text font-bold">
                    {{ t("search.patternAnomalyDetected") }}
                  </div>
                  <div class="text-text-secondary mt-1 text-xs">
                    {{ anomalyExplanationForSelected }}
                  </div>
                  <div
                    v-if="
                      selectedPattern.pattern.z_score !== undefined &&
                      selectedPattern.pattern.z_score < -1.5 &&
                      selectedPattern.pattern.avg_frequency
                    "
                    class="mt-1 text-xs"
                    :class="'text-text-secondary'"
                  >
                    {{
                      t("search.patternZScore", {
                        zScore: selectedPattern.pattern.z_score.toFixed(2),
                        avgFrequency: Math.round(
                          selectedPattern.pattern.avg_frequency,
                        ).toLocaleString(),
                      })
                    }}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- Variables Summary -->
          <div class="mb-4">
            <div class="mb-1.5 text-sm font-medium">
              {{ t("search.patternVariablesHeader") }}
            </div>
            <div
              class="rounded-default border-s-accent bg-surface-subtle border-s-4 border-solid px-2.5 py-1.5"
            >
              {{
                variableCount > 0
                  ? t("search.patternVariablesDetected", { count: variableCount })
                  : t("search.patternNoVariablesDetected")
              }}
            </div>
            <div
              v-if="variableSlots.length"
              data-test="pattern-details-variables"
              class="mt-1.5 flex flex-col gap-1"
            >
              <div
                v-for="slot in variableSlots"
                :key="slot.position"
                class="flex flex-wrap items-baseline gap-1.5 text-xs"
              >
                <span class="rounded-default bg-pattern-var-bg text-pattern-var-text px-1">
                  {{ slot.label }}
                </span>
                <span class="text-text-secondary font-mono break-all">
                  {{ slot.values.join(", ") }}
                </span>
              </div>
            </div>
          </div>

          <!-- Pattern Template -->
          <div class="mb-4">
            <div class="mb-1.5 text-sm font-medium">
              {{ t("search.patternTemplate") }}
            </div>
            <div
              class="text-compact rounded-default border-s-accent bg-surface-subtle border-s-4 border-solid px-2.5 py-1.5 font-mono leading-[1.6] break-all whitespace-pre-wrap"
            >
              <template v-for="(tok, i) in selectedTemplateTokens" :key="i">
                <span v-if="tok.kind === 'text'">{{ tok.value }}</span>
                <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- focus opens the same values popover as hover; there is nothing to press -->
                <span
                  v-else
                  tabindex="0"
                  data-test="pattern-details-wildcard"
                  class="rounded-default focus-visible:ring-accent bg-pattern-var-bg text-pattern-var-text px-0.5 focus-visible:ring-2 focus-visible:outline-none"
                  @mouseenter="onMouseEnter(tok.value, tok.sampleValues, $event)"
                  @mouseleave="onMouseLeave"
                  @focus="onMouseEnter(tok.value, tok.sampleValues, $event)"
                  @blur="onMouseLeave"
                  >{{ tok.mask ?? wildcardLabel(tok.value, tok.sampleValues) }}</span
                >
              </template>
            </div>
          </div>

          <!-- Variables -->
          <div
            v-if="selectedPattern.pattern.variables && selectedPattern.pattern.variables.length > 0"
            class="mb-4"
          >
            <div class="mb-1.5 text-sm font-medium">
              {{
                t("search.patternVariablesWithCount", {
                  count: selectedPattern.pattern.variables.length,
                })
              }}
            </div>
            <OTable
              :data="selectedPattern.pattern.variables"
              :columns="variableColumns"
              row-key="index"
              pagination="none"
              :show-global-filter="false"
              :default-columns="false"
              :max-height="undefined"
              class="border-card-glass-border w-full border border-solid"
            >
              <template #cell-name="{ row }">
                <span class="text-primary text-left font-bold">
                  {{ raw(row.name || "var_" + row.index) }}
                </span>
              </template>

              <template #cell-type="{ row }">
                <div class="text-left">
                  <OTag
                    type="fieldType"
                    :value="row.var_type"
                    :label="row.var_type || t('logs.patternDetailsDialog.unknown')"
                  />
                </div>
              </template>
            </OTable>
          </div>

          <!-- Example Logs -->
          <div
            v-if="selectedPattern.pattern.examples && selectedPattern.pattern.examples.length > 0"
            class="mb-4"
          >
            <div class="mb-1.5 text-sm font-medium">
              {{
                t("search.patternExampleLogsWithCount", {
                  count: selectedPattern.pattern.examples.length,
                })
              }}
            </div>
            <div
              v-for="(example, exIdx) in selectedPattern.pattern.examples"
              :key="exIdx"
              class="rounded-default bg-surface-panel border-s-border-default mb-1.5 border-s-[0.1875rem] border-solid px-2.5 py-1.5 font-mono text-xs leading-[1.6] break-all whitespace-pre-wrap"
            >
              <LogsHighLighting
                :data="example.log_message"
                :show-braces="false"
                :show-quotes="false"
                :query-string="''"
                :simple-mode="false"
              />
            </div>
          </div>
        </template>
      </div>

      <!-- Footer Navigation -->
      <template #footer>
        <div class="flex flex-nowrap items-center justify-between">
          <div class="col-auto">
            <OButton
              variant="outline"
              size="sm"
              data-test="pattern-detail-previous-btn"
              :disabled="selectedPattern?.index === 0"
              @click="$emit('navigate', false, true)"
              icon-left="chevron-left"
            >
              {{ t("search.patternNavPrevious") }}
            </OButton>
          </div>
          <div class="col-auto text-center">
            <span class="text-text-secondary text-xs">
              {{
                t("search.patternXofYShort", {
                  index: (selectedPattern?.index ?? 0) + 1,
                  total: totalPatterns,
                })
              }}
            </span>
          </div>
          <div class="col-auto">
            <OButton
              variant="outline"
              size="sm"
              data-test="pattern-detail-next-btn"
              :disabled="(selectedPattern?.index ?? 0) >= totalPatterns - 1"
              @click="$emit('navigate', true, false)"
              icon-right="chevron-right"
            >
              {{ t("search.patternNavNext") }}
            </OButton>
          </div>
        </div>
      </template>
    </ODrawer>

    <WildcardValuePopover
      :visible="!!hoveredToken"
      :token="hoveredToken?.token ?? ''"
      :displayValues="hoveredToken?.displayValues ?? []"
      :anchorEl="hoveredToken?.anchorEl ?? null"
      @popoverEnter="onPopoverEnter"
      @popoverLeave="onPopoverLeave"
      @filter-value="(value, action) => $emit('filter-value', value, action)"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, inject, watch } from "vue";
import useTheme from "@/composables/useTheme";
import LogsHighLighting from "@/components/logs/LogsHighLighting.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useLicenseLock } from "@/composables/useFeatureLock";
import EqualIcon from "@/components/icons/EqualIcon.vue";
import NotEqualIcon from "@/components/icons/NotEqualIcon.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { COL } from "@/lib/core/Table/OTable.types";
import {
  tokenizeTemplate,
  wildcardLabel,
  anomalyExplanation,
} from "@/composables/useLogs/useTemplateTokenizer";
import WildcardValuePopover from "./WildcardValuePopover.vue";
import useWildcardHover from "./useWildcardHover";
import analytics from "@/services/product_analytics";
import { extractStatusFromTemplate } from "@/utils/logs/statusParser";
import { compactCount, FILTER_BLOCKED_MESSAGE } from "./patternUtils";
import { PATTERN_VOLUME_CACHE, volumeIssueKey, type PatternVolumeCache } from "./usePatternVolume";

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    selectedPattern: { pattern: any; index: number } | null;
    totalPatterns: number;
    filterBlockedReason?: "none" | "shared" | null;
  }>(),
  { filterBlockedReason: null },
);

const canFilter = computed(() => !props.filterBlockedReason);
const filterBlockedTooltip = computed(() =>
  t(FILTER_BLOCKED_MESSAGE[props.filterBlockedReason ?? "none"]),
);

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "navigate", next: boolean, prev: boolean): void;
  (e: "filter-value", value: string, action: "include" | "exclude"): void;
  (e: "add-to-search", pattern: any, action: "include" | "exclude"): void;
  (e: "create-alert", pattern: any): void;
}>();

const { t } = useI18nTyped();
const { locked: alertsLocked, lockedReason: alertsLockedReason } = useLicenseLock("alerts");

// Window-wide occurrences for the selected pattern, read from the SAME cache the
// rows use. Opening a row is therefore a cache hit and shows its real count
// immediately — previously this panel ran its own query and displayed the
// extraction-sample figure (a few hundred) until that resolved, so the number
// visibly jumped. Paging to a pattern that was never on screen still has to
// fetch, and shows a placeholder rather than a number we know to be wrong.
const volumeCache = inject<PatternVolumeCache | null>(PATTERN_VOLUME_CACHE, null);

const volumeEntry = computed(() =>
  props.selectedPattern?.pattern ? volumeCache?.get(props.selectedPattern.pattern) : undefined,
);
const volumeCount = computed<number | null>(() => volumeEntry.value?.total ?? null);

// Pull in anything not already cached (Next/Prev past the rendered rows).
watch(
  () => props.selectedPattern?.pattern,
  (pattern) => {
    if (pattern && !volumeEntry.value) volumeCache?.request(pattern);
  },
  { immediate: true },
);

const volumeUnavailableTitle = computed(() => {
  const issue = volumeIssueKey(volumeEntry.value);
  return issue ? t(issue) : undefined;
});

const occurrencesLabel = computed(() => {
  if (volumeCount.value !== null) return `~${compactCount(volumeCount.value)}`;
  return volumeUnavailableTitle.value ? "—" : "…";
});

// Row-level actions now live in this side panel. Each fires the action and
// closes the drawer (include/exclude switch to the logs view; create-alert
// navigates to the alert form).
const onInclude = () => {
  if (!props.selectedPattern) return;
  emit("add-to-search", props.selectedPattern.pattern, "include");
  emit("update:modelValue", false);
};
const onExclude = () => {
  if (!props.selectedPattern) return;
  emit("add-to-search", props.selectedPattern.pattern, "exclude");
  emit("update:modelValue", false);
};
const onCreateAlert = () => {
  if (!props.selectedPattern || alertsLocked.value || !canFilter.value) return;
  analytics.track("log_patterns_alert_started");
  emit("create-alert", props.selectedPattern.pattern);
  emit("update:modelValue", false);
};
const { isDark } = useTheme();

const { hoveredToken, onMouseEnter, onMouseLeave, onPopoverEnter, onPopoverLeave } =
  useWildcardHover();

const selectedTemplateTokens = computed(() =>
  tokenizeTemplate(
    props.selectedPattern?.pattern?.template ?? "",
    props.selectedPattern?.pattern?.wildcard_values ?? [],
  ),
);

const patternLevelInfo = computed(() => {
  const template = props.selectedPattern?.pattern?.template ?? "";
  if (!template) return null;
  const info = extractStatusFromTemplate(template, isDark.value);
  return info.level !== "info" || /\b(info|information)\b/i.test(template) ? info : null;
});

const patternPathToken = computed(() => {
  const tokens = selectedTemplateTokens.value;
  const first = tokens.find((t) => t.kind === "text" && t.value.trim());
  return first?.value?.trim() ?? "";
});

const variableSlots = computed(() =>
  selectedTemplateTokens.value.flatMap((tok) =>
    tok.kind === "text"
      ? []
      : [
          {
            position: tok.position,
            label: tok.mask ?? wildcardLabel(tok.value, tok.sampleValues),
            values: tok.sampleValues
              .slice(0, 5)
              .map((v: any) => (typeof v === "string" ? v : String(v?.value ?? v))),
          },
        ],
  ),
);

// Slots come from the template; the older per-example `variables` map is only a fallback.
const variableCount = computed(
  () =>
    variableSlots.value.length ||
    Object.keys(props.selectedPattern?.pattern?.examples?.[0]?.variables ?? {}).length,
);

const patternWildcardCount = computed(
  () => selectedTemplateTokens.value.filter((t) => t.kind !== "text").length,
);

const anomalyExplanationForSelected = computed(() =>
  anomalyExplanation(props.selectedPattern?.pattern ?? {}, t),
);

const variableColumns = computed<OTableColumnDef[]>(() => [
  {
    id: "name",
    header: t("search.patternVariableNameColumn"),
    accessorKey: "name",
    size: COL.name,
    meta: { align: "left", autoWidth: true },
  },
  {
    id: "type",
    header: t("search.patternVariableTypeColumn"),
    accessorKey: "var_type",
    size: COL.type,
    meta: { align: "left" },
  },
]);
</script>
