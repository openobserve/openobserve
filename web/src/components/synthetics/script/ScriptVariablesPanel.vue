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
  The script variables panel: the names a script reads as process.env.NAME.
  A tick adds the name to script.env. Names the source reads come first; a
  name with no variable or secret shows "Not defined" and "Add variable".
-->
<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { findScriptEnvNames } from "@/utils/synthetics/playwrightScript";
import OCheckboxGroup from "@/lib/forms/Checkbox/OCheckboxGroup.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OButton from "@/lib/core/Button/OButton.vue";

export interface ScriptEnvOption {
  name: string;
  secret: boolean;
}

const props = defineProps<{
  source: string;
  env: string[];
  /** Every variable and secret name the check can resolve. */
  options: ScriptEnvOption[];
  readOnly?: boolean;
}>();
const emit = defineEmits<{
  "update:env": [value: string[]];
  "add-variable": [name: string];
  close: [];
}>();

const { t } = useI18nTyped();
const search = ref("");

const byName = computed(() => new Map(props.options.map((o) => [o.name.trim(), o])));
const found = computed(() => findScriptEnvNames(props.source));
const foundSet = computed(() => new Set(found.value));

interface Row {
  name: string;
  secret: boolean;
  defined: boolean;
  inSource: boolean;
}

/** Source names first, in source order, then the other defined names, then stale picks. */
const rows = computed<Row[]>(() => {
  const out: Row[] = [];
  const seen = new Set<string>();
  const push = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    const opt = byName.value.get(name);
    out.push({ name, secret: !!opt?.secret, defined: !!opt, inSource: foundSet.value.has(name) });
  };
  found.value.forEach(push);
  [...byName.value.keys()].sort().forEach(push);
  props.env.forEach(push);
  return out;
});

const visibleRows = computed(() => {
  const q = search.value.trim().toLowerCase();
  return q ? rows.value.filter((r) => r.name.toLowerCase().includes(q)) : rows.value;
});

const undefinedCount = computed(() => found.value.filter((n) => !byName.value.has(n)).length);

const pickedSecret = computed(() => props.env.some((n) => byName.value.get(n)?.secret));

const picks = computed({
  get: () => props.env,
  set: (v: unknown) => {
    if (props.readOnly) return;
    const list = Array.isArray(v) ? v.map(String) : [];
    emit("update:env", list);
  },
});
</script>

<template>
  <section class="flex h-full min-h-0 flex-col gap-2 p-3" data-test="synthetics-script-env-panel">
    <header class="flex items-center gap-2">
      <h3 class="m-0 flex-1 text-sm font-semibold">{{ t("synthetics.script.env.title") }}</h3>
      <OBadge v-if="undefinedCount" variant="warning-outline" size="sm">
        {{ t("synthetics.script.env.undefinedCount", { count: undefinedCount }, undefinedCount) }}
      </OBadge>
      <OButton
        variant="ghost"
        size="icon-xs-sq"
        icon-left="close"
        :aria-label="t('synthetics.variablesPanel.collapsePanel')"
        @click="emit('close')"
      />
    </header>
    <p class="text-text-secondary m-0 text-xs">{{ t("synthetics.script.env.hint") }}</p>
    <OSearchInput
      v-model="search"
      :placeholder="t('synthetics.script.env.search')"
      size="sm"
      data-test="synthetics-script-env-search"
    />
    <OBanner
      v-if="pickedSecret"
      variant="warning"
      dense
      :content="t('synthetics.script.env.secretWarning')"
      data-test="synthetics-script-env-secret-warning"
    />
    <div class="min-h-0 flex-1 overflow-y-auto">
      <p v-if="!rows.length" class="text-text-secondary m-0 text-sm">
        {{ t("synthetics.script.env.empty") }}
      </p>
      <OCheckboxGroup v-else v-model="picks" :disabled="readOnly">
        <ul class="m-0 flex list-none flex-col gap-1 p-0">
          <li
            v-for="row in visibleRows"
            :key="row.name"
            class="flex flex-wrap items-center gap-2 py-1"
            :data-test="`synthetics-script-env-option-${row.name}`"
          >
            <OCheckbox :value="row.name">
              <template #label>
                <span class="font-mono text-sm">{{ row.name }}</span>
              </template>
            </OCheckbox>
            <OBadge v-if="row.defined" variant="default-outline" size="xs">
              {{
                row.secret ? t("synthetics.script.env.secret") : t("synthetics.script.env.variable")
              }}
            </OBadge>
            <OBadge v-if="row.inSource" variant="primary-outline" size="xs">
              {{ t("synthetics.script.env.found") }}
            </OBadge>
            <template v-if="!row.defined">
              <OBadge variant="warning-outline" size="xs">
                {{ t("synthetics.script.env.notDefined") }}
              </OBadge>
              <OButton
                v-if="!readOnly"
                variant="ghost"
                size="xs"
                :data-test="`synthetics-script-env-add-variable-btn-${row.name}`"
                @click="emit('add-variable', row.name)"
              >
                {{ t("synthetics.script.env.addVariable") }}
              </OButton>
            </template>
          </li>
        </ul>
      </OCheckboxGroup>
    </div>
  </section>
</template>
