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
  <fieldset class="flex flex-col gap-2" :data-test="`${testId}-rows`">
    <legend class="text-text-heading mb-1 text-sm font-medium">
      {{ legend ?? t("aiToolset.headers") }}
    </legend>
    <div
      v-for="(row, i) in rows"
      :key="i"
      class="flex items-start gap-2 max-md:flex-wrap"
      :data-test="`${testId}-${i}-row`"
    >
      <div class="w-48 shrink-0 max-md:w-full">
        <OFormInput
          :name="`mcp.${field}[${i}].key`"
          :label="t(labels.key)"
          :readonly="isLocked(row)"
          :help-text="isLocked(row) ? t('assistant.toolsets.secret.keyLocked') : undefined"
          :data-test="`${testId}-${i}-key`"
        />
      </div>
      <div class="min-w-0 flex-1 max-md:w-full">
        <OFormSecretInput
          :name="`mcp.${field}[${i}].value`"
          :state="row.state"
          :label="t(labels.value)"
          :unchanged-label="t('assistant.toolsets.secret.unchanged')"
          :replace-label="t('assistant.toolsets.secret.replace')"
          :keep-label="t('assistant.toolsets.secret.keep')"
          :will-replace-label="t('assistant.toolsets.secret.willReplace')"
          :show-label="t('assistant.toolsets.secret.show')"
          :hide-label="t('assistant.toolsets.secret.hide')"
          :required="row.state !== 'unchanged' && !!row.key"
          :keepable="keepable"
          :data-test="`${testId}-${i}`"
          @update:state="(state) => setState(i, state)"
        />
      </div>
      <div v-if="pickerShown" class="mt-5 shrink-0 max-md:mt-0">
        <SecretPicker
          consumer-type="ai_toolset"
          :consumer-id="consumerId"
          require-manage
          :data-test="`${testId}-${i}-secret-picker`"
          @pick="(item: SecretPickerItem) => pickIntoHeader(i, item)"
        />
      </div>
      <OButton
        variant="ghost"
        size="icon-circle-sm"
        icon-left="delete"
        class="mt-5 max-md:mt-0"
        :aria-label="t(labels.remove, { key: row.key || String(i + 1) })"
        :data-test="`${testId}-${i}-remove`"
        @click="form.removeFieldValue(`mcp.${field}`, i)"
      >
        <OTooltip :content="t(labels.remove, { key: row.key || String(i + 1) })" />
      </OButton>
    </div>
    <div class="flex items-center gap-1 self-start">
      <OButton
        variant="outline"
        size="sm"
        class="max-md:min-h-11"
        :data-test="`${testId}-add`"
        @click="form.pushFieldValue(`mcp.${field}`, { key: '', value: '', state: 'new' })"
        >{{ addLabel ?? t("aiToolset.addHeader") }}</OButton
      >
      <OButton
        v-if="help"
        variant="ghost"
        size="icon-circle-sm"
        icon-left="help-outline"
        :aria-label="help"
        :data-test="`${testId}-help`"
      >
        <OTooltip :content="help" max-width="20rem" />
      </OButton>
    </div>
  </fieldset>
</template>

<script setup lang="ts">
import { computed } from "vue";

import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { FormContextValue } from "@/lib/forms/Form/OForm.types";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormSecretInput from "@/lib/forms/SecretInput/OFormSecretInput.vue";
import type { SecretInputState } from "@/lib/forms/SecretInput/OSecretInput.types";
import { useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import type { SecretPickerItem } from "@/services/secrets";
import SecretPicker from "@/views/Secrets/SecretPicker.vue";
import { refText } from "@/views/Secrets/secretRefs";

import type { SecretRow } from "./AssistantToolsetForm.schema";

const LABELS = {
  header: {
    key: "aiToolset.headerKey",
    value: "aiToolset.headerValue",
    remove: "assistant.toolsets.secret.removeHeader",
  },
  param: {
    key: "aiToolset.extraParamKey",
    value: "aiToolset.extraParamValue",
    remove: "assistant.toolsets.secret.removeExtraParam",
  },
} as const satisfies Record<string, Record<string, I18nKey>>;

const props = withDefaults(
  defineProps<{
    form: FormContextValue;
    rows: SecretRow[];
    /** Which secret list of `mcp` the rows edit: headers, AutoResolve's write headers or OAuth extra params. */
    field?: "headers" | "writeHeaders" | "auth.params";
    legend?: I18nText;
    addLabel?: I18nText;
    /** Shown in a tooltip on a help button next to the add button. */
    help?: I18nText;
    testId?: string;
    /** `false` while the server would refuse a stored value, so Keep current would only restore a refusal. */
    keepable?: boolean;
    pickerShown?: boolean;
    consumerId?: string;
  }>(),
  {
    field: "headers",
    legend: undefined,
    addLabel: undefined,
    help: undefined,
    testId: "ai-toolset-header",
    keepable: true,
    pickerShown: false,
    consumerId: "",
  },
);

const { t } = useI18nTyped();
const labels = computed(() => LABELS[props.field === "auth.params" ? "param" : "header"]);

// A kept secret is restored by key, so renaming one would silently drop it.
function isLocked(row: SecretRow): boolean {
  return row.state === "unchanged" && !!row.stored;
}

function setState(i: number, state: SecretInputState) {
  props.form.setFieldValue(`mcp.${props.field}[${i}].state`, state);
  const stored = props.rows[i]?.stored;
  if (state === "unchanged" && stored)
    props.form.setFieldValue(`mcp.${props.field}[${i}].key`, stored);
}
function pickIntoHeader(i: number, item: SecretPickerItem) {
  const row = props.rows[i];
  if (!row) return;
  const current = row.state === "unchanged" ? "" : (row.value ?? "");
  if (row.state === "unchanged")
    props.form.setFieldValue(`mcp.${props.field}[${i}].state`, "replacing");
  props.form.setFieldValue(
    `mcp.${props.field}[${i}].value`,
    `${current}${refText(item.kind, item.name)}`,
  );
}
</script>
