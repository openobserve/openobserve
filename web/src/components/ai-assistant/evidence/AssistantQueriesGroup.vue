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
    v-if="steps.length || $slots['line-end']"
    ref="root"
    :role="trailShown ? 'group' : undefined"
    :aria-label="trailShown ? lineText : undefined"
    class="flex min-w-0 flex-col gap-1"
    data-test="assistant-queries-group"
  >
    <div v-if="trailShown" class="flex min-w-0 items-center">
      <OText v-if="hidden" variant="meta" as="p" data-test="assistant-trail-hidden">
        {{ lineText }}
      </OText>
      <!-- One control in every view: the full page opens its walkthrough pane, a narrower view lists the steps here -->
      <OButton
        v-else
        variant="ghost-muted"
        size="chip"
        :aria-expanded="expandedState ? 'true' : 'false'"
        :aria-controls="walkthrough ? WALKTHROUGH_PANE_ID : undefined"
        :class="[
          '-ms-2 max-w-full font-normal!',
          expandedState && 'text-text-body!',
          TOUCH_TARGET_CLASS,
        ]"
        data-test="assistant-queries-line"
        :data-open="expandedState ? '' : undefined"
        @click="onToggle"
      >
        {{ lineText }}
        <OIcon :name="toggleGlyph" size="xs" class="shrink-0" aria-hidden="true" />
      </OButton>
    </div>
    <div
      v-if="open && !hidden && !inPane"
      class="flex min-w-0 flex-col"
      data-test="assistant-queries-rows"
    >
      <OText v-if="evaluated" variant="meta" as="p" data-test="assistant-queries-range">
        {{ evaluated }}
      </OText>
      <ul class="flex min-w-0 flex-col">
        <li v-for="row in rows" :key="row.step.callId" class="min-w-0">
          <OText
            v-for="(line, index) in narrationFor(row.step.callId, row.folded)"
            :key="index"
            variant="meta"
            wrap
            as="p"
            class="py-1 break-words whitespace-pre-line"
            data-test="assistant-queries-narration"
          >
            {{ line }}
          </OText>
          <OCollapsible
            v-if="expandable(row.step)"
            :model-value="expanded.includes(row.step.callId)"
            :trigger-class="ROW_CLASS"
            :data-test="`assistant-queries-row-${row.step.callId}`"
            @update:model-value="(value: boolean) => toggle(row.step.callId, value)"
          >
            <template #trigger="{ open: rowOpen }">
              <AssistantStepRowHead :row="row">
                <OIcon
                  :name="rowOpen ? assistantGlyph.collapse : assistantGlyph.expand"
                  size="xs"
                  class="text-text-secondary shrink-0"
                  aria-hidden="true"
                />
              </AssistantStepRowHead>
            </template>
            <div
              class="flex min-w-0 flex-col gap-1 ps-5 pt-1 pb-2"
              :data-test="`assistant-queries-body-${row.step.callId}`"
            >
              <OText v-if="row.step.error" variant="meta" wrap as="p" class="break-words">
                {{ raw(row.step.error) }}
              </OText>
              <OText v-if="row.step.suggestion" variant="meta" wrap as="p" class="break-words">
                {{ raw(row.step.suggestion) }}
              </OText>
              <AssistantQueryText
                v-if="row.step.query"
                :text="row.step.query.text"
                :language="row.step.query.language"
                :label="regionLabel(row)"
                :data-test="`assistant-queries-sql-${row.step.callId}`"
              />
              <div
                v-if="row.step.query"
                class="text-text-secondary flex min-w-0 flex-wrap items-center gap-x-2 text-xs"
              >
                <OButton
                  v-if="canOpen(row.step)"
                  variant="ghost-primary"
                  size="chip"
                  as="a"
                  :href="hrefOf(row.step)"
                  :target="opensInNewTab ? '_blank' : undefined"
                  :rel="opensInNewTab ? 'noopener noreferrer' : undefined"
                  :icon-left="assistantGlyph.newTab"
                  :aria-label="
                    opensInNewTab
                      ? t('assistant.evidence.opensNewTab', { label: openLabel(row.step) })
                      : undefined
                  "
                  :class="TOUCH_TARGET_CLASS"
                  :data-test="`assistant-queries-open-${row.step.callId}`"
                  @click="onOpen($event, row.step)"
                >
                  {{ openLabel(row.step) }}
                </OButton>
                <span v-if="row.step.range">{{ rangeText(row.step.range) }}</span>
              </div>
            </div>
          </OCollapsible>
          <div
            v-else
            class="flex min-h-7 min-w-0 items-center max-md:min-h-11"
            :data-test="`assistant-queries-row-${row.step.callId}`"
          >
            <AssistantStepRowHead :row="row" plain>
              <OButton
                v-if="row.step.memory && memoryPage"
                variant="ghost-primary"
                size="chip"
                as="a"
                :href="memoryPage.href"
                icon-left="psychology"
                :class="['shrink-0', TOUCH_TARGET_CLASS]"
                :data-test="`assistant-queries-memory-link-${row.step.callId}`"
                @click="openMemoryPage"
              >
                {{ t("aiMemory.openPage") }}
              </OButton>
            </AssistantStepRowHead>
          </div>
        </li>
      </ul>
    </div>
    <div
      v-if="widerOffer || $slots['line-end']"
      class="text-text-secondary flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5"
    >
      <OButton
        v-if="widerOffer"
        variant="ghost-primary"
        size="chip"
        :disabled="!!blocked"
        :focusable-unavailable="!!blocked"
        :class="TOUCH_TARGET_CLASS"
        data-test="assistant-rerun-wider"
        @click="rerunWider"
      >
        {{ t("assistant.footer.tryWider", { duration: widerDuration }) }}
        <template v-if="blocked" #unavailable-reason>{{ blocked }}</template>
      </OButton>
      <slot name="line-end" />
    </div>
    <div
      v-if="unavailable > 0"
      class="text-text-secondary flex min-w-0 flex-wrap items-center gap-x-1 text-xs leading-5"
      data-test="assistant-queries-no-access"
    >
      <span>{{ noAccessLine }}</span>
      <template v-if="!readonly && !isAdmin">
        <span aria-hidden="true">·</span>
        <AssistantAskAdminPopover kind="access" :org="turn?.org ?? ''">
          <template #trigger>
            <OButton
              variant="ghost-primary"
              size="chip"
              :class="TOUCH_TARGET_CLASS"
              data-test="assistant-queries-ask-admin"
            >
              {{ t("assistant.evidence.askAdmin") }}
            </OButton>
          </template>
        </AssistantAskAdminPopover>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, inject, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";

