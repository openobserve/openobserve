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
  <section
    v-if="shown"
    :aria-label="t('assistant.welcome.launcher.inputName', { product })"
    class="@container flex w-full min-w-0 flex-col gap-3"
    data-test="assistant-launcher"
    data-assistant-surface
    data-dd-privacy="mask"
    :data-state="state"
  >
    <div
      ref="field"
      class="relative min-w-0"
      data-assistant-keep-clear
      @input.capture="noteInputType"
    >
      <AssistantMentionMenu
        ref="mention"
        :open="mentionAt !== null"
        :query="mentionQuery"
        :org="org"
        :listbox-id="MENTION_LISTBOX_ID"
        :sid="null"
        hide-agents
        :class="['md:z-30', mentionBelow && 'md:top-full! md:bottom-auto! md:mt-1! md:mb-0!']"
        @select="pickMention"
        @close="endMention"
      />
      <AssistantComposerFrame
        ref="input"
        :model-value="shownText"
        :state="state ?? undefined"
        :disabled="fieldLoading"
        :placeholder="placeholder"
        placeholder-tone="strong"
        :input-attrs="{
          'aria-label': t('assistant.welcome.launcher.inputName', { product }),
          'aria-describedby': notice ? noticeId : undefined,
          maxlength: MAX_PROMPT_CHARS,
          enterkeyhint: 'send',
          ...(mentionAt !== null && {
            role: 'combobox',
            'aria-haspopup': 'listbox',
            'aria-expanded': 'true',
            'aria-autocomplete': 'list',
            'aria-controls': MENTION_LISTBOX_ID,
            'aria-activedescendant': mention?.activeId,
          }),
        }"
        :listening="voice.listening.value"
        :mentions="mentionChips"
        data-test="assistant-launcher-input"
        @update:model-value="onInput"
        @keydown="onKeydown"
        @blur="showCard(pointerToken)"
        @compositionstart="onCompositionStart"
        @compositionend="onCompositionEnd"
        @token-hover="onTokenHover"
      >
        <template v-if="notice || trayChips.length > 0" #strip>
          <div
            v-if="trayChips.length > 0"
            class="flex h-7 min-h-7 min-w-0 items-center overflow-hidden"
            data-test="assistant-launcher-chip-row"
          >
            <AssistantChipTray
              :items="shownTrayChips"
              :hidden="hiddenTrayChips"
              data-test="assistant-launcher-chips"
            >
              <template #chip="{ item }">
                <AssistantContextChip
                  :chip="item.chip"
                  compact
                  :short-label="item.chip.short"
                  :image-src="item.src"
                  :popup="false"
                  :data-test="
                    item.src ? 'assistant-launcher-image-chip' : 'assistant-launcher-mention-chip'
                  "
                  @remove="removeTrayChip(item.chip)"
                />
              </template>
              <template #hidden-item="{ item }">
                <AssistantHiddenChipRow
                  :chip="item.chip"
                  :image-src="item.src"
                  @remove="removeTrayChip(item.chip)"
                />
              </template>
            </AssistantChipTray>
          </div>
          <AssistantComposerStrip
            v-if="notice"
            :notice="notice"
            :sentence-id="noticeId"
            @action="onNoticeAction"
          >
            <template #link-askAdmin>
              <AssistantAskAdminPopover kind="credits" :org="org" :payer="creditsCopy?.payer">
                <template #trigger>
                  <OButton
                    variant="ghost-primary"
                    size="chip"
                    :class="STRIP_LINK_CLASS"
                    data-test="assistant-launcher-ask-admin"
                  >
                    {{ t("assistant.outcome.actions.askAdmin") }}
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
            <template v-if="mentionsOn" #plus>
              <AssistantComposerPlusMenu
                :actions="['context', 'attach', 'connectors']"
                :disabled="fieldLoading"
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
              <AssistantLauncherAgent
                v-model="agent"
                :fixed="fixedAgent"
                :disabled="fieldLoading"
              />
            </template>
            <template #mic>
              <AssistantDictateButton
                v-if="voice.mic.value !== 'none'"
                :phase="voice.phase.value"
                :disabled-reason="voice.helperLine.value ?? undefined"
                @press="onMicPress"
              />
            </template>
            <template #send>
              <AssistantIconButton
                v-if="windowAskShown"
                :size="BAR_CONTROL_SIZE"
                :label="t('assistant.welcome.launcher.askInWindow')"
                :icon="assistantGlyph.floatingWindow"
                :disabled="!canSend"
                shortcut-id="assistantComposerSendWindow"
                data-test="assistant-launcher-ask-window"
                @click="askInWindow()"
              />
              <AssistantIconButton
                variant="primary"
                :size="BAR_CONTROL_SIZE"
                :label="t('assistant.welcome.launcher.ask')"
                :icon="assistantGlyph.send"
                :disabled="!canSend"
                :disabled-reason="askBlockedReason"
                :class="SEND_ACTION_CLASS"
                data-test="assistant-launcher-ask"
                @click="ask()"
              />
            </template>
          </AssistantComposerBottomRow>
        </template>
      </AssistantComposerFrame>
      <AssistantChipPopover
        v-if="card && cardChip"
        :chip="cardChip"
        :open="true"
        :anchor="card.anchor"
        :open-label="openTargetOf(cardChip)?.label ?? null"
        passive
        @update:open="(open) => !open && closeCard()"
        @open-source="openChip(cardChip)"
        @remove="removeToken(cardChip)"
        @card-pointer="onCardPointer"
      />
      <OFile
        v-if="mentionsOn"
        ref="file"
        class="hidden"
        accept="image/png,image/jpeg"
        multiple
        :model-value="null"
        :max-size="MAX_IMAGE_SIZE_BYTES"
        @change="onPicked"
        @rejected="onRejected"
      />
      <span role="status" aria-live="polite" class="sr-only" data-test="assistant-launcher-status">
        <span v-if="status" :key="status.seq">{{ status.text }}</span>
      </span>
    </div>
  </section>
