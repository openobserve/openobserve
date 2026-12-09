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
  <div ref="root" class="flex min-w-0 flex-col gap-2">
    <AssistantPlanBlock
      v-if="planned"
      ref="plan"
      v-model:selected="selected"
      :card="card"
      :editable="card.editable"
      :disabled="sending"
      :org="org"
    />
    <section
      role="group"
      :aria-label="groupName"
      :aria-describedby="metaLine ? metaId : undefined"
      :aria-busy="sending ? 'true' : undefined"
      class="border-border-default bg-surface-panel rounded-surface flex min-w-0 flex-col gap-2 border p-3"
      :data-kind="card.kind"
      data-test="assistant-approval-card"
    >
      <!-- The group's name already says it, so the visible label is not read twice -->
      <div class="flex min-w-0 items-center gap-2" data-test="assistant-approval-strip">
        <span
          aria-hidden="true"
          class="text-assistant-signal-attention min-w-0 flex-1 text-xs font-medium"
          data-test="assistant-approval-strip-label"
        >
          {{
            question ? t("assistant.question.needsAnswerLabel") : t("assistant.approval.needsOk")
          }}
        </span>
        <span
          v-if="remainingMs !== null"
          role="timer"
          aria-live="off"
          :aria-label="timerText"
          :class="[
            'inline-flex shrink-0 items-center gap-0.5 text-xs whitespace-nowrap tabular-nums',
            question && !expiringSoon ? 'text-text-secondary' : 'text-assistant-signal-attention',
            expiringSoon && 'font-medium',
          ]"
          :data-expiring="expiringSoon ? '' : undefined"
          data-test="assistant-approval-countdown"
        >
          <!-- A shape, so the last minute never relies on colour and weight alone -->
          <OIcon
            v-if="expiringSoon"
            :name="assistantGlyph.warning"
            size="xs"
            aria-hidden="true"
            data-test="assistant-approval-expiring-icon"
          />{{ timerText }}</span
        >
      </div>
      <h3
        ref="headingEl"
        tabindex="-1"
        class="text-text-heading focus-visible:ring-assistant-focus-ring rounded-default min-w-0 text-sm font-medium break-words outline-none focus-visible:ring-2"
        data-test="assistant-approval-heading"
      >
        <template v-for="(part, i) in headingParts" :key="i"
          ><code
            v-if="part.code"
            class="rounded-default bg-code-bg text-code-text px-1 py-px font-mono text-xs"
            >{{ part.text }}</code
          ><template v-else>{{ part.text }}</template></template
        >
      </h3>
      <OText v-if="card.askedIn === 'other_tab'" variant="meta" as="p">
        {{ t("assistant.approval.askedElsewhere") }}
      </OText>
      <OText
        v-if="metaLine"
        :id="metaId"
        variant="meta"
        as="p"
        class="break-words"
        data-test="assistant-approval-meta"
      >
        {{ metaLine }}
      </OText>
      <OText
        v-if="dashboardFolderLine"
        variant="meta"
        as="p"
        wrap
        data-test="assistant-approval-dashboard-folders"
      >
        {{ dashboardFolderLine }}
      </OText>
      <dl
        v-if="summary"
        class="m-0 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-1"
        data-test="assistant-approval-summary"
      >
        <dt class="text-text-secondary text-xs">{{ t("assistant.approval.summary.what") }}</dt>
        <dd
          class="text-text-body m-0 min-w-0 text-xs break-words"
          data-test="assistant-approval-summary-what"
        >
          {{ summary.what }}
        </dd>
        <template v-if="summary.now">
          <dt class="text-text-secondary text-xs">{{ t("assistant.approval.summary.now") }}</dt>
          <dd
            class="text-text-body m-0 min-w-0 text-xs break-words"
            data-test="assistant-approval-summary-now"
          >
            {{ summary.now }}
          </dd>
        </template>
        <template v-if="impact.length">
          <dt class="text-text-secondary text-xs">{{ t("assistant.approval.summary.after") }}</dt>
          <dd
            :class="[
              'm-0 flex min-w-0 flex-col text-xs break-words',
              card.destructive ? 'text-status-error-text' : 'text-text-body',
            ]"
            data-test="assistant-approval-summary-after"
          >
            <span v-for="(line, index) in impact" :key="index">{{ line }}</span>
          </dd>
        </template>
      </dl>
      <p
        v-if="card.question && !question && !isApprovalChange(card)"
        class="text-text-body text-sm break-words whitespace-pre-wrap"
        data-test="assistant-approval-question"
      >
        {{ card.question }}
      </p>
      <code
        v-if="card.command"
        class="rounded-default bg-surface-subtle text-text-body block p-2 font-mono text-xs break-all whitespace-pre-wrap"
        data-test="assistant-approval-command"
        >{{ card.command }}</code
      >
      <AssistantApprovalDiff
        v-if="diff.length && !replying"
        :rows="diff"
        data-test="assistant-approval-diff"
      />
      <OText
        v-if="gateLine"
        variant="body"
        as="p"
        class="text-xs"
        data-test="assistant-approval-gated"
      >
        {{ gateLine }}
      </OText>

      <OSelect
        v-if="scopeOptions.length && !replying"
        v-model="scope"
        :options="scopeOptions"
        :label="t('assistant.approval.scope.label')"
        :disabled="sending"
        size="sm"
        class="self-start"
        data-test="assistant-approval-scope"
      />
      <template v-if="question && !replying">
        <div class="flex min-w-0 flex-col gap-1.5" data-test="assistant-question-options">
          <OButton
            v-for="option in card.options ?? []"
            :key="option.id"
            variant="outline"
            size="sm"
            block
            :icon-right="assistantGlyph.next"
            :disabled="sending"
            focusable-unavailable
            :class="['h-auto! justify-between! px-3! py-2!', TOUCH_TARGET_CLASS]"
            :data-test="`assistant-question-option-${option.id}`"
            @click="(event: MouseEvent) => act(event, () => choose(option))"
          >
            <span class="min-w-0 flex-1 text-start break-words"
              ><template v-for="(part, i) in codeParts(option.label)" :key="i"
                ><code
                  v-if="part.code"
                  class="rounded-default bg-code-bg text-code-text px-1 py-px font-mono text-xs"
                  >{{ raw(part.text) }}</code
                ><template v-else>{{ raw(part.text) }}</template></template
              ></span
            >
          </OButton>
        </div>
        <div class="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <OButton
            v-if="card.allowOther || !card.options?.length"
            variant="ghost-muted"
            size="xs"
            :disabled="sending"
            focusable-unavailable
            :class="['-ms-2', TOUCH_TARGET_CLASS]"
            data-test="assistant-question-other"
            @click="(event: MouseEvent) => act(event, () => emit('reply'))"
          >
            {{ t("assistant.question.otherAnswer") }}
          </OButton>
          <OButton
            v-if="moreTime"
            variant="ghost-muted"
            size="xs"
            :disabled="sending"
            focusable-unavailable
            :class="['ms-auto -me-2', TOUCH_TARGET_CLASS]"
            data-test="assistant-approval-extend"
            @click="(event: MouseEvent) => act(event, () => emit('extend'))"
          >
            {{ t("assistant.approval.moreTime") }}
          </OButton>
        </div>
      </template>
      <!-- The buttons stay while the decision is on its way, so focus stays where it was -->
      <div
        v-else
        class="text-text-heading flex min-w-0 flex-wrap items-center gap-2"
        data-test="assistant-approval-footer"
      >
        <OButton
          v-if="hasDetails && !replying"
          variant="ghost-muted"
          size="xs"
          :icon-right="detailsOpen ? assistantGlyph.collapse : assistantGlyph.expand"
          :class="['-ms-2', TOUCH_TARGET_CLASS]"
          :aria-expanded="detailsOpen"
          :aria-controls="detailsId"
          data-test="assistant-approval-details"
          @click="toggleDetails"
        >
          {{ t("assistant.approval.details") }}
        </OButton>
        <span class="flex-1" />
        <!-- The menu opens upward so it never covers Deny or Approve -->
        <ODropdown v-if="menuItems.length" side="top" align="end">
          <template #trigger>
            <OButton
              variant="ghost"
              size="icon-xs"
              :disabled="sending"
              focusable-unavailable
              :class="TOUCH_TARGET_CLASS"
              :aria-label="t('assistant.approval.more')"
              data-test="assistant-approval-more"
            >
              <OIcon :name="assistantGlyph.more" size="sm" />
            </OButton>
          </template>
          <ODropdownItem
            v-for="item in menuItems"
            :key="item.id"
            :icon-left="item.icon"
            :disabled="sending"
            :data-test="`assistant-approval-${item.id}`"
            @select="item.run"
          >
            {{ item.label }}
          </ODropdownItem>
        </ODropdown>
        <OButton
          v-if="!replying"
          ref="denyButton"
          variant="outline"
          size="xs"
          :disabled="sending"
          focusable-unavailable
          :class="TOUCH_TARGET_CLASS"
          data-test="assistant-approval-deny"
          @click="
            (event: MouseEvent) => act(event, () => decide({ approved: false, reason: 'deny' }))
          "
        >
          {{ t("assistant.approval.deny") }}
        </OButton>
        <!-- A gated server can't apply the change, so finishing in the editor is the one way forward -->
        <OButton
          v-if="!replying && gated && editor"
          variant="primary"
          size="xs"
          :icon-left="assistantGlyph.newTab"
          :disabled="sending"
          :loading="sending && pressed === 'finish'"
          focusable-unavailable
          :class="TOUCH_TARGET_CLASS"
          data-test="assistant-approval-finish-in"
          @click="(event: MouseEvent) => act(event, editInEditor)"
        >
          {{ t("assistant.approval.finishIn", { editor: editorLabel }) }}
        </OButton>
        <OButton
          v-else-if="!replying && !gated"
          :variant="card.destructive ? 'outline-destructive' : 'primary'"
          size="xs"
          :icon-left="approveVerb === 'delete' ? assistantGlyph.remove : undefined"
          :disabled="sending || nothingSelected"
          :loading="sending && pressed === 'approve'"
          focusable-unavailable
          :class="TOUCH_TARGET_CLASS"
          data-test="assistant-approval-approve"
          @click="(event: MouseEvent) => act(event, approve)"
        >
          {{ approveLabel }}
          <template v-if="nothingSelected && !sending" #unavailable-reason>
            {{ t("assistant.approval.nothingSelected") }}
          </template>
        </OButton>
      </div>
      <OText v-if="narrowedNote" variant="meta" as="p" data-test="assistant-approval-narrowed">
        {{ narrowedNote }}
      </OText>
      <div
        v-if="hasDetails && !replying && detailsOpen"
        :id="detailsId"
        class="flex min-w-0 flex-col items-start gap-1.5"
        data-test="assistant-approval-details-content"
      >
        <ul
          v-if="targets.length && !planned && targets.length + moreTargets > 1"
          class="flex min-w-0 flex-col gap-0.5"
          data-test="assistant-approval-targets"
        >
          <li v-for="target in targets" :key="target.key" class="min-w-0 break-all">
            <OText as="span" class="text-xs">{{ target.label }}</OText>
          </li>
          <li v-if="moreTargets > 0">
            <OText variant="meta" as="span">
              {{ t("assistant.approval.moreTargets", { count: moreTargets }) }}
            </OText>
          </li>
        </ul>
        <ul
          v-if="detailsImpact.length"
          class="text-text-body flex min-w-0 list-disc flex-col gap-0.5 ps-4 text-xs"
          data-test="assistant-approval-impact"
        >
          <li v-for="(line, index) in detailsImpact" :key="index" class="break-words">
            {{ line }}
          </li>
        </ul>
        <OCodeBlock
          v-if="argsShown"
          :code="argsText"
          lang="json"
          contrast="aa"
          :scroll-label="t('assistant.approval.arguments')"
          :copy-message="t('assistant.evidence.copied')"
          :copy-button-class="TOUCH_TARGET_CLASS"
          class="w-full"
          data-test="assistant-approval-args"
        />
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";

