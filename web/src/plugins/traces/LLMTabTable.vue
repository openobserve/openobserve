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

<!-- A ranked table on an Insights tab: runs one query, shows up to `cap` rows, and says when it is capped. -->
<template>
  <LLMPanelCard :title="title" :subtitle="subtitle" :data-test="dataTest">
    <template v-if="$slots.actions" #actions><slot name="actions" /></template>
    <div
      v-if="sql === null"
      class="text-compact text-text-secondary p-3"
      :data-test="`${dataTest}-unset`"
    >
      {{ unsetText }}
    </div>
    <template v-else>
      <OTable
        :data="rows"
        :columns="columns"
        :row-key="rowKey"
        :loading="loading"
        :show-global-filter="false"
        :fill-height="false"
        pagination="none"
        sorting="client"
        :tree="tree"
        :get-children="getChildren"
        :tree-column-id="treeColumnId"
        :empty-message="errorText ?? emptyText"
        :data-test="`${dataTest}-table`"
        @row-click="(row: any) => emit('row-click', row)"
      >
        <template v-for="(_, name) in cellSlots" #[name]="scope">
          <slot :name="name" v-bind="scope" />
        </template>
      </OTable>
      <div
        v-if="more || $slots.footer"
        class="text-text-secondary text-2xs flex flex-col gap-0.5 px-3 py-2"
      >
        <span v-if="more" :data-test="`${dataTest}-more`">{{
          t("llmInsightsTabs.common.more", { n: cap })
        }}</span>
        <slot name="footer" />
      </div>
    </template>
  </LLMPanelCard>
</template>

<script lang="ts" setup generic="Row extends Record<string, any>">
import { computed, onBeforeUnmount, ref, useSlots, watch, type Ref } from "vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import LLMPanelCard from "./LLMPanelCard.vue";
import { IncompleteSearchError } from "@/utils/searchComplete";
import { useLLMStreamQuery } from "./composables/useLLMStreamQuery";
import { useAiOnCancel } from "@/enterprise/composables/useAiCancelView";
import { TAB_ROWS } from "./llmInsightsTabs";

const props = withDefaults(
  defineProps<{
    title: I18nText;
    subtitle?: I18nText;
    /** The ranked query, fetching `cap + 1` rows; null when the stream lacks its columns. */
    sql: string | null;
    columns: OTableColumnDef<Row>[];
    rowKey: string | ((row: Row) => string);
    startTime: number;
    endTime: number;
    emptyText: I18nText;
    /** Shown instead of the table when `sql` is null. */
    unsetText?: I18nText;
    mapRows?: (hits: Array<Record<string, unknown>>) => Row[];
    cap?: number;
    tree?: boolean;
    getChildren?: (row: Row) => Row[] | undefined;
    treeColumnId?: string;
    dataTest: string;
  }>(),
  { cap: TAB_ROWS, subtitle: undefined, unsetText: undefined, mapRows: undefined },
);
const emit = defineEmits<{
  (e: "row-click", row: Row): void;
  (e: "loaded", rows: Row[]): void;
}>();

const { t } = useI18nTyped();
const slots = useSlots();
const { executeQuery, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });

/** Only the `cell-*` slots go to OTable. */
const cellSlots = computed(() =>
  Object.fromEntries(Object.entries(slots).filter(([name]) => name.startsWith("cell-"))),
);
const rows = ref([]) as Ref<Row[]>;
const more = ref(false);
const loading = ref(false);
const errorText = ref<I18nText | null>(null);
let seq = 0;
let landed = false;

async function load() {
  const mine = ++seq;
  cancelAll();
  const { sql, startTime, endTime, cap } = props;
  rows.value = [];
  more.value = false;
  errorText.value = null;
  landed = false;
  loading.value = !!sql;
  if (!sql || !startTime || !endTime) {
    loading.value = false;
    return;
  }
  try {
    const hits = (await executeQuery(sql, startTime, endTime, "traces", {
      rejectIncomplete: true,
    })) as Array<Record<string, unknown>>;
    if (mine !== seq) return;
    const mapped = props.mapRows ? props.mapRows(hits) : (hits as Row[]);
    rows.value = mapped.slice(0, cap);
    more.value = mapped.length > cap;
    landed = true;
    emit("loaded", rows.value);
  } catch (e) {
    if (mine !== seq) return;
    cancelAll();
    errorText.value = t(
      e instanceof IncompleteSearchError
        ? "llmInsightsTabs.common.incomplete"
        : "llmInsightsTabs.common.loadFailed",
    );
    if (!(e instanceof IncompleteSearchError)) console.error(`[${props.dataTest}] fetch error`, e);
  } finally {
    if (mine === seq) loading.value = false;
  }
}

watch(() => [props.sql, props.startTime, props.endTime], load, { immediate: true });
onBeforeUnmount(() => {
  seq++;
  cancelAll();
});
// The page's Cancel keeps the rows already shown.
useAiOnCancel(() => {
  seq++;
  cancelAll();
  if (loading.value && !landed) errorText.value = t("emptyState.searchCancelled.title");
  loading.value = false;
});

defineExpose({ load });
</script>
