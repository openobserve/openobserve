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
    ref="root"
    :class="['flex min-w-0 items-center gap-1', toolbar ? 'flex-1 gap-3' : 'flex-1']"
    data-test="assistant-thread-header"
    :data-narrow="narrow ? '' : undefined"
    :data-view="chatsOpen ? 'chats' : 'chat'"
  >
    <template v-if="chatsOpen">
      <AssistantIconButton
        ref="backButton"
        :label="t('assistant.history.view.back', { title: raw(String(titleText)) })"
        :icon="assistantGlyph.back"
        data-test="assistant-chats-back"
        @click="closeChats"
      />
      <h2
        class="text-text-heading min-w-0 flex-1 truncate text-sm font-medium"
        data-test="assistant-chats-title"
      >
        {{ t("assistant.history.view.title") }}
      </h2>
      <div class="flex shrink-0 items-center gap-1">
        <AssistantIconButton
          v-if="newShown"
          :label="newLabel"
          :icon="assistantGlyph.newChat"
          data-test="assistant-chats-new"
          @click="newFromList"
        />
        <slot name="container-actions" :narrow="narrow" />
      </div>
    </template>
    <template v-else>
      <!-- A toolbar reads its title, New chat, then its More menu -->
      <div
        v-if="toolbar"
        role="heading"
        :aria-level="titleLevel"
        :aria-labelledby="headingTitleId"
        class="min-w-0 flex-1"
        data-test="assistant-thread-heading"
      >
        <span :id="headingTitleId" class="sr-only">{{ titleText }}</span>
        <AssistantTitleEdit
          ref="titleEdit"
          :title="String(titleText)"
          :readonly="!chatActions"
          :pending="renamePending"
          :maxlength="MAX_TITLE"
          size="md"
          @commit="saveTitle"
        />
      </div>
      <div v-if="toolbar" class="flex shrink-0 items-center gap-1">
        <AssistantIconButton
          v-if="newShown && newInBar"
          :label="newLabel"
          :icon="assistantGlyph.newChat"
          :disabled="!newReady"
          :disabled-reason="newReady ? undefined : newBlockedReason"
          data-test="assistant-thread-new"
          @click="askNew"
        />
        <slot name="container-actions" :narrow="narrow" />
      </div>
      <div
        v-if="!toolbar || chatActions || hasExtra || !actionsOnly"
        :class="['relative flex items-center gap-1', toolbar ? 'shrink-0' : 'min-w-0 flex-1']"
      >
        <div
          v-if="!toolbar"
          role="heading"
          :aria-level="2"
          :aria-labelledby="headingTitleId"
          :aria-describedby="describedBy"
          class="flex min-w-0 items-center gap-1"
          data-test="assistant-thread-title"
        >
          <span :id="headingTitleId" class="sr-only">{{ titleText }}</span>
          <AssistantStatusDot
            v-if="ownSignal"
            :state="ownSignal"
            data-test="assistant-thread-title-status"
          />
          <AssistantTitleEdit
            ref="titleEdit"
            :title="String(titleText)"
            :readonly="!chatActions"
            :pending="renamePending"
            :maxlength="MAX_TITLE"
            size="sm"
            class="min-w-0"
            data-test="assistant-thread-title-edit"
            @commit="saveTitle"
          />
        </div>
        <div class="flex shrink-0 items-center">
          <ODropdown
            v-model:open="menuOpen"
            side="bottom"
            :align="toolbar ? 'end' : 'start'"
            privacy="mask"
            :content-class="menuWidth"
            @close-auto-focus="runAfterClose"
          >
            <template #trigger>
              <AssistantIconButton
                v-if="toolbar"
                ref="heading"
                :label="t('assistant.thread.toolbar.more')"
                :icon="assistantGlyph.more"
                :disabled="renamePending"
                aria-haspopup="menu"
                data-test="assistant-thread-more"
              />
              <OButton
                v-else
                ref="heading"
                variant="ghost"
                size="xs"
                :disabled="renamePending"
                focusable-unavailable
                :aria-label="titleName"
                aria-haspopup="menu"
                class="shrink-0 gap-1 text-sm! font-medium max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                data-test="assistant-thread-title-button"
              >
                <OTooltip
                  :content="titleTooltip"
                  :disabled="menuOpen || !mark"
                  max-width="22.5rem"
                />
                <OIcon
                  :name="menuOpen ? assistantGlyph.collapse : assistantGlyph.expand"
                  size="xs"
                  class="text-text-secondary shrink-0"
                  aria-hidden="true"
                />
                <!-- A phone's header button already carries this count, so the title keeps the room -->
                <span
                  v-if="mark"
                  class="text-text-body inline-flex shrink-0 items-center gap-1 text-xs tabular-nums max-md:hidden"
                  :data-state="mark.signal"
                  data-test="assistant-title-mark"
                >
                  <AssistantStatusDot
                    :state="mark.signal"
                    :count="mark.signal === 'attention' ? mark.count : undefined"
                  />
                  <span v-if="mark.signal !== 'attention'">{{ mark.count }}</span>
                </span>
                <OSpinner v-if="renamePending" size="xs" />
              </OButton>
            </template>
            <AssistantTitleMenu
              :sid="sid"
              :new-chat="newInMenu && !readonly && !windowsFull"
              :actions-only="actionsOnly"
              @new="askNew"
              @open="openChat"
              @all="openChats"
            >
              <template v-if="!moreSplit && (chatActions || foldedLayout || hasExtra)" #default>
                <AssistantThreadMenuItems v-bind="menuItems" v-on="menuItemEvents">
                  <template #menu-share><slot name="menu-share" /></template>
                  <template #menu-layout><slot name="menu-layout" /></template>
                  <template #menu-extra="{ afterClose }">
                    <slot name="menu-extra" :after-close="afterClose" />
                  </template>
                </AssistantThreadMenuItems>
              </template>
            </AssistantTitleMenu>
          </ODropdown>
        </div>
        <OTag
          v-if="saveTag && !narrow && !toolbar"
          :id="saveTagId"
          type="assistantSave"
          :value="saveTag"
          size="xs"
          class="shrink-0"
          data-test="assistant-thread-save-tag"
        />
        <slot name="title-anchor" />
      </div>
      <div v-if="!toolbar" class="flex shrink-0 items-center gap-1">
        <AssistantIconButton
          v-if="newShown && newInBar"
          :label="newLabel"
          :icon="assistantGlyph.newChat"
          :disabled="!newReady"
          :disabled-reason="newReady ? undefined : newBlockedReason"
          data-test="assistant-thread-new"
          @click="askNew"
        />
        <ODropdown
          v-if="moreSplit && (chatActions || foldedLayout || hasExtra)"
          v-model:open="moreOpen"
          side="bottom"
          align="end"
          privacy="mask"
          :content-class="menuWidth"
          @close-auto-focus="runAfterClose"
        >
          <template #trigger>
            <AssistantIconButton
              ref="moreButton"
              :label="t('assistant.thread.toolbar.more')"
              :icon="assistantGlyph.more"
              :disabled="renamePending"
              aria-haspopup="menu"
              data-test="assistant-thread-more"
            />
          </template>
          <AssistantThreadMenuItems v-bind="menuItems" v-on="menuItemEvents">
            <template #menu-share><slot name="menu-share" /></template>
            <template #menu-layout><slot name="menu-layout" /></template>
            <template #menu-extra="{ afterClose }">
              <slot name="menu-extra" :after-close="afterClose" />
            </template>
          </AssistantThreadMenuItems>
        </ODropdown>
        <slot name="container-actions" :narrow="narrow" />
      </div>
    </template>

    <AssistantHandoffDialog
      v-if="sid && handoffOpen"
      :open="handoffOpen"
      :org="org"
      :sid="sid"
      :turn-id="lastTurnId"
      @update:open="setHandoffOpen"
    />
    <AssistantHistoryConfirm
      v-if="sid"
      kind="delete"
      :open="deleteOpen"
      :mode="history.mode.value"
      :org="org"
      :org-name="orgName"
      :sid="sid"
      :chat-title="String(titleText)"
      :running="running"
      @update:open="(open) => (deleteOpen = open)"
      @confirm="confirmDelete"
    />
  </div>
