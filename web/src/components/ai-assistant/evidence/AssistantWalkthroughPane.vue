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
  <aside
    :id="WALKTHROUGH_PANE_ID"
    ref="root"
    tabindex="-1"
    :aria-label="t('assistant.walkthrough.title')"
    class="bg-surface-base border-border-default flex min-h-0 w-105 max-w-full shrink-0 flex-col border-s outline-none max-[73.75rem]:absolute max-[73.75rem]:inset-y-0 max-[73.75rem]:end-0 max-[73.75rem]:z-10 max-[73.75rem]:shadow-lg"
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
        @click="requestClose"
      >
        <OIcon :name="assistantGlyph.close" size="sm" />
      </OButton>
    </header>
    <div
      class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto py-3 ps-2.5 pe-3.5"
      data-test="assistant-walkthrough-body"
    >
      <OText v-if="hidden" variant="meta" as="p" data-test="assistant-walkthrough-hidden">
        {{ t("assistant.steps.hiddenByOwner", { count: stepCount }, stepCount) }}
      </OText>
      <OText
        v-else-if="!steps.length && !entry.live"
        variant="meta"
        as="p"
        data-test="assistant-walkthrough-empty"
      >
        {{ t("assistant.walkthrough.noSteps") }}
      </OText>
      <!-- One grid for the window and the rows, so a wider step span keeps every title in one column -->
      <div
        v-else
        class="grid min-w-0 grid-cols-[minmax(1.25rem,auto)_minmax(0,1fr)] gap-x-1.5 gap-y-2.5"
      >
        <OText
          v-if="evaluated"
          variant="meta"
          as="p"
          class="col-start-2 ps-0.5"
          data-test="assistant-walkthrough-window"
        >
          {{ evaluated }}
        </OText>
        <ol class="col-span-2 grid min-w-0 grid-cols-subgrid gap-y-0.5">
          <li
            v-for="row in rows"
            :key="row.step.callId"
            class="col-span-2 grid min-w-0 grid-cols-subgrid"
            :data-test="`assistant-walkthrough-step-${row.step.callId}`"
            :data-state="row.step.state"
          >
            <span
              class="text-text-secondary pt-2 text-end text-xs leading-5 whitespace-nowrap tabular-nums"
              data-test="assistant-walkthrough-number"
            >
              {{
                row.last > row.n
                  ? t("assistant.walkthrough.stepSpan", { first: row.n, last: row.last })
                  : row.n
              }}
            </span>
            <OCollapsible
              v-if="expandable(row)"
              :model-value="expanded.includes(row.step.callId)"
              :trigger-class="ROW_CLASS"
              class="flex min-w-0 flex-col"
              @update:model-value="(value: boolean) => toggle(row.step.callId, value)"
            >
              <template #trigger="{ open: rowOpen }">
                <AssistantWalkthroughRowHead :row="row" />
                <OIcon
                  :name="rowOpen ? assistantGlyph.expand : assistantGlyph.next"
                  size="xs"
                  class="text-text-secondary shrink-0"
                  aria-hidden="true"
                />
              </template>
              <div
                class="border-border-subtle bg-surface-panel rounded-default ms-7.5 mt-1 mb-2 flex min-w-0 flex-col overflow-hidden border"
                :data-test="`assistant-walkthrough-card-${row.step.callId}`"
              >
                <div class="flex min-w-0 items-center gap-2 px-2.5 py-1.5">
                  <OText variant="meta" as="span" class="min-w-0 flex-1 truncate">
                    {{ headOf(row.step) }}
                  </OText>
                  <OButton
                    v-if="linkOf(row.step)"
                    variant="ghost-primary"
                    size="chip"
                    as="a"
                    :href="linkOf(row.step)!.href"
                    :target="opensInNewTab ? '_blank' : undefined"
                    :rel="opensInNewTab ? 'noopener noreferrer' : undefined"
                    :aria-label="newTabLabel(linkOf(row.step)!)"
                    :icon-right="assistantGlyph.newTab"
                    :class="['shrink-0', TOUCH_TARGET_CLASS]"
                    :data-test="`assistant-walkthrough-open-${row.step.callId}`"
                    @click="onOpen($event, row.step, linkOf(row.step)!)"
                  >
                    {{ linkOf(row.step)!.label }}
                  </OButton>
                </div>
                <div class="flex min-w-0 flex-col gap-2.5 px-2.5 pb-2.5">
                  <OText v-if="row.step.error" variant="meta" wrap as="p" class="break-words">
                    {{ raw(redactText(row.step.error)) }}
                  </OText>
                  <OText v-if="row.step.suggestion" variant="meta" wrap as="p" class="break-words">
                    {{ raw(redactText(row.step.suggestion)) }}
                  </OText>
                  <AssistantQueryText
                    v-if="row.step.query"
                    :text="row.step.query.text"
                    :language="row.step.query.language"
                    :label="titleOf(row.step)"
                    wrap
                    :data-test="`assistant-walkthrough-query-${row.step.callId}`"
                  />
                  <template v-if="rowsOf(row.step).length">
                    <!-- One or two records read better as label and value than as a table cut by the pane's width -->
                    <div
                      v-if="rowsOf(row.step).length <= STACKED_ROWS"
                      class="flex min-w-0 flex-col gap-2"
                      :data-test="`assistant-walkthrough-rows-${row.step.callId}`"
                    >
                      <dl
                        v-for="(record, index) in rowsOf(row.step)"
                        :key="index"
                        :class="FIELDS_CLASS"
                      >
                        <template v-for="key in columnsOf(row.step)" :key="key">
                          <dt class="text-text-secondary truncate">{{ fieldLabel(key) }}</dt>
                          <dd class="text-text-heading break-words">
                            {{ cellText(key, record[key]) }}
                          </dd>
                        </template>
                      </dl>
                    </div>
                    <AssistantResultTable
                      v-else
                      fit
                      :rows="rowsOf(row.step)"
                      :columns="columnsOf(row.step)"
                      :format="cellText"
                      :headers="
                        row.step.result?.items?.length
                          ? columnLabels(columnsOf(row.step))
                          : undefined
                      "
                      :label="t('assistant.evidence.resultsOf', { name: titleOf(row.step) })"
                      :data-test="`assistant-walkthrough-rows-${row.step.callId}`"
                    />
                  </template>
                  <dl
                    v-if="row.step.result?.fields?.length"
                    :class="FIELDS_CLASS"
                    :data-test="`assistant-walkthrough-fields-${row.step.callId}`"
                  >
                    <template v-for="[name, value] in row.step.result.fields" :key="name">
                      <dt class="text-text-secondary truncate">{{ fieldLabel(name) }}</dt>
                      <dd class="text-text-heading break-words">{{ cellText(name, value) }}</dd>
                    </template>
                  </dl>
                  <OButton
                    v-if="showAllOf(row.step)"
                    variant="outline"
                    size="chip"
                    as="a"
                    :href="showAllOf(row.step)!.href"
                    :target="opensInNewTab ? '_blank' : undefined"
                    :rel="opensInNewTab ? 'noopener noreferrer' : undefined"
                    :aria-label="newTabLabel(showAllOf(row.step)!)"
                    :icon-right="assistantGlyph.newTab"
                    :class="['self-start', TOUCH_TARGET_CLASS]"
                    :data-test="`assistant-walkthrough-show-all-${row.step.callId}`"
                    @click="onOpen($event, row.step, showAllOf(row.step)!)"
                  >
                    {{ showAllOf(row.step)!.label }}
                  </OButton>
                </div>
              </div>
            </OCollapsible>
            <span v-else tabindex="-1" data-step-row :class="ROW_CLASS">
              <AssistantWalkthroughRowHead :row="row" />
            </span>
          </li>
        </ol>
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";

