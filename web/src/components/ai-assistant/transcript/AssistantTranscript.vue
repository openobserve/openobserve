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
  <div class="relative flex min-h-0 flex-1 flex-col" data-test="assistant-transcript-frame">
    <!-- Size, layout and paint containment: the host sizes the transcript, so a part that fills never lays out the page around it (Q1) -->
    <section
      ref="root"
      role="log"
      aria-live="off"
      :aria-label="label ?? t('assistant.transcript.name', { product })"
      :aria-busy="busy ? 'true' : undefined"
      tabindex="0"
      data-test="assistant-transcript"
      data-transcript-scroll
      data-dd-privacy="mask"
      :data-readonly="readonly ? '' : undefined"
      :class="[
        'data-[tabbed]:focus-visible:ring-border-default flex min-h-0 flex-1 [scrollbar-gutter:stable] flex-col overflow-y-auto contain-layout contain-paint contain-size outline-none data-[tabbed]:focus-visible:ring-1 data-[tabbed]:focus-visible:ring-inset',
        'px-4',
        density === 'roomy'
          ? 'pt-4 pb-[calc(var(--o-composer-h,0rem)+1rem)]'
          : 'pt-3 pb-[calc(var(--o-composer-h,0rem)+0.75rem)]',
        jumpShown && 'scroll-pb-[calc(var(--o-composer-h,0rem)+4.75rem)]',
      ]"
      :data-tabbed="tabbedIn ? '' : undefined"
      @keydown="scroll.onKeydown"
      @focus="tabbedIn = lastKeyWasTab"
      @blur="tabbedIn = false"
      @focusin="markKeyedAnswer"
      @focusout="unmarkAnswer"
    >
      <!-- The log scrolls at the pane's edge while its turns keep the reading column -->
      <div
        :class="[
          'mx-auto flex w-full max-w-180 min-w-0 flex-col',
          density === 'roomy' ? 'gap-6' : 'gap-4',
        ]"
        data-test="assistant-transcript-column"
      >
        <div
          v-if="hiddenCount > 0"
          class="flex flex-wrap items-center gap-2"
          data-test="assistant-transcript-window"
        >
          <OButton
            variant="ghost"
            size="sm"
            class="max-md:min-h-11 pointer-coarse:min-h-11"
            data-test="assistant-transcript-earlier"
            @click="showEarlier"
          >
            {{ t("assistant.transcript.showEarlier") }}
          </OButton>
          <OText variant="meta">
            {{ t("assistant.transcript.earlierCount", { count: hiddenCount }, hiddenCount) }}
          </OText>
        </div>
        <article
          v-for="turn in mounted"
          :key="turn.turnId"
          :data-test="`assistant-turn-${turn.turnId}`"
          :data-turn-id="turn.turnId"
          :aria-label="turnName(turn)"
          class="[&+article]:border-border-subtle flex min-w-0 flex-col gap-1 [&+article]:border-t [&+article]:pt-4"
        >
          <div
            v-if="compactionOf(turn.user)"
            class="flex min-w-0 items-center gap-2"
            data-test="assistant-compaction-divider"
          >
            <OSeparator class="min-w-4 flex-1" />
            <OText variant="meta" wrap as="p" class="min-w-0 text-center break-words">
              {{ compactionOf(turn.user) }}
            </OText>
            <OSeparator class="min-w-4 flex-1" />
          </div>
          <AssistantHandoffMarker
            v-if="turn.user?.handoffFrom && turn.user.agentId"
            :agent="turn.user.agentId"
            :at="turn.user.sentAt"
            :questions="carried(turn).questions"
            :answers="carried(turn).answers"
            :chips="(turn.user.chips ?? []).map((chip) => String(chip.label))"
            :withdrew-approval="turn.user.handoffWithdrewApproval"
          />
          <AssistantTurnOutcome
            v-if="turn.user?.handoffFailed"
            kind="failed"
            :error="handoffError(turn.user.handoffFailed)"
            :role="isAdmin ? 'admin' : 'member'"
            :readonly="closed || !handoffOpen(turn)"
            :retry-snapshot-available="handoffOpen(turn)"
            :sid="sid ?? undefined"
            :online="online"
            @action="(action) => onHandoffAction(action, turn)"
          />
          <AssistantMessage
            v-if="turn.user"
            :message="turn.user"
            :turn-id="turn.turnId"
            :readonly="readonly"
            :density="density"
          >
            <template v-if="promptActionsFor(turn)" #actions>
              <AssistantMessageActions
                :sid="sid!"
                :message="turn.user"
                variant="prompt"
                :is-last="false"
              />
            </template>
          </AssistantMessage>
          <article
            v-if="turn.answer || statusShown(turn)"
            :aria-label="
              t('assistant.transcript.answerName', {
                agent: agentName(turnAgent(turn), t),
                prompt: turn.firstLine,
              })
            "
            :id="answerAnchor(turn.turnId)"
            tabindex="-1"
            data-answer
            :data-test="`assistant-answer-${turn.turnId}`"
            class="rounded-surface data-[keyed]:focus-visible:ring-border-strong -m-2 flex min-w-0 flex-col gap-2 p-2 outline-none data-[keyed]:focus-visible:ring-2"
          >
            <AssistantMessage
              :message="turn.answer ?? pendingAnswer"
              :turn-id="`${sid ?? 'shared'}:${turn.turnId}:v${turn.version.current}`"
              :live="turn.live"
              :readonly="readonly"
              :density="density"
              :turn="views.get(turn.turnId)"
              :agent="turnAgent(turn)"
            >
              <template v-if="turn.version.count > 1 && !answerActionsFor(turn)" #versions>
                <AssistantVersionPicker
                  :current="turn.version.current"
                  :count="turn.version.count"
                  @select="(n) => selectVersion(turn.turnId, n, turn.version.count)"
                />
              </template>
              <template #after>
                <AssistantTurnOutcome
                  v-for="outcome in outcomesOf(turn)"
                  :key="outcome.key"
                  :kind="outcome.record.kind"
                  :error="outcome.error"
                  :steps="outcome.record.steps ?? 0"
                  :role="isAdmin ? 'admin' : 'member'"
                  :readonly="closed"
                  :retry-snapshot-available="turn.isLast && canRetry"
                  :answer-running="running"
                  :at="outcome.record.at"
                  :partial="turn.partial"
                  :elsewhere="outcome.record.elsewhere"
                  :cancel-unconfirmed="outcome.record.cancelUnconfirmed"
                  :org="session?.org ?? ''"
                  :sid="sid ?? undefined"
                  :elapsed-ms="outcome.record.elapsedMs"
                  :online="online"
                  :persistence="persistence"
                  :manual-route="manualRouteFor(turn) ?? undefined"
                  @action="(action) => onOutcome(action, outcome.record)"
                  @manual="(query: QueryRef) => onManualRoute(query, turn.turnId)"
                />
                <StarterPackTurnRows
                  v-if="packRowsShown(turn)"
                  :request="turn.user"
                  :org="session?.org ?? ''"
                />
              </template>
              <template v-if="turn.answer && answerActionsFor(turn)" #actions>
                <AssistantMessageActions
                  :sid="sid!"
                  :message="turn.answer"
                  :prompt="turn.user"
                  :is-last="turn.isLast"
                  :can-regenerate="!closed && canRegenerate(turn)"
                  :fresh="closed ? null : freshRerunOf(turn)"
                  :turn-id="turn.turnId"
                  :version="turn.version"
                  :rateable="completed(turn)"
                >
                  <template v-if="turn.version.count > 1" #versions>
                    <AssistantVersionPicker
                      :current="turn.version.current"
                      :count="turn.version.count"
                      @select="(n) => selectVersion(turn.turnId, n, turn.version.count)"
                    />
                  </template>
                </AssistantMessageActions>
              </template>
            </AssistantMessage>
            <!-- The live line closes the turn, so an answered record never sits under it (A3) -->
            <!-- A finished answer's steps control sits in its message; a running one's chip carries the live status -->
            <div
              v-if="walkthrough && chipTurns.has(turn.turnId)"
              class="flex min-w-0"
              :data-status-row="statusShown(turn) ? '' : undefined"
            >
              <AssistantWalkthroughChip
                :open="walkthrough.turnId.value === turn.turnId"
                :live="statusShown(turn) ? liveStatus(turn) : null"
                :label="stepsLabel(turn)"
                @toggle="walkthrough.toggle(turn.turnId)"
              />
            </div>
            <div v-else-if="statusShown(turn)" data-status-row>
              <AssistantTurnStatus
                variant="block"
                :turn="session!.turn"
                :meta="session!.turnMeta"
                :owned-by-this-tab="session!.turnMeta.ownedByThisTab"
                :answer="turn.answer"
              />
            </div>
          </article>
          <AssistantHandoffSuggestion
            v-if="suggestionOf(turn)"
            :agent="suggestionOf(turn)!.agent"
            :collapsed="suggestionOf(turn)!.collapsed"
            :metered="metered"
            @accept="acceptSuggestion(suggestionOf(turn)!.reason)"
            @dismiss="agentStore()?.dismissHandoff(sid!)"
          />
        </article>
        <slot name="cards" />
        <!-- After the latest answer and any card it raised, apart from the answer's own body -->
        <AssistantFollowUps v-if="followUps.length" :items="followUps" @pick="pickFollowUp" />
      </div>
      <!-- While Jump to latest shows, the log ends in a band that takes the clicks; the scroll padding lifts a tabbed-to control above it.
           Sticky insets count from the log's padding, so the offset cancels its density part; with no height of its own it moves no line. -->
      <div
        v-if="jumpShown"
        aria-hidden="true"
        :class="['sticky z-40 -mx-4 h-0', density === 'roomy' ? '-bottom-4' : '-bottom-3']"
        data-test="assistant-transcript-jump-band"
      >
        <div class="from-surface-base absolute inset-x-0 bottom-0 h-19 bg-linear-to-t from-80%" />
      </div>
    </section>
    <div
      v-if="jumpShown"
      class="pointer-events-none absolute inset-x-0 bottom-[calc(var(--o-composer-h,0rem)+0.75rem)] flex justify-center max-md:justify-end max-md:pe-3"
      data-test="assistant-transcript-jump-row"
    >
      <OButton
        variant="outline"
        size="icon"
        :aria-label="jumpName"
        :class="[
          'bg-surface-panel! text-text-heading! border-border-default! rounded-default! pointer-events-auto size-10! shadow-lg',
          TOUCH_TARGET_CLASS,
        ]"
        data-test="assistant-transcript-jump-latest"
        @click="jumpToLatest"
      >
        <OIcon :name="assistantGlyph.jumpToLatest" size="sm" />
        <OTooltip :content="jumpLabel" />
      </OButton>
    </div>
  </div>
