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
    v-if="message.role === 'user'"
    class="group/message flex min-w-0 flex-col items-end gap-1"
    data-test="assistant-message-user"
    data-scroll-anchor
  >
    <p
      v-if="userText"
      :id="userTextId"
      ref="userBubble"
      :class="[
        'bg-assistant-user-bg text-text-body rounded-surface max-w-[80%] min-w-0 px-3.5 py-2 text-sm break-words whitespace-pre-wrap',
        inlineIds.size > 0 ? 'leading-6.5' : '',
        !userOpen && 'line-clamp-12',
      ]"
      data-test="assistant-message-text"
    >
      <AssistantMentionText :text="userText" :chips="message.chips ?? []" />
    </p>
    <OButton
      v-if="userText && (userOpen || userClamped)"
      variant="ghost-primary"
      size="xs"
      :aria-expanded="userOpen ? 'true' : 'false'"
      :aria-controls="userTextId"
      data-test="assistant-message-text-toggle"
      @click="toggleUserText"
    >
      {{ userOpen ? t("assistant.message.showLess") : t("assistant.message.showMore") }}
    </OButton>
    <div v-if="attachments.length" class="flex w-full min-w-0 flex-col gap-1.5">
      <AssistantAttachmentBlock
        v-for="(block, index) in attachments"
        :key="`${turnId}:a${index}`"
        :name="block.name"
        :body="block.body"
        :hidden="block.hidden"
      />
    </div>
    <ul
      v-if="images.length"
      class="flex flex-wrap justify-end gap-1.5"
      data-test="assistant-message-images"
    >
      <li v-for="(image, index) in images" :key="image.id ?? `${image.filename}-${index}`">
        <OPopover :aria-label="image.filename">
          <template #trigger>
            <OButton
              variant="ghost"
              size="icon-md"
              class="p-0! max-md:size-11 pointer-coarse:size-11"
              :aria-label="t('assistant.message.openImage', { name: image.filename })"
              data-test="assistant-message-image"
            >
              <img
                :src="dataUrl(image)"
                :alt="image.filename"
                class="rounded-default size-10 object-cover"
              />
            </OButton>
          </template>
          <img
            :src="dataUrl(image)"
            :alt="image.filename"
            class="rounded-default block max-h-80 max-w-80 p-2"
            data-dd-privacy="mask"
            data-assistant-surface
            data-test="assistant-message-image-preview"
          />
        </OPopover>
      </li>
    </ul>
    <OText
      v-if="userMeta"
      variant="meta"
      wrap
      as="p"
      class="max-w-full min-w-0 text-end break-words"
      data-test="assistant-message-meta"
    >
      {{ userMeta }}
    </OText>
    <OText
      v-if="sentChips.length"
      variant="meta"
      wrap
      as="p"
      class="flex max-w-full min-w-0 items-center justify-end gap-1 break-words"
      data-test="assistant-message-chips"
    >
      <OIcon :name="chipGlyph[sentChips[0].kind]" size="xs" aria-hidden="true" />
      <span class="min-w-0">{{ sentContext }}</span>
    </OText>
    <p
      v-if="message.rerunFor"
      class="text-text-secondary text-end text-xs leading-5"
      data-test="assistant-message-rerun"
    >
      {{ t("assistant.footer.rerunFor", { range: rerunRange }) }}
    </p>
    <p
      v-if="message.editedFrom"
      class="text-text-secondary text-end text-xs leading-5"
      data-test="assistant-message-edited"
    >
      {{ t("assistant.message.editedFrom", { n: message.editedFrom }) }}
    </p>
    <!-- The row keeps its height while hidden, so hovering a message never moves the transcript -->
    <div
      v-if="$slots.actions"
      class="flex min-h-6 items-center justify-end gap-1"
      data-test="assistant-message-user-line"
    >
      <slot name="actions" />
    </div>
  </div>

  <div
    v-else
    class="group/message flex min-w-0 flex-col gap-2"
    data-test="assistant-message-assistant"
    :aria-busy="live ? 'true' : undefined"
    data-scroll-anchor
  >
    <div
      v-if="agent !== DEFAULT_AGENT || $slots.versions"
      class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
      data-test="assistant-message-head"
    >
      <!-- The main assistant's answers need no byline, the bubble shows who asked; another agent names itself -->
      <AssistantAgentIdentity v-if="agent !== DEFAULT_AGENT" size="meta" :agent="agent" />
      <slot name="versions" />
    </div>
    <!-- What the answer checked leads it, so the reader weighs the answer knowing its work -->
    <AssistantQueriesGroup
      v-if="!live"
      :message="message"
      :readonly="readonly"
      :turn="turn"
      :in-pane="inPane"
    />
    <template v-for="item in rendered" :key="item.key">
      <!-- Until the worker renders a block its text is raw Markdown, so a screen reader hears that it is loading instead -->
      <span
        v-if="item.kind === 'markdown' && item.pending"
        class="sr-only"
        data-test="assistant-block-pending"
      >
        {{ t("assistant.message.loadingAnswer") }}
      </span>
      <!-- Inline-size containment keeps a 20k-character line from setting the transcript's width; layout and paint containment keep a filling part's repaint inside its block (Q1) -->
      <div
        v-if="item.kind === 'markdown'"
        class="flex min-w-0 flex-col gap-2 contain-inline-size contain-layout contain-paint [overflow-clip-margin:0.25rem]"
        :aria-busy="item.pending ? 'true' : undefined"
        :aria-hidden="item.pending ? 'true' : undefined"
        :data-block-id="item.key"
        data-test="assistant-block-text"
      >
        <template v-for="part in item.parts" :key="part.key">
          <!-- A long run wraps at the `<wbr>` between text segments -->
          <AssistantMarkdownPart
            v-if="part.kind !== 'code'"
            :part="part"
            :html-class="PROSE_CLASSES.html"
            :text-class="PROSE_CLASSES.plain"
            :lead="item.key === leadKey && part.key === item.parts[0]?.key"
            :live="item.live"
            :org="org"
            :openable="entitiesOpenable"
            :range="turnRange"
          />
          <AssistantMarkdownCode
            v-else-if="fenceBlocks(item.key, part).length"
            :code="part.code"
            :weight="part.code.length"
            :live="item.live"
          >
            <AssistantQueryBlock
              v-for="fence in fenceBlocks(item.key, part)"
              :key="fence.blockId"
              :block="fence"
              :is-last="fence.blockId === lastQueryId"
              :readonly="readonly"
              :permissions="permissions"
              :sid="turn?.sid ?? null"
              :source-step="sourceStepOf(fence)"
              :turn-id="turn?.turnId"
              :openable="turn?.openable ?? true"
            />
          </AssistantMarkdownCode>
          <AssistantMarkdownCode
            v-else
            :code="part.code"
            :weight="part.code.length + (part.highlighted?.length ?? 0)"
            :live="item.live"
          >
            <OCodeBlock
              :code="part.code"
              :lang="String(codeLang(part.lang))"
              :highlight="false"
              padded
              :highlighted-html="part.highlighted"
              :copyable="!part.open"
              :scroll-label="t('assistant.message.codeName', { lang: codeLang(part.lang) })"
              :copy-button-class="TOUCH_TARGET_CLASS"
              contrast="aa"
              :copy-message="t('assistant.evidence.copied')"
              role="group"
              :aria-label="t('assistant.message.codeName', { lang: codeLang(part.lang) })"
              :data-query="part.query ? '' : undefined"
              data-test="assistant-code-block"
            />
          </AssistantMarkdownCode>
        </template>
        <AssistantInlineClaims
          v-if="item.claims.length && !item.live"
          :claims="item.claims"
          :numbers="claimMap"
        />
      </div>
      <AssistantPolicyNotice
        v-else-if="item.kind === 'policy' && item.policy"
        :policy="item.policy"
        :block-id="item.key"
        :readonly="readonly"
        :turn="turn"
      />
      <OText
        v-else-if="item.kind === 'policy'"
        variant="meta"
        as="p"
        class="leading-5"
        data-test="assistant-block-policy"
      >
        {{ item.text }}
      </OText>
      <AssistantAttachmentBlock
        v-else-if="item.kind === 'attachment'"
        :name="item.name"
        :body="item.body"
        :hidden="item.hidden"
      />
      <AssistantQueryBlock
        v-else-if="item.kind === 'query'"
        :block="item.block"
        :is-last="item.block.blockId === lastQueryId"
        :readonly="readonly"
        :permissions="permissions"
        :sid="turn?.sid ?? null"
        :source-step="sourceStepOf(item.block)"
        :turn-id="turn?.turnId"
        :openable="turn?.openable ?? true"
      />
      <AssistantLinkCard
        v-else-if="item.kind === 'link'"
        :link="item.link"
        :source="item.source"
        :block-id="item.key"
        :sid="turn?.sid ?? null"
        :readonly="readonly"
        :copy-text="item.copyText"
        :openable="turn?.openable ?? true"
        :redacted="item.redacted"
      />
      <component
        :is="item.component"
        v-else-if="item.kind === 'registered'"
        :block="item.block"
        :block-id="item.key"
        :message="message"
        :readonly="readonly"
        :density="density"
        :turn="turn"
      />
    </template>
    <AssistantChartCard
      v-if="answerChart"
      :chart="answerChart.chart"
      :query="answerChart.query"
      :sid="turn?.sid ?? null"
      :turn-id="turn?.turnId"
      :readonly="readonly"
    />
    <AssistantSources
      v-if="!live && sources.length"
      v-model:open="sourcesOpen"
      :sources="sources"
      :readonly="readonly"
      :turn="turn"
    />
    <OText
      v-if="liveNarration"
      variant="meta"
      as="div"
      class="min-w-0"
      data-test="assistant-message-narration"
    >
      <OTruncatedText as="p" :tooltip="false">{{ liveNarration }}</OTruncatedText>
    </OText>
    <slot name="after" />
    <AssistantAnswerEnd v-if="!live" :message="message" :readonly="readonly" :turn="turn">
      <div
        :class="[
          'flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 empty:hidden',
          $slots.actions &&
            'md:pointer-fine:[&>[data-test=assistant-msg-actions]:first-child]:-ms-1.5',
        ]"
        data-test="assistant-answer-line"
      >
        <!-- The facts lead and the hover actions follow, so revealing them never moves the facts -->
        <AssistantAnswerMeta
          v-if="!hasFindings"
          :message="message"
          :turn="turn"
          :readonly="readonly"
        />
        <component
          :is="footerRenderer"
          v-if="footerRenderer && turn"
          :block="FOOTER_BLOCK"
          :block-id="`${turnId}:footer`"
          :message="message"
          :readonly="readonly"
          :density="density"
          :turn="turn"
        />
        <time
          v-if="endedAt"
          :datetime="endedAt.iso"
          class="text-text-secondary text-xs leading-5 tabular-nums"
          data-test="assistant-answer-time"
        >
          {{ endedAt.short }}
          <OTooltip :content="endedAt.full" />
        </time>
        <slot name="actions" />
        <AssistantTurnCredits
          v-if="turn"
          :message="message"
          :readonly="readonly"
          :turn="turn"
          :separated="!!$slots.actions"
        />
      </div>
    </AssistantAnswerEnd>
    <OText
      v-if="!live && unavailableClaims"
      as="p"
      variant="meta"
      data-test="assistant-citations-unavailable"
    >
      {{ t("assistant.evidence.noAccessPlain", { n: unavailableClaims }, unavailableClaims) }}
    </OText>
  </div>
