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
  <div
    ref="root"
    data-test="assistant-composer-root"
    data-dd-privacy="mask"
    class="flex shrink-0 flex-col px-3 pt-1.5 pb-2"
    @input.capture="noteInputType"
  >
    <AssistantComposerQueue
      v-if="queue.queued.value.length"
      :items="queue.queued.value"
      :held="queue.held.value"
      :sendable="!running"
      :can-send-now="canSendNow"
      @edit="editQueued"
      @remove="removeQueued"
      @send="sendHeldQueue"
      @send-now="sendQueuedNow"
    />
    <div class="relative">
      <AssistantMentionMenu
        ref="mention"
        :open="mentionAt !== null"
        :query="mentionQuery"
        :org="org"
        :listbox-id="listboxId"
        :sid="liveSid"
        :page="context.page.value"
        @select="pickMention"
        @close="endMention"
      />
      <AssistantComposerFrame
        ref="textbox"
        :model-value="shownText"
        :state="state"
        :inert="inertKind !== null"
        :opening="opening"
        :listening="voice.listening.value"
        :readonly="inertKind !== null"
        :placeholder="placeholder"
        :input-attrs="textboxAttrs"
        :mentions="stagedChips"
        :tabindex="inertKind ? -1 : undefined"
        placeholder-tone="strong"
        data-test="assistant-composer"
        :data-state="state"
        @update:model-value="onInput"
        @keydown="onKeydown"
        @paste="onPaste"
        @focus="refreshPageContext"
        @blur="onBlur"
        @token-hover="onTokenHover"
      >
        <template v-if="stripShown" #strip>
          <AssistantComposerStrip
            :notice="notice"
            :sentence-id="noticeId"
            :keep-chips="chipsRow"
            @action="onNoticeAction"
          >
            <span
              v-if="storageBlocked && attached"
              class="inline-flex shrink-0 items-center pe-1"
              data-test="assistant-composer-storage-hint"
            >
              <OIcon :name="assistantGlyph.info" size="xs" class="text-text-secondary" />
              <span :id="storageHintId" class="sr-only">{{
                t("assistant.client.storageBlocked")
              }}</span>
              <OTooltip :content="t('assistant.client.storageBlocked')" />
            </span>
            <template v-if="!replying">
              <span
                v-for="chip in sendChips"
                :key="chip.id"
                class="inline-flex shrink-0"
                data-test="assistant-composer-send-chip"
              >
                <AssistantContextChip
                  :chip="chip"
                  :popup="false"
                  @remove="emit('remove-send-chip', chip.id)"
                />
              </span>
            </template>
            <slot v-if="!replying" name="chips" />
            <template #link-askAdmin>
              <AssistantAskAdminPopover kind="access" :org="org">
                <template #trigger>
                  <OButton
                    variant="ghost-primary"
                    size="chip"
                    :class="STRIP_LINK_CLASS"
                    data-test="assistant-composer-ask-admin"
                  >
                    {{ t("assistant.gate.noPermission.askAdmin") }}
                  </OButton>
                </template>
              </AssistantAskAdminPopover>
            </template>
          </AssistantComposerStrip>
        </template>
        <template #bar>
          <AssistantComposerBottomRow
            :dictating="voice.mine.value && voice.phase.value !== 'requesting'"
          >
            <template #plus>
              <AssistantComposerPlusMenu
                :actions="plusActions"
                :disabled="inertKind !== null"
                @select="onPlus"
              />
            </template>
            <template #recording>
              <AssistantDictationWave
                :elapsed-ms="voice.elapsedMs.value"
                :level="voice.level.value"
                :processing="voice.phase.value === 'processing'"
              />
            </template>
            <template #agent>
              <AssistantAgentPicker :sid="sid" :disabled="inertKind !== null || accessLost" />
            </template>
            <template #mic>
              <AssistantDictateButton
                v-if="voice.mic.value !== 'none'"
                :phase="accessLost || inertKind ? 'unavailable' : voice.phase.value"
                :disabled-reason="voice.helperLine.value ?? micOffReason"
                @press="onMicPress"
              />
            </template>
            <template #send>
              <AssistantIconButton
                v-if="queueShown"
                :size="BAR_CONTROL_SIZE"
                :label="t('assistant.composer.queueLabel')"
                :icon="assistantGlyph.queue"
                data-test="assistant-queue"
                @click="byPointer(queueOrHold)"
              />
              <AssistantIconButton
                v-if="showStop"
                variant="primary"
                :size="BAR_CONTROL_SIZE"
                :label="t('assistant.turn.stopLabel')"
                :icon="assistantGlyph.stop"
                :loading="state === 'stopping'"
                :class="SEND_ACTION_CLASS"
                data-test="assistant-stop"
                @click="stop"
              />
              <AssistantIconButton
                v-else
                variant="primary"
                :size="BAR_CONTROL_SIZE"
                :label="sendLabel"
                :icon="assistantGlyph.send"
                :disabled="!canSend"
                :disabled-reason="sendBlockedReason"
                :class="SEND_ACTION_CLASS"
                data-test="assistant-send"
                @click="trySend"
              />
            </template>
          </AssistantComposerBottomRow>
        </template>
      </AssistantComposerFrame>
      <AssistantDictationTail
        :field="textbox?.textarea ?? null"
        :before="text.slice(0, voice.anchor.value)"
        :tail="voice.tail.value"
      />
    </div>

    <span role="status" aria-live="polite" class="sr-only" data-test="assistant-composer-status">
      <span v-if="status" :key="status.seq">{{ status.text }}</span>
    </span>

    <OFile
      ref="file"
      class="hidden"
      accept="image/png,image/jpeg"
      multiple
      :model-value="null"
      :max-size="MAX_IMAGE_SIZE_BYTES"
      @change="onPicked"
      @rejected="onRejected"
    />
    <!-- The tray draws a token's card, so it stays mounted while the strip has no chips row, notice or not. -->
    <div v-if="!chipsRow && !replying && inlineIds.size > 0" class="hidden">
      <slot name="chips" />
    </div>
  </div>
</template>

<script lang="ts">
import type {
  AssistantHostAdapter,
  ComposerSnapshot,
  ContextChip,
  CreditThreshold,
  Sid,
  TurnTerminal,
} from "@/composables/assistant";
import type { AssistantUsage } from "@/services/assistant";
import type { I18nText } from "@/types/i18n";

export interface AssistantComposerProps {
  sid: Sid | null;
  density?: "compact" | "roomy";
  host?: AssistantHostAdapter;
  /** Only the composer the user sees announces, restores and takes focus requests. */
  visible?: boolean;
  /** Send waits while the host counts a `retry_after` down; the reason says why. */
  cooldownReason?: I18nText;
  /** Access went mid-session: the draft stays readable and nothing can be sent. */
  accessLost?: boolean;
  /** Another tab or device holds this answer's approval card, so nothing is added to the answer. */
  approvalElsewhere?: boolean;
  /** The container just opened; the frame plays its one border sweep. */
  opening?: boolean;
  /** The 70 % / 90 % included-credit notice; the shell decides when it shows. */
  lowCredits?: { threshold: CreditThreshold; usage: AssistantUsage } | null;
  /** Chips the host adds to the next message only when it is sent; shown in the strip and removable. */
  sendChips?: ContextChip[];
}

export interface AssistantComposerEmits {
  /** The run-limit notice's link; the shell owns the running-chats list. */
  (e: "show-running"): void;
  /** The low-credit notice's Plans or Dismiss link. */
  (e: "low-credits", action: "manage" | "dismiss"): void;
  /** The user removed one of `sendChips`. */
  (e: "remove-send-chip", id: string): void;
  /** A refused send took its `sendChips` back out of the draft. */
  (e: "send-chips-withdrawn", sid: Sid): void;
}

/** A starter prompt over a draft this long asks Replace · Append · Cancel (IW-06 AC 5). */
export const PREFILL_CHOICE_CHARS = 500;

// Long enough that typing a query speaks once, not per key.
const MENTION_ANNOUNCE_MS = 400;

const CARET_KEYS: ReadonlySet<string> = new Set(["ArrowLeft", "ArrowRight", "Home", "End"]);

const THREAD_WINDOW_MS = 30 * 60_000;

/** How long a first Escape during an answer waits for the second that stops it. */
export const ESC_STOP_WINDOW_MS = 2_500;

const ASSISTANT_ROOT_SELECTOR = "[data-assistant-root]";

// Either control returns with the card's next render, so focus waits for it.
const REPLY_SELECTOR =
  '[data-test="assistant-approval-reply"], [data-test="assistant-question-other"]';

const CARD_SELECTOR =
  '[data-test="assistant-approval-card"], [data-test="o2-ai-paid-usage-consent"]';
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, useId, watch } from "vue";
import { useRouter } from "vue-router";

import AssistantAgentPicker from "@/components/ai-assistant/agents/AssistantAgentPicker.vue";
import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { billingHrefOf } from "@/components/ai-assistant/credits/AssistantCreditManage.vue";
import AssistantMentionMenu, {
  type MentionOption,
} from "@/components/ai-assistant/context/AssistantMentionMenu.vue";
import AssistantAskAdminPopover from "@/components/ai-assistant/gate/AssistantAskAdminPopover.vue";
import AssistantContextChip from "@/components/ai-assistant/context/AssistantContextChip.vue";
import {
  carryMentions,
  inlineMentionIds,
  insertMention,
  mentionRanges,
  placeTokens,
  recordLoss,
  selectTokenToDelete,
  takeLoss,
  tokenAround,
  heldEndedMention,
  typedMention,
  withoutTokens,
  type MentionLoss,
  type TypedMention,
} from "@/components/ai-assistant/context/mentionTokens";
import { isCreditsRefusal } from "@/components/ai-assistant/turn/creditsRefusal";
import {
  MAX_IMAGES,
  MAX_PROMPT_CHARS,
  STALL_MS,
  UNDO_WINDOW_MS,
  assistantFocusCard,
  assistantGoToAnswer,
  isLongPaste,
  isRunning,
  pastedTextChip,
  pushRecentMention,
  readRecall,
  refreshPageContext,
  registerAssistantFocusTarget,
  registerEscapeRung,
  turnLockKey,
  useAssistantContext,
  useAssistantPlacement,
  useAssistantStore,
} from "@/composables/assistant";
import {
  DEFAULT_AGENT,
  agentIdOf,
  agentName,
  currentAgent,
  errorTitle,
  nextAgent,
  openTabWithoutOpener,
} from "@/composables/assistant/pure";
import useBreakpoint from "@/composables/useBreakpoint";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OFile from "@/lib/forms/File/OFile.vue";
import type { FileRejection, FileValue } from "@/lib/forms/File/OFile.types";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import assistantService from "@/services/assistant";
import { trackAssistant } from "@/services/assistantAnalytics";
import { MAX_IMAGE_SIZE_BYTES } from "@/ts/interfaces/chat";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatBytes, formatOrgDay } from "@/utils/formatters";
import { isMacOS } from "@/utils/keyboardShortcuts";
import { getUUIDv7 } from "@/utils/uuid";