</template>

<script lang="ts">
import type {
  AgentId,
  AssistantError,
  AssistantSession,
  AssistantTurnView,
  HandoffSuggestion,
  QueryRef,
  Sid,
} from "@/composables/assistant/pure";
import { stepsOf, trailRowCount } from "@/composables/assistant/pure";
import type { ChatMessage, TurnOutcomeRecord } from "@/ts/interfaces/chat";
import { raw, type I18nText } from "@/types/i18n";

import { answerOf, groupTurns, outcomeRecordsOf } from "./transcriptTurns";

export { answerOf, groupTurns, outcomeRecordsOf };

export interface AssistantTranscriptProps {
  /** Live: the session the shell shows; exactly one of `sid` and `messages`. */
  sid?: Sid;
  /** Readonly: a shared page's record, with no store behind it. */
  messages?: ChatMessage[];
  readonly?: boolean;
  /** False on a readonly page with no explorer behind it: evidence offers no Open. */
  openable?: boolean;
  density?: "compact" | "roomy";
  /** The shared page names it "Shared conversation with {product}" (IW-10 AC 11). */
  label?: I18nText;
}

export interface AssistantTranscriptEmits {
  /** The live line scrolled in or out of view; the strip shows its text meanwhile (HT-01 AC 8). */
  (e: "status-visible", visible: boolean): void;
  /** The latest answer scrolled in or out of view; the strip offers Go to answer only while it is out. */
  (e: "answer-visible", visible: boolean): void;
  /** A new outcome block mounted on the latest turn; a half sheet grows so it fits. */
  (e: "outcome-shown"): void;
}