import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import { stripClaimMarkers } from "@/components/ai-assistant/transcript/markdownCore";
import {
  registerAssistantFocusTarget,
  assistantKeydownAt,
  readApprovalDetailsOpen,
  writeApprovalDetailsOpen,
  registerEscapeRung,
  useAssistantIdleFocus,
  useAssistantName,
  useAssistantStore,
  type ApprovalDecision,
  type ApprovalScope,
} from "@/composables/assistant";
import {
  approvalClock,
  approvalDuration,
  approvalEditor,
  approvalEntity,
  approvalHeading,
  approvalName,
  approvalNoun,
  approvalObjectId,
  approvalFolderId,
  approvalTargetHref,
  approvalVerb,
  approvalVerbText,
  canAlwaysAllow,
  isReplyingTo,
  isApprovalChange,
  pushFromThread,
  type QuestionOption,
} from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatOrgTime } from "@/utils/formatters";

import AssistantApprovalDiff from "./AssistantApprovalDiff.vue";
import AssistantPlanBlock from "./AssistantPlanBlock.vue";
import {
  approvalActionPhrase,
  approvalDiffRows,
  approvalSummary,
  lowerFirst,
  panelDashboardId,
  pauseUntil,
  readableCard,
} from "./approvalText";
import {
  assistantApprovalsHostKey,
  type ApprovalCardDecision,
  type ApprovalCardView,
} from "./approvals.types";