</template>

<script lang="ts">
import type { AgentId, ContextChip, Sid } from "@/composables/assistant";

// Dictation writes here, never to a chat; the line becomes a chat only when it is sent.
const LAUNCHER_DRAFT: Sid = "assistant-launcher";

// G0 and G1 leave no gap on Home: the header carries the locked or muted button (DG-04 AC 3, DG-05 AC 1).
const HIDDEN_GATES: ReadonlySet<string> = new Set([
  "not_entitled",
  "not_configured",
  "off_for_org",
]);

// A Home chip is the user's @ pick or an attached image, which carries its thumbnail.
interface TrayChip {
  id: string;
  chip: ContextChip;
  src?: string;
}

/** What the launcher renders for a gate; `null` renders nothing. */
export function launcherState(gate: string): "loading" | "gate" | "ready" | null {
  if (gate === "loading") return "loading";
  if (HIDDEN_GATES.has(gate)) return null;
  if (gate === "no_permission") return "gate";
  return "ready";
}
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";

import { provideAssistantSurface } from "@/components/ai-assistant/common/assistantUi";
import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import AssistantChipTray, {
  useChipCollapse,
} from "@/components/ai-assistant/context/AssistantChipTray.vue";
import AssistantChipPopover from "@/components/ai-assistant/context/AssistantChipPopover.vue";
import AssistantHiddenChipRow from "@/components/ai-assistant/context/AssistantHiddenChipRow.vue";
import AssistantContextChip from "@/components/ai-assistant/context/AssistantContextChip.vue";
import AssistantMentionMenu, {
  type MentionOption,
} from "@/components/ai-assistant/context/AssistantMentionMenu.vue";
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
import { billingHrefOf } from "@/components/ai-assistant/credits/AssistantCreditManage.vue";
import { explorerLabel } from "@/components/ai-assistant/evidence/evidenceText";
import AssistantAskAdminPopover from "@/components/ai-assistant/gate/AssistantAskAdminPopover.vue";
import {
  creditsRefusal,
  creditsRequestText,
  type CreditsRefusalCopy,
} from "@/components/ai-assistant/turn/creditsRefusal";
import {
  MAX_FLOATING_CHATS,
  MAX_IMAGES,
  MAX_PROMPT_CHARS,
  approvalTargetRoute,
  focusWhenReady,
  hostOrgName,
  openAssistant,
  openTabWithoutOpener,
  pushRecentMention,
  useAssistantCapability,
  useAssistantCredits,
  useAssistantName,
  useAssistantStore,
  type RouteTarget,
} from "@/composables/assistant";
import { agentIdOf, agentName, agentReason, chipOpenQuery } from "@/composables/assistant/pure";
import { onOverviewFocusRequest } from "@/composables/goto/goToRequests";
import useBreakpoint from "@/composables/useBreakpoint";
import OButton from "@/lib/core/Button/OButton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OFile from "@/lib/forms/File/OFile.vue";
import type { FileRejection, FileValue } from "@/lib/forms/File/OFile.types";
import { trackAssistant } from "@/services/assistantAnalytics";
import { MAX_IMAGE_SIZE_BYTES, type ImageAttachment } from "@/ts/interfaces/chat";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import { explorerOf, explorerTarget } from "@/utils/assistant/explorerRoutes";
import { copyToClipboard } from "@/utils/clipboard";
import { formatOrgDay } from "@/utils/formatters";
import { getUUIDv7 } from "@/utils/uuid";