</template>

<script lang="ts">
import { markRaw, shallowReactive, type Component } from "vue";

import AssistantApprovalResult from "@/components/ai-assistant/approvals/AssistantApprovalResult.vue";
import AssistantPlanBlock from "@/components/ai-assistant/approvals/AssistantPlanBlock.vue";
import AssistantPolicyNotice from "@/components/ai-assistant/approvals/AssistantPolicyNotice.vue";
import AssistantConsentNote from "@/components/ai-assistant/credits/AssistantConsentNote.vue";
import AssistantFindings from "@/components/ai-assistant/evidence/AssistantFindings.vue";
import AssistantTurnFooter from "@/components/ai-assistant/evidence/AssistantTurnFooter.vue";
import type { AgentId, AssistantTurnView, PolicyBlockData } from "@/composables/assistant/pure";
import type { BlockKind } from "@/services/assistantAnalytics";
import type { ChatMessage, ContentBlock } from "@/ts/interfaces/chat";

export interface AssistantMessageProps {
  message: ChatMessage;
  turnId: string;
  /** The turn is still running: no footer or actions, the last text block streams (`30` §2.2). */
  live?: boolean;
  readonly?: boolean;
  density?: "compact" | "roomy";
  /** The answer's turn: its session, prompt and outcome, for the evidence blocks. */
  turn?: AssistantTurnView | null;
  /** The agent that answered this turn; a chat or server without agents reads as the default one. */
  agent?: AgentId;
}