import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import {
  widerPeriodText,
  answerQueriesAllEmpty,
  assistantEvidenceHostKey,
  assistantWalkthroughKey,
  isTerminal,
  queryCount,
  trailGroups,
  stepsOf,
  turnAnnotationKey,
  turnLockKey,
  useTurnLock,
  windowsOf,
  type AssistantTurnView,
  type StepFacts,
} from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import { narrationOf, rowNarration } from "@/composables/assistant/pure";
import { trackAssistant } from "@/services/assistantAnalytics";
import type { ChatMessage } from "@/ts/interfaces/chat";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { explorerOf, explorerTarget } from "@/utils/assistant/explorerRoutes";
import { formatCount } from "@/utils/formatters";
import { isOrgAdmin } from "@/utils/orgAdmin";

import AssistantQueryText from "./AssistantQueryText.vue";
import AssistantStepRowHead, { type StepRow } from "./AssistantStepRowHead.vue";
import { WALKTHROUGH_PANE_ID } from "./AssistantWalkthroughChip.vue";
import {
  OPEN_STEP_EVENT,
  clockRangeText,
  explorerLabel,
  queryFragments,
  rangeText,
  schemaLine,
  stepLine,
} from "./evidenceText";

// Important: OCollapsible's own px-2 would otherwise indent expandable rows past plain ones.
const ROW_CLASS = "min-h-7 w-full px-0! py-0! hover:bg-surface-subtle max-md:min-h-11";

// The request flow reads the org's members, so it loads only when the line offers Ask an admin.
const AssistantAskAdminPopover = defineAsyncComponent(
  () => import("@/components/ai-assistant/gate/AssistantAskAdminPopover.vue"),
);

const props = withDefaults(
  defineProps<{
    message: ChatMessage;
    readonly?: boolean;
    turn?: AssistantTurnView | null;
    /** Citations the reader may not open; the line says why. */
    unavailable?: number;
    /** The full page lists the steps in the walkthrough pane, so the control opens the pane instead. */
    inPane?: boolean;
  }>(),
  { readonly: false, turn: null, unavailable: 0, inPane: false },
);