/** The first targets listed; the rest are counted. */
const FIRST_TARGETS = 5;

/** An id the name could not be resolved for is shown this short (D3-n). */
const SHORT_ID_CHARS = 8;

/** The last minute weighs the timer and speaks once (`30` §7.3). */
const WARN_AT_MS = 60_000;

/** Past this many items the impact says it is a large batch, without blocking it. */
const LARGE_BATCH = 20;

/** A key pressed this close before the card mounted may land its keyup on the card; that one activation is ignored. */
const CARRIED_KEY_MS = 1_000;

/** The two warnings of every window, longest first (`30` §7.3). */
const WARN_ATS_MS = [60_000, 20_000];

const props = withDefaults(
  defineProps<{
    card: ApprovalCardView;
    org?: string;
    /** The decision is on its way: the buttons stay, unavailable, under `aria-busy`. */
    sending?: boolean;
    /** The server lets the card ask for more time. */
    extendable?: boolean;
    /** The server has no split budgets: Deny and Reply only (PO A14, B96). */
    gated?: boolean;
    /** The org's display name; shown only when the user can switch between orgs. */
    orgName?: string;
    multiOrg?: boolean;
  }>(),
  { org: "", sending: false, extendable: false, gated: false, orgName: "", multiOrg: false },
);

const emit = defineEmits<{
  (e: "decide", value: ApprovalCardDecision): void;
  (e: "reply"): void;
  (e: "extend"): void;
  /** One line for the turn region: the card says it is waiting, and where it is. */
  (e: "announce", text: I18nText): void;
}>();