// A decision's record replaces its card in place; the pending card itself renders in the container.
const BUILT_IN_RENDERERS: [string, Component][] = [
  ["findings", AssistantFindings],
  ["footer", AssistantTurnFooter],
  ["approval", AssistantApprovalResult],
  ["approval_result", AssistantApprovalResult],
  ["plan", AssistantPlanBlock],
  ["policy", AssistantPolicyNotice],
  ["consent_note", AssistantConsentNote],
  ["steer", AssistantSteerNote],
];

const FOOTER_BLOCK: ContentBlock = { type: "footer" };

/** One renderer per block kind; the evidence kinds are built in and the approvals register their own. */
const renderers = shallowReactive(
  new Map<ContentBlock["type"] | string, Component>(
    BUILT_IN_RENDERERS.map(([kind, component]) => [kind, markRaw(component)]),
  ),
);

// The kinds `ai_block_invalid` can name; a legacy kind with no renderer (tool_call, navigation, status) is not invalid.
const COUNTED_KINDS: ReadonlySet<string> = new Set<BlockKind>([
  "approval",
  "approval_result",
  "plan",
  "findings",
  "query",
  "link",
  "policy",
  "attachment",
]);

const LANGUAGE_NAMES: Record<string, string> = {
  sql: "SQL",
  promql: "PromQL",
  vrl: "VRL",
  json: "JSON",
  yaml: "YAML",
  bash: "Bash",
  sh: "Shell",
  python: "Python",
  javascript: "JavaScript",
  typescript: "TypeScript",
};

const POLICY_CODES: ReadonlySet<string> = new Set(["permission_denied_tool", "data_level_blocked"]);

