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

<!--
  Thread view — chat-style projection of an LLM trace.

    - Classify spans by `gen_ai_operation_name`
    - Render the trace summary chip-bar (turn count, total duration, cost,
      model, tool calls, errors)
    - Empty + skeleton states
-->
<template>
  <div class="thread-view bg-surface-base flex h-full w-full flex-col">
    <!-- Summary toolbar — sidebar-style badge chips. Hidden in the Session
         Detail Pretty view (those metrics already show in the KPI cards). -->
    <div
      v-if="props.showSummary"
      class="thread-summary bg-surface-base border-border-default flex flex-wrap items-center gap-[0.4rem] border-b px-4 py-2"
    >
      <OTag
        type="metricChip"
        class="thread-chip thread-chip--steps bg-surface-base! border-border-default rounded-default! text-text-body! border-s-thread-rail-warning! h-6.5! border border-s-3! px-2.5! py-0! text-xs!"
      >
        <template #icon><OIcon name="stars" size="xs" /></template>
        <OTooltip :content="t('traces.threadView.llmStep', { n: summary.turnCount })" />
        <span
          class="thread-chip__label text-text-secondary text-2xs me-[0.3125rem] font-medium tracking-normal"
          >{{ t("traces.threadView.steps") }}</span
        >
        <span class="thread-chip__value text-text-body text-xs font-semibold">{{
          summary.turnCount
        }}</span>
      </OTag>

      <OTag
        type="metricChip"
        class="thread-chip thread-chip--tools bg-surface-base! border-border-default rounded-default! text-text-body! border-s-thread-rail-info! h-6.5! border border-s-3! px-2.5! py-0! text-xs!"
      >
        <template #icon><OIcon name="build" size="xs" /></template>
        <span
          class="thread-chip__label text-text-secondary text-2xs me-[0.3125rem] font-medium tracking-normal"
          >{{ t("traces.threadView.tools") }}</span
        >
        <span class="thread-chip__value text-text-body text-xs font-semibold">{{
          summary.toolCallCount
        }}</span>
      </OTag>

      <OTag
        type="metricChip"
        class="thread-chip thread-chip--duration bg-surface-base! border-border-default rounded-default! text-text-body! border-s-thread-rail-neutral! h-6.5! border border-s-3! px-2.5! py-0! text-xs!"
      >
        <template #icon><OIcon name="schedule" size="xs" /></template>
        <span
          class="thread-chip__label text-text-secondary text-2xs me-[0.3125rem] font-medium tracking-normal"
          >{{ t("traces.threadView.duration") }}</span
        >
        <span class="thread-chip__value text-text-body text-xs font-semibold">
          {{ formatTraceDuration(summary.totalDurationNs / 1000) }}
        </span>
      </OTag>

      <OTag
        type="metricChip"
        class="thread-chip thread-chip--cost bg-surface-base! border-border-default rounded-default! text-text-body! border-s-success-600! h-6.5! border border-s-3! px-2.5! py-0! text-xs!"
      >
        <template #icon><OIcon name="payments" size="xs" /></template>
        <span
          class="thread-chip__label text-text-secondary text-2xs me-[0.3125rem] font-medium tracking-normal"
          >{{ t("traces.threadView.cost") }}</span
        >
        <span class="thread-chip__value text-text-body text-xs font-semibold">
          {{ formatCost(summary.totalCost) }}
        </span>
      </OTag>

      <OTag
        v-if="summary.dominantModel"
        type="metricChip"
        class="thread-chip thread-chip--model bg-surface-base! border-border-default rounded-default! text-text-body! border-s-trace-thread-model! dark:border-s-trace-thread-model-strong! h-6.5! border border-s-3! px-2.5! py-0! text-xs!"
      >
        <template #icon><OIcon name="bolt" size="xs" /></template>
        <OTooltip :content="raw(summary.dominantModel)" />
        <span
          class="thread-chip__label text-text-secondary text-2xs me-[0.3125rem] font-medium tracking-normal"
          >{{ t("traces.threadView.model") }}</span
        >
        <span class="thread-chip__value text-text-body text-xs font-semibold">{{
          summary.dominantModel
        }}</span>
      </OTag>

      <!-- Errors filters the thread to the turns with a failed call. -->
      <OTag
        v-if="summary.errorCount > 0"
        type="metricChip"
        :clickable="failedTurnCount > 0"
        :aria-pressed="failedTurnCount > 0 ? errorsOnly : undefined"
        data-test="thread-errors-filter"
        class="thread-chip thread-chip--error bg-surface-base! border-border-default rounded-default! text-text-body! border-s-error-600! h-6.5! border border-s-3! px-2.5! py-0! text-xs!"
        :class="{ 'outline-status-error-text outline-2': errorsOnly }"
        @click="toggleErrorsOnly"
      >
        <template #icon><OIcon name="error-outline" size="xs" /></template>
        <span
          class="thread-chip__label text-text-secondary text-2xs me-[0.3125rem] font-medium tracking-normal"
          >{{ t("traces.threadView.errors") }}</span
        >
        <span
          class="thread-chip__value thread-chip__value--error text-error-600 text-xs font-semibold"
          >{{ summary.errorCount }}</span
        >
      </OTag>
    </div>

    <!-- Body -->
    <!-- A host that knows the turns some other way shows them instead of an empty thread. -->
    <slot
      v-if="(!props.spans || props.spans.length === 0 || turns.length === 0) && slots.empty"
      name="empty"
    />
    <OEmptyState
      v-else-if="!props.spans || props.spans.length === 0"
      size="hero"
      illustration="trace"
      class="min-h-0 flex-1"
      data-test="thread-view-no-spans"
      :title="t('traces.threadView.noSpansLoaded')"
    />
    <OEmptyState
      v-else-if="turns.length === 0"
      size="hero"
      illustration="trace"
      class="min-h-0 flex-1"
      data-test="thread-view-no-turns"
    >
      <template #title>
        <!-- Single inline span: the message, the <code> token and the period must
           flow as one text run. As separate flex items the browser strips the
           whitespace between them, dropping the space after "with". The space is
           concatenated into the interpolation so no template-whitespace
           collapsing (or formatter re-wrap) can drop it. -->
        <span>
          {{ t("traces.threadView.noLlmTurns") + " " }}
          <code class="text-text-body font-mono">{{ raw("gen_ai.operation.name = chat") }}</code
          >.
        </span>
      </template>
    </OEmptyState>
    <div
      v-else
      ref="threadBodyRef"
      class="thread-scroll-body bg-surface-base flex-1 overflow-auto px-4 py-3"
    >
      <div
        v-if="errorsOnly"
        class="text-text-secondary mb-2 text-center text-xs"
        data-test="thread-errors-hidden-note"
      >
        {{
          t("traces.threadView.turnsWithoutErrorsHidden", { n: hiddenTurnCount }, hiddenTurnCount)
        }}
      </div>
      <!-- System prompt (global — identical across traces in a session). -->
      <div
        v-if="head.systemPrompt"
        class="thread-system border-border-default border-s-trace-thread-model rounded-default bg-surface-base dark:border-s-trace-thread-model-strong mb-4 overflow-hidden border border-s-3"
      >
        <div
          role="button"
          tabindex="0"
          :aria-expanded="showSystemFull"
          data-test="thread-system-toggle"
          class="thread-system__head focus-visible:ring-accent hover:bg-trace-thread-model/4 dark:hover:bg-trace-thread-model/8 flex cursor-pointer items-center gap-2.5 px-3 py-2 transition-all duration-120 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
          @click="showSystemFull = !showSystemFull"
          @keydown.enter.self.prevent="showSystemFull = !showSystemFull"
          @keydown.space.self.prevent="showSystemFull = !showSystemFull"
        >
          <span
            class="thread-system__badge text-trace-thread-model rounded-default text-2xs bg-trace-thread-model/10 dark:bg-trace-thread-model/18 dark:text-trace-thread-model-strong inline-flex shrink-0 items-center px-2 py-[0.15rem] font-semibold tracking-[0.02rem]"
          >
            <OIcon name="settings" size="xs" class="me-1" />
            {{ t("traces.threadView.system") }}
          </span>
          <OTruncatedText
            v-if="!showSystemFull"
            :tooltip="false"
            class="thread-system__preview text-compact text-text-secondary flex-1"
          >
            {{ truncate(head.systemPrompt, 160) }}
          </OTruncatedText>
          <span v-else class="flex-1" />
          <span
            class="thread-system__toggle text-theme-accent inline-flex shrink-0 items-center gap-[0.15rem] text-xs font-medium"
          >
            <OIcon :name="showSystemFull ? 'expand-less' : 'expand-more'" size="sm" />
          </span>
        </div>
        <div
          v-if="showSystemFull"
          class="thread-system__content border-border-default bg-surface-base text-compact text-text-secondary max-h-90 overflow-auto border-t px-3.5 py-3 leading-[1.55] break-words whitespace-pre-wrap"
        >
          {{ head.systemPrompt }}
        </div>
      </div>

      <template v-for="(group, groupIndex) in displayGroups" :key="group.traceId">
        <!-- Hint about historical user messages from prior traces in the
             same session — these are answered in earlier traces. -->
        <div
          v-if="group.historicalUserCount > 0"
          class="thread-prior rounded-default border-border-default text-text-muted mb-2 flex items-center gap-2 border border-dashed px-3 py-[0.4rem] text-xs"
        >
          <span>{{ t("traces.threadView.historicalIcon") }}</span>
          <span>
            {{ t("traces.threadView.historicalMessage", { count: group.historicalUserCount }) }}
          </span>
        </div>

        <!-- This group's user query. -->
        <div
          v-if="group.userQuery"
          class="thread-bubble thread-bubble--user thread-user-row rounded-default text-text-body border-trace-thread-user-border bg-trace-thread-user dark:border-thread-bubble-border-dark ms-auto mb-4 flex w-fit max-w-[min(40rem,75%)] items-start gap-2.5 border px-3.5 py-2.5 text-sm leading-normal break-words whitespace-pre-wrap shadow-xs dark:shadow-white/8"
        >
          <div
            aria-hidden="true"
            class="thread-user-avatar text-2xs bg-trace-thread-user-avatar inline-flex h-6 w-6 shrink-0 cursor-default items-center justify-center rounded-full font-bold text-white"
          >
            <OIcon name="person" size="sm" />
            <OTooltip
              :content="group.userId ? raw(group.userId) : t('traces.threadView.user')"
              side="bottom"
              align="center"
              :side-offset="6"
            />
          </div>
          <span class="sr-only">{{
            group.userId
              ? t("llmObservability.threadView.userNamed", { user: raw(group.userId) })
              : t("traces.threadView.user")
          }}</span>
          <div class="thread-user-row__text min-w-0 flex-1 self-center">
            <div
              :class="{ 'line-clamp-6': isClamped(`u-${group.traceId}`, group.userQuery) }"
              v-text="group.userQuery"
            />
            <div v-if="isLong(group.userQuery)" class="mt-1 text-xs">
              <OButton
                variant="link"
                :data-test="`thread-more-u-${group.traceId}`"
                @click="toggle(`u-${group.traceId}`)"
              >
                {{ moreLabel(`u-${group.traceId}`) }}
              </OButton>
            </div>
          </div>
        </div>

        <!-- Timeline rail of turns. -->
        <div class="thread-rail relative ps-0">
          <ApproachingRow
            v-for="(turn, turnIndex) in shownTurns(group)"
            :id="turnIndex === 0 ? turnAnchor(group.traceId) : undefined"
            :key="turnKey(turn)"
            v-slot="{ filled }"
            :rows="approachingRows"
            :eager="groupIndex + turnIndex < EAGER_TURNS || turnKey(turn) === lastTurnKey"
            class="thread-turn before:bg-border-default relative flex gap-3.5 pb-4 before:absolute before:top-[1.875rem] before:bottom-0 before:left-3.5 before:w-0.5 before:rounded-full before:content-[''] last:before:hidden"
          >
            <div
              aria-hidden="true"
              class="thread-turn__avatar text-trace-thread-model border-trace-thread-model/25 bg-trace-thread-avatar-wash ring-surface-base dark:border-trace-thread-model/40 dark:bg-trace-thread-model/16 dark:text-trace-thread-model-strong relative z-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border ring-4"
            >
              <OIcon name="smart-toy" size="xs" />
            </div>
            <div class="thread-turn__body flex min-w-0 flex-1 flex-col gap-2">
              <span class="sr-only">{{ t("llmObservability.threadView.assistant") }}</span>
              <div
                v-if="!filled"
                class="line-clamp-6 text-sm leading-normal break-words whitespace-pre-wrap"
                data-test="thread-turn-preview"
              >
                {{ turnPreview(turn, modelName(turn.span), painted) }}
              </div>
              <template v-else>
                <!-- Genuine follow-up user message(s). -->
                <div
                  v-for="(u, uIdx) in turn.followupUsers"
                  :key="`u-${uIdx}`"
                  class="thread-bubble thread-bubble--user thread-bubble--user-followup rounded-default text-text-body border-trace-thread-user-border bg-trace-thread-user dark:border-thread-bubble-border-dark max-w-[min(40rem,75%)] border px-3.5 py-2.5 text-sm leading-normal break-words whitespace-pre-wrap shadow-xs dark:shadow-white/8"
                >
                  <div
                    :class="{
                      'line-clamp-6': isClamped(`f-${turnKey(turn)}-${uIdx}`, u.content),
                    }"
                    v-text="u.content"
                  />
                  <div v-if="isLong(u.content)" class="mt-1 text-xs">
                    <OButton
                      variant="link"
                      :data-test="`thread-more-f-${turn.span.span_id}-${uIdx}`"
                      @click="toggle(`f-${turnKey(turn)}-${uIdx}`)"
                    >
                      {{ moreLabel(`f-${turnKey(turn)}-${uIdx}`) }}
                    </OButton>
                  </div>
                </div>

                <!-- Tool calls — between the user input and the assistant output
               (the model calls tools, then answers). Shared component, also
               used by the Session Detail collapsed turn body. -->
                <ThreadToolCalls
                  :tool-calls="turn.toolCalls"
                  :failed-only="errorsOnly"
                  @span-selected="(...span) => emit('span-selected', ...span)"
                />

                <!-- Assistant text (the final answer, after any tool calls). Rendered
               as markdown — headings, tables, code, bold. v-html is sanitized in
               renderMarkdown(). -->
                <div
                  v-for="(msg, mIdx) in turn.assistant"
                  :key="`a-${mIdx}`"
                  class="thread-bubble thread-bubble--assistant bg-surface-base border-border-default text-text-body rounded-default max-w-full self-start border px-3.5 py-2.5 text-sm leading-normal break-words whitespace-normal shadow-xs dark:shadow-white/8"
                >
                  <div
                    class="markdown-body"
                    :class="{
                      'max-h-36 overflow-hidden': isClamped(
                        `a-${turnKey(turn)}-${mIdx}`,
                        msg.content,
                      ),
                    }"
                    v-html="renderMarkdown(msg.content)"
                  />
                  <div v-if="isLong(msg.content)" class="mt-1 text-xs">
                    <OButton
                      variant="link"
                      :data-test="`thread-more-a-${turn.span.span_id}-${mIdx}`"
                      @click="toggle(`a-${turnKey(turn)}-${mIdx}`)"
                    >
                      {{ moreLabel(`a-${turnKey(turn)}-${mIdx}`) }}
                    </OButton>
                  </div>
                </div>

                <BehindThisStep
                  v-if="explain(turn.span.span_id)"
                  :step="explain(turn.span.span_id)!"
                />

                <!-- Footer. -->
                <div
                  class="thread-turn__footer border-border-default text-text-secondary mt-2 flex flex-wrap items-center gap-[0.35rem] border-t border-dashed pt-2 text-xs"
                >
                  <span
                    class="thread-metric rounded-default bg-surface-subtle border-border-default text-text-secondary text-2xs inline-flex shrink-0 items-center gap-1 border px-2 py-[0.18rem] leading-none whitespace-nowrap"
                  >
                    <OIcon name="schedule" size="xs" />
                    {{ formatTime(turn.span.start_time) }}
                    <OTooltip
                      :content="
                        t('traces.threadView.startedAt', { time: formatTime(turn.span.start_time) })
                      "
                    />
                  </span>
                  <span
                    class="thread-metric thread-metric--model rounded-default text-trace-thread-model text-2xs border-trace-thread-model/20 bg-trace-thread-model/6 dark:border-trace-thread-model/30 dark:bg-trace-thread-model/12 dark:text-trace-thread-model-strong inline-flex max-w-50 shrink-0 items-center gap-1 overflow-hidden border px-2 py-[0.18rem] leading-none font-medium"
                  >
                    <OIcon name="bolt" size="xs" />
                    <OTruncatedText>{{ modelName(turn.span) }}</OTruncatedText>
                  </span>
                  <span
                    class="thread-metric rounded-default bg-surface-subtle border-border-default text-text-secondary text-2xs inline-flex shrink-0 items-center gap-1 border px-2 py-[0.18rem] leading-none whitespace-nowrap"
                  >
                    <OIcon name="timer" size="xs" />
                    <OTooltip :content="t('traces.threadView.duration')" />
                    {{ formatTraceDuration(Number(turn.span.duration)) }}
                  </span>
                  <span
                    class="thread-metric rounded-default bg-surface-subtle border-border-default text-text-secondary text-2xs inline-flex shrink-0 items-center gap-1 border px-2 py-[0.18rem] leading-none whitespace-nowrap"
                  >
                    <OIcon name="data-usage" size="xs" />
                    <OTooltip :content="t('traces.threadView.tokens')" />
                    {{ formatTokens(getTokens(turn.span)) }}
                    {{ t("traces.threadView.tokensSuffix") }}
                  </span>
                  <span
                    class="thread-metric rounded-default bg-surface-subtle border-border-default text-text-secondary text-2xs inline-flex shrink-0 items-center gap-1 border px-2 py-[0.18rem] leading-none whitespace-nowrap"
                  >
                    <OIcon name="payments" size="xs" />
                    <OTooltip :content="t('traces.threadView.cost')" />
                    {{ formatCost(getCost(turn.span)) }}
                  </span>
                  <LLMCacheChip
                    v-if="cacheByTurn.get(turnKey(turn))"
                    data-test="thread-turn-cache"
                    class="thread-metric"
                    :cache="cacheByTurn.get(turnKey(turn))!"
                  />
                  <span
                    v-if="turn.span.span_status === 'ERROR'"
                    class="thread-metric thread-metric--error rounded-default text-error-600 dark:text-error-400 text-2xs border-error-600/25 bg-error-600/8 dark:border-error-400/30 dark:bg-error-400/12 inline-flex shrink-0 items-center gap-1 border px-2 py-[0.18rem] leading-none font-medium whitespace-nowrap"
                  >
                    <OIcon name="error-outline" size="xs" />
                    {{ t("traces.threadView.error") }}
                  </span>
                  <OButton
                    variant="ghost-primary"
                    size="xs"
                    icon-right="arrow-forward"
                    class="thread-turn__view-span ms-auto"
                    @click="emit('span-selected', turn.span.span_id, group.traceId)"
                  >
                    {{ t("traces.threadView.viewSpan") }}
                  </OButton>
                </div>
              </template>
            </div>
          </ApproachingRow>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onMounted, ref, useSlots, watch } from "vue";