import AssistantComposerBottomRow, {
  BAR_CONTROL_SIZE,
  SEND_ACTION_CLASS,
} from "@/components/ai-assistant/composer/AssistantComposerBottomRow.vue";
import AssistantComposerStrip from "@/components/ai-assistant/composer/AssistantComposerStrip.vue";
import {
  micHelpUrl,
  promptLengthNotice,
  sentenceNotice,
  type ComposerNotice,
  type NoticeAction,
} from "@/components/ai-assistant/composer/composerNotice";
import AssistantComposerFrame, {
  type ComposerTokenHover,
} from "@/components/ai-assistant/composer/AssistantComposerFrame.vue";
import {
  announceComposer,
  composerUi,
  STRIP_LINK_CLASS,
  useComposerWidth,
} from "@/components/ai-assistant/composer/composerUi";
import AssistantComposerPlusMenu, {
  type ComposerPlusAction,
} from "@/components/ai-assistant/composer/AssistantComposerPlusMenu.vue";
import AssistantDictateButton from "@/components/ai-assistant/composer/AssistantDictateButton.vue";
import AssistantDictationWave from "@/components/ai-assistant/composer/AssistantDictationWave.vue";
import {
  attachImageFiles,
  imageChipOf,
  imageTooBigLine,
  type ImageCap,
} from "@/components/ai-assistant/composer/composerImages";
import { useAssistantVoice } from "@/components/ai-assistant/composer/useAssistantVoice";
import { helpBrand } from "@/components/ai-assistant/composer/voiceEngine";

import AssistantLauncherAgent from "./AssistantLauncherAgent.vue";

const props = defineProps<{
  /** Every line goes to this agent, and the pill offers no other. */
  fixedAgent?: AgentId;
  /** Replaces the rotating example prompts with one fixed hint. */
  askPlaceholder?: I18nText;
}>();

const CREDITS_LINKS: Record<
  CreditsRefusalCopy["action"],
  { action: NoticeAction; labelKey: I18nKey }
> = {
  manage_usage: { action: "manageUsage", labelKey: "assistant.composer.strip.managePaid" },
  view_plans: { action: "manageUsage", labelKey: "assistant.outcome.actions.viewPlans" },
  copy_request: {
    action: "copyRequest",
    labelKey: "assistant.error.credits_exhausted.actionCopy",
  },
  ask_admin: { action: "askAdmin", labelKey: "assistant.outcome.actions.askAdmin" },
};

const MENTION_LISTBOX_ID = "assistant-launcher-mention-listbox";
// The menu's max height (20rem) plus its 0.25rem gap from the field.
const MENTION_ROOM_REM = 20.25;

// Overlays opened from here are teleported to body, so they carry the assistant colour roles with them.
provideAssistantSurface();

const { t } = useI18nTyped();
const { product } = useAssistantName();
const router = useRouter();
const route = useRoute();
const vuex = useStore();
const capability = useAssistantCapability();
const assistant = useAssistantStore();
const { mdUp, lgUp } = useBreakpoint();
const text = ref("");
const input = ref<InstanceType<typeof AssistantComposerFrame> | null>(null);
const mention = ref<InstanceType<typeof AssistantMentionMenu> | null>(null);
const mentionAt = ref<number | null>(null);
const mentionQuery = ref("");
const mentionBelow = ref(false);
// As in the composer, a query of several words that matched nothing stays shut while those words grow.
let endedMention: Pick<TypedMention, "at" | "query"> | null = null;
// The line as an IME composition began; its interim strings only move tokens, its end may unstage one.
let composeBase: { text: string; chips: ContextChip[] } | null = null;
// The edits that unstaged a mention since the box last took its text from elsewhere (a fill, an ask).
let mentionLosses: { text: string; losses: MentionLoss[] } = { text: "", losses: [] };
// As in the composer, only the browser's own undo stages a lost chip again.
let undoing = false;
// The launcher has no chat yet, so its @ picks wait here and go with the line it opens.
const mentionChips = ref<ContextChip[]>([]);
// Attached images wait here too, under the composer's caps, and ride with the line into the new chat.
const images = ref<ImageAttachment[]>([]);
const file = ref<InstanceType<typeof OFile> | null>(null);
const agent = ref<AgentId | null>(null);

const org = computed<string>(() => vuex.state.selectedOrganization?.identifier ?? "");
const state = computed(() => launcherState(capability.gate.value));
const fieldReady = computed(() => launcherState(capability.gate.value) === "ready");
const fieldLoading = computed(() => capability.gate.value === "loading");
// While dictating the words may still be interim; Send commits them, as Enter does.
const canSend = computed(
  () =>
    !fieldLoading.value &&
    !heldReason.value &&
    text.value.length <= MAX_PROMPT_CHARS &&
    (voice.mine.value || text.value.trim() !== "" || images.value.length > 0),
);
// The ask field stays with the dock open, and always starts a new chat.
const shown = computed(() => state.value !== null);
// Floating windows exist only on wide screens and up to their cap.
const windowAskShown = computed(
  () => lgUp.value && assistant.state.shell.windows.length < MAX_FLOATING_CHATS,
);

