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

<!-- New version vs the previous one over each version's first 3 hours. Observation only. -->
<template>
  <div
    v-if="visible"
    class="rounded-default border-border-default bg-card-glass-bg flex flex-col gap-2 border px-3.5 py-2.5"
    data-test="release-watch-card"
  >
    <div class="flex flex-wrap items-center gap-2">
      <OIcon name="rocket-launch" size="sm" class="text-text-secondary" />
      <span class="text-compact text-text-heading font-semibold">
        {{ t("releaseWatch.title", { agent: pair!.next.name, version: pair!.next.version }) }}
      </span>
      <!-- "No regression" is claimed only when every comparison could be made. -->
      <OBadge
        v-if="regressions || compared"
        :variant="regressions ? 'error-soft' : 'success-soft'"
        size="sm"
        data-test="release-watch-verdict"
      >
        {{
          regressions
            ? t("releaseWatch.regressions", { n: regressions }, regressions)
            : t("releaseWatch.clean")
        }}
      </OBadge>
      <LLMPartialChip v-if="partialReasons" :reasons="partialReasons" />
      <span class="text-2xs text-text-secondary">
        {{
          t("releaseWatch.firstSeen", {
            at: timestampToTimezoneDate(pair!.next.first_seen!, timezone, "MMM d HH:mm"),
          })
        }}
      </span>
      <!-- One group, so the two actions wrap together and keep one style. -->
      <div class="ms-auto flex shrink-0 items-center gap-2">
        <OButton
          variant="outline"
          size="sm"
          data-test="release-watch-open-compare"
          @click="emit('open-compare', pair!)"
        >
          {{ t("releaseWatch.openCompare") }}
        </OButton>
        <OButton variant="outline" size="sm" data-test="release-watch-mute" @click="mute">
          {{ t("releaseWatch.mute") }}
        </OButton>
      </div>
    </div>
    <span class="text-2xs text-text-secondary">
      {{
        t("releaseWatch.compared", {
          prev: pair!.prev.version,
          before: measures!.prev?.sessions ?? raw("—"),
          after: measures!.next?.sessions ?? raw("—"),
        })
      }}
    </span>
    <div class="flex flex-wrap gap-4">
      <div
        v-for="m in metrics"
        :key="m.id"
        class="flex flex-col"
        :data-test="`release-watch-${m.id}`"
      >
        <span class="text-2xs text-text-secondary font-semibold">{{
          t(`releaseWatch.metrics.${m.id}`)
        }}</span>
        <span class="text-compact text-text-body font-semibold">{{ format(m.id, m.after) }}</span>
        <span
          class="text-2xs"
          :class="m.verdict === 'regressed' ? 'text-error-600' : 'text-text-secondary'"
        >
          {{
            t("releaseWatch.was", {
              value: format(m.id, m.before),
              verdict:
                m.verdict === "unavailable" ? raw("—") : t(`releaseWatch.verdicts.${m.verdict}`),
            })
          }}
        </span>
      </div>
    </div>
    <span
      v-if="introduced.length"
      class="text-2xs text-text-secondary"
      data-test="release-watch-introduced"
    >
      {{
        t(
          "releaseWatch.introduced",
          { cls: introduced[0].cls, n: introduced[0].traces, prev: pair!.prev.version },
          introduced[0].traces,
        )
      }}
    </span>
  </div>
  <div
    v-else-if="mutedVisible"
    class="text-2xs text-text-secondary flex items-center gap-2"
    data-test="release-watch-muted"
  >
    <OIcon name="rocket-launch" size="sm" />
    <span>{{
      t("releaseWatch.muted", { agent: pair!.next.name, version: pair!.next.version })
    }}</span>
    <OButton variant="ghost" size="sm" data-test="release-watch-unmute" @click="unmute">
      {{ t("releaseWatch.unmute") }}
    </OButton>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import useStreams from "@/composables/useStreams";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";
import { useInsightsLoad } from "@/plugins/traces/composables/useInsightsLoad";
import LLMPartialChip from "@/plugins/traces/LLMPartialChip.vue";
import {
  DEFAULT_QUERY_ROWS,
  useLLMStreamQuery,
} from "@/plugins/traces/composables/useLLMStreamQuery";
import { quantizeRange } from "@/composables/query/queryClient";
import { formatTimeWithSuffix } from "@/utils/zincutils";
import { formatCost } from "@/utils/llmUtils";
import { timestampToTimezoneDate } from "@/utils/timezone";
import {
  WATCH_MIN_SESSIONS,
  WATCH_WINDOW_US,
  compareWindows,
  errorClass,
  introducedClasses,
  toMeasures,
  versionFailuresSql,
  versionWindowSql,
  watchPair,
  releaseWatchCache,
  releaseWatchMuteKey,
  type WatchMetric,
  type WindowMeasures,
} from "./releaseWatch";