import { useStore } from "vuex";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatCost as formatLlmCost, formatTokens } from "@/utils/llmUtils";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";

export interface Props {
  spans: any[];
  selectedSpanId?: string;
  /**
   * Show the summary chip strip (Steps / Tools / Duration / Cost / Model).
   * Defaults to true for the trace explorer; the Session Detail Pretty view
   * passes false because the same metrics already live in its KPI cards.
   */
  showSummary?: boolean;
  /**
   * Condense each trace's many LLM steps into a single bubble: the user query +
   * all tool calls merged + only the FINAL assistant answer. Defaults to false
   * (the trace explorer wants the full step-by-step). The Session Detail Pretty
   * view passes true so it reads like the Collapsed summary.
   */
  condenseTurns?: boolean;
  /** Models that used the prompt cache earlier in the session, before `spans`. */
  warmCacheModels?: string[];
  /** Fold long messages behind Show more, so a long session stays scannable. */
  clampMessages?: boolean;
  /** The element that scrolls the thread, when a host page does it instead of the thread itself. */
  scroller?: HTMLElement | null;
  /** Session turn number per trace; gives each trace the `pretty-turn-<n>` id its host jumps to. */
  turnNumbers?: Map<string, number>;
}
const props = withDefaults(defineProps<Props>(), {
  showSummary: true,
  condenseTurns: false,
});
const emit = defineEmits<{
  (e: "span-selected", spanId: string, traceId: string): void;
}>();
const slots = useSlots();