import AssistantComposerBottomRow, {
  BAR_CONTROL_SIZE,
  SEND_ACTION_CLASS,
} from "./AssistantComposerBottomRow.vue";
import { attachImageFiles, imageTooBigLine, type ImageCap } from "./composerImages";
import AssistantComposerFrame, { type ComposerTokenHover } from "./AssistantComposerFrame.vue";
import AssistantComposerQueue from "./AssistantComposerQueue.vue";
import AssistantComposerPlusMenu, {
  type ComposerPlusAction,
} from "./AssistantComposerPlusMenu.vue";
import AssistantComposerStrip from "./AssistantComposerStrip.vue";
import AssistantDictateButton from "./AssistantDictateButton.vue";
import AssistantDictationTail from "./AssistantDictationTail.vue";
import AssistantDictationWave from "./AssistantDictationWave.vue";
import {
  lineCount,
  micHelpUrl,
  pickNotice,
  promptLengthNotice,
  sentenceNotice,
  type ComposerNotice,
  type NoticeAction,
} from "./composerNotice";
import {
  BUSY_CODES,
  CAP_NOTICE_MS,
  announceComposer,
  composerLayoutKey,
  composerRowOf,
  composerUi,
  moveDraft,
  forgetComposerUi,
  noteCap,
  noteDraftCleared,
  STRIP_LINK_CLASS,
  useComposerWidth,
} from "./composerUi";
import { useAssistantVoice } from "./useAssistantVoice";
import {
  newSteerId,
  postSteer,
  queueFirst,
  useComposerQueue,
  type QueuedMessage,
} from "./useComposerQueue";
import { helpBrand } from "./voiceEngine";

const props = withDefaults(defineProps<AssistantComposerProps>(), {
  density: "compact",
  host: undefined,
  visible: true,
  cooldownReason: undefined,
  accessLost: false,
  opening: false,
  lowCredits: null,
  sendChips: () => [],
});

const emit = defineEmits<AssistantComposerEmits>();

const { t } = useI18nTyped();
const store = useAssistantStore();
const placement = useAssistantPlacement(store);
const router = useRouter();
const { mdUp } = useBreakpoint();
const root = ref<HTMLElement | null>(null);
const textbox = ref<InstanceType<typeof AssistantComposerFrame> | null>(null);
const file = ref<InstanceType<typeof OFile> | null>(null);
const mention = ref<InstanceType<typeof AssistantMentionMenu> | null>(null);
const width = useComposerWidth(root);
const uid = useId();
const listboxId = `assistant-mention-${uid}`;
const noticeId = `assistant-composer-notice-${uid}`;
const storageHintId = `assistant-composer-storage-${uid}`;

// View state only; every draft write is a store action.
const blockedLine = ref<I18nText | null>(null);
let steering = false;
const droppedImages = ref(0);
const mentionAt = ref<number | null>(null);
const mentionQuery = ref("");
// A query of several words that matched nothing; it stays shut while those words grow.
let endedMention: Pick<TypedMention, "at" | "query"> | null = null;
const prefillPending = ref<{ text: string; chips: ContextChip[]; homeStarter?: boolean } | null>(
  null,
);
// The last long paste, offered back as plain text until the next edit or send (D4 decision 10).
const pasteOffer = ref<{ chipId: string; text: string; at: number } | null>(null);
const now = ref(Date.now());
let emptyEnterSaid = false;
let mentionTimer: ReturnType<typeof setTimeout> | null = null;
// The draft as an IME composition began; its interim strings only move tokens, its end may unstage one.
let composeBase: { text: string; chips: ContextChip[] } | null = null;
// Per chat, the edits that unstaged a mention since the field last took its text from elsewhere (a send, recall).
const mentionLosses = new Map<Sid, { text: string; losses: MentionLoss[] }>();
// Only the browser's own undo stages a lost chip again, so retyping the same text never does.
let undoing = false;
let pointerDown = false;
let cancelDeferredClose: (() => void) | null = null;
let clearedTimer: ReturnType<typeof setTimeout> | null = null;
let capTimer: ReturnType<typeof setTimeout> | null = null;
const escArmed = ref(false);
let escTimer: ReturnType<typeof setTimeout> | null = null;
const usedSendIds = new Set<string>();
const offs: (() => void)[] = [];

function el(): HTMLTextAreaElement | null {
  return textbox.value?.textarea ?? null;
}

const ownSession = computed(() => store.state.sessions[props.sid ?? ""] ?? null);
// A chat of another user+org is never written to, so an org switch leaves this composer empty (D21).
const session = computed(() =>
  ownSession.value && ownSession.value.userOrgKey === store.state.userOrgKey
    ? ownSession.value
    : null,
);
const liveSid = computed(() => session.value?.sid ?? null);
const composer = computed(() => session.value?.composer ?? null);
const context = useAssistantContext(liveSid, { store });
const org = computed(() => session.value?.org ?? String(context.page.value?.org_id ?? ""));
const text = computed(() => composer.value?.text ?? "");
const images = computed(() => composer.value?.images ?? []);
const stagedChips = computed(() =>
  (composer.value?.chips ?? []).filter((chip) => chip.provenance !== "page"),
);
const inlineIds = computed(() => inlineMentionIds(text.value, stagedChips.value));
// What the user added and the strip shows: an image, or a staged chip other than the time or a token in the text.
const attached = computed(
  () =>
    images.value.length > 0 ||
    stagedChips.value.some((chip) => chip.kind !== "time" && !inlineIds.value.has(chip.id)),
);
const chipsRow = computed(() => !replying.value && (attached.value || props.sendChips.length > 0));
// An empty box draws no strip: it holds only a notice, or the chips the user added.
const stripShown = computed(() => !!notice.value || chipsRow.value);
// A bare `@` is an unfinished mention, not a question (CT-05).
const hasContent = computed(() => /[^@\s]/.test(text.value) || attached.value);
const storageBlocked = computed(() => store.drafts.storageBlocked.value);
const ui = computed(() => composerUi(props.sid ?? ""));
const status = computed(() => (liveSid.value ? composerUi(liveSid.value).status : ui.value.status));

const turn = computed(() => session.value?.turn ?? null);
const elsewhere = computed(
  () => !!turn.value && isRunning(turn.value) && !session.value?.turnMeta.ownedByThisTab,
);
const running = computed(() => !!turn.value && isRunning(turn.value));
const replying = computed(
  () => composer.value?.mode === "reply" && !!session.value?.pendingApproval,
);
const asking = computed(() => session.value?.pendingApproval?.kind === "question");
const editing = computed(() => composer.value?.editing ?? null);
// Reply is the one way to type under an approval card; its Enter answers the card.
const inertKind = computed<"approval" | "asking" | "consent" | null>(() => {
  if (session.value?.pendingApproval && !replying.value)
    return asking.value ? "asking" : "approval";
  return session.value?.turn.state === "awaiting_consent" ? "consent" : null;
});

// The mic and the recall sheet follow the pointer, not the width, so a narrow desktop window keeps its keyboard.
const coarse = ref(!!window.matchMedia?.("(pointer: coarse)").matches);

const voice = useAssistantVoice({
  field: el,
  ensureSid,
  draftOf: (id) => store.state.sessions[id]?.composer.text ?? null,
  writeDraft(id, value) {
    freshSendId(id);
    emptyEnterSaid = false;
    writeText(id, value);
  },
  blocked: () => !props.visible || !!inertKind.value || props.accessLost,
  tap: () => {
    if (props.visible && inertKind.value) assistantFocusCard();
  },
  touch: () => !mdUp.value && coarse.value,
  say,
});

// The textbox shows the unsettled tail; the draft never holds it.
const shownText = computed(() => voice.shown(text.value));

const state = computed(() => {
  if (inertKind.value) return "inert";
  if (replying.value) return "reply";
  if (props.accessLost) return "locked";
  if (turn.value?.state === "stopping") return "stopping";
  if (voice.mine.value) return "listening";
  if (elsewhere.value) return "elsewhere";
  if (running.value) return "running";
  return hasContent.value ? "draft" : "empty";
});

// Reply rows send while the turn waits; an inert box shows Send off because the card is the way out (K7).
const showStop = computed(
  () => running.value && !elsewhere.value && !replying.value && !inertKind.value,
);
// Enter queues typed text while this tab's answer runs; the button is the same action for a mouse. An edit is never queued.
const queueShown = computed(() => showStop.value && hasContent.value && !editing.value);
watch(showStop, (live) => live || disarmEscape());

