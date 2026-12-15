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
  <ODialog
    :open="open"
    size="xl"
    :title="t('logs.fieldFirst.dialogTitle')"
    :sub-title="t('logs.fieldFirst.title')"
    :primary-button-label="
      t('logs.fieldFirst.searchStreams', { count: streams.length }, streams.length)
    "
    :primary-button-disabled="!canSearch"
    :secondary-button-label="t('common.cancel')"
    data-test="logs-field-search-dialog"
    @update:open="emit('update:open', $event)"
    @click:primary="submit"
    @click:secondary="emit('update:open', false)"
  >
    <div class="flex h-112 gap-5 max-md:h-auto max-md:flex-col">
      <section class="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
        <div class="flex items-center justify-between gap-3">
          <span class="text-text-heading text-sm font-semibold">
            {{ view === "sql" ? t("logs.fieldFirst.sqlQuery") : t("logs.fieldFirst.conditions") }}
          </span>
          <OToggleGroup v-model="view" data-test="logs-field-search-view">
            <OToggleGroupItem
              value="builder"
              size="xs"
              icon-left="tune"
              data-test="logs-field-search-view-builder"
            >
              {{ t("logs.fieldFirst.viewBuilder") }}
            </OToggleGroupItem>
            <OToggleGroupItem
              value="sql"
              size="xs"
              icon-left="code"
              :disabled="!sql"
              :tooltip="sql ? undefined : t('logs.fieldFirst.sqlEmpty')"
              data-test="logs-field-search-view-sql"
            >
              {{ t("logs.fieldFirst.viewSql") }}
            </OToggleGroupItem>
          </OToggleGroup>
        </div>
        <div
          v-if="view === 'sql' && sql"
          class="min-h-0 flex-1 overflow-y-auto"
          data-test="logs-field-search-sql"
        >
          <OCodeBlock :code="sql" lang="sql" data-test="logs-field-search-sql-code" />
        </div>
        <template v-else>
          <div class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pe-1">
            <template v-for="(row, position) in rows" :key="row.id">
              <span
                v-if="position > 0"
                class="text-text-secondary text-xs font-medium"
                :data-test="`logs-field-search-and-${position}`"
              >
                {{ t("logs.fieldFirst.and") }}
              </span>
              <div
                class="flex items-start gap-2 max-md:flex-wrap"
                :data-test="`logs-field-search-row-${position}`"
              >
                <div class="min-w-0 flex-1 max-md:min-w-40">
                  <OSelect
                    :model-value="row.field"
                    :options="fieldOptions.get(row.id) ?? []"
                    :loading="index.isFetching.value"
                    :placeholder="t('logs.fieldFirst.fieldPlaceholder')"
                    :search-placeholder="t('logs.fieldFirst.searchPlaceholder')"
                    searchable
                    size="sm"
                    :data-test="`logs-field-search-field-${position}`"
                    @update:model-value="pickField(row, $event)"
                    @open="onOpen(row)"
                    @search="onSearch(row, $event)"
                    @reach-end="row.shown += PAGE"
                  >
                    <template #empty>
                      <span class="text-text-secondary px-3 py-2 text-sm">
                        {{
                          index.isFetching.value
                            ? t("common.loading")
                            : index.isError.value
                              ? t("logs.fieldFirst.loadFailed")
                              : t("logs.fieldFirst.noFields")
                        }}
                      </span>
                    </template>
                  </OSelect>
                </div>
                <div class="w-36 shrink-0">
                  <OSelect
                    v-model="row.op"
                    :options="operatorOptions"
                    :searchable="false"
                    size="sm"
                    :aria-label="t('logs.fieldFirst.operator')"
                    :data-test="`logs-field-search-op-${position}`"
                  />
                </div>
                <div class="min-w-0 flex-1 max-md:min-w-40">
                  <OCombobox
                    v-model="row.value"
                    size="sm"
                    :items="valueItemsFor(row)"
                    :disabled="!row.field || VALUELESS_OPERATORS.has(row.op)"
                    :placeholder="valuePlaceholderFor(row)"
                    :data-test="`logs-field-search-value-${position}`"
                    @keydown.enter="submit"
                  />
                </div>
                <OButton
                  variant="ghost"
                  size="icon-sm"
                  icon-left="close"
                  :disabled="rows.length === 1 && !row.field"
                  :aria-label="t('logs.fieldFirst.removeField')"
                  :data-test="`logs-field-search-remove-${position}`"
                  @click="removeRow(row.id)"
                />
              </div>
            </template>
          </div>
          <OButton
            class="self-start"
            variant="outline"
            size="sm-action"
            icon-left="add"
            :disabled="!canAddRow"
            data-test="logs-field-search-add"
            @click="addRow"
          >
            {{ t("logs.fieldFirst.addField") }}
          </OButton>
        </template>
      </section>

      <section
        class="border-border-default flex min-h-0 w-72 shrink-0 flex-col gap-3 border-s ps-5 max-md:w-auto max-md:border-s-0 max-md:ps-0"
        data-test="logs-field-search-streams"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-text-heading text-sm font-semibold">
            {{ t("logs.fieldFirst.matchingStreams") }}
          </span>
          <span v-if="candidateStreams.length" class="text-text-secondary text-xs tabular-nums">
            {{
              t("logs.fieldFirst.selectedOf", {
                selected: streams.length,
                total: candidateStreams.length,
              })
            }}
          </span>
        </div>
        <div v-if="candidateStreams.length" class="flex gap-2">
          <OButton
            variant="ghost"
            size="xs"
            :disabled="streams.length === candidateStreams.length"
            data-test="logs-field-search-streams-all"
            @click="streams = [...candidateStreams]"
          >
            {{ t("logs.fieldFirst.selectAll") }}
          </OButton>
          <OButton
            variant="ghost"
            size="xs"
            :disabled="!streams.length"
            data-test="logs-field-search-streams-clear"
            @click="streams = []"
          >
            {{ t("logs.fieldFirst.clear") }}
          </OButton>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto max-md:max-h-60">
          <OCheckboxGroup v-if="candidateStreams.length" v-model="streams">
            <div class="flex flex-col gap-1.5">
              <OCheckbox
                v-for="name in candidateStreams"
                :key="name"
                :value="name"
                :label="raw(name)"
                size="sm"
                :data-test="`logs-field-search-stream-${name}`"
              />
            </div>
          </OCheckboxGroup>
          <p v-else class="text-text-secondary text-sm" data-test="logs-field-search-streams-empty">
            {{
              pickedFields.length
                ? t("logs.fieldFirst.noCommonStream")
                : t("logs.fieldFirst.pickFieldFirst")
            }}
          </p>
        </div>
        <p
          v-for="name in mixedFields"
          :key="name"
          class="text-text-secondary text-xs"
          data-test="logs-field-search-mixed-types"
        >
          {{ t("logs.fieldFirst.mixedTypes", { field: raw(name) }) }}
        </p>
      </section>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { useStore } from "vuex";
import { useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OCheckboxGroup from "@/lib/forms/Checkbox/OCheckboxGroup.vue";
import OCombobox from "@/lib/forms/Combobox/OCombobox.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { streamFieldIndexQuery } from "@/services/stream.queries";
import { searchState } from "@/composables/useLogs/searchState";
import useFieldValuesStream, { type FieldValuesRequest } from "@/composables/useFieldValuesStream";
import { valuesTimeRange } from "@/components/common/fieldPanel/logs/logsValuesPlan";
import { b64EncodeUnicode } from "@/utils/zincutils";
import productAnalytics from "@/services/product_analytics";
import {
  buildConditionsFilter,
  buildFieldSearchSql,
  hasMixedTypes,
  isNumericField,
  quoteStreamName,
  streamsWithFields,
  VALUELESS_OPERATORS,
  type FieldCondition,
  type FieldFirstSearch,
  type FieldOperator,
} from "@/utils/logs/fieldFirstSearch";

interface Row {
  id: number;
  field: string | null;
  op: FieldOperator;
  value: string;
  term: string;
  shown: number;
}

const PAGE = 20;

const props = withDefaults(defineProps<{ open: boolean; orgId: string; streamType?: string }>(), {
  streamType: "logs",
});

const emit = defineEmits<{
  "update:open": [open: boolean];
  search: [request: FieldFirstSearch];
}>();

const { t } = useI18nTyped();
const store = useStore();
const { searchObj } = searchState();
const {
  fieldValues,
  fetchFieldValues,
  resetFieldValues,
  cancelFieldStream,
  cancelAllFieldStreams,
} = useFieldValuesStream(t);

// The schema-bearing list is heavy in large orgs, so it is read only once the dialog opens.
const index = useQuery(() =>
  Object.assign(
    streamFieldIndexQuery(
      props.orgId,
      props.streamType,
      store.state.zoConfig?.timestamp_column || "_timestamp",
    ),
    { enabled: props.open && !!props.orgId },
  ),
);

const operatorOptions = computed(() => [
  { label: t("logs.fieldFirst.opEq"), value: "eq" },
  { label: t("logs.fieldFirst.opNeq"), value: "neq" },
  { label: t("logs.fieldFirst.opContains"), value: "contains" },
  { label: t("logs.fieldFirst.opExists"), value: "exists" },
  { label: t("logs.fieldFirst.opMissing"), value: "missing" },
]);

let nextId = 1;
const newRow = (): Row => ({
  id: nextId++,
  field: null,
  op: "eq",
  value: "",
  term: "",
  shown: PAGE,
});
const rows = reactive<Row[]>([newRow()]);
const streams = ref<string[]>([]);
const view = ref<"builder" | "sql">("builder");

watch(
  () => props.open,
  (open) => {
    if (open) productAnalytics.track("logs_field_search_opened", { stream_type: props.streamType });
    else {
      cancelAllFieldStreams();
      for (const key of Object.keys(loadedScope)) delete loadedScope[key];
    }
  },
);

const pickedFields = computed(() => rows.flatMap((row) => (row.field ? [row.field] : [])));
const candidateStreams = computed(() =>
  pickedFields.value.length ? streamsWithFields(index.data.value ?? [], pickedFields.value) : [],
);

// A common field can match hundreds of streams; ticking a bounded set keeps the default search fast.
const DEFAULT_STREAMS = 20;

// Only a change in which streams qualify resets the selection, so unticked streams stay unticked.
watch(candidateStreams, (names, previous) => {
  if (previous && names.join() === previous.join()) return;
  streams.value = names.slice(0, DEFAULT_STREAMS);
});

// Types are judged only across the streams that qualify, so an unrelated stream cannot flip them.
const entryFor = (field: string) => {
  const entry = index.data.value?.find((e) => e.name === field);
  if (!entry) return undefined;
  const qualifying = new Set(candidateStreams.value);
  return { ...entry, streams: entry.streams.filter((s) => qualifying.has(s.stream)) };
};

const conditionsOf = (list: Row[]): FieldCondition[] =>
  list
    .filter((row) => row.field)
    .map((row) => ({
      field: row.field as string,
      op: row.op,
      value: row.value,
      numeric: isNumericField(entryFor(row.field as string)),
    }));

const sql = computed(() =>
  pickedFields.value.length && streams.value.length
    ? buildFieldSearchSql(streams.value, conditionsOf(rows))
    : "",
);

watch(sql, (query) => {
  if (!query) view.value = "builder";
});

// A row offers only fields found in a stream holding every other row's field, so each row narrows the search.
const optionsFor = (row: Row) => {
  const all = index.data.value ?? [];
  const others = rows.filter((r) => r !== row && r.field).map((r) => r.field as string);
  const reachable = others.length ? new Set(streamsWithFields(all, others)) : null;
  const needle = row.term.trim().toLowerCase();
  const entries = all
    .map((entry) => ({
      entry,
      count: reachable
        ? entry.streams.filter((s) => reachable.has(s.stream)).length
        : entry.streams.length,
    }))
    .filter(({ entry, count }) => count > 0 && !others.includes(entry.name))
    .filter(({ entry }) => !needle || entry.name.toLowerCase().includes(needle));
  const page = entries.slice(0, row.shown);
  // The trigger reads its label from the options, so a pick from a later page must stay listed.
  const picked = entries.find(({ entry }) => entry.name === row.field);
  if (picked && !page.includes(picked)) page.unshift(picked);
  return page.map(({ entry, count }) => ({
    label: raw(entry.name),
    value: entry.name,
    suffix: t("logs.fieldFirst.streamCount", { count }, count),
  }));
};

// Computed once per change of fields, terms or pages, not on every keystroke in a value box.
const fieldOptions = computed(() => new Map(rows.map((row) => [row.id, optionsFor(row)])));

const mixedFields = computed(() =>
  pickedFields.value.filter((name) => hasMixedTypes(entryFor(name))),
);

const valuesKey = (row: Row) => `field-search-${row.id}`;

// A sample of streams is enough for suggestions, and keeps one reload from fanning out across the whole org.
const VALUE_STREAMS = 10;

// Values are scoped by the other rows' conditions, so a suggestion is one that can still match.
const valuesScope = (row: Row) => {
  if (!row.field || VALUELESS_OPERATORS.has(row.op) || !streams.value.length) return "";
  const others = conditionsOf(rows.filter((r) => r !== row));
  const where = others.length ? ` WHERE ${buildConditionsFilter(others, true)}` : "";
  return JSON.stringify([row.field, streams.value.slice(0, VALUE_STREAMS), where]);
};

const loadedScope: Record<string, string> = {};

const loadValues = (row: Row) => {
  const key = valuesKey(row);
  const scope = valuesScope(row);
  if (loadedScope[key] === scope) return;
  loadedScope[key] = scope;
  cancelFieldStream(key);
  if (!scope) {
    resetFieldValues(key);
    return;
  }
  const [field, sample, where] = JSON.parse(scope) as [string, string[], string];
  const range = valuesTimeRange(searchObj);
  const payloads: FieldValuesRequest[] = sample.map((stream) => ({
    fields: [field],
    size: PAGE,
    no_count: false,
    regions: searchObj.meta.regions,
    clusters: searchObj.meta.clusters,
    start_time: range.startTime,
    end_time: range.endTime,
    timeout: 30000,
    stream_name: stream,
    stream_type: props.streamType,
    use_cache: (globalThis as { use_cache?: boolean }).use_cache ?? true,
    sql: b64EncodeUnicode(`SELECT * FROM ${quoteStreamName(stream)}${where}`) || "",
  }));
  // The shown suggestions stay up until the new ones land, so the list does not blank at every pause.
  resetFieldValues(key, true, true);
  fetchFieldValues(payloads, key);
};

const valueItemsFor = (row: Row) =>
  (fieldValues.value[valuesKey(row)]?.values ?? [])
    .filter((entry) => !entry.label && entry.key !== "")
    .map((entry) => ({ label: raw(entry.key), value: entry.key }));

const valuePlaceholderFor = (row: Row) => {
  if (VALUELESS_OPERATORS.has(row.op)) return t("logs.fieldFirst.noValueNeeded");
  if (fieldValues.value[valuesKey(row)]?.isLoading) return t("logs.fieldFirst.loadingValues");
  return t("logs.fieldFirst.valuePlaceholder");
};

// Debounced, and each row reloads only when its own scope changed, so typing in one row never refetches it.
let reloadTimer: ReturnType<typeof setTimeout> | undefined;
watch(
  () => [streams.value.join(), JSON.stringify(conditionsOf(rows))],
  () => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => rows.forEach(loadValues), 300);
  },
);
onBeforeUnmount(() => clearTimeout(reloadTimer));

const pickField = (row: Row, value: unknown) => {
  row.field = typeof value === "string" ? value : null;
  row.value = "";
};

const onOpen = (row: Row) => {
  if (index.isError.value) void index.refetch();
  row.term = "";
  row.shown = PAGE;
};

const onSearch = (row: Row, term: string) => {
  row.term = term;
  row.shown = PAGE;
};

const canAddRow = computed(
  () => rows.every((row) => !!row.field) && candidateStreams.value.length > 0,
);

const addRow = () => {
  rows.push(newRow());
};

const removeRow = (id: number) => {
  const at = rows.findIndex((row) => row.id === id);
  if (at < 0) return;
  if (rows.length === 1) rows.splice(0, 1, newRow());
  else rows.splice(at, 1);
};

const canSearch = computed(() => pickedFields.value.length > 0 && streams.value.length > 0);

const submit = () => {
  if (!canSearch.value) return;
  cancelAllFieldStreams();
  emit("search", {
    streams: [...streams.value],
    conditions: conditionsOf(rows),
    sql: view.value === "sql" ? sql.value : undefined,
  });
  emit("update:open", false);
};
</script>