// The Home field folds chips into "+N" at the composer's widths, so a phone never squashes them.
const field = ref<HTMLElement | null>(null);
const fieldWidth = useComposerWidth(field);
const chipLayout = computed(() => ({
  narrow: fieldWidth.narrow.value,
  wide: fieldWidth.wide.value,
}));
// A mention whose `@label` is in the line shows there as a token, not as a chip.
const inlineIds = computed(() => inlineMentionIds(text.value, mentionChips.value));
const trayChips = computed<TrayChip[]>(() => [
  ...mentionChips.value
    .filter((chip) => !inlineIds.value.has(chip.id))
    .map((chip) => ({ id: chip.id, chip })),
  ...images.value.map((image) => ({
    id: image.id ?? image.filename,
    chip: imageChipOf(image),
    src: `data:${image.mimeType};base64,${image.data}`,
  })),
]);
const { shown: shownTrayChips, hidden: hiddenTrayChips } = useChipCollapse(trayChips, chipLayout);
// The launcher's line has no chat yet, so it speaks through its own draft's composer status.
const status = computed(() => composerUi(LAUNCHER_DRAFT).status);

const mentionsOn = computed(() => fieldReady.value);
const fixedAvailable = computed(
  () =>
    !!props.fixedAgent &&
    !!capability.value.agents?.some((row) => row.id === props.fixedAgent && row.available),
);
// A fixed agent the roster lists as off, or does not list, takes no line, so it never goes to another agent.
const fixedOff = computed<I18nText | null>(() => {
  const roster = capability.value.agents;
  if (!props.fixedAgent || !roster) return null;
  const row = roster.find((entry) => entry.id === props.fixedAgent);
  if (!row) return t("assistant.agent.unavailable.short");
  return row.available ? null : agentReason(row, null, t);
});

const creditsOut = computed(() => capability.value.creditMode === "exhausted");
const credits = useAssistantCredits(
  () => org.value,
  () => creditsOut.value,
  () => capability.value.isAdmin,
);
const creditsCopy = computed(() =>
  creditsOut.value
    ? creditsRefusal(
        "credits_exhausted",
        capability.value.isAdmin ? "admin" : "member",
        org.value,
        credits.refusal.value,
        formatOrgDay,
      )
    : null,
);
const creditsSentence = computed(() =>
  t("assistant.credits.predictedExhausted", { org: hostOrgName(org.value) }),
);
const creditsNotice = computed<ComposerNotice | null>(() => {
  const copy = creditsCopy.value;
  if (!copy) return null;
  const { action, labelKey } = CREDITS_LINKS[copy.action];
  const { payer = "", date = "" } = copy.params;
  const next = t(copy.bodyKey, {
    org: hostOrgName(org.value),
    payer: hostOrgName(payer),
    date: raw(date),
  });
  const reachable =
    credits.billingKnown.value && (action !== "manageUsage" || !!billingHrefOf(router, org.value));
  return {
    id: "credits",
    tone: "warning",
    title: t("assistant.composer.strip.creditsOut"),
    sentence: raw(`${creditsSentence.value} ${next}`),
    links: reachable ? [{ action, label: t(labelKey) }] : [],
  };
});
// What holds every line whatever it says; the draft stays in the box.
const heldReason = computed<I18nText | null>(
  () => fixedOff.value ?? (creditsOut.value ? creditsSentence.value : null),
);
const placeholder = computed(() => props.askPlaceholder ?? t("assistant.composer.placeholderAt"));

const coarse = ref(!!globalThis.matchMedia?.("(pointer: coarse)")?.matches);
const voice = useAssistantVoice({
  field: () => input.value?.textarea ?? null,
  ensureSid: () => LAUNCHER_DRAFT,
  draftOf: () => text.value,
  writeDraft: (_sid, value) => writeText(value),
  blocked: () => !shown.value || state.value !== "ready",
  tap: () => undefined,
  touch: () => !mdUp.value && coarse.value,
  say: (line) => announceComposer(LAUNCHER_DRAFT, line),
});
const shownText = computed(() => voice.shown(text.value));
const noticeId = `assistant-launcher-notice-${useId()}`;
const lengthNotice = computed(() => promptLengthNotice(text.value.length, MAX_PROMPT_CHARS, t));
const askBlockedReason = computed(() => {
  if (fieldLoading.value) return undefined;
  if (heldReason.value !== null) return heldReason.value;
  if (text.value.length > MAX_PROMPT_CHARS) return lengthNotice.value?.sentence;
  return t("assistant.welcome.launcher.askEmpty");
});

// The same voice lines the chat composer's strip shows, so dictation reads alike in every host.
const notice = computed<ComposerNotice | null>(() => {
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
  if (fixedOff.value && props.fixedAgent) {
    const sentence = t("assistant.welcome.launcher.fixedOff", {
      agent: agentName(props.fixedAgent, t),
      reason: fixedOff.value,
    });
    return { id: "blocked", tone: "warning", title: sentence, sentence, links: [] };
  }
  const line = voice.helperLine.value;
  if (!line) return creditsNotice.value ?? lengthNotice.value;
  if (voice.action.value === "how")
    return {
      id: "voice",
      tone: "warning",
      title: t("assistant.composer.strip.micBlocked"),
      sentence: line,
      links: micHelpUrl(voice.brand() ?? helpBrand())
        ? [{ action: "micHelp", label: t("assistant.composer.strip.howToAllow") }]
        : [],
    };
  const links =
    voice.action.value === "retry"
      ? [{ action: "voiceRetry" as const, label: t("assistant.voice.tryAgain") }]
      : [];
  return sentenceNotice("voice", line, voice.failure.value ? "warning" : "info", links);
});

