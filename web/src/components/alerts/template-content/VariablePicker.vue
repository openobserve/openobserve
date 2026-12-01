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
  <div
    ref="rootRef"
    class="flex w-96 max-w-[90vw] flex-col gap-2"
    data-test="variable-picker"
    @keydown="onKeydown"
  >
    <OInput
      v-model="query"
      :placeholder="t('alert_templates.searchVariables')"
      :aria-label="t('alert_templates.searchVariables')"
      data-test="variable-picker-search"
    />
    <div class="max-h-80 overflow-auto" role="listbox" data-test="variable-picker-list">
      <template v-for="group in filteredGroups" :key="group.name">
        <div
          class="text-text-secondary px-2 pt-2 pb-1 text-xs font-semibold"
          :data-test="`variable-picker-group-${group.name}`"
        >
          {{
            t("alert_templates.variableGroupCount", {
              group: group.label,
              count: group.names.length,
            })
          }}
        </div>
        <div
          v-for="name in group.names"
          :key="`${group.name}-${name}`"
          :ref="(el) => setOptionRef(optionIndex(group.name, name), el)"
          role="option"
          :aria-selected="optionIndex(group.name, name) === activeIndex"
          class="rounded-default flex cursor-pointer items-baseline gap-2 px-2 py-1 text-sm"
          :class="optionIndex(group.name, name) === activeIndex ? 'bg-surface-hover' : ''"
          :data-test="`variable-picker-option-${name}`"
          @mousedown.prevent
          @mousemove="activeIndex = optionIndex(group.name, name)"
          @click="emit('insert', name)"
        >
          <span class="shrink-0 font-mono">{{ raw(tokenOf(name)) }}</span>
          <span
            v-if="samples"
            class="min-w-0 flex-1 truncate text-end text-xs"
            :class="sampleOf(name) ? 'text-text-secondary' : 'text-text-tertiary italic'"
            :data-test="`variable-picker-sample-${name}`"
            >{{
              sampleOf(name)
                ? raw(sampleOf(name))
                : t("alert_templates.emptyForKind", { kind: t(kindLabelKey(kind)) })
            }}</span
          >
        </div>
      </template>
      <div
        v-if="!options.length"
        class="text-text-secondary px-2 py-3 text-sm"
        data-test="variable-picker-no-match"
      >
        {{ t("alert_templates.noVariablesMatch") }}
      </div>
    </div>
  </div>
</template>

<script lang="ts" setup>
import { computed, nextTick, onMounted, ref, watch, type ComponentPublicInstance } from "vue";
import { useI18nTyped, raw } from "@/types/i18n";
import OInput from "@/lib/forms/Input/OInput.vue";
import {
  kindLabelKey,
  type NotificationKind,
  type VariableGroup,
} from "@/utils/alerts/notificationKinds";
import { variableGroupLabel, variableOptions } from "./variableOptions";

const props = withDefaults(
  defineProps<{
    groups: VariableGroup[];
    /** Each variable's sample for `kind`; null hides the sample column. */
    samples?: Record<string, string> | null;
    kind?: NotificationKind;
  }>(),
  { samples: null, kind: "alert" },
);

const emit = defineEmits<{
  (e: "insert", name: string): void;
  (e: "close"): void;
}>();

const { t } = useI18nTyped();
const rootRef = ref<HTMLElement | null>(null);
const query = ref("");
const activeIndex = ref(0);
const optionRefs: (Element | null)[] = [];

const options = computed(() => variableOptions(props.groups, query.value));
const filteredGroups = computed(() => {
  const out: { name: string; label: string; names: string[] }[] = [];
  for (const option of options.value) {
    let group = out.find((g) => g.name === option.group);
    if (!group) {
      group = { name: option.group, label: String(variableGroupLabel(option.group, t)), names: [] };
      out.push(group);
    }
    group.names.push(option.name);
  }
  return out;
});
const optionIndex = (group: string, name: string) =>
  options.value.findIndex((o) => o.group === group && o.name === name);
const setOptionRef = (index: number, el: Element | ComponentPublicInstance | null) => {
  optionRefs[index] = el instanceof Element ? el : null;
};
const tokenOf = (name: string) => `{${name}}`;
const sampleOf = (name: string) => props.samples?.[name]?.trim() ?? "";

watch(query, () => {
  activeIndex.value = 0;
});

const move = (step: number) => {
  const count = options.value.length;
  if (!count) return;
  activeIndex.value = (activeIndex.value + step + count) % count;
  optionRefs[activeIndex.value]?.scrollIntoView?.({ block: "nearest" });
};

const onKeydown = (event: KeyboardEvent) => {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    move(event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "Enter" || event.key === "Tab") {
    const option = options.value[activeIndex.value];
    if (!option) return;
    event.preventDefault();
    emit("insert", option.name);
  } else if (event.key === "Escape") {
    event.preventDefault();
    emit("close");
  }
};

onMounted(async () => {
  await nextTick();
  rootRef.value?.querySelector("input")?.focus();
});
</script>
