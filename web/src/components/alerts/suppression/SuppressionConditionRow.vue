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

<!-- One "Suppress When" condition: catalog function, its arguments, Not, remove. -->
<template>
  <div class="flex flex-col gap-1" :data-test="`alert-suppression-condition-${index}`">
    <div
      class="rounded-default flex flex-wrap items-center gap-2 border p-2"
      :class="messages.length ? 'border-status-error-text' : 'border-border-default'"
    >
      <div class="w-56 shrink-0 max-md:w-full">
        <OSelect
          :model-value="item.fn || null"
          :options="functionOptions"
          :searchable="false"
          :error="!!errors.fn"
          :placeholder="t('alerts.suppressWhen.functionLabel')"
          :aria-label="t('alerts.suppressWhen.functionLabel')"
          :data-test="`alert-suppression-condition-${index}-fn`"
          @update:model-value="onFunction"
        />
      </div>

      <template v-for="arg in fnDef?.args ?? []" :key="arg.name">
        <SuppressionAlertPicker
          v-if="arg.type === 'alert_id'"
          class="min-w-0 flex-1 max-md:w-full"
          :model-value="String(item.args[arg.name] ?? '')"
          :alerts="alerts"
          :self-id="selfId"
          :loading="alertsLoading"
          :problem="!!errors[`args.${arg.name}`] || !!referenceProblem(arg.name)"
          :data-test="`alert-suppression-condition-${index}-${arg.name}`"
          @update:model-value="setArg(arg.name, $event)"
        />
        <OSelect
          v-else-if="arg.type === 'folder_id'"
          class="min-w-0 flex-1 max-md:w-full"
          :model-value="(item.args[arg.name] as string) || null"
          :options="folderOptions"
          searchable
          :error="!!errors[`args.${arg.name}`]"
          :placeholder="t('alerts.suppressWhen.pickFolder')"
          :aria-label="raw(arg.label)"
          :data-test="`alert-suppression-condition-${index}-${arg.name}`"
          @update:model-value="setArg(arg.name, $event ?? '')"
        >
          <template #icon-left><OIcon name="folder" size="sm" /></template>
        </OSelect>
        <OSwitch
          v-else-if="arg.type === 'bool'"
          :model-value="item.args[arg.name] === true"
          :label="raw(arg.label)"
          :data-test="`alert-suppression-condition-${index}-${arg.name}`"
          @update:model-value="setArg(arg.name, $event === true)"
        />
        <OInput
          v-else
          class="min-w-0 flex-1 max-md:w-full"
          :type="arg.type === 'number' ? 'number' : 'text'"
          :model-value="(item.args[arg.name] as string | number | undefined) ?? ''"
          :placeholder="raw(arg.label)"
          :aria-label="raw(arg.label)"
          :error="!!errors[`args.${arg.name}`]"
          :data-test="`alert-suppression-condition-${index}-${arg.name}`"
          @update:model-value="
            setArg(arg.name, arg.type === 'number' && $event !== '' ? Number($event) : $event)
          "
        />
      </template>

      <a
        v-if="openLink"
        :href="openLink.href"
        target="_blank"
        rel="noopener"
        class="text-text-secondary hover:text-link-primary rounded-default flex size-7 shrink-0 items-center justify-center"
        :aria-label="t('alerts.suppressWhen.openReference', { name: openLink.name })"
        :data-test="`alert-suppression-condition-${index}-open`"
      >
        <OIcon name="open-in-new" size="sm" />
      </a>
      <OButton
        variant="outline"
        size="sm"
        :active="item.negate"
        :aria-pressed="item.negate"
        :data-test="`alert-suppression-condition-${index}-not`"
        @click="emit('update:item', { ...item, negate: !item.negate })"
      >
        {{ t("alerts.suppressWhen.not") }}
        <OTooltip :content="t('alerts.suppressWhen.notTooltip')" />
      </OButton>
      <OButton
        variant="ghost-destructive"
        size="icon-sm"
        icon-left="close"
        :aria-label="t('alerts.suppressWhen.removeCondition')"
        :data-test="`alert-suppression-condition-${index}-remove`"
        @click="emit('remove')"
      />
    </div>
    <div
      v-for="(message, i) in messages"
      :key="i"
      class="text-input-error-text flex items-center gap-1 text-xs"
      role="alert"
      :data-test="`alert-suppression-condition-${index}-error`"
    >
      <OIcon name="error-outline" size="xs" class="shrink-0" />
      <span>{{ message }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { SuppressionFunction, SuppressionItem } from "@/ts/interfaces/alert";
import type { SelectModelValue } from "@/lib/forms/Select/OSelect.types";
import SuppressionAlertPicker from "./SuppressionAlertPicker.vue";
import {
  alertReferenceProblem,
  newItem,
  type SuppressionAlertRow,
  type SuppressionFolderRow,
} from "./suppressionEditor";

const props = withDefaults(
  defineProps<{
    item: SuppressionItem;
    index: number;
    functions: readonly SuppressionFunction[];
    alerts: readonly SuppressionAlertRow[];
    alertsLoaded?: boolean;
    alertsLoading?: boolean;
    folders: readonly SuppressionFolderRow[];
    selfId?: string | null;
    /** Schema errors for this row, keyed `fn` or `args.<name>`. */
    errors?: Record<string, I18nText | undefined>;
  }>(),
  { alertsLoaded: false, alertsLoading: false, selfId: null, errors: () => ({}) },
);

const emit = defineEmits<{ "update:item": [item: SuppressionItem]; remove: [] }>();
const { t } = useI18nTyped();

const fnDef = computed(() => props.functions.find((f) => f.name === props.item.fn));

const functionOptions = computed(() =>
  props.functions.map((f) => ({
    label: raw(f.label),
    value: f.name,
    subLabel: f.description ?? undefined,
  })),
);

const folderOptions = computed(() =>
  props.folders.map((f) => ({ label: raw(f.name), value: f.folderId })),
);

const onFunction = (value: SelectModelValue) => {
  if (value === props.item.fn) return;
  const next = newItem(props.functions.find((f) => f.name === value));
  emit("update:item", { ...next, negate: props.item.negate });
};

const setArg = (name: string, value: unknown) =>
  emit("update:item", { ...props.item, args: { ...props.item.args, [name]: value } });

const referenceProblem = (argName: string) =>
  alertReferenceProblem(props.item.args[argName], props.alerts, props.alertsLoaded);

const openLink = computed(() => {
  const arg = fnDef.value?.args.find((a) => a.type === "alert_id");
  if (!arg) return null;
  const row = props.alerts.find((a) => a.alert_id === props.item.args[arg.name]);
  if (!row) return null;
  return {
    name: row.name,
    href: `/web/alerts/detail/${row.alert_id}?folder=${encodeURIComponent(row.folder_id ?? "default")}`,
  };
});

const messages = computed<I18nText[]>(() => {
  const out: I18nText[] = [];
  if (props.errors.fn) out.push(props.errors.fn);
  for (const arg of fnDef.value?.args ?? []) {
    const problem = arg.type === "alert_id" ? referenceProblem(arg.name) : null;
    if (problem === "missing") out.push(t("alerts.suppressWhen.errors.alertMissing"));
    else if (problem === "realtime") {
      const row = props.alerts.find((a) => a.alert_id === props.item.args[arg.name]);
      out.push(t("alerts.suppressWhen.errors.alertRealtime", { name: row?.name ?? "" }));
    } else if (props.errors[`args.${arg.name}`]) out.push(props.errors[`args.${arg.name}`]!);
  }
  return out;
});
</script>
