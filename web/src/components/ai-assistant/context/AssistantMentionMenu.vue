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
    v-if="open"
    :class="[
      'bg-dropdown-bg border-dropdown-border rounded-surface max-h-80 overflow-y-auto border p-1 shadow-md',
      'md:absolute md:inset-x-0 md:bottom-full md:mb-1 md:max-w-96',
    ]"
    data-test="assistant-mention-panel"
    data-dd-privacy="mask"
  >
    <div
      :id="listboxId"
      role="listbox"
      :aria-label="t('assistant.composer.mention.title')"
      data-test="assistant-mention-menu"
      class="flex flex-col gap-1"
    >
      <div
        v-for="group in groups"
        :key="group.id"
        role="group"
        :aria-label="group.title"
        :aria-describedby="group.note ? `${listboxId}-${group.id}-note` : undefined"
        :aria-busy="group.state === 'loading' || undefined"
        :data-test="`assistant-mention-group-${group.id}`"
      >
        <div
          class="text-dropdown-label flex items-center px-3 py-1 text-xs font-semibold select-none"
          aria-hidden="true"
        >
          <span>{{ group.title }}</span>
          <span
            v-if="group.note"
            :id="`${listboxId}-${group.id}-note`"
            class="ms-auto font-normal"
            data-test="assistant-mention-group-note"
            >{{ group.note }}</span
          >
          <span
            v-else-if="group.total"
            class="ms-auto font-normal tabular-nums"
            data-test="assistant-mention-group-count"
            >{{ group.total }}</span
          >
        </div>
        <div
          v-if="group.state === 'loading'"
          class="flex flex-col gap-1 px-3 py-1"
          aria-hidden="true"
        >
          <OSkeleton type="text" class="h-4 w-2/3" />
          <OSkeleton type="text" class="h-4 w-1/2" />
        </div>
        <div
          v-for="item in group.items"
          :id="optionId(item)"
          :key="item.id"
          role="option"
          :aria-selected="item.id === activeOptionId"
          :aria-disabled="item.disabled || undefined"
          :aria-label="optionLabel(group.title, item)"
          :class="rowClass(item)"
          :data-test="
            item.action
              ? `assistant-mention-${item.action}`
              : item.disabled
                ? 'assistant-mention-no-access'
                : 'assistant-mention-option'
          "
          :data-kind="item.kind"
          :data-agent="item.agent"
          tabindex="-1"
          @mousedown.prevent
          @click="choose(item)"
          @keydown.enter.prevent="choose(item)"
        >
          <OIcon
            v-if="rowGlyph(item)"
            :name="rowGlyph(item)!"
            size="sm"
            :class="[
              'shrink-0',
              item.id === activeOptionId && !item.disabled
                ? 'text-text-heading'
                : 'text-text-secondary',
            ]"
            data-test="assistant-mention-glyph"
          />
          <span v-if="item.action === 'more' || item.action === 'retry'" class="shrink-0">{{
            item.label
          }}</span>
          <OTruncatedText
            v-else
            :class="['min-w-0 flex-1', item.code ? 'font-mono' : '']"
            data-test="assistant-mention-label"
          >
            <template v-for="(part, n) in labelParts(item)" :key="n">
              <mark v-if="part.hit" :class="MATCH_CLASS">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
          </OTruncatedText>
          <OTruncatedText
            v-if="item.secondary && !item.agent"
            :class="[
              'text-xs',
              item.action ? 'min-w-0 flex-1 text-end' : 'max-w-1/2 shrink-0',
              item.id === activeOptionId ? '' : 'text-text-secondary',
            ]"
            data-test="assistant-mention-secondary"
            >{{ item.secondary }}</OTruncatedText
          >
          <OTooltip v-if="item.disabled && item.secondary" :content="item.secondary" side="right" />
        </div>
      </div>
    </div>
    <p
      v-if="empty"
      class="text-text-secondary px-3 py-2 text-sm"
      data-test="assistant-mention-empty"
    >
      {{ t("assistant.composer.mention.empty", { q: query }) }}
    </p>
  </div>
</template>

<script lang="ts">
import type { AgentId, ChipKind, ContextChip, RouteTarget, Sid } from "@/composables/assistant";
import type { PageContext } from "@/composables/contextProviders/types";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import type { I18nText } from "@/types/i18n";