</template>

<script lang="ts">
import type { InjectionKey, Ref } from "vue";

import type { Container, Placement, Sid } from "@/composables/assistant";

export interface AssistantThreadHeaderProps {
  sid: Sid | null;
  placement: Placement["kind"] | "window" | "sheet";
  container: Container;
  /** The container already knows it is below 24 rem, as a window does from its geometry. */
  narrow?: boolean;
  /** The folded Open as slot holds one move, shown as a direct item instead of a submenu. */
  layoutDirect?: boolean;
  /** No title: icon controls only, the chat actions behind More, New chat only where no rail lists the chats. */
  toolbar?: boolean;
}

/** What the shell lends the header: its own New, and the in-panel Chats view that replaces its body. */
export interface AssistantThreadHost {
  newChat(): void;
  /** The chat this host shows, when it is not the primary container's. */
  currentSid?(): Sid | null;
  /** Opens a chat in this container: a window swaps its own chat, the primary goes through the store. */
  openChat?(sid: Sid): Promise<Sid>;
  chats?: { open: Readonly<Ref<boolean>>; set(open: boolean): void };
  /** A dock's bar is about its object: the title when no chat has one, and what `+` starts. */
  object?(): { title: string; newLabel: string } | null;
}

export const assistantThreadHostKey: InjectionKey<AssistantThreadHost> =
  Symbol("assistantThreadHost");