const QUOTED = /('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|`[^`]*`)/;
const SQL_KEYWORDS: ReadonlySet<string> = new Set(
  "select from where and or not in is null like as by group order limit having asc desc distinct on join left right inner outer union all case when then else end between offset".split(
    " ",
  ),
);

const CUT_KINDS: ReadonlySet<string> = new Set(["stopped", "failed", "cancelledElsewhere"]);

// A block counts once per page load, so a re-render never repeats the event.
const reported = new Set<string>();

// The server cuts a ```findings fence out of the prose but leaves the label the model wrote above it.
const FINDINGS_LABEL = /[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*|__)?Findings:?(?:\*\*|__)?:?\s*$/i;

/** Lets a later package render its block kind; replaces an earlier registration of the same kind. */
export function registerBlockRenderer(
  kind: ContentBlock["type"] | string,
  component: Component,
): void {
  renderers.set(kind, markRaw(component));
}

/** Lets a spec start from the built-in kinds only; never called by app code. */
export function resetBlockRenderersForTests(): void {
  renderers.clear();
  for (const [kind, component] of BUILT_IN_RENDERERS) renderers.set(kind, markRaw(component));
  reported.clear();
}
</script>

<script setup lang="ts">
import { computed, inject, nextTick, provide, ref, useId } from "vue";
import { useRouter } from "vue-router";

import AssistantAgentIdentity from "@/components/ai-assistant/agents/AssistantAgentIdentity.vue";
import { chipGlyph } from "@/components/ai-assistant/common/glyphs";
import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import AssistantMentionText from "@/components/ai-assistant/context/AssistantMentionText.vue";
import { inlineMentionIds } from "@/components/ai-assistant/context/mentionTokens";
import AssistantAnswerEnd from "@/components/ai-assistant/evidence/AssistantAnswerEnd.vue";
import AssistantAnswerMeta from "@/components/ai-assistant/evidence/AssistantAnswerMeta.vue";
import AssistantChartCard from "@/components/ai-assistant/evidence/AssistantChartCard.vue";
import { chartOf } from "@/components/ai-assistant/evidence/chartSeries";
import AssistantInlineClaims from "@/components/ai-assistant/evidence/AssistantInlineClaims.vue";
import AssistantLinkCard from "@/components/ai-assistant/evidence/AssistantLinkCard.vue";
import AssistantQueriesGroup from "@/components/ai-assistant/evidence/AssistantQueriesGroup.vue";
import AssistantQueryBlock, {
  type QueryBlock,
} from "@/components/ai-assistant/evidence/AssistantQueryBlock.vue";
import AssistantSources from "@/components/ai-assistant/evidence/AssistantSources.vue";
import AssistantTurnCredits from "@/components/ai-assistant/evidence/AssistantTurnCredits.vue";
import {
  claimNumbersKey,
  claimSourcesKey,
  openSourcesKey,
  sourceTitle,
  type ClaimSource,
} from "@/components/ai-assistant/evidence/evidenceText";
import {
  DEFAULT_AGENT,
  agentName,
  assistantEvidenceHostKey,
  assistantWalkthroughKey,
  claimNumbers,
  fenceQuery,
  footerOf,
  rebuildMarkdownTarget,
  buildNavigationRoute,
  navigationObjectKey,
  parseAttachmentBlocks,
  promptRange,
  windowsOf,
  stepsOf,
  toolLinksOf,
  type LinkTarget,
  type QueryBlockData,
} from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useIsTruncated } from "@/lib/overlay/Tooltip/useIsTruncated";
import { trackAssistant } from "@/services/assistantAnalytics";
import type { ImageAttachment } from "@/ts/interfaces/chat";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { sqlStatements } from "@/utils/assistant/explorerRoutes";
import { formatElapsed, formatOrgRange, formatOrgTime } from "@/utils/formatters";

import { decisionsAfterProposal } from "@/components/ai-assistant/approvals/approvalText";
import { approvalOpenKeys } from "@/components/ai-assistant/approvals/approvalOpens";
import { assistantApprovalsHostKey } from "@/components/ai-assistant/approvals/approvals.types";
import { narrationLine, narrationOf } from "@/composables/assistant/pure";

import AssistantAttachmentBlock from "./AssistantAttachmentBlock.vue";
import AssistantSteerNote from "./AssistantSteerNote.vue";
import { PROSE_CLASSES } from "./markdownCore";
import { splitFollowUps } from "./followUpsText";
import {
  AssistantMarkdownCode,
  AssistantMarkdownPart,
  useRenderedMarkdown,
  type MarkdownPart,
} from "./markdown";
import { steersAtParagraphEnd } from "./transcriptTurns";

type Rendered =
  | {
      kind: "markdown";
      key: string;
      parts: MarkdownPart[];
      live: boolean;
      claims: string[];
      pending: boolean;
    }
  | { kind: "policy"; key: string; text: I18nText; policy: PolicyBlockData | null }
  | { kind: "attachment"; key: string; name: string; body: string; hidden?: boolean }
  | { kind: "query"; key: string; block: QueryBlock }
  | {
      kind: "link";
      key: string;
      link: LinkTarget | null;
      source: "navigation" | "tool" | "markdown";
      copyText: string | null;
      redacted?: boolean;
      /** The `type:id` the link opens, read from its action. */
      object?: string;
    }
  | { kind: "registered"; key: string; component: Component; block: ContentBlock };
type LinkItem = Extract<Rendered, { kind: "link" }>;
type LinkSeen = Map<string, LinkItem>;

const props = withDefaults(defineProps<AssistantMessageProps>(), {
  live: false,
  readonly: false,
  density: "compact",
  turn: null,
  agent: "o2-ai",
});

const { t } = useI18nTyped();
const router = useRouter();

const evidence = props.readonly ? null : inject(assistantEvidenceHostKey, null);
const approvals = props.readonly ? null : inject(assistantApprovalsHostKey, null);
// The full page lists the steps in its walkthrough pane; side and floating keep the line (D5).
const inPane = !props.readonly && !!inject(assistantWalkthroughKey, null);

const renderMarkdown = useRenderedMarkdown();

// A record from before typed blocks keeps its answer only in `content`.
const blocks = computed<ContentBlock[]>(() => {
  const { role, content, contentBlocks } = props.message;
  if (contentBlocks?.length || role !== "assistant" || !content) return contentBlocks ?? [];
  return [{ type: "text", text: String(content) }];
});

// Follow-ups the model typed into its prose leave the text; the transcript shows them as chips.
const unfencedBlocks = computed<ContentBlock[]>(() => {
  const last = blocks.value.findLastIndex((block) => block.type === "text");
  const text = blocks.value[last]?.text;
  if (!text) return blocks.value;
  const split = splitFollowUps(text);
  if (!split.items.length) return blocks.value;
  return blocks.value.map((block, i) => (i === last ? { ...block, text: split.text } : block));
});

