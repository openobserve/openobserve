<!-- Copyright 2026 OpenObserve Inc. -->
<template>
  <AiCancelView
    :is-loading="loading"
    :view-key="[streamName, window, prompt.name, version.version]"
    @refresh="refresh"
  >
    <div class="flex flex-col gap-5" data-test="prompt-traffic-panel">
      <div class="flex flex-wrap items-center justify-end gap-2">
        <OSelect
          v-model="streamName"
          :options="streamOptions"
          label-key="label"
          value-key="value"
          :placeholder="t('aiObservability.promptManagement.traceStream')"
          searchable
          width="sm"
          data-test="prompt-traffic-stream"
        />
        <OSelect
          v-model="window"
          :options="windowOptions"
          label-key="label"
          value-key="value"
          width="xs"
          data-test="prompt-traffic-window"
        />
        <AiRefreshControls
          data-test="prompt-traffic"
          in-drawer
          :is-loading="loading"
          :last-run-at="lastRunAt"
          @refresh="refresh"
          @cancel="cancel"
        />
      </div>

      <OEmptyState
        v-if="error"
        preset="load-error"
        size="block"
        :description="raw(error)"
        @action="refresh"
      />
      <OEmptyState
        v-else-if="!streamName"
        size="block"
        :title="t('aiObservability.promptManagement.selectTraceStream')"
      />

      <AiCancelGate v-else size="block" data-test="prompt-traffic-cancelled">
        <OEmptyState
          v-if="noTraffic"
          size="block"
          illustration="no-results"
          :title="t('aiObservability.promptManagement.noTraffic')"
          data-test="prompt-traffic-empty"
        />
        <template v-else>
          <OSkeleton v-if="loading && !isDesktop" class="h-20" />
          <ODescriptionList v-else-if="!isDesktop" dense data-test="prompt-traffic-stats">
            <ODescriptionItem v-for="card in cards" :key="card.key" :label="card.label">{{
              card.value
            }}</ODescriptionItem>
          </ODescriptionList>
          <OStatStrip
            v-else
            :items="cards"
            :loading="loading"
            inline
            data-test="prompt-traffic-stats"
          />

          <section>
            <h4 class="text-text-heading mb-2 text-sm font-semibold">
              {{ t("aiObservability.promptManagement.byLabelAndModel") }}
            </h4>
            <OTable
              :data="breakdown"
              :columns="breakdownColumns"
              :row-key="(row) => JSON.stringify([row.label, row.model])"
              :show-global-filter="false"
              pagination="none"
              :fill-height="false"
              :default-columns="false"
              :loading="loading"
              data-test="prompt-traffic-breakdown"
            />
          </section>

          <section>
            <h4 class="text-text-heading mb-2 text-sm font-semibold">
              {{ t("aiObservability.promptManagement.recentAttributedCalls") }}
            </h4>
            <OTable
              :data="recent"
              :columns="recentColumns"
              row-key="id"
              :show-global-filter="false"
              :show-footer="false"
              :page-size="20"
              :loading="loading"
              data-test="prompt-traffic-recent"
              @row-click="openTrace"
            >
              <template #cell-scores="{ row }">
                <OTruncatedText
                  v-if="row.scores.length"
                  as="div"
                  class="flex flex-wrap gap-1"
                  :tooltip="scoresText(row.scores)"
                >
                  <OTag
                    v-for="score in row.scores"
                    :key="`${score.name}-${score.value}`"
                    variant="default-soft"
                  >
                    {{ score.name }}: {{ score.value }}
                  </OTag>
                </OTruncatedText>
                <span v-else class="text-text-secondary">{{ raw("—") }}</span>
              </template>
            </OTable>
          </section>
        </template>

        <section>
          <h4 class="text-text-heading mb-2 inline-flex items-center gap-1 text-sm font-semibold">
            {{ t("aiObservability.promptManagement.experimentEvidence") }}
            <span class="text-text-secondary inline-flex" data-test="prompt-traffic-evidence-info">
              <OIcon name="info-outline" size="xs" />
              <OTooltip :content="t('aiObservability.promptManagement.contentMatchHelp')" />
            </span>
          </h4>
          <div v-if="!evidence.length" class="text-text-secondary text-xs">
            {{ t("aiObservability.promptManagement.noExperimentEvidence") }}
          </div>
          <article
            v-for="entry in evidence"
            :key="entry.experiment.id"
            class="border-b-border-default flex items-center gap-2 border-b py-2 text-xs"
          >
            <OTruncatedText class="text-text-heading flex-1 font-medium">{{
              entry.experiment.name
            }}</OTruncatedText>
            <OTag v-if="entry.kind === 'content_match'" variant="default-soft">
              {{ t("aiObservability.promptManagement.contentMatch") }}
            </OTag>
            <span class="text-text-secondary">{{ entry.experiment.status }}</span>
          </article>
        </section>
      </AiCancelGate>
    </div>
  </AiCancelView>