import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import {
  assistantEvidenceHostKey,
  assistantWalkthroughKey,
  buildNavigationRoute,
  stepsOf,
  trailRowCount,
  trailRows,
  type AssistantWalkthroughEntry,
  type RouteTarget,
  type StepFacts,
} from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import { trackAssistant } from "@/services/assistantAnalytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { explorerOf, explorerTarget } from "@/utils/assistant/explorerRoutes";
import { redactText } from "@/utils/assistant/prompts/redact";
import { listPageOf } from "@/utils/assistant/walkthroughRoutes";
import { formatCount, formatElapsed, formatSizeFromMB } from "@/utils/formatters";

import AssistantQueryText from "./AssistantQueryText.vue";
import AssistantResultTable from "./AssistantResultTable.vue";
import { WALKTHROUGH_PANE_ID } from "./AssistantWalkthroughChip.vue";
import AssistantWalkthroughRowHead, {
  type WalkthroughRow,
} from "./AssistantWalkthroughRowHead.vue";
import {
  evaluatedWindow,
  explorerLabel,
  rangeText,
  revealStep,
  schemasVerb,
  stepDetail,
  stepLine,
  stepVerb,
} from "./evidenceText";

interface PaneLink {
  label: I18nText;
  href: string;
  route: RouteTarget;
  explorer: boolean;
}