// After 30 s without a frame the answering line goes quiet; the clock runs only while a turn does.
const clock = ref(Date.now());
let clockTimer: ReturnType<typeof setInterval> | null = null;
watch(
  running,
  (live) => {
    if (live && !clockTimer) clockTimer = setInterval(() => (clock.value = Date.now()), 1_000);
    if (!live && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  },
  { immediate: true },
);
const stalled = computed(() => {
  const meta = session.value?.turnMeta;
  const last = meta?.lastByteAt ?? meta?.lastFrameAt ?? meta?.startedAt ?? null;
  return running.value && last !== null && clock.value - last >= STALL_MS;
});

// An `offline` refusal states the browser's connection, so it ends when the browser is back online.
const browserOnline = ref(typeof navigator === "undefined" || navigator.onLine !== false);
const refusal = computed(() => {
  const error = turn.value ? composerRowOf(turn.value) : null;
  return error?.code === "offline" && browserOnline.value ? null : error;
});
const refusedCode = computed(() => (turn.value?.state === "refused" ? turn.value.error : null));
const busyLeft = ref(0);
let busyTimer: ReturnType<typeof setInterval> | null = null;
const busyUntil = computed(() => {
  const error = refusal.value;
  if (!error || !BUSY_CODES.has(error.code) || !error.retryAfterMs) return 0;
  return (session.value?.turnMeta.endedAt ?? Date.now()) + error.retryAfterMs;
});
const errorRow = computed<I18nText | null>(() => {
  if (busyLeft.value > 0)
    return t("assistant.composer.busy", { product: t("assistant.name"), s: busyLeft.value });
  const error = refusal.value;
  if (!error || BUSY_CODES.has(error.code)) return null;
  if (error.code === "offline") return t("assistant.composer.offline");
  const agent = agentName(agentIdOf(error.agent) ?? shownAgent.value, t);
  return t("assistant.error.agent_unreachable.title", { agent });
});

const noAccessLine = computed(() => t("assistant.composer.noAccess"));

const creditsRefusedAbove = computed(() => isCreditsRefusal(refusedCode.value?.code));
// Out of credits keeps the draft and holds Send; image and mic stay usable (K7).
const creditsOut = computed(
  () => creditsRefusedAbove.value || store.state.capability.creditMode === "exhausted",
);

const canSend = computed(
  () =>
    voice.mine.value ||
    (hasContent.value &&
      text.value.length <= MAX_PROMPT_CHARS &&
      !inertKind.value &&
      !props.accessLost &&
      (replying.value ||
        (!running.value && !props.cooldownReason && busyLeft.value === 0 && !creditsOut.value))),
);
const sendLabel = computed(() => {
  if (!replying.value)
    return shownAgent.value !== DEFAULT_AGENT
      ? t("assistant.composer.sendTo", { agent: agentLabel.value })
      : t("assistant.turn.sendLabel");
  return asking.value ? t("assistant.question.sendAnswer") : t("assistant.composer.sendReply");
});
const lengthNotice = computed(() => promptLengthNotice(text.value.length, MAX_PROMPT_CHARS, t));

const sendBlockedReason = computed(() => {
  if (props.accessLost) return noAccessLine.value;
  if (busyLeft.value > 0) return errorRow.value ?? undefined;
  if (props.cooldownReason) return props.cooldownReason;
  if (creditsOut.value && hasContent.value) return creditsSentence.value;
  if (text.value.length > MAX_PROMPT_CHARS) return lengthNotice.value?.sentence;
  return hasContent.value ? undefined : t("assistant.composer.sendEmpty");
});

const micOffReason = computed<I18nText | undefined>(() => {
  if (props.accessLost) return noAccessLine.value;
  if (inertKind.value) return t("assistant.composer.inert");
  return voice.offline.value && !voice.mine.value ? t("assistant.composer.offline") : undefined;
});

const shownAgent = computed(() => nextAgent(session.value));
const agentLabel = computed(() => agentName(shownAgent.value, t));

const placeholder = computed<I18nText>(() => {
  if (inertKind.value) return raw("");
  if (replying.value) return t("assistant.composer.replyPlaceholder");
  if (shownAgent.value !== DEFAULT_AGENT)
    return t("assistant.composer.askAgentAt", { agent: agentLabel.value });
  return session.value?.messages.length
    ? t("assistant.composer.followUpAt")
    : t("assistant.composer.placeholderAt");
});

const pendingLine = computed<I18nText | null>(() => {
  const next = session.value?.nextAgentId;
  return next && next !== currentAgent(session.value)
    ? t("assistant.agent.pendingSwitch", { agent: agentLabel.value })
    : null;
});

const capLine = computed(() => {
  const cap = composerUi(props.sid ?? "").cap;
  return cap && now.value - cap.at < CAP_NOTICE_MS ? cap.text : null;
});

// A door's staging into a chat that answered in the last 30 min offers a fresh chat instead (`40` §2.4).
const threadLine = computed<I18nText | null>(() => {
  const current = session.value;
  if (!current || current.messages.length === 0 || !current.title) return null;
  if (!current.composer.chips.some((chip) => chip.provenance === "door")) return null;
  const last = store.lastTurnAt(current.sid);
  return last !== null && now.value - last < THREAD_WINDOW_MS
    ? t("assistant.context.inChat", { title: current.title })
    : null;
});

const queue = useComposerQueue({
  sid: () => liveSid.value,
  blocked: () =>
    props.accessLost ||
    !!props.cooldownReason ||
    creditsOut.value ||
    (busyLeft.value > 0 && !!errorRow.value),
  focus: () => void nextTick(() => focusInput("end")),
});

// A followed turn speaks once, in the shell's elsewhere row, which also knows a run this tab started before a reload (B1).
const macOS = isMacOS();
const answeringLine = computed<I18nText | null>(() => {
  if (elsewhere.value) return null;
  const typing = hasContent.value || queue.queued.value.length > 0;
  if (!running.value || !typing || stalled.value || state.value === "stopping") return null;
  return t("assistant.composer.strip.runningQueues");
});

const creditsSentence = computed(() =>
  refusedCode.value && creditsRefusedAbove.value
    ? t("assistant.error.credits_exhausted.title", { org: raw(org.value) })
    : t("assistant.credits.predictedExhausted", { org: raw(org.value) }),
);

const pasteLine = computed(() => t("assistant.context.pastedAsChip"));

const cleared = computed(() => {
  const notice = ui.value.cleared;
  return notice && now.value - notice.at < UNDO_WINDOW_MS ? notice : null;
});
const clearedText = computed<I18nText | null>(() => {
  const notice = cleared.value;
  if (!notice) return null;
  if (notice.from) {
    const title = store.state.sessions[notice.from]?.title;
    return title
      ? t("assistant.composer.draftStayed", { chat: title })
      : t("assistant.composer.draftStayedUnnamed");
  }
  return notice.token
    ? t("assistant.composer.cleared")
    : t("assistant.composer.clearedOrg", { org: raw(notice.org) });
});

// Go to request is offered only while the card is out of view, as the card itself is the way back otherwise.
const cardAway = ref(false);
watch(
  [inertKind, root, () => session.value?.pendingApproval?.id, () => session.value?.turn.state],
  ([kind], _, onCleanup) => {
    cardAway.value = false;
    const cards = kind ? Array.from(shellRoot()?.querySelectorAll(CARD_SELECTOR) ?? []) : [];
    if (cards.length === 0 || typeof IntersectionObserver === "undefined") return;
    const shown = new Map<Element, boolean>();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) shown.set(entry.target, entry.isIntersecting);
      cardAway.value = ![...shown.values()].some(Boolean);
    });
    cards.forEach((card) => observer.observe(card));
    onCleanup(() => observer.disconnect());
  },
  { flush: "post" },
);

provide(
  composerLayoutKey,
  computed(() => ({
    narrow: width.narrow.value,
    tight: width.tight.value,
    wide: width.wide.value,
    agentIconOnly: width.agentIconOnly.value,
  })),
);

const holdNotice = computed<ComposerNotice | null>(() => {
  if (prefillPending.value)
    return {
      id: "prefill",
      tone: "info",
      title: t("assistant.composer.strip.replaceDraft"),
      sentence: t("assistant.welcome.prefill.question"),
      links: [
        { action: "prefillReplace", label: t("assistant.welcome.prefill.replace") },
        { action: "prefillAppend", label: t("assistant.welcome.prefill.append") },
        { action: "prefillCancel", label: t("assistant.welcome.prefill.cancel") },
      ],
    };
  if (inertKind.value) {
    const title =
      inertKind.value === "asking"
        ? t("assistant.composer.inertAnswer")
        : t("assistant.composer.strip.decideAbove");
    const links = cardAway.value
      ? [{ action: "goToRequest" as const, label: t("assistant.composer.goToRequest") }]
      : [];
    return { id: "inert", tone: "paused", title, sentence: title, links };
  }
  if (replying.value) {
    const title = asking.value
      ? t("assistant.question.answerHint")
      : t("assistant.composer.replyHelper");
    const links = [{ action: "replyCancel" as const, label: t("assistant.composer.replyCancel") }];
    return { id: "reply", tone: "info", title, sentence: title, links };
  }
  if (!props.accessLost) return null;
  return {
    id: "access",
    tone: "warning",
    title: t("assistant.composer.strip.needsAccess"),
    sentence: noAccessLine.value,
    links: [{ action: "askAdmin", label: t("assistant.gate.noPermission.askAdmin") }],
  };
});

const editNotice = computed<ComposerNotice | null>(() => {
  const from = editing.value?.from;
  if (!from) return null;
  return {
    id: "edit",
    tone: "info",
    title: t("assistant.composer.strip.editing", { n: from }),
    sentence: t("assistant.composer.editHelper", { n: from }),
    links: [{ action: "editCancel", label: t("common.cancel") }],
  };
});

const voiceNotice = computed<ComposerNotice | null>(() => {
  // The browser's own prompt is up; the first time, one line says where the audio goes (D2).
  if (voice.waiting.value) {
    const ask = t("assistant.voice.allowPrompt");
    const privacy = t("assistant.voice.privacy");
    return {
      id: "voice",
      tone: "info",
      title: voice.firstUse.value ? privacy : ask,
      sentence: voice.firstUse.value ? raw(`${ask} ${privacy}`) : ask,
      links: [{ action: "voiceCancel", label: t("common.cancel") }],
    };
  }
  const line = voice.helperLine.value;
  if (!line) return null;
  if (voice.action.value === "how") {
    const help = micHelpUrl(voice.brand() ?? helpBrand());
    return {
      id: "voice",
      tone: "warning",
      title: t("assistant.composer.strip.micBlocked"),
      sentence: line,
      links: help ? [{ action: "micHelp", label: t("assistant.composer.strip.howToAllow") }] : [],
    };
  }
  const links =
    voice.action.value === "retry"
      ? [{ action: "voiceRetry" as const, label: t("assistant.voice.tryAgain") }]
      : [];
  return sentenceNotice("voice", line, voice.failure.value ? "warning" : "info", links);
});

const refusalNotice = computed<ComposerNotice | null>(() => {
  if (busyLeft.value > 0 && errorRow.value)
    return {
      id: "busy",
      tone: "warning",
      title: t("assistant.composer.strip.busyFor", { s: busyLeft.value }),
      sentence: errorRow.value,
      links: [],
    };
  const error = refusedCode.value;
  const sentence = () => {
    const { key, params } = errorTitle(error!, { org: org.value, product: t("assistant.name"), t });
    return t(key, params);
  };
  if (error?.code === "run_limit_member")
    return {
      id: "runLimit",
      tone: "warning",
      title: t("assistant.composer.strip.runLimit"),
      sentence: sentence(),
      links: [{ action: "showRunning", label: t("assistant.composer.strip.showRunning") }],
    };
  if (error?.code === "run_limit_org")
    return {
      id: "orgBusy",
      tone: "warning",
      title: t("assistant.composer.strip.orgBusy"),
      sentence: sentence(),
      links: [{ action: "retry", label: t("assistant.composer.strip.retry") }],
    };
  return null;
});