/** One turn of the log: the user's message, the answer shown, and how the turn ended. */
export interface TranscriptTurn {
  turnId: string;
  /** 1-based position of the turn. */
  number: number;
  user: ChatMessage | null;
  answer: ChatMessage | null;
  firstLine: string;
  version: { current: number; count: number };
  outcomes: { key: string; record: TurnOutcomeRecord; error?: AssistantError }[];
  live: boolean;
  isLast: boolean;
  partial: boolean;
}

/** Above this many blocks the log mounts only its latest turns (`30` §1.4). */
export const WINDOW_BLOCKS = 150;

/** Turns always mounted when windowed, and how many more each Show earlier adds. */
export const WINDOW_TURNS = 40;

const TURN_LABEL_CHARS = 60;

// Browsers mark a scripted focus focus-visible after any key, so the log rings only when Tab reached it.
let lastKeyWasTab = false;
// An answer rings only when a key moved focus there (Go to answer); a click or a restore that lands focus on it does not.
let lastInputWasKey = false;
if (typeof document !== "undefined") {
  document.addEventListener(
    "keydown",
    (e) => {
      lastKeyWasTab = e.key === "Tab";
      lastInputWasKey = true;
    },
    true,
  );
  document.addEventListener(
    "pointerdown",
    () => {
      lastKeyWasTab = false;
      lastInputWasKey = false;
    },
    true,
  );
}

function markKeyedAnswer(event: FocusEvent): void {
  const el = event.target;
  if (el instanceof HTMLElement && el.hasAttribute("data-answer") && lastInputWasKey)
    el.setAttribute("data-keyed", "");
}

function unmarkAnswer(event: FocusEvent): void {
  if (event.target instanceof HTMLElement) event.target.removeAttribute("data-keyed");
}

export function isRunningTurn(session: AssistantSession | null): boolean {
  const state = session?.turn.state;
  return !!state && !["idle", "done", "stopped", "failed", "refused"].includes(state);
}
</script>

<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  inject,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  toRaw,
  watch,
} from "vue";

import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import { announceComposer, composerRowOf } from "@/components/ai-assistant/composer/composerUi";
import { rangeText } from "@/components/ai-assistant/evidence/evidenceText";
import AssistantTurnOutcome, {
  type OutcomeAction,
} from "@/components/ai-assistant/turn/AssistantTurnOutcome.vue";
import AssistantTurnStatus from "@/components/ai-assistant/turn/AssistantTurnStatus.vue";
import AssistantWalkthroughChip, {
  type WalkthroughLiveStatus,
} from "@/components/ai-assistant/evidence/AssistantWalkthroughChip.vue";
import {
  ERROR_LEDGER,
  agentName,
  footerOf,
  agentStore,
  currentAgent,
  assistantEvidenceHostKey,
  assistantSessionSourceKey,
  assistantTranscriptHostKey,
  assistantWalkthroughKey,
  isStaleAnswer,
  manualRouteOf,
  outcomeError,
  promptRange,
  turnAnnotationKey,
  useAssistantName,
  windowsOf,
} from "@/composables/assistant/pure";
import { explorerOf } from "@/utils/assistant/explorerRoutes";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { trackAssistant } from "@/services/assistantAnalytics";
import { useI18nTyped } from "@/types/i18n";
import { STARTER_PACKS_ENABLED } from "@/constants/starterPacks";
import { digestPackIds } from "@/composables/starterPacks/packDigest";