const ROW_CLASS =
  "flex w-full min-w-0 items-center gap-2 rounded-default min-h-9 px-2! py-1.5! text-start";

const FIELDS_CLASS = "grid min-w-0 grid-cols-[7rem_minmax(0,1fr)] gap-x-2.5 gap-y-1 text-xs";

// Up to this many records show as label and value; more become a table.
const STACKED_ROWS = 2;

// Stream stats arrive in megabytes; counts are whole numbers.
const SIZE_MB_KEYS: ReadonlySet<string> = new Set([
  "stats.storage_size",
  "stats.compressed_size",
  "storage_size",
  "compressed_size",
]);
const COUNT_KEYS: ReadonlySet<string> = new Set(["stats.doc_num", "doc_num"]);
const NAME_KEYS = ["name", "title", "stream_name"];
const LONG_DECIMAL = /^-?\d+\.\d{3,}$/;

const OBJECT_KINDS = ["alert", "dashboard", "incident"] as const;

const OPEN_KEYS = {
  alert: "assistant.walkthrough.openAlert",
  dashboard: "assistant.walkthrough.openDashboard",
  incident: "assistant.walkthrough.openIncident",
} as const;

// Preview keys the app already names elsewhere; any other key shows as sent.
const FIELD_LABELS = {
  name: "common.name",
  title: "alerts.title",
  type: "common.type",
  status: "common.status",
  description: "common.description",
  severity: "alerts.incidents.severity",
  stream_type: "alerts.streamType",
  stream_name: "alerts.streamName",
  destinations: "alerts.destinationsLabel",
  folder: "alerts.folder",
  owner: "alerts.owner",
  "stats.doc_num": "logStream.docNum",
  "stats.storage_size": "logStream.storageSize",
  "stats.compressed_size": "logStream.compressedSize",
} as const;

// The breakpoint below which the pane lies over the transcript (`max-[73.75rem]` above).
const OVERLAY_QUERY = "(max-width: 73.75rem)";

const props = defineProps<{
  entry: AssistantWalkthroughEntry;
  /** What the pane covers below the breakpoint; it is inert while covered. */
  covers?: HTMLElement | null;
}>();

const emit = defineEmits<{ (e: "close"): void }>();

const { t } = useI18nTyped();
const router = useRouter();
const evidence = inject(assistantEvidenceHostKey, null);
const walkthrough = inject(assistantWalkthroughKey, null);
const expanded = ref<string[]>([]);
const root = ref<HTMLElement | null>(null);
const overlay = ref(false);
let media: MediaQueryList | null = null;