const stateNotice = computed<ComposerNotice | null>(() => {
  if (creditsOut.value)
    return {
      id: "credits",
      tone: "warning",
      title: t("assistant.composer.strip.creditsOut"),
      sentence: creditsSentence.value,
      links: billingHrefOf(router, org.value)
        ? [{ action: "manageUsage", label: t("assistant.composer.strip.managePaid") }]
        : [],
    };
  const offline =
    errorRow.value === t("assistant.composer.offline") || (voice.show.value && voice.offline.value);
  if (offline)
    return {
      id: "offline",
      tone: "warning",
      title: t("assistant.composer.strip.offline"),
      sentence: t("assistant.composer.offline"),
      links: [],
    };
  // A failed send outranks the dismissible low-credit warning, and says how to resend.
  if (errorRow.value)
    return sentenceNotice("unreachable", errorRow.value, "warning", [
      { action: "retry", label: t("assistant.error.agent_unreachable.action") },
    ]);
  const low = props.lowCredits;
  if (low) {
    const percent = low.threshold;
    const line = low.usage.resetsAt
      ? t("assistant.credits.noticeResets", {
          percent,
          date: raw(formatOrgDay(low.usage.resetsAt)),
        })
      : t("assistant.credits.notice", { percent });
    const costs = low.usage.costs;
    return {
      id: "creditsLow",
      tone: "warning",
      title: line,
      sentence: costs ? raw(`${line}. ${t("assistant.credits.costs", costs, costs.chat)}`) : line,
      links: [
        ...(billingHrefOf(router, org.value)
          ? [{ action: "manageUsage" as const, label: t("billing.plansLabel") }]
          : []),
        { action: "dismissCredits", label: t("common.dismiss") },
      ],
    };
  }
  return null;
});

const draftNotice = computed<ComposerNotice | null>(() => {
  if (capLine.value) return sentenceNotice("cap", capLine.value);
  if (clearedText.value) {
    const notice = cleared.value;
    const links: ComposerNotice["links"] = notice?.from
      ? [{ action: "bringDraft", label: t("assistant.composer.bringDraft") }]
      : notice?.token
        ? [{ action: "undo", label: t("assistant.composer.undo") }]
        : [];
    return sentenceNotice("cleared", clearedText.value, "info", links);
  }
  const entry = liveSid.value ? store.entryNotice(liveSid.value) : null;
  if (entry) return sentenceNotice("entry", t(entry), "info");
  return null;
});

const offerNotice = computed<ComposerNotice | null>(() => {
  const offer = pasteOffer.value;
  if (offer) {
    const lines = lineCount(offer.text);
    return {
      id: "paste",
      tone: "info",
      title: t("assistant.composer.strip.pastedLines", { count: lines }, lines),
      sentence: pasteLine.value,
      links: [{ action: "pasteInline", label: t("assistant.composer.strip.pasteInline") }],
    };
  }
  if (droppedImages.value > 0)
    return sentenceNotice(
      "dropped",
      t("assistant.composer.imagesDropped", { count: droppedImages.value }, droppedImages.value),
      "info",
    );
  return null;
});

const quietNotice = computed<ComposerNotice | null>(() => {
  if (answeringLine.value) return sentenceNotice("answering", answeringLine.value, "info");
  if (pendingLine.value) return sentenceNotice("pending", pendingLine.value, "info");
  if (!threadLine.value) return null;
  return sentenceNotice("thread", threadLine.value, "info", [
    { action: "startNew", label: t("assistant.context.startNew") },
  ]);
});

// The strip says this only when no chips need the room; with chips, an info mark carries it.
const storageNotice = computed<ComposerNotice | null>(() =>
  storageBlocked.value && !attached.value
    ? sentenceNotice("storage", t("assistant.client.storageBlocked"), "info")
    : null,
);

// One notice at a time in the strip; the chips the user added stay on their own row under it.
const notice = computed(() =>
  pickNotice([
    holdNotice.value,
    voiceNotice.value,
    blockedLine.value && sentenceNotice("blocked", blockedLine.value),
    escArmed.value && sentenceNotice("blocked", t("assistant.composer.strip.escToStop"), "info"),
    refusalNotice.value,
    stateNotice.value,
    draftNotice.value,
    lengthNotice.value,
    editNotice.value,
    offerNotice.value,
    quietNotice.value,
    storageNotice.value,
  ]),
);

const textboxAttrs = computed(() => ({
  "aria-label": t("assistant.composer.name", { product: agentLabel.value }),
  "aria-multiline": "true",
  "aria-placeholder": placeholder.value,
  maxlength: MAX_PROMPT_CHARS,
  "aria-describedby":
    [
      notice.value && noticeId,
      storageBlocked.value && attached.value && !notice.value && storageHintId,
    ]
      .filter(Boolean)
      .join(" ") || undefined,
  "aria-disabled": inertKind.value ? "true" : undefined,
  "aria-readonly": inertKind.value ? "true" : undefined,
  // A textarea cannot be a combobox, so there is no `aria-expanded`; the menu's state is spoken instead.
  "aria-autocomplete": "list",
  "aria-controls": mentionAt.value !== null ? listboxId : undefined,
  "aria-activedescendant": mentionAt.value !== null ? mention.value?.activeId : undefined,
  "data-assistant-composer": "",
  class: inertKind.value ? "text-text-muted!" : "",
}));

/** Puts the caret at the end or at an offset (CT-08 AC 9; `70` landing rules). */
function focusInput(caret: "end" | number = "end"): void {
  const target = el();
  if (!target) return;
  target.focus({ preventScroll: true });
  const at = caret === "end" ? target.value.length : Math.min(caret, target.value.length);
  target.setSelectionRange(at, at);
  // Focus skips scrolling, and a restored draft past the row cap would hide its caret below the fold.
  if (at === target.value.length)
    requestAnimationFrame(() => (target.scrollTop = target.scrollHeight));
}

function say(line: I18nText): void {
  if (props.visible && liveSid.value) announceComposer(liveSid.value, line);
}

function clearBlocked(): void {
  blockedLine.value = null;
}

function emphasise(line: I18nText): void {
  blockedLine.value = line;
}

// The first keystroke of an org that has no chat yet starts one; mount never does (`00` §4.2 rule 2).
function ensureSid(): Sid | null {
  if (liveSid.value) return liveSid.value;
  if (!store.state.ready) return null;
  return store.createSession({
    origin: {
      entryKind: "empty_state",
      objectKind: "none",
      container: placement.container.value ?? "sidebar",
    },
  });
}

function onInput(value: string): void {
  if (inertKind.value) return;
  const id = ensureSid();
  if (!id) return;
  voice.noteEdit(el()?.selectionStart ?? value.length);
  blockedLine.value = null;
  droppedImages.value = 0;
  pasteOffer.value = null;
  freshSendId(id);
  emptyEnterSaid = false;
  // Typing in the new chat ends the Undo offer, so Undo never replaces new work (U9).
  if (ui.value.cleared) composerUi(props.sid ?? id).cleared = null;
  writeText(id, value, el()?.selectionEnd, undoing);
  void nextTick(detectMention);
}

function noteInputType(event: Event): void {
  undoing = (event as InputEvent).inputType === "historyUndo";
}

// `caret` is where the edit ends; without it, repeated text can move a token onto its twin.
function writeText(id: Sid, value: string, caret?: number, undo = false): void {
  const composer = store.state.sessions[id]?.composer;
  const base = composeBase ?? { text: composer?.text ?? "", chips: composer?.chips ?? [] };
  const lost = carryText(id, base, value, caret);
  if (composeBase === null) settleMentions(id, base.text, value, lost, undo);
}

// Never unstages: an IME's interim strings pass through here, and only the composition's end may drop a chip.
function carryText(
  id: Sid,
  base: { text: string; chips: ContextChip[] },
  value: string,
  caret?: number,
): ContextChip[] {
  const chips = store.state.sessions[id]?.composer.chips ?? [];
  const carried = carryMentions(base.text, value, base.chips, caret);
  const placed = placeTokens(chips, carried.at);
  store.setDraft(id, placed === chips ? { text: value } : { text: value, chips: placed });
  return carried.lost;
}

// A broken token unstages its chip, leaving its characters as text; an undo back to it stages the chip again.
function settleMentions(
  id: Sid,
  before: string,
  after: string,
  lost: ContextChip[],
  undo: boolean,
): void {
  const held = mentionLosses.get(id);
  const losses = held?.text === before ? held.losses : [];
  mentionLosses.set(id, { text: after, losses });
  const back = undo ? takeLoss(losses, after) : [];
  for (const chip of lost) {
    store.removeChip(id, chip.id);
    say(t("assistant.context.removed", { label: chip.label }));
    trackContext("remove", chip);
  }
  recordLoss(losses, before, lost);
  for (const chip of back) {
    if (store.state.sessions[id]?.composer.chips.some((held) => held.id === chip.id)) continue;
    if (!store.addChip(id, chip).ok) continue;
    say(t("assistant.context.added", { label: chip.label }));
    trackContext("add", chip);
  }
}

function trackContext(action: "add" | "remove", chip: ContextChip): void {
  trackAssistant("ai_context_changed", {
    action,
    kind: chip.kind,
    count: 1,
    bytes: chip.sizeBytes,
  });
}

// `@` opens the menu only at a word boundary, so `ops@acme.com` stays text (CT-05 AC 7).
function detectMention(): void {
  const target = el();
  if (!target) return closeMention();
  const caret = target.selectionStart ?? 0;
  endedMention = heldEndedMention(target.value, endedMention);
  const typed = typedMention(target.value, caret, stagedChips.value, endedMention);
  if (!typed) return closeMention();
  mentionAt.value = typed.at;
  mentionQuery.value = typed.query;
}

// A caret moved by a click or a navigation key re-reads the token under it, so the menu follows the caret (V2).
function onCaretKey(event: KeyboardEvent): void {
  if (CARET_KEYS.has(event.key) && mentionAt.value !== null) detectMention();
}