</template>

<script setup lang="ts">
import { formatCost, LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";
import { computed, onMounted, ref, toRef, watch } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import AiCancelView from "@/enterprise/components/AIObservability/AiCancelView.vue";
import AiCancelGate from "@/enterprise/components/AIObservability/AiCancelGate.vue";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import useStreams from "@/composables/useStreams";
import {
  busiestAgentStream,
  lastTrafficByStream,
} from "@/enterprise/composables/useLlmTraceStreams";
import { useI18nTyped, raw } from "@/types/i18n";
import { timestampToTimezoneDate } from "@/utils/timezone";
import type { Prompt, PromptVersion } from "@/services/llm-prompts.service";
import {
  usePromptAnalytics,
  type PromptAnalyticsWindow,
  type PromptTrafficRow,
} from "./usePromptAnalytics";

const props = defineProps<{
  orgId: string;
  prompt: Prompt;
  version: PromptVersion;
}>();

const store = useStore();
const router = useRouter();
const { t } = useI18nTyped();
const { isDesktop } = useBreakpoint();
const { getStreams } = useStreams(t);
const streamName = ref("");
const window = ref<PromptAnalyticsWindow>("24h");
const promptRef = toRef(props, "prompt");
const versionRef = toRef(props, "version");
const isLlmStream = computed(() =>
  (store.state.streams?.traces?.list ?? []).some(
    (stream: { name: string; settings?: { is_llm_stream?: boolean } }) =>
      stream.name === streamName.value && stream.settings?.is_llm_stream === true,
  ),
);
const {
  kpis,
  breakdown,
  recent,
  evidence,
  loading,
  lastRunAt,
  error,
  loadTraffic,
  loadExperimentEvidence,
  cancel,
} = usePromptAnalytics(promptRef, versionRef, streamName, window, isLlmStream);

// One empty state instead of zero stats over two empty tables; experiment evidence stays below it.
const noTraffic = computed(
  () => !loading.value && lastRunAt.value !== null && kpis.value.calls === 0,
);

const streamOptions = computed(() =>
  (store.state.streams?.traces?.list ?? []).map((stream: { name: string }) => ({
    label: raw(stream.name),
    value: stream.name,
  })),
);
const windowOptions = [
  { label: raw("24h"), value: "24h" },
  { label: raw("7d"), value: "7d" },
  { label: raw("30d"), value: "30d" },
];
const cards = computed(() => [
  {
    key: "calls",
    label: t("aiObservability.promptManagement.calls"),
    value: kpis.value.calls.toLocaleString(),
  },
  {
    key: "errorRate",
    label: t("aiObservability.promptManagement.errorRate"),
    value: kpis.value.errorRate == null ? "—" : `${kpis.value.errorRate.toFixed(1)}%`,
  },
  {
    key: "p50Latency",
    label: t("aiObservability.promptManagement.p50Latency"),
    value: kpis.value.p50LatencyMs == null ? "—" : `${kpis.value.p50LatencyMs.toFixed(0)} ms`,
  },
  {
    key: "p95Latency",
    label: t("aiObservability.promptManagement.p95Latency"),
    value: kpis.value.p95LatencyMs == null ? "—" : `${kpis.value.p95LatencyMs.toFixed(0)} ms`,
  },
  {
    key: "cost",
    label: t("aiObservability.promptManagement.cost"),
    value: kpis.value.cost === null ? "—" : `$${formatCost(kpis.value.cost)}`,
  },
]);
function displayMilliseconds(value: unknown): string {
  if (value == null || value === "") return "—";
  const milliseconds = Number(value);
  return Number.isFinite(milliseconds) ? milliseconds.toFixed(0) : "—";
}
function displayCost(value: unknown): string {
  if (value == null || value === "") return "—";
  const cost = Number(value);
  return Number.isFinite(cost) ? `$${formatCost(cost)}` : "—";
}
// The chips hold no separators in their text, so the cut-cell tooltip spells them out.
function scoresText(scores: PromptTrafficRow["scores"]) {
  return raw(scores.map((score) => `${score.name}: ${score.value}`).join(", "));
}
const breakdownColumns: OTableColumnDef[] = [
  { id: "label", header: t("aiObservability.promptManagement.label"), accessorKey: "label" },
  { id: "model", header: t("aiObservability.promptManagement.model"), accessorKey: "model" },
  { id: "calls", header: t("aiObservability.promptManagement.calls"), accessorKey: "calls" },
  { id: "errors", header: t("aiObservability.promptManagement.errors"), accessorKey: "errors" },
  {
    id: "p50_latency_ms",
    header: t("aiObservability.promptManagement.p50Milliseconds"),
    accessorFn: (row: Record<string, unknown>) => displayMilliseconds(row.p50_latency_ms),
  },
  {
    id: "p95_latency_ms",
    header: t("aiObservability.promptManagement.p95Milliseconds"),
    accessorFn: (row: Record<string, unknown>) => displayMilliseconds(row.p95_latency_ms),
  },
  {
    id: "cost",
    header: t("aiObservability.promptManagement.cost"),
    accessorFn: (row: Record<string, unknown>) => displayCost(row.cost),
  },
];
const recentColumns: OTableColumnDef[] = [
  {
    id: "timestamp",
    header: t("aiObservability.promptManagement.time"),
    size: COL.eventTime,
    accessorFn: (row: PromptTrafficRow) => {
      const timestampUs = Number(row.timestamp);
      return Number.isFinite(timestampUs)
        ? timestampToTimezoneDate(timestampUs / 1_000, store.state.timezone, LLM_EVENT_TIME_FORMAT)
        : "—";
    },
  },
  { id: "model", header: t("aiObservability.promptManagement.model"), accessorKey: "model" },
  { id: "label", header: t("aiObservability.promptManagement.label"), accessorKey: "label" },
  { id: "status", header: t("aiObservability.promptManagement.status"), accessorKey: "status" },
  {
    id: "latencyMs",
    header: t("aiObservability.promptManagement.latencyMilliseconds"),
    accessorFn: (row: PromptTrafficRow) => displayMilliseconds(row.latencyMs),
  },
  {
    id: "cost",
    header: t("aiObservability.promptManagement.cost"),
    accessorFn: (row: PromptTrafficRow) => displayCost(row.cost),
  },
  {
    id: "scores",
    header: t("aiObservability.promptManagement.latestScores"),
    accessorKey: "scores",
  },
];

// A new tab keeps the drawer on this prompt version; the window only has to contain the trace.
function openTrace(row: PromptTrafficRow) {
  const timestampUs = Number(row.timestamp);
  if (!row.traceId || !Number.isFinite(timestampUs)) return;
  const padding = 3_600_000_000;
  const { href } = router.resolve({
    name: "traceDetails",
    query: {
      org_identifier: props.orgId,
      stream: streamName.value,
      trace_id: row.traceId,
      ...(row.spanId ? { span_id: row.spanId } : {}),
      from: String(timestampUs - padding),
      to: String(timestampUs + padding),
    },
  });
  globalThis.open(href, "_blank", "noopener,noreferrer");
}

async function refresh() {
  await getStreams("traces", false, false, true).catch(() => null);
  await Promise.all([loadTraffic(), loadExperimentEvidence(props.orgId)]);
}

onMounted(async () => {
  await getStreams("traces", false, false).catch(() => null);
  if (!streamName.value && streamOptions.value.length) {
    const llmStreams = (
      (store.state.streams?.traces?.list ?? []) as Array<{
        name: string;
        settings?: { is_llm_stream?: boolean };
        stats?: { doc_time_max?: number };
      }>
    ).filter((stream) => stream.settings?.is_llm_stream !== false);
    const busiest = await busiestAgentStream(
      props.orgId,
      llmStreams.map((stream) => stream.name),
      lastTrafficByStream(llmStreams),
    );
    // A stream the user picked while the busiest one was being looked up stays.
    if (!streamName.value) streamName.value = busiest || streamOptions.value[0].value;
  }
  await loadExperimentEvidence(props.orgId).catch(() => null);
});
watch(
  () => [props.version.id, props.orgId],
  () => loadExperimentEvidence(props.orgId),
);
</script>
