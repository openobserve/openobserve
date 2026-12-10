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
  <component
    :is="tag"
    :role="tag === 'div' ? 'listitem' : undefined"
    :class="[
      'group/row rounded-default relative flex min-w-0 items-center gap-1 ring-inset',
      'transition-colors motion-reduce:transition-none',
      current
        ? 'bg-assistant-primary/8 ring-assistant-primary/30 ring-1'
        : 'hover:bg-surface-subtle focus-within:bg-surface-subtle',
      menuOpen && !current && 'bg-surface-subtle',
    ]"
    :aria-busy="pending ? 'true' : undefined"
    :data-sid="row.sid"
    :data-current="current ? '' : undefined"
    :data-menu-open="menuOpen ? '' : undefined"
    data-test="assistant-history-item"
    @pointerenter="arm"
    @focusin="arm"
    @touchstart.passive="arm"
  >
    <div v-if="renaming" class="min-w-0 flex-1 py-1 ps-1.5 pe-1">
      <OInput
        ref="renameInput"
        :model-value="draft"
        size="sm"
        :aria-label="t('assistant.thread.renameLabel')"
        :help-text="draft.length >= COUNTER_FROM ? counter : undefined"
        data-test="assistant-history-rename"
        @update:model-value="setDraft"
        @keydown="onRenameKey"
        @blur="commitRename()"
      />
    </div>
    <OContextMenu v-else :disabled="readonly || !!pending || !actions.length">
      <template #trigger>
        <OButton
          ref="button"
          variant="ghost"
          size="sm"
          block
          :tabindex="tabbable ? 0 : -1"
          :aria-current="current ? 'true' : undefined"
          :class="[
            'h-auto! min-h-8 min-w-0 flex-1 justify-start! px-0! py-1.5 ps-3! pe-2! text-start max-md:min-h-11 pointer-coarse:min-h-11',
            'hover:bg-transparent! active:bg-transparent!',
            actions.length && !showTime && (canPin ? RESERVE_CLASS.pin : RESERVE_CLASS.menu),
          ]"
          data-test="assistant-history-row"
          :aria-disabled="org ? 'true' : undefined"
          @click="choose"
          @keydown="onRowKey"
        >
          <span class="flex min-w-0 flex-1 items-center gap-2">
            <span class="flex min-w-0 flex-1 flex-col">
              <!-- The row is a button, whose nowrap would stop the 2-line clamp from wrapping or showing its ellipsis -->
              <OTruncatedText
                :class="[
                  'min-w-12 text-sm leading-5',
                  current ? 'text-text-heading font-medium' : 'text-text-body',
                  !compact && 'wrap-break-word whitespace-normal',
                ]"
                :lines="compact ? 1 : 2"
                :tooltip="false"
                >{{ shownTitle }}</OTruncatedText
              >
              <OText v-if="org" variant="meta" as="span" data-test="assistant-history-row-org">
                {{ org }}
              </OText>
            </span>
            <span
              v-if="visibility"
              class="sr-only"
              :data-visibility="visibility"
              data-test="assistant-history-row-shared"
              >,
              {{
                visibility === "public"
                  ? t("assistant.history.sharedPublic")
                  : t("assistant.share.sharedOrg")
              }}</span
            >
            <!-- The button is named by its content; this keeps the spoken parts apart. -->
            <span v-if="pending || status || drafted" class="sr-only">, </span>
            <template v-if="pending">
              <OSpinner size="xs" />
              <OText variant="meta" data-test="assistant-history-row-pending">{{
                pendingText
              }}</OText>
            </template>
            <template v-else>
              <span
                v-if="status && status !== 'draft'"
                class="sr-only"
                :aria-live="status === 'answering' ? 'polite' : undefined"
                :data-status="status"
                data-test="assistant-history-row-state"
                >{{ chatStatusWord(status, expiresAt, now ?? Date.now(), t) }}</span
              >
              <OText
                v-if="status === 'draft' || drafted"
                variant="meta"
                as="span"
                :class="[
                  'shrink-0',
                  current ? 'text-text-body!' : 'text-assistant-signal-attention!',
                  actions.length && TRAIL_HIDE_CLASS,
                ]"
                :data-status="status === 'draft' ? 'draft' : undefined"
                data-test="assistant-history-row-draft"
                >{{ t("assistant.history.draftTag") }}</OText
              >
              <!-- Left of the actions, which the title's end padding keeps clear, so it never hides while it streams -->
              <span
                v-if="streaming"
                aria-hidden="true"
                class="relative inline-flex size-4 shrink-0 items-center justify-center"
                data-test="assistant-history-row-streaming"
              >
                <span
                  class="bg-assistant-signal-working absolute size-1.5 rounded-full opacity-60 motion-safe:animate-ping motion-reduce:hidden"
                />
                <span
                  class="bg-assistant-signal-working shadow-assistant-signal-working/60 relative size-1.5 rounded-full shadow-sm forced-colors:border-4"
                />
              </span>
              <span
                v-else-if="signal"
                :class="[
                  'inline-flex w-4 shrink-0 justify-center',
                  actions.length && TRAIL_HIDE_CLASS,
                ]"
                aria-hidden="true"
                data-test="assistant-history-row-light"
                :data-signal="signal"
              >
                <AssistantStatusDot :state="signal" />
              </span>
              <OIcon
                v-else-if="row.pinned && !drafted && status !== 'draft'"
                :name="assistantGlyph.pinned"
                size="xs"
                :class="['text-text-secondary shrink-0', actions.length && TRAIL_HIDE_CLASS]"
                aria-hidden="true"
                data-test="assistant-history-row-pinned"
              />
              <OText
                v-if="showTime"
                variant="meta"
                as="time"
                nowrap
                :datetime="timeIso"
                :class="[
                  'shrink-0 text-end tabular-nums',
                  actions.length && (canPin ? TIME_SLOT_CLASS.pin : TIME_SLOT_CLASS.menu),
                  actions.length && TRAIL_HIDE_CLASS,
                ]"
                data-test="assistant-history-row-time"
                ><span class="sr-only">, </span>{{ timeText }}</OText
              >
            </template>
          </span>
        </OButton>
      </template>
      <template v-for="action in actions" :key="action.id">
        <OContextMenuSeparator v-if="isDestructive(action.id) && actions.length > 1" />
        <!-- A context menu has no submenu, so each download format is an item of its own -->
        <template v-if="action.id === 'download'">
          <OContextMenuItem
            v-for="format in DOWNLOAD_FORMATS"
            :key="format"
            :data-test="`assistant-history-row-download-${format}`"
            @select="download(format)"
          >
            {{ t("assistant.history.downloadAs", { format: downloadFormatLabel(format, t) }) }}
          </OContextMenuItem>
        </template>
        <OContextMenuItem
          v-else
          :variant="isDestructive(action.id) ? 'destructive' : 'default'"
          :disabled="!!action.reason"
          :focusable-unavailable="!!action.reason"
          :description="action.reason"
          @select="run(action.id)"
        >
          {{ action.label }}
        </OContextMenuItem>
      </template>
    </OContextMenu>
    <div
      v-if="!renaming && actions.length"
      :class="[
        'flex shrink-0 items-center gap-0.5',
        'absolute inset-y-0 end-1 max-md:static pointer-coarse:static',
        REVEAL_CLASS,
        menuOpen && 'opacity-100',
      ]"
      data-test="assistant-history-row-actions"
    >
      <AssistantIconButton
        v-if="canPin"
        :label="pinLabel"
        :icon="row.pinned ? assistantGlyph.unpin : assistantGlyph.pin"
        :disabled="!!pending"
        :tabindex="tabbable ? undefined : -1"
        class="size-6! max-md:hidden pointer-coarse:hidden"
        data-test="assistant-history-row-pin-toggle"
        @click="run('pin')"
      />
      <!-- The menu mounts once the row is pointed at or focused; a long list stays light until then. -->
      <AssistantIconButton
        v-if="!armed"
        :label="t('assistant.history.rowMenu', { title: raw(String(row.title)) })"
        :icon="assistantGlyph.moreHoriz"
        :disabled="!!pending"
        :disabled-reason="pending ? pendingText : undefined"
        :tabindex="tabbable ? undefined : -1"
        no-tooltip
        class="size-6!"
        data-test="assistant-history-row-menu"
        @click="openMenuSoon"
      />
      <ODropdown v-else v-model:open="menuOpen" align="start" privacy="mask">
        <template #trigger>
          <AssistantIconButton
            ref="kebab"
            :label="t('assistant.history.rowMenu', { title: raw(String(row.title)) })"
            :icon="assistantGlyph.moreHoriz"
            :disabled="!!pending"
            :disabled-reason="pending ? pendingText : undefined"
            :tabindex="tabbable ? undefined : -1"
            no-tooltip
            class="size-6!"
            data-test="assistant-history-row-menu"
          />
        </template>
        <template v-for="action in actions" :key="action.id">
          <ODropdownSeparator v-if="isDestructive(action.id) && actions.length > 1" />
          <ODropdownSub
            v-if="action.id === 'download'"
            :text-value="action.label"
            :data-test="`assistant-history-row-${action.id}`"
          >
            <template #icon-left><OIcon :name="action.icon" size="sm" /></template>
            <template #trigger>{{ action.label }}</template>
            <ODropdownItem
              v-for="format in DOWNLOAD_FORMATS"
              :key="format"
              :data-test="`assistant-history-row-download-${format}`"
              @select="download(format)"
            >
              {{ downloadFormatLabel(format, t) }}
            </ODropdownItem>
          </ODropdownSub>
          <ODropdownItem
            v-else
            :icon-left="action.icon"
            :variant="isDestructive(action.id) ? 'destructive' : 'default'"
            :disabled="!!action.reason"
            :focusable-unavailable="!!action.reason"
            :description="action.reason ?? null"
            :data-test="`assistant-history-row-${action.id}`"
            @select="run(action.id)"
          >
            {{ action.label }}
          </ODropdownItem>
        </template>
      </ODropdown>
    </div>
  </component>
