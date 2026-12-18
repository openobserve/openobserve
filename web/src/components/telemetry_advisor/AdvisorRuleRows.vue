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
  <div class="flex flex-col gap-2" data-test="telemetry-advisor-rule-rows">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <OToggleGroup v-model="which" class="w-fit" data-test="telemetry-advisor-rule-rows-which">
        <OToggleGroupItem value="dropped" size="sm">{{
          t("telemetryAdvisor.rule.rows.dropped")
        }}</OToggleGroupItem>
        <OToggleGroupItem value="kept" size="sm">{{
          t("telemetryAdvisor.rule.rows.kept")
        }}</OToggleGroupItem>
      </OToggleGroup>
      <div class="flex items-center gap-3">
        <OText
          v-if="rows.length"
          variant="meta"
          :class="{ 'opacity-60': outdated }"
          data-test="telemetry-advisor-rule-rows-count"
        >
          {{ t("telemetryAdvisor.rule.rows.newest", { count: rows.length }, rows.length) }}
        </OText>
        <OButton
          variant="link"
          size="sm"
          :disabled="!query"
          data-test="telemetry-advisor-rule-rows-logs"
          @click="openLogs"
        >
          {{ t("telemetryAdvisor.actions.openLogs") }}
        </OButton>
      </div>
    </div>
    <OBanner v-if="failed && !outdated" variant="error" dense>
      {{ raw(current.error.value) }}
      <template #actions>
        <OButton
          variant="ghost"
          size="sm"
          data-test="telemetry-advisor-rule-rows-retry"
          @click="load"
        >
          {{ t("common.retry") }}
        </OButton>
      </template>
    </OBanner>
    <OSkeleton
      v-else-if="loading"
      class="rounded-default h-56 w-full"
      data-test="telemetry-advisor-rule-rows-loading"
    />
    <OText
      v-else-if="finished && !rows.length"
      variant="body"
      as="p"
      :class="{ 'opacity-60': outdated }"
      data-test="telemetry-advisor-rule-rows-empty"
    >
      {{
        which === "dropped"
          ? t("telemetryAdvisor.rule.rows.noneDropped", { days })
          : t("telemetryAdvisor.rule.rows.noneKept", { days })
      }}
    </OText>
    <OTable
      v-else-if="rows.length"
      :data="rows"
      :columns="tableColumns"
      row-key="__i"
      :class="{ 'opacity-60': outdated }"
      :fill-height="false"
      pagination="none"
      :show-global-filter="false"
      data-test="telemetry-advisor-rule-rows-table"
    >
      <template #cell-time="{ row }">
        <span v-if="which === 'dropped'" class="text-text-secondary" aria-hidden="true">{{
          MINUS
        }}</span>
        {{ row.__time }}
      </template>
      <template v-for="col in fieldColumns" :key="col.id" #[`cell-${col.id}`]="{ row }">
        <OText variant="mono" truncate>{{ row[col.id] }}</OText>
      </template>
    </OTable>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import OText from "@/lib/core/Typography/OText.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatOrgTime } from "@/utils/formatters";
import type { CountQuery } from "@/services/telemetry_advisor";
import { useAdvisorSearch } from "@/composables/telemetryAdvisor/useAdvisorLiveSearch";
import { MESSAGE_FIELDS, rowsSql } from "./advisorFormat";
import { logsLocation } from "./advisorRoute";

const ROWS = 5;
const MINUS = raw("−");

const props = defineProps<{
  stream: string;
  /** The count query of the previewed condition; null while the preview has no answer. */
  query: CountQuery | null;
  conditionColumns: string[];
  /** The stream's field names; null until they are loaded. */
  fields: string[] | null;
  outdated: boolean;
  active: boolean;
  days: number;
}>();

type List = "dropped" | "kept";
const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();
const orgId = useOrgId();
const searches = {
  dropped: useAdvisorSearch(() => orgId.value),
  kept: useAdvisorSearch(() => orgId.value),
};
const which = ref<List>("dropped");
const current = computed(() => searches[which.value]);
/** The condition the lists were loaded for, and which of them have been asked. */
const loadedKey = ref("");
const asked = ref<Record<List, boolean>>({ dropped: false, kept: false });
const loadedColumns = ref<string[]>([]);

const timestamp = computed(() => store.state.zoConfig?.timestamp_column || "_timestamp");
const key = computed(() => (props.query ? `${props.query.filter}\n${props.query.sql}` : ""));
const fieldColumns = computed(() => loadedColumns.value.map((name, i) => ({ id: `f${i}`, name })));
const rows = computed<Record<string, string | number>[]>(() =>
  current.value.hits.value.map((hit, i) => ({
    __i: i,
    __time: formatOrgTime(Number(hit[timestamp.value]) / 1000, { precision: "second" }),
    ...Object.fromEntries(
      fieldColumns.value.map((col) => {
        const value = hit[col.name];
        return [
          col.id,
          typeof value === "object" && value ? JSON.stringify(value) : String(value ?? ""),
        ];
      }),
    ),
  })),
);
const failed = computed(() => current.value.state.value === "error");
const finished = computed(() => current.value.state.value === "done");
const loading = computed(
  () => !failed.value && !finished.value && !(props.outdated && rows.value.length),
);
const tableColumns = computed<OTableColumnDef[]>(() => [
  { id: "time", header: t("telemetryAdvisor.rule.rows.time"), size: 140 },
  ...fieldColumns.value.map((col) => ({
    id: col.id,
    header: raw(col.name),
    accessorKey: col.id,
    size: 440,
  })),
]);

const load = () => {
  if (!props.query?.filter || !props.fields) return;
  const list = which.value;
  asked.value[list] = true;
  searches[list].run({
    streamType: "logs",
    sql: rowsSql(
      props.stream,
      loadedColumns.value,
      props.query.filter,
      list === "kept",
      timestamp.value,
    ),
    startTime: props.query.start_time,
    endTime: props.query.end_time,
    rows: ROWS,
  });
};

const columnsFor = () => {
  const named = [...new Set(props.conditionColumns)];
  if (named.some((name) => MESSAGE_FIELDS.includes(name))) return named;
  const message = MESSAGE_FIELDS.find((name) => props.fields?.includes(name));
  return message ? [...named, message] : named;
};

// After the flush the preview has moved to the current condition, so a stale one never loads.
watch(
  () => [props.active, key.value, which.value, !!props.fields] as const,
  ([active, next, , ready]) => {
    if (!active) {
      searches.dropped.cancel();
      searches.kept.cancel();
      loadedKey.value = "";
      asked.value = { dropped: false, kept: false };
      return;
    }
    if (!next || !ready) return;
    if (next !== loadedKey.value) {
      loadedKey.value = next;
      asked.value = { dropped: false, kept: false };
      loadedColumns.value = columnsFor();
    }
    if (!asked.value[which.value]) load();
  },
  { flush: "post", immediate: true },
);
watch(
  () => props.active,
  (open) => {
    if (open) which.value = "dropped";
  },
);

const openLogs = () => {
  const filter = props.query?.filter;
  if (!filter) return;
  const where = which.value === "kept" ? `(${filter}) IS NOT TRUE` : filter;
  router.push(logsLocation(orgId.value, props.stream, where, props.days));
};
</script>