function onNoticeAction(action: NoticeAction): void {
  if (action === "voiceCancel") voice.stop("other");
  else if (action === "voiceRetry") voice.retry();
  else if (action === "micHelp") {
    const href = micHelpUrl(voice.brand() ?? helpBrand());
    if (href) openTabWithoutOpener(href);
  } else if (action === "manageUsage") {
    const href = billingHrefOf(router, org.value);
    if (href) openTabWithoutOpener(href);
  } else if (action === "copyRequest") {
    const request = creditsRequestText(org.value, credits.usage.value, t);
    void copyToClipboard(request, t, { successMessage: t("common.copied") });
  }
}

function onInput(value: string): void {
  writeText(value, input.value?.textarea?.selectionEnd, undoing);
  voice.noteEdit(input.value?.textarea?.selectionStart ?? value.length);
  void nextTick(detectMention);
}

function noteInputType(event: Event): void {
  undoing = (event as InputEvent).inputType === "historyUndo";
}

// As in the composer, `caret` is where the edit ends, so a token is never moved onto its twin.
function writeText(value: string, caret?: number, undo = false): void {
  const base = composeBase ?? { text: text.value, chips: mentionChips.value };
  const lost = carryText(base, value, caret);
  if (composeBase === null) settleMentions(base.text, value, lost, undo);
}

function carryText(
  base: { text: string; chips: ContextChip[] },
  value: string,
  caret?: number,
): ContextChip[] {
  const carried = carryMentions(base.text, value, base.chips, caret);
  text.value = value;
  mentionChips.value = placeTokens(mentionChips.value, carried.at);
  return carried.lost;
}

// As in the composer, a broken token unstages its chip, and an undo back to it stages the chip again.
function settleMentions(before: string, after: string, lost: ContextChip[], undo: boolean): void {
  const losses = mentionLosses.text === before ? mentionLosses.losses : [];
  mentionLosses = { text: after, losses };
  const back = undo ? takeLoss(losses, after) : [];
  const gone = new Set(lost.map((chip) => chip.id));
  mentionChips.value = mentionChips.value.filter((chip) => !gone.has(chip.id));
  for (const chip of lost)
    announceComposer(LAUNCHER_DRAFT, t("assistant.context.removed", { label: chip.label }));
  recordLoss(losses, before, lost);
  for (const chip of back) {
    if (mentionChips.value.some((held) => held.id === chip.id) || mixedStream(chip)) continue;
    mentionChips.value = [...mentionChips.value, chip];
    announceComposer(LAUNCHER_DRAFT, t("assistant.context.added", { label: chip.label }));
  }
}

function onCompositionStart(): void {
  composeBase = { text: text.value, chips: mentionChips.value };
}

function onCompositionEnd(): void {
  const base = composeBase;
  composeBase = null;
  if (!base) return;
  const field = input.value?.textarea;
  const value = field?.value ?? text.value;
  settleMentions(base.text, value, carryText(base, value, field?.selectionEnd), false);
}

// The same `@` rule as the composer: only at a word boundary, so `ops@acme.com` stays text.
function detectMention(): void {
  const target = input.value?.textarea;
  if (!target || !mentionsOn.value) return closeMention();
  const caret = target.selectionStart ?? 0;
  endedMention = heldEndedMention(target.value, endedMention);
  const typed = typedMention(target.value, caret, mentionChips.value, endedMention);
  if (!typed) return closeMention();
  // Above as in the composer, unless the room there cannot hold it; below needs no check, as Home's
  // scroller (AssistantHomeTab, overflow-y-auto) scrolls to it. The rem follows the browser's font size.
  if (mentionAt.value === null) {
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    mentionBelow.value = roomAbove(field.value ?? target) < MENTION_ROOM_REM * rem;
  }
  mentionAt.value = typed.at;
  mentionQuery.value = typed.query;
}

// Home's panel clips at its own top, under its tab bar, so the room ends at the lowest top edge of any clipping ancestor.
function roomAbove(el: HTMLElement): number {
  let edge = 0;
  for (let node = el.parentElement; node; node = node.parentElement)
    if (/auto|scroll|hidden|clip/.test(getComputedStyle(node).overflowY))
      edge = Math.max(edge, node.getBoundingClientRect().top);
  return el.getBoundingClientRect().top - edge;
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
  const at = mentionAt.value;
  closeMention();
  const caret = input.value?.textarea?.selectionStart ?? text.value.length;
  // As in the composer, the pick replaces the whole `@` query the caret is still in.
  const typed = typedMention(text.value, caret, mentionChips.value);
  if (at === null || !typed || typed.at !== at) return;
  const chip = option.chip;
  if (!chip || mixedStream(chip)) return;
  if (assistant.state.userOrgKey) pushRecentMention(assistant.state.userOrgKey, chip);
  const end = typed.end;
  // As in the composer, only a chip this pick stages owns a token; one already held just leaves.
  const fresh = !mentionChips.value.some((held) => held.id === chip.id);
  const next = fresh
    ? insertMention(text.value, at, end, String(chip.label))
    : { text: text.value.slice(0, at) + text.value.slice(end), caret: at };
  writeText(next.text, next.caret);
  if (fresh) mentionChips.value = [...mentionChips.value, { ...chip, tokenAt: at }];
  void nextTick(() => {
    input.value?.focus();
    input.value?.textarea?.setSelectionRange(next.caret, next.caret);
  });
}