const MAX_TITLE = 200;
const HEADER_PRIORITY = 1;
const NARROW_REM = 24;
const REM_PX = 16;
</script>

<script setup lang="ts">
import {
  computed,
  inject,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  useId,
  useSlots,
  watch,
  type ComponentPublicInstance,
} from "vue";
import { useStore } from "vuex";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import AssistantStatusDot from "@/components/ai-assistant/common/AssistantStatusDot.vue";
import type { AssistantSignal } from "@/components/ai-assistant/common/assistantUi";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import AssistantHistoryConfirm from "@/components/ai-assistant/history/AssistantHistoryConfirm.vue";
import {
  chatMenuActions,
  type ChatActionId,
  type DownloadFormat,
} from "@/components/ai-assistant/history/chatActions";
import { trayState } from "@/components/ai-assistant/shell/threadsBar";
import {
  historyTargetAbove,
  hostOrgName,
  isRunning,
  MAX_FLOATING_CHATS,
  registerHistoryTarget,
  runHistoryTarget,
  useAssistantCapability,
  useAssistantHistory,
  useAssistantRuns,
  useAssistantStore,
  useChatExport,
} from "@/composables/assistant";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { PAGE_HEADING_OWNED_KEY } from "@/lib/core/PageHeader/pageHeading";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { footerOf } from "@/composables/assistant/pure";
import { trackAssistant } from "@/services/assistantAnalytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

import AssistantHandoffDialog from "./AssistantHandoffDialog.vue";
import AssistantTitleEdit from "./AssistantTitleEdit.vue";
import AssistantThreadMenuItems from "./AssistantThreadMenuItems.vue";
import AssistantTitleMenu from "./AssistantTitleMenu.vue";

const props = defineProps<AssistantThreadHeaderProps>();

defineSlots<{
  "container-actions"?: (props: { narrow: boolean }) => unknown;
  "menu-layout"?: () => unknown;
  "menu-share"?: () => unknown;
  /** Container items after the chat's own; `afterClose` runs once the menu has closed and let go of focus. */
  "menu-extra"?: (props: { afterClose: (run: () => void) => void }) => unknown;
  "title-anchor"?: () => unknown;
}>();

const { t } = useI18nTyped();
const slots = useSlots();
const store = useAssistantStore();
const history = useAssistantHistory();
const runs = useAssistantRuns();
const capability = useAssistantCapability();
const exporter = useChatExport();
const host = inject(assistantThreadHostKey, null);
const pageHeadingOwned = inject(PAGE_HEADING_OWNED_KEY, null);
const titleLevel = computed(() => (pageHeadingOwned?.value ? 2 : 1));
const vuex = useStore();
const root = ref<HTMLElement | null>(null);
const heading = ref<ComponentPublicInstance | null>(null);
const moreButton = ref<ComponentPublicInstance | null>(null);
const titleEdit = ref<InstanceType<typeof AssistantTitleEdit> | null>(null);
const backButton = ref<InstanceType<typeof AssistantIconButton> | null>(null);
const menuOpen = ref(false);
const moreOpen = ref(false);
const deleteOpen = ref(false);
const handoffOpen = ref(false);
const widthRem = ref(Number.POSITIVE_INFINITY);
const headingTitleId = `assistant-thread-${useId()}-title`;
const saveTagId = `assistant-thread-${useId()}-save`;
let sizes: ResizeObserver | null = null;