// Below md the panel sits in the flow, so closing it mid-press would move the control being pressed; it closes after the click.
// The pointer's token wins over the caret's; a short grace lets the pointer cross onto the card.
let pointerToken: ComposerTokenHover | null = null;
let cardTimer: ReturnType<typeof setTimeout> | null = null;
function showTokenCard(token: ComposerTokenHover | null): void {
  const id = liveSid.value;
  if (!id) return;
  const ui = composerUi(id);
  if (cardTimer) clearTimeout(cardTimer);
  cardTimer = null;
  if (token) {
    ui.tokenCard = token;
    return;
  }
  cardTimer = setTimeout(() => {
    if (!ui.tokenCardHovered) ui.tokenCard = null;
  }, 250);
}

function onTokenHover(token: ComposerTokenHover | null): void {
  pointerToken = token;
  showTokenCard(token ?? caretToken());
}

// Leaving the card closes it as leaving its token does, unless the pointer or the caret is on a token again.
watch(
  () => (liveSid.value ? composerUi(liveSid.value).tokenCardHovered : false),
  (over, was) => {
    if (was && !over) showTokenCard(pointerToken ?? caretToken());
  },
);

function caretToken(): ComposerTokenHover | null {
  const field = el();
  if (!field || document.activeElement !== field || field.selectionStart !== field.selectionEnd)
    return null;
  const token = tokenAround(text.value, field.selectionStart ?? 0, stagedChips.value);
  const anchor = token ? textbox.value?.tokenAnchor(token.chipId) : null;
  return token && anchor ? { chipId: token.chipId, anchor } : null;
}

// A mention removed outside the text (its card, the hidden-chip list) takes its token with it.
// Edit, a send or a recall swaps text and chips at once; the old chips' offsets then mean nothing.
watch(
  () => [liveSid.value, stagedChips.value, text.value] as const,
  ([id, now, current], [before, then, previous]) => {
    if (!id || id !== before || current !== previous) return;
    const gone = then.filter((chip) => !now.some((held) => held.id === chip.id));
    // Right to left, each at its own offset, so the tokens after it move back by exactly its length.
    for (const token of mentionRanges(text.value, gone).reverse()) {
      const chip = gone.filter((held) => held.id === token.chipId);
      writeText(id, withoutTokens(text.value, chip), token.start);
    }
  },
);

function onBlur(): void {
  showTokenCard(pointerToken);
  if (mentionAt.value === null) return;
  if (!pointerDown) return closeMention();
  cancelDeferredClose?.();
  const done = () => {
    cancelDeferredClose?.();
    setTimeout(closeMention, 0);
  };
  window.addEventListener("pointerup", done);
  window.addEventListener("pointercancel", done);
  cancelDeferredClose = () => {
    window.removeEventListener("pointerup", done);
    window.removeEventListener("pointercancel", done);
    cancelDeferredClose = null;
  };
}

function closeMention(): void {
  mentionAt.value = null;
  mentionQuery.value = "";
}

function endMention(): void {
  if (mentionAt.value !== null) endedMention = { at: mentionAt.value, query: mentionQuery.value };
  closeMention();
}

function pickMention(option: MentionOption): void {
  const id = liveSid.value ?? ensureSid();
  const at = mentionAt.value;
  const target = el();
  closeMention();
  if (!id || at === null) return;
  const mixed = mixedStreamType(option);
  if (mixed) return capHit("type", t("assistant.context.mixedStreams", { type: raw(mixed) }));
  const caret = target?.selectionStart ?? text.value.length;
  // Only a caret still in this `@` query may edit; the pick replaces all of it, never leaving a tail (V2, W1).
  const typed = typedMention(text.value, caret, stagedChips.value);
  if (!typed || typed.at !== at) return;
  const end = typed.end;
  const chip = option.chip && { ...option.chip, tokenAt: at };
  const held = (chipId: string) =>
    !!store.state.sessions[id]?.composer.chips.some((staged) => staged.id === chipId);
  const fresh = !!chip && !held(chip.id);
  // A chip refused at the cap leaves the typed token in place, so the user loses neither.
  if (!applyOption(id, chip ? { ...option, chip } : option)) return;
  if (option.chip && store.state.userOrgKey) pushRecentMention(store.state.userOrgKey, option.chip);
  // Only a chip this pick staged owns a token; an agent, or an item already in context, just leaves.
  const next =
    chip && fresh && held(chip.id)
      ? insertMention(text.value, at, end, String(chip.label))
      : { text: text.value.slice(0, at) + text.value.slice(end), caret: at };
  writeText(id, next.text, next.caret);
  void nextTick(() => focusInput(next.caret));
}

// Adds the option's chip; false when a cap refused it.
function applyOption(id: Sid, option: MentionOption): boolean {
  if (option.chip) {
    const result = store.addChip(id, option.chip);
    if (!result.ok) {
      capHit(result.cap === "rows" ? "rows" : "bytes");
      return false;
    }
  }
  say(t("assistant.context.added", { label: option.label }));
  trackAssistant("ai_context_changed", {
    action: "mention",
    kind: option.kind,
    count: 1,
    bytes: option.chip?.sizeBytes ?? 0,
  });
  return true;
}

// One stream type per request (F5): a stream of another type than the ones in context is refused in place.
function mixedStreamType(option: MentionOption): string | null {
  if (option.kind !== "stream") return null;
  const type = option.chip?.ref?.streamType ?? "logs";
  const page = context.page.value;
  const removed = composer.value?.removedPageKeys.includes("selectedStreams");
  const pageType = !removed && page?.selectedStreams?.length ? (page.streamType ?? "logs") : null;
  const mentioned = stagedChips.value.find((chip) => chip.kind === "stream")?.ref?.streamType;
  const current = pageType ?? mentioned ?? null;
  return current && current !== type ? current : null;
}

function caretOnFirstLine(target: HTMLTextAreaElement): boolean {
  return !target.value.slice(0, target.selectionStart ?? 0).includes("\n");
}

function caretOnLastLine(target: HTMLTextAreaElement): boolean {
  return !target.value.slice(target.selectionEnd ?? 0).includes("\n");
}

// The one `keydown` owner (`40` §1.4); a composing IME key is never ours.
function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return;
  voice.clearHint();
  const target = el();
  // Before the mention menu: its Enter picks a suggestion, the newline key never does.
  if (event.key === "Enter" && !event.shiftKey && (macOS ? event.metaKey : event.ctrlKey)) {
    event.preventDefault();
    if (target) insertNewline(target);
    return;
  }
  if (mentionAt.value !== null && mentionKey(event)) return;
  if (!target || selectTokenToDelete(event, target, stagedChips.value)) return;
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    return void trySend();
  }
  // Ctrl+↑ / ⌘↑ on the first line goes to the latest answer; elsewhere the native caret move runs (round 2 X-28).
  if (
    event.key === "ArrowUp" &&
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    caretOnFirstLine(target)
  ) {
    if (assistantGoToAnswer()) event.preventDefault();
    return;
  }
  if (
    event.key === "ArrowUp" &&
    target.selectionStart === target.selectionEnd &&
    caretOnFirstLine(target)
  ) {
    if (recall("older")) event.preventDefault();
    return;
  }
  if (
    event.key === "ArrowDown" &&
    caretOnLastLine(target) &&
    (composer.value?.recallIndex ?? -1) > -1
  ) {
    event.preventDefault();
    return void recall("newer");
  }
  if (event.key === "Backspace" && !target.value && target.selectionStart === 0) {
    if (focusLastChip()) event.preventDefault();
  }
}

function mentionKey(event: KeyboardEvent): boolean {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    mention.value?.move(event.key === "ArrowDown" ? 1 : -1);
    return true;
  }
  const plain = !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
  if ((event.key === "Home" || event.key === "End") && plain) {
    event.preventDefault();
    mention.value?.edge(event.key === "Home" ? "first" : "last");
    return true;
  }
  if (event.key === "Enter" || event.key === "Tab") {
    // A caret moved by a key or touch this menu never saw (Ctrl+E, Cmd+→, a drag) leaves the query it listed; the key then does its own job (W1).
    const listed = `${mentionAt.value}:${mentionQuery.value}`;
    detectMention();
    if (mentionAt.value === null) return false;
    if (`${mentionAt.value}:${mentionQuery.value}` !== listed) {
      closeMention();
      return false;
    }
    const option = mention.value?.current();
    if (!option) {
      if (event.key !== "Enter") return false;
      // Words after the `@` with nothing listed are a sentence, even while the search still answers.
      if (/\s/.test(mentionQuery.value)) {
        endMention();
        return false;
      }
      // A swallowed Enter says why (CT-09 AC 10); the literal `@query` stays as text (CT-05 AC 5).
      event.preventDefault();
      if (mentionTimer) clearTimeout(mentionTimer);
      say(t("assistant.composer.mention.empty", { q: mentionQuery.value }));
      return true;
    }
    event.preventDefault();
    if (option.action) mention.value?.choose(option);
    else pickMention(option);
    return true;
  }
  if (event.key === "Escape") {
    // Only the menu closes, and it stays shut as the words grow: the ladder never sees this Escape (CT-05 AC 6).
    event.preventDefault();
    event.stopPropagation();
    endMention();
    return true;
  }
  return false;
}

// Enter or Send while dictating stops it, keeps the settled words and sends them (one rule, F05).
function trySend(): void {
  if (voice.mine.value) voice.stop("send");
  const id = liveSid.value;
  if (!id || !composer.value) return;
  if (inertKind.value) {
    trackAssistant("ai_composer_enter_blocked", { reason: "inert" });
    return say(holdNotice.value?.sentence ?? t("assistant.composer.inert"));
  }
  // Enter reaches here past a held Send, so a draft over the server's limit stays, with the reason said.
  const tooLong = text.value.length > MAX_PROMPT_CHARS && lengthNotice.value;
  if (tooLong) return say(tooLong.sentence);
  if (replying.value) {
    if (props.accessLost) return say(noAccessLine.value);
    if (hasContent.value) return void sendReply(id);
    if (!emptyEnterSaid) say(t("assistant.composer.sendEmpty"));
    emptyEnterSaid = true;
    return;
  }
  if (props.accessLost) return say(noAccessLine.value);
  if (busyLeft.value > 0 && errorRow.value) return say(errorRow.value);
  if (props.cooldownReason) {
    if (blockedLine.value !== props.cooldownReason) say(props.cooldownReason);
    return emphasise(props.cooldownReason);
  }
  if (running.value) return queueOrHold();
  if (creditsOut.value && hasContent.value) return say(creditsSentence.value);
  if (editing.value && hasContent.value) return sendEdit(id, editing.value.from);
  if (!hasContent.value && queue.held.value) return sendHeldQueue();
  if (!hasContent.value) {
    trackAssistant("ai_composer_enter_blocked", { reason: "empty" });
    // Once per run of empty Enters, so a held key does not repeat it (CT-09 AC 10).
    if (!emptyEnterSaid) say(t("assistant.composer.sendEmpty"));
    emptyEnterSaid = true;
    return;
  }
  const sendId = composer.value.sendId;
  if (usedSendIds.has(sendId)) return;
  usedSendIds.add(sendId);
  blockedLine.value = null;
  pasteOffer.value = null;
  const added = props.sendChips.filter((chip) => store.addChip(id, chip).ok);
  const sentBefore = store.state.sessions[id]?.messages.length ?? 0;
  void store.send(id).then((result) => {
    withdrawSendChips(id, added, sentBefore);
    onRefused(id, sendId, result);
  });
}