const expanded = ref(new Set<string>());

function isLong(text: string | undefined): boolean {
  if (!props.clampMessages || !text) return false;
  return text.length > 400 || text.split("\n").length > 6;
}

function isClamped(key: string, text: string | undefined): boolean {
  return isLong(text) && !expanded.value.has(key);
}

function toggle(key: string) {
  const next = new Set(expanded.value);
  if (!next.delete(key)) next.add(key);
  expanded.value = next;
}

function moreLabel(key: string): string {
  return expanded.value.has(key)
    ? t("traces.threadView.showLess")
    : t("traces.threadView.showMore");
}

import {
  getModel,
  getCost,
  getTokens,
  addCacheUse,
  classifyCacheUse,
  buildTraceGroup,
  spanKey,
  spanTimeBounds,
  type Message,
  type Turn,
  type TraceGroup,
  type TurnCacheUse,
} from "./threadView.utils";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import ApproachingRow from "./ApproachingRow.vue";
import ThreadToolCalls from "./ThreadToolCalls.vue";
import LLMCacheChip from "./LLMCacheChip.vue";
import BehindThisStep from "./BehindThisStep.vue";
import { REQUEST_TIMELINE_KEY, stepToExplain } from "./timeAttribution";
import { renderMarkdown } from "./markdown";
import { turnPreview } from "./turnPreview";
import { formatTraceDuration } from "@/utils/formatters";
import { useFillOnApproach } from "@/composables/useFillOnApproach";