</template>

<script lang="ts">
import type { HistoryPending, HistoryRow, Sid } from "@/composables/assistant";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import type { I18nText } from "@/types/i18n";

import type { ChatActionId } from "./chatActions";
import type { ChatStatus } from "./chatStatus";

export interface AssistantHistoryRowProps {
  row: HistoryRow;
  current: boolean;
  mode: "panel" | "rail";
  /** The chat's status word; the list adds this tab's failed turns, which the row alone cannot see. */
  status?: ChatStatus | null;
  /** When a waiting chat's request ends, for the row's countdown. */
  expiresAt?: number | null;
  /** The list's clock, so a countdown and every age move together. */
  now?: number;
  /** Another org's chat: the org is its second line, and it never opens in place (PO B51). */
  org?: string | null;
  /** How the owner shared the chat, when a live link points at it; the row alone does not know. */
  sharedAs?: "org" | "public" | null;
  pending: HistoryPending | null;
  /** The one row button in the Tab order (roving tabindex). */
  tabbable: boolean;
  /** G2: rows open read-only and offer no changes. */
  readonly?: boolean;
  serverMode: boolean;
  /** Pins live on the server only when it advertises them; else in this browser. */
  serverPins: boolean;
  timezone?: string;
  /** `div` inside a virtual list, which names it a list item itself. */
  tag?: "li" | "div";
  /** One-line row for a narrow rail. */
  compact?: boolean;
  /** A saved chat holding an unsent draft, which the row alone cannot see. */
  drafted?: boolean;
  /** Share shows only where a chat can really be shared. */
  shareable?: boolean;
  /** Shown on a disabled Share when the row cannot be shared. */
  shareReason?: I18nText | null;
}

