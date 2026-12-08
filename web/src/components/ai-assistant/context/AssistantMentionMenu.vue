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
            >{{ countOf(group) }}</span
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
            truncate="middle"
            :text="String(item.label)"
            :focusable="false"
            :marks="item.chip || item.agent ? terms : []"
            :mark-class="MATCH_CLASS"
            :class="['min-w-0 flex-1', item.code ? 'font-mono' : '']"
            data-test="assistant-mention-label"
          />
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

/** The longest query the resources search accepts; a longer one cannot match a name. */
export const MAX_MENTION_QUERY = 256;

const MATCH_CLASS = "text-text-heading bg-transparent font-semibold";

const STREAM_TYPES = ["logs", "metrics", "traces"] as const;
</script>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, reactive, ref, toRef, watch } from "vue";
import { useStore } from "vuex";

import { agentGlyph, chipGlyph } from "@/components/ai-assistant/common/glyphs";
import { sharedAgentPolicy } from "@/components/ai-assistant/agents/agentClause";
import { announceComposer } from "@/components/ai-assistant/composer/composerUi";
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
import { retryable, useResourceSearch } from "@/composables/useResourceSearch";
import type { ResourceHit, ResourceKind, ResourceSearchResponse } from "@/ts/interfaces/resources";
import { raw, useI18nTyped } from "@/types/i18n";
import { isUserDataStreamName } from "@/utils/internalStreams";

type GroupState = "loading" | "ready" | "error";

