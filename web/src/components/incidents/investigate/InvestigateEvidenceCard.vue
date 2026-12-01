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
  <article
    class="rounded-surface border-border-default bg-surface-base flex min-w-0 flex-col gap-2 border p-3"
  >
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      <OButton
        variant="secondary"
        size="xs"
        :aria-label="t('alerts.incidents.investigate.inspectEvidence', { id: evidenceId })"
        @click="emit('inspect', evidenceId)"
      >
        {{ evidenceId }}
      </OButton>
      <OBadge
        v-if="citation"
        size="sm"
        shape="pill"
        :variant="supports ? 'default-soft' : 'error-soft'"
        :icon="supports ? 'add' : 'remove'"
        :aria-label="
          t(
            supports
              ? 'alerts.incidents.investigate.supports'
              : 'alerts.incidents.investigate.contradicts',
          )
        "
      />
      <span class="text-text-heading text-compact min-w-0 flex-1 font-semibold wrap-anywhere">{{
        title
      }}</span>
      <OBadge v-if="citation" variant="blue-soft" size="sm" shape="rounded">{{
        t("alerts.incidents.inspector.observed")
      }}</OBadge>
      <RespondAiBadge v-else :label="t('alerts.incidents.inspector.inferred')" />
    </div>
    <p v-if="description" class="text-text-body text-compact wrap-anywhere">
      {{ description }}
    </p>
    <p
      v-if="citation?.explained_by"
      class="text-text-secondary text-xs"
      data-test="incident-evidence-explained-by"
    >
      {{
        t("alerts.incidents.investigate.explainedBy", {
          id: `e${citation.explained_by.evidence_number}`,
        })
      }}
    </p>
    <p v-if="replayNotice" class="text-text-secondary text-xs" role="status">
      {{ replayNotice }}
    </p>
    <pre
      v-if="query"
      class="rounded-default border-border-default bg-surface-subtle text-text-body overflow-x-auto border p-2.5 font-mono text-xs wrap-anywhere whitespace-pre-wrap"
      >{{ query }}</pre>
    <div class="flex min-w-0 flex-wrap items-center justify-between gap-2">
      <span v-if="metadata" class="text-text-secondary text-xs wrap-anywhere">{{ metadata }}</span>
      <div class="ms-auto flex flex-wrap items-center gap-2">
        <OButton
          v-if="range && replayAllowed && runnableEvidence(target)"
          variant="outline"
          size="xs"
          icon-left="refresh"
          :loading="read.state === 'loading'"
          @click="rerun"
        >
          {{ t("alerts.incidents.investigate.rerun") }}
        </OButton>
        <RespondSegments
          v-if="canGrade && /^e[0-9]+$/i.test(evidenceId)"
          class="border-border-default shrink-0"
          :model-value="selectedGrade"
          :label="t('alerts.incidents.investigate.gradeEvidence')"
          :options="gradeOptions"
          :disabled="saving"
          @update:model-value="setGrade"
        />
        <OButton
          v-if="link"
          as="a"
          :href="link.href"
          variant="ghost"
          size="icon-xs-sq"
          icon-left="open-in-new"
          :aria-label="link.label"
          :title="link.label"
        />
      </div>
    </div>
    <div
      v-if="read.state === 'ready'"
      class="border-border-subtle text-text-secondary flex flex-wrap items-center gap-2 border-t pt-2 text-xs"
      role="status"
    >
      <strong class="text-text-heading">{{ t("alerts.incidents.inspector.rerun") }}</strong>
      <span>{{ resultCount }}</span>
      <span v-if="read.result.kind !== 'promql' && read.result.partial">{{
        t("alerts.incidents.inspector.partial")
      }}</span>
      <ul v-if="read.result.kind !== 'promql' && read.result.warnings.length" class="w-full">
        <li v-for="warning in read.result.warnings" :key="warning">{{ warning }}</li>
      </ul>
    </div>
    <AssistantResultTable
      v-if="textRows.length"
      :rows="textRows"
      :label="t('alerts.incidents.inspector.rerun')"
      data-test="incident-evidence-rerun-rows"
    />
    <ul v-if="metrics.length" class="text-text-secondary flex flex-col gap-1 text-xs">
      <li v-for="series in metrics" :key="series.name" class="flex items-center gap-2">
        <span v-if="series.name" class="min-w-0 flex-1 truncate">{{ series.name }}</span>
        <OSparkline :points="series.points" size="xs" />
        <span class="tabular-nums">{{ series.points.at(-1) }}</span>
      </li>
    </ul>
    <p v-if="read.state === 'error'" role="alert" class="text-status-error-text text-xs">
      {{ rerunError }}
    </p>
  </article>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { useRoute, useRouter } from "vue-router";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSparkline from "@/lib/data/Sparkline/OSparkline.vue";