type RowAction = "stop" | ChatActionId | "deleteDraft";

const MAX_TITLE = 200;
const COUNTER_FROM = 180;
// Hover, focus, the open chat and an open menu show the row's actions; touch always shows them.
const REVEAL_CLASS = [
  "transition-opacity motion-reduce:transition-none",
  "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100",
  "group-data-[current]/row:opacity-100 max-md:opacity-100 pointer-coarse:opacity-100",
];
// The controls overlay the row's end only on a wide fine-pointer list; the title ends before them there.
const RESERVE_CLASS = {
  pin: "md:pointer-fine:group-hover/row:pe-14! md:pointer-fine:group-focus-within/row:pe-14! md:pointer-fine:group-data-[current]/row:pe-14! md:pointer-fine:group-data-[menu-open]/row:pe-14!",
  menu: "md:pointer-fine:group-hover/row:pe-8! md:pointer-fine:group-focus-within/row:pe-8! md:pointer-fine:group-data-[current]/row:pe-8! md:pointer-fine:group-data-[menu-open]/row:pe-8!",
};
// The time holds the width the overlaid controls need, so the title never moves when they replace it.
const TIME_SLOT_CLASS = { pin: "md:pointer-fine:min-w-12", menu: "md:pointer-fine:min-w-6" };
// The status light and draft tag give way to the actions, which sit over the row's end.
const TRAIL_HIDE_CLASS =
  "group-hover/row:invisible group-focus-within/row:invisible group-data-[current]/row:invisible group-data-[menu-open]/row:invisible max-md:visible! pointer-coarse:visible!";