interface Group {
  id: string;
  title: I18nText;
  kind: I18nText;
  state: GroupState;
  /** The options, then the Show all or Retry row, all in the ↑/↓ cycle. */
  items: MentionOption[];
  retry?: () => void;
  /** How many the group holds; the header's right-hand count. */
  total?: number;
  /** The server holds more than `total`. */
  more?: boolean;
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
// Set once the arrows move the highlight; until then each answer highlights its first, closest row.
let chosen = false;
const expanded = reactive(new Set<string>());
const recentChips = ref<ContextChip[]>([]);
const vuex = useStore();

const MENTION_KINDS: ResourceKind[] = ["stream", "dashboard", "alert", "pipeline"];
const kinds = ref<ResourceKind[]>(MENTION_KINDS);
const subject = computed<string>(() => vuex.state.userInfo?.email ?? "");
// The server ANDs whitespace-separated words, so `-`, `_` and `.` split words as they do in names.
const searchText = computed(() => normalizeName(props.query.replace(/[-_.]+/g, " ")));
const words = computed(() => searchText.value.split(" ").filter(Boolean));
const search = useResourceSearch({
  open: computed(() => props.open && [...searchText.value].length <= MAX_MENTION_QUERY),
  org: toRef(props, "org"),
  subject,
  query: searchText,
  picked: kinds,
  kinds,
  limit: computed(() => (expanded.size > 0 ? 100 : 20)),
});

watch(
  () => [props.open, props.query],
  () => {
    active.value = 0;
    chosen = false;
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

// Between keystrokes the last answer stays up, narrowed to the new text, so the list never empties and refills.
const held = ref<ResourceSearchResponse | null>(null);
watch(
  () => search.data.value,
  (data) => {
    if (data) held.value = data;
  },
);
watch(
  () => [props.open, props.org, subject.value],
  () => {
    held.value = null;
  },
);
// A failed search shows its Retry rows or nothing, never an older answer.
const response = computed(() =>
  search.error.value ? undefined : (search.data.value ?? held.value ?? undefined),
);

// A kind still indexing answers `loading`; it is asked again each second until it settles.
const indexing = computed(
  () => search.data.value?.sources.filter((s) => s.reason === "loading").map((s) => s.type) ?? [],
);
let indexingTimer: ReturnType<typeof setTimeout> | undefined;
watch(indexing, (pending) => {
  clearTimeout(indexingTimer);
  if (pending.length) indexingTimer = setTimeout(() => void search.retryFailed(pending), 1000);
});
onScopeDispose(() => clearTimeout(indexingTimer));

const optionsOf = (kind: ResourceKind): MentionOption[] => {
  const narrow = !search.data.value;
  return (response.value?.hits ?? []).flatMap((hit) =>
    hit.type === kind && (!narrow || nameMatches(hit.name, words.value)) ? optionOf(hit) : [],
  );
};

// The search lists the first hits only, so the page's streams are built from their names, internal ones left out.
const pageOptions = computed<MentionOption[]>(() => {
  const type = STREAM_TYPES.find((known) => known === (props.page?.streamType ?? "logs"));
  if (!type) return [];
  return (props.page?.selectedStreams ?? []).flatMap((name) => {
    if (!isUserDataStreamName(props.org, name, type)) return [];
    const ref = { id: name, stream: name, streamType: type };
    const item = option("stream", `${type}:${name}`, raw(name), raw(type), ref, name);
    return [{ ...item, id: `page:${item.id}` }];
  });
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
    ...byClosest([
      listGroup("page", t("assistant.composer.mention.group.page"), pageOptions.value),
      listGroup(
        "recent",
        t("assistant.composer.mention.group.recent"),
        terms.value.length ? [] : recentOptions.value,
      ),
      group(
        "streams",
        "stream",
        t("assistant.composer.mention.group.streams"),
        t("assistant.composer.mention.kind.streams"),
      ),
      group(
        "dashboards",
        "dashboard",
        t("assistant.composer.mention.group.dashboards"),
        t("assistant.composer.mention.kind.dashboards"),
      ),
      group(
        "alerts",
        "alert",
        t("assistant.composer.mention.group.alerts"),
        t("assistant.composer.mention.kind.alerts"),
      ),
      group(
        "pipelines",
        "pipeline",
        t("assistant.composer.mention.group.pipelines"),
        t("assistant.composer.mention.kind.pipelines"),
      ),
    ]),
    ...agentGroup.value,
  ].filter(
    (g) =>
      (g.state !== "ready" || g.items.length > 0) && (g.id !== "pipelines" || !!words.value.length),
  ),
);

// A disabled agent stays in the ↑/↓ cycle, so Enter on it can read its reason (MULTI-AGENT-02 AC 6).
const flat = computed(() =>
  groups.value.flatMap((g) => g.items.filter((item) => !item.disabled || item.action === "agent")),
);
const results = computed(
  () => flat.value.filter((item) => !item.action || item.action === "agent").length,
);
const loading = computed(
  () => search.pending.value || groups.value.some((group) => group.state === "loading"),
);
const empty = computed(
  () =>
    !loading.value && groups.value.every((group) => group.state !== "error") && results.value === 0,
);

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

// A re-ranked answer keeps a row the arrows picked; one that drops it falls back to the first row.
watch(flat, (items, previous) => {
  const id = chosen ? previous?.[active.value]?.id : undefined;
  const index = items.findIndex((item) => item.id === id);
  active.value = index >= 0 ? index : 0;
});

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

function group(id: string, resource: ResourceKind, title: I18nText, kind: I18nText): Group {
  const found = optionsOf(resource);
  if (terms.value.length > 0) found.sort(closer);
  const state = stateOf(resource, found.length);
  const limit = words.value.length > 0 ? MENTION_SEARCH_LIMIT : MENTION_GROUP_LIMIT;
  const shown = expanded.has(id) ? found : found.slice(0, limit);
  const more = response.value?.sources.find((s) => s.type === resource)?.has_more === true;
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
          ...(found.length > shown.length || (more && !expanded.has(id))
            ? [extra("more", t("assistant.composer.mention.showAll"))]
            : []),
        ]
      : state === "error"
        ? [extra("retry", t("assistant.composer.mention.retry", { kind }))]
        : [];
  const retry = () => void (search.error.value ? search.refetch() : search.retryFailed([resource]));
  const ready = state === "ready";
  return {
    id,
    title,
    kind,
    state,
    items,
    retry,
    total: ready ? found.length : 0,
    more,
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
  if (terms.value.length > 0) items.sort(closer);
  return { id, title, kind: title, state: "ready", items, total: items.length, best: items[0] };
}

// A kind the user may not read lists nothing; one that answered incompletely offers Retry.
function stateOf(kind: ResourceKind, found: number): GroupState {
  const error = search.error.value as { response?: { status?: number } } | null;
  if (error) return error.response?.status === 403 ? "ready" : "error";
  if (!search.data.value)
    return search.pending.value && (!held.value || found === 0) ? "loading" : "ready";
  const source = search.data.value.sources.find((s) => s.type === kind);
  if (source?.reason === "loading") return "loading";
  return source && retryable(source) ? "error" : "ready";
}

// Chip ids and refs must hold the keys applyMentions reads into the request context.
function optionOf(hit: ResourceHit): MentionOption[] {
  switch (hit.type) {
    case "stream": {
      const { stream_type: type, stream_name: name } = hit.route_ref;
      if (!isUserDataStreamName(props.org, name, type)) return [];
      const ref = { id: name, stream: name, streamType: type };
      return [option("stream", `${type}:${name}`, raw(name), raw(type), ref, name)];
    }
    case "dashboard": {
      const id = hit.route_ref.dashboard_id;
      const folder = hit.route_ref.folder_id || hit.folder_id;
      const ref = { id, type: "dashboard", ...(folder && { folder }) };
      return [option("panel", id, raw(nameOf(hit) ?? id), folderOf(hit), ref, nameOf(hit))];
    }
    // Alerts of one name differ only by folder, so the folder is shown and the route opens the right one.
    case "alert": {
      const id = hit.route_ref.alert_id;
      const route: RouteTarget = {
        name: "alertDetail",
        params: { alert_id: id },
        query: {
          org_identifier: props.org,
          folder: hit.route_ref.folder_id || hit.folder_id || "default",
        },
      };
      const ref = { id, route };
      return [option("alert", id, raw(nameOf(hit) ?? id), folderOf(hit), ref, nameOf(hit))];
    }
    case "pipeline": {
      const id = hit.route_ref.pipeline_id;
      return [option("pipeline_node", id, raw(nameOf(hit) ?? id), undefined, { id }, nameOf(hit))];
    }
    default:
      return [];
  }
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

// Mirrors the server's word-prefix and substring tiers (resources/matching.rs) on an already-held answer.
function nameMatches(name: string, terms: string[]): boolean {
  const normalized = normalizeName(name);
  const query = terms.join(" ");
  if (!query || normalized.includes(query)) return true;
  const starts = [...normalized.matchAll(/(?:^|[\s\-_./])([^\s\-_./])/g)].map(
    (match) => match.index! + match[0].length - 1,
  );
  return terms.every((term) => starts.some((start) => normalized.startsWith(term, start)));
}

function normalizeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
}

function nameOf(hit: ResourceHit): string | null {
  return hit.name.trim() ? hit.name : null;
}

function folderOf(hit: ResourceHit): I18nText | undefined {
  return hit.folder_name?.trim() ? raw(hit.folder_name) : undefined;
}

function countOf(group: Group): string {
  return group.more ? `${group.total}+` : String(group.total);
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
    chosen = count > 0;
  },
  /** Home/End from the textbox: the first or last option, as in a listbox. */
  edge(to: "first" | "last") {
    if (flat.value.length > 0) active.value = to === "first" ? 0 : flat.value.length - 1;
    chosen = flat.value.length > 0;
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
  loading,
});
</script>