/** One choice of the `@` menu; Show all and Retry carry an action (CT-05 AC 2, 4, 11). */
export interface MentionOption {
  id: string;
  kind: ChipKind;
  label: I18nText;
  secondary?: I18nText;
  chip?: ContextChip;
  action?: MentionAction;
  groupId?: string;
  /** No access: shown, never chosen. */
  disabled?: boolean;
  /** An Agents row: it sets who answers and adds no chip. */
  agent?: AgentId;
  glyph?: IconName;
  /** Names read as identifiers, in the mono face. */
  code?: boolean;
}

/** An action row of the menu: Show all and Retry act in place, an agent row sets who answers. */
export type MentionAction = "more" | "retry" | "agent";

export interface AssistantMentionMenuProps {
  open: boolean;
  /** The text typed after `@`. */
  query: string;
  org: string;
  listboxId: string;
  /** The chat this menu's composer writes to; a floating chat is not the active one. */
  sid: Sid | null;
  /** Lists context only; Home picks the agent with its own chip. */
  hideAgents?: boolean;
  /** The page the composer reads; its streams lead the menu. */
  page?: Pick<PageContext, "selectedStreams" | "streamType"> | null;
}

/** At most this many options per group before "Show all", with no query typed. */
export const MENTION_GROUP_LIMIT = 2;

/** With a query the list is short already, so a group shows more of what matched. */
export const MENTION_SEARCH_LIMIT = 8;

export const MAX_MENTION_TERM = 100;

const MATCH_CLASS = "text-text-heading bg-transparent font-semibold";

const STREAM_TYPES = ["logs", "metrics", "traces"] as const;
</script>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed, nextTick, reactive, ref, watch } from "vue";

import { agentGlyph, chipGlyph } from "@/components/ai-assistant/common/glyphs";
import { sharedAgentPolicy } from "@/components/ai-assistant/agents/agentClause";
import { announceComposer } from "@/components/ai-assistant/composer/composerUi";
import { highlightParts, type TextPart } from "@/components/ai-assistant/history/chatSearch";
import {
  readRecentMentions,
  shortLabelFor,
  useAssistantCapability,
  useAssistantStore,
} from "@/composables/assistant";
import {
  agentMatches,
  agentName,
  agentReason,
  rosterOffersChoice,
} from "@/composables/assistant/pure";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { alertsListQuery } from "@/services/alerts.queries";
import { dashboardsSearchQuery } from "@/services/dashboards.queries";
import { pipelinesQuery } from "@/services/pipelines.queries";
import { streamNameListQuery } from "@/services/stream.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import { isUserDataStream, type StreamOwnership } from "@/utils/internalStreams";

type GroupState = "loading" | "ready" | "forbidden" | "error";

interface Group {
  id: string;
  title: I18nText;
  kind: I18nText;
  state: GroupState;
  /** The options, then the Show all, Retry or no-access row, all in the ↑/↓ cycle. */
  items: MentionOption[];
  retry?: () => void;
  /** How many the group holds; the header's right-hand count. */
  total?: number;
  /** What every row shares, said once in the header in place of the count. */
  note?: I18nText;
  /** The closest match to a typed query, which orders the groups. */
  best?: MentionOption;
}

const props = defineProps<AssistantMentionMenuProps>();

const emit = defineEmits<{
  (e: "select", option: MentionOption): void;
  (e: "close"): void;
}>();

const { t } = useI18nTyped();
const store = useAssistantStore();
const capability = useAssistantCapability();
const active = ref(0);
const expanded = reactive(new Set<string>());
const recentChips = ref<ContextChip[]>([]);
const enabled = computed(() => props.open && !!props.org);

// Existing list queries, fetched only while the menu is open (`40` §5).
const streams = STREAM_TYPES.map((type) =>
  useQuery(computed(() => ({ ...streamNameListQuery(props.org, type), enabled: enabled.value }))),
);
// A typed mention searches every folder by its longest term; a bare one lists every folder's first dashboards.
const titleTerm = computed(() =>
  props.query
    .trim()
    .split(/[\s_.-]+/)
    .reduce((longest, term) => (term.length > longest.length ? term : longest), ""),
);
const termTooLong = computed(() => titleTerm.value.length > MAX_MENTION_TERM);
const dashboards = useQuery(
  computed(() => ({
    ...dashboardsSearchQuery(props.org, titleTerm.value),
    // A term past any title's length matches nothing, and would only bloat the search URL.
    enabled: enabled.value && !termTooLong.value,
  })),
);
// No folder lists the alerts of every folder.
const alerts = useQuery(
  computed(() => ({ ...alertsListQuery(props.org, ""), enabled: enabled.value })),
);
const pipelines = useQuery(
  computed(() => ({ ...pipelinesQuery(props.org), enabled: enabled.value })),
);

