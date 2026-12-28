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
  <component
    :is="variant === 'card' ? OCard : variant === 'chip' ? 'span' : 'div'"
    v-if="status"
    aria-live="off"
    data-test="assistant-turn-status"
    :data-state="turn.state"
    :data-tone="status.tone"
    :data-variant="variant"
    :class="[
      'flex min-w-0 gap-2 text-xs',
      variant === 'card' ? 'flex-col p-3' : 'items-center',
      status.tone === 'warning'
        ? 'text-status-warning-text'
        : variant === 'chip'
          ? 'text-inherit'
          : 'text-text-secondary',
    ]"
  >
    <component
      :is="variant === 'chip' ? 'span' : 'div'"
      :class="['flex min-w-0 flex-1 items-center', variant === 'chip' ? 'gap-1' : 'gap-2']"
    >
      <span
        :class="[
          'flex shrink-0 items-center justify-center motion-reduce:**:animate-none',
          variant === 'chip' ? 'w-3.5' : 'w-5',
        ]"
        aria-hidden="true"
      >
        <OIcon v-if="glyph" :name="glyph" size="xs" data-test="assistant-turn-status-glyph" />
        <OSpinner v-else variant="dots" size="xs" data-test="assistant-turn-status-spinner" />
      </span>
      <OTruncatedText class="min-w-0" data-test="assistant-turn-status-text">{{
        status.line
      }}</OTruncatedText>
      <OText
        v-if="status.elapsed"
        variant="meta"
        class="shrink-0 whitespace-nowrap tabular-nums"
        data-test="assistant-turn-status-elapsed"
        ><span aria-hidden="true">· </span>{{ status.elapsed }}</OText
      >
    </component>
    <OButton
      v-if="variant !== 'block' && variant !== 'chip' && stoppable"
      :variant="status.tone === 'warning' ? 'secondary' : 'outline'"
      size="sm"
      :disabled="turn.state === 'stopping'"
      class="shrink-0 max-md:min-h-11 pointer-coarse:min-h-11"
      data-test="assistant-turn-status-stop"
      @click="emit('stop')"
    >
      {{ t("assistant.turn.stopLabel") }}
    </OButton>
  </component>
</template>

<script lang="ts">
import type { TurnMeta, TurnState } from "@/composables/assistant/pure";
import type { ChatMessage } from "@/ts/interfaces/chat";
import type { I18nText } from "@/types/i18n";

export interface AssistantTurnStatusProps {
  turn: TurnState;
  meta: TurnMeta;
  /** `block` under the running message (no Stop: the composer owns it); `line` the helper, `card` the RCA drawer; `chip` inside the full page's walkthrough chip. */
  variant: "block" | "line" | "card" | "chip";
  ownedByThisTab: boolean;
  /** The running answer; its steps give the line its step number and result count. */
  answer?: ChatMessage | null;
  /** Injected by specs; elapsed is computed from it, never from a counter. */
  now?: () => number;
  /** False where the host owns Stop in its own slot (the helper's Send ↔ Stop). */
  stoppable?: boolean;
  /** The words a running turn reads in where no step names it: the chat's, the helper's or the analysis's. */
  copy?: "chat" | "helper" | "rca";
  /** The host's own reading of a state the turn cannot see, such as reconnecting to a run through its event log. */
  line?: I18nText | null;
}

export interface AssistantTurnStatusEmits {
  (e: "stop"): void;
}

/** Elapsed redraws this often while a turn runs; the text changes, nothing moves (HT-01 AC 11). */
export const STATUS_TICK_MS = 1_000;

// A turn that answers this fast never shows a ticking zero.
const ELAPSED_SHOWN_MS = 3_000;

// States whose own words stay in every copy set: a step, a wait on the user, a reconnect, a stop.
const OWN_WORDS: ReadonlySet<string> = new Set([
  "running_tool",
  "awaiting_approval",
  "awaiting_consent",
  "reconnecting",
  "stopping",
]);
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";

import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import {
  elapsedMs,
  isTerminal,
  stepsOf,
  trailRowCount,
  turnStatusText,
  type TurnProgress,
} from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatElapsed } from "@/utils/formatters";

const props = withDefaults(defineProps<AssistantTurnStatusProps>(), {
  answer: null,
  now: undefined,
  stoppable: true,
  copy: "chat",
  line: null,
});

const emit = defineEmits<AssistantTurnStatusEmits>();

const { t } = useI18nTyped();
const tick = ref(0);

const live = computed(() => props.turn.state !== "idle" && !isTerminal(props.turn));

const clock = () => (props.now ?? Date.now)();

const status = computed(() => {
  void tick.value;
  if (!live.value) return null;
  if (!props.ownedByThisTab)
    return { line: t("assistant.turn.elsewhere"), elapsed: null, tone: "neutral" as const };
  const now = clock();
  const shared = turnStatusText(props.turn, props.meta, t, now, progress.value);
  if (!shared) return null;
  const own = props.line ?? hostLine(now, shared.line);
  // The helper and the analysis say their own seconds in the line, so they carry no second timer.
  if (own) return { ...shared, line: own, elapsed: null };
  const shown = props.copy === "chat" && elapsedMs(props.meta, now) >= ELAPSED_SHOWN_MS;
  return { ...shared, elapsed: shown ? shared.elapsed : null };
});

const progress = computed<TurnProgress>(() => {
  const steps = stepsOf(props.answer, "");
  const callId = props.turn.state === "running_tool" ? props.turn.callId : null;
  return {
    step: steps.find((step) => step.callId === callId)?.n ?? null,
    running: steps.filter((step) => step.state === "running").length || 1,
    // The finished trail's header counts the rows it opens to, so the live count uses its rule (A4).
    results: trailRowCount(steps.filter((s) => s.state === "done" || s.state === "failed")),
  };
});

function hostLine(now: number, shared: I18nText): I18nText | null {
  if (props.copy === "chat" || OWN_WORDS.has(props.turn.state)) return null;
  if (shared === t("assistant.turn.caughtUp")) return null;
  const ms = elapsedMs(props.meta, now);
  const starting = props.turn.state === "queued" || props.turn.state === "connecting";
  if (props.copy === "helper")
    return starting
      ? t("assistant.turn.sending")
      : t("assistant.helper.generating", { seconds: Math.floor(ms / 1000) });
  const elapsed = raw(ms < 1_000 ? "0 s" : formatElapsed(ms));
  return starting
    ? t("assistant.rca.status.starting", { elapsed })
    : t("assistant.rca.status.analysing", { elapsed });
}

// No motion while the turn waits on the user or the line is down (HT-01 AC 4, AC 11).
const glyph = computed(() => {
  if (!props.ownedByThisTab) return assistantGlyph.elsewhere;
  const state = props.turn.state;
  if (state === "awaiting_approval" || state === "awaiting_consent") return assistantGlyph.waiting;
  if (status.value?.line === t("assistant.turn.caughtUp")) return assistantGlyph.done;
  return state === "reconnecting" ? assistantGlyph.regenerate : null;
});

let timer: ReturnType<typeof setInterval> | null = null;

// The clock runs only while a turn is live, so an idle container keeps no timer (PERF-07).
watch(
  live,
  (running) => {
    if (running && !timer) timer = setInterval(() => (tick.value += 1), STATUS_TICK_MS);
    if (!running && timer) {
      clearInterval(timer);
      timer = null;
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
});
</script>
