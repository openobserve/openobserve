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
    role="group"
    :aria-label="t('assistant.message.actionsName')"
    :class="[
      'relative flex shrink-0 items-center gap-1',
      isLast
        ? ''
        : 'opacity-0 group-focus-within/message:opacity-100 group-hover/message:opacity-100 pointer-coarse:opacity-100',
      !isLast && variant === 'answer' && 'max-md:opacity-100',
    ]"
    :data-variant="variant"
    data-test="assistant-msg-actions"
  >
    <AssistantIconButton
      :label="copied ? t('common.copied') : copyName"
      :icon="copied ? assistantGlyph.copied : assistantGlyph.copy"
      :class="variant === 'prompt' && PROMPT_BUTTON"
      :data-test="variant === 'prompt' ? 'assistant-msg-copy-prompt' : 'assistant-msg-copy-answer'"
      @click="copyText"
    />
    <AssistantIconButton
      v-if="variant === 'prompt' && editable"
      :label="t('assistant.message.edit')"
      :icon="assistantGlyph.edit"
      :class="PROMPT_BUTTON"
      data-test="assistant-msg-edit"
      @click="editPrompt"
    />
    <template v-if="variant === 'answer'">
      <AssistantIconButton
        v-if="fresh && rerunShown"
        :label="
          fresh.range
            ? t('assistant.footer.rerunFor', { range: fresh.range })
            : t('assistant.turn.rerun')
        "
        :icon="assistantGlyph.regenerate"
        :disabled="!!lockedReason"
        :disabled-reason="lockedReason ?? undefined"
        data-test="assistant-rerun"
        @click="rerunFresh"
      />
      <AssistantIconButton
        v-else-if="rerunShown"
        :label="t('assistant.turn.rerun')"
        :icon="assistantGlyph.regenerate"
        :disabled="!!lockedReason"
        :disabled-reason="lockedReason ?? undefined"
        data-test="assistant-msg-regenerate"
        @click="rerun"
      />
      <slot name="versions" />
      <AssistantIconButton
        v-if="turnId && asks"
        :label="t('assistant.message.branch')"
        :icon="assistantGlyph.branch"
        :loading="branching.pending.value"
        :disabled="!!lockedReason"
        :disabled-reason="lockedReason ?? undefined"
        data-test="assistant-msg-branch"
        @click="branch"
      />
      <AssistantIconButton
        v-if="turnId"
        :label="t('assistant.message.shareAnswer')"
        :icon="assistantGlyph.shareLink"
        data-test="assistant-msg-share-link"
        @click="copyLink"
      />
      <template v-if="turnId && rateable">
        <OSeparator vertical class="mx-0.5 my-1.5" />
        <AssistantIconButton
          :label="t('assistant.message.helpful')"
          :icon="vote?.vote === 'up' ? assistantGlyph.helpfulOn : assistantGlyph.helpful"
          :pressed="vote?.vote === 'up'"
          data-test="assistant-msg-helpful"
          @click="record({ vote: 'up' })"
        />
        <ODropdown align="start">
          <template #trigger>
            <AssistantIconButton
              :label="notHelpfulLabel"
              :icon="
                vote?.vote === 'down' ? assistantGlyph.notHelpfulOn : assistantGlyph.notHelpful
              "
              data-test="assistant-msg-not-helpful"
            />
          </template>
          <ODropdownGroup :label="t('assistant.message.whatWentWrong')">
            <ODropdownItem
              v-for="reason in FEEDBACK_REASONS"
              :key="reason"
              class="max-md:min-h-11 pointer-coarse:min-h-11"
              :data-test="`assistant-msg-not-helpful-${reason}`"
              @select="record({ vote: 'down', reason })"
            >
              {{ t(REASON_KEYS[reason]) }}
            </ODropdownItem>
          </ODropdownGroup>
        </ODropdown>
      </template>
    </template>
  </div>
</template>

<script lang="ts">
import { reactive } from "vue";

import type { AnswerFeedbackReason } from "@/services/assistantAnalytics";
import type { ChatMessage } from "@/ts/interfaces/chat";
import type { I18nKey, I18nText } from "@/types/i18n";

type AnswerVote = { vote: "up" } | { vote: "down"; reason: AnswerFeedbackReason };

/** A down vote read back from the chat names no reason when it was cast without one. */
type ShownVote = { vote: "up" } | { vote: "down"; reason: AnswerFeedbackReason | null };