// An edit goes as a new message naming its source; the store gives the set-aside draft back once it is on its way.
function sendEdit(id: Sid, from: number): void {
  const draft = composer.value;
  if (!draft || usedSendIds.has(draft.sendId)) return;
  const sendId = draft.sendId;
  usedSendIds.add(sendId);
  blockedLine.value = null;
  pasteOffer.value = null;
  const edit = { text: draft.text, chips: [...draft.chips], images: [...draft.images] };
  void store
    .editResend(id, { ...edit, editedFrom: from })
    .then((result) => onRefused(id, sendId, result));
}

// Enter while this tab's answer streams adds the draft to the queue; a full queue, a long text or an edit stays in the field.
function queueOrHold(): void {
  const queueable = !elsewhere.value && hasContent.value && !editing.value;
  const result = queueable ? queue.enqueue() : "empty";
  if (result === "queued")
    return say(t("assistant.composer.queued", { count: queue.queued.value.length }));
  trackAssistant("ai_composer_enter_blocked", {
    reason: elsewhere.value ? "elsewhere" : "running",
  });
  const line =
    result === "full"
      ? t("assistant.composer.queue.full")
      : result === "too_long"
        ? t("assistant.composer.queue.tooLong")
        : t("assistant.composer.running");
  if (blockedLine.value !== line) say(line);
  emphasise(line);
}

// The native Shift+Enter newline, typed at the caret so the draft and the textbox height follow.
function insertNewline(target: HTMLTextAreaElement): void {
  if (target.readOnly) return;
  target.setRangeText("\n", target.selectionStart ?? 0, target.selectionEnd ?? 0, "end");
  target.dispatchEvent(new Event("input", { bubbles: true }));
}

// An attachment cannot ride into a running answer, so such a row only waits.
function canSendNow(item: QueuedMessage): boolean {
  if (!running.value || inertKind.value || replying.value) return false;
  if (props.approvalElsewhere) return false;
  return (
    item.snapshot.images.length === 0 &&
    item.snapshot.chips.every((chip) => chip.provenance === "page")
  );
}

// Send now posts one queued message into the running answer; one it cannot take goes back first in the queue.
async function sendQueuedNow(index: number): Promise<void> {
  const id = liveSid.value;
  const current = session.value;
  const item = queue.queued.value[index];
  if (!id || !current || !item || steering || !canSendNow(item)) return;
  const snapshot: ComposerSnapshot = { ...item.snapshot, text: item.text.trim() };
  const turnId = current.turnMeta.serverTurnId ?? current.turnMeta.turnId;
  const followed = elsewhere.value;
  // A row handed back from an uncertain post keeps its id, so the server drops it if the first copy landed.
  const steerId = item.steerIds?.[0] ?? newSteerId();
  steering = true;
  queue.remove(index);
  try {
    if (!turnId) throw new Error("no running turn id");
    await postSteer(id, steerId, snapshot, () =>
      assistantService.steerTurn(current.org, id, turnId, snapshot.text, steerId),
    );
    // A following tab hears of it only at its next poll, so the note shows now.
    if (followed) showSentSteer(id, steerId, snapshot.text, turnId);
    trackAssistant("ai_composer_steer", { outcome: "sent" });
  } catch (error) {
    onSteerRefused(id, steerId, snapshot, error);
  } finally {
    steering = false;
  }
}

function showSentSteer(id: Sid, steerId: string, text: string, turnId: string): void {
  const session = store.state.sessions[id];
  // A later answer may have started before the reply came; the note belongs to the one it went into.
  if ((session?.turnMeta.serverTurnId ?? session?.turnMeta.turnId) !== turnId) return;
  const blocks = session?.messages.at(-1)?.contentBlocks;
  if (!blocks || blocks.some((block) => block.type === "steer" && block.steer?.id === steerId))
    return;
  blocks.push({ type: "steer", steer: { id: steerId, text, state: "sent" } });
}

// A flood refusal leaves the text in the field; any other queues it first with its steer id, and the
// server drops that copy if the message did reach the agent.
function onSteerRefused(
  id: Sid,
  steerId: string,
  snapshot: ComposerSnapshot,
  error: unknown,
): void {
  const status = (error as { response?: { status?: number } })?.response?.status;
  if (status === 429) {
    // Anything typed since the send stays too, after the message it refused.
    const typed = store.state.sessions[id]?.composer.text.trim();
    store.setDraft(id, { text: typed ? `${snapshot.text}\n\n${typed}` : snapshot.text });
    trackAssistant("ai_composer_steer", { outcome: "limit" });
    const line = t("assistant.composer.steer.limit");
    say(line);
    return emphasise(line);
  }
  const ended = !isRunning(store.state.sessions[id]?.turn ?? { state: "idle" });
  queueFirst(id, snapshot, ended, steerId);
  trackAssistant("ai_composer_steer", { outcome: "queued" });
  say(t("assistant.composer.steer.queuedInstead"));
}

function editQueued(index: number): void {
  queue.edit(index);
}

function removeQueued(index: number): void {
  queue.remove(index);
  say(t("assistant.composer.queue.removed"));
}

function sendHeldQueue(): void {
  if (props.accessLost || props.cooldownReason || creditsOut.value) return;
  queue.sendHeld();
}

// A cross-tab lock that landed between render and click refuses the send; the draft stays and the same click works once it lifts.
// A send that never became a message takes its host chips back, so the saved draft never keeps them.
function withdrawSendChips(id: Sid, added: ContextChip[], sentBefore: number): void {
  const session = store.state.sessions[id];
  if (!added.length || !session || session.messages.length > sentBefore) return;
  const held = added.filter((chip) => session.composer.chips.some((c) => c.id === chip.id));
  if (!held.length) return;
  for (const chip of held) store.removeChip(id, chip.id);
  emit("send-chips-withdrawn", id);
}

function onRefused(id: Sid, sendId: string, result: TurnTerminal): void {
  const lock = result.state === "refused" ? store.turnLockOf(id) : null;
  if (!lock) return;
  usedSendIds.delete(sendId);
  const line = t(turnLockKey(lock));
  if (blockedLine.value !== line) say(line);
  emphasise(line);
}

// A sent draft keeps its id until it is edited or its turn ends, so a repeated Enter is one send.
function freshSendId(id: Sid): void {
  const current = store.state.sessions[id]?.composer.sendId;
  if (current && usedSendIds.has(current)) store.setDraft(id, { sendId: getUUIDv7() });
}

// The reply stays in the box until the card takes it; a refused one stays, with the reason spoken.
async function sendReply(id: Sid): Promise<void> {
  const approval = composer.value?.replyApprovalId;
  if (!approval) return;
  const reply = text.value;
  await store.decideApproval(id, { approved: false, reason: "reply", reply }, approval);
  if (store.state.sessions[id]?.pendingApproval?.id === approval)
    say(t("assistant.composer.replyRefused"));
}

function leaveReply(): void {
  if (liveSid.value) store.cancelReply(liveSid.value);
  void nextTick(async () => {
    const reply = () => shellRoot()?.querySelector<HTMLElement>(REPLY_SELECTOR) ?? null;
    if (!reply()) await nextTick();
    const target = reply();
    if (target) target.focus();
    else if (!assistantFocusCard()) focusInput("end");
  });
}

// The control leaves with the text it took, so focus goes back to the field rather than the page.
function byPointer(action: () => unknown): void {
  void action();
  void nextTick(() => focusInput("end"));
}

function leaveEdit(): void {
  if (liveSid.value) store.endEdit(liveSid.value);
  void nextTick(() => focusInput("end"));
}

function goToRequest(): void {
  assistantFocusCard();
}

function disarmEscape(): void {
  escArmed.value = false;
  if (escTimer) clearTimeout(escTimer);
  escTimer = null;
}

// Rung c2: while this tab's answer runs, the first Escape warns and the second stops it; nothing closes.
function escapeRunning(event: KeyboardEvent): boolean {
  const scope = root.value?.closest(ASSISTANT_ROOT_SELECTOR) ?? root.value;
  if (!showStop.value || !(event.target instanceof Node) || !scope?.contains(event.target))
    return false;
  if (state.value === "stopping") return true;
  if (escArmed.value) {
    disarmEscape();
    stop();
    return true;
  }
  escArmed.value = true;
  say(t("assistant.composer.strip.escToStop"));
  escTimer = setTimeout(disarmEscape, ESC_STOP_WINDOW_MS);
  return true;
}

// Stop turns into Send, so the textbox takes focus rather than the page (HT-04 AC 3).
function stop(): void {
  if (liveSid.value) void store.stop(liveSid.value);
  void nextTick(() => focusInput("end"));
}

function recall(direction: "older" | "newer"): boolean {
  voice.stop("other");
  const id = liveSid.value ?? ensureSid();
  const key = store.state.userOrgKey;
  if (!id || !key) return false;
  const before = store.state.sessions[id]?.composer.recallIndex ?? -1;
  store.recall(id, direction);
  const after = store.state.sessions[id]?.composer.recallIndex ?? -1;
  if (after === before) return false;
  trackAssistant("ai_composer_recall", { direction, index: after });
  if (after >= 0)
    say(t("assistant.composer.recalled", { n: after + 1, count: readRecall(key).length }));
  void nextTick(() => focusInput("end"));
  return true;
}