const { t } = useI18nTyped();
const { product } = useAssistantName();
const router = useRouter();
const store = useStore();
const assistant = useAssistantStore();
const idle = useAssistantIdleFocus();
const metaId = `assistant-approval-meta-${useId()}`;

const root = ref<HTMLElement | null>(null);
const headingEl = ref<HTMLElement | null>(null);
const plan = ref<{ $el: HTMLElement } | null>(null);
const now = ref(Date.now());
const scope = ref<ApprovalScope>("once");
const selected = ref<string[]>(
  props.card.targets.map((target) => target.key ?? target.id ?? target.name),
);
// Which primary started the decision in flight, so only that one spins.
const pressed = ref<"approve" | "finish" | null>(null);
// Activations carried over from a key pressed before the card existed never decide it.
const mountedAt = ref(Number.POSITIVE_INFINITY);
let keydownAt = Number.NEGATIVE_INFINITY;
let carriedKey = false;
// A card that mounts inside a warning's window said its time in the mount announcement.
let warned = new Set(WARN_ATS_MS.filter((at) => initialLeft() <= at));
let unmounted = false;
// Decided when the card mounts, so a server upgrade never changes a card under the reader (`30` §7.3).
const gated = props.gated;
const detailsId = `assistant-approval-details-${useId()}`;
let timer: ReturnType<typeof setInterval> | null = null;
const offs: (() => void)[] = [];