const { t } = useI18nTyped();
const store = useStore();

// Provided by TraceDetails only: a turn that failed or ran slow shows what was behind it.
const timeline = inject(REQUEST_TIMELINE_KEY, null);
const explain = (spanId: string) => stepToExplain(timeline, spanId);

interface ThreadHead {
  systemPrompt: string;
  userQuery: string;
}

/* ─── trace groups ────────────────────────────────────────────────────── */
const traceGroups = computed<TraceGroup[]>(() => {
  const source = props.spans || [];
  if (!source.length) return [];

  const byTrace = new Map<string, any[]>();
  for (const s of source) {
    const tid = String(s.trace_id || "");
    if (!tid) continue;
    if (!byTrace.has(tid)) byTrace.set(tid, []);
    byTrace.get(tid)!.push(s);
  }

  const groups: TraceGroup[] = [];
  for (const [, spans] of byTrace) {
    const g = buildTraceGroup(spans);
    if (g) groups.push(g);
  }
  return groups.sort((a, b) => a.rootStartTime - b.rootStartTime);
});

// What the template renders. When `condenseTurns` is on, each trace's many LLM
// steps collapse into one synthetic turn: all tool calls merged (chronological)
// + only the final non-empty assistant message. The footer span carries the
// trace-level aggregates (duration / tokens / cost) so the metrics stay honest.
const displayGroups = computed<TraceGroup[]>(() => {
  if (!props.condenseTurns) return traceGroups.value;
  return traceGroups.value.map((g) => {
    if (g.turns.length <= 1) return g;

    const allTools = g.turns
      .flatMap((t) => t.toolCalls)
      .sort((a, b) => Number(a.start_time) - Number(b.start_time));

    let assistant: Message[] = [];
    for (let i = g.turns.length - 1; i >= 0; i--) {
      const msgs = g.turns[i].assistant.filter((m) => m.role === "assistant" && m.content);
      if (msgs.length) {
        assistant = msgs;
        break;
      }
    }

    const followupUsers = g.turns.flatMap((t) => t.followupUsers);
    const first = g.turns[0].span;
    const last = g.turns[g.turns.length - 1].span;
    const totalTokens = g.turns.reduce((n, t) => n + getTokens(t.span), 0);
    const anyError = g.turns.some((t) => t.span.span_status === "ERROR");

    const mergedSpan = {
      ...last,
      start_time: first.start_time,
      // `duration` is in microseconds, like every span's (the waterfall unit).
      duration: g.totalDurationNs / 1000,
      gen_ai_usage_cost: g.totalCost,
      gen_ai_usage_total_tokens: totalTokens,
      span_status: anyError ? "ERROR" : last.span_status,
    };

    return {
      ...g,
      turns: [{ span: mergedSpan, toolCalls: allTools, assistant, followupUsers }],
    };
  });
});