export interface AssistantMessageActionsProps {
  sid: string;
  message: ChatMessage;
  isLast: boolean;
  /** `prompt` is the sent message's Copy and Edit; `answer` is the full answer row. */
  variant?: "answer" | "prompt";
  /** The transcript's turn id; Share link and Branch act on it, and neither renders without it. */
  turnId?: string | null;
  /** The answer version shown, sent with Branch when the turn has more than one. */
  version?: { current: number; count: number } | null;
  /** The user message an answer replies to; Re-run resends it. */
  prompt?: ChatMessage | null;
  /** False when the turn failed: its outcome's own retry is the one place to act (`30` §8.3). */
  canRegenerate?: boolean;
  /** A stale answer's Re-run asks again over its range moved to now instead of regenerating it. */
  fresh?: { turnId: string; range: I18nText | null } | null;
  /** A completed answer takes a thumbs vote; a failed or stopped one does not. */
  rateable?: boolean;
}

/** How long a copy button shows its check (EB-09 AC 5). */
export const COPIED_MS = 2_000;
/** Long enough to read who can open the link, when no room beside the button takes the bubble. */
const LINK_TOAST_MS = 3_500;

const FEEDBACK_REASONS: readonly AnswerFeedbackReason[] = [
  "wrong_data",
  "wrong_query",
  "too_slow",
  "other",
];

const REASON_KEYS = {
  wrong_data: "assistant.message.feedbackReason.wrongData",
  wrong_query: "assistant.message.feedbackReason.wrongQuery",
  too_slow: "assistant.message.feedbackReason.tooSlow",
  other: "assistant.message.feedbackReason.other",
} as const satisfies Record<AnswerFeedbackReason, I18nKey>;

// Votes cast on this page, each standing until the answer carries a stored vote other than the one it replaced.
const votes = reactive(new Map<string, AnswerVote>());
const replaced = new Map<string, unknown>();
// One save per answer at a time, so the server keeps the last vote cast and a lost one falls back to the last it took.
const saving = new Map<string, Promise<void>>();
const confirmed = new Map<string, AnswerVote>();

// A narrow window with a mouse keeps the bubble's buttons small; only touch needs the larger target.
const PROMPT_BUTTON =
  "pointer-fine:max-md:min-h-0! pointer-fine:max-md:min-w-0! text-text-secondary!";
</script>

<script setup lang="ts">
import { useMutation } from "@tanstack/vue-query";
import { computed, inject, onBeforeUnmount, ref, toRaw } from "vue";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { announceComposer } from "@/components/ai-assistant/composer/composerUi";
import { shareLinkOf } from "@/components/ai-assistant/share/chatShare";
import {
  hostOrgName,
  useAssistantCapability,
  useAssistantSession,
  useAssistantStore,
} from "@/composables/assistant";
import {
  assistantTranscriptHostKey,
  footerOf,
  type FindingsData,
  turnLockKey,
  useTurnLock,
} from "@/composables/assistant/pure";
import { queryClient } from "@/composables/query/queryClient";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import { confirmCopy } from "@/lib/feedback/Toast/copyConfirm";
import { toast } from "@/lib/feedback/Toast/useToast";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownGroup from "@/lib/overlay/Dropdown/ODropdownGroup.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import type { ShareView } from "@/services/ai_chat_share";
import { chatSharesQuery } from "@/services/ai_chat_share.queries";
import type { AnswerFeedbackBody } from "@/services/assistant";
import { answerFeedbackMutation } from "@/services/assistant.queries";
import { trackAssistant } from "@/services/assistantAnalytics";
import { raw, useI18nTyped } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";

import { activeShare, answerLink } from "./answerLink";
import { markdownToPlainText } from "./markdown";
import { useBranchChat } from "./useBranchChat";

const props = withDefaults(defineProps<AssistantMessageActionsProps>(), {
  variant: "answer",
  turnId: null,
  version: null,
  prompt: null,
  canRegenerate: true,
  fresh: null,
  rateable: false,
});

defineSlots<{ versions?: () => unknown }>();

const { t } = useI18nTyped();
const store = useAssistantStore();
const capability = useAssistantCapability();
const host = inject(assistantTranscriptHostKey, null);
const turnLock = useTurnLock(() => props.sid);
const view = useAssistantSession(() => props.sid);
const org = () => view.session.value?.org ?? "";
const branching = useBranchChat(org);
const feedback = useMutation(() => answerFeedbackMutation(org()));