// One stream type per request: a stream of another type than the one already held is refused.
function mixedStream(chip: ContextChip): boolean {
  if (chip.kind !== "stream") return false;
  const held = mentionChips.value.find((other) => other.kind === "stream");
  return !!held && (held.ref?.streamType ?? "logs") !== (chip.ref?.streamType ?? "logs");
}

async function removeTrayChip(chip: ContextChip): Promise<void> {
  const order = trayChips.value.map((item) => item.chip.id);
  const next = order[order.indexOf(chip.id) + 1] ?? null;
  if (chip.kind === "image") images.value = images.value.filter((image) => image.id !== chip.id);
  else mentionChips.value = mentionChips.value.filter((held) => held.id !== chip.id);
  announceComposer(LAUNCHER_DRAFT, t("assistant.context.removed", { label: chip.label }));
  await nextTick();
  // Focus goes to the next shown chip, else the box, so a removal never strands it (CT-08 AC 4).
  const at = shownTrayChips.value.findIndex((item) => item.chip.id === next);
  const buttons = field.value?.querySelectorAll<HTMLElement>(
    '[data-test="assistant-launcher-chip-row"] [data-test="assistant-context-chip-button"]',
  );
  const target = at >= 0 ? buttons?.[at] : undefined;
  if (target) target.focus();
  else input.value?.focus();
}

// As in the chat, the token under the pointer, else the caret's, shows its card; a short grace lets the pointer reach it.
const card = shallowRef<ComposerTokenHover | null>(null);
const cardChip = computed(
  () => mentionChips.value.find((c) => c.id === card.value?.chipId) ?? null,
);
let pointerToken: ComposerTokenHover | null = null;
let cardHovered = false;
let cardTimer: ReturnType<typeof setTimeout> | null = null;

function showCard(token: ComposerTokenHover | null): void {
  if (cardTimer) clearTimeout(cardTimer);
  cardTimer = null;
  if (token) {
    card.value = token;
    return;
  }
  cardTimer = setTimeout(() => {
    if (!cardHovered) card.value = null;
  }, 250);
}

function onTokenHover(token: ComposerTokenHover | null): void {
  pointerToken = token;
  showCard(token ?? caretToken());
}

// Leaving the card closes it as leaving its token does, unless the pointer or the caret is on a token again.
function onCardPointer(over: boolean): void {
  cardHovered = over;
  if (!over) showCard(pointerToken ?? caretToken());
}

function closeCard(): void {
  card.value = null;
  cardHovered = false;
}

function caretToken(): ComposerTokenHover | null {
  const box = input.value?.textarea;
  if (!box || document.activeElement !== box || box.selectionStart !== box.selectionEnd)
    return null;
  const token = tokenAround(text.value, box.selectionStart ?? 0, mentionChips.value);
  const anchor = token ? input.value?.tokenAnchor(token.chipId) : null;
  return token && anchor ? { chipId: token.chipId, anchor } : null;
}

function onSelection(): void {
  if (document.activeElement === input.value?.textarea) showCard(pointerToken ?? caretToken());
}
onMounted(() => document.addEventListener("selectionchange", onSelection));
onBeforeUnmount(() => {
  document.removeEventListener("selectionchange", onSelection);
  if (cardTimer) clearTimeout(cardTimer);
});

// The token goes with its chip; the edit is placed at the token, so the tokens after it move back exactly.
function removeToken(chip: ContextChip): void {
  const token = mentionRanges(text.value, [chip])[0];
  closeCard();
  mentionChips.value = mentionChips.value.filter((held) => held.id !== chip.id);
  if (token) writeText(withoutTokens(text.value, [chip]), token.start);
  announceComposer(LAUNCHER_DRAFT, t("assistant.context.removed", { label: chip.label }));
  input.value?.focus();
}

// Home has no chat to dispatch through, so a mention's page is worked out here as the chat's tray does.
function openTargetOf(chip: ContextChip): { label: I18nText; target: RouteTarget } | null {
  if (chip.kind === "alert" && chip.ref?.route)
    return { label: t("assistant.link.openUnnamed.alert"), target: chip.ref.route };
  const query = chipOpenQuery(chip, org.value);
  if (query) {
    const explorer = explorerOf(query);
    const page = explorerLabel(explorer, t);
    const target = explorerTarget(query, explorer, "");
    return { label: t("assistant.context.openSource", { page }), target };
  }
  const id = chip.ref?.type === "dashboard" ? chip.ref.id : undefined;
  const folder = chip.ref?.folder;
  const route = id
    ? approvalTargetRoute(org.value, { type: "dashboard", id, name: String(chip.label), folder })
    : null;
  return route ? { label: t("assistant.link.openUnnamed.dashboard"), target: route } : null;
}

