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
  <!-- Below 1180 px the transcript keeps its width and the pane lies over it -->
  <aside
    :id="WALKTHROUGH_PANE_ID"
    :aria-label="t('assistant.walkthrough.title')"
    class="bg-surface-base border-border-default flex min-h-0 w-105 max-w-full shrink-0 flex-col border-s max-[73.75rem]:absolute max-[73.75rem]:inset-y-0 max-[73.75rem]:end-0 max-[73.75rem]:z-10 max-[73.75rem]:shadow-lg"
    data-test="assistant-walkthrough-pane"
  >
    <header class="border-border-subtle flex h-11 shrink-0 items-center gap-2 border-b ps-4 pe-2">
      <OText as="h2" variant="body" class="text-text-heading min-w-0 flex-1 truncate font-medium">
        {{ t("assistant.walkthrough.title") }}
      </OText>
      <OButton
        variant="ghost"
        size="icon-sm"
        :aria-label="t('assistant.walkthrough.close')"
        :class="TOUCH_TARGET_CLASS"
        data-test="assistant-walkthrough-close"
        @click="emit('close')"
      >
        <OIcon :name="assistantGlyph.close" size="sm" />
      </OButton>
    </header>
    <div
      class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto py-3 ps-2.5 pe-3.5"
      data-test="assistant-walkthrough-body"
    >
      <OText v-if="hidden" variant="meta" as="p" data-test="assistant-walkthrough-hidden">
        {{ t("assistant.steps.hiddenByOwner", { count: steps.length }, steps.length) }}
      </OText>
      <template v-else>
        <OText v-if="evaluated" variant="meta" as="p" class="ps-7">{{ evaluated }}</OText>
        <ol class="flex min-w-0 flex-col gap-2.5">
          <li
            v-for="step in steps"
            :key="step.callId"
            class="grid min-w-0 grid-cols-[1.25rem_minmax(0,1fr)] gap-x-1.5"
            :data-test="`assistant-walkthrough-step-${step.callId}`"
            :data-state="step.state"
          >
            <span class="text-text-secondary pe-0.5 pt-1.5 text-end text-xs tabular-nums">
              {{ step.n }}
            </span>
            <OCollapsible
              v-if="expandable(step)"
              :model-value="expanded.includes(step.callId)"
              :trigger-class="PILL_CLASS"
              class="flex min-w-0 flex-col gap-1"
              @update:model-value="(value: boolean) => toggle(step.callId, value)"
            >
              <template #trigger="{ open: rowOpen }">
                <AssistantWalkthroughGlyph :state="step.state" />
                <OTruncatedText class="min-w-0">{{ titleOf(step) }}</OTruncatedText>
                <OIcon
                  :name="rowOpen ? assistantGlyph.expand : assistantGlyph.next"
                  size="xs"
                  class="text-text-secondary shrink-0"
                  aria-hidden="true"
                />
              </template>
              <div
                class="border-border-subtle bg-surface-panel rounded-default mt-1 flex min-w-0 flex-col overflow-hidden border"
                :data-test="`assistant-walkthrough-card-${step.callId}`"
              >
                <div
                  class="text-text-heading flex min-w-0 items-center gap-2 px-2.5 py-1.5 text-xs"
                >
                  <span class="min-w-0 flex-1 truncate">{{ headOf(step) }}</span>
                  <OButton
                    v-if="linkOf(step)"
                    variant="ghost-primary"
                    size="chip"
                    as="a"
                    :href="linkOf(step)!.href"
                    :icon-right="assistantGlyph.newTab"
                    :class="['shrink-0', TOUCH_TARGET_CLASS]"
                    :data-test="`assistant-walkthrough-open-${step.callId}`"
                    @click="onOpen($event, step, linkOf(step)!)"
                  >
                    {{ linkOf(step)!.label }}
                  </OButton>
                </div>
                <div class="flex min-w-0 flex-col gap-2 px-2.5 pb-2.5">
                  <OText v-if="step.error" variant="meta" as="p" class="break-words">
                    {{ raw(step.error) }}
                  </OText>
                  <OText v-if="step.suggestion" variant="meta" as="p" class="break-words">
                    {{ raw(step.suggestion) }}
                  </OText>
                  <AssistantQueryText
                    v-if="step.query"
                    :text="step.query.text"
                    :language="step.query.language"
                    :label="titleOf(step)"
                    :data-test="`assistant-walkthrough-query-${step.callId}`"
                  />
                  <AssistantResultTable
                    v-if="rowsOf(step).length"
                    :rows="rowsOf(step)"
                    :columns="step.result?.columns"
                    :label="t('assistant.evidence.resultsOf', { name: titleOf(step) })"
                    :data-test="`assistant-walkthrough-rows-${step.callId}`"
                  />
                  <dl
                    v-if="step.result?.fields?.length"
                    class="grid min-w-0 grid-cols-[7rem_minmax(0,1fr)] gap-x-2.5 gap-y-1 text-xs"
                    :data-test="`assistant-walkthrough-fields-${step.callId}`"
                  >
                    <template v-for="[name, value] in step.result.fields" :key="name">
                      <dt class="text-text-secondary truncate">{{ name }}</dt>
                      <dd class="text-text-heading break-words">{{ value }}</dd>
                    </template>
                  </dl>
                  <OButton
                    v-if="showAllOf(step)"
                    variant="outline"
                    size="chip"
                    as="a"
                    :href="showAllOf(step)!.href"
                    :icon-right="assistantGlyph.newTab"
                    :class="['self-start', TOUCH_TARGET_CLASS]"
                    :data-test="`assistant-walkthrough-show-all-${step.callId}`"
                    @click="onOpen($event, step, showAllOf(step)!)"
                  >
                    {{ showAllOf(step)!.label }}
                  </OButton>
                </div>
              </div>
            </OCollapsible>
            <span v-else :class="['self-start', PILL_CLASS]">
              <AssistantWalkthroughGlyph :state="step.state" />
              <OTruncatedText class="min-w-0">{{ titleOf(step) }}</OTruncatedText>
            </span>
          </li>
        </ol>
      </template>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, inject, ref, watch } from "vue";
