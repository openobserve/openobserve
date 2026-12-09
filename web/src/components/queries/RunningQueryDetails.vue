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
  <div class="flex flex-col gap-5" data-test="queryList-table">
    <OInput
      v-model="filter"
      clearable
      :placeholder="t('common.searchEllipsis')"
      data-test="running-queries-details-search"
    >
      <template #icon-left>
        <OIcon name="search" size="sm" />
      </template>
    </OInput>

    <OCodeBlock
      v-if="showSql"
      :code="query.sql"
      lang="sql"
      wrap
      padded
      :max-lines="16"
      :copy-message="t('queries.sqlCopied')"
      data-test="running-queries-details-sql"
    />

    <ODescriptionList v-if="visibleItems.length" dense label-width="narrow">
      <ODescriptionItem v-for="item in visibleItems" :key="item.id" :label="item.label">
        <RunningDuration v-if="item.seconds !== undefined" :seconds="item.seconds" />
        <span
          v-else-if="item.mono"
          class="font-mono text-xs"
          data-test="running-queries-details-trace-id"
        >
          {{ item.text }}
        </span>
        <template v-else>{{ item.text }}</template>
      </ODescriptionItem>
    </ODescriptionList>

    <OEmptyState
      v-if="!showSql && !visibleItems.length"
      size="compact"
      preset="no-search-results"
      filtered
      data-test="running-queries-details-no-match"
      @action="(id?: string) => (id === 'clear-filters' ? (filter = '') : undefined)"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import { durationFormatter, formatCompactCount, formatSizeFromMB } from "@/utils/formatters";
import RunningDuration from "./RunningDuration.vue";
import {
  queuedSeconds,
  runningSeconds,
  runSeconds,
  timestampText,
  type RunningQueryRow,
} from "./queryRows";
import { useQuerySourceLabel } from "./useQuerySourceLabel";

interface DetailItem {
  id: string;
  label: I18nText;
  text: string;
  /** Set for a live duration, which RunningDuration renders. */
  seconds?: number | null;
  mono?: boolean;
}

const props = defineProps<{
  query: RunningQueryRow;
  now: number;
}>();

const { t } = useI18nTyped();
const store = useStore();

const EMPTY = "—";
const SQL_LABEL = raw("SQL");

const sourceLabel = useQuerySourceLabel();
const filter = ref("");

const sourceText = computed(() => {
  const label = sourceLabel(props.query.source);
  return props.query.source_detail ? `${label} · ${props.query.source_detail}` : label;
});

const countValue = (value: number | null) => (value == null ? EMPTY : formatCompactCount(value));
const sizeValue = (value: number | null) => (value == null ? EMPTY : formatSizeFromMB(value));

const duration = (id: string, label: I18nText, seconds: number | null): DetailItem => ({
  id,
  label,
  text: seconds == null ? EMPTY : durationFormatter(seconds),
  seconds,
});

const items = computed<DetailItem[]>(() => {
  const query = props.query;
  const timezone = store.state.timezone;
  return [
    { id: "user", label: t("queries.user"), text: query.user_id || t("queries.noUser") },
    { id: "org", label: t("queries.organization"), text: query.org_id },
    { id: "source", label: t("queries.source"), text: sourceText.value },
    duration("queued", t("queries.queuedFor"), queuedSeconds(query, props.now)),
    duration("running", t("queries.runningFor"), runSeconds(query, props.now)),
    duration("total", t("queries.totalTime"), runningSeconds(query.created_at, props.now)),
    {
      id: "start",
      label: t("queries.startTime"),
      text: timestampText(query.start_time, timezone) || EMPTY,
    },
    {
      id: "end",
      label: t("queries.endTime"),
      text: timestampText(query.end_time, timezone) || EMPTY,
    },
    {
      id: "range",
      label: t("queries.queryRange"),
      text: query.start_time || query.end_time ? durationFormatter(query.query_range) : EMPTY,
    },
    { id: "records", label: t("queries.scanRecords"), text: countValue(query.records) },
    { id: "files", label: t("queries.files"), text: countValue(query.files) },
    { id: "original", label: t("queries.originalSize"), text: sizeValue(query.original_size) },
    {
      id: "compressed",
      label: t("queries.compressedSize"),
      text: sizeValue(query.compressed_size),
    },
    { id: "stream", label: t("queries.streamType"), text: query.stream_type || EMPTY },
    { id: "workGroup", label: t("queries.workGroup"), text: query.work_group || EMPTY },
    { id: "trace", label: t("queries.traceId"), text: query.trace_id, mono: true },
  ];
});

const needle = computed(() => filter.value.trim().toLowerCase());
const matches = (...values: string[]) =>
  !needle.value || values.some((value) => value.toLowerCase().includes(needle.value));

const visibleItems = computed(() => items.value.filter((item) => matches(item.label, item.text)));
const showSql = computed(() => matches(SQL_LABEL, props.query.sql));
</script>