import AssistantFollowUps from "./AssistantFollowUps.vue";
import AssistantHandoffMarker from "./AssistantHandoffMarker.vue";
import AssistantHandoffSuggestion from "./AssistantHandoffSuggestion.vue";
import { latestFollowUps } from "./followUpsText";
import AssistantMessage from "./AssistantMessage.vue";
import { answerAnchor, answerTurnOf } from "./answerLink";
import AssistantVersionPicker from "./AssistantVersionPicker.vue";
import { useTranscriptScroll } from "./useTranscriptScroll";

// The answer's buttons act on the store, so a readonly page never loads them (constraint 29).
const AssistantMessageActions = defineAsyncComponent(() => import("./AssistantMessageActions.vue"));

// Pack rows act in the org, so they load only under an answer to a message that sent a pack digest.
const StarterPackTurnRows = defineAsyncComponent(
  () => import("@/components/starterPacks/StarterPackTurnRows.vue"),
);
const UNFINISHED: ReadonlySet<string> = new Set([
  "failed",
  "stopped",
  "expired",
  "cancelledElsewhere",
]);
const ENDED_BADLY: ReadonlySet<string> = new Set(["failed", "stopped", "refused"]);
// A failed, stopped or refused turn did not finish its answer.
const completed = (turn: TranscriptTurn): boolean => {
  if (turn.outcomes.some(({ record }) => UNFINISHED.has(record.kind))) return false;
  return !(turn.isLast && ENDED_BADLY.has(session.value?.turn.state ?? ""));
};
// Only a finished answer offers packs; a failed, stopped or refused turn says nothing about them.
const packRowsShown = (turn: TranscriptTurn): boolean => {
  if (!STARTER_PACKS_ENABLED || props.readonly || turn.live || !turn.answer) return false;
  return completed(turn) && digestPackIds(turn.user).length > 0;
};

const props = withDefaults(defineProps<AssistantTranscriptProps>(), {
  sid: undefined,
  messages: undefined,
  readonly: false,
  openable: true,
  density: "compact",
  label: undefined,
});

const emit = defineEmits<AssistantTranscriptEmits>();

defineSlots<{ cards?: () => unknown }>();

const { t } = useI18nTyped();
const { product } = useAssistantName();
const source = inject(assistantSessionSourceKey, null);
const live = props.readonly || props.messages ? null : inject(assistantTranscriptHostKey, null);
const evidence = live ? inject(assistantEvidenceHostKey, null) : null;
const walkthrough = live ? inject(assistantWalkthroughKey, null) : null;

// Before the first frame the running turn has no answer yet; its live line still sits where the answer will grow.
const pendingAnswer: ChatMessage = { role: "assistant", content: raw(""), contentBlocks: [] };

const root = ref<HTMLElement | null>(null);
const tabbedIn = ref(false);
const windowTurns = ref(WINDOW_TURNS);

const sourceMessages = computed(() => (props.sid && source ? source(props.sid).value : []));
const messages = computed(() => props.messages ?? sourceMessages.value);
const session = computed(() => (props.sid && live ? live.session(props.sid) : null));
const running = computed(() => !props.readonly && isRunningTurn(session.value));
// An AutoResolve run's chat is answered on the run page, so it offers nothing that sends a turn.
const closed = computed(() => props.readonly || !!session.value?.record?.autoresolve);
const busy = computed(() => running.value);
const isAdmin = computed(() => live?.isAdmin() ?? false);
const online = computed(() => live?.online() ?? true);
const persistence = computed(() => live?.persistence() ?? false);
const canRetry = computed(() => (props.sid && live ? live.canRetry(props.sid) : false));
const metered = computed(() => agentStore()?.state.capability.edition === "cloud");

const turns = computed<TranscriptTurn[]>(() => {
  const groups = groupTurns(messages.value);
  return groups.map((group, index) => {
    const isLast = index === groups.length - 1;
    const stored = answerOf(group.answers);
    const count = (stored?.versions?.length ?? 0) + (stored ? 1 : 0);
    const chosen = session.value?.ui.activeVersion[group.turnId] ?? count;
    const current = Math.min(Math.max(chosen, 1), Math.max(count, 1));
    const answer = !stored || current === count ? stored : stored.versions![current - 1];
    const blocks = answer?.contentBlocks ?? [];
    const records = outcomeRecordsOf(blocks);
    if (isLast && session.value?.turn.state === "done" && session.value.turn.saved === "not_saved")
      records.push(notSavedRecord(group.turnId));
    const prompt = String(group.user?.content ?? "");
    return {
      turnId: group.turnId,
      number: index + 1,
      user: group.user,
      answer,
      firstLine: prompt.split("\n")[0].slice(0, TURN_LABEL_CHARS),
      version: { current, count },
      outcomes: records.map((record, i) => ({
        key: `${group.turnId}:o${i}:${record.kind}`,
        record,
        ...(record.code !== undefined && { error: outcomeError(record) }),
      })),
      live: isLast && running.value,
      isLast,
      // Only visible text backs "findings kept"; steps render from WP-08 on.
      partial: blocks.some((block) => block.type === "text" && !!block.text?.trim()),
    };
  });
});