const props = defineProps<{
  variants: GenAiAgentListItem[];
  stream: string;
  refreshKey?: number;
}>();
const emit = defineEmits<{
  (e: "open-compare", pair: { next: GenAiAgentListItem; prev: GenAiAgentListItem }): void;
}>();

const { t } = useI18nTyped();
const store = useStore();
const { getStream } = useStreams(t);
const { executeQuery, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });
const page = useInsightsLoad();
page.onEnd(stop);
onUnmounted(stop);
const timezone = computed(() => store.state.timezone || "UTC");

const pair = computed(() => watchPair(props.variants));
/** One comparison with all that is said about it, replaced as a whole. */
interface Watched {
  /** `pairKey` of the versions it compares. */
  pair: string;
  measures: { prev: WindowMeasures | null; next: WindowMeasures | null };
  metrics: WatchMetric[];
  introduced: Array<{ cls: string; traces: number }>;
  /** The new version's session count is missing or a lower bound, so it cannot hide the card. */
  nextUncertain: boolean;
  partialReasons: string[] | null;
}
const last = shallowRef<Watched | null>(null);
// The same pair keeps its numbers until new ones land; another pair never shows them.
const held = computed(() => (last.value?.pair === pairKey() ? last.value : null));
const measures = computed(() => held.value?.measures ?? null);
const metrics = computed(() => held.value?.metrics ?? []);
const introduced = computed(() => held.value?.introduced ?? []);
const partialReasons = computed(() => held.value?.partialReasons ?? null);
const muted = ref(false);
let seq = 0;
let lastRefreshKey = props.refreshKey;
// The last load wanted a comparison that has not landed.
let isOwed = false;

const muteKey = () =>
  pair.value
    ? releaseWatchMuteKey(
        store.state.selectedOrganization?.identifier ?? "",
        props.stream,
        pair.value.next,
      )
    : "";
const regressions = computed(() => metrics.value.filter((m) => m.verdict === "regressed").length);
const compared = computed(() => metrics.value.every((m) => m.verdict !== "unavailable"));
const enoughSessions = computed(
  () => held.value?.nextUncertain || (measures.value?.next?.sessions ?? 0) >= WATCH_MIN_SESSIONS,
);
const shown = computed(() => !!pair.value && !!measures.value && enoughSessions.value);
const visible = computed(() => shown.value && !muted.value);
const mutedVisible = computed(
  () => !!pair.value && muted.value && (measures.value === null || enoughSessions.value),
);

function format(id: WatchMetric["id"], v: number | null) {
  if (v === null) return raw("—");
  if (id === "failureRate") return raw(`${v.toFixed(1)}%`);
  if (id === "costPerSession") return raw(`$${formatCost(v)}`);
  return raw(formatTimeWithSuffix(v));
}

function mute() {
  muted.value = true;
  stop();
  try {
    localStorage.setItem(muteKey(), "1");
  } catch {
    // Storage unavailable: the mute lasts for this view.
  }
}

function unmute() {
  muted.value = false;
  try {
    localStorage.removeItem(muteKey());
  } catch {
    // Storage unavailable: nothing was stored.
  }
  if (measures.value === null) void load(true);
}

/** Drops the running comparison; the last one stays. */
function stop() {
  seq++;
  cancelAll();
}

// Each version's first WATCH_WINDOW_US, capped at now.
const windowOf = (v: GenAiAgentListItem) => {
  const start = v.first_seen ?? 0;
  return { start, end: Math.min(start + WATCH_WINDOW_US, Date.now() * 1000) };
};