// A role that cannot chat reads its chats only, so nothing here may start a turn.
const asks = computed(() => capability.value.gate !== "no_permission");
// Without B-12 a version replaces the latest answer only, so older turns never offer Re-run.
const rerunShown = computed(
  () => asks.value && props.isLast && !!props.prompt && (props.canRegenerate || !!props.fresh),
);
const lockedReason = computed(() => {
  if (turnLock.value) return t(turnLockKey(turnLock.value));
  return capability.value.creditMode === "exhausted" ? t("assistant.message.creditsUsedUp") : null;
});
// Edit puts the words back in the composer; a locked turn has no composer to take them.
const editable = computed(() => !turnLock.value);
const copyName = computed(() =>
  props.variant === "prompt"
    ? t("assistant.message.copyPrompt")
    : t("assistant.message.copyAnswer"),
);

// Each version of an answer is its own answer to rate.
// Keyed by user and org too, so a vote never shows to another account or org in this tab.
const voteKey = computed(
  () => `${store.state.userOrgKey}:${props.sid}:${props.turnId}:${props.version?.current ?? 1}`,
);
const vote = computed<ShownVote | null>(() => {
  const local = votes.get(voteKey.value);
  const current = replaced.get(voteKey.value) === toRaw(props.message.feedback);
  return local && current ? local : storedVote();
});
const notHelpfulLabel = computed(() =>
  vote.value?.vote === "down" && vote.value.reason
    ? t("assistant.message.notHelpfulBecause", { reason: t(REASON_KEYS[vote.value.reason]) })
    : t("assistant.message.notHelpful"),
);

const copied = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

// Each block through the same worker path as its render; a block already rendered answers from cache, synchronously.
function answerText(): string | Promise<string> {
  const blocks = props.message.contentBlocks ?? [];
  const texts = blocks
    .filter((block) => block.type === "text" && block.text?.trim())
    .map((block) => block.text!);
  // A findings-only answer has no prose, so its card's words are what Copy carries.
  if (!texts.length) texts.push(...blocks.flatMap((block) => findingsText(block.findings)));
  const plains = (texts.length ? texts : [String(props.message.content ?? "")]).map(
    markdownToPlainText,
  );
  const join = (all: string[]) => all.filter(Boolean).join("\n\n");
  if (plains.every((plain) => typeof plain === "string")) return join(plains as string[]);
  return Promise.all(plains).then(join);
}

async function copyText(): Promise<void> {
  const content = props.variant === "prompt" ? String(props.message.content ?? "") : answerText();
  const text = typeof content === "string" ? content : await content;
  const ok = await copyToClipboard(text, t, { silent: true });
  if (!ok) return void announceComposer(props.sid, t("assistant.client.copyManually"));
  copied.value = true;
  announceComposer(props.sid, t("common.copied"));
  if (props.variant === "answer") trackAssistant("ai_thread_action", { action: "copy_answer" });
  if (copiedTimer) clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => (copied.value = false), COPIED_MS);
}

async function copyLink(event?: MouseEvent): Promise<void> {
  if (!props.turnId) return;
  const anchor = event?.currentTarget instanceof HTMLElement ? event.currentTarget : null;
  const turnId = footerOf(props.message)?.serverTurnId ?? props.turnId;
  // The cached list only: a network read here would cost the click's clipboard permission.
  const shares = queryClient.getQueryData(chatSharesQuery(org(), props.sid).queryKey);
  const session = view.session.value;
  const lastSeq = session?.record.cachedLastSeq ?? session?.turnMeta.lastSeq ?? null;
  const share = activeShare(shares, lastSeq);
  const shareUrl = share ? shareLinkOf(share) : null;
  const link = answerLink({ org: org(), sid: props.sid, turnId, shareUrl });
  const ok = await copyToClipboard(link, t, { silent: true });
  trackAssistant("ai_answer_link", { result: ok ? "copied" : "failed" });
  if (!ok) return void announceComposer(props.sid, t("assistant.client.copyManually"));
  const message = linkAudience(share);
  const toastIt = () => toast({ variant: "success", message, timeout: LINK_TOAST_MS });
  if (anchor?.isConnected) confirmCopy(anchor, message, toastIt);
  else toastIt();
}

// The thread link opens only for its owner; a share link opens for whoever its visibility admits.
function linkAudience(share: ShareView | null): I18nText {
  if (!share) return t("assistant.message.linkCopiedPrivate");
  if (share.visibility === "public") return t("assistant.message.linkCopiedPublic");
  return t("assistant.message.linkCopiedOrg", { org: raw(hostOrgName(org()) || org()) });
}