const turn = computed(() => props.entry.turn);
const org = computed(() => turn.value?.org ?? "");
const hidden = computed(() => turn.value?.hiddenByOwner === true);
const steps = computed(() => stepsOf(props.entry.message, org.value));
const stepCount = computed(() => trailRowCount(steps.value));
const headerWindow = computed(() => evaluatedWindow(steps.value));

// The trail's rows under its numbers; a run of identical finished ones reads as one, so what differs stands out.
const rows = computed<WalkthroughRow[]>(() => {
  const out: WalkthroughRow[] = [];
  trailRows(steps.value).forEach(([step, ...more], index) => {
    const row: WalkthroughRow = {
      step,
      n: index + 1,
      last: index + 1,
      folded: more.map((other) => other.callId),
      title: more.length ? schemasVerb([step, ...more], t) : titleOf(step),
      detail: more.length ? null : detailOf(step),
    };
    const previous = out.at(-1);
    if (previous && !more.length && sameStep(previous, row)) {
      previous.folded.push(step.callId);
      previous.last = row.n;
    } else out.push(row);
  });
  return out;
});

// The zone is named here once; a step's own window leaves it out, and goes when it reads the same.
const evaluated = computed<I18nText | null>(() =>
  headerWindow.value
    ? t("assistant.footer.evaluated", { range: rangeText(headerWindow.value) })
    : null,
);

// A citation's step is rung once its answer's rows are in the pane.
let revealedStep: { callId: string } | null = null;
watch(
  [() => walkthrough?.revealed.value ?? null, steps],
  ([target, list]) => {
    if (!target || target === revealedStep || !list.some((step) => step.callId === target.callId))
      return;
    revealedStep = target;
    void nextTick(() => revealStep(root.value, target.callId));
  },
  { immediate: true },
);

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
// Docked or with unsaved work the host opens links in a new tab, as the trail does.
const opensInNewTab = computed(
  () => !evidence || !turn.value?.sid || evidence.prefersNewTab() === true,
);

const syncOverlay = () => (overlay.value = !!media?.matches);

watch(
  [() => props.covers, overlay],
  ([el, on], previous) => {
    const before = previous?.[0];
    if (before && before !== el) before.removeAttribute("inert");
    // Focus left in what turns inert, or nowhere after a reload, is stranded: Escape would miss the pane.
    const active = document.activeElement;
    const stranded = on && (!active || active === document.body || !!el?.contains(active));
    el?.toggleAttribute("inert", on);
    if (stranded) root.value?.focus();
  },
  { immediate: true },
);

// A pane opened from its chip takes focus; one restored on a reload leaves it where it is.
onMounted(() => {
  media = typeof window.matchMedia === "function" ? window.matchMedia(OVERLAY_QUERY) : null;
  media?.addEventListener("change", syncOverlay);
  syncOverlay();
  root.value?.addEventListener("keydown", onKeydown);
  if (document.activeElement?.getAttribute("aria-controls") === WALKTHROUGH_PANE_ID)
    root.value?.focus();
});

onBeforeUnmount(() => {
  media?.removeEventListener("change", syncOverlay);
  root.value?.removeEventListener("keydown", onKeydown);
  props.covers?.removeAttribute("inert");
});

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  event.stopPropagation();
  requestClose();
}

// A live answer that finished with no steps took its chip away, so focus falls back to the
// composer, or to any control when a gate replaced the composer.
function requestClose(): void {
  const back =
    document.querySelector<HTMLElement>(
      `[aria-controls="${WALKTHROUGH_PANE_ID}"][aria-expanded="true"]`,
    ) ??
    props.covers?.querySelector<HTMLElement>("textarea:not([disabled])") ??
    props.covers?.querySelector<HTMLElement>("button:not([disabled]), a[href]");
  emit("close");
  void nextTick(() => back?.focus());
}

function fieldLabel(key: string): I18nText {
  const label = FIELD_LABELS[key as keyof typeof FIELD_LABELS];
  return label ? t(label) : raw(key);
}