const views = computed(() => new Map(turns.value.map((turn) => [turn.turnId, turnView(turn)])));

// Only a running answer has the chip; a finished one opens the pane from its own steps control.
const chipTurns = computed(
  () =>
    new Set(
      walkthrough
        ? mounted.value
            .filter((turn) => turn.live && (statusShown(turn) || stepCountOf(turn) > 0))
            .map((turn) => turn.turnId)
        : [],
    ),
);

const blockCount = computed(() =>
  messages.value.reduce((sum, message) => sum + (message.contentBlocks?.length ?? 1), 0),
);

const windowed = computed(() => blockCount.value > WINDOW_BLOCKS);
const mounted = computed(() =>
  windowed.value ? turns.value.slice(-windowTurns.value) : turns.value,
);
// The caption counts messages, and a turn holds a prompt and its answer.
const hiddenCount = computed(() =>
  turns.value
    .slice(0, turns.value.length - mounted.value.length)
    .reduce((sum, turn) => sum + (turn.user ? 1 : 0) + (turn.answer ? 1 : 0), 0),
);

// Every committed batch changes this, so following lands in the same frame as the DOM commit (`00` §5.6).
const contentVersion = computed(() => {
  const last = messages.value[messages.value.length - 1];
  const blocks = last?.contentBlocks ?? [];
  const tail = blocks[blocks.length - 1];
  return `${messages.value.length}:${blocks.length}:${tail?.text?.length ?? 0}:${session.value?.turn.state ?? ""}`;
});

const scroll = useTranscriptScroll({
  container: root,
  follow: () => (props.readonly ? false : (session.value?.ui.follow ?? true)),
  setFollow: (follow) => props.sid && live?.setFollow(props.sid, follow),
  savedTop: () => session.value?.scroll.top ?? "bottom",
  saveTop: (top) => props.sid && live?.setScroll(props.sid, top),
  content: contentVersion,
  latestTurn: () => turns.value[turns.value.length - 1]?.turnId ?? null,
  session: () => props.sid ?? null,
  reducedMotion: () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true,
});

// Only while the reader has scrolled up; following keeps the latest in view, so the pill would point at nothing.
const jumpShown = computed(() => !props.readonly && !!session.value && !session.value.ui.follow);
const unseen = computed(() => session.value?.ui.unseen ?? 0);
const jumpLabel = computed(() =>
  unseen.value > 0
    ? t("assistant.scroll.jumpToLatestCount", { count: unseen.value })
    : t("assistant.scroll.jumpToLatest"),
);
const jumpName = computed(() =>
  unseen.value > 0
    ? t("assistant.scroll.jumpToLatestName", { count: unseen.value })
    : t("assistant.scroll.jumpToLatest"),
);

function jumpToLatest(): void {
  trackAssistant("ai_scroll_jump", { unseen: unseen.value });
  scroll.jumpToLatest();
}

// A shared answer link lands on its answer once, after the turns mount.
function revealLinkedAnswer(): void {
  if (typeof window === "undefined") return;
  const linked = answerTurnOf(window.location.hash);
  // A link names the server's turn id; a turn streamed in this tab keys on its own id until reload.
  const turn = linked
    ? turns.value.find(
        (candidate) =>
          candidate.turnId === linked || footerOf(candidate.answer)?.serverTurnId === linked,
      )
    : null;
  const el = turn ? document.getElementById(answerAnchor(turn.turnId)) : null;
  if (!el || !root.value?.contains(el)) return;
  if (props.sid && live) live.setFollow(props.sid, false);
  el.scrollIntoView?.({ block: "start" });
  el.focus({ preventScroll: true });
}

// A reloaded turn that followed a compaction carries the line on its prompt; it reads as a divider above it.
function compactionOf(message: ChatMessage | null | undefined): string | null {
  const block = message?.contentBlocks?.find((candidate) => candidate.compactedAt !== undefined);
  return block?.message ? String(block.message) : null;
}

// While a card waits the card itself is the turn's status; a followed turn speaks in the shell's elsewhere row.
function statusShown(turn: TranscriptTurn): boolean {
  const current = session.value;
  return (
    turn.live &&
    !props.readonly &&
    !!current &&
    !current.pendingApproval &&
    current.turnMeta.ownedByThisTab
  );
}

// A finished answer's blocks never change, so its step count is read once per message.
const stepCounts = new WeakMap<ChatMessage, number>();

function stepCountOf(turn: TranscriptTurn): number {
  if (!turn.answer) return 0;
  if (turn.live) return trailRowCount(stepsOf(turn.answer, ""));
  const key = toRaw(turn.answer);
  const known = stepCounts.get(key);
  if (known !== undefined) return known;
  const count = trailRowCount(stepsOf(turn.answer, ""));
  stepCounts.set(key, count);
  return count;
}