const baseBlocks = computed<ContentBlock[]>(() =>
  unfencedBlocks.value.some((block) => block.type === "findings")
    ? unfencedBlocks.value.map((block) =>
        block.type === "text" && block.text
          ? { ...block, text: withoutFindingsLabel(block.text) }
          : block,
      )
    : unfencedBlocks.value,
);

// Text that leads into a step narrates the work, so it lives in the steps trail, not the answer.
const narration = computed(() => narrationOf(baseBlocks.value));
const liveNarration = computed(() => {
  const latest = props.live ? narration.value.latest : null;
  return latest ? raw(narrationLine(latest)) : null;
});

// The decision follows the "I proposed …" text it answers; the model's words stay as written.
const placed = computed(() => steersAtParagraphEnd(decisionsAfterProposal(narration.value.body)));
const shownBlocks = computed<ContentBlock[]>(() => placed.value.blocks);

// A record from before the v2 composer has its blocks in the text; a v2 message keeps typed text and chips apart.
const legacyUser = computed(() =>
  props.message.role === "user" && props.message.sentAt === undefined
    ? parseAttachmentBlocks(String(props.message.content ?? ""))
    : null,
);

const userText = computed(() => legacyUser.value?.text ?? String(props.message.content ?? ""));

const userBubble = ref<HTMLElement | null>(null);
const userTextId = useId();
const userOpen = ref(false);
// The cut depends on the transcript's width, so it is measured, not guessed from the text.
const { isTruncated: userClamped } = useIsTruncated(userBubble, { clamp: true });

function toggleUserText(): void {
  userOpen.value = !userOpen.value;
  // Folding a message read far down would leave the reader below it.
  if (!userOpen.value)
    void nextTick(() => userBubble.value?.scrollIntoView?.({ block: "nearest" }));
}

const attachments = computed<{ name: string; body: string; hidden?: boolean }[]>(() => [
  ...blocks.value
    .filter((block) => block.type === "attachment" && block.attachment)
    .map((block) => block.attachment!),
  ...(legacyUser.value?.blocks ?? []).map((block) => ({ name: block.name, body: block.body })),
]);

const inlineIds = computed(() => inlineMentionIds(userText.value, props.message.chips ?? []));
// The page's own context is the default, so only what the reader added and the text does not show is worth a line.
const sentChips = computed(() =>
  (props.message.chips ?? []).filter(
    (chip) => chip.kind !== "time" && chip.provenance !== "page" && !inlineIds.value.has(chip.id),
  ),
);
const sentContext = computed(() => raw(sentChips.value.map((chip) => chip.label).join(" · ")));
const images = computed<ImageAttachment[]>(() => props.message.images ?? []);

const userMeta = computed<I18nText | null>(() => {
  const who = props.message.author ? raw(props.message.author) : null;
  const { handoffFrom, agentId } = props.message;
  if (!handoffFrom || !agentId) return who;
  const agent = agentName(agentId, t);
  return who
    ? t("assistant.message.metaHandoff", { meta: who, agent })
    : t("assistant.message.toAgent", { agent });
});

const rerunRange = computed(() => {
  const window = props.message.rerunFor;
  return window ? raw(formatOrgRange(window.from, window.to)) : raw("");
});

// No answer stores its own end: the prompt's send time plus the run's duration, else the outcome's
// stamp, else the send time alone (a reloaded turn keeps no duration).
const endedAt = computed<{ iso: string; short: I18nText; full: I18nText } | null>(() => {
  if (props.live || props.message.role !== "assistant") return null;
  const sentAt = props.turn?.prompt?.sentAt;
  const durationMs = footerOf(props.message)?.durationMs;
  const outcomeAt = blocks.value.findLast(
    (block) => block.outcome?.kind !== "restored" && typeof block.outcome?.at === "number",
  )?.outcome?.at;
  const at =
    sentAt !== undefined && durationMs !== undefined ? sentAt + durationMs : (outcomeAt ?? sentAt);
  if (at === undefined) return null;
  const full = raw(formatOrgTime(at, { absolute: true }));
  return {
    iso: new Date(at).toISOString(),
    short: raw(formatOrgTime(at)),
    full:
      durationMs === undefined
        ? full
        : t("assistant.turn.withElapsed", {
            status: full,
            elapsed: raw(formatElapsed(durationMs)),
          }),
  };
});

// A stopped or failed answer can end mid-link; its last text is repaired like a streaming one.
const cutShort = computed(
  () =>
    props.turn?.outcome === "stopped" ||
    props.turn?.outcome === "failed" ||
    (props.message.contentBlocks ?? []).some(
      (block) =>
        block.type === "error" ||
        (block.type === "status" && block.turnStatus === "stopped") ||
        (block.type === "turn_outcome" && CUT_KINDS.has(block.outcome?.kind ?? "")),
    ),
);

const lastTextIndex = computed(() => {
  for (let i = blocks.value.length - 1; i >= 0; i--) if (blocks.value[i].type === "text") return i;
  return -1;
});

