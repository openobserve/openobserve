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
  An ordered list of people, as one control the width of a name.

  A multi-select's chip row grows a row taller with every person, which turns a
  table of layers into a ragged column. Faces plus "Mei, Jae +1" says the same
  thing in one line — the count is what is read at this size, and the whole list
  is one click away in the dropdown.
-->
<template>
  <OSelect
    :model-value="single ? model[0] : model"
    :options="options"
    :multiple="!single"
    searchable
    :placeholder="placeholder"
    :aria-label="ariaLabel"
    :error="error"
    :error-message="errorMessage"
    size="sm"
    :data-test="dataTest"
    @update:model-value="pick"
  >
    <template #trigger>
      <span class="flex min-w-0 items-center gap-2">
        <span v-if="model.length && !single" class="flex items-center" aria-hidden="true">
          <span
            v-for="(email, index) in faces"
            :key="email"
            :class="index ? '-ms-1.5' : ''"
            class="ring-surface-base rounded-full ring-2"
          >
            <OAvatar :value="email" :name="nameOf(email)" size="sm" />
          </span>
        </span>
        <OTruncatedText class="text-sm">{{ summary }}</OTruncatedText>
      </span>
    </template>
  </OSelect>
</template>

<script setup lang="ts">
import { computed } from "vue";

import OAvatar from "@/lib/core/Avatar/OAvatar.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue, SelectOption } from "@/lib/forms/Select/OSelect.types";
import type { I18nText } from "@/types/i18n";
import { raw, useI18nTyped } from "@/types/i18n";
import { useOrgUserNames } from "@/composables/useOrgUserNames";

const props = withDefaults(
  defineProps<{
    options: SelectOption[];
    /** How many names are spelled out before the rest collapse into "+N". */
    named?: number;
    single?: boolean;
    placeholder?: I18nText;
    ariaLabel?: I18nText;
    dataTest?: string;
    error?: boolean;
    errorMessage?: I18nText;
  }>(),
  {
    named: 2,
    placeholder: undefined,
    ariaLabel: undefined,
    dataTest: undefined,
    error: false,
    errorMessage: undefined,
  },
);

const model = defineModel<string[]>({ default: () => [] });

function pick(value: SelectModelValue) {
  model.value = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : typeof value === "string"
      ? [value]
      : [];
}

const { t } = useI18nTyped();

const faces = computed(() => model.value.slice(0, 3));

const { nameOf } = useOrgUserNames();

/// The name a person answers to; the local part of the address when they have none, because nobody scans a domain.
function shortName(email: string): string {
  const name = nameOf(email);
  return name === email ? (email.split("@")[0] ?? email) : name;
}

const summary = computed<I18nText>(() => {
  if (!model.value.length) return props.placeholder ?? t("oncall.presetMembersEmpty");
  if (props.single)
    return (
      props.options.find((option) => option.value === model.value[0])?.label ?? raw(model.value[0])
    );
  const names = model.value.slice(0, props.named).map(shortName).join(", ");
  const extra = model.value.length - props.named;
  return extra > 0 ? t("oncall.presetMembersMore", { names, count: extra }) : raw(names);
});
</script>