function stepsLabel(turn: TranscriptTurn): I18nText | null {
  const count = stepCountOf(turn);
  return count ? t("assistant.steps.summary", { count }, count) : null;
}

function liveStatus(turn: TranscriptTurn): WalkthroughLiveStatus {
  const current = session.value!;
  return {
    turn: current.turn,
    meta: current.turnMeta,
    ownedByThisTab: current.turnMeta.ownedByThisTab,
    answer: turn.answer,
  };
}

function turnName(turn: TranscriptTurn): I18nText {
  return t("assistant.transcript.turnLabel", { n: turn.number, prompt: turn.firstLine });
}

// An answer with no text has nothing to copy, and a failed one acts only through its outcome block (`30` §8.3).
function answerActionsFor(turn: TranscriptTurn): boolean {
  const said = turn.answer?.contentBlocks?.some(
    (block) =>
      (block.type === "text" && !!block.text?.trim()) ||
      (block.type === "findings" && !!block.findings),
  );
  return !!props.sid && !!live && !props.readonly && !running.value && !!said && !turn.live;
}

// A sent message's Copy and Edit act on the composer, so a readonly page and a running turn offer none.
function promptActionsFor(turn: TranscriptTurn): boolean {
  return !!turn.user && !!props.sid && !!live && !closed.value && !running.value;
}

// A failed turn acts through its outcome block, and a stale one has Re-run as its one path to new data.
function canRegenerate(turn: TranscriptTurn): boolean {
  return !turn.outcomes.some((outcome) => outcome.record.kind === "failed");
}

// An answer over data that has since moved on re-runs over its range ending now, not as a regenerate.
function freshRerunOf(turn: TranscriptTurn): { turnId: string; range: I18nText | null } | null {
  const steps = stepsOf(turn.answer, session.value?.org ?? "");
  if (!turn.isLast || !turn.user || !isStaleAnswer(steps, Date.now())) return null;
  // The same window the rerun applier takes, so the tooltip names what the click asks for.
  const window = windowsOf(steps)[0] ?? promptRange(turn.user, askedWindowOf(turn.turnId));
  return { turnId: turn.turnId, range: window ? rerunRangeText(window) : null };
}

function rerunRangeText(window: { from: number; to: number }): I18nText {
  const minutes = Math.round((window.to - window.from) / 60_000);
  if (minutes < 1) return rangeText(window);
  if (minutes % 1440 === 0)
    return t("assistant.footer.theLastDays", { n: minutes / 1440 }, minutes / 1440);
  if (minutes % 60 === 0) return t("assistant.footer.theLastHours", { n: minutes / 60 });
  return t("assistant.footer.theLastMinutes", { n: minutes });
}

// Only the latest finished answer suggests what to ask next; a failed, stopped or unsaved one does not.
const followUps = computed(() => {
  const current = session.value;
  if (!current || !props.sid || !live || props.readonly || running.value) return [];
  if (current.turn.state === "done" && current.turn.saved === "not_saved") return [];
  return latestFollowUps(messages.value, current.ui.activeVersion);
});

// Suggestions mount after the answer ends, so a reader already at the latest line is kept there.
watch(
  () => followUps.value.length,
  (count, before) => {
    const node = root.value;
    if (!node || !count || before) return;
    const atEnd = node.scrollHeight - node.scrollTop - node.clientHeight < 32;
    if (atEnd) void nextTick(() => node.scrollTo({ top: node.scrollHeight }));
  },
);

// A suggestion fills the composer for the reader to edit; it never sends on its own.
function pickFollowUp(text: string): void {
  if (!props.sid) return;
  agentStore()?.stage(props.sid, { text, mode: "replace" });
  live?.focusComposer();
}

// The picker's name is not re-read while focus stays inside it, so the switch is spoken (EB-09 AC 12).
function selectVersion(turnId: string, n: number, count: number): void {
  if (!props.sid || !live) return;
  live.selectVersion(props.sid, turnId, n);
  announceComposer(props.sid, t("assistant.message.versionName", { n, count }));
  trackAssistant("ai_thread_action", { action: "version_switch" });
}

// The answer's turn as its evidence blocks read it; a shared page has no session and no org of its own.
function turnView(turn: TranscriptTurn): AssistantTurnView {
  const kinds = turn.outcomes.map((outcome) => outcome.record.kind);
  const outcome: AssistantTurnView["outcome"] = turn.live
    ? "live"
    : kinds.includes("failed") || kinds.includes("cancelledElsewhere") || kinds.includes("expired")
      ? "failed"
      : kinds.includes("stopped")
        ? "stopped"
        : kinds.includes("doneNotSaved")
          ? "done_not_saved"
          : "done";
  return {
    sid: props.sid ?? null,
    turnId: turn.turnId,
    org: session.value?.org ?? "",
    prompt: turn.user,
    askedWindow: askedWindowOf(turn.turnId),
    openable: props.openable,
    outcome,
    isLast: turn.isLast,
    startedAt: turn.live ? (session.value?.turnMeta.startedAt ?? null) : null,
  };
}