// Home has no chat to open it beside, so it opens in a new tab and the typed line stays.
function openChip(chip: ContextChip): void {
  const target = openTargetOf(chip)?.target;
  if (target) openTabWithoutOpener(router.resolve(target).href);
}

function mentionKey(event: KeyboardEvent): boolean {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    mention.value?.move(event.key === "ArrowDown" ? 1 : -1);
    return true;
  }
  if (event.key === "Enter" || event.key === "Tab") {
    const option = mention.value?.current();
    // An unmatched `@query` stays as text and is never sent; words after it with nothing listed are a sentence.
    if (!option) {
      if (event.key === "Enter" && /\s/.test(mentionQuery.value)) {
        endMention();
        return false;
      }
      if (event.key === "Enter") event.preventDefault();
      return event.key === "Enter";
    }
    event.preventDefault();
    if (option.action) mention.value?.choose(option);
    else pickMention(option);
    return true;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    endMention();
    return true;
  }
  return false;
}

function onMicPress(event: MouseEvent): void {
  voice.press("mic");
  if (event.detail > 0) input.value?.focus({ preventScroll: true });
}

function onPlus(action: ComposerPlusAction): void {
  if (action === "attach") file.value?.open();
  else if (action === "context") startMention();
}

// Add to context types the `@` at the caret, so it opens the same menu typing does.
function startMention(): void {
  const typed = input.value?.textarea?.selectionStart ?? text.value.length;
  // Inside a token, the `@` goes after it, so the token stays whole.
  const at = tokenAround(text.value, typed, mentionChips.value)?.end ?? typed;
  const before = text.value.slice(0, at);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const caret = at + lead.length + 1;
  writeText(`${before}${lead}@${text.value.slice(at)}`, caret);
  void nextTick(() => {
    input.value?.focus();
    input.value?.textarea?.setSelectionRange(caret, caret);
    detectMention();
  });
}

function onPicked(value: FileValue): void {
  const files = Array.isArray(value) ? value : value ? [value] : [];
  void attachImageFiles(files, {
    t,
    add: (image) => {
      if (images.value.length >= MAX_IMAGES) return { ok: false, cap: "images" };
      images.value = [...images.value, { ...image, id: getUUIDv7() }];
      return { ok: true };
    },
    refuse,
  }).then(() => input.value?.focus());
}

// Home has no chat strip to hold the composer's refusal line, so the same line shows as a toast.
function refuse(cap: ImageCap, line: I18nText): void {
  trackAssistant("ai_composer_cap_hit", { cap });
  toast({ variant: "warning", message: line });
}

function refuseSize(picked: File): void {
  refuse("size", imageTooBigLine(t, picked));
}

// The hidden field refuses by type or size before onPicked runs; say why with the launcher's own lines.
function onRejected(rejections: FileRejection[]): void {
  const tooBig = rejections.filter(({ file }) => file.size > MAX_IMAGE_SIZE_BYTES);
  tooBig.forEach(({ file }) => refuseSize(file));
  if (tooBig.length < rejections.length) refuse("type", t("assistant.context.imageType"));
}

function focusField(clear: boolean): void {
  if (clear) text.value = "";
  input.value?.focus();
}

// `/` on Home lands here while the field can take a question; nothing listens while it is hidden or gated.
const askListening = computed(() => shown.value && state.value === "ready");
let stopFocusListener: (() => void) | null = null;
watch(
  askListening,
  (listening) => {
    stopFocusListener?.();
    stopFocusListener = listening ? onOverviewFocusRequest(() => focusField(false)) : null;
  },
  { immediate: true },
);
onBeforeUnmount(() => stopFocusListener?.());

// Back to Home with `focus=ask` clears and focuses the field once, then drops the key.
watch(
  () => route.query.focus === "ask" && shown.value && state.value === "ready",
  async (focusNow) => {
    if (!focusNow) return;
    await nextTick();
    focusField(true);
    const query = { ...route.query };
    delete query.focus;
    void router.replace({ query }).catch(() => undefined);
  },
  { immediate: true },
);

// Arriving with `agent=<id>` (the Reliability investigate menu item) picks that agent once it can answer, then drops the key.
watch(
  () => {
    const wanted = agentIdOf(route.query.agent);
    return wanted && capability.value.agents?.some((row) => row.id === wanted && row.available)
      ? wanted
      : null;
  },
  (wanted) => {
    if (!wanted) return;
    if (!props.fixedAgent) agent.value = wanted;
    const query = { ...route.query };
    delete query.agent;
    void router.replace({ query }).catch(() => undefined);
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (voice.mine.value) voice.stop("other");
});

function onKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return;
  if (mentionAt.value !== null && mentionKey(event)) return;
  const box = input.value?.textarea;
  if (box && selectTokenToDelete(event, box, mentionChips.value)) return;
  // Shift+Enter is a new line, as in every composer; Alt+Enter asks in a floating window.
  if (event.key === "Enter" && event.altKey && !event.shiftKey) {
    event.preventDefault();
    askInWindow();
  } else if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    ask();
  } else if (event.key === "Escape") {
    // Escape stops dictation first, keeping its words; it never clears what was typed (X-20).
    if (voice.mine.value) voice.stop("escape");
    else (event.target as HTMLElement | null)?.blur();
  }
}

// The draft the box hands on, cleared here; null when there is nothing to ask or the box may not ask.
function takeDraft(): {
  line: string;
  chips: ContextChip[];
  attached: ImageAttachment[];
  picked: AgentId | null;
} | null {
  if (!fieldReady.value) return null;
  if (heldReason.value) {
    announceComposer(LAUNCHER_DRAFT, heldReason.value);
    return null;
  }
  if (props.fixedAgent && !fixedAvailable.value) return null;
  if (voice.mine.value) voice.stop("send");
  // Enter reaches here past a held Ask, so a draft over the server's limit stays, with the reason said.
  const tooLong = text.value.length > MAX_PROMPT_CHARS && lengthNotice.value;
  if (tooLong) {
    announceComposer(LAUNCHER_DRAFT, tooLong.sentence);
    return null;
  }
  const line = text.value.trim();
  // The line loses its leading blanks, so each token moves back by as many.
  const lead = text.value.length - text.value.trimStart().length;
  const attached = images.value;
  // Home's box is the assistant there, so an empty ask only says why instead of leaving the page.
  if (!line && attached.length === 0) {
    announceComposer(LAUNCHER_DRAFT, t("assistant.welcome.launcher.askEmpty"));
    return null;
  }
  const chips = mentionChips.value.map((chip) =>
    chip.tokenAt === undefined ? chip : { ...chip, tokenAt: chip.tokenAt - lead },
  );
  const picked = props.fixedAgent ?? agent.value;
  text.value = "";
  mentionChips.value = [];
  images.value = [];
  agent.value = null;
  return { line, chips, attached, picked };
}

// A chat asked into a floating window answers there, and Home stays on its Ask box.
function askInWindow(): void {
  if (!windowAskShown.value) return ask();
  const draft = takeDraft();
  if (!draft) return;
  const sid = assistant.createSession({
    origin: { entryKind: "home_launcher", objectKind: "none", container: "window" },
    detached: true,
  });
  if (draft.picked) assistant.pickAgent(sid, draft.picked, "picker");
  assistant.stage(sid, { chips: draft.chips, text: draft.line, mode: "replace" });
  for (const image of draft.attached) assistant.addImage(sid, image);
  // A window that cannot open after all (cap or room) sends the same draft to the full page instead.
  if (!assistant.floatChat(sid, { focus: "none" }).ok) return askFull(draft);
  void assistant.send(sid);
}

// The launcher is a door, not a composer: the line goes to `/assistant` and nothing stays here (`70` §5 note 6).
function ask(): void {
  const draft = takeDraft();
  if (draft) askFull(draft);
}

function askFull(draft: NonNullable<ReturnType<typeof takeDraft>>): void {
  const { line, chips, attached, picked } = draft;
  void openAssistant({
    entryKind: "home_launcher",
    entryVerb: "ask",
    objectKind: "none",
    intent: "send",
    thread: "new",
    // A chat started here stays here, even while the sidebar shows another one.
    container: "full",
    ...(picked && { agent: picked }),
    payload: {
      text: line,
      chips,
      ...(attached.length > 0 && { images: attached }),
    },
  });
}

defineExpose({
  /** The agent picked in the pill, so the cards under the box can follow it. */
  agent,
  /** Focus on arrival; skipped when the field is gated or the user is elsewhere. */
  focusAsk: () => focusWhenReady(() => input.value?.textarea),
  /** Puts an example prompt in the field, with the agent it is for when that one can answer, and focuses it. */
  fill: (prompt: string, forAgent?: AgentId, chips: ContextChip[] = []) => {
    text.value = prompt;
    // A chip with the same id is replaced, so a second fill carries its latest content.
    const ids = new Set(chips.map((chip) => chip.id));
    if (chips.length)
      mentionChips.value = [...mentionChips.value.filter((held) => !ids.has(held.id)), ...chips];
    const usable = capability.value.agents?.some((row) => row.id === forAgent && row.available);
    if (forAgent && usable && !props.fixedAgent) agent.value = forAgent;
    void nextTick(() => input.value?.textarea?.focus());
  },
  /** Asks a starter prompt at once, as if typed and sent; a typed draft wins and keeps focus. */
  send: (prompt: string) => {
    if (text.value.trim() || images.value.length) return void input.value?.textarea?.focus();
    text.value = prompt;
    ask();
  },
});
</script>