watch(
  () => [props.open, props.query],
  () => {
    active.value = 0;
    if (!props.open) expanded.clear();
  },
);

// Read on every open, so a pick made in another chat or tab is listed.
watch(
  () => props.open,
  (open) => {
    const key = store.state.userOrgKey;
    if (open) recentChips.value = key ? readRecentMentions(key) : [];
  },
  { immediate: true },
);

// Every typed term must occur somewhere in the name, so `digests` and `cart err` find mid-name matches (BUG-015).
const terms = computed(() =>
  props.query
    .trim()
    .toLowerCase()
    .split(/[\s_.-]+/)
    .filter(Boolean),
);
// A stream's type is part of its name; a dashboard's folder or an alert's stream beside a name never matches.
const matches = (option: MentionOption) => {
  const hay =
    `${option.label} ${option.kind === "stream" ? (option.secondary ?? "") : ""}`.toLowerCase();
  return terms.value.every((term) => hay.includes(term));
};
const typed = computed(() => props.query.trim().toLowerCase());
// Only the name ranks: a match on the secondary alone (a stream's type, an alert's folder) comes last.
const rankOf = (option: MentionOption): number => {
  const name = String(option.label).toLowerCase();
  if (name === typed.value) return 0;
  if (name.startsWith(typed.value)) return 1;
  if (name.includes(typed.value)) return 2;
  return terms.value.every((term) => name.includes(term)) ? 3 : 4;
};
// Within a rank the shorter name is the closer match; a stable sort keeps the source order after that.
const closer = (a: MentionOption, b: MentionOption): number =>
  rankOf(a) - rankOf(b) || String(a.label).length - String(b.label).length;

const streamOptions = computed<MentionOption[]>(() =>
  STREAM_TYPES.flatMap((type, index) =>
    namesOf(userRowsOf(streams[index].data.value, type)).map((name) =>
      option(
        "stream",
        `${type}:${name}`,
        raw(name),
        raw(type),
        {
          id: name,
          stream: name,
          streamType: type,
        },
        name,
      ),
    ),
  ),
);

const dashboardOptions = computed<MentionOption[]>(() =>
  listOf(dashboards.data.value).flatMap((row) => {
    const id = stringOf(row.dashboard_id ?? row.dashboardId);
    const title = stringOf(row.title) ?? id;
    const folder = stringOf(row.folderName ?? row.folder_name);
    const folderId = stringOf(row.folder_id ?? row.folderId);
    return id && title
      ? [
          option(
            "panel",
            id,
            raw(title),
            folder ? raw(folder) : undefined,
            { id, type: "dashboard", ...(folderId && { folder: folderId }) },
            stringOf(row.title),
          ),
        ]
      : [];
  }),
);

// Alerts of one name differ only by folder, so the folder is shown and the route opens the right one.
const alertOptions = computed<MentionOption[]>(() =>
  listOf(alerts.data.value).flatMap((row) => {
    const id = stringOf(row.alert_id ?? row.id);
    const name = stringOf(row.name) ?? id;
    if (!id || !name) return [];
    const where = [stringOf(row.folder_name), stringOf(row.stream_name)]
      .filter(Boolean)
      .join(" · ");
    const route: RouteTarget = {
      name: "alertDetail",
      params: { alert_id: id },
      query: { folder: stringOf(row.folder_id) ?? "default" },
    };
    return [
      option(
        "alert",
        id,
        raw(name),
        where ? raw(where) : undefined,
        { id, route },
        stringOf(row.name),
      ),
    ];
  }),
);

const pipelineOptions = computed<MentionOption[]>(() =>
  listOf(pipelines.data.value).flatMap((row) => {
    const id = stringOf(row.pipeline_id ?? row.id);
    const name = stringOf(row.name) ?? id;
    return id && name
      ? [option("pipeline_node", id, raw(name), undefined, { id }, stringOf(row.name))]
      : [];
  }),
);