/** Names a rendered turn: two traces can hold the same span id, and a condensed turn is its whole trace. */
function turnKey(turn: Turn): string {
  return props.condenseTurns ? String(turn.span.trace_id) : spanKey(turn.span);
}

// A condensed turn sums the calls it merged.
const cacheByTurn = computed<Map<string, TurnCacheUse>>(() => {
  const byCall = classifyCacheUse(
    traceGroups.value.flatMap((g) => g.turns.map((t) => t.span)),
    props.warmCacheModels,
  );
  const out = new Map<string, TurnCacheUse>();
  for (const turn of traceGroups.value.flatMap((g) => g.turns)) {
    const use = byCall.get(spanKey(turn.span));
    if (use) out.set(turnKey(turn), addCacheUse(out.get(turnKey(turn)), use));
  }
  return out;
});

/** Turns with their full content from the first render, enough for the first screen. */
const EAGER_TURNS = 6;
const threadBodyRef = ref<HTMLElement | null>(null);
/** Parsing the answers for their previews takes time, so it waits until the first screen is there. */
const painted = ref(false);
onMounted(() => requestAnimationFrame(() => setTimeout(() => (painted.value = true))));
/** Kept by a host that shows another thread view later, while the find bar can still be open. */
const findOpened = defineModel<boolean>("findOpened", { default: false });
const { rows: approachingRows, fillAll } = useFillOnApproach(
  computed(() => (props.scroller === undefined ? threadBodyRef.value : props.scroller)),
  threadBodyRef,
  findOpened,
);
defineExpose({ fillAll });

