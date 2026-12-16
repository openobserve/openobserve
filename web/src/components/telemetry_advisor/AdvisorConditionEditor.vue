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
      class="flex items-center gap-2 max-md:flex-wrap"
      :data-test="`telemetry-advisor-condition-term-${index}`"
    >
      <OText variant="meta" class="w-10 shrink-0 text-right">{{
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
      <div class="min-w-0 flex-1 max-md:basis-full">
        <OInput
          v-if="takesValue(term.operator)"
          :model-value="term.value"
          size="sm"
          :placeholder="
            term.operator === 'in' || term.operator === 'not_in'
              ? t('telemetryAdvisor.rule.listValue')
              : t('telemetryAdvisor.rule.value')
          "
          :data-test="`telemetry-advisor-condition-value-${index}`"
          @update:model-value="update(index, { value: String($event ?? '') })"
        />
      </div>
      <OButton
        variant="ghost"
        size="icon-sm"
        icon-left="close"
        :disabled="terms.length === 1"
        :aria-label="t('telemetryAdvisor.rule.removeTerm')"
        :data-test="`telemetry-advisor-condition-remove-${index}`"
        @click="remove(index)"
      >
        <OTooltip side="left" :content="t('telemetryAdvisor.rule.removeTerm')" />
      </OButton>
    </div>
    <div class="flex items-center gap-2 ps-12">
      <OButton
        variant="ghost-neutral"
        size="sm"
        icon-left="add"
        :disabled="terms.length >= MAX_TERMS"
        data-test="telemetry-advisor-condition-add"
        @click="add"
      >
        {{ t("telemetryAdvisor.rule.addTerm") }}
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
import { raw, useI18nTyped } from "@/types/i18n";
import { RULE_OPERATORS, takesValue, type EditableTerm, type RuleOperator } from "./advisorRule";

/** The server joins at most this many terms. */
const MAX_TERMS = 10;
type SymbolOperator = "=" | "!=" | ">" | ">=" | "<" | "<=";
type WordOperator = Exclude<RuleOperator, SymbolOperator>;
const SYMBOLS: Partial<Record<RuleOperator, string>> = {
  "=": "=",
  "!=": "!=",
  ">": ">",
  ">=": ">=",
  "<": "<",
  "<=": "<=",
};

const props = defineProps<{ fields: string[] }>();
const terms = defineModel<EditableTerm[]>({ required: true });

const { t } = useI18nTyped();

const fieldOptions = computed(() => props.fields.map((f) => ({ label: raw(f), value: f })));
const operatorOptions = computed(() =>
  RULE_OPERATORS.map((op) => ({
    value: op,
    label: SYMBOLS[op]
      ? raw(SYMBOLS[op])
      : t(`telemetryAdvisor.rule.operators.${op as WordOperator}`),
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