</script>

<script setup lang="ts">
import { computed, nextTick, ref } from "vue";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import AssistantStatusDot from "@/components/ai-assistant/common/AssistantStatusDot.vue";
import type { AssistantSignal } from "@/components/ai-assistant/common/assistantUi";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OContextMenu from "@/lib/overlay/ContextMenu/OContextMenu.vue";
import OContextMenuItem from "@/lib/overlay/ContextMenu/OContextMenuItem.vue";
import OContextMenuSeparator from "@/lib/overlay/ContextMenu/OContextMenuSeparator.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import ODropdownSub from "@/lib/overlay/Dropdown/ODropdownSub.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatOrgListTime } from "@/utils/formatters";

import {
  chatMenuActions,
  chatPinLabel,
  DOWNLOAD_FORMATS,
  downloadFormatLabel,
  type DownloadFormat,
} from "./chatActions";
import { chatStatusOf, chatStatusWord, editableTitle } from "./chatStatus";

// The Threads board's lights; a draft is at rest, and a streaming chat has its own glowing dot.
const STATUS_SIGNALS: Partial<Record<ChatStatus, AssistantSignal>> = {
  needs_you: "attention",
  failed: "failed",
  expired: "failed",
};

const props = withDefaults(defineProps<AssistantHistoryRowProps>(), {
  status: undefined,
  expiresAt: null,
  now: undefined,
  org: null,
  sharedAs: null,
  readonly: false,
  timezone: undefined,
  tag: "li",
  compact: false,
  drafted: false,
  shareable: true,
});

const emit = defineEmits<{
  open: [sid: Sid];
  navigate: [event: KeyboardEvent];
  rename: [sid: Sid, title: string];
  pin: [sid: Sid, pinned: boolean];
  stop: [sid: Sid];
  share: [sid: Sid];
  download: [sid: Sid, format: DownloadFormat];
  delete: [sid: Sid];
  "delete-draft": [sid: Sid];
}>();

interface RowMenuAction {
  id: RowAction;
  label: I18nText;
  icon: IconName;
  /** Why the action is unavailable; set, the item stays in the menu disabled. */
  reason?: I18nText;
}

const { t } = useI18nTyped();
const button = ref<InstanceType<typeof OButton> | null>(null);
const renameInput = ref<InstanceType<typeof OInput> | null>(null);
const kebab = ref<InstanceType<typeof AssistantIconButton> | null>(null);
const renaming = ref(false);
const armed = ref(false);
const menuOpen = ref(false);
const draft = ref("");
let cancelled = false;

const status = computed(() =>
  props.status === undefined ? chatStatusOf(props.row) : props.status,
);
// As stored: a title the server cut keeps its ellipsis, which only a rename drops.
const shownTitle = computed(() => String(props.row.title));
const visibility = computed(() => props.row.share?.visibility ?? props.sharedAs);
const streaming = computed(() => status.value === "answering" && !props.pending);
const signal = computed<AssistantSignal | null>(() =>
  status.value ? (STATUS_SIGNALS[status.value] ?? null) : null,
);
const timeAt = computed(() => props.row.lastTurnEndedAt || props.row.updatedAt);
const showTime = computed(() => !props.pending && timeAt.value > 0);
const timeText = computed(() =>
  formatOrgListTime(timeAt.value, { timeZone: props.timezone, now: props.now }),
);
const timeIso = computed(() => (timeAt.value > 0 ? new Date(timeAt.value).toISOString() : ""));
const pendingText = computed(() =>
  props.pending ? t(`assistant.history.pending.${props.pending}`) : undefined,
);
const counter = computed(() => t("assistant.thread.titleCounter", { count: draft.value.length }));