const question = computed(() => props.card.kind === "question");
const total = computed(() => props.card.total ?? props.card.targets.length);
const planned = computed(
  () => props.card.kind === "delete" && total.value > 1 && props.card.targets.length > 0,
);
const count = computed(() =>
  planned.value && props.card.editable ? selected.value.length : total.value,
);
const shown = computed(() => readableCard(props.card));
const heading = computed(() => {
  const text = approvalHeading(t, shown.value, count.value);
  return question.value ? raw(stripClaimMarkers(text)) : text;
});
const headingParts = computed(() => codeParts(String(heading.value)));
// Spoken and label text says the code as words, never its backticks.
const plainHeading = computed(() => raw(headingParts.value.map((part) => part.text).join("")));
const groupName = computed(() =>
  question.value
    ? t("assistant.question.needsAnswer", { question: plainHeading.value })
    : t("assistant.approval.needsOkName", {
        // A leading code name is spoken as written.
        name: headingParts.value[0]?.code
          ? plainHeading.value
          : raw(lowerFirst(plainHeading.value)),
      }),
);
const nothingSelected = computed(() => planned.value && count.value === 0);

const approvalsHost = inject(assistantApprovalsHostKey, null);

// The composer takes over while the reader writes a reply or their own answer.
const replying = computed(() => isReplyingTo(props.card.sessionId, props.card.id));

const remainingMs = computed(() =>
  typeof props.card.expiresAt === "number" ? Math.max(0, props.card.expiresAt - now.value) : null,
);
const clockText = computed(() => raw(approvalClock(remainingMs.value ?? 0)));
const timerText = computed(() =>
  t(expiringSoon.value ? "assistant.approval.expiringSoon" : "assistant.approval.expiresIn", {
    time: clockText.value,
  }),
);
// From mount, so the reader never has to race the countdown for it (PO A11, A23).
const extendsSpent = computed(() => props.card.userExtendsLeft === 0);
const moreTime = computed(
  () =>
    props.extendable &&
    !gated &&
    !extendsSpent.value &&
    remainingMs.value !== null &&
    remainingMs.value > 0,
);
const expiringSoon = computed(() => remainingMs.value !== null && remainingMs.value <= WARN_AT_MS);

const allTargets = computed(() =>
  props.card.targets.map((target) => ({
    key: target.key ?? target.id ?? target.name,
    label: raw(target.name),
    href: target.id ? approvalTargetHref(router, props.org, target) : null,
  })),
);
const targets = computed(() => allTargets.value.slice(0, FIRST_TARGETS));
const moreTargets = computed(() => Math.max(0, allTargets.value.length - FIRST_TARGETS));

const entity = computed(() => approvalEntity(props.card));

// A delete says what is left after it; any other irreversible change says only that.
const irreversibleLine = computed(() => {
  if (approvalVerb(props.card) !== "delete") return t("assistant.approval.cannotUndo");
  return props.orgName
    ? t("assistant.approval.summary.gone", { org: raw(props.orgName) })
    : t("assistant.approval.summary.goneNoOrg");
});

const impact = computed(() => {
  const lines = (props.card.impact ?? []).map((line) => raw(line));
  if (planned.value && total.value > LARGE_BATCH)
    lines.push(
      t("assistant.plan.largeBatch", {
        count: total.value,
        entity: t(`assistant.entity.${entity.value}`, total.value),
      }),
    );
  return props.card.destructive && !props.card.impact?.length
    ? [...lines, irreversibleLine.value]
    : lines;
});

const picked = computed(() => {
  const targets = shown.value.targets;
  if (!planned.value || !props.card.editable) return targets;
  return targets.filter((target) =>
    selected.value.includes(target.key ?? target.id ?? target.name),
  );
});

const summary = computed(() =>
  question.value ? null : approvalSummary(t, shown.value, picked.value, count.value),
);