const org = computed(() => props.turn?.org ?? "");
// An entity link follows the link cards' gates: a chat of another org would open its targets in this one.
const entitiesOpenable = computed(() => {
  const current = evidence?.currentOrg();
  return (props.turn?.openable ?? true) && !(current && org.value && current !== org.value);
});
const steps = computed(() =>
  props.message.role === "assistant" ? stepsOf(props.message, org.value) : [],
);
// A reloaded turn has no series (the server keeps none), so its last PromQL step offers Open in Metrics instead.
const answerChart = computed(() => {
  if (props.message.role !== "assistant" || props.live) return null;
  const found = chartOf(props.message);
  if (found) {
    const callId = found.step?.call_id;
    const step = callId ? steps.value.find((candidate) => candidate.callId === callId) : null;
    return { chart: found.chart, query: step?.query ?? null };
  }
  const promql = steps.value.findLast(
    (step) => step.kind === "promql" && step.state === "done" && !!step.query,
  );
  return promql?.query ? { chart: null, query: promql.query } : null;
});
const pageRange = computed(() => promptRange(props.turn?.prompt, props.turn?.askedWindow));
// What the answer names without a window of its own opens on the window the turn evaluated, else the one it asked about.
const turnRange = computed(() => {
  const newest = windowsOf(steps.value).at(-1);
  return newest ? { from: newest.from, to: newest.to } : pageRange.value;
});
// Viewers lose the drafts; an unknown permission still shows them.
const permissions = computed(() => {
  const canWrite = evidence?.capability().canWrite;
  return canWrite === "no" ? { dashboardCreate: false, alertCreate: false } : {};
});

// Blocks in reducer order, each keyed by its id so a completed one is never re-parsed (EB-01 AC 4).
const rendered = computed<Rendered[]>(() => {
  const out: Rendered[] = [];
  const links: LinkSeen = new Map();
  // The conclusion leads the answer wherever its frame landed among the text.
  const shown = shownBlocks.value;
  // Keys follow each block's reducer position, so a moved record keeps its node and no text is parsed again.
  const keyOf = (block: ContentBlock, at: number) => {
    const own = baseBlocks.value.indexOf(placed.value.keyOf.get(block) ?? block);
    return own >= 0 ? own : at;
  };
  const findingsIndex = shown.findIndex((block) => block.type === "findings");
  if (findingsIndex >= 0)
    out.push(
      ...renderBlock(shown[findingsIndex], keyOf(shown[findingsIndex], findingsIndex), links),
    );
  shown.forEach((block, index) => {
    if (index !== findingsIndex) out.push(...renderBlock(block, keyOf(block, index), links));
  });
  toolLinksOf(props.message).forEach((action, index) => {
    const link = buildNavigationRoute(action, org.value);
    const object = navigationObjectKey(action);
    pushLink(out, links, {
      kind: "link",
      key: `${props.turnId}:tool${index}`,
      link,
      source: "tool",
      copyText: null,
      ...(object && { object }),
    });
  });
  return withoutApprovedLinks(withoutCardedLinks(withoutRepeatedQueries(out)));
});

// The server's query frame repeats the fence the answer already shows; one query is one card, in the prose when it is there.
function withoutRepeatedQueries(items: Rendered[]): Rendered[] {
  const shown = new Set<string>();
  for (const item of items)
    if (item.kind === "markdown")
      for (const part of item.parts) {
        const blocks = fenceBlocks(item.key, part);
        for (const fence of blocks) shown.add(queryKey(fence.query.text));
        // A frame of the whole fence would run every statement at once, past its per-statement cards.
        if (blocks.length && part.kind === "code") shown.add(queryKey(part.code));
      }
  return items.filter((item) => {
    if (item.kind !== "query") return true;
    const key = queryKey(item.block.query.text);
    if (shown.has(key)) return false;
    shown.add(key);
    return true;
  });
}

// The approval result's Open sits in the approval's turn and the link in the turn it resumed, so both read the chat.
const approvedKeys = computed(() => {
  const sid = props.turn?.sid;
  const session = approvals && sid ? evidence?.session(sid) : null;
  return session ? approvalOpenKeys(session, router) : "";
});
const approvedOpens = computed(() => new Set(approvedKeys.value.split("\n").filter(Boolean)));

// A link to an object, or to the list, the approval result already opens would be a second Open for it.
function withoutApprovedLinks(items: Rendered[]): Rendered[] {
  if (!approvedOpens.value.size) return items;
  return items.filter((item) => item.kind !== "link" || !opensApproved(item));
}

function opensApproved(item: LinkItem): boolean {
  const link = item.link;
  if (!link) return false;
  const object =
    item.object ??
    (link.id
      ? navigationObjectKey({ resource_type: link.kind, target: { [`${link.kind}_id`]: link.id } })
      : null);
  if (object) return approvedOpens.value.has(object);
  // Only a link to the whole list repeats Check list; a folder or filter narrows it to another view.
  const narrowed =
    Object.keys(link.route.params ?? {}).length + Object.keys(link.route.query ?? {}).length;
  return !link.id && !narrowed && approvedOpens.value.has(`list:${link.route.name}`);
}

// A navigation link to a query the answer also shows as a card would be a second Open for the same query.
function withoutCardedLinks(items: Rendered[]): Rendered[] {
  const carded = new Set<string>();
  for (const item of items) {
    if (item.kind === "query") carded.add(queryKey(item.block.query.text));
    if (item.kind !== "markdown") continue;
    for (const part of item.parts) {
      const blocks = fenceBlocks(item.key, part);
      for (const fence of blocks) carded.add(queryKey(fence.query.text));
      // A link to the whole fence would Open every statement at once, past its per-statement cards.
      if (blocks.length && part.kind === "code") carded.add(queryKey(part.code));
    }
  }
  if (!carded.size) return items;
  return items.filter(
    (item) =>
      item.kind !== "link" ||
      item.source !== "navigation" ||
      !item.copyText ||
      !carded.has(queryKey(item.copyText)),
  );
}

