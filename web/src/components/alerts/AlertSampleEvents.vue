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

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { raw, useI18nTyped } from "@/types/i18n";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { dataNoun } from "@/utils/alerts/alertCopy";
import { fieldsBySamplePresence } from "@/utils/alerts/alertIntents";
import { SAMPLE_SIZE, useStreamSamples, type StreamSamplesSource } from "./streamContents";

const props = defineProps<{
  streamName: string;
  streamType: string;
  /** Events already loaded by a parent that also dates them; loads its own when absent. */
  source?: StreamSamplesSource;
}>();

// A message-like field leads its equally populated peers, as the log line people look for first.
const MESSAGE_FIELDS = ["message", "msg", "log", "body"];
// ponytail: a wide schema shows its 20 most populated fields; add a column picker if users need the rest.
const FIELD_CAP = 20;

const { t } = useI18nTyped();
const noun = computed(() => dataNoun(props.streamType, "custom", 2, t));
const store = useStore();
const query =
  props.source ??
  useStreamSamples(
    () => props.streamName,
    () => props.streamType,
  );

const timestampColumn = computed(() => store.state.zoConfig?.timestamp_column || "_timestamp");
const hits = computed(() => query.hits.value.slice(0, SAMPLE_SIZE));

const showValue = (value: unknown) =>
  value === undefined || value === null
    ? ""
    : typeof value === "string"
      ? value
      : JSON.stringify(value);

const fields = computed(() => {
  const names = [...new Set(hits.value.flatMap((hit) => Object.keys(hit)))].filter(
    (name) => name !== timestampColumn.value,
  );
  const lead = names.filter((name) => MESSAGE_FIELDS.includes(name));
  return fieldsBySamplePresence(hits.value, [
    ...lead,
    ...names.filter((name) => !lead.includes(name)),
  ]).slice(0, FIELD_CAP);
});

const rows = computed(() =>
  hits.value.map((hit, index) => ({
    key: index,
    time: timestampToTimezoneDate(
      Number(hit[timestampColumn.value]),
      store.state.timezone,
      "LLL d, HH:mm:ss",
    ),
    ...Object.fromEntries(fields.value.map((name) => [`f:${name}`, showValue(hit[name])])),
  })),
);

const columns = computed<OTableColumnDef[]>(() => [
  {
    id: "time",
    accessorKey: "time",
    header: raw(timestampColumn.value),
    size: 130,
    meta: { align: "left" },
  },
  ...fields.value.map((name) => ({
    id: `f:${name}`,
    accessorFn: (row: Record<string, unknown>) => row[`f:${name}`],
    header: raw(name),
    size: 180,
    meta: { align: "left" as const },
  })),
]);
</script>

<template>
  <!-- Up to five recent events, newest first; a cut value shows in full on hover. -->
  <OTable
    :data="rows"
    :columns="columns"
    row-key="key"
    pagination="none"
    compact
    sticky-header
    :fill-height="false"
    :default-columns="false"
    :show-global-filter="false"
    max-height="14rem"
    :loading="query.state.value === 'loading'"
    :skeleton-rows="SAMPLE_SIZE"
    :error="query.state.value === 'failed' ? t('alerts.sections.samples.failed', { noun }) : null"
    :empty-message="t('alerts.sections.samples.empty', { noun })"
    :scroll-label="t('alerts.sections.samples.label', { noun })"
    data-test="add-alert-sample-events"
  />
</template>
