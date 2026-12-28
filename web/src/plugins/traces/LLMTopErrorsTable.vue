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
  <LLMPanelCard :title="t(panel.titleKey)" data-test="llm-top-errors">
    <!-- An empty panel draws as an empty dashboard panel does. -->
    <OEmptyState
      v-if="isEmpty"
      size="inline"
      icon="bar-chart"
      :title="t('aiObservability.panels.topErrors.empty')"
      :backdrop="false"
      data-test="llm-top-errors-empty"
    />
    <OTable
      v-else
      :data="rows"
      :columns="columns"
      row-key="message"
      :loading="loading"
      :show-global-filter="false"
      :fill-height="false"
      :default-columns="false"
      pagination="none"
      :empty-message="
        failed
          ? t('aiObservability.panels.topErrors.loadFailed')
          : cancelled
            ? t('emptyState.searchCancelled.title')
            : t('aiObservability.panels.topErrors.empty')
      "
      data-test="llm-top-errors-table"
      @row-click="onRowClick"
    >
      <template #cell-message="{ row, value }">
        <OTruncatedText v-if="Number(row.described)" as="span" class="text-error-600 block">{{
          value
        }}</OTruncatedText>
        <OTruncatedText v-else as="span" class="text-text-secondary block italic">{{
          messageLabel(row)
        }}</OTruncatedText>
      </template>
      <template #cell-operation="{ row }">
        <span class="flex min-w-0" data-test="llm-top-errors-where">
          <span class="truncate">{{ whereParts(row).op }}</span>
          <span v-if="whereParts(row).target" class="max-w-full shrink-0 truncate ps-1">{{
            whereParts(row).target
          }}</span>
          <OTooltip :content="raw(where(row))" />
        </span>
      </template>
      <template #cell-last="{ value }">
        <OTimeCell
          :value="value ? Number(value) : null"
          mode="absolute"
          :format="LLM_EVENT_TIME_FORMAT"
          :timezone="timezone"
        />
      </template>
    </OTable>
  </LLMPanelCard>
</template>

<script lang="ts" setup>
import { computed, onUnmounted, ref, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import LLMPanelCard from "./LLMPanelCard.vue";
import { errorMessageSql, renderPanelSql, type LLMPanelDef } from "./config/llmInsightsPanels";
import useStreams from "@/composables/useStreams";
import { textColumns } from "./utils/traceErrorSummary";
import { useLLMStreamQuery } from "./composables/useLLMStreamQuery";
import { useAiOnCancel } from "@/enterprise/composables/useAiCancelView";
import type { LLMPanelDrill } from "./llmInsightsDrill";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";

const props = defineProps<{
  panel: LLMPanelDef;
  streamName: string;
  startTime: number;
  endTime: number;
  /** Bare scope predicate (agent + search); "" for all. */
  agentFilter?: string;
}>();
const emit = defineEmits<{
  (e: "drill", drill: LLMPanelDrill): void;
  (e: "empty", empty: boolean): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const timezone = computed(() => store.state.timezone || "UTC");
const { executeQuery, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });
const { getStream } = useStreams(t);

const rows = ref<any[]>([]);
// The message expression the shown rows were grouped by, so a click selects the same spans.
let rowsMessageSql = "";
const loading = ref(false);
const failed = ref(false);
// A Cancel before the first answer leaves nothing known, which is not "no errors".
const cancelled = ref(false);
let landed = false;
// Nothing to list: the card shrinks to its header so a healthy window costs no space.
const isEmpty = computed(
  () => !loading.value && !failed.value && !cancelled.value && rows.value.length === 0,
);
watch(isEmpty, (empty) => emit("empty", empty), { immediate: true });
let seq = 0;

const columns: OTableColumnDef[] = [
  {
    id: "message",
    header: t("aiObservability.panels.topErrors.columns.message"),
    accessorKey: "message",
    size: 100,
    minSize: 100,
    meta: { align: "left", flex: true, autoWidth: true },
  },
  {
    id: "operation",
    header: t("aiObservability.panels.topErrors.columns.where"),
    accessorKey: "operation",
    size: 150,
    meta: { align: "left" },
  },
  {
    id: "traces",
    header: t("aiObservability.panels.topErrors.columns.traces"),
    accessorKey: "traces",
    size: 64,
    meta: { align: "right" },
  },
  {
    id: "last",
    header: t("aiObservability.panels.topErrors.columns.last"),
    accessorKey: "last_seen",
    size: COL.eventTime,
    meta: { align: "left" },
  },
];

/** One of the operations the message came from, and how many others: "chat gpt-4o +2". */
function where(row: { operation?: string | null; operations?: number }): string {
  const others = Number(row.operations) - 1;
  const op = row.operation || "—";
  return others > 0 ? `${op} +${others}` : op;
}

// A span name reads "{operation} {target}"; the target (tool, model) tells rows apart, so the operation clips first.
function whereParts(row: { operation?: string | null; operations?: number }): {
  op: string;
  target: string;
} {
  const text = where(row);
  const gap = text.indexOf(" ");
  return gap > 0
    ? { op: text.slice(0, gap), target: text.slice(gap + 1) }
    : { op: text, target: "" };
}

/** A row with no error text is named by the span that failed. */
function messageLabel(row: any): string {
  const message = String(row.message ?? "");
  return Number(row.described)
    ? message
    : t("aiObservability.panels.topErrors.failedSpan", { span: message || "—" });
}

function onRowClick(row: any) {
  emit("drill", {
    panel: props.panel,
    series: String(row.message ?? ""),
    atMicros: null,
    seriesSql: rowsMessageSql,
    seriesLabel: messageLabel(row),
  });
}

/** A failed schema read fails the table: grouping by span name alone would hide error text that exists. */
async function streamTextColumns(stream: string): Promise<Set<string>> {
  const schema = await getStream(stream, "traces", true);
  return textColumns(schema?.schema ?? []);
}

async function load() {
  const mine = ++seq;
  if (!props.streamName || !props.startTime || !props.endTime) return;
  loading.value = true;
  failed.value = false;
  cancelled.value = false;
  try {
    const errorMessage = errorMessageSql(await streamTextColumns(props.streamName));
    if (mine !== seq) return;
    const sql = renderPanelSql(props.panel.query.sql, {
      stream: props.streamName,
      startTime: props.startTime,
      endTime: props.endTime,
      interval: "",
      agentFilter: props.agentFilter,
      errorMessage,
    });
    const hits = (await executeQuery(sql, props.startTime, props.endTime)) as any[];
    if (mine !== seq) return;
    rows.value = hits;
    rowsMessageSql = errorMessage.message;
    landed = true;
  } catch (e) {
    if (mine !== seq) return;
    rows.value = [];
    failed.value = true;
    console.error(`[LLM panel ${props.panel.id}] fetch error`, e);
  } finally {
    if (mine === seq) loading.value = false;
  }
}

watch(() => [props.streamName, props.startTime, props.endTime, props.agentFilter], load, {
  immediate: true,
});
// A load still fetching the schema must not start its query after unmount.
onUnmounted(() => {
  seq++;
  cancelAll();
});
// The page's Cancel keeps the rows already shown.
useAiOnCancel(() => {
  seq++;
  cancelAll();
  if (loading.value && !landed) cancelled.value = true;
  loading.value = false;
});
</script>