const org = computed<string>(() => vuex.state.selectedOrganization?.identifier ?? "");
const orgName = computed(() => hostOrgName(org.value));
const chatsOpen = computed(() => host?.chats?.open.value ?? false);
const session = computed(() => (props.sid ? (store.state.sessions[props.sid] ?? null) : null));
const hasMessages = computed(() => (session.value?.messages.length ?? 0) > 0);
const object = computed(() => host?.object?.() ?? null);
const titleText = computed(
  () => session.value?.title ?? object.value?.title ?? t("assistant.thread.newChatTitle"),
);
const readonly = computed(() => capability.value.canChat === "no");
const pinned = computed(() => !!session.value?.record.pinned);
const renamePending = computed(() => !!props.sid && history.pending[props.sid] === "rename");
const running = computed(
  () => !!session.value && (isRunning(session.value.turn) || !!session.value.pendingApproval),
);
// A waiting chat is not answering; the title mark and header badge already say it needs you.
const answeringNow = computed(
  () =>
    running.value &&
    !session.value?.pendingApproval &&
    session.value?.turn.state !== "awaiting_approval",
);
const notSavedHere = computed(() => history.notSaved(props.sid));
const saveTag = computed(() => {
  const current = session.value;
  if (!current) return null;
  if (current.record.historyUnavailable) return "history_unavailable";
  const turn = current.turn;
  if (notSavedHere.value || (turn.state === "done" && turn.saved === "not_saved"))
    return "not_saved";
  return null;
});
const describedBy = computed(() =>
  saveTag.value && !narrow.value && !props.toolbar ? saveTagId : undefined,
);
const chatActions = computed(() => hasMessages.value && !readonly.value && !!props.sid);
// Every header offers New; an untouched chat is already new, so there it stays visible but unavailable.
const newShown = computed(() => !readonly.value);
const drafted = computed(() => {
  const composer = session.value?.composer;
  return (
    !!composer && (!!composer.text.trim() || !!composer.images.length || !!composer.chips.length)
  );
});
// A window's New opens another window, so at the cap it waits instead of closing one.
const windowsFull = computed(
  () => props.placement === "window" && store.state.shell.windows.length >= MAX_FLOATING_CHATS,
);
const newReady = computed(
  () => !windowsFull.value && (hasMessages.value || chatsOpen.value || drafted.value),
);
const newBlockedReason = computed<I18nText>(() =>
  windowsFull.value ? t("assistant.thread.windowsFull") : t("assistant.thread.alreadyNew"),
);
const { mdUp, lgUp } = useBreakpoint();
const phoneFull = computed(() => props.placement === "full" && !mdUp.value);
// The full view's rail lists the chats only from lg up; below it this menu is the way to them.
const actionsOnly = computed(
  () => lgUp.value && (props.toolbar || (props.placement === "full" && chatActions.value)),
);
// The Full page on a phone keeps the bar's room for the title; a window offers New chat in both places.
const newInMenu = computed(
  () => !props.toolbar && (props.placement === "window" || phoneFull.value),
);
const newInBar = computed(() => props.toolbar || !phoneFull.value);
const newLabel = computed<I18nText>(() => {
  if (object.value) return raw(object.value.newLabel);
  return props.toolbar ? t("assistant.thread.toolbar.newChat") : t("assistant.thread.newChat");
});
const narrow = computed(() => {
  // The toolbar measures only its own few buttons, which says nothing about the room for Open as.
  if (props.toolbar) return false;
  if (props.placement === "window") return props.narrow;
  return props.narrow || props.placement === "sheet" || widthRem.value < NARROW_REM;
});
// A phone sheet or a narrow window lacks the room for the move group, so it folds the moves into the menu.
const foldedLayout = computed(
  () =>
    (props.placement === "sheet" || (props.placement === "window" && narrow.value)) &&
    !!slots["menu-layout"],
);
const hasExtra = computed(() => !!slots["menu-extra"]);
// Side, window and sheet keep the title menu for switching chats; the chat's actions get their own More.
const moreSplit = computed(() => !props.toolbar && props.placement !== "full");
// The chat list's row menu builds from the same list; the share item is the container's own slot.
const menuActions = computed(() =>
  chatActions.value
    ? chatMenuActions(
        {
          editable: true,
          deletable: true,
          pinned: pinned.value,
          localPins: !history.serverPins.value,
          shareable: !!slots["menu-share"],
        },
        t,
      )
    : [],
);
const menuItems = computed(() => ({
  chatActions: chatActions.value,
  actions: menuActions.value,
  running: running.value,
  saveTag: saveTag.value,
  saveTagShown: narrow.value || !!props.toolbar,
  foldedLayout: foldedLayout.value,
  layoutDirect: props.layoutDirect,
  hasExtra: hasExtra.value,
  afterClose: afterMenuClose,
}));
const menuItemEvents = {
  copyForAgent: () => afterMenuClose(() => (handoffOpen.value = true)),
  action: (id: ChatActionId) => runAction(id),
  download: (format: DownloadFormat) => download(format),
  remove: () => (deleteOpen.value = true),
};
const menuWidth = computed(() => {
  if (narrow.value) return "w-70 max-w-[calc(100vw-1rem)]";
  return props.placement === "window" ? "w-75" : "w-80";
});