import { useRouter } from "vue-router";

import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import {
  assistantEvidenceHostKey,
  buildNavigationRoute,
  stepsOf,
  windowsOf,
  type AssistantWalkthroughEntry,
  type RouteTarget,
  type StepFacts,
} from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { trackAssistant } from "@/services/assistantAnalytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { explorerOf, explorerTarget } from "@/utils/assistant/explorerRoutes";
import { listPageOf } from "@/utils/assistant/walkthroughRoutes";
import { formatCount, formatElapsed } from "@/utils/formatters";

import AssistantQueryText from "./AssistantQueryText.vue";
import AssistantResultTable from "./AssistantResultTable.vue";
import { WALKTHROUGH_PANE_ID } from "./AssistantWalkthroughChip.vue";
import AssistantWalkthroughGlyph from "./AssistantWalkthroughGlyph.vue";
import { clockRangeText, explorerLabel, stepLine, stepVerb } from "./evidenceText";

interface PaneLink {
  label: I18nText;
  href: string;
  route: RouteTarget;
  explorer: boolean;
}

const PILL_CLASS =
  "bg-surface-subtle text-text-heading hover:bg-surface-subtle-hover! inline-flex h-7 w-fit! max-w-full min-w-0 items-center gap-1.5 rounded-default px-2.5! py-0! text-sm";

const OBJECT_KINDS = ["alert", "dashboard", "incident"] as const;

const OPEN_KEYS = {
  alert: "assistant.walkthrough.openAlert",
  dashboard: "assistant.walkthrough.openDashboard",
  incident: "assistant.walkthrough.openIncident",
} as const;

const props = defineProps<{ entry: AssistantWalkthroughEntry }>();

const emit = defineEmits<{ (e: "close"): void }>();

const { t } = useI18nTyped();
const router = useRouter();
const evidence = inject(assistantEvidenceHostKey, null);
const expanded = ref<string[]>([]);

const turn = computed(() => props.entry.turn);
const org = computed(() => turn.value?.org ?? "");
const hidden = computed(() => turn.value?.hiddenByOwner === true);
const steps = computed(() => stepsOf(props.entry.message, org.value));

const evaluated = computed<I18nText | null>(() => {
  const windows = windowsOf(steps.value);
  if (!windows.length) return null;
  const range = clockRangeText({
    from: Math.min(...windows.map((window) => window.from)),
    to: Math.max(...windows.map((window) => window.to)),
  });
  return t("assistant.footer.evaluated", { range });
});

// Another answer in the pane starts with its rows closed, as the trail under an answer does.
watch(
  () => turn.value?.turnId,
  () => (expanded.value = []),
);

const ownOrg = computed(() => {
  const own = evidence?.currentOrg();
  return !own || !org.value || own === org.value;
});
const openable = computed(() => turn.value?.openable !== false && ownOrg.value);