// The page's streams as the Streams group lists them, so an internal or unknown name is never offered.
const pageOptions = computed<MentionOption[]>(() => {
  const names = new Set(props.page?.selectedStreams ?? []);
  const type = props.page?.streamType ?? "logs";
  return streamOptions.value
    .filter((item) => item.chip?.ref?.streamType === type && names.has(item.chip.ref.stream ?? ""))
    .map((item) => ({ ...item, id: `page:${item.id}` }));
});

// A pick listed under On this page shows there only.
const recentOptions = computed<MentionOption[]>(() => {
  const onPage = new Set(pageOptions.value.map((item) => item.chip?.id));
  return recentChips.value
    .filter((chip) => !onPage.has(chip.id))
    .map((chip) => ({
      id: `recent:${chip.id}`,
      kind: chip.kind,
      label: chip.label,
      ...(chip.secondary && { secondary: chip.secondary }),
      chip,
      code: chip.kind === "stream",
    }));
});

// The menu's own filter, not `group()`'s: a purpose line must never match (MULTI-AGENT-02 AC 2).
const agentGroup = computed<Group[]>(() => {
  const roster = capability.value.agents;
  if (props.hideAgents || !rosterOffersChoice(roster)) return [];
  const shared = sharedAgentPolicy(roster, t);
  const items = (roster ?? []).flatMap((agent): MentionOption[] => {
    const label = agentName(agent.id, t);
    if (!agentMatches(agent.id, String(label), props.query)) return [];
    const reason = agentReason(agent, store.agentRefusal(agent.id), t);
    return [
      {
        id: `agent:${agent.id}`,
        kind: "field",
        label,
        action: "agent",
        agent: agent.id,
        glyph: agentGlyph[agent.id],
        // Names only (K10): an unavailable agent says why in its tooltip and accessible name.
        secondary: reason ?? undefined,
        ...(reason && { disabled: true }),
      },
    ];
  });
  const title = t("assistant.composer.mention.group.agents");
  return [
    {
      id: "agents",
      title,
      kind: title,
      state: "ready",
      items,
      total: items.length,
      ...(shared && { note: shared }),
    },
  ];
});

const groups = computed<Group[]>(() =>
  [
    listGroup("page", t("assistant.composer.mention.group.page"), pageOptions.value),
    listGroup(
      "recent",
      t("assistant.composer.mention.group.recent"),
      terms.value.length ? [] : recentOptions.value,
    ),
    ...byClosest([
      group(
        "streams",
        t("assistant.composer.mention.group.streams"),
        t("assistant.composer.mention.kind.streams"),
        stateOf(streams),
        streamOptions.value,
        () => streams.forEach((q) => void q.refetch()),
      ),
      group(
        "dashboards",
        t("assistant.composer.mention.group.dashboards"),
        t("assistant.composer.mention.kind.dashboards"),
        termTooLong.value ? "ready" : stateOf([dashboards]),
        dashboardOptions.value,
        () => void dashboards.refetch(),
      ),
      group(
        "alerts",
        t("assistant.composer.mention.group.alerts"),
        t("assistant.composer.mention.kind.alerts"),
        stateOf([alerts]),
        alertOptions.value,
        () => void alerts.refetch(),
      ),
      group(
        "pipelines",
        t("assistant.composer.mention.group.pipelines"),
        t("assistant.composer.mention.kind.pipelines"),
        stateOf([pipelines]),
        pipelineOptions.value,
        () => void pipelines.refetch(),
      ),
    ]),
    ...agentGroup.value,
  ].filter(
    (g) =>
      (g.state !== "ready" || g.items.length > 0) && (g.id !== "pipelines" || !!terms.value.length),
  ),
);

// A disabled agent stays in the ↑/↓ cycle, so Enter on it can read its reason (MULTI-AGENT-02 AC 6).
const flat = computed(() =>
  groups.value.flatMap((g) => g.items.filter((item) => !item.disabled || item.action === "agent")),
);
const results = computed(
  () => flat.value.filter((item) => !item.action || item.action === "agent").length,
);
const empty = computed(() => groups.value.every((g) => g.state === "ready") && results.value === 0);

// A space no longer ends a mention, so words that match nothing end it here; one word says "Nothing matches".
watch(
  () => props.open && /\s/.test(props.query) && empty.value,
  (unmatched) => {
    if (unmatched) emit("close");
  },
  { immediate: true },
);