// The summary's After row states the impact, so Details never repeats it.
const detailsImpact = computed(() => (summary.value ? [] : impact.value));

// A command's face shows the whole request; anything else the rows cannot say opens Details.
const unexplained = !question.value && !props.card.command && !summary.value?.complete;

// Decided at mount, like the gate, so Details never opens or closes under the reader.
const detailsOpen = ref(gated || unexplained || readDetailsPref());

const diff = computed(() => approvalDiffRows(t, props.card));

// A change heading that says more than its verb names the object, also from a `title` argument.
const headingNamed = computed(
  () =>
    approvalVerb(shown.value) !== "delete" && heading.value !== approvalVerbText(t, shown.value),
);

// The name could not be resolved, so the id is said once here and never in the heading (D3-n).
const nameUnknown = computed<I18nText | null>(() => {
  if (!isApprovalChange(props.card) || approvalName(shown.value) || headingNamed.value) return null;
  const id = approvalObjectId(shown.value);
  if (!id) return null;
  const shortId = id.length > SHORT_ID_CHARS ? `${id.slice(0, SHORT_ID_CHARS)}…` : id;
  return t("assistant.approval.nameUnknown", {
    entity: t(`assistant.entity.${approvalNoun(props.card)}`, 1),
    shortId: raw(shortId),
  });
});

const endAndScope = computed<I18nText | null>(() => {
  const until = pauseUntil(props.card);
  const folder = dashboardFolderLine.value ? null : approvalFolderId(props.card);
  const name = folder ? (approvalsHost?.folderName?.(folder) ?? null) : null;
  const time = until === null ? null : raw(formatOrgTime(until));
  if (time && name) return t("assistant.approval.meta", { time, scope: raw(name) });
  if (time) return t("assistant.approval.metaUntil", { time });
  return name ? raw(name) : null;
});

const dashboardFolderLine = computed<I18nText | null>(() => {
  const target = props.card.targets[0];
  const folder = target?.destinationFolder;
  if (!folder) return null;
  const to = raw(folder.name ?? approvalsHost?.folderName?.(folder.id) ?? folder.id);
  if (props.card.tool === "CreateDashboard") {
    return t("assistant.approval.dashboardDestination", { to });
  }
  const source = target.sourceFolder;
  if (props.card.tool !== "MoveDashboard" || !source) return null;
  const from = raw(source.name ?? approvalsHost?.folderName?.(source.id) ?? source.id);
  return t("assistant.approval.dashboardMoveFolders", { from, to });
});

const dashboardLine = computed<I18nText | null>(() => {
  const id = panelDashboardId(props.card);
  const name = id ? dashboardName(id) : null;
  return name ? t("assistant.approval.onDashboard", { name: raw(name) }) : null;
});

const metaLine = computed<I18nText | null>(() => {
  const inOrg =
    props.multiOrg && props.orgName
      ? t(question.value ? "assistant.question.inOrg" : "assistant.approval.inOrg", {
          org: raw(props.orgName),
        })
      : null;
  const parts = [endAndScope.value, dashboardLine.value, nameUnknown.value, inOrg].filter(Boolean);
  return parts.length ? raw(parts.join(" · ")) : null;
});

const editor = computed(() => (planned.value ? null : approvalEditor(props.card, props.org)));
const editorLabel = computed(() =>
  editor.value ? t(`assistant.approval.editor.${editor.value.type}`) : raw(""),
);

const gateLine = computed<I18nText | null>(() => {
  if (!gated || question.value) return null;
  return editor.value
    ? t("assistant.approval.gateTiming", { editor: editorLabel.value })
    : t("assistant.approval.gateNoEditor", { product });
});

// A single change has nothing to scope: "always" would grant a write the reader saw once (D3-p).
const scopeOptions = computed(() =>
  !gated &&
  canAlwaysAllow(props.card) &&
  (!isApprovalChange(props.card) || props.card.targets.length > 1)
    ? [
        { label: t("assistant.approval.scope.once"), value: "once" },
        { label: t("assistant.approval.scope.chat"), value: "chat" },
        {
          label: t("assistant.approval.alwaysFor", {
            action: approvalActionPhrase(t, props.card),
          }),
          value: "tool",
        },
      ]
    : [],
);

