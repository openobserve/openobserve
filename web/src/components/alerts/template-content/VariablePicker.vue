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
  <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- handles arrow keys and Enter bubbling from the search combobox inside -->
  <div
    ref="rootRef"
    class="flex w-140 max-w-[90vw] flex-col gap-2"
    data-test="variable-picker"
    @keydown="onKeydown"
  >
    <OSearchInput
      v-model="query"
      :placeholder="t('alert_templates.searchVariables')"
      :aria-label="t('alert_templates.searchVariables')"
      :aria-activedescendant="activeId"
      role="combobox"
      aria-controls="variable-picker-list"
      :aria-expanded="true"
      data-test="variable-picker-search"
    />
    <OTabs v-model="activeTab" dense bordered data-test="variable-picker-tabs">
      <OTab
        v-for="tab in tabs"
        :key="tab.name"
        :name="tab.name"
        :data-test="`variable-picker-tab-${tab.name}`"
      >
        <span>{{ tab.label }}</span>
        <span
          v-if="tab.count"
          class="text-text-secondary ms-1"
          :data-test="`variable-picker-tab-${tab.name}-count`"
          >{{ tab.count }}</span
        >
      </OTab>
    </OTabs>
    <div
      id="variable-picker-list"
      class="flex max-h-80 flex-col overflow-auto"
      role="listbox"
      data-test="variable-picker-list"
    >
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
        <OListboxOption
          v-for="name in group.names"
          :id="optionId(group.name, name)"
          :key="`${group.name}-${name}`"
          :ref="(el) => setOptionRef(optionIndex(group.name, name), el)"
          :highlighted="optionIndex(group.name, name) === activeIndex"
          :data-test="`variable-picker-option-${name}`"
          @mousedown.prevent
          @mousemove="activeIndex = optionIndex(group.name, name)"
          @select="emit('insert', name)"
        >
          <span class="font-mono">{{ raw(tokenOf(name)) }}</span>
          <template v-if="tabSamples" #meta>
            <span
              :class="sampleOf(name) ? '' : 'text-text-muted italic'"
              :data-test="`variable-picker-sample-${name}`"
              >{{
                sampleOf(name)
                  ? raw(sampleOf(name))
                  : t("alert_templates.emptyForKind", { kind: t(kindLabelKey(tabKind)) })
              }}</span
            >
          </template>
        </OListboxOption>
      </template>
      <OEmptyState
        v-if="!options.length"
        size="inline"
        :title="t('alert_templates.noVariablesMatch')"
        data-test="variable-picker-no-match"
      />
    </div>
    <div
      v-if="activeTab !== ALL_TAB && tabSamples"
      class="text-text-secondary text-xs"
      data-test="variable-picker-tab-hint"
    >
      {{
        t("alert_templates.pickerTabHint", {
          kind: t(kindLabelKey(tabKind)),
          previewAs: t("alert_templates.previewAs"),
        })
      }}
    </div>
  </div>
</template>

<script lang="ts" setup>
import { computed, nextTick, onMounted, ref, watch, type ComponentPublicInstance } from "vue";
import { useI18nTyped, raw } from "@/types/i18n";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OListboxOption from "@/lib/navigation/Listbox/OListboxOption.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import {
  NOTIFICATION_KINDS,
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
    /** The samples of every kind, keyed by kind, so a kind tab needs no request. */
    samplesByKind?: Record<string, Record<string, string>> | null;
    /** The "Preview as" kind. */
    kind?: NotificationKind;
    /** The tab the picker opens on; defaults to `kind`. */
    initialTab?: NotificationKind | "all";
  }>(),
  { samples: null, samplesByKind: null, kind: "alert", initialTab: undefined },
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

// Browsing only: the tab never changes "Preview as" or the stored kinds.
const ALL_TAB = "all";
const activeTab = ref<string | number>(props.initialTab ?? props.kind);
const ownCount = (name: string) =>
  props.groups.find((g) => g.name === name)?.variables.filter((v) => !v.startsWith("group."))
    .length ?? 0;
const tabs = computed(() => [
  { name: ALL_TAB, label: t("alert_templates.variableTabAll"), count: 0 },
  ...NOTIFICATION_KINDS.map((kind) => ({
    name: kind,
    label: t(kindLabelKey(kind)),
    count: ownCount(kind),
  })),
]);
const tabKind = computed<NotificationKind>(() =>
  activeTab.value === ALL_TAB ? props.kind : (activeTab.value as NotificationKind),
);
// A kind tab lists its own group, then Common.
const tabGroups = computed(() =>
  activeTab.value === ALL_TAB
    ? props.groups
    : [String(activeTab.value), "common"]
        .map((name) => props.groups.find((g) => g.name === name))
        .filter((g): g is VariableGroup => !!g),
);
const tabSamples = computed(() =>
  activeTab.value === ALL_TAB || tabKind.value === props.kind
    ? props.samples
    : (props.samplesByKind?.[tabKind.value] ?? null),
);
const options = computed(() => variableOptions(tabGroups.value, query.value));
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
  const node = el && "$el" in el ? el.$el : el;
  optionRefs[index] = node instanceof Element ? node : null;
};
const optionId = (group: string, name: string) => `variable-picker-${group}-${name}`;
const activeId = computed(() => {
  const option = options.value[activeIndex.value];
  return option ? optionId(option.group, option.name) : undefined;
});
const tokenOf = (name: string) => `{${name}}`;
const sampleOf = (name: string) => tabSamples.value?.[name]?.trim() ?? "";

watch([query, activeTab], () => {
  activeIndex.value = 0;
});

const move = (step: number) => {
  const count = options.value.length;
  if (!count) return;
  activeIndex.value = (activeIndex.value + step + count) % count;
  optionRefs[activeIndex.value]?.scrollIntoView?.({ block: "nearest" });
};

// Keys act on the list only from the search box, so the tab triggers keep their own keys.
const onKeydown = (event: KeyboardEvent) => {
  if (event.key === "Escape") {
    event.preventDefault();
    emit("close");
    return;
  }
  if (!(event.target instanceof HTMLInputElement)) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    move(event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "Enter" || event.key === "Tab") {
    const option = options.value[activeIndex.value];
    if (!option) return;
    event.preventDefault();
    emit("insert", option.name);
  }
};

onMounted(async () => {
  await nextTick();
  rootRef.value?.querySelector("input")?.focus();
});
</script>