function expandable(step: StepFacts): boolean {
  return !!(
    step.query ||
    step.error ||
    step.suggestion ||
    step.result?.items?.length ||
    step.result?.fields?.length
  );
}

function toggle(callId: string, value: boolean): void {
  expanded.value = value
    ? [...expanded.value, callId]
    : expanded.value.filter((id) => id !== callId);
}

function titleOf(step: StepFacts): I18nText {
  if (step.state !== "done") return stepLine(step, t);
  const verb = stepVerb(step, t);
  const name = step.result?.fields?.find(([key]) => key === "name" || key === "title")?.[1];
  return name && step.kind === "tool" ? raw(`${verb} ${name}`) : verb;
}

function rowsOf(step: StepFacts): Record<string, string>[] {
  return step.result?.hits?.length ? step.result.hits : (step.result?.items ?? []);
}

function headOf(step: StepFacts): I18nText {
  const parts: I18nText[] = [];
  const result = step.result;
  if (step.query) {
    parts.push(t("assistant.walkthrough.results"));
    if (step.rows !== null)
      parts.push(t("assistant.steps.rows", { count: formatCount(step.rows) }, step.rows));
    if (step.tookMs !== null) parts.push(raw(formatElapsed(step.tookMs)));
  } else if (result?.items) {
    const total = result.total ?? result.items.length;
    parts.push(
      step.kind === "stream_list"
        ? t("assistant.steps.streams", { count: formatCount(total) }, total)
        : t("assistant.walkthrough.items", { count: formatCount(total) }, total),
    );
  } else if (result?.fields) {
    const kind = OBJECT_KINDS.find((name) => name === step.link?.resource_type);
    parts.push(kind ? t(`assistant.walkthrough.${kind}`) : t("assistant.walkthrough.details"));
  }
  return raw(parts.join(" · "));
}

function hrefOf(route: RouteTarget): string {
  const query = { ...(route.query ?? {}) };
  if ("org_identifier" in query || !org.value) return router.resolve(route).href;
  return router.resolve({ ...route, query: { ...query, org_identifier: org.value } }).href;
}

// The card's link opens what the step read: its query, the resource it named, or the list it came from.
function linkOf(step: StepFacts): PaneLink | null {
  if (!openable.value || step.state !== "done") return null;
  const query = step.query;
  if (query && (query.language === "sql" || query.language === "promql")) {
    const explorer = explorerOf(query);
    const route = explorerTarget(query, explorer, String(Date.now()));
    const label = t("assistant.query.open", { explorer: explorerLabel(explorer, t) });
    return { label, href: hrefOf(route), route, explorer: true };
  }
  const target = step.link ? buildNavigationRoute(step.link, org.value) : null;
  const kind = OBJECT_KINDS.find((name) => name === target?.kind);
  if (target && kind) {
    const label = t(OPEN_KEYS[kind]);
    return { label, href: hrefOf(target.route), route: target.route, explorer: false };
  }
  return listLink(step, null);
}

function showAllOf(step: StepFacts): PaneLink | null {
  const result = step.result;
  if (!result?.items || result.total === undefined || result.total <= result.items.length)
    return null;
  return listLink(step, t("assistant.walkthrough.showAll", { count: formatCount(result.total) }));
}

function listLink(step: StepFacts, label: I18nText | null): PaneLink | null {
  if (!openable.value || !step.result?.items) return null;
  const list = listPageOf(step.tool, org.value);
  if (!list) return null;
  const pageLabel =
    list.page === "streams"
      ? t("assistant.walkthrough.openStreams")
      : t(`assistant.link.open.${list.page}`);
  return {
    label: label ?? pageLabel,
    href: hrefOf(list.route),
    route: list.route,
    explorer: false,
  };
}

// The page opens in this tab, so the chat stays with it; modified clicks keep the browser's new tab.
function onOpen(event: MouseEvent, step: StepFacts, link: PaneLink): void {
  const sid = turn.value?.sid;
  const modified = event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1;
  if (modified || !sid || !evidence) {
    trackAssistant("ai_evidence_action", { action: "open_explorer", block_kind: "query" });
    return;
  }
  event.preventDefault();
  if (link.explorer && step.query) {
    void evidence.dispatch(sid, {
      kind: "open_in_explorer",
      query: step.query,
      explorer: explorerOf(step.query),
    });
    return;
  }
  void evidence.dispatch(sid, { kind: "navigate", target: link.route, label: link.label });
}
</script>
