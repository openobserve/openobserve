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
  <div class="flex flex-col gap-2" data-test="telemetry-advisor-condition">
    <div
      v-for="(term, index) in terms"
      :key="index"
      class="flex items-start gap-2 max-md:flex-wrap"
      :data-test="`telemetry-advisor-condition-term-${index}`"
    >
      <OText variant="meta" class="h-8.5 w-10 shrink-0 content-center text-right">{{
        index === 0 ? t("telemetryAdvisor.rule.where") : t("telemetryAdvisor.rule.and")
      }}</OText>
      <div class="w-40 shrink-0 max-md:min-w-0 max-md:flex-1">
        <OSelect
          :model-value="term.column"
          :options="fieldOptions"
          searchable
          creatable
          size="sm"
          :placeholder="t('telemetryAdvisor.rule.field')"
          :data-test="`telemetry-advisor-condition-field-${index}`"
          @update:model-value="update(index, { column: String($event ?? '') })"
        />
      </div>
      <div class="w-36 shrink-0 max-md:min-w-0 max-md:flex-1">
        <OSelect
          :model-value="term.operator"
          :options="operatorOptions"
          size="sm"
          :data-test="`telemetry-advisor-condition-operator-${index}`"
          @update:model-value="update(index, { operator: $event as RuleOperator })"
        />
      </div>
      <div class="min-w-0 flex-1 max-md:basis-[calc(100%-2.75rem)]">
        <OInput
          v-if="takesValue(term.operator)"
          :model-value="term.value"
          size="sm"
          :placeholder="
            term.operator === 'in' || term.operator === 'not_in'
              ? t('telemetryAdvisor.rule.listValue')
              : t('telemetryAdvisor.rule.value')
          "
          :error="!!errors?.[index]"
          :error-message="errors?.[index]"
          :data-test="`telemetry-advisor-condition-value-${index}`"
          @update:model-value="update(index, { value: String($event ?? ''), visited: false })"
          @blur="update(index, { visited: true })"
        />
      </div>
      <div class="flex h-8.5 items-center">
        <OButton
          variant="ghost"
          size="icon-sm"
          icon-left="close"
          :disabled="terms.length === 1"
          :aria-label="t('telemetryAdvisor.rule.removeCondition')"
          :data-test="`telemetry-advisor-condition-remove-${index}`"
          @click="remove(index)"
        >
          <OTooltip side="left" :content="t('telemetryAdvisor.rule.removeCondition')" />
        </OButton>
      </div>
    </div>
    <div class="flex items-center gap-2 ps-12">
      <OButton
        variant="outline"
        size="sm"
        icon-left="add"
        :disabled="terms.length >= MAX_TERMS"
        data-test="telemetry-advisor-condition-add"
        @click="add"
      >
        {{ t("telemetryAdvisor.rule.addCondition") }}
      </OButton>
      <div class="ms-auto flex items-center gap-2">
        <slot name="actions" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  RULE_OPERATORS,
  isWordOperator,
  takesValue,
  type EditableTerm,
  type RuleOperator,
} from "./advisorRule";

/** The server joins at most this many terms. */
const MAX_TERMS = 10;

const props = defineProps<{
  fields: string[];
  /** The message under each term's value box, by term index. */
  errors?: (I18nText | undefined)[];
}>();
const terms = defineModel<EditableTerm[]>({ required: true });

const { t } = useI18nTyped();

const fieldOptions = computed(() => props.fields.map((f) => ({ label: raw(f), value: f })));
const operatorOptions = computed(() =>
  RULE_OPERATORS.map((op) => ({
    value: op,
    label: isWordOperator(op) ? t(`telemetryAdvisor.rule.operators.${op}`) : raw(op),
  })),
);

const update = (index: number, change: Partial<EditableTerm>) => {
  terms.value = terms.value.map((term, i) => (i === index ? { ...term, ...change } : term));
};
const add = () => {
  terms.value = [...terms.value, { column: "", operator: "=", value: "" }];
};
const remove = (index: number) => {
  terms.value = terms.value.filter((_, i) => i !== index);
};
</script>