function turnAnchor(traceId: string): string | undefined {
  const turn = props.turnNumbers?.get(traceId);
  return turn ? `pretty-turn-${turn}` : undefined;
}

/** Single-trace shortcuts for the existing template (back-compat). */
const turns = computed<Turn[]>(() => (traceGroups.value.length ? traceGroups.value[0].turns : []));
const head = computed<ThreadHead>(() =>
  traceGroups.value.length
    ? {
        systemPrompt: traceGroups.value[0].systemPrompt,
        userQuery: traceGroups.value[0].userQuery,
      }
    : { systemPrompt: "", userQuery: "" },
);
const showSystemFull = ref(false);

/* ─── visual helpers ──────────────────────────────────────────────────── */

/* ─── summary aggregates ──────────────────────────────────────────────── */
// The summary's Errors chip: only the turns where the model call or a tool call failed.
const errorsOnly = ref(false);
function turnFailed(turn: TraceGroup["turns"][number]): boolean {
  return turn.span.span_status === "ERROR" || turn.toolCalls.some((c) => c.span_status === "ERROR");
}
const allTurns = computed(() => displayGroups.value.flatMap((g) => g.turns));
const failedTurnCount = computed(() => allTurns.value.filter(turnFailed).length);
const hiddenTurnCount = computed(() => allTurns.value.length - failedTurnCount.value);
function shownTurns(group: TraceGroup) {
  return errorsOnly.value ? group.turns.filter(turnFailed) : group.turns;
}
/** Shift+Tab enters the thread from below by its last turn, so that one never waits to be filled. */
const lastTurnKey = computed(() => {
  const last = displayGroups.value.flatMap(shownTurns).at(-1);
  return last && turnKey(last);
});
function toggleErrorsOnly() {
  if (failedTurnCount.value > 0) errorsOnly.value = !errorsOnly.value;
}
// The view is reused across traces; a new trace (no shared trace id) starts unfiltered.
watch(
  () => new Set((props.spans || []).map((s) => String(s.trace_id || ""))),
  (next, prev) => {
    if (![...next].some((id) => id && prev.has(id))) errorsOnly.value = false;
  },
);
watch(failedTurnCount, (n) => {
  if (n === 0) errorsOnly.value = false;
});