// Literals, quoted names and non-keyword words keep their case: `level='ERROR'` and `'error'` are two queries.
function queryKey(text: string): string {
  return text
    .trim()
    .replace(/;\s*$/, "")
    .split(QUOTED)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\s+/g, " ")
            .replace(/[a-z_]+/gi, (word) =>
              SQL_KEYWORDS.has(word.toLowerCase()) ? word.toLowerCase() : word,
            ),
    )
    .join("");
}

function renderBlock(block: ContentBlock, index: number, links: LinkSeen): Rendered[] {
  const key = `${props.turnId}:${index}`;
  if (block.type === "follow_ups") return [];
  if (block.type === "footer" || block.type === "tool_call") {
    return block.type === "tool_call" && POLICY_CODES.has(block.errorType ?? "")
      ? [{ kind: "policy", key, text: policyText(block), policy: deniedPolicy(block) }]
      : [];
  }
  if (block.type === "query" && block.query)
    return [{ kind: "query", key, block: typedQueryBlock(key, block.query) }];
  if (block.type === "link" && block.link?.redacted)
    return [
      { kind: "link", key, link: null, source: "navigation", copyText: null, redacted: true },
    ];
  if (block.type === "link" && block.link) {
    const action = {
      resource_type: block.link.resourceType,
      action: block.link.action,
      target: block.link.target,
    };
    const link = buildNavigationRoute(action, org.value);
    const object = navigationObjectKey(action);
    const query = block.link.target.query;
    const out: Rendered[] = [];
    pushLink(out, links, {
      kind: "link",
      key,
      link,
      source: "navigation",
      copyText: typeof query === "string" ? query : null,
      ...(object && { object }),
    });
    return out;
  }
  const custom = renderers.get(block.type);
  if (custom) return [{ kind: "registered", key, component: custom, block }];
  if (block.type === "text") {
    if (!block.text?.trim()) return [];
    const open = props.live && index === lastTextIndex.value;
    const cut = !props.live && index === lastTextIndex.value && cutShort.value;
    const result = renderMarkdown(key, block.text, open ? "open" : cut ? "cut" : "closed");
    const out: Rendered[] = [
      {
        kind: "markdown",
        key,
        parts: result.parts,
        live: open,
        claims: result.claims,
        pending: !!result.pending,
      },
    ];
    // Links in the answer become cards only for allowlisted routes, after the text that names them.
    if (!open)
      result.links.forEach((href, n) => {
        const link = markdownTarget(href);
        if (link)
          pushLink(out, links, {
            kind: "link",
            key: `${key}:link${n}`,
            link,
            source: "markdown",
            copyText: null,
          });
      });
    return out;
  }
  if (block.type === "attachment" && block.attachment)
    return [{ kind: "attachment", key, ...block.attachment }];
  if (COUNTED_KINDS.has(block.type) && !reported.has(key)) {
    reported.add(key);
    trackAssistant("ai_block_invalid", { block_kind: block.type as BlockKind });
  }
  return [];
}

// Only a line that is nothing but the label, and only as the last line of its text block.
function withoutFindingsLabel(text: string): string {
  const match = FINDINGS_LABEL.exec(text);
  if (!match) return text;
  const before = text.slice(0, match.index);
  return before === "" || before.endsWith("\n") ? before : text;
}

// One card per destination, whatever proposed it; a later proposal that knows the name lends it.
function pushLink(out: Rendered[], seen: LinkSeen, item: LinkItem): void {
  const route = item.link?.route;
  const id = route
    ? `${item.link?.kind}:${route.name}:${JSON.stringify(route.params ?? {})}:${JSON.stringify({ ...route.query, t: undefined, org_identifier: undefined })}`
    : `unsupported:${item.key}`;
  const first = seen.get(id);
  if (first) {
    if (first.link && !first.link.name && item.link?.name)
      first.link = { ...first.link, name: item.link.name };
    return;
  }
  seen.set(id, item);
  out.push(item);
}

function markdownTarget(href: string): LinkTarget | null {
  if (!router) return null;
  const base = (router.options.history.base ?? "").replace(/\/$/, "");
  const path = base && href.startsWith(`${base}/`) ? href.slice(base.length) : href;
  try {
    const resolved = router.resolve(path);
    return resolved.matched.length ? rebuildMarkdownTarget(resolved, org.value) : null;
  } catch {
    return null;
  }
}

const hasFindings = computed(() => blocks.value.some((block) => block.type === "findings"));

// With no findings the first text is the conclusion, unless a tool step follows it: then it narrates the work.
const leadKey = computed(() => {
  if (hasFindings.value) return null;
  const first = rendered.value[0];
  if (first?.kind !== "markdown") return null;
  const base = baseBlocks.value;
  const text = base.findIndex((block) => block.type === "text" && !!block.text?.trim());
  return base.slice(text + 1).some((block) => block.type === "tool_call") ? null : first.key;
});

// Citations number in the order the reader meets them, the findings first as they lead the answer.
const claimMap = computed(() =>
  claimNumbers([
    ...blocks.value.flatMap((block) =>
      (block.findings?.evidence ?? []).flatMap((item) =>
        item.kind === "verified" && item.callId ? [item.callId] : [],
      ),
    ),
    ...rendered.value.flatMap((item) => (item.kind === "markdown" ? item.claims : [])),
  ]),
);

