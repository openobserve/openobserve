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
    <OCodeBlock
      :code="query.sql"
      lang="sql"
      wrap
      padded
      :max-lines="16"
      :copy-message="t('queries.sqlCopied')"
      data-test="running-queries-details-sql"
    />

    <OStatStrip
      :items="scanStats"
      inline
      compact-values
      data-test="running-queries-details-scan-stats"
    />

    <ODescriptionList dense label-width="narrow">
      <ODescriptionItem :label="t('queries.user')">{{ query.user_id }}</ODescriptionItem>
      <ODescriptionItem :label="t('queries.organization')">{{ query.org_id }}</ODescriptionItem>
      <ODescriptionItem :label="t('queries.source')">{{ sourceText }}</ODescriptionItem>
      <ODescriptionItem :label="t('queries.runningFor')">
        <RunningDuration :created-at="query.created_at" :now="now" />
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.timeRange')">{{ timeRange }}</ODescriptionItem>
      <ODescriptionItem :label="t('queries.queryRange')">
        {{ durationFormatter(query.query_range) }}
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.streamType')">{{ query.stream_type }}</ODescriptionItem>
      <ODescriptionItem :label="t('queries.workGroup')">{{ query.work_group }}</ODescriptionItem>
      <ODescriptionItem :label="t('queries.traceId')">
        <span class="font-mono text-xs" data-test="running-queries-details-trace-id">
          {{ query.trace_id }}
        </span>
      </ODescriptionItem>
    </ODescriptionList>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import { durationFormatter, formatSizeFromMB } from "@/utils/formatters";
import { timestampToTimezoneDate } from "@/utils/timezone";
import RunningDuration from "./RunningDuration.vue";
import type { RunningQueryRow } from "./queryRows";
import { useQuerySourceLabel } from "./useQuerySourceLabel";

const props = defineProps<{
  query: RunningQueryRow;
  now: number;
}>();

const { t } = useI18nTyped();
const store = useStore();

const EMPTY = "—";

const sourceLabel = useQuerySourceLabel();

const sourceText = computed(() => {
  const label = sourceLabel(props.query.source);
  return props.query.source_detail ? `${label} · ${props.query.source_detail}` : label;
});

const formatTime = (micros: number) =>
  timestampToTimezoneDate(micros / 1000, store.state.timezone, "yyyy-MM-dd HH:mm");

const timeRange = computed(() =>
  raw(
    `${formatTime(props.query.start_time)} → ${formatTime(props.query.end_time)} ${store.state.timezone ?? ""}`.trim(),
  ),
);

const countValue = (value: number | null) => value ?? EMPTY;
const sizeValue = (value: number | null) => (value == null ? EMPTY : formatSizeFromMB(value));

const scanStats = computed<StatItem[]>(() => [
  { key: "records", label: t("queries.scanRecords"), value: countValue(props.query.records) },
  { key: "files", label: t("queries.files"), value: countValue(props.query.files) },
  {
    key: "original",
    label: t("queries.originalSize"),
    value: sizeValue(props.query.original_size),
  },
  {
    key: "compressed",
    label: t("queries.compressedSize"),
    value: sizeValue(props.query.compressed_size),
  },
]);
</script>