// The shown answer's own server id names its version; a stored record without it names the group and the version shown.
function branch(): void {
  if (!props.turnId || lockedReason.value) return;
  const own = footerOf(props.message)?.serverTurnId;
  if (own) return void branching.branch({ sid: props.sid, turnId: own });
  const version = props.version && props.version.count > 1 ? props.version.current : undefined;
  void branching.branch({
    sid: props.sid,
    turnId: props.turnId,
    ...(version !== undefined && { version }),
  });
}

function storedVote(): ShownVote | null {
  const stored = props.message.feedback;
  if (stored?.rating === "up") return { vote: "up" };
  if (stored?.rating !== "down") return null;
  const reason = FEEDBACK_REASONS.find((known) => known === stored.comment) ?? null;
  return { vote: "down", reason };
}

// Only a changed vote is sent, so a second click on the same thumb or reason records nothing twice.
async function record(next: AnswerVote): Promise<void> {
  if (!props.turnId) return;
  const reasonOf = (entry: ShownVote | null) => (entry?.vote === "down" ? entry.reason : null);
  if (vote.value?.vote === next.vote && reasonOf(vote.value) === reasonOf(next)) return;
  const key = voteKey.value;
  if (!votes.has(key)) replaced.set(key, toRaw(props.message.feedback));
  votes.set(key, next);
  const footer = footerOf(props.message);
  const traceId = footer?.traceId;
  const body: AnswerFeedbackBody = {
    rating: next.vote,
    feedback_type: next.vote === "up" ? "thumbs_up" : "thumbs_down",
    ...(next.vote === "down" && { comment: next.reason }),
    // The answer's own server id names the version shown, as Share link and Branch do.
    turn_id: footer?.serverTurnId ?? props.turnId,
    session_id: props.sid,
    ...(traceId && { trace_id: traceId }),
  };
  const ids = { sid: props.sid, turnId: props.turnId, traceId };
  const send = async () => {
    const reply = await feedback.mutateAsync(body).catch(() => null);
    // Only a storage error loses the vote; with history off or a turn the chat lacks, nothing could keep it.
    if (reply && reply.stored_reason !== "unavailable") {
      confirmed.set(key, next);
      trackAssistant("ai_answer_feedback", next, ids);
      return;
    }
    // A later vote that replaced this one keeps its own state.
    if (toRaw(votes.get(key)) !== next) return;
    const kept = confirmed.get(key);
    if (kept) votes.set(key, kept);
    else votes.delete(key);
    toast({ variant: "error", message: t("assistant.message.feedbackFailed") });
  };
  const save = (saving.get(key) ?? Promise.resolve()).then(send);
  saving.set(key, save);
  await save;
  if (saving.get(key) === save) saving.delete(key);
}

// The edit is captioned with its message's 1-based place among this chat's prompts.
function editPrompt(): void {
  const { message } = props;
  const prompts = (store.state.sessions[props.sid]?.messages ?? []).filter(
    (m) => m.role === "user",
  );
  const at = prompts.findIndex(
    (m) => toRaw(m) === toRaw(message) || (!!message.turnId && m.turnId === message.turnId),
  );
  if (at < 0) return;
  store.startEdit(props.sid, {
    text: String(message.content ?? ""),
    chips: message.chips ?? [],
    images: message.images ?? [],
    from: at + 1,
  });
  host?.focusComposer();
}

function rerun(): void {
  trackAssistant("ai_thread_action", { action: "regenerate" });
  void store.regenerate(props.sid);
  host?.focusComposer();
}

function rerunFresh(): void {
  if (!props.fresh || lockedReason.value) return;
  void store.dispatch(props.sid, { kind: "rerun_now", turnId: props.fresh.turnId });
}

// The cause, the verified evidence and the next step, as the card shows them.
function findingsText(findings: FindingsData | null | undefined): string[] {
  if (!findings) return [];
  const evidence = findings.evidence.map((item) => `- ${item.text}`).join("\n");
  const next = findings.nextSteps.length
    ? String(t("assistant.findings.next", { text: raw(findings.nextSteps.join("; ")) }))
    : "";
  return [findings.likelyCause, evidence, next].filter((part) => !!part.trim());
}

onBeforeUnmount(() => {
  if (copiedTimer) clearTimeout(copiedTimer);
});
</script>
