<template>
  <aside
    class="border-border-default max-[68.75rem]:border-border-default p-page-edge @max-4xl/page:border-border-default min-w-0 flex-[3.5] overflow-auto border-s max-[68.75rem]:border-s-0 max-[68.75rem]:border-t @max-4xl/page:border-s-0 @max-4xl/page:border-t"
  >
    <OFormSection
      class="mb-3"
      :title="t(`onlineEvals.job.preview.scopes.${targetScope}.title`)"
      data-test="job-preview-matched-targets"
    >
      <div v-if="!stream || !filterReady" class="text-text-secondary text-2xl font-bold">—</div>
      <div v-else-if="matchedLoading" class="text-text-secondary m-0 text-xs leading-normal">
        {{ t(`onlineEvals.job.preview.scopes.${targetScope}.matchedLoading`) }}
      </div>
      <div v-else-if="noSessionColumn" class="text-text-secondary m-0 text-xs leading-normal">
        {{ t("onlineEvals.job.preview.noSessionColumn") }}
      </div>
      <div v-else-if="matchedError" class="text-status-error-text m-0 text-xs">
        {{ t("onlineEvals.job.preview.matchedError") }}
      </div>
      <div v-else class="flex items-baseline gap-1.5">
        <span class="text-text-heading text-2xl font-bold tabular-nums">{{ formattedCount }}</span>
        <span class="text-text-secondary text-xs">
          {{ t(`onlineEvals.job.preview.scopes.${targetScope}.matchedSuffix`) }}
        </span>
      </div>
      <!-- The Cost section's figure, repeated so it stays in view while editing. -->
      <div
        v-if="stream"
        class="border-dialog-header-border mt-2.5 flex flex-col gap-0.5 border-t pt-2.5"
        data-test="job-preview-daily-cost"
      >
        <span class="text-text-heading text-sm font-semibold tabular-nums">{{
          dailyCostText
        }}</span>
      </div>
    </OFormSection>

    <OFormSection :title="t('onlineEvals.job.preview.summaryTitle')">
      <ODescriptionList dense label-width="narrow">
        <ODescriptionItem :label="t('onlineEvals.job.preview.summaryName')">
          {{ name || t("onlineEvals.job.preview.emptyValue") }}
        </ODescriptionItem>
        <ODescriptionItem :label="t('onlineEvals.job.preview.summaryType')">
          <span class="sc-mono-cell">{{ streamType }}</span>
        </ODescriptionItem>
        <ODescriptionItem :label="t('onlineEvals.job.preview.summaryStatus')">
          <OTag type="jobPreviewState" :value="mode === 'edit' ? 'editing' : 'draft'" />
        </ODescriptionItem>
      </ODescriptionList>
    </OFormSection>
  </aside>
</template>

<script setup lang="ts">
import { computed, toRef } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import type { EvalTargetScope } from "@/services/online-evals.service";
import { useJobMatchedTargets } from "../../composables/useJobMatchedTargets";
import { formatUsd } from "../../utils/evalSpend";

const props = defineProps<{
  name: string;
  streamType: string;
  targetScope: EvalTargetScope;
  mode: "create" | "edit";
  /** Selected input stream — when empty the matched-target card shows a hint. */
  stream: string;
  /** SQL WHERE body from the filter builder ("" for no filter). */
  filterWhere: string;
  /** False while a filter condition is half-filled — pauses the count query. */
  filterReady: boolean;
  /** Field names of the stream's schema (null while loading); session scope needs a session column. */
  streamFields: string[] | null;
  /** Estimated judge spend a day; null when it cannot be estimated. */
  dailyCost?: number | null;
  costLoading?: boolean;
}>();

const { t } = useI18nTyped();

const {
  count: matchedCount,
  isLoading: matchedLoading,
  error: matchedError,
  noSessionColumn,
} = useJobMatchedTargets(
  toRef(props, "stream"),
  toRef(props, "filterWhere"),
  toRef(props, "filterReady"),
  toRef(props, "targetScope"),
  toRef(props, "streamFields"),
);

const dailyCostText = computed(() => {
  if (props.costLoading) return t("evalSpend.preview.estimating");
  return props.dailyCost == null
    ? t("evalSpend.preview.cannot")
    : t("evalSpend.preview.perDay", { amount: formatUsd(props.dailyCost) });
});

const formattedCount = computed(() =>
  matchedCount.value == null ? "—" : matchedCount.value.toLocaleString(),
);
</script>
