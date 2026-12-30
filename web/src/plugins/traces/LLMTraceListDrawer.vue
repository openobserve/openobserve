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
  <ODrawer
    :open="open"
    side="right"
    size="xl"
    bleed
    :title="title"
    :sub-title="shownSubtitle"
    :primary-button-label="canFilter ? t('llmInsightsDrill.filterToThis') : undefined"
    primary-button-data-test="llm-trace-list-filter"
    :secondary-button-label="t('traces.openInTraces')"
    data-test="llm-trace-list-drawer"
    @update:open="(v: boolean) => emit('update:open', v)"
    @click:primary="emit('filter', selection?.seriesValue ?? '')"
    @click:secondary="emit('open-in-traces')"
  >
    <div class="flex h-full min-h-0 flex-col">
      <OTable
        :data="rows"
        :columns="columns"
        row-key="trace_id"
        :loading="loading"
        :loading-reset-key="selection"
        :show-global-filter="false"
        :default-columns="false"
        pagination="none"
        :empty-message="
          shown?.failed ? t('llmInsightsDrill.loadFailed') : t('llmInsightsDrill.empty')
        "
        data-test="llm-trace-list-table"
        @row-click="(row: any) => emit('view-trace', String(row.trace_id))"
      >
        <template #cell-trace="{ row }">
          <div class="flex min-w-0 flex-col">
            <OTruncatedText class="text-text-body text-compact">
              {{ row.question || row.trace_id }}
            </OTruncatedText>
            <span class="text-2xs text-text-secondary">
              {{ timestampToTimezoneDate(row.ts, timezone, rowTimeFormat) }}
              <template v-if="row.model"> · {{ row.model }}</template>
            </span>
          </div>
        </template>
        <template #cell-status="{ row }">
          <OTag type="sessionStatus" :value="row.status" />
        </template>
        <template #cell-cost="{ row }">
          {{ row.cost > 0 ? `$${formatCost(Number(row.cost))}` : "—" }}
        </template>
        <template #cell-duration="{ row }">
          {{ formatTimeWithSuffix(Number(row.duration_ns) / 1000) }}
        </template>
      </OTable>
    </div>
  </ODrawer>
</template>

<script lang="ts" setup>
import { formatCost } from "@/utils/llmUtils";
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { useStore } from "vuex";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { formatTimeWithSuffix } from "@/utils/zincutils";
import { useLLMStreamQuery } from "./composables/useLLMStreamQuery";
import { messagesFromInput } from "./threadView.utils";
import { traceStatus } from "./llmTraceOutcome";
import { MODEL_SERIES_SQL } from "./config/llmInsightsPanels";
import {
  loadTraceList,
  TRACE_LIST_LIMIT,
  traceRowTimeFormat,
  type TraceListSelection,
  whileCurrent,
} from "./llmInsightsDrill";

const props = defineProps<{
  open: boolean;
  stream: string;
  /** The page's bare scope predicate (agent + filters). */
  scope: string;
  selection: TraceListSelection | null;
  title: I18nText;
  subtitle?: I18nText;
}>();
const emit = defineEmits<{
  (e: "update:open", value: boolean): void;
  (e: "view-trace", traceId: string): void;
  (e: "filter", model: string): void;
  (e: "open-in-traces"): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const timezone = computed(() => store.state.timezone || "UTC");
const rowTimeFormat = computed(() => traceRowTimeFormat(props.selection, timezone.value));
const { executeQuery, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });

// The last answer with the selection it is for: another selection shows none of it.
const last = shallowRef<{ of: TraceListSelection; rows: any[]; failed: boolean } | null>(null);
const shown = computed(() => (last.value?.of === props.selection ? last.value : null));
const rows = computed(() => shown.value?.rows ?? []);
const loading = ref(false);
let seq = 0;

const shownSubtitle = computed(() =>
  rows.value.length >= TRACE_LIST_LIMIT
    ? t("llmInsightsDrill.capped", { n: TRACE_LIST_LIMIT, window: props.subtitle ?? "" })
    : props.subtitle,
);

const canFilter = computed(
  () => props.selection?.seriesSql === MODEL_SERIES_SQL && !!props.selection?.seriesValue,
);

const columns: OTableColumnDef[] = [
  {
    id: "trace",
    header: t("llmInsightsDrill.trace"),
    meta: { align: "left", flex: true, autoWidth: true },
  },
  {
    id: "status",
    header: t("common.status"),
    accessorKey: "status",
    size: COL.status,
    meta: { align: "left" },
  },
  { id: "cost", header: t("llmInsightsDrill.cost"), size: COL.price, meta: { align: "right" } },
  {
    id: "duration",
    header: t("llmInsightsDrill.duration"),
    size: COL.duration,
    meta: { align: "right" },
  },
];

function firstQuestion(input: unknown): string {
  return messagesFromInput(input).find((m) => m.role === "user" && m.content)?.content ?? "";
}

/** Grouping every span by trace runs out of memory on a long window, so the list reads only the traces that can rank. */
function traceRows(sel: TraceListSelection, mine: number): Promise<any[]> {
  return loadTraceList(
    props.stream,
    sel,
    props.scope,
    whileCurrent(
      () => mine === seq,
      (sql, rejectIncomplete) =>
        executeQuery(sql, sel.startTime, sel.endTime, "traces", { rejectIncomplete }) as Promise<
          any[]
        >,
    ),
  );
}

async function load() {
  const sel = props.selection;
  if (seq > 0) cancelAll();
  const mine = ++seq;
  if (!props.open || !sel || !props.stream) {
    loading.value = false;
    return;
  }
  loading.value = true;
  try {
    const hits = await traceRows(sel, mine);
    if (mine !== seq) return;
    const answered = hits.map((h) => ({
      ...h,
      question: firstQuestion(h.input),
      status: traceStatus(h.error_spans),
    }));
    last.value = { of: sel, rows: answered, failed: false };
  } catch (e) {
    if (mine !== seq) return;
    last.value = { of: sel, rows: [], failed: true };
    console.error("[LLM trace list] fetch error", e);
  } finally {
    if (mine === seq) loading.value = false;
  }
}

watch(() => [props.open, props.selection, props.scope, props.stream], load, { immediate: true });
onBeforeUnmount(() => {
  seq++;
  cancelAll();
});
</script>