// Backspace in an empty textbox focuses the last chip; a second key removes it (CT-08 AC 5).
function focusLastChip(): boolean {
  const scope = root.value?.closest("[data-assistant-root]") ?? document;
  const removable = Array.from(scope.querySelectorAll<HTMLElement>("[data-assistant-chip]")).filter(
    (chip) => chip.querySelector('[data-test="assistant-context-chip-remove"]'),
  );
  const button = removable
    .at(-1)
    ?.querySelector<HTMLElement>('[data-test="assistant-context-chip-button"]');
  button?.focus();
  return !!button;
}

/** A starter's prompt: replaces an empty draft, appends to a short one, asks over a long one (IW-06 AC 5). */
function prefill(payload: { text: string; chips: ContextChip[]; homeStarter?: boolean }): void {
  const id = ensureSid();
  if (!id) return;
  if (text.value.length > PREFILL_CHOICE_CHARS) {
    prefillPending.value = payload;
    // The banner answers a click, so focus moves to it and its Escape is Cancel (IW-06 AC 5, U19).
    void nextTick(() =>
      root.value
        ?.querySelector<HTMLElement>('[data-test="assistant-composer-notice-prefillAppend"]')
        ?.focus(),
    );
    return;
  }
  store.stage(id, { ...payload, mode: text.value.trim() ? "append" : "replace" });
  void nextTick(() => focusInput("end"));
}

// A starter never discards a typed draft (it only refocuses it); else it goes through every check Send makes.
async function sendPrompt(prompt: string): Promise<void> {
  if (hasContent.value) return focusInput("end");
  const id = ensureSid();
  if (!id) return;
  store.stage(id, { text: prompt, chips: [], mode: "replace" });
  await nextTick();
  trySend();
}

function resolvePrefill(choice: "replace" | "append" | null): void {
  const payload = prefillPending.value;
  prefillPending.value = null;
  const id = liveSid.value;
  if (payload && id && choice) store.stage(id, { ...payload, mode: choice });
  void nextTick(() => focusInput("end"));
}

function undoClear(): void {
  const id = liveSid.value;
  const notice = cleared.value;
  if (!id || !notice) return;
  if (notice.from) moveDraft(store, notice.from, id);
  else if (notice.token) store.undoClear(id, notice.token);
  else return;
  composerUi(props.sid ?? id).cleared = null;
  trackAssistant("ai_composer_cleared", { reason: "new_chat", undone: true });
  void nextTick(() => focusInput("end"));
}

function capHit(cap: "rows" | "bytes" | "images" | "type" | "size", line?: I18nText): void {
  const id = liveSid.value;
  trackAssistant("ai_composer_cap_hit", { cap });
  const sentence =
    line ??
    (cap === "images"
      ? t("assistant.context.capImages", {
          count: MAX_IMAGES,
          size: raw(formatBytes(MAX_IMAGE_SIZE_BYTES)),
        })
      : t("assistant.context.capRows", { rows: 20, size: raw(formatBytes(32 * 1024)) }));
  if (id && props.visible) noteCap(id, sentence);
}

function refuse(cap: ImageCap, line: I18nText): void {
  capHit(cap, line);
}

function refuseSize(picked: File): void {
  refuse("size", imageTooBigLine(t, picked));
}

// The hidden field refuses by type or size before onPicked runs; say why with the composer's own lines.
function onRejected(rejections: FileRejection[]): void {
  const tooBig = rejections.filter(({ file }) => file.size > MAX_IMAGE_SIZE_BYTES);
  tooBig.forEach(({ file }) => refuseSize(file));
  if (tooBig.length < rejections.length) refuse("type", t("assistant.context.imageType"));
}

function openPicker(): void {
  file.value?.open();
}

// A reply carries no context, so its + menu offers nothing.
const plusActions = computed<ComposerPlusAction[]>(() =>
  replying.value ? [] : ["context", "attach", "connectors"],
);

function onPlus(action: ComposerPlusAction): void {
  if (action === "attach") openPicker();
  else if (action === "context") startMention();
}

// Add to context types the `@` at the caret, so it opens the same menu typing does.
function startMention(): void {
  const id = ensureSid();
  if (!id || inertKind.value) return;
  const caret = el()?.selectionStart ?? text.value.length;
  // Inside a token, the `@` goes after it, so the token stays whole.
  const at = tokenAround(text.value, caret, stagedChips.value)?.end ?? caret;
  const before = text.value.slice(0, at);
  const lead = before && !/\s$/.test(before) ? " " : "";
  writeText(id, `${before}${lead}@${text.value.slice(at)}`, at + lead.length + 1);
  void nextTick(() => {
    focusInput(at + lead.length + 1);
    detectMention();
  });
}

function onPicked(value: FileValue): void {
  const files = Array.isArray(value) ? value : value ? [value] : [];
  void addFiles(files).then(() => focusInput("end"));
}

function onPaste(event: ClipboardEvent): void {
  const files = Array.from(event.clipboardData?.files ?? []).filter((f) =>
    f.type.startsWith("image/"),
  );
  if (files.length === 0) return void pasteLong(event);
  if (!event.clipboardData?.getData("text")) event.preventDefault();
  void addFiles(files, true);
}

// A long paste rides as a chip; one over the attached-data cap falls through to the textbox as typed text.
function pasteLong(event: ClipboardEvent): void {
  const pasted = event.clipboardData?.getData("text/plain") ?? "";
  if (inertKind.value || replying.value || !isLongPaste(pasted)) return;
  const id = ensureSid();
  if (!id) return;
  const chip = pastedTextChip(pasted, getUUIDv7(), t);
  const result = store.addChip(id, chip);
  if (!result.ok) return capHit(result.cap === "rows" ? "rows" : "bytes");
  event.preventDefault();
  pasteOffer.value = {
    chipId: chip.id,
    text: pasted,
    at: el()?.selectionStart ?? text.value.length,
  };
  say(t("assistant.context.added", { label: chip.label }));
  trackAssistant("ai_context_changed", {
    action: "add",
    kind: "pasted_text",
    count: 1,
    bytes: chip.sizeBytes,
  });
}

/** "Paste into the message instead": the chip goes and its text lands where the caret was. */
function pasteInline(): void {
  const id = liveSid.value;
  const offer = pasteOffer.value;
  pasteOffer.value = null;
  if (!id || !offer) return;
  store.removeChip(id, offer.chipId);
  const at = Math.min(offer.at, text.value.length);
  writeText(
    id,
    text.value.slice(0, at) + offer.text + text.value.slice(at),
    at + offer.text.length,
  );
  void nextTick(() => focusInput(at + offer.text.length));
}

// Pasted shots share one browser name, so each gets the next free `pasted-image-{n}.png` of this draft (CT-10 AC 1).
function pastedName(): string {
  const used = images.value
    .map((image) => /^pasted-image-(\d+)\.png$/.exec(image.filename)?.[1])
    .filter((n): n is string => !!n)
    .map(Number);
  return `pasted-image-${(used.length ? Math.max(...used) : 0) + 1}.png`;
}

async function addFiles(files: File[], pasted = false): Promise<void> {
  const id = ensureSid();
  if (!id) return;
  await attachImageFiles(files, {
    t,
    add: (image) => store.addImage(id, image),
    refuse,
    ...(pasted && { nameOf: pastedName }),
  });
}

// A keyboard press has `detail` 0 and keeps focus on the mic, so Enter or Space stops it (D4 §4.3).
function onMicPress(event: MouseEvent): void {
  voice.press("mic");
  if (event.detail > 0) el()?.focus({ preventScroll: true });
}

function openHref(href: string | null): void {
  if (href) openTabWithoutOpener(href);
}

function retryRefused(): void {
  if (liveSid.value) void store.retry(liveSid.value);
}

const NOTICE_HANDLERS: Record<NoticeAction, () => void> = {
  prefillReplace: () => resolvePrefill("replace"),
  prefillAppend: () => resolvePrefill("append"),
  prefillCancel: () => resolvePrefill(null),
  goToRequest: () => goToRequest(),
  replyCancel: () => leaveReply(),
  askAdmin: () => undefined,
  micHelp: () => openHref(micHelpUrl(voice.brand() ?? helpBrand())),
  voiceRetry: () => voice.retry(),
  voiceCancel: () => voice.stop("other"),
  showRunning: () => emit("show-running"),
  retry: retryRefused,
  manageUsage: () => {
    if (props.lowCredits && !creditsOut.value) emit("low-credits", "manage");
    openHref(billingHrefOf(router, org.value));
  },
  dismissCredits: () => emit("low-credits", "dismiss"),
  undo: () => undoClear(),
  bringDraft: () => undoClear(),
  editQueued: () => editQueued(0),
  pasteInline: () => pasteInline(),
  startNew: () => startNew(),
  editCancel: () => leaveEdit(),
};

function onNoticeAction(action: NoticeAction): void {
  NOTICE_HANDLERS[action]();
}

// The whole staged payload moves, so the new chat sends exactly what this one would have (S8).
function startNew(): void {
  const current = session.value;
  if (!current) return;
  const fresh = store.createSession({ origin: { ...current.origin }, thread: "new" });
  moveDraft(store, current.sid, fresh);
}

// Drops anywhere on the container land in the strip, with an outline on the whole body while dragging (CT-10 AC 6).
function shellRoot(): HTMLElement | null {
  return root.value?.closest<HTMLElement>("[data-assistant-root]") ?? null;
}

function hasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

function onDragOver(event: DragEvent): void {
  if (!hasFiles(event)) return;
  event.preventDefault();
  const shell = shellRoot();
  if (shell) shell.dataset.dragging = "";
}

function onDragLeave(event: DragEvent): void {
  const shell = shellRoot();
  if (shell && !shell.contains(event.relatedTarget as Node | null)) delete shell.dataset.dragging;
}

function onDrop(event: DragEvent): void {
  const shell = shellRoot();
  if (shell) delete shell.dataset.dragging;
  if (!hasFiles(event)) return;
  event.preventDefault();
  void addFiles(Array.from(event.dataTransfer?.files ?? []));
}

watch(
  () => turn.value && !isRunning(turn.value) && turn.value.state !== "idle",
  (ended) => {
    if (!ended) return;
    if (liveSid.value) freshSendId(liveSid.value);
    clearBlocked();
  },
);