const summary = computed(() => {
  const all = props.spans || [];
  const allTurnSpans = traceGroups.value.flatMap((g) => g.turns.map((t) => t.span));
  // The cards shown: attached tool spans plus calls the SDK recorded without a span.
  const toolCount = traceGroups.value.reduce(
    (n, g) => n + g.turns.reduce((m, t) => m + t.toolCalls.length, 0),
    0,
  );

  let totalCost = 0;
  for (const t of allTurnSpans) totalCost += getCost(t);

  // Correlated browser (RUM) spans span the whole page view, not the agent run.
  const bounds = spanTimeBounds(all.filter((s) => !s.rum_event_type));
  const totalDurationNs = bounds ? bounds.endNs - bounds.startNs : 0;

  const modelCount: Record<string, number> = {};
  for (const t of allTurnSpans) {
    const m = getModel(t);
    if (!m) continue;
    modelCount[m] = (modelCount[m] || 0) + 1;
  }
  const dominantModel = Object.entries(modelCount).sort((a, b) => b[1] - a[1])[0]?.[0] || "";

  const errorCount = all.filter((s) => s.span_status === "ERROR").length;

  const userTurnCount =
    (head.value.userQuery ? 1 : 0) + turns.value.reduce((n, t) => n + t.followupUsers.length, 0);

  return {
    userTurnCount,
    turnCount: allTurnSpans.length, // = number of LLM steps across the loaded scope
    toolCallCount: toolCount,
    totalCost,
    totalDurationNs,
    dominantModel,
    errorCount,
  };
});