// The server keeps its own history, so its failed save offers no retry; Details name the turn.
function notSavedRecord(turnId: string): TurnOutcomeRecord {
  if (!persistence.value) return { kind: "doneNotSaved" };
  const meta = session.value?.turnMeta;
  return {
    kind: "doneNotSaved",
    code: "persistence_failed",
    action: "none",
    turnId: meta?.serverTurnId ?? meta?.turnId ?? turnId,
    ...(props.sid && { sessionId: props.sid }),
    ...(meta?.traceId && { traceId: meta.traceId }),
  };
}

function askedWindowOf(turnId: string): { from: number; to: number } | null {
  return session.value?.annotations?.[turnAnnotationKey(turnId, "window")]?.window ?? null;
}

function manualRouteFor(turn: TranscriptTurn): QueryRef | null {
  const range = promptRange(turn.user, askedWindowOf(turn.turnId));
  return manualRouteOf(turn.answer, range, session.value?.org ?? "");
}

// "Open in Logs instead" is the non-AI path; it opens through the explorer applier.
async function onManualRoute(query: QueryRef, turnId: string): Promise<void> {
  if (!props.sid || !evidence) return;
  const sid = props.sid;
  const result = await evidence.dispatch(sid, {
    kind: "open_in_explorer",
    query,
    explorer: explorerOf(query),
  });
  if (!result.ok && result.reason === "other_org")
    evidence.announce(sid, t("assistant.evidence.otherOrg", { org: raw(query.org) }));
  trackAssistant(
    "ai_turn_recovered",
    { action: "manual_route", succeeded: result.ok },
    { sid, turnId },
  );
}

function turnAgent(turn: TranscriptTurn): AgentId {
  return turn.user?.agentId ?? currentAgent(session.value ?? { messages: messages.value });
}

// A refused pick is on the composer; a failed hand-off is one row, at the marker's place.
function outcomesOf(turn: TranscriptTurn): TranscriptTurn["outcomes"] {
  const current = session.value?.turn;
  const row = turn.isLast && current ? composerRowOf(current)?.code : undefined;
  const handoff = turn.user?.handoffFailed ? "handoff_failed" : undefined;
  return turn.outcomes.filter(
    ({ record }) => !record.code || (record.code !== row && record.code !== handoff),
  );
}

function carried(turn: TranscriptTurn): { questions: number; answers: number } {
  const before = turns.value.slice(0, turn.number - 1);
  return {
    questions: before.filter((entry) => entry.user).length,
    answers: before.filter((entry) => entry.answer).length,
  };
}

function handoffError(failed: { from: AgentId; to: AgentId }): AssistantError {
  return {
    ...ERROR_LEDGER.handoff_failed,
    code: "handoff_failed",
    agent: failed.to,
    handoffFrom: failed.from,
  };
}

// Actions stay while the pick is still pending on the newest turn; a later send or Keep going settles it.
function handoffOpen(turn: TranscriptTurn): boolean {
  return (
    turn.isLast &&
    !running.value &&
    !!turn.user?.handoffFailed &&
    session.value?.nextAgentId === turn.user.handoffFailed.to
  );
}

function onHandoffAction(action: OutcomeAction, turn: TranscriptTurn): void {
  if (action !== "retry" || !props.sid) return;
  const failed = turn.outcomes.find((outcome) => outcome.record.code === "handoff_failed");
  if (failed) return onOutcome("retry", failed.record);
  const text = String(turn.user?.content ?? "");
  const snapshot = { text, chips: [], images: [], mentions: [], timeOverride: null };
  void agentStore()?.resend(props.sid, snapshot, "continue");
}

function suggestionOf(turn: TranscriptTurn): HandoffSuggestion | null {
  if (!turn.isLast || running.value || closed.value) return null;
  return session.value?.turnMeta.handoffSuggestion ?? null;
}

function acceptSuggestion(reason: string): void {
  if (!props.sid) return;
  const prompt = reason
    ? t("assistant.handoff.suggest.promptReason", { reason: raw(reason) })
    : t("assistant.handoff.suggest.prompt");
  void agentStore()?.acceptHandoff(props.sid, String(prompt));
}

function onOutcome(action: OutcomeAction, record: TurnOutcomeRecord): void {
  // Copy request comes only from the shell's 402 block, which holds the usage it copies.
  if (action === "copy_request") return;
  if (props.sid && live) live.outcomeAction(props.sid, action, record);
}

async function showEarlier(): Promise<void> {
  await scroll.preserveAnchor(() => {
    windowTurns.value += WINDOW_TURNS;
  });
  trackAssistant("ai_transcript_window", { turns_mounted: mounted.value.length });
}

/** Go to answer and `Ctrl+↑` land on the latest answer's start (`30` §1.6). */
function focusLatestAnswer(): boolean {
  const answers = root.value?.querySelectorAll<HTMLElement>("[data-answer]");
  const last = answers?.[answers.length - 1];
  if (!last) return false;
  last.focus();
  return true;
}

let observer: IntersectionObserver | null = null;
let answerObserver: IntersectionObserver | null = null;

// Each running turn mounts its own row, so the observer follows the live turn, not a template ref.
const liveTurnId = computed(() =>
  props.readonly ? null : (mounted.value.find((turn) => turn.live)?.turnId ?? null),
);