// One mark: amber while any other chat waits, else the ring while others answer; never this chat's state.
const others = computed(() => runs.rows.value.filter((row) => row.sid !== props.sid));
const needs = computed(() => others.value.filter((row) => row.group === "needs_you").length);
const answering = computed(() => others.value.filter((row) => row.group === "answering").length);
// A window is one chat among several, so its bar says that chat's own state instead.
const ownSignal = computed<AssistantSignal | null>(() => {
  if (props.placement !== "window" || !session.value) return null;
  const state = trayState(session.value);
  if (state === "needsYou") return "attention";
  return state === "working" ? "working" : null;
});
const mark = computed(() => {
  if (props.placement === "window") return null;
  if (needs.value) return { signal: "attention" as const, count: needs.value };
  return answering.value ? { signal: "working" as const, count: answering.value } : null;
});
const titleName = computed(() => {
  const title = raw(String(titleText.value));
  const count = mark.value?.count ?? 0;
  const chatsOnly = moreSplit.value;
  if (!mark.value)
    return chatsOnly
      ? t("assistant.thread.titleChats", { title })
      : t("assistant.thread.titleName", { title });
  if (mark.value.signal === "attention")
    return chatsOnly
      ? t("assistant.thread.titleChatsNeeds", { title, count }, count)
      : t("assistant.thread.titleNameNeeds", { title, count }, count);
  return chatsOnly
    ? t("assistant.thread.titleChatsAnswering", { title, count }, count)
    : t("assistant.thread.titleNameAnswering", { title, count }, count);
});
const titleTooltip = computed<I18nText>(() => {
  if (!mark.value) return raw(String(titleText.value));
  const parts = [t("assistant.runs.summary.answering", { count: answering.value })];
  if (needs.value)
    parts.unshift(t("assistant.runs.summary.needs", { count: needs.value }, needs.value));
  return t("assistant.thread.titleTooltip", {
    title: raw(String(titleText.value)),
    summary: raw(parts.map(String).join(", ")),
  });
});
const downloading = computed(() => !!props.sid && exporter.busy.value.has(props.sid));
// A saved chat reopened from history has no live footer; its replayed prompts carry the stored turn id.
const lastTurnId = computed(() => {
  const messages = session.value?.messages ?? [];
  const stored = session.value?.record.serverBacked === true;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "assistant") {
      const served = footerOf(message)?.serverTurnId;
      if (served) return served;
    } else if (message.role === "user") {
      return stored && message.turnId ? message.turnId : null;
    }
  }
  return null;
});

function startRename(): void {
  if (chatActions.value && !renamePending.value) void titleEdit.value?.focus();
}

let pendingAfterClose: (() => void) | null = null;

function afterMenuClose(run: () => void): void {
  pendingAfterClose = run;
}

// An item that opens another surface keeps focus off the trigger, so the surface it opens can take it.
function runAfterClose(event: Event): void {
  const run = pendingAfterClose;
  pendingAfterClose = null;
  if (!run) return;
  event.preventDefault();
  run();
}

function focusTitle(): void {
  (heading.value?.$el as HTMLElement | undefined)?.focus();
}

// A rename typed while one is saving waits for it, then saves.
let queuedTitle = "";

function saveTitle(value: string): void {
  const next = value.trim().slice(0, MAX_TITLE);
  if (!props.sid || !next) return;
  if (renamePending.value) queuedTitle = next;
  else if (next !== String(titleText.value)) void history.rename(props.sid, next);
}

watch(renamePending, (pending) => {
  const next = queuedTitle;
  queuedTitle = "";
  if (!pending && next && props.sid && next !== String(titleText.value))
    void history.rename(props.sid, next);
});