/* ─── formatters ──────────────────────────────────────────────────────── */
/** The turn's model, also what its preview shows when the answer has no text. */
function modelName(span: any): string {
  return getModel(span).trim() || t("traces.threadView.unknown");
}

function formatCost(usd: number): string {
  return `$${formatLlmCost(usd > 0 ? usd : 0)}`;
}

function truncate(text: string, max: number): string {
  if (!text) return "";
  if (text.length <= max) return text;
  return text.slice(0, max).trimEnd() + "…";
}

function formatTime(ns: number): string {
  if (!ns) return "";
  // start_time is nanoseconds since epoch
  const ms = Number(ns) / 1_000_000;
  if (!isFinite(ms)) return "";
  return timestampToTimezoneDate(ms, store.state.timezone || "UTC", "HH:mm:ss");
}
</script>

<style scoped>
/* keep(generated-content): element styling for the sanitized markdown HTML that
   renderMarkdown() produces and the assistant bubble injects with v-html. Those
   nodes carry neither a scope attribute nor classes of their own, so :deep()
   element selectors are the only expressible form. Every colour is a --color-*
   token, so this one rule set covers light and dark. The bubble's own
   `whitespace-normal` utility keeps rendered block elements gap-free. */
.markdown-body {
  :deep(> *:first-child) {
    margin-top: 0;
  }
  :deep(> *:last-child) {
    margin-bottom: 0;
  }
  :deep(p) {
    margin: 0 0 0.5rem;
  }
  :deep(h1),
  :deep(h2),
  :deep(h3),
  :deep(h4) {
    font-weight: 650;
    margin: 0.75rem 0 0.35rem;
    line-height: 1.3;
  }
  :deep(h1) {
    font-size: var(--text-base);
  }
  :deep(h2) {
    font-size: var(--text-base);
  }
  :deep(h3) {
    font-size: var(--text-sm);
  }
  :deep(h4) {
    font-size: var(--text-sm);
  }
  :deep(ul),
  :deep(ol) {
    margin: 0.4rem 0;
    padding-left: 1.25rem;
  }
  :deep(li) {
    margin: 0.15rem 0;
  }
  :deep(a) {
    color: var(--color-text-link);
    text-decoration: none;

    &:hover {
      text-decoration: underline;
    }
  }
  :deep(code) {
    font-family: var(--font-mono);
    font-size: var(--text-xs);
    background: color-mix(in srgb, var(--color-text-body) 8%, transparent);
    padding: 0.1rem 0.3rem;
    border-radius: 0.1875rem;
  }
  :deep(pre) {
    background: color-mix(in srgb, var(--color-text-body) 5%, transparent);
    /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel code block border must not scale with text or it smears at fractional zoom */
    border: 1px solid var(--color-border-default);
    padding: 0.5rem 0.625rem;
    border-radius: 0.25rem;
    overflow-x: auto;
    margin: 0.5rem 0;
  }
  :deep(pre code) {
    background: transparent;
    padding: 0;
  }
  :deep(blockquote) {
    border-left: 0.1875rem solid var(--color-border-default);
    margin: 0.5rem 0;
    padding-left: 0.75rem;
    color: var(--color-text-secondary);
  }
  :deep(table) {
    border-collapse: collapse;
    width: 100%;
    margin: 0.5rem 0;
    font-size: var(--text-xs);
  }
  :deep(th),
  :deep(td) {
    /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel table cell border must not scale with text or it smears at fractional zoom */
    border: 1px solid var(--color-border-default);
    padding: 0.3rem 0.5rem;
    text-align: left;
  }
  :deep(th) {
    background: color-mix(in srgb, var(--color-text-body) 6%, transparent);
    font-weight: 600;
  }
  :deep(hr) {
    border: none;
    /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel rule must not scale with text or it smears at fractional zoom */
    border-top: 1px solid var(--color-border-default);
    margin: 0.625rem 0;
  }
}
</style>