/** `isPicked`: the user asks on the card; after a Cancel nothing else may, as the header could not stop it. */
async function load(isPicked = false) {
  if (seq > 0) cancelAll();
  const mine = ++seq;
  isOwed = false;
  const forced = props.refreshKey !== lastRefreshKey;
  lastRefreshKey = props.refreshKey;
  const p = pair.value;
  const asked = pairKey();
  if (!p || !props.stream) return;
  try {
    muted.value = localStorage.getItem(muteKey()) === "1";
  } catch {
    muted.value = false;
  }
  if (muted.value) {
    // Unmuting asks for what was not asked for meanwhile.
    last.value = null;
    return;
  }
  const wp = windowOf(p.prev);
  const wn = windowOf(p.next);
  const qp = quantizeRange(wp.start, wp.end);
  const qn = quantizeRange(wn.start, wn.end);
  const orgId = store.state.selectedOrganization?.identifier ?? "";
  const ck = JSON.stringify([
    orgId,
    props.stream,
    p.prev.name,
    p.prev.env ?? "",
    p.prev.version ?? "",
    p.prev.first_seen ?? 0,
    !!p.prev.tracks_subagents,
    p.prev.has_owner_column !== false,
    p.prev.has_env_column !== false,
    p.next.name,
    p.next.env ?? "",
    p.next.version ?? "",
    p.next.first_seen ?? 0,
    !!p.next.tracks_subagents,
    p.next.has_owner_column !== false,
    p.next.has_env_column !== false,
    qp.start,
    qp.end,
    qn.start,
    qn.end,
  ]);
  const cached = !forced ? releaseWatchCache.get(ck) : undefined;
  if (cached) {
    last.value = { ...cached, pair: asked, nextUncertain: false, partialReasons: null };
    return;
  }
  isOwed = true;
  if (page.isStopped() && !isPicked) return;
  const cacheGen = releaseWatchCache.getGeneration();
  const schema = await getStream(props.stream, "traces", true).catch(() => null);
  if (mine !== seq) return;
  const fields: string[] = (schema?.schema ?? []).map((f: any) => f.name);
  const hasMsg = fields.includes("status_message");
  let incomplete = false;
  const reasons = new Set<string>();
  const markIncomplete = (why: string[]) => {
    incomplete = true;
    why.forEach((reason) => reasons.add(reason));
  };
  // One failed query costs its own numbers, not the whole card.
  const run = async (sql: string, w: { start: number; end: number }) => {
    const answer: { rows: any[] | null; whole: boolean } = { rows: [], whole: true };
    if (!sql) return answer;
    const cutShort = (why: string[]) => {
      answer.whole = false;
      markIncomplete(why);
    };
    try {
      answer.rows = await executeQuery(sql, w.start, w.end, "traces", { onIncomplete: cutShort });
      // A full page may have left rows out, and nothing else tells.
      if (answer.rows.length >= DEFAULT_QUERY_ROWS) cutShort([]);
    } catch (e) {
      cutShort(e instanceof Error && e.message ? [e.message] : []);
      answer.rows = null;
    }
    return answer;
  };
  const [prevRow, nextRow, prevMsgs, nextMsgs] = await Promise.all([
    run(versionWindowSql(props.stream, p.prev), wp),
    run(versionWindowSql(props.stream, p.next), wn),
    run(versionFailuresSql(props.stream, p.prev, hasMsg), wp),
    run(versionFailuresSql(props.stream, p.next, hasMsg), wn),
  ]);
  if (mine !== seq) return;
  isOwed = false;
  const measuresOf = (answer: { rows: any[] | null }) =>
    answer.rows ? toMeasures(answer.rows[0]) : null;
  const [prevMeasures, newMeasures] = [measuresOf(prevRow), measuresOf(nextRow)];
  const nextMetrics = compareWindows(prevMeasures, newMeasures, prevRow.whole && nextRow.whole);
  // Without all of the previous version's messages an old failure would read as new.
  const nextIntroduced =
    prevMsgs.rows && prevMsgs.whole && nextMsgs.rows
      ? introducedClasses(
          prevMsgs.rows.map((r) => String(r.msg ?? "")),
          nextMsgs.rows.map((r) => String(r.msg ?? "")),
          errorClass,
        )
      : [];
  if (schema !== null && !incomplete && prevMeasures && newMeasures) {
    releaseWatchCache.set(
      ck,
      {
        measures: { prev: prevMeasures, next: newMeasures },
        metrics: nextMetrics,
        introduced: nextIntroduced,
      },
      cacheGen,
    );
  }
  last.value = {
    pair: asked,
    measures: { prev: prevMeasures, next: newMeasures },
    metrics: nextMetrics,
    introduced: nextIntroduced,
    nextUncertain: !nextRow.whole,
    partialReasons: incomplete ? [...reasons] : null,
  };
}

function pairKey() {
  const p = pair.value;
  return JSON.stringify([
    p?.next.name,
    p?.next.env,
    p?.next.version,
    p?.next.first_seen,
    !!p?.next.tracks_subagents,
    p?.next.has_owner_column !== false,
    p?.next.has_env_column !== false,
    p?.prev.name,
    p?.prev.env,
    p?.prev.version,
    p?.prev.first_seen,
    !!p?.prev.tracks_subagents,
    p?.prev.has_owner_column !== false,
    p?.prev.has_env_column !== false,
    props.stream,
    store.state.selectedOrganization?.identifier,
  ]);
}

// Keyed by both variants' identity and first_seen so a rollout update or env switch reloads cleanly.
watch([pairKey, () => props.refreshKey], () => load(), { immediate: true });
// The next load asks for what a Cancel stopped or kept from starting.
watch(page.isStopped, (isStopped) => {
  if (!isStopped && isOwed) void load();
});
</script>