// Show all and Retry act in place; an option is handed to the composer.
function choose(item: MentionOption): void {
  if (item.action === "agent") return chooseAgent(item);
  if (item.disabled) return;
  if (item.action === "more" && item.groupId) {
    expanded.add(item.groupId);
    return;
  }
  if (item.action === "retry") {
    groups.value.find((g) => g.id === item.groupId)?.retry?.();
    return;
  }
  emit("select", item);
}
const activeOptionId = computed(() => flat.value[active.value]?.id ?? null);

// Focus stays in the textbox, so the browser never scrolls the active row in by itself.
watch(activeOptionId, () => {
  const current = flat.value[active.value];
  if (!current) return;
  const first = active.value === 0;
  void nextTick(() => {
    const row = document.getElementById(optionId(current));
    // The first row scrolls to the very top so its group header shows too.
    if (first) row?.closest('[data-test="assistant-mention-panel"]')?.scrollTo?.({ top: 0 });
    else row?.scrollIntoView?.({ block: "nearest" });
  });
});

// The composer strips the `@…` token on `select`; the sentence here replaces its "added" one in the same tick.
function chooseAgent(item: MentionOption): void {
  const target = props.sid;
  if (item.disabled) {
    if (target && item.secondary) announceComposer(target, item.secondary);
    return;
  }
  emit("select", item);
  if (!target || !item.agent) return;
  store.pickAgent(target, item.agent, "mention");
  announceComposer(target, t("assistant.agent.announceChosen", { agent: item.label }));
}

function group(
  id: string,
  title: I18nText,
  kind: I18nText,
  state: GroupState,
  all: MentionOption[],
  retry?: () => void,
): Group {
  const found = all.filter(matches);
  if (terms.value.length > 0) found.sort(closer);
  const limit = terms.value.length > 0 ? MENTION_SEARCH_LIMIT : MENTION_GROUP_LIMIT;
  const shown = expanded.has(id) ? found : found.slice(0, limit);
  const extra = (action: "more" | "retry", label: I18nText): MentionOption => ({
    id: `${action}:${id}`,
    kind: "field",
    label,
    action,
    groupId: id,
  });
  const items: MentionOption[] =
    state === "ready"
      ? [
          ...shown,
          ...(found.length > shown.length
            ? [extra("more", t("assistant.composer.mention.showAll"))]
            : []),
        ]
      : state === "error"
        ? [extra("retry", t("assistant.composer.mention.retry", { kind }))]
        : state === "forbidden"
          ? [
              {
                id: `none:${id}`,
                kind: "field",
                label: t("assistant.composer.mention.noAccess", { kind }),
                disabled: true,
              },
            ]
          : [];
  const ready = state === "ready";
  return {
    id,
    title,
    kind,
    state,
    items,
    retry,
    total: ready ? found.length : 0,
    best: ready ? found[0] : undefined,
  };
}

// A typed query leads with the group of the closest match; a group with no match yet stays after the rest.
function byClosest(list: Group[]): Group[] {
  if (terms.value.length === 0) return list;
  const has = (g: Group) => (g.best ? 0 : 1);
  return [...list].sort(
    (a, b) => has(a) - has(b) || (a.best && b.best ? closer(a.best, b.best) : 0),
  );
}

// On this page and Recent hold a few rows each, so they show whole, never behind Show all.
function listGroup(id: string, title: I18nText, all: MentionOption[]): Group {
  const items = all.filter(matches);
  return { id, title, kind: title, state: "ready", items, total: items.length };
}

function option(
  kind: ChipKind,
  key: string,
  label: I18nText,
  secondary: I18nText | undefined,
  ref: {
    id: string;
    type?: string;
    stream?: string;
    streamType?: string;
    folder?: string;
    route?: RouteTarget;
  },
  name: string | null,
): MentionOption {
  const short = shortLabelFor(kind, name);
  const chip: ContextChip = {
    id: `mention:${kind}:${key}`,
    kind,
    label,
    ...(short && { short }),
    ...(secondary && { secondary }),
    ref: { type: ref.type ?? kind, org: props.org, ...ref },
    sizeBytes: label.length,
    provenance: "mention",
    sent: "whitelist",
  };
  return {
    id: chip.id,
    kind,
    label,
    ...(secondary && { secondary }),
    chip,
    code: kind === "stream",
  };
}

function stateOf(
  queries: { isPending: { value: boolean }; error: { value: unknown } }[],
): GroupState {
  const failed = queries.find((q) => q.error.value);
  if (failed) {
    const status = (failed.error.value as { response?: { status?: number } } | null)?.response
      ?.status;
    return status === 403 ? "forbidden" : "error";
  }
  return queries.some((q) => q.isPending.value) ? "loading" : "ready";
}