const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();
const evidence = props.readonly ? null : inject(assistantEvidenceHostKey, null);
const walkthrough = props.inPane ? inject(assistantWalkthroughKey, null) : null;
const root = ref<HTMLElement | null>(null);
const open = ref(false);
const expanded = ref<string[]>([]);

// The page is registered only where its feature is offered (`useManagementRoutes`), and is admin only.
const memoryPage = computed(() => {
  if (props.readonly || !isOrgAdmin(store?.state) || !router?.hasRoute?.("aiMemory")) return null;
  const org = props.turn?.org || evidence?.currentOrg() || undefined;
  return router.resolve({ name: "aiMemory", query: { org_identifier: org } });
});
const hidden = computed(() => props.turn?.hiddenByOwner === true);
const trailShown = computed(() => steps.value.length > 0);
const paneMode = computed(() => !!walkthrough && !!props.turn);
const expandedState = computed(() =>
  paneMode.value ? walkthrough!.turnId.value === props.turn!.turnId : open.value,
);
const toggleGlyph = computed(() =>
  paneMode.value
    ? assistantGlyph.next
    : open.value
      ? assistantGlyph.collapse
      : assistantGlyph.expand,
);
// A later turn may decide or withdraw this answer's delete card.
const chat = computed(() => {
  const session = props.turn?.sid ? evidence?.session(props.turn.sid) : null;
  return session ? { messages: session.messages, live: props.turn?.outcome === "live" } : undefined;
});
const steps = computed(() => stepsOf(props.message, props.turn?.org ?? "", chat.value));
const queries = computed(() => queryCount(steps.value));
const narration = computed(() => narrationOf(props.message.contentBlocks ?? []).byStep);

// The line counts the rows it opens to; it says queries only when every row is one.
const lineText = computed<I18nText>(() => {
  const count = rows.value.length;
  if (hidden.value)
    return t("assistant.steps.hiddenByOwner", { count: steps.value.length }, steps.value.length);
  return queries.value && queries.value === count
    ? t("assistant.footer.queries", { count }, count)
    : t("assistant.steps.summary", { count }, count);
});

// The windows the steps read sit inside the open trail, so the collapsed line stays a count.
const evaluated = computed<I18nText | null>(() => {
  const windows = windowsOf(steps.value);
  if (!windows.length) return null;
  const range = clockRangeText({
    from: Math.min(...windows.map((window) => window.from)),
    to: Math.max(...windows.map((window) => window.to)),
  });
  return t("assistant.footer.evaluated", { range });
});

const chatStream = computed(() => {
  const seen = new Map<string, number>();
  for (const step of steps.value)
    if (step.query?.stream) seen.set(step.query.stream, (seen.get(step.query.stream) ?? 0) + 1);
  return [...seen].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
});

const fragments = computed(() => {
  const sql = steps.value.filter((step) => step.query?.language === "sql");
  const parts = queryFragments(sql.map((step) => step.query!.text));
  return new Map(sql.map((step, index) => [step.callId, parts[index]]));
});

// The pane and the step count fold the same rows, so the numbers here run 1..n as there.
const rows = computed<StepRow[]>(() =>
  trailGroups(steps.value).map(({ step, folded }, index) => {
    const n = index + 1;
    const foldedIds = folded.map((other) => other.callId);
    if (step.kind === "schema" && folded.length)
      return { ...plainRow(step, n), folded: foldedIds, text: schemaLine([step, ...folded], t) };
    return { ...plainRow(step, n), folded: foldedIds };
  }),
);

const lock = useTurnLock(() => props.turn?.sid ?? null);
const blocked = computed<I18nText | null>(() => {
  if (lock.value) return t(turnLockKey(lock.value));
  return evidence?.capability().creditMode === "exhausted"
    ? t("assistant.message.creditsUsedUp")
    : null;
});

// Only the click sends; the default range is never widened by itself (PO A26).
const widerOffer = computed(() => {
  const turn = props.turn;
  if (!evidence || props.readonly || !turn?.sid || !turn.isLast || turn.outcome !== "done")
    return false;
  const session = evidence.session(turn.sid);
  const idle = !session?.turn || session.turn.state === "idle" || isTerminal(session.turn);
  const sent = session?.annotations[turnAnnotationKey(turn.turnId, "window")];
  return !!sent?.homeDefaultWindow && idle && answerQueriesAllEmpty(props.message, turn.org);
});
const widerDuration = computed(() => widerPeriodText());

