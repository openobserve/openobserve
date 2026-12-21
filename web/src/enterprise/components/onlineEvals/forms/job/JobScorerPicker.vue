<template>
  <div class="mb-4">
    <OSelect
      :model-value="modelValue"
      :label="t('onlineEvals.job.scorerPicker.title')"
      :options="options"
      multiple
      searchable
      :placeholder="t('onlineEvals.job.scorerPicker.placeholder')"
      :search-placeholder="t('onlineEvals.job.scorerPicker.searchPlaceholder')"
      size="md"
      :disabled="!scorers.length"
      data-test="job-form-scorer-select"
      @update:model-value="onChange"
    >
      <template #tooltip>
        <OTooltip
          :content="t(`onlineEvals.job.scorerPicker.hint.${targetScope}`)"
          max-width="20rem"
        />
      </template>
    </OSelect>
    <OEmptyState
      v-if="!scorers.length"
      size="slim"
      hide-action
      class="mt-2"
      :title="t('onlineEvals.job.scorerPicker.empty')"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import type { EvalTargetScope, Scorer } from "@/services/online-evals.service";
import { entityId, scorerTypeOf } from "../../utils/evalEntity";

const props = defineProps<{
  targetScope: EvalTargetScope;
  scorers: Scorer[];
  modelValue: string[];
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: string[]): void;
}>();

const { t } = useI18nTyped();

const options = computed(() =>
  props.scorers.map((scorer) => {
    const referenceBased = scorer.referenceBased ?? scorer.reference_based ?? false;
    return {
      label: raw(scorer.name),
      value: entityId(scorer),
      badge: `${scorerTypeOf(scorer).replace("_", " ")} · v${scorer.version}${referenceBased ? " · experiment only" : ""}`,
      disabled: referenceBased,
    };
  }),
);

function onChange(value: unknown) {
  if (Array.isArray(value)) {
    emit(
      "update:modelValue",
      value.map((v) => String(v)),
    );
  }
}
</script>