function listOf(data: unknown): Record<string, unknown>[] {
  return Array.isArray(data)
    ? data.filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
    : [];
}

function userRowsOf(data: unknown, type: string): Record<string, unknown>[] {
  return listOf(data).filter((row) => isUserDataStream(row as StreamOwnership, type));
}

function namesOf(data: unknown): string[] {
  return listOf(data).flatMap((row) => (stringOf(row.name) ? [String(row.name)] : []));
}

function stringOf(value: unknown): string | null {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value.trim() ? value : null;
}

function rowClass(item: MentionOption): string[] {
  const active = item.id === activeOptionId.value;
  const link = item.action === "more" || item.action === "retry";
  const tone = link
    ? "text-text-link"
    : active
      ? "text-text-heading"
      : item.disabled
        ? "text-text-secondary"
        : "text-text-body";
  return [
    "rounded-default flex min-h-8 items-center gap-2 px-3 py-1.5 max-md:min-h-11 pointer-coarse:min-h-11",
    "transition-colors duration-(--duration-control) ease-(--ease-control)",
    link ? "ps-9 text-xs font-medium" : "text-sm",
    !link && !rowGlyph(item) ? "ps-9" : "",
    item.disabled ? "cursor-not-allowed" : "cursor-pointer",
    tone,
    active ? "bg-dropdown-item-hover-bg" : item.disabled ? "" : "hover:bg-dropdown-item-hover-bg",
  ];
}

// Every chosen row carries its kind's glyph so groups read apart at a glance; Show all and Retry stay text.
function rowGlyph(item: MentionOption): IconName | undefined {
  if (item.glyph) return item.glyph;
  if (item.action || item.disabled) return undefined;
  return chipGlyph[item.kind];
}

// Longest term first, so a shorter term never splits a longer one's match; Show all, Retry and No access name nothing.
function labelParts(item: MentionOption): TextPart[] {
  let parts: TextPart[] = [{ text: String(item.label), hit: false }];
  if (!item.chip && !item.agent) return parts;
  for (const term of [...terms.value].sort((a, b) => b.length - a.length))
    parts = parts.flatMap((part) => (part.hit ? [part] : highlightParts(part.text, term)));
  return parts;
}

// A disabled row's reason is in its tooltip, so the name carries it for screen readers too.
function optionLabel(group: I18nText, item: MentionOption): I18nText {
  if (item.action === "agent")
    return item.disabled && item.secondary
      ? t("assistant.composer.mention.optionName", { group: item.label, label: item.secondary })
      : item.label;
  return item.action ? item.label : optionName(group, item);
}

// Two streams of one name differ only by type, so the shown type is part of the name.
function optionName(group: I18nText, item: MentionOption): I18nText {
  const name = t("assistant.composer.mention.optionName", { group, label: item.label });
  return item.secondary
    ? t("assistant.composer.mention.optionName", { group: name, label: item.secondary })
    : name;
}

// Each other character, `_` included, becomes its code point, so `app.log` and `app_log` never share an id.
function optionId(option: MentionOption): string {
  const safe = option.id.replace(/[^a-zA-Z0-9-]/g, (c) => `_${c.codePointAt(0)!.toString(16)}_`);
  return `${props.listboxId}-${safe}`;
}

defineExpose({
  /** ↑/↓ from the textbox (the textbox keeps focus, CT-05 AC 1). */
  move(delta: number) {
    const count = flat.value.length;
    if (count > 0) active.value = (active.value + delta + count) % count;
  },
  /** Home/End from the textbox: the first or last option, as in a listbox. */
  edge(to: "first" | "last") {
    if (flat.value.length > 0) active.value = to === "first" ? 0 : flat.value.length - 1;
  },
  /** The option Enter picks; `null` when nothing matches, so Enter inserts nothing (CT-05 AC 5). */
  current: () => flat.value[active.value] ?? null,
  /** Runs Enter on the highlighted row: an option is selected, Show all and Retry act in place. */
  choose,
  activeId: computed(() => {
    const current = flat.value[active.value];
    return current ? optionId(current) : undefined;
  }),
  /** How many choices the query leaves, for the composer's announcement (U7). */
  results,
  empty,
  /** A group still loading would change the count, so the count waits for it (V3). */
  loading: computed(() => groups.value.some((group) => group.state === "loading")),
});
</script>