function columnLabels(keys: string[]): Record<string, I18nText> {
  return Object.fromEntries(keys.map((key) => [key, fieldLabel(key)]));
}

// The name says which record a row is, so it leads.
function columnsOf(step: StepFacts): string[] {
  const keys = step.result?.columns?.length
    ? step.result.columns
    : Array.from(new Set(rowsOf(step).flatMap((row) => Object.keys(row))));
  const name = NAME_KEYS.find((key) => keys.includes(key));
  return name ? [name, ...keys.filter((key) => key !== name)] : keys;
}

function cellText(key: string, value: string | undefined): string {
  if (value === undefined || value === "") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  if (SIZE_MB_KEYS.has(key)) return formatSizeFromMB(n);
  if (COUNT_KEYS.has(key)) return formatCount(n);
  return LONG_DECIMAL.test(value) ? String(Number(n.toFixed(2))) : value;
}

function detailOf(step: StepFacts): I18nText | null {
  return step.state === "done" ? stepDetail(step, t, headerWindow.value) : null;
}

function sameStep(a: WalkthroughRow, b: WalkthroughRow): boolean {
  return (
    a.step.state === "done" &&
    b.step.state === "done" &&
    a.step.tool === b.step.tool &&
    a.title === b.title &&
    a.detail === b.detail
  );
}

function newTabLabel(link: PaneLink): I18nText | undefined {
  return opensInNewTab.value
    ? t("assistant.evidence.opensNewTab", { label: link.label })
    : undefined;
}

// Several schema reads share one row, as in the trail, with no one card to open.
function expandable(row: WalkthroughRow): boolean {
  const step = row.step;
  if (step.kind === "schema" && row.folded.length) return false;
  return !!(
    step.query ||
    step.error ||
    step.suggestion ||
    step.result?.items?.length ||
    step.result?.fields?.length ||
    showAllOf(step)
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
    if (step.state === "done") parts.push(t("assistant.walkthrough.results"));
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
  if (!openable.value) return null;
  const query = step.query;
  // A failed or interrupted query still opens, so the reader can fix it where it ran.
  if (query && (query.language === "sql" || query.language === "promql")) {
    const explorer = explorerOf(query);
    const route = explorerTarget(query, explorer, String(Date.now()));
    const label = t("assistant.query.open", { explorer: explorerLabel(explorer, t) });
    return { label, href: hrefOf(route), route, explorer: true };
  }
  if (step.state !== "done") return null;
  const target = step.link ? buildNavigationRoute(step.link, org.value) : null;
  const kind = OBJECT_KINDS.find((name) => name === target?.kind);
  if (target && kind) {
    const label = t(OPEN_KEYS[kind]);
    return { label, href: hrefOf(target.route), route: target.route, explorer: false };
  }
  // A cut list opens its page from Show all alone, so the header never repeats that link.
  return cutList(step) ? null : listLink(step, null);
}

function cutList(step: StepFacts): boolean {
  const result = step.result;
  return !!result?.items && result.total !== undefined && result.total > result.items.length;
}

function showAllOf(step: StepFacts): PaneLink | null {
  const total = step.result?.total;
  if (!cutList(step) || total === undefined) return null;
  const all = listLink(step, t("assistant.walkthrough.showAll", { count: formatCount(total) }));
  return all && all.href !== linkOf(step)?.href ? all : null;
}

function listLink(step: StepFacts, label: I18nText | null): PaneLink | null {
  if (!openable.value || !step.result?.items) return null;
  const list = listPageOf(step.tool, org.value, step.folder);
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
  if (opensInNewTab.value || modified || !sid || !evidence) {
    if (link.explorer && step.query)
      trackAssistant("ai_evidence_action", {
        action: "open_explorer",
        block_kind: "query",
        language: step.query.language,
      });
    else
      trackAssistant("ai_navigation", { mode: "link_card", taken: true, blocked_unsaved: false });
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