// Rows that only name a list's entries leave its settings out, so the full request stays one click away.
const argsShown = computed(
  () => !!props.card.args && (!diff.value.length || diff.value.some((row) => row.summary)),
);
const hasDetails = computed(
  () =>
    !question.value &&
    (detailsImpact.value.length > 0 ||
      argsShown.value ||
      (!planned.value && allTargets.value.length > 1)),
);

// Reply, Edit, More time and Finish in the editor: the secondary ways forward, in ⋯.
const menuItems = computed(() => {
  const items: { id: string; label: I18nText; icon: IconName; run: () => void }[] = [];
  if (!replying.value) {
    items.push({
      id: "reply",
      label: t("assistant.approval.reply"),
      icon: assistantGlyph.thread,
      run: () => emit("reply"),
    });
    if (planned.value && props.card.editable && !gated)
      items.push({
        id: "edit",
        label: t("assistant.approval.edit"),
        icon: assistantGlyph.edit,
        run: edit,
      });
  }
  if (moreTime.value)
    items.push({
      id: "extend",
      label: t("assistant.approval.moreTime"),
      icon: assistantGlyph.queue,
      run: () => emit("extend"),
    });
  if (!replying.value && editor.value && !gated)
    items.push({
      id: "finish-in",
      label: t("assistant.approval.finishIn", { editor: editorLabel.value }),
      icon: assistantGlyph.newTab,
      run: editInEditor,
    });
  return items;
});

const approveVerb = computed(() => approvalVerb(props.card));

// A batch says how many it deletes, so the label follows the ticked items.
const approveLabel = computed(() => {
  const verb = approveVerb.value;
  if (verb === "delete" && (planned.value || count.value !== 1)) {
    const noun = t(`assistant.entity.${entity.value}`, count.value);
    return t("assistant.approval.approveDelete", { count: count.value, entity: noun });
  }
  if (verb) return approvalVerbText(t, shown.value);
  return props.card.destructive ? plainHeading.value : t("assistant.approval.approve");
});

const narrowedNote = computed(() =>
  planned.value && !props.card.typed && count.value > 0 && count.value < total.value
    ? t("assistant.approval.result.narrowed", { count: count.value })
    : null,
);

const argsText = computed(() => JSON.stringify(props.card.args ?? {}, null, 2));

// The dashboards list this browser already loaded; the card's arguments carry only the id.
function dashboardName(id: string): string | null {
  const byFolder: Record<string, { dashboardId?: string; title?: string }[]> =
    store?.state?.organizationData?.allDashboardList ?? {};
  const found = Object.values(byFolder)
    .flat()
    .find((dashboard) => dashboard?.dashboardId === id);
  return found?.title?.trim() || null;
}

function readDetailsPref(): boolean {
  const key = assistant.state.userOrgKey;
  return !!key && readApprovalDetailsOpen(key);
}

function toggleDetails(): void {
  detailsOpen.value = !detailsOpen.value;
  const key = assistant.state.userOrgKey;
  if (key) writeApprovalDetailsOpen(key, detailsOpen.value);
}

function initialLeft(): number {
  return typeof props.card.expiresAt === "number" ? props.card.expiresAt - Date.now() : Infinity;
}

function onKeydown(): void {
  keydownAt = Date.now();
}

// A keyboard click (`detail` 0) counts only when its key went down inside this card after it mounted.
function act(event: MouseEvent, run: () => void): void {
  if (props.sending) return;
  const fresh = Date.now() - mountedAt.value < CARRIED_KEY_MS;
  if (event.detail === 0 && carriedKey && fresh && keydownAt < mountedAt.value) return;
  run();
}

function approve(): void {
  if (nothingSelected.value || gated) return;
  pressed.value = "approve";
  decide({
    approved: true,
    scope: canAlwaysAllow(props.card) ? scope.value : "once",
    ...(planned.value && props.card.editable && { items: [...selected.value] }),
  });
}