const sourcesId = useId();
// Only a step this view shows can be a source; any other citation keeps a plain number.
const claimSources = computed(() => {
  const out = new Map<string, ClaimSource>();
  for (const [callId, n] of claimMap.value) {
    const step = claimAvailable(callId)
      ? steps.value.find((candidate) => candidate.callId === callId)
      : undefined;
    if (step) out.set(callId, { n, id: `${sourcesId}-${n}`, step, title: sourceTitle(step, t) });
  }
  return out;
});
const sources = computed(() => [...claimSources.value.values()]);

provide(claimNumbersKey, claimMap);
provide(claimSourcesKey, claimSources);
const sourcesOpen = ref(false);
provide(openSourcesKey, async () => {
  sourcesOpen.value = true;
  await nextTick();
});

const lastQueryId = computed(() => {
  let last: string | null = null;
  for (const item of rendered.value) {
    if (item.kind === "query") last = item.block.blockId;
    if (item.kind === "markdown")
      for (const part of item.parts)
        for (const fence of fenceBlocks(item.key, part)) last = fence.blockId;
  }
  return last;
});

const fences = new Map<string, QueryBlock[]>();

// A closed SQL, PromQL or VRL fence is runnable, one block per SQL statement so Run and Open carry one query; an open one streams as code.
function fenceBlocks(key: string, part: MarkdownPart): QueryBlock[] {
  if (part.kind !== "code" || part.open || !part.query || props.message.role !== "assistant")
    return [];
  const blockId = `${key}:${part.key}`;
  const memo = `${blockId}\u0000${part.code.length}\u0000${steps.value.length}\u0000${org.value}`;
  const known = fences.get(memo);
  if (known) return known;
  const texts = part.lang === "sql" ? sqlStatements(part.code) : [part.code];
  const blocks = texts.flatMap((text, n): QueryBlock[] => {
    const fence = fenceQuery(text, part.lang, steps.value, org.value, turnRange.value);
    if (!fence) return [];
    return [
      {
        blockId: n ? `${blockId}:${n}` : blockId,
        query: fence.query,
        rangeSource: fence.rangeSource,
        ...(fence.sourceStep && { sourceCallId: fence.sourceStep.callId }),
      },
    ];
  });
  fences.set(memo, blocks);
  return blocks;
}

// The stored query frame names no window or stream type, so it takes the ones its fence would: the step that ran it, else the turn's.
function typedQueryBlock(blockId: string, typed: QueryBlockData): QueryBlock {
  const own = { ...typed, org: org.value };
  const ranged = !!(own.from && own.to);
  const fence =
    ranged && own.streamType
      ? null
      : fenceQuery(own.text, own.language, steps.value, org.value, turnRange.value);
  const { from, to, streamType } = fence?.query ?? {};
  return {
    blockId,
    query: {
      ...own,
      ...(!ranged && from && to && { from, to }),
      ...(!own.streamType && streamType && { streamType }),
    },
    rangeSource: ranged ? "turn" : (fence?.rangeSource ?? "turn"),
    ...(typed.callId && { sourceCallId: typed.callId }),
  };
}

function sourceStepOf(block: QueryBlock): number | null {
  return steps.value.find((step) => step.callId === block.sourceCallId)?.n ?? null;
}

function claimAvailable(callId: string): boolean {
  return !props.turn?.hiddenByOwner && steps.value.some((step) => step.callId === callId);
}

// A write behind its card is in this answer but lists no step, so citing it is no access gap for an admin to fix.
function heldWithoutStep(callId: string): boolean {
  return (
    !props.turn?.hiddenByOwner &&
    blocks.value.some(
      (block) =>
        block.call_id === callId ||
        block.approval?.callId === callId ||
        block.approval?.id === callId,
    )
  );
}

const unavailableClaims = computed(() => {
  const claims = [
    ...rendered.value.flatMap((item) => (item.kind === "markdown" ? item.claims : [])),
    ...blocks.value.flatMap((block) =>
      (block.findings?.evidence ?? []).flatMap((item) => (item.callId ? [item.callId] : [])),
    ),
  ];
  return new Set(claims.filter((callId) => !claimAvailable(callId) && !heldWithoutStep(callId)))
    .size;
});

const footerRenderer = computed(() =>
  props.message.role === "assistant" ? (renderers.get("footer") ?? null) : null,
);

// A tool the policy blocked is a notice with the server's detail; a data-sharing block keeps its own line.
function deniedPolicy(block: ContentBlock): PolicyBlockData | null {
  if (block.errorType !== "permission_denied_tool") return null;
  const details = block.details ?? {};
  return {
    kind: "denied",
    tool: block.tool ?? "",
    ...(typeof details.detail === "string" && { detail: details.detail }),
    ...(typeof details.policy === "string" && { policy: details.policy }),
  };
}

function policyText(block: ContentBlock): I18nText {
  const tool = raw(block.tool ?? "");
  return block.errorType === "data_level_blocked"
    ? t("assistant.error.data_level_blocked.title")
    : t("assistant.error.permission_denied_tool.title", { tool });
}

function codeLang(lang: string): I18nText {
  return lang === "plaintext" ? t("common.plainText") : raw(LANGUAGE_NAMES[lang] ?? lang);
}

function dataUrl(image: ImageAttachment): string {
  return `data:${image.mimeType};base64,${image.data}`;
}
</script>