function togglePin(): void {
  if (props.sid) void history.pin(props.sid, !pinned.value);
}

// Rename waits for the menu to close, or its focus return would pull focus out of the title field.
function runAction(id: ChatActionId): void {
  if (id === "rename") afterMenuClose(startRename);
  else if (id === "pin") togglePin();
}

function download(format: DownloadFormat): void {
  if (props.sid && !downloading.value) void exporter.exportChat(props.sid, format);
}

// The dialog opens after the menu has let go of focus, so on closing it focus goes back to the menu's button.
function setHandoffOpen(open: boolean): void {
  handoffOpen.value = open;
  if (!open) void nextTick(focusActions);
}

// The full view's rail is the list there; All chats moves focus to it instead of opening a second one.
function openChats(): void {
  if (historyTargetAbove(HEADER_PRIORITY)) {
    runHistoryTarget();
    return;
  }
  // The list unmounts the title menu before the menu reports its close, which would reopen it on return.
  menuOpen.value = false;
  host?.chats?.set(true);
}

function closeChats(): void {
  host?.chats?.set(false);
  void nextTick(focusChats);
}

/** Where a surface opened from the chat's actions returns focus: More when it holds them, else the title. */
function focusActions(): void {
  ((moreButton.value ?? heading.value)?.$el as HTMLElement | undefined)?.focus();
}

/** All chats opens from the title menu, so focus goes back to its trigger. */
function focusChats(): void {
  focusTitle();
}

function openChat(sid: Sid): void {
  const opening = host?.openChat?.(sid) ?? store.openSession({ sid }, { focus: true });
  void opening.catch(() => toast({ variant: "error", message: t("assistant.history.openFailed") }));
}

function newFromList(): void {
  host?.chats?.set(false);
  askNew();
}

// New never asks (PO A12): a running answer keeps going and a pending approval stays pending.
function askNew(): void {
  const previous = running.value ? props.sid : null;
  const answeringSid = answeringNow.value ? props.sid : null;
  const title = String(titleText.value);
  const shownChat = () => host?.currentSid?.() ?? store.state.shell.activeSid;
  const before = shownChat();
  if (host) host.newChat();
  else history.create();
  if (shownChat() === before) return;
  history.announceText(t("assistant.thread.newAnnounce"));
  trackAssistant("ai_thread_action", { action: "new", had_running: !!previous });
  if (answeringSid) keepsAnswering(answeringSid, title);
}

// The `assistantNewChat` chord obeys the same guards as the New button.
function newFromChord(): void {
  if (newShown.value && newReady.value) askNew();
}

function keepsAnswering(sid: Sid, title: string): void {
  toast({
    variant: "default",
    message: t("assistant.thread.keepsAnswering", { title: raw(title) }),
    action: {
      label: t("assistant.history.open"),
      handler: () => void store.openSession({ sid }, { focus: true }).catch(() => undefined),
    },
  });
}

async function confirmDelete(): Promise<void> {
  deleteOpen.value = false;
  if (props.sid) await history.remove(props.sid);
}

/** The `assistantHistory` chord: toggles All chats and returns focus to the title when it closes. */
function toggleHistory(): void {
  if (chatsOpen.value) closeChats();
  else openChats();
}

function focusBack(): void {
  (backButton.value?.$el as HTMLElement | undefined)?.focus();
}

// The bar's own width, since 24 rem is a container's width and this row sits inside its padding.
function barEl(): HTMLElement | null {
  return root.value?.parentElement ?? root.value;
}

function measure(): void {
  const width = barEl()?.getBoundingClientRect().width ?? 0;
  // A hidden container measures 0, which says nothing about its width.
  if (width > 0) widthRem.value = width / REM_PX;
}

let unregisterHistory: (() => void) | null = null;
onMounted(() => {
  unregisterHistory = registerHistoryTarget({
    el: () => root.value,
    priority: HEADER_PRIORITY,
    run: toggleHistory,
    newChat: newFromChord,
  });
  measure();
  const bar = barEl();
  if (typeof ResizeObserver === "undefined" || !bar) return;
  sizes = new ResizeObserver(measure);
  sizes.observe(bar);
});
onBeforeUnmount(() => {
  unregisterHistory?.();
  sizes?.disconnect();
});

defineExpose({
  toggleHistory,
  startRename,
  askNew,
  focusChats,
  focusActions,
  focusBack,
  openChats,
});
</script>