// Inline code only: a heading or a choice is one line of the model's words, never a block of markdown.
function codeParts(text: string): { code: boolean; text: string }[] {
  return text
    .split(/(`[^`\n]+`)/)
    .filter(Boolean)
    .map((part) =>
      part.length > 2 && part.startsWith("`") && part.endsWith("`")
        ? { code: true, text: part.slice(1, -1) }
        : { code: false, text: part },
    );
}

function choose(option: QuestionOption): void {
  decide({ approved: false, reason: "answer", answer: option.id, answerLabel: option.label });
}

function edit(): void {
  plan.value?.$el.querySelector<HTMLElement>("button, input")?.focus();
  emit("announce", t("assistant.plan.deselectHint"));
}

// The card resolves before the editor opens, so its countdown never runs out mid-edit.
function editInEditor(): void {
  const target = editor.value;
  if (!target) return;
  pressed.value = "finish";
  decide({ approved: false, reason: "edited" });
  void pushFromThread(router, target.route).catch(() => {});
}

function decide(decision: ApprovalDecision): void {
  emit("decide", { decision, approvalId: props.card.id });
}

function focusDefault(): boolean {
  const target = headingEl.value;
  if (!target) return false;
  target.focus();
  return true;
}

function announce(moved: boolean): void {
  const title = plainHeading.value;
  const ms = remainingMs.value;
  const line = question.value
    ? groupName.value
    : ms === null
      ? t("assistant.announce.approval", { title })
      : t("assistant.announce.approvalExpires", { title, duration: duration(ms) });
  if (moved) return emit("announce", line);
  const key = idle.jumpKey();
  emit("announce", t(key, { line, keys: t(idle.spokenKeys()) }));
}

function duration(ms: number): I18nText {
  return approvalDuration(ms, t);
}

// Each warning speaks once per window; an extension starts the window over.
function tick(): void {
  now.value = Date.now();
  const ms = remainingMs.value;
  if (ms === null || props.sending) return;
  const due = WARN_ATS_MS.find((at) => ms <= at && !warned.has(at));
  if (due === undefined) return;
  for (const at of WARN_ATS_MS) if (ms <= at) warned.add(at);
  const key = extendsSpent.value
    ? "assistant.announce.approvalExpiringFinal"
    : "assistant.announce.approvalExpiring";
  const line = t(key, { title: plainHeading.value, duration: duration(ms) });
  const focused = root.value?.contains(document.activeElement);
  emit("announce", focused ? line : t(idle.jumpKey(), { line, keys: t(idle.spokenKeys()) }));
}

onMounted(async () => {
  mountedAt.value = Date.now();
  carriedKey = mountedAt.value - assistantKeydownAt() < CARRIED_KEY_MS;
  root.value?.addEventListener("keydown", onKeydown, true);
  if (remainingMs.value !== null) timer = setInterval(tick, 1_000);
  offs.push(
    registerAssistantFocusTarget("card", focusDefault),
    // Escape never decides, and it stops here so it cannot close the panel on a waiting card either.
    registerEscapeRung("b", (event) => {
      const target = event.target instanceof Node ? event.target : document.activeElement;
      return !!target && !!root.value?.contains(target);
    }),
  );
  await nextTick();
  if (unmounted) return;
  const moved = idle.canTakeFocus() && focusDefault();
  announce(moved);
});

onBeforeUnmount(() => {
  unmounted = true;
  root.value?.removeEventListener("keydown", onKeydown, true);
  if (timer) clearInterval(timer);
  offs.forEach((off) => off());
});

watch(
  () => props.card.expiresAt,
  (next, before) => {
    if (typeof next !== "number" || typeof before !== "number" || next <= before) return;
    warned = new Set();
    now.value = Date.now();
    emit(
      "announce",
      t("assistant.announce.approvalExtended", { duration: duration(next - now.value) }),
    );
  },
);

watch(
  () => props.sending,
  (sending) => {
    if (!sending) pressed.value = null;
  },
);

watch(
  () => props.card.id,
  () =>
    (selected.value = props.card.targets.map((target) => target.key ?? target.id ?? target.name)),
);

defineExpose({ focusDefault });
</script>
