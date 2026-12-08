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

    <ODescriptionList dense label-width="narrow">
      <ODescriptionItem :label="t('queries.user')">
        {{ query.user_id || t("queries.noUser") }}
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.organization')">{{ query.org_id }}</ODescriptionItem>
      <ODescriptionItem :label="t('queries.source')">{{ sourceText }}</ODescriptionItem>
      <ODescriptionItem :label="t('queries.queuedFor')">
        <RunningDuration :seconds="queuedSeconds(query, now)" />
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.runningFor')">
        <RunningDuration :seconds="runSeconds(query, now)" />
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.totalTime')">
        <RunningDuration :seconds="runningSeconds(query.created_at, now)" />
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.startTime')">
        {{ timestampText(query.start_time, store.state.timezone) || EMPTY }}
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.endTime')">
        {{ timestampText(query.end_time, store.state.timezone) || EMPTY }}
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.queryRange')">
        {{ query.start_time || query.end_time ? durationFormatter(query.query_range) : EMPTY }}
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.scanRecords')">
        {{ countValue(query.records) }}
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.files')">{{ countValue(query.files) }}</ODescriptionItem>
      <ODescriptionItem :label="t('queries.originalSize')">
        {{ sizeValue(query.original_size) }}
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.compressedSize')">
        {{ sizeValue(query.compressed_size) }}
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.streamType')">
        {{ query.stream_type || EMPTY }}
      </ODescriptionItem>
      <ODescriptionItem :label="t('queries.workGroup')">
        {{ query.work_group || EMPTY }}
      </ODescriptionItem>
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
import { useI18nTyped } from "@/types/i18n";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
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

const countValue = (value: number | null) => (value == null ? EMPTY : formatCompactCount(value));
const sizeValue = (value: number | null) => (value == null ? EMPTY : formatSizeFromMB(value));
</script>