// A browser-only row in server mode can still be read and removed, nothing more.
const actions = computed<RowMenuAction[]>(() => {
  if (props.org) return [];
  if (status.value === "draft") {
    const drop: RowMenuAction = {
      id: "deleteDraft",
      label: t("assistant.history.deleteDraft"),
      icon: assistantGlyph.remove,
    };
    // A draft on top of a saved chat keeps the saved chat deletable too.
    if (props.row.local || props.readonly) return [drop];
    return [
      drop,
      { id: "delete", label: t("assistant.history.deleteChat"), icon: assistantGlyph.remove },
    ];
  }
  const browserOnly = props.serverMode && props.row.local;
  const stop: RowMenuAction[] =
    status.value === "answering"
      ? [{ id: "stop", label: t("assistant.history.stop"), icon: assistantGlyph.stopped }]
      : [];
  // The open chat's own menu builds from the same list, so both offer the same actions.
  const shared = chatMenuActions(
    {
      editable: !props.readonly && !browserOnly,
      deletable: !props.readonly,
      pinned: props.row.pinned,
      localPins: !props.serverPins,
      shareable: props.shareable,
      shareReason: props.shareReason,
    },
    t,
  );
  return [...stop, ...shared];
});

const canPin = computed(() => actions.value.some((action) => action.id === "pin"));

const pinLabel = computed(() => chatPinLabel(props.row.pinned, !props.serverPins, t));

// Focus that landed on the stand-in kebab moves to the real trigger that replaces it.
async function arm(event?: Event): Promise<void> {
  if (armed.value) return;
  armed.value = true;
  const target = event?.target as HTMLElement | null;
  if (event?.type !== "focusin" || !target?.closest('[data-test="assistant-history-row-menu"]'))
    return;
  await nextTick();
  (kebab.value?.$el as HTMLElement | undefined)?.focus();
}

// A click that beat the arming opens the real menu once it is there.
async function openMenuSoon(): Promise<void> {
  armed.value = true;
  await nextTick();
  menuOpen.value = true;
}

function choose(): void {
  if (props.org) return;
  emit("open", props.row.sid);
}

function onRowKey(event: KeyboardEvent): void {
  emit("navigate", event);
}

// The menu returns focus to its trigger as it closes; the field waits for that.
function run(action: RowAction): void {
  if (action === "rename") setTimeout(() => void startRename(), 0);
  else if (action === "pin") emit("pin", props.row.sid, !props.row.pinned);
  else if (action === "stop") emit("stop", props.row.sid);
  else if (action === "share") emit("share", props.row.sid);
  else if (action === "delete") emit("delete", props.row.sid);
  else if (action === "deleteDraft") emit("delete-draft", props.row.sid);
}

function download(format: DownloadFormat): void {
  emit("download", props.row.sid, format);
}

function isDestructive(action: RowAction): boolean {
  return action === "delete" || action === "deleteDraft";
}

async function startRename(): Promise<void> {
  draft.value = editableTitle(String(props.row.title));
  cancelled = false;
  renaming.value = true;
  await nextTick();
  renameInput.value?.focus();
  (renameInput.value?.$el as HTMLElement | undefined)?.querySelector("input")?.select();
}

// OInput's own counter shows from the first character; this one starts near the limit.
function setDraft(value: string | number): void {
  draft.value = String(value).slice(0, MAX_TITLE);
}

function onRenameKey(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === "Enter") {
    event.preventDefault();
    commitRename(true);
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    cancelled = true;
    void finishRename();
  }
}

// A blur means focus already moved on purpose, so only Enter hands it back to the row.
function commitRename(byKey = false): void {
  if (!renaming.value) return;
  const next = draft.value.trim();
  if (!cancelled && next && next !== String(props.row.title)) emit("rename", props.row.sid, next);
  if (byKey) void finishRename();
  else renaming.value = false;
}

async function finishRename(): Promise<void> {
  renaming.value = false;
  await nextTick();
  focus();
}

function focus(): void {
  (button.value?.$el as HTMLElement | undefined)?.focus();
}

async function focusMenu(): Promise<void> {
  armed.value = true;
  await nextTick();
  (kebab.value?.$el as HTMLElement | undefined)?.focus();
}

defineExpose({ focus, focusMenu, startRename });
</script>