// An admin is who the reader would ask, so the ask is never offered to one.
const isAdmin = computed(() => !!evidence?.capability().isAdmin);
const noAccessLine = computed<I18nText>(() => {
  const n = props.unavailable;
  const stream = chatStream.value;
  return stream
    ? t("assistant.evidence.noAccess", { n, stream: raw(stream) }, n)
    : t("assistant.evidence.noAccessPlain", { n }, n);
});

// The region name keeps the distinguishing fragment, as two regions of one name are one landmark.
function regionLabel(row: StepRow): I18nText {
  const fragment = fragments.value.get(row.step.callId);
  return fragment ? raw(fragment) : row.text;
}

function plainRow(step: StepFacts, n: number): StepRow {
  const stream = step.query?.stream;
  return {
    step,
    n,
    folded: [],
    mono: !!step.query,
    // The query reads from its start, so a long one ends in an ellipsis, never opens mid-way.
    text: step.query ? raw(step.query.text.replace(/\s+/g, " ").trim()) : stepLine(step, t),
    table: stream && stream !== chatStream.value ? raw(stream) : null,
    count:
      step.query && step.rows !== null
        ? t("assistant.steps.rows", { count: formatCount(step.rows) }, step.rows)
        : null,
  };
}

function narrationFor(callId: string, folded: string[]): I18nText[] {
  return rowNarration(narration.value, [callId, ...folded]).map((text) => raw(text));
}

function expandable(step: StepFacts): boolean {
  return !!(step.query || step.error || step.suggestion);
}

function toggle(callId: string, value: boolean): void {
  expanded.value = value
    ? [...expanded.value, callId]
    : expanded.value.filter((id) => id !== callId);
}

function canOpen(step: StepFacts): boolean {
  const language = step.query?.language;
  const own = evidence?.currentOrg();
  return (
    props.turn?.openable !== false &&
    (language === "sql" || language === "promql") &&
    (!own || !step.query?.org || own === step.query.org)
  );
}

function hrefOf(step: StepFacts): string | undefined {
  if (!step.query || !router) return undefined;
  return router.resolve(explorerTarget(step.query, explorerOf(step.query), String(Date.now())))
    .href;
}

function openLabel(step: StepFacts): I18nText {
  const explorer = explorerLabel(step.query ? explorerOf(step.query) : "logs", t);
  return t("assistant.query.open", { explorer });
}

// A live chat opens in this tab like a query card's Open, so the chat stays with the page.
const opensInNewTab = computed(
  () => !evidence || !props.turn?.sid || evidence.prefersNewTab() === true,
);

// Ctrl/⌘, Shift and middle clicks keep the browser's own new-tab behaviour; the applier tracks its own opens.
function onOpen(event: MouseEvent, step: StepFacts): void {
  const sid = props.turn?.sid;
  const modified = event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1;
  if (opensInNewTab.value || modified || !sid || !evidence || !step.query) {
    trackAssistant("ai_evidence_action", { action: "open_explorer", block_kind: "query" });
    return;
  }
  event.preventDefault();
  void evidence.dispatch(sid, {
    kind: "open_in_explorer",
    query: step.query,
    explorer: explorerOf(step.query),
  });
}

// Ctrl/⌘, Shift and middle clicks keep the browser's own new-tab behaviour.
function openMemoryPage(event: MouseEvent): void {
  if (!memoryPage.value || event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1)
    return;
  event.preventDefault();
  void router.push(memoryPage.value);
}

function onToggle(): void {
  if (paneMode.value) walkthrough!.toggle(props.turn!.turnId);
  else open.value = !open.value;
}

function rerunWider(): void {
  const sid = props.turn?.sid;
  if (!sid || !evidence || blocked.value || !props.turn) return;
  void evidence.dispatch(sid, { kind: "rerun_wider", turnId: props.turn.turnId });
}

// A citation opens the line so its row exists; the row itself stays closed until the reader opens it.
// The full page shows the rows in the walkthrough pane, so there the pane opens at the step.
function onOpenStep(event: Event): void {
  const callId = (event as CustomEvent<{ callId?: string }>).detail?.callId;
  if (!callId || !steps.value.some((step) => step.callId === callId)) return;
  if (props.inPane && walkthrough && props.turn) walkthrough.reveal(props.turn.turnId, callId);
  else open.value = true;
}

watch(root, (el, _old, onCleanup) => {
  const article = el?.closest("article");
  if (!article) return;
  article.addEventListener(OPEN_STEP_EVENT, onOpenStep);
  onCleanup(() => article.removeEventListener(OPEN_STEP_EVENT, onOpenStep));
});
</script>