import type {
  RcaCitation,
  RcaEvidenceEntry,
  RcaEvidenceTarget,
  RcaEvidenceVerdict,
  RcaUnverifiedCitation,
} from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { rcaEvidenceLink, rcaEvidenceQuery } from "@/utils/incidents/rcaEvidenceLinks";
import { rcaEvidenceTitle } from "@/utils/incidents/rcaSummary";
import { sqlSources } from "@/utils/logs/sqlSources";
import RespondAiBadge from "../respond/RespondAiBadge.vue";
import RespondSegments from "../respond/RespondSegments.vue";
import { evidenceGradeOptions, parseCapturedEvidenceSummary } from "./investigatePresentation";
import {
  evidenceResultRows,
  type EvidenceWindow,
  originalEvidenceWindow,
  runnableEvidence,
  useEvidenceRerun,
} from "./useEvidenceRerun";

const AssistantResultTable = defineAsyncComponent(
  () => import("@/components/ai-assistant/evidence/AssistantResultTable.vue"),
);

const props = defineProps<{
  entry?: RcaEvidenceEntry;
  inferred?: RcaUnverifiedCitation;
  fallbackWindow?: EvidenceWindow;
  citation?: RcaCitation;
  org: string;
  incident: string;
  timezone: string;
  grade?: string;
  canGrade: boolean;
  saving: boolean;
}>();
const emit = defineEmits<{
  inspect: [id: string];
  grade: [id: string, grade: RcaEvidenceVerdict];
}>();
const { t, n } = useI18nTyped();
const router = useRouter();
const route = useRoute();
const supports = computed(() => props.citation?.polarity === "supports");
const evidenceId = computed(
  () =>
    props.citation?.evidence_id ??
    props.inferred?.evidence_id ??
    props.entry?.ids[0] ??
    String(props.entry?.number ?? ""),
);
const title = computed(
  () =>
    props.citation?.title ||
    props.citation?.observation ||
    (props.entry ? rcaEvidenceTitle(props.entry) : props.inferred?.title || props.inferred?.tool),
);
const captured = computed(() => parseCapturedEvidenceSummary(props.entry?.result_summary ?? ""));
const description = computed(() => {
  if (props.inferred) {
    return (
      props.inferred.description ||
      t(`alerts.incidents.investigate.inferredEvidence.${props.inferred.reason}`)
    );
  }
  return (props.citation?.title && props.citation.observation) || captured.value.description;
});
const replayAllowed = computed(
  () => (props.entry?.replay_access?.status ?? "allowed") === "allowed",
);
const replayNotice = computed(() => {
  const access = props.entry?.replay_access;
  if (access?.status !== "denied") return "";
  const slots = access.denied_streams?.map(({ slot }) => `#${slot}`) ?? [];
  return slots.length
    ? t("alerts.incidents.inspector.deniedSlots", { slots: slots.join(", ") }, slots.length)
    : t("alerts.incidents.inspector.deniedUnknown");
});
const target = computed<RcaEvidenceTarget | undefined>(() => {
  if (props.entry) return props.entry.link;
  const query = props.inferred?.query;
  const window = props.fallbackWindow;
  if (!query || !window) return undefined;
  const tool = props.inferred?.tool;
  if (tool === "PrometheusQuery") {
    return {
      signal: "metrics",
      streams: [],
      promql: query,
      start_us: window.end_us,
      end_us: window.end_us,
    };
  }
  if (tool === "PrometheusRangeQuery" || tool === "PrometheusQueryRange") {
    return { signal: "metrics", streams: [], promql: query, ...window };
  }
  if (!/^(?:SELECT|WITH)\b/i.test(query.trimStart())) return undefined;

  // The citation has no recorded target. SearchSQL's default signal is logs.
  const { resolved, sources } = sqlSources(query);
  return resolved ? { signal: "logs", streams: sources, sql: query, ...window } : undefined;
});
const query = computed(
  () => (target.value && rcaEvidenceQuery(target.value)) || props.inferred?.query,
);
const range = computed(() => originalEvidenceWindow(target.value));
const metadata = computed(() => {
  const window = range.value;
  let time;
  if (window) {
    const date = (at: number) => respondTime(at, props.timezone, "d MMM");
    const start = respondTime(window.start_us, props.timezone, "d MMM HH:mm");
    const end = respondTime(
      window.end_us,
      props.timezone,
      date(window.start_us) === date(window.end_us) ? "HH:mm" : "d MMM HH:mm",
    );
    time =
      window.start_us === window.end_us
        ? start
        : t("alerts.incidents.v2.respond.timeRange", { from: start, to: end });
  }
  const matchCount = props.entry?.capture?.match_count;
  const count =
    matchCount === undefined
      ? captured.value.count
      : { value: matchCount, unit: "matches" as const };
  const countLabel = count?.unit === "matches" ? "matchCount" : count?.unit;
  const rowCount =
    count &&
    countLabel &&
    t(`alerts.incidents.inspector.${countLabel}`, { count: n(count.value) }, count.value);
  return [
    target.value?.streams.join(", "),
    time && props.inferred
      ? t("alerts.incidents.investigate.inferredEvidence.window", { time })
      : time,
    rowCount,
  ]
    .filter(Boolean)
    .join(" · ");
});
const link = computed(() => {
  if (!target.value) return null;
  const to = rcaEvidenceLink(target.value, props.org, {
    incident: props.incident,
    back: route.fullPath,
  });
  if (
    !to ||
    (typeof to.route !== "string" &&
      "name" in to.route &&
      to.route.name &&
      !router.hasRoute(to.route.name))
  )
    return null;
  return {
    href: router.resolve(to.route).href,
    label: t(`alerts.incidents.v2.respond.started.open.${to.page}`),
  };
});
const gradeOptions = computed(() => evidenceGradeOptions(t));
const selectedGrade = computed(
  () => gradeOptions.value.find(({ value }) => value === props.grade)?.value ?? "",
);
const { state: read, run } = useEvidenceRerun();
const resultCount = computed(() => {
  if (read.value.state !== "ready") return "";
  const { kind, count } = read.value.result;
  const label = { sql: "rows", traces: "traces", promql: "samples" } as const;
  return t(`alerts.incidents.inspector.${label[kind]}`, { count }, count);
});
const textRows = computed(() => evidenceResultRows(read.value));
const metrics = computed(() => {
  const state = read.value;
  if (state.state !== "ready" || state.result.kind !== "promql") return [];
  return state.result.series.flatMap((series) => {
    const points = series.values?.map(([, value]) => Number(value)).filter(Number.isFinite) ?? [];
    const name = Object.entries(series.metric ?? {})
      .map(([key, value]) => `${key}=${value}`)
      .join(", ");
    return points.length ? [{ name, points }] : [];
  });
});
const rerunError = computed(() => {
  if (read.value.state !== "error") return "";
  if (read.value.error !== "denied") return t(`alerts.incidents.inspector.${read.value.error}`);
  const streams = target.value?.streams ?? [];
  return streams.length
    ? t("alerts.incidents.inspector.denied", { stream: streams.join(", ") })
    : t("alerts.incidents.inspector.deniedUnknown");
});
function rerun() {
  if (target.value && range.value) void run(props.org, target.value, range.value);
}
function setGrade(value: RcaEvidenceVerdict | "") {
  if (value && !props.saving) emit("grade", evidenceId.value, value);
}
</script>