// The offer names one chip; once that chip is gone (removed in the tray, sent) there is nothing to paste back.
watch(
  () => composer.value?.chips.some((chip) => chip.id === pasteOffer.value?.chipId),
  (present) => {
    if (!present) pasteOffer.value = null;
  },
);

// Stop goes when its turn ends, and a focused Stop would drop focus on the page (HT-04 AC 3).
watch(
  showStop,
  (shown) => {
    if (!shown && root.value?.contains(document.activeElement))
      if (document.activeElement?.matches('[data-test="assistant-stop"]')) focusInput("end");
  },
  { flush: "pre" },
);

// A reason for a swallowed Enter is true only while its cause lasts (U8).
watch(inertKind, (kind) => {
  if (kind === null) return clearBlocked();
  voice.stop("other");
  closeMention();
});

// A cap's sentence leaves on its own after 6 s; `now` has to tick for that.
watch(
  () => composerUi(props.sid ?? "").cap?.at,
  (at) => {
    if (at === undefined) return;
    now.value = Date.now();
    if (capTimer) clearTimeout(capTimer);
    capTimer = setTimeout(() => (now.value = Date.now()), CAP_NOTICE_MS);
  },
);

watch(
  busyUntil,
  (until) => {
    if (busyTimer) clearInterval(busyTimer);
    busyTimer = null;
    const tick = () => {
      busyLeft.value = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      if (busyLeft.value === 0 && busyTimer) clearInterval(busyTimer);
    };
    tick();
    if (busyLeft.value > 0) busyTimer = setInterval(tick, 1_000);
  },
  { immediate: true },
);

// The original chat keeps what was dictated: a switch, a hide or an org change settles there (`40` §1.8.3).
watch(liveSid, (id, previous) => {
  if (previous && id !== previous) voice.stop("other");
});
watch(
  () => props.visible,
  (visible) => {
    if (!visible) voice.stop("other");
  },
);

// Writing the textbox's value moves the caret to the end, so the caret is put back where the user had it.
watch(
  [shownText, voice.anchor],
  (_, [, anchorBefore]) => {
    const field = el();
    if (!field || !voice.mine.value || document.activeElement !== field) return;
    const caret = field.selectionStart ?? 0;
    const fromEnd = field.value.length - caret;
    void nextTick(() => {
      const at = caret < anchorBefore ? caret : field.value.length - fromEnd;
      field.setSelectionRange(at, at);
    });
  },
  { flush: "pre" },
);

// A card answered or withdrawn elsewhere takes reply mode with it.
watch(
  () => !!session.value?.pendingApproval,
  (pending) => {
    if (!pending && composer.value?.mode === "reply" && liveSid.value)
      store.cancelReply(liveSid.value);
  },
);

// The menu is silent by role on a textarea, so its result count is spoken once per query (U7).
watch(
  () => [
    mentionAt.value !== null,
    mentionQuery.value,
    mention.value?.results,
    mention.value?.empty,
    mention.value?.loading,
  ],
  ([open]) => {
    if (mentionTimer) clearTimeout(mentionTimer);
    if (!open) return;
    mentionTimer = setTimeout(() => {
      const menu = mention.value;
      if (!menu || mentionAt.value === null || menu.loading) return;
      if (menu.empty) say(t("assistant.composer.mention.empty", { q: mentionQuery.value }));
      else if (menu.results > 0)
        say(t("assistant.composer.mention.count", { count: menu.results }, menu.results));
    }, MENTION_ANNOUNCE_MS);
  },
);

// Any edit in this chat (a chip, a time, an image, a removed field) ends the offer, as typing does (U9, V6).
const draftShape = computed(() => {
  const c = composer.value;
  if (!c) return "";
  const images = c.images.map((image) => image.id ?? image.filename);
  return JSON.stringify([
    c.chips.map((chip) => chip.id),
    images,
    c.timeOverride,
    c.removedPageKeys,
  ]);
});
watch([() => composer.value, draftShape, cleared], ([draft, shape, notice], previous) => {
  const id = props.sid ?? liveSid.value;
  const [wasDraft, wasShape, wasNotice] = previous ?? [];
  if (!notice || !wasNotice || draft !== wasDraft || shape === wasShape || !id) return;
  composerUi(id).cleared = null;
});

// A draft restored from storage is announced once, and the images it could not keep are named (CT-06 AC 3).
watch(
  [liveSid, () => props.visible],
  ([id, visible]) => {
    if (!id || !visible) return;
    const restored = store.takeRestoredDraft(id);
    if (!restored) return;
    say(t("assistant.composer.draftRestored"));
    droppedImages.value = restored.imageCount;
  },
  { immediate: true },
);

// An org switch clears the old org's draft for good and says so, with no Undo across orgs (CT-06 AC 6).
watch(
  () => store.state.userOrgKey,
  (next, previous) => {
    voice.stop("other");
    const old = ownSession.value;
    // Every mounted composer may clear (the first one wins), so a closed assistant still forgets the draft.
    if (!old || !previous || next === previous || old.userOrgKey !== previous) return;
    const { text: oldText, chips, images: oldImages } = old.composer;
    if (!oldText.trim() && chips.length === 0 && oldImages.length === 0) return;
    store.clearDraft(old.sid, "org_switch");
    store.drafts.remove(previous, old.sid);
    noteDraftCleared(old.sid, { token: null, org: old.org, at: Date.now() });
    trackAssistant("ai_composer_cleared", { reason: "org_switch", undone: false });
  },
);

watch(
  () => ui.value.cleared?.at,
  (at) => {
    if (at === undefined) return;
    now.value = Date.now();
    if (clearedTimer) clearTimeout(clearedTimer);
    clearedTimer = setTimeout(() => {
      now.value = Date.now();
      // A spent notice is dropped, so a later one can show.
      const notice = ui.value.cleared;
      if (notice && now.value - notice.at >= UNDO_WINDOW_MS) ui.value.cleared = null;
    }, UNDO_WINDOW_MS);
  },
  { immediate: true },
);

watch(
  () => Object.keys(store.state.sessions).join("\n"),
  (keys) => forgetComposerUi(new Set(keys.split("\n"))),
);

onMounted(() => {
  const shell = shellRoot();
  shell?.addEventListener("dragover", onDragOver);
  shell?.addEventListener("dragleave", onDragLeave);
  shell?.addEventListener("drop", onDrop);
  const field = el();
  field?.addEventListener("click", detectMention);
  field?.addEventListener("keyup", onCaretKey);
  const onSelection = () => {
    if (document.activeElement !== field) return;
    if (mentionAt.value !== null) detectMention();
    voice.noteCaret(field?.selectionStart ?? 0);
    showTokenCard(pointerToken ?? caretToken());
  };
  document.addEventListener("selectionchange", onSelection);
  const onCompositionStart = () => {
    composeBase = { text: text.value, chips: composer.value?.chips ?? [] };
    voice.setComposing(true, field?.selectionStart ?? 0);
  };
  const onCompositionEnd = () => {
    voice.setComposing(false, field?.selectionStart ?? 0);
    const base = composeBase;
    composeBase = null;
    const id = liveSid.value;
    if (!base || !id) return;
    const value = field?.value ?? text.value;
    settleMentions(id, base.text, value, carryText(id, base, value, field?.selectionEnd), false);
  };
  field?.addEventListener("compositionstart", onCompositionStart);
  field?.addEventListener("compositionend", onCompositionEnd);
  const press = () => (pointerDown = true);
  const release = () => (pointerDown = false);
  const onConnectivity = () => (browserOnline.value = navigator.onLine !== false);
  window.addEventListener("online", onConnectivity);
  window.addEventListener("offline", onConnectivity);
  document.addEventListener("pointerdown", press, true);
  document.addEventListener("pointerup", release, true);
  document.addEventListener("pointercancel", release, true);
  offs.push(() => {
    field?.removeEventListener("click", detectMention);
    field?.removeEventListener("keyup", onCaretKey);
    document.removeEventListener("selectionchange", onSelection);
    field?.removeEventListener("compositionstart", onCompositionStart);
    field?.removeEventListener("compositionend", onCompositionEnd);
    document.removeEventListener("pointerdown", press, true);
    document.removeEventListener("pointerup", release, true);
    document.removeEventListener("pointercancel", release, true);
    window.removeEventListener("online", onConnectivity);
    window.removeEventListener("offline", onConnectivity);
    shell?.removeEventListener("dragover", onDragOver);
    shell?.removeEventListener("dragleave", onDragLeave);
    shell?.removeEventListener("drop", onDrop);
  });
  offs.push(
    // Rung a2: Escape while dictating stops dictation only; the container stays open (`10` §6.3).
    registerEscapeRung("a2", (event) => {
      if (
        !voice.mine.value ||
        !(event.target instanceof Node) ||
        !root.value?.contains(event.target)
      )
        return false;
      voice.stop("escape");
      return true;
    }),
    registerAssistantFocusTarget("composer", () => {
      if (!props.visible || !el()) return false;
      focusInput("end");
      return true;
    }),
    registerEscapeRung("c2", escapeRunning),
    // Rung c: Escape in Reply mode leaves it before anything closes.
    registerEscapeRung("c", (event) => {
      if (!replying.value || !(event.target instanceof Node) || !root.value?.contains(event.target))
        return false;
      leaveReply();
      return true;
    }),
    // Rung c: Escape while editing a sent message is Cancel, as in Reply mode.
    registerEscapeRung("c", (event) => {
      if (!editing.value || !(event.target instanceof Node) || !root.value?.contains(event.target))
        return false;
      leaveEdit();
      return true;
    }),
    // Rung c: Escape in the prefill-choice banner is Cancel and returns to the composer (`10` §6.3).
    registerEscapeRung("c", (event) => {
      if (
        !prefillPending.value ||
        !(event.target instanceof Node) ||
        !root.value?.contains(event.target)
      )
        return false;
      resolvePrefill(null);
      return true;
    }),
  );
});

onBeforeUnmount(() => {
  offs.forEach((off) => off());
  if (cardTimer) clearTimeout(cardTimer);
  if (clockTimer) clearInterval(clockTimer);
  if (clearedTimer) clearTimeout(clearedTimer);
  if (mentionTimer) clearTimeout(mentionTimer);
  if (capTimer) clearTimeout(capTimer);
  if (busyTimer) clearInterval(busyTimer);
  disarmEscape();
  cancelDeferredClose?.();
});

defineExpose({
  focusInput,
  prefill,
  sendPrompt,
  closeOverlays: () => closeMention(),
});
</script>