// The strip shows the status text only while the row itself is out of view (HT-01 AC 8).
function observeStatusRow(): void {
  observer?.disconnect();
  observer = null;
  const el = root.value?.querySelector<HTMLElement>("[data-status-row]");
  if (!el) return emit("status-visible", false);
  // Following keeps a freshly mounted row in view, so the strip never doubles it before the first callback.
  emit("status-visible", true);
  if (typeof IntersectionObserver === "undefined") return;
  observer = new IntersectionObserver(
    (entries) =>
      emit(
        "status-visible",
        entries.some((entry) => entry.isIntersecting),
      ),
    { root: root.value },
  );
  observer.observe(el);
}

// A card hides the row and an answer brings it back, so the row's key names both (A1).
const statusRowKey = computed(() =>
  liveTurnId.value && !session.value?.pendingApproval && session.value?.turnMeta.ownedByThisTab
    ? liveTurnId.value
    : null,
);

watch(statusRowKey, observeStatusRow, { flush: "post" });

// The latest article changes when a turn is added or its answer mounts, so the key names both.
const latestAnswerKey = computed(() => {
  const last = mounted.value.at(-1);
  return last ? `${props.sid ?? ""}:${last.turnId}:${last.answer ? "answer" : "status"}` : null;
});

function observeLatestAnswer(): void {
  answerObserver?.disconnect();
  answerObserver = null;
  const answers = root.value?.querySelectorAll<HTMLElement>("[data-answer]");
  const el = answers?.[answers.length - 1];
  if (!el) return emit("answer-visible", false);
  if (typeof IntersectionObserver === "undefined") return emit("answer-visible", true);
  answerObserver = new IntersectionObserver(
    (entries) =>
      emit(
        "answer-visible",
        entries.some((entry) => entry.isIntersecting),
      ),
    { root: root.value },
  );
  answerObserver.observe(el);
}

watch(latestAnswerKey, observeLatestAnswer, { flush: "post" });

// Following pins the bottom, so a short viewport would show an outcome's action without its title (`30` §4.3).
watch(
  () => {
    const last = turns.value.at(-1);
    if (props.readonly || !last) return null;
    return {
      turn: `${props.sid ?? ""}:${last.turnId}`,
      keys: last.outcomes.map((o) => o.key).join("|"),
    };
  },
  async (now, before) => {
    // Only an outcome the same turn just gained counts; opening another chat is not a new outcome.
    if (!now?.keys || !before || before.turn !== now.turn || before.keys === now.keys) return;
    emit("outcome-shown");
    await nextTick();
    const article = Array.from(
      root.value?.querySelectorAll<HTMLElement>("article[data-turn-id]") ?? [],
    ).find((node) => `${props.sid ?? ""}:${node.dataset.turnId}` === now.turn);
    const blocks = article?.querySelectorAll<HTMLElement>('[data-test="assistant-turn-outcome"]');
    const block = blocks?.[blocks.length - 1];
    if (block) scroll.reveal(block);
  },
  { flush: "post" },
);

watch(
  () => props.sid,
  () => {
    windowTurns.value = WINDOW_TURNS;
  },
);

// The pane reads its answer from here; a delta changes neither the message nor the view it reads.
const paneTurn = computed(() => {
  const id = walkthrough?.turnId.value;
  return id ? (turns.value.find((candidate) => candidate.turnId === id) ?? null) : null;
});

const paneView = computed(() => (paneTurn.value ? views.value.get(paneTurn.value.turnId) : null));

watch(
  [
    () => paneTurn.value?.turnId,
    () => (paneTurn.value ? toRaw(paneTurn.value.answer ?? pendingAnswer) : null),
    () => paneTurn.value?.live,
    () => paneView.value?.outcome,
    () => paneView.value?.org,
    () => paneView.value?.openable,
    () => paneView.value?.hiddenByOwner,
  ],
  () => {
    const turn = paneTurn.value;
    if (!walkthrough) return;
    walkthrough.entry.value = turn
      ? { message: turn.answer ?? pendingAnswer, turn: paneView.value ?? null, live: turn.live }
      : null;
  },
  { immediate: true },
);

// An answer with no step never takes the pane, so the pane waits for a new one's first step.
const steppedTurnId = computed(
  () => turns.value.findLast((turn) => stepCountOf(turn) > 0)?.turnId ?? null,
);

// An open pane moves to the last answer: always while it runs, and for one live sync adopted only
// when the pane showed the answer before it, so a reader of an older answer keeps their place.
watch([() => props.sid, steppedTurnId], ([sid, id], [sidBefore, idBefore]) => {
  const last = turns.value.at(-1);
  if (!walkthrough || !id || sid !== sidBefore || id === idBefore || last?.turnId !== id) return;
  if (last.live || walkthrough.turnId.value === idBefore) walkthrough.follow(id);
});

onMounted(() => {
  observeStatusRow();
  observeLatestAnswer();
  void nextTick(revealLinkedAnswer);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  answerObserver?.disconnect();
  if (walkthrough) walkthrough.entry.value = null;
});

defineExpose({ jumpToLatest: scroll.jumpToLatest, focusLatestAnswer, root });
</script>
