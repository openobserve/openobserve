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
    :is="landmark.tag"
    ref="root"
    v-bind="landmark.attrs"
    data-assistant-root
    data-assistant-surface
    data-dd-privacy="mask"
    :data-placement="placement"
    :data-sid="placement === 'window' ? (sid ?? undefined) : undefined"
    :data-sheet="sheet ? '' : undefined"
    :data-state="state"
    :data-test="`assistant-shell-${placement}`"
    tabindex="-1"
    class="bg-surface-base data-[dragging]:ring-border-strong flex h-full min-h-0 flex-col outline-none data-[dragging]:ring-2 data-[dragging]:ring-inset"
    @keydown="recordKeydown"
  >
    <div
      v-if="!bare || (showTitle && state !== 'loading')"
      ref="chrome"
      :class="chromeClasses"
      data-assistant-chrome
      :data-test="placement === 'window' ? 'assistant-window-titlebar' : 'assistant-shell-chrome'"
    >
      <slot name="chrome-start" />
      <AssistantThreadHeader
        v-if="showTitle && state !== 'loading'"
        ref="threadHeader"
        :sid="activeSid"
        :placement="sheet ? 'sheet' : placement"
        :container="container"
        :narrow="narrow"
        :layout-direct="onlyFullPage"
        :toolbar="bare"
      >
        <template #container-actions="{ narrow: tight }">
          <AssistantModeButtons
            v-if="!sheet && !(placement === 'window' && tight)"
            :placement="placement"
            :sheet="sheet"
            :sid="activeSid"
            :dock-host="host?.id"
          />
          <AssistantIconButton
            v-if="minimisable"
            :label="t('assistant.window.minimise')"
            :icon="assistantGlyph.minimise"
            data-test="assistant-shell-minimise"
            @click="minimise"
          />
          <slot name="container-actions" />
          <AssistantIconButton
            v-if="closable"
            :label="t('assistant.shell.close', { product })"
            :icon="assistantGlyph.close"
            data-test="assistant-shell-close"
            @click="closeContainer"
          />
        </template>
        <template #menu-layout>
          <ODropdownItem
            v-if="onlyFullPage"
            :icon-left="assistantGlyph.fullPage"
            data-test="assistant-shell-place-full"
            @select="sheetToFull"
          >
            {{ t("assistant.shell.fullPage") }}
          </ODropdownItem>
          <AssistantModeButtons
            v-else
            bare
            :placement="placement"
            :sheet="sheet"
            :sid="activeSid"
            :dock-host="host?.id"
          />
        </template>
        <template v-if="memoryShown" #menu-extra="{ afterClose }">
          <ODropdownItem
            icon-left="psychology"
            data-test="assistant-shell-memory"
            @select="afterClose(() => (memoryOpen = true))"
          >
            {{ t("aiMemory.header") }}
          </ODropdownItem>
        </template>
        <template v-if="activeSid && state === 'conversation'" #menu-share>
          <AssistantShareControl
            :sid="activeSid"
            variant="menu-item"
            @open-quick="openQuickShare"
            @settings="shareDrawerOpen = true"
          />
        </template>
        <template v-if="activeSid && state === 'conversation'" #title-anchor>
          <AssistantShareControl
            v-model:open="shareQuickOpen"
            :sid="activeSid"
            variant="quick"
            @settings="openShareDrawer"
            @dismissed="threadHeader?.focusActions()"
          />
        </template>
      </AssistantThreadHeader>
      <template v-else-if="!bare">
        <OSkeleton v-if="state === 'loading'" type="text" class="ms-2 w-40" />
        <span class="flex-1" />
        <div class="flex shrink-0 items-center gap-1">
          <AssistantIconButton
            v-if="state === 'gate' && placement === 'sidebar'"
            :label="t('assistant.shell.fullPage')"
            :icon="assistantGlyph.fullPage"
            data-test="assistant-shell-open-in-full-view"
            @click="openInFullView"
          />
          <AssistantModeButtons
            v-else-if="state !== 'gate'"
            :placement="placement"
            :sheet="sheet"
            :sid="activeSid"
            :dock-host="host?.id"
          />
          <slot name="container-actions" />
          <AssistantIconButton
            v-if="closable"
            :label="t('assistant.shell.close', { product })"
            :icon="assistantGlyph.close"
            data-test="assistant-shell-close"
            @click="closeContainer"
          />
        </div>
      </template>
      <AiMemoryPanel
        v-if="memoryShown && showTitle && state !== 'loading'"
        v-model:open="memoryOpen"
        :anchor="chrome"
        @close-auto-focus="returnMemoryFocus"
      />
    </div>

    <div
      v-if="notice || historyUnavailable || sheetRequest || $slots.notice"
      class="shrink-0 px-3 pt-2"
      data-test="assistant-shell-notice-row"
    >
      <OBanner
        v-if="sheetRequest"
        variant="warning"
        dense
        role="presentation"
        :content="sheetRequestWord"
        data-test="assistant-shell-needs-you"
      >
        <template #actions>
          <OButton
            variant="ghost"
            size="xs"
            class="max-md:min-h-11 pointer-coarse:min-h-11"
            data-test="assistant-shell-needs-you-review"
            @click="reviewSheetRequest"
          >
            {{ t("assistant.runs.review") }}
          </OButton>
        </template>
      </OBanner>
      <OBanner
        v-else-if="notice === 'signed_out'"
        variant="info"
        dense
        role="presentation"
        :content="t('assistant.shell.signedOutElsewhere')"
        data-test="assistant-shell-signed-out-block"
      >
        <template #actions>
          <OButton
            variant="outline"
            size="sm"
            class="max-md:min-h-11"
            data-test="assistant-shell-signed-out-sign-in"
            @click="signIn"
          >
            {{ t("assistant.error.signed_out.action") }}
          </OButton>
        </template>
      </OBanner>
      <OBanner
        v-else-if="notice === 'other_account'"
        variant="info"
        dense
        role="presentation"
        :content="t('assistant.shell.otherAccount')"
        data-test="assistant-shell-other-account-block"
      >
        <template #actions>
          <OButton
            variant="outline"
            size="sm"
            class="max-md:min-h-11"
            data-test="assistant-shell-other-account-reload"
            @click="reloadPage"
          >
            {{ t("assistant.shell.reload") }}
          </OButton>
        </template>
      </OBanner>
      <OBanner
        v-else-if="notice === 'unhealthy'"
        variant="info"
        dense
        :content="t('assistant.gate.unhealthy.notice', { product })"
        data-test="assistant-shell-unhealthy-notice"
      >
        <template #actions>
          <OButton
            variant="outline"
            size="sm"
            class="max-md:min-h-11"
            :disabled="!!turnLock"
            :focusable-unavailable="!!turnLock"
            data-test="assistant-shell-unhealthy-notice-retry"
            @click="retry"
          >
            {{ t("assistant.gate.tryAgain") }}
            <template v-if="turnLock" #unavailable-reason>{{ t(turnLockKey(turnLock)) }}</template>
            <OTooltip v-if="turnLock" :content="t(turnLockKey(turnLock))" />
          </OButton>
        </template>
      </OBanner>
      <AssistantErrorRow
        v-else-if="historyUnavailable"
        :message="t('assistant.thread.historyUnavailable')"
        retryable
        :retry-label="t('common.retry')"
        data-test="assistant-shell-history-unavailable"
        @retry="retryHistory"
      />
      <slot v-else name="notice" />
    </div>

    <!-- The header region speaks only for sessions no container shows -->
    <AssistantStatusRegion ref="region" />

    <AssistantHistoryList
      v-if="chatsOpen"
      mode="panel"
      class="min-h-0 flex-1"
      :current-sid="activeSid"
      :window-sid="scopedSid"
      :container="container"
      :narrow="narrow"
      @opened="chatsOpen = false"
      @close="closeChats"
      @shared-links="shareManagerOpen = true"
    >
      <template #menu-layout>
        <AssistantModeButtons
          bare
          :placement="placement"
          :sheet="sheet"
          :sid="activeSid"
          :dock-host="host?.id"
        />
      </template>
    </AssistantHistoryList>
    <div v-show="!chatsOpen" class="relative flex min-h-0 flex-1" data-test="assistant-shell-main">
      <div ref="paneCovers" class="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          v-show="!chatsOpen"
          :class="[
            'min-h-0 max-md:min-h-20',
            centered ? 'flex-1 md:mt-auto md:flex-initial' : 'flex-1',
            state === 'conversation'
              ? 'flex flex-col overflow-hidden'
              : ['overflow-y-auto', readingWidth],
          ]"
          data-test="assistant-shell-body"
          :data-centered="centered ? '' : undefined"
        >
          <AssistantForkSource
            v-if="activeSid && (state === 'empty' || state === 'conversation')"
            :key="activeSid"
            :sid="activeSid"
            :class="state === 'conversation' ? readingWidth : undefined"
          />
          <AssistantGateState
            v-if="state === 'gate'"
            :reason="gateReason"
            size="inline"
            :is-admin="capability.isAdmin"
            :context="{ org, feature: 'chat' }"
            :focus-on-mount="openedByUser"
            @action="onGateAction"
          />
          <AssistantTranscriptSkeleton
            v-else-if="state === 'loading'"
            :density="density"
            data-test="assistant-shell-loading"
          />
          <OEmptyState
            v-else-if="state === 'not_found' || state === 'deleted_elsewhere'"
            size="block"
            :backdrop="false"
            :title="
              state === 'not_found'
                ? t('assistant.shell.notFound')
                : deletedHere === 'tab'
                  ? t('assistant.shell.deletedInAnotherTab')
                  : t('assistant.shell.deletedElsewhere')
            "
            :action-label="t('assistant.shell.newChat')"
            :data-test="
              state === 'not_found' ? 'assistant-shell-not-found' : 'assistant-shell-deleted'
            "
            @action="newChat"
          >
            <template #illustration>
              <AssistantMark size="lg" muted />
            </template>
          </OEmptyState>
          <div
            v-else-if="state === 'unavailable'"
            class="px-3 pt-2"
            data-test="assistant-shell-unavailable"
          >
            <AssistantErrorRow
              :message="
                loadTriedAt
                  ? t('assistant.shell.loadFailedAgain', { time: formatOrgTime(loadTriedAt) })
                  : t('assistant.shell.loadFailed')
              "
              retryable
              :retry-label="t('common.retry')"
              data-test="assistant-shell-unavailable-row"
              @retry="retryHistory"
            />
          </div>
          <AssistantWelcome
            v-else-if="state === 'empty' && welcome"
            :variant="density === 'roomy' ? 'roomy' : 'compact'"
            :scope="welcome.scope.value"
            :starters="welcomeStarters"
            :loading="welcome.loading.value"
            :container="container"
            :sid="activeSid"
            :opening="opening"
            @select-starter="onStarter"
            @open-chat="onOpenChat"
          >
            <template v-if="packsOffered" #before-starters>
              <StarterPackCatalogGate :org="org">
                <StarterPackOffer
                  :key="org"
                  :org="org"
                  variant="compact"
                  @digest="(text) => (packDigest = text)"
                />
              </StarterPackCatalogGate>
            </template>
          </AssistantWelcome>
          <slot v-else-if="state === 'conversation'" name="transcript">
            <AssistantTranscript
              ref="transcript"
              :sid="activeSid ?? undefined"
              :density="density"
              @outcome-shown="onOutcomeShown"
            >
              <template #cards>
                <slot name="cards">
                  <!-- Empty, it would still take a flex gap and push the follow-ups down -->
                  <div
                    v-if="decisions"
                    class="flex min-w-0 flex-col gap-2 empty:hidden"
                    data-test="assistant-decisions"
                  >
                    <AssistantActionTimeline
                      v-if="decisions.ledger.length || decisions.unreviewed.length"
                      :entries="decisions.ledger"
                      :unreviewed="decisions.unreviewed"
                      :sid="decisions.sid"
                    />
                    <AssistantApprovalCard
                      v-if="approvalCard"
                      :key="approvalCard.id"
                      :card="approvalCard"
                      :org="decisions.org"
                      :org-name="orgNameOf(decisions.org)"
                      :multi-org="(vuex.state.organizations?.length ?? 0) > 1"
                      :sending="approvalSending"
                      :extendable="capability.approvalExtend === true"
                      :gated="capability.approvalExtendBudgets !== true"
                      @decide="onDecide"
                      @reply="onReply"
                      @extend="onExtend"
                      @announce="(text) => region?.announce(text)"
                    />
                    <AssistantApprovalResult
                      v-else-if="approvalElsewhere"
                      state="waiting_elsewhere"
                      :sid="decisions.sid"
                      @stop="stopElsewhere"
                    />
                    <O2AIPaidUsageConsent v-if="showConsent" />
                  </div>
                </slot>
              </template>
            </AssistantTranscript>
          </slot>
        </div>

        <div
          v-if="state !== 'gate' && !isTerminalBody"
          v-show="!chatsOpen"
          ref="lower"
          :class="[
            'flex shrink-0 flex-col max-md:min-h-0 max-md:shrink max-md:overflow-y-auto',
            centered && 'md:mb-auto md:pb-[8vh]',
            composerOverlay
              ? 'bg-surface-base md:absolute md:start-0 md:end-[var(--o-scrollbar-w,0rem)] md:bottom-0 md:z-10 md:mx-auto md:max-w-188 md:px-1'
              : readingWidth,
          ]"
          :data-overlay="composerOverlay ? '' : undefined"
          data-test="assistant-shell-lower"
        >
          <div
            v-if="elsewhere"
            class="border-border-default flex min-w-0 shrink-0 flex-col gap-1 border-t px-3 py-1"
            data-test="assistant-shell-elsewhere"
          >
            <div class="flex min-w-0 flex-wrap items-center gap-2">
              <OText
                variant="meta"
                as="p"
                class="min-w-0 flex-1"
                data-test="assistant-shell-elsewhere-status"
              >
                {{ elsewhere.line }}
              </OText>
              <OButton
                v-if="elsewhere.stalled"
                variant="ghost"
                size="sm"
                class="shrink-0 max-md:min-h-11 pointer-coarse:min-h-11"
                data-test="assistant-shell-elsewhere-refresh"
                @click="refreshElsewhere"
              >
                {{ t("assistant.shell.refresh") }}
              </OButton>
              <OButton
                v-if="!session?.record.autoresolve"
                variant="outline"
                size="sm"
                :icon-left="assistantGlyph.stop"
                class="shrink-0 max-md:min-h-11 pointer-coarse:min-h-11"
                data-test="assistant-shell-elsewhere-stop"
                @click="stopElsewhere"
              >
                {{ t("assistant.shell.stop") }}
              </OButton>
            </div>
            <OText
              v-if="elsewhere.approval && !session?.record.autoresolve"
              variant="meta"
              as="p"
              data-test="assistant-shell-elsewhere-approval"
            >
              {{ t("assistant.shell.approvalNotAnswerableHere") }}
            </OText>
          </div>
          <!-- A refusal stored nothing, so it sits above the composer that holds the restored prompt (`30` §4.2) -->
          <div v-if="refusalRow" class="shrink-0 px-3 pt-1.5">
            <AssistantTurnOutcome
              kind="refused"
              :error="refusalRow"
              :role="capability.isAdmin ? 'admin' : 'member'"
              :retry-snapshot-available="!!activeSid && store.canRetry(activeSid)"
              :at="refusalAt"
              :org="org"
              :sid="activeSid ?? undefined"
              :online="online"
              :persistence="capability.persistence"
              :signed-in="signedIn"
              :popup-blocked="popupBlocked"
              :credits="metered ? credits.refusal.value : undefined"
              @action="(action) => onOutcomeAction(activeSid!, action, refusalRecord!)"
              @open-here="openSignInHere"
              @retry-ready="onRetryReady"
            />
          </div>
          <p
            v-if="unknownNotice"
            class="text-text-secondary shrink-0 px-3 pb-1 text-xs"
            data-test="assistant-gate-unknown-notice"
          >
            {{ t("assistant.gate.noPermission.unknownNotice", { product }) }}
          </p>
          <!-- With B-06 reporting down, the gate replaces the composer of an empty chat -->
          <AssistantGateState
            v-if="composerLocked"
            reason="unhealthy"
            size="inline"
            :is-admin="capability.isAdmin"
            :context="{ org }"
          />
          <!-- An AutoResolve run's chat refuses a person's turn, so the run page replaces the composer -->
          <div v-else-if="session?.record.autoresolve" class="shrink-0 px-3 pb-3">
            <OBanner
              variant="info"
              dense
              :content="t('assistant.thread.autoresolveRun')"
              data-test="assistant-shell-autoresolve"
            >
              <template #actions>
                <OButton
                  variant="outline"
                  size="sm"
                  class="max-md:min-h-11"
                  data-test="assistant-shell-autoresolve-open"
                  @click="openAutoresolveRun(session.record.autoresolve.runId)"
                >
                  {{ t("assistant.thread.openAutoresolveRun") }}
                </OButton>
              </template>
            </OBanner>
          </div>
          <slot v-else-if="!readOnlyHistory" name="composer">
            <AssistantComposer
              ref="composer"
              :sid="activeSid"
              :host="host"
              :opening="opening"
              :visible="visible"
              :access-lost="accessLost"
              :approval-elsewhere="approvalElsewhere || !!history.elsewhere(activeSid)?.approval"
              :cooldown-reason="
                turnLock
                  ? t(turnLockKey(turnLock))
                  : session?.record.historyUnavailable
                    ? t('assistant.thread.loadToContinue')
                    : coolingDown
                      ? t('assistant.composer.rateLimited')
                      : undefined
              "
              :low-credits="lowCredits"
              :send-chips="digestSendChips"
              @remove-send-chip="dismissDigest(digestKey)"
              @send-chips-withdrawn="onDigestWithdrawn"
              @show-running="openChats"
              @low-credits="onLowCredits"
            >
              <template #chips>
                <slot name="tray">
                  <AssistantContextTray :sid="activeSid" />
                </slot>
              </template>
            </AssistantComposer>
          </slot>
          <AssistantNewChatBelow
            v-if="belowShown"
            class="px-3 pt-5"
            @ask="onAskStarter"
            @open-chat="(sid) => onOpenChat({ sid })"
          />
        </div>
      </div>
      <AssistantWalkthroughPane
        v-if="walkthrough?.entry.value && state === 'conversation'"
        :entry="walkthrough.entry.value"
        :covers="paneCovers"
        @close="walkthrough.close()"
      />
    </div>

    <AssistantShareControl
      v-if="activeSid && state === 'conversation'"
      v-model:open="shareDrawerOpen"
      :sid="activeSid"
      variant="drawer"
      @manage="shareManagerOpen = true"
    />
    <AssistantShareManager v-model:open="shareManagerOpen" initial-scope="mine" />

    <ODialog
      :open="learnOpen"
      size="md"
      :title="t('assistant.name')"
      data-test="assistant-shell-learn-dialog"
      @update:open="(open) => (learnOpen = open)"
    >
      <AssistantGateState
        v-if="learnOpen"
        reason="not_entitled"
        size="hero"
        learn-only
        :is-admin="capability.isAdmin"
        :context="{ org }"
        @action="(cta) => cta === 'close' && (learnOpen = false)"
      />
    </ODialog>
    <AssistantDraftHost />
  </component>
</template>

<script lang="ts">
import type { InjectionKey, Ref } from "vue";

import type { AssistantHostAdapter, Sid } from "@/composables/assistant";

export interface AssistantShellProps {
  placement: "sidebar" | "full" | "docked" | "window";
  /** The chat this shell shows when it is not the primary container's: a window, or the sheet's chat in front. */
  sid?: Sid | null;
  /** The window that holds focus; its title bar reads as the active one. */
  focused?: boolean;
  /** Below 24 rem, when the container knows it from its geometry. */
  narrow?: boolean;
  /** Rendered inside OSheet below `lg`; changes density and the menu items only. */
  sheet?: boolean;
  /** Another view sits over this shell, such as a followed RCA run. */
  covered?: boolean;
  host?: AssistantHostAdapter;
  density?: "compact" | "roomy";
  /** No chat bar: the chat's controls float in its top corner as icons, and the page around it lists the chats. It is the page's main surface, so it offers no Open as move. */
  bare?: boolean;
}

export type ShellState =
  "gate" | "loading" | "not_found" | "deleted_elsewhere" | "unavailable" | "empty" | "conversation";

export type ShellRouteState = "idle" | "loading" | "not_found" | "deleted";

/** What the full view tells its shell about the chat its route asked for. */
export interface ShellRouteContext {
  state: Ref<ShellRouteState>;
  newChat(): void;
}

export const SHELL_ROUTE_CONTEXT: InjectionKey<ShellRouteContext> = Symbol("assistantShellRoute");

/** Tool-step announcements are spaced at least this far apart (`95` §2.2). */
export const STEP_ANNOUNCE_MS = 3_000;

// Longer than the menu's exit animation, so a menu that never hands focus back still opens the share popover.
const MENU_FOCUS_RETURN_MS = 400;

// Every mounted shell sees one history outcome; only the first visible one speaks it.
const historySpoken = new WeakMap<object, number>();

// The last focus request a shell took, so a shell mounting after the open serves it once and a remount never refocuses.
const focusServed = new WeakMap<object, number>();
</script>

<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  effectScope,
  inject,
  nextTick,
  onBeforeUnmount,
  onMounted,
  onScopeDispose,
  provide,
  reactive,
  ref,
  shallowRef,
  toRaw,
  watch,
  type ComputedRef,
} from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";

import { provideAssistantSurface } from "@/components/ai-assistant/common/assistantUi";
import AssistantActionTimeline from "@/components/ai-assistant/approvals/AssistantActionTimeline.vue";
import AssistantApprovalCard from "@/components/ai-assistant/approvals/AssistantApprovalCard.vue";
import AssistantApprovalResult from "@/components/ai-assistant/approvals/AssistantApprovalResult.vue";
import {
  assistantApprovalsHostKey,
  type ApprovalCardDecision,
  type ApprovalCardView,
  type AssistantApprovalsHost,
} from "@/components/ai-assistant/approvals/approvals.types";
import O2AIPaidUsageConsent from "@/components/ai-assistant/chat/O2AIPaidUsageConsent.vue";
import AssistantErrorRow from "@/components/ai-assistant/common/AssistantErrorRow.vue";
import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import AssistantMark from "@/components/ai-assistant/common/AssistantMark.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import AssistantComposer from "@/components/ai-assistant/composer/AssistantComposer.vue";
import {
  announceComposer,
  composerRowOf,
  noteDraftCleared,
} from "@/components/ai-assistant/composer/composerUi";
import AssistantDraftHost from "@/components/ai-assistant/evidence/AssistantDraftHost.vue";
import AssistantContextTray from "@/components/ai-assistant/context/AssistantContextTray.vue";
import AssistantGateState, {
  type GateCta,
} from "@/components/ai-assistant/gate/AssistantGateState.vue";
import AssistantThreadHeader, {
  assistantThreadHostKey,
} from "@/components/ai-assistant/thread/AssistantThreadHeader.vue";
import AssistantShareControl from "@/components/ai-assistant/share/AssistantShareControl.vue";
import AssistantHistoryList from "@/components/ai-assistant/history/AssistantHistoryList.vue";
import AssistantShareManager from "@/components/ai-assistant/share/AssistantShareManager.vue";
import { chatStatusWord } from "@/components/ai-assistant/history/chatStatus";
import AiMemoryPanel from "@/components/ai_memory/AiMemoryPanel.vue";
import AssistantForkSource from "@/components/ai-assistant/thread/AssistantForkSource.vue";
import AssistantTranscript from "@/components/ai-assistant/transcript/AssistantTranscript.vue";
import AssistantTranscriptSkeleton from "@/components/ai-assistant/transcript/AssistantTranscriptSkeleton.vue";
import AssistantWalkthroughPane from "@/components/ai-assistant/evidence/AssistantWalkthroughPane.vue";
import AssistantTurnOutcome, {
  outcomeActionLabel,
  outcomeActionOf,
  type OutcomeAction,
} from "@/components/ai-assistant/turn/AssistantTurnOutcome.vue";
import AssistantNewChatBelow from "@/components/ai-assistant/welcome/AssistantNewChatBelow.vue";
import AssistantWelcome from "@/components/ai-assistant/welcome/AssistantWelcome.vue";
import {
  adoptPendingDismissal,
  clearPendingDismissal,
  digestDismissed,
  dismissDigest,
  packDigestChip,
  packStarter,
  PACK_DIGEST_CHIP_ID,
  PENDING_DIGEST,
} from "@/components/ai-assistant/welcome/starterWelcome";
import { STARTER_PACKS_ENABLED } from "@/constants/starterPacks";
import {
  approvalOutcomeOf,
  assistantApprovals,
  createWalkthroughHost,
  orgDisplayName,
  isRunning,
  MAX_CHIP_BYTES,
  MAX_FLOATING_CHATS,
  noteAssistantKeydown,
  markSignedIn,
  queryRunOf,
  registerAssistantFocusTarget,
  runHistoryTarget,
  starterPayload,
  turnLockKey,
  useAssistantCapability,
  useAssistantCredits,
  useCreditNotice,
  useAssistantName,
  useAssistantHistory,
  useAssistantRuns,
  useAssistantStarters,
  useAssistantStore,
  useOtherAccountSignedIn,
  useSignedOutElsewhere,
  stopElsewhere as stopHeldTurn,
  useTurnLock,
  type AssistantError,
  type AssistantSession,
  type Container,
  type GateReason,
  type ContextChip,
  type Starter,
} from "@/composables/assistant";
import {
  assistantEvidenceHostKey,
  assistantSessionSourceKey,
  assistantTranscriptHostKey,
  assistantWalkthroughKey,
  pushFromThread,
  recordedLedger,
  homeQueryFrom,
  openTabWithoutOpener,
  takeFullTabHandoff,
  useViewedChat,
  type AssistantEvidenceHost,
  type AssistantTranscriptHost,
} from "@/composables/assistant/pure";
import useBreakpoint from "@/composables/useBreakpoint";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useChatConsentSurface } from "@/composables/usePaidOverageConsent";
import { trackAssistant } from "@/services/assistantAnalytics";
import { refreshSession } from "@/services/http";
import type { ChatMessage, TurnOutcomeRecord } from "@/ts/interfaces/chat";
import { raw, useI18nTyped } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";
import { aiToolsetsState } from "@/utils/enterpriseFeatures";
import { formatCount, formatOrgIsoDay, formatOrgTime } from "@/utils/formatters";

import AssistantModeButtons from "./AssistantModeButtons.vue";
import { flyIntoTab, MINIMISED_TAB_SELECTOR } from "./minimiseMotion";
import AssistantStatusRegion from "./AssistantStatusRegion.vue";
import { closeLockedPanel, useLockedPanel, useOpeningMotion } from "./shellHelpers";
import { leaveFullThreadRoute } from "./useAssistantPlaces";

// Overlays opened from here are teleported to body, so they carry the assistant colour roles with them.
provideAssistantSurface();

const props = withDefaults(defineProps<AssistantShellProps>(), {
  sid: undefined,
  focused: false,
  narrow: false,
  sheet: false,
  covered: false,
  host: undefined,
  density: "compact",
  bare: false,
});

defineSlots<{
  "chrome-start"?: () => unknown;
  "container-actions"?: () => unknown;
  notice?: () => unknown;
  transcript?: () => unknown;
  cards?: () => unknown;
  tray?: () => unknown;
  composer?: () => unknown;
}>();

const { t, te } = useI18nTyped();
const { product } = useAssistantName();
const store = useAssistantStore();
const history = useAssistantHistory();
const capability = useAssistantCapability();
const runs = useAssistantRuns();
const lockedPanel = useLockedPanel();
const routeContext = inject(SHELL_ROUTE_CONTEXT, null);
const route = useRoute();
const router = useRouter();
const vuex = useStore();
const { lgUp } = useBreakpoint();
const root = ref<HTMLElement | null>(null);
const lower = ref<HTMLElement | null>(null);
const region = ref<InstanceType<typeof AssistantStatusRegion> | null>(null);
const threadHeader = ref<InstanceType<typeof AssistantThreadHeader> | null>(null);
const chrome = ref<HTMLElement | null>(null);
const memoryOpen = ref(false);
const composer = ref<InstanceType<typeof AssistantComposer> | null>(null);
const transcript = ref<InstanceType<typeof AssistantTranscript> | null>(null);
const online = ref(typeof navigator === "undefined" || navigator.onLine !== false);
const signedIn = ref(false);
const popupBlocked = ref(false);
const dismissedRefusal = shallowRef<unknown>(null);
const learnOpen = ref(false);
const shareManagerOpen = ref(false);
const shareDrawerOpen = ref(false);
const shareQuickOpen = ref(false);
const loadTriedAt = ref<number | null>(null);
const openedByUser = ref(false);

const org = computed<string>(() => vuex.state.selectedOrganization?.identifier ?? "");
// A window keeps its own chat, so two chats stream side by side and neither moves the sidebar's.
const scopedSid = computed(() => props.sid ?? null);
const activeSid = computed(() => scopedSid.value ?? store.state.shell.activeSid);
const session = computed(() => store.state.sessions[activeSid.value ?? ""] ?? null);
const gateReason = computed<GateReason>(() =>
  capability.gate.value === "off_for_org" ? "off_for_org" : "no_permission",
);

// Losing access mid-session never takes the chat or the draft off the screen (D7 decision 1).
const hasContent = computed(
  () => !!session.value?.messages.length || !!session.value?.composer.text.trim(),
);
const accessLost = computed(() => capability.gate.value === "no_permission" && hasContent.value);
const historyOnly = computed(
  () => capability.gate.value === "no_permission" && capability.value.canReadHistory === true,
);
// A role that may only read its chats gets no composer; a typed draft keeps it, as access loss does.
const readOnlyHistory = computed(() => historyOnly.value && !session.value?.composer.text.trim());

const state = computed<ShellState>(() => {
  const gate = capability.gate.value;
  // A read-only role still opens a chat of its own; with none open it sees the gate.
  const reading = historyOnly.value && !!activeSid.value;
  if (gate === "off_for_org" || (gate === "no_permission" && !hasContent.value && !reading))
    return "gate";
  const routed = routeContext?.state.value ?? "idle";
  if (routed === "loading") return "loading";
  if (routed === "not_found") return "not_found";
  if (routed === "deleted") return "deleted_elsewhere";
  if (deletedHere.value && !session.value?.messages.length) return "deleted_elsewhere";
  if (!session.value) return store.state.ready ? "empty" : "loading";
  if (session.value.messages.length) return "conversation";
  return session.value.record.historyUnavailable ? "unavailable" : "empty";
});

const isTerminalBody = computed(
  () => state.value === "not_found" || state.value === "deleted_elsewhere",
);
const showTitle = computed(() => state.value !== "gate" && !isTerminalBody.value);
// Memory is read and noted outside any one chat, so it is offered before a chat exists too.
const memoryShown = computed(
  () => capability.value.canChat !== "no" && aiToolsetsState(vuex.state.zoConfig) === "enabled",
);
const b06 = computed(() => capability.value.source === "capabilities");
const signedOutElsewhere = useSignedOutElsewhere();
const otherAccount = useOtherAccountSignedIn();
const turnLock = useTurnLock(() => activeSid.value);
// The turn the hint stopped already says so in its own outcome; the row speaks only for the rest.
const notice = computed(() => {
  if (otherAccount.value) return "other_account" as const;
  if (signedOutElsewhere.value)
    return session.value?.turn.state === "failed" && session.value.turn.error.code === "signed_out"
      ? null
      : ("signed_out" as const);
  return capability.gate.value === "unhealthy" && !b06.value ? ("unhealthy" as const) : null;
});
// A chat with a conversation of its own says the outage in its turns, Retry included; only an empty one gets the gate.
const ownConversation = computed(
  () =>
    !!session.value && (session.value.messages.length > 0 || session.value.turn.state !== "idle"),
);
const composerLocked = computed(
  () => capability.gate.value === "unhealthy" && b06.value && !ownConversation.value,
);
const unknownNotice = computed(() => capability.unknownNotice.value);

const container = computed<Container>(() => {
  if (props.placement === "full") return "full_view";
  if (props.placement === "window") return "window";
  if (props.sheet || !lgUp.value) return "sheet";
  return props.placement === "docked" && props.host ? `docked.${props.host.id}` : "sidebar";
});

// A window closes from its own title bar, and the full page is left by navigating.
const closable = computed(() => props.placement !== "window" && props.placement !== "full");

const chromeClasses = computed(() => {
  // A bare shell's row leads with the chat's title, controls at the end, ruled off like Home's rail.
  if (props.bare)
    return "border-border-subtle flex min-h-14 shrink-0 items-center border-b px-4 py-2";
  // The panels' bar opens on the logo, which wants the panel's own inset, not a button's.
  const start = props.placement === "sidebar" || props.placement === "docked" ? "ps-3" : "ps-1";
  const base = `border-border-default flex shrink-0 items-center gap-1 border-b ${start} pe-2`;
  if (props.placement === "window")
    return [
      base,
      "h-10 cursor-grab",
      props.focused
        ? "bg-surface-tint-accent [&_[data-test=assistant-thread-title]]:text-text-heading"
        : "bg-surface-panel [&_[data-test=assistant-thread-title]]:text-text-secondary",
    ];
  if (props.sheet) return [base, "h-11"];
  if (props.placement === "sidebar") return [base, "h-toolbar-row"];
  return [base, "h-10 max-md:h-11"];
});
const readingWidth = computed(() =>
  props.placement === "full" ? "mx-auto w-full max-w-180" : undefined,
);
// A new full-page chat holds its greeting and composer mid-page; the first message docks the composer.
// A phone keeps it at the bottom, in thumb reach.
const centered = computed(() => props.placement === "full" && state.value === "empty");
// The full page's log scrolls under its composer, so one scrollbar runs the pane's whole height.
// A full-page or side-panel chat minimises into the same rail as a window, once it has something to keep.
const minimisable = computed(
  () =>
    (props.placement === "full" || (props.placement === "sidebar" && !props.sheet)) &&
    lgUp.value &&
    state.value === "conversation" &&
    store.state.shell.windows.length < MAX_FLOATING_CHATS,
);
const composerOverlay = computed(
  () => props.placement === "full" && state.value === "conversation" && !chatsOpen.value,
);
// Recent chats sit under the composer at every width, in the same order as Home.
const belowShown = computed(() => centered.value && !!welcome.value);
// The Chats view hides the chat instead of unmounting it, so its draft, scroll and stream carry on.
const chatsOpen = ref(false);
// The phone sheet's only move is to the full page, so its menus show that move directly.
const onlyFullPage = computed(() => props.sheet && props.placement === "sidebar");
provide(assistantThreadHostKey, {
  newChat,
  currentSid: () => activeSid.value,
  openChat: (sid) => openChat({ sid }),
  chats: { open: chatsOpen, set: (open: boolean) => (chatsOpen.value = open) },
  object: () =>
    props.placement === "docked" && props.host
      ? {
          title: props.host.objectTitle(),
          newLabel: String(
            t("assistant.thread.newChatAbout", { object: raw(props.host.objectTitle()) }),
          ),
        }
      : null,
});

const historyUnavailable = computed(
  () => state.value === "conversation" && !!session.value?.record.historyUnavailable,
);

// The chat this container last showed; a deletion of it elsewhere replaces the body, never another chat.
const lastShownSid = ref<Sid | null>(null);
const deletedHere = ref<"tab" | "server" | null>(null);
watch(
  activeSid,
  (sid) => {
    if (!sid) return;
    lastShownSid.value = sid;
    deletedHere.value = null;
  },
  { immediate: true },
);
// Without the header there is no Back, so a gate or a terminal state closes the view.
watch(showTitle, (shown) => {
  if (!shown) chatsOpen.value = false;
});
// Seen clears the chat's badge on every device, so it needs the transcript itself on screen.
useViewedChat(() =>
  state.value === "conversation" &&
  !chatsOpen.value &&
  !props.covered &&
  !(props.sheet && store.state.shell.sheetSnap === "peek")
    ? activeSid.value
    : null,
);
watch(
  () => history.deletedNotice.value,
  (notice) => {
    if (!notice) return;
    // A chat opened from a list replaces an empty body; a chat with a transcript is never replaced.
    if (
      notice.opening
        ? !session.value?.messages.length
        : notice.sid === lastShownSid.value && !activeSid.value
    )
      deletedHere.value = notice.via;
  },
);

watch(
  () => history.announcement.value?.seq,
  (seq) => {
    const text = history.announcement.value?.text;
    if (!seq || !text || !visible.value || seq <= (historySpoken.get(history) ?? 0)) return;
    historySpoken.set(history, seq);
    region.value?.announce(text);
  },
);

async function retryHistory(): Promise<void> {
  const sid = activeSid.value;
  if (!sid) return;
  await history.open({ sid }).catch(() => undefined);
  loadTriedAt.value = state.value === "unavailable" ? Date.now() : null;
}

function refreshElsewhere(): void {
  if (activeSid.value) history.refreshElsewhere(activeSid.value);
}

const visible = computed(() => {
  if (state.value === "gate") return props.placement === "sidebar" && !!lockedPanel.value;
  if (scopedSid.value) return true;
  const kind = store.state.shell.placement.kind;
  return kind === props.placement;
});

// The opening plays only on the open that showed this container, never on a remount or a new chat.
const { opening } = useOpeningMotion(() => visible.value);

const landmark = computed(() => {
  const name = t("assistant.name");
  if (props.sheet) return { tag: "div", attrs: {} };
  if (props.placement === "sidebar") return { tag: "aside", attrs: { "aria-label": name } };
  if (props.placement === "window") return { tag: "div", attrs: {} };
  return { tag: "section", attrs: { role: "region", "aria-label": name } };
});

// Every credit surface is Cloud only and never on a locked door.
const metered = computed(
  () => capability.value.edition === "cloud" && capability.assistantCanChat.value,
);
const credits = useAssistantCredits(
  () => org.value,
  () => metered.value,
  () => capability.value.isAdmin,
);

// The old chat showed the low-credit warning above the input; the composer strip carries it now.
const creditNotice = useCreditNotice(
  () => store.state.userOrgKey,
  () => (metered.value ? credits.usage.value : null),
  () => visible.value,
);
const lowCredits = computed(() => {
  const threshold = creditNotice.threshold.value;
  const usage = credits.usage.value;
  return threshold && usage ? { threshold, usage } : null;
});

function onLowCredits(action: "manage" | "dismiss"): void {
  if (action === "dismiss") creditNotice.dismiss();
  else creditNotice.noteAction("manage");
}

// The welcome's data is built only once the welcome shows, so a gated container never reads it (IW-05 AC 10).
const welcomeScope = effectScope();
const welcome = shallowRef<ReturnType<typeof useAssistantStarters> | null>(null);
const page = () => (props.placement === "full" ? "assistant" : String(route.name ?? ""));
watch(
  () => state.value === "empty",
  (empty) => {
    if (!empty || welcome.value) return;
    welcome.value =
      welcomeScope.run(() => useAssistantStarters({ page, host: props.host })) ?? null;
  },
  { immediate: true },
);
onScopeDispose(() => welcomeScope.stop());

// Pack code loads only where the offer can show: a panel's empty chat in an org with packs on.
const StarterPackCatalogGate = defineAsyncComponent(
  () => import("@/components/starterPacks/StarterPackCatalogGate.vue"),
);
const StarterPackOffer = defineAsyncComponent(
  () => import("@/components/starterPacks/StarterPackOffer.vue"),
);
// Packs are offered on a general new chat in the main panel only: never in a dock, a window,
// the full page, or a chat an editor or page opened about one of its objects.
const packsOffered = computed(
  () =>
    STARTER_PACKS_ENABLED &&
    !!org.value &&
    props.placement === "sidebar" &&
    !props.sid &&
    (!session.value || session.value.origin.objectKind === "none"),
);
const packDigest = ref<string | null>(null);
// While packs are offered, the first starter asks about them with their digest beside it.
const welcomeStarters = computed<Starter[]>(() => {
  const starters = welcome.value?.starters.value ?? [];
  if (!packDigest.value) return starters;
  return [packStarter(packDigest.value, t), ...starters].map((starter, index) => ({
    ...starter,
    dataTest: `assistant-starter-${index}` as const,
  }));
});
// A new chat's first message carries the digest unless the user removes it; the draft itself stays empty.
const digestKey = computed(() => activeSid.value ?? PENDING_DIGEST);
const digestSendChips = computed<ContextChip[]>(() => {
  const digest = packDigest.value;
  if (!packsOffered.value || !digest || session.value?.messages.length) return [];
  if (digestDismissed(digestKey.value)) return [];
  const held = session.value?.composer.chips ?? [];
  if (held.some((chip) => chip.id === PACK_DIGEST_CHIP_ID)) return [];
  const chip = packDigestChip(digest, t);
  // A digest the draft has no room for would be dropped at send, so it is not offered.
  const bytes = held.reduce((sum, other) => sum + other.sizeBytes, 0);
  return bytes + chip.sizeBytes > MAX_CHIP_BYTES ? [] : [chip];
});
// A removal before the chat existed belongs to the chat the first keystroke starts.
watch(activeSid, (now, before) => {
  if (now && !before) adoptPendingDismissal(now);
});
// One that never got a chat ends with the welcome or the panel, so the next empty chat offers it again.
watch([packDigest, visible], ([digest, shown]) => {
  if (!digest || !shown) clearPendingDismissal();
});
// A refused send takes back the chip it added; that is not the user removing it.
const digestWithdrawn = new Set<string>();
function onDigestWithdrawn(sid: string): void {
  digestWithdrawn.add(sid);
  void nextTick(() => digestWithdrawn.delete(sid));
}
// Removing a digest chip the pack starter staged removes the digest from that chat too.
const digestStaged = computed(
  () => !!session.value?.composer.chips.some((chip) => chip.id === PACK_DIGEST_CHIP_ID),
);
watch(
  () => [activeSid.value, digestStaged.value] as const,
  ([sid, staged], [wasSid, was]) => {
    if (!sid || sid !== wasSid || staged || !was || session.value?.messages.length) return;
    if (!digestWithdrawn.delete(sid)) dismissDigest(sid);
  },
);
// The transcript imports no store (constraint 29); the shell hands it the session and the actions it may ask for.
const messageSources = new Map<string, ComputedRef<ChatMessage[]>>();
provide(assistantSessionSourceKey, (sid) => {
  let source = messageSources.get(sid);
  if (!source) {
    source = computed(() => store.state.sessions[sid]?.messages ?? []);
    messageSources.set(sid, source);
  }
  return source;
});
watch(
  () => Object.keys(store.state.sessions).join("\n"),
  (keys) => {
    const live = new Set(keys.split("\n"));
    for (const sid of messageSources.keys()) if (!live.has(sid)) messageSources.delete(sid);
  },
);

const transcriptHost: AssistantTranscriptHost = {
  session: (sid) => store.state.sessions[sid] ?? null,
  setFollow: (sid, follow) => store.setFollow(sid, follow),
  setScroll(sid, top) {
    const target = store.state.sessions[sid];
    if (target) target.scroll.top = top;
  },
  selectVersion: (sid, turnId, n) => store.selectVersion(sid, turnId, n),
  outcomeAction: (sid, action, outcome) => onOutcomeAction(sid, action, outcome),
  isAdmin: () => capability.value.isAdmin,
  persistence: () => capability.value.persistence,
  online: () => online.value,
  canRetry: (sid) => store.canRetry(sid),
  focusComposer: focusAfterAction,
};
provide(assistantTranscriptHostKey, transcriptHost);

// Every evidence action goes through the store's dispatch; the shell only lends it session state.
const evidenceHost: AssistantEvidenceHost = {
  dispatch: (sid, action) => store.dispatch(sid, action),
  session: (sid) => store.state.sessions[sid] ?? null,
  capability: () => capability.value,
  queryRun: (sid, blockId) => queryRunOf(sid, blockId),
  prefersNewTab: () => props.placement === "docked" || props.host?.isDirty() === true,
  currentOrg: () => org.value || null,
  markOpened: (sid, blockId) =>
    store.annotate(sid, blockId, { linkOutcome: { openedAt: Date.now() } }),
  toggleStep: (sid, callId) => store.toggleStep(sid, callId),
  announce: (sid, text) => announceComposer(sid, text),
  host: () => (props.placement === "docked" ? (props.host ?? null) : null),
};
provide(assistantEvidenceHostKey, evidenceHost);

// Only the full page has room for the pane; side and floating keep the trail under the answer (D5).
const walkthrough =
  props.placement === "full"
    ? createWalkthroughHost({
        sid: () => activeSid.value,
        userOrgKey: () => store.state.userOrgKey,
      })
    : null;
if (walkthrough) provide(assistantWalkthroughKey, walkthrough);
const paneCovers = ref<HTMLElement | null>(null);

const role = computed(() => (capability.value.isAdmin ? "admin" : "member"));

const refusal = computed<AssistantError | null>(() => {
  const turn = session.value?.turn;
  if (turn?.state !== "refused" || dismissedRefusal.value === toRaw(turn)) return null;
  return turn.error;
});

// The composer's own row states these, so the row above it stays away.
const refusalRow = computed(() =>
  session.value && composerRowOf(session.value.turn) ? null : refusal.value,
);

const refusalRecord = computed<TurnOutcomeRecord | null>(() =>
  refusal.value
    ? {
        kind: "failed",
        code: refusal.value.code,
        ...(refusal.value.turnId && { turnId: refusal.value.turnId }),
      }
    : null,
);

// The refusal's own end time, kept on the session, so a remounted shell shows the same deadline.
const refusalSeenAt = ref(Date.now());
const refusalAt = computed(() => session.value?.turnMeta.endedAt ?? refusalSeenAt.value);
const clock = ref(Date.now());
let cooldownTimer: ReturnType<typeof setInterval> | null = null;
const cooldownUntil = computed(() => {
  const error = refusal.value;
  return error?.code === "rate_limited" && error.retryAfterMs
    ? refusalAt.value + error.retryAfterMs
    : 0;
});
// Send waits out the same `retry_after` as the refusal's Retry, so the two paths agree (`80` §2.4).
const coolingDown = computed(() => cooldownUntil.value > clock.value);

// The cards render in the visible container only; a hidden one shows the header light and its toast.
const decisions = computed(() => {
  const current = session.value;
  if (!current || !visible.value || state.value !== "conversation") return null;
  const unreviewed = current.messages.flatMap((message) =>
    (message.contentBlocks ?? []).flatMap((block) =>
      block.policy?.kind === "unreviewed" ? [block.policy] : [],
    ),
  );
  const ledger = [...current.ledger, ...recordedLedger(current.messages, current.ledger)].sort(
    (a, b) => a.at - b.at,
  );
  return { sid: current.sid, org: current.org, ledger, unreviewed };
});

// An AutoResolve run's approvals are answered on its run page, never in its read-only chat.
const approvalCard = computed<ApprovalCardView | null>(() => {
  const current = session.value;
  const pending = current?.pendingApproval;
  if (!decisions.value || !current || !pending || current.record.autoresolve) return null;
  const block = current.messages
    .flatMap((message) => message.contentBlocks ?? [])
    .find((candidate) => candidate.approval?.id === pending.id)?.approval;
  return { typed: false, ...block, ...pending };
});

const approvalSending = computed(() => {
  const id = approvalCard.value?.id;
  return !!id && approvalOutcomeOf(session.value, id).outcome?.state === "sending";
});

const approvalElsewhere = computed(
  () =>
    !!decisions.value &&
    turnLock.value === "approval_elsewhere" &&
    !session.value?.record.autoresolve,
);

// Another tab or device runs this turn: server truth by tail or poll, and Stop still reaches it.
const elsewhere = computed(() => {
  const current = session.value;
  if (!current || !isRunning(current.turn) || current.turnMeta.ownedByThisTab) return null;
  // A card this tab holds again after a reload is the one status while it waits (B1).
  if (current.pendingApproval) return null;
  const view = history.elsewhere(current.sid);
  const mode = view?.mode ?? "hint";
  const line =
    mode === "stalled"
      ? t("assistant.shell.stillRunningRefresh")
      : view?.ownedHere
        ? t("assistant.shell.answeringHerePolling")
        : view?.evidence === false
          ? t("assistant.runs.state.reconnecting")
          : mode === "polling"
            ? t("assistant.shell.answeringElsewherePolling")
            : t("assistant.shell.answeringElsewhere");
  return {
    line,
    stalled: mode === "stalled",
    approval: !!view?.approval && !approvalElsewhere.value,
  };
});

// The elsewhere line speaks when it appears and when polling gives up, never on every poll.
watch(
  () => (elsewhere.value ? (elsewhere.value.stalled ? "stalled" : "running") : null),
  (mode, before) => {
    if (!mode || mode === before || !visible.value || !elsewhere.value) return;
    region.value?.announce(elsewhere.value.line);
  },
);

// The org-wide paid-usage prompt shows here while this chat's turn waits on it, else in the global dialog.
const awaitingConsent = computed(
  () => !!decisions.value && session.value?.turn.state === "awaiting_consent",
);
// A closed container stays mounted, so only a visible one may keep the prompt out of the dialog.
const { showInChat } = useChatConsentSurface(() => awaitingConsent.value && visible.value);
const showConsent = computed(() => awaitingConsent.value && showInChat.value);

const reviewClock = ref(Date.now());
let reviewTimer: ReturnType<typeof setInterval> | null = null;

// A full phone sheet covers the notice, so the waiting request becomes one row under the bar.
const sheetRequest = computed(() =>
  props.sheet && store.state.shell.sheetSnap === "full"
    ? (runs.decisions.value.find((row) => !row.otherOrg) ?? null)
    : null,
);
const sheetRequestWord = computed(() =>
  chatStatusWord("needs_you", sheetRequest.value?.expiresAt, reviewClock.value, t),
);

// A Full page tab opened from another tab's chat starts with that chat's draft.
watch(
  () => (props.placement === "full" ? activeSid.value : null),
  (sid) => {
    const chat = sid ? store.state.sessions[sid] : undefined;
    const key = store.state.userOrgKey;
    if (!sid || !chat || !key) return;
    const handoff = takeFullTabHandoff(key, sid, isBlank(chat));
    if (!handoff) return;
    store.stage(sid, { text: handoff.text, chips: handoff.chips, mode: "replace" });
    for (const image of handoff.images ?? []) store.addImage(sid, image);
    if (handoff.agentId) store.pickAgent(sid, handoff.agentId, "door");
    if (handoff.card) history.takeHandedCard(sid, handoff.card.turnId, handoff.card.block);
  },
  { immediate: true },
);

// The request reached from another chat, so its record alone leads back there.
const cameFrom = reactive(new Map<Sid, { from: Sid; approvalId: string }>());
watch(activeSid, (sid, before) => {
  const pending = store.state.sessions[sid ?? ""]?.pendingApproval;
  if (sid && before && pending) cameFrom.set(sid, { from: before, approvalId: pending.id });
});

function backTarget(sid: Sid, approvalId?: string): { title: string; org?: string } | null {
  const entry = cameFrom.get(sid);
  const back = entry ? store.state.sessions[entry.from] : null;
  if (!back || entry?.approvalId !== approvalId) return null;
  const crossOrg = back.org !== store.state.sessions[sid]?.org;
  return {
    title: String(back.title ?? t("assistant.thread.newChatTitle")),
    ...(crossOrg && { org: orgNameOf(back.org) }),
  };
}

function folderName(id: string): string | null {
  const byType: Record<string, { folderId: string; name: string }[]> =
    vuex.state.organizationData?.foldersByType ?? {};
  const folders = Object.values(byType).flat();
  return folders.find((folder) => folder.folderId === id)?.name ?? null;
}

function goBack(sid: Sid): void {
  const entry = cameFrom.get(sid);
  if (!entry) return;
  cameFrom.delete(sid);
  void openChat({ sid: entry.from }).then(
    () => focusEntry(),
    () => undefined,
  );
}

const approvalsHost: AssistantApprovalsHost = {
  backTarget,
  goBack,
  folderName,
  pendingId: (sid) => store.state.sessions[sid]?.pendingApproval?.id ?? null,
  currentUser: () => vuex.state.userInfo?.email ?? "",
  sendAgain: (sid, id) => void assistantApprovals()?.sendAgain(sid, id),
  askAgain: (sid, id) => void assistantApprovals()?.askAgain(sid, id),
  stop: (sid) =>
    void stopHeldTurn(sid).then((stopped) => {
      if (!stopped) void toast({ variant: "error", message: t("assistant.outcome.stopItFailed") });
    }),
  undo: (sid, ledgerId) =>
    assistantApprovals()?.undo(sid, ledgerId) ?? Promise.resolve({ ok: false, reason: "failed" }),
  gated: () => capability.value.approvalExtendBudgets !== true,
};
provide(assistantApprovalsHostKey, approvalsHost);

function orgNameOf(id: string): string {
  return orgDisplayName(id, vuex.state.selectedOrganization, vuex.state.organizations);
}

function onDecide({ decision, approvalId }: ApprovalCardDecision): void {
  const sid = activeSid.value;
  if (sid) void store.decideApproval(sid, decision, approvalId);
}

// Reply is the composer's own mode: one text entry, its Enter answers the card.
function onReply(): void {
  const sid = activeSid.value;
  const id = approvalCard.value?.id;
  if (!sid || !id) return;
  store.startReply(sid, id);
  void nextTick(() => composer.value?.focusInput("end"));
}

function onExtend(): void {
  const sid = activeSid.value;
  if (sid) void assistantApprovals()?.extend(sid);
}

function stopElsewhere(): void {
  const sid = activeSid.value;
  if (sid) approvalsHost.stop(sid);
}

function reviewSheetRequest(): void {
  if (sheetRequest.value) void runs.open(sheetRequest.value, { focus: "card" });
}

function goToAnswer(): boolean {
  return !!transcript.value?.focusLatestAnswer();
}

// A failure or refusal says its state word and names its one action in the same sentence (`95` §2.2).
function announcementText(key: string, params: Record<string, unknown>): ReturnType<typeof t> {
  const text = t(key, params);
  const turn = session.value?.turn;
  if (
    !key.startsWith("assistant.error.") ||
    (turn?.state !== "failed" && turn?.state !== "refused")
  )
    return text;
  const state = turn.state === "failed" ? "failed" : "notSent";
  // While `retry_after` runs, Retry is unavailable, so the line names the wait, not an available action.
  const waitMs = turn.error.retryAfterMs
    ? (session.value?.turnMeta.endedAt ?? Date.now()) + turn.error.retryAfterMs - Date.now()
    : 0;
  if (waitMs > 0)
    return t(`assistant.announce.${state}RetryIn`, { title: text, s: Math.ceil(waitMs / 1000) });
  const action = outcomeActionOf(turn.state, turn.error, {
    role: role.value,
    persistence: capability.value.persistence,
    signedIn: signedIn.value,
    gated: capability.value.approvalExtendBudgets !== true,
  });
  if (!action) return t(`assistant.announce.${state}`, { title: text });
  const label = outcomeActionLabel(action, turn.error.code, role.value, t, te);
  return t(`assistant.announce.${state}WithAction`, { title: text, action: label });
}

// Tool steps are spoken at most once per STEP_ANNOUNCE_MS, the latest one winning (`95` §2.2).
function announceLine(key: string, params: Record<string, unknown>): void {
  const text = announcementText(key, params);
  if (stepTimer) clearTimeout(stepTimer);
  stepTimer = null;
  const wait = stepSpokenAt + STEP_ANNOUNCE_MS - Date.now();
  if (!key.startsWith("assistant.step.") || wait <= 0) {
    if (key.startsWith("assistant.step.")) stepSpokenAt = Date.now();
    return region.value?.announce(text);
  }
  stepTimer = setTimeout(() => {
    stepTimer = null;
    stepSpokenAt = Date.now();
    region.value?.announce(text);
  }, wait);
}

function onOutcomeAction(sid: string, action: OutcomeAction, outcome: TurnOutcomeRecord): void {
  const query = { org_identifier: org.value };
  const started = document.activeElement;
  switch (action) {
    case "ask_again":
      if ((outcome.kind === "expired" || outcome.code === "approval_expired") && askAgainCard(sid))
        return focusAfterAction();
      signedIn.value = false;
      void store.retry(sid);
      return focusAfterAction();
    case "retry":
      signedIn.value = false;
      void store.retry(sid);
      return focusAfterAction();
    case "continue":
      signedIn.value = false;
      void store.continueTurn(sid);
      return focusAfterAction();
    case "edit_resend":
      return stagePrompt(sid, outcome.turnId);
    case "stop_it":
      void stopBusy(sid).then((stopped) => stopped && focusAfterRequest(started));
      return;
    case "show_running":
      return openChats();
    case "sign_in":
      return signIn();
    case "retry_save":
      void store.retrySave(sid, outcome.turnId ?? store.state.sessions[sid]?.turnMeta.turnId ?? "");
      return focusAfterAction();
    case "reload_chat":
      void store.openSession({ sid }).then(
        () => focusAfterRequest(started),
        () => undefined,
      );
      return;
    case "open_iam_roles":
      return void pushFromThread(router, { name: "roles", query }).catch(() => undefined);
    case "manage_usage":
    case "view_plans":
      return void pushFromThread(router, { name: "plans", query }).catch(() => undefined);
    case "copy_request":
      return copyCreditRequest();
    default:
      return;
  }
}

// What an account manager needs to add credits: the org, its count when known, and the day.
function copyCreditRequest(): void {
  const usage = credits.usage.value;
  const params = { org: raw(org.value), date: raw(formatOrgIsoDay(Date.now())) };
  const text = usage
    ? t("assistant.credits.copyRequest", {
        ...params,
        used: raw(formatCount(usage.credits_used)),
        limit: raw(formatCount(usage.credits_limit)),
      })
    : t("assistant.credits.copyRequestNoUsage", params);
  void copyToClipboard(text, t, { successMessage: t("common.copied") });
}

// An expired card asks for itself again in one short turn, never a resend of the original prompt.
function askAgainCard(sid: string): boolean {
  const id = [...(store.state.sessions[sid]?.messages ?? [])]
    .reverse()
    .flatMap((message) => [...(message.contentBlocks ?? [])].reverse())
    .find((block) => block.approval)?.approval?.id;
  const approvals = assistantApprovals();
  if (!id || !approvals) return false;
  void approvals.askAgain(sid, id);
  return true;
}

// A half sheet grows so the new outcome's title and action fit; no "Expanded.", the outcome's own line is speaking (`30` §4.3).
function onOutcomeShown(): void {
  if (props.sheet && store.state.shell.sheetSnap === "half") store.setSheetSnap("full");
}

function onRetryReady(): void {
  clock.value = Date.now();
  region.value?.announce(t("assistant.outcome.canRetryNow"));
}

// After a round-trip, focus moves only if the reader is still on the control that started it (or it unmounted).
function focusAfterRequest(started: Element | null): void {
  void nextTick(() => {
    const active = document.activeElement;
    if (active === started || !active || active === document.body) focusEntry();
  });
}

// The pressed control unmounts with its block or bar, so focus goes to the composer, never to the page.
function focusAfterAction(): void {
  void nextTick(focusEntry);
}

// Edit and resend from an outcome puts the original prompt back in the composer; nothing sends (HT-02 edge).
function stagePrompt(sid: string, turnId: string | undefined): void {
  const messages = store.state.sessions[sid]?.messages ?? [];
  const prompt =
    messages.find((message) => message.role === "user" && message.turnId === turnId) ??
    [...messages].reverse().find((message) => message.role === "user");
  if (!prompt) return;
  store.stage(sid, {
    text: String(prompt.content ?? ""),
    chips: (prompt.chips ?? []).map((chip) => ({ ...toRaw(chip) })),
    mode: "replace",
  });
  focusEntry();
}

// `turn_busy`'s Stop it cancels the turn that holds the lease, never the refused one (B-03).
async function stopBusy(sid: string): Promise<boolean> {
  const turn = store.state.sessions[sid]?.turn;
  const activeTurnId = turn?.state === "refused" ? (turn.error.turnId ?? null) : null;
  const stopped = await store.cancelTurn(sid, activeTurnId);
  region.value?.announce(
    stopped ? t("assistant.outcome.stopItSent") : t("assistant.outcome.stopItFailed"),
  );
  if (stopped && turn) dismissedRefusal.value = toRaw(turn);
  return stopped;
}

let awaitingSignIn = false;
let stepTimer: ReturnType<typeof setTimeout> | null = null;
let stepSpokenAt = Number.NEGATIVE_INFINITY;

// The sign-in runs in a new tab so this one keeps its page and draft (`80` §2.3; round 1 E-01).
function signIn(): void {
  awaitingSignIn = true;
  // Without `noopener` a blocked tab shows as null; the tab is this app's own page and loses its opener at once.
  const tab = window.open(router.resolve({ name: "closeTab" }).href, "_blank");
  if (tab) tab.opener = null;
  popupBlocked.value = !tab;
}

// This tab's chats belong to the signed-out account; only a fresh page load takes the new one.
function reloadPage(): void {
  window.location.reload();
}

// Signing in here reloads this page, so the sign-in returns to it and the saved draft comes back.
function openSignInHere(): void {
  store.drafts.flush();
  window.location.reload();
}

async function onVisibility(): Promise<void> {
  if (!awaitingSignIn || document.visibilityState !== "visible") return;
  awaitingSignIn = false;
  if ((await refreshSession()) !== "refreshed") return;
  signedIn.value = true;
  markSignedIn();
  region.value?.announce(t("assistant.outcome.signedIn"));
}

function onOnline(): void {
  online.value = true;
  if (refusal.value?.code === "offline") region.value?.announce(t("assistant.outcome.backOnline"));
}

function onOffline(): void {
  online.value = false;
}

const offs: (() => void)[] = [];

onMounted(() => {
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  document.addEventListener("visibilitychange", onVisibility);
  offs.push(
    registerAssistantFocusTarget("answer", () => visible.value && goToAnswer()),
    // Ctrl+I reaches the inline paid-usage prompt as it does an approval card.
    registerAssistantFocusTarget("card", () => {
      const first = showConsent.value
        ? root.value?.querySelector<HTMLElement>(
            '[data-test="o2-ai-paid-usage-consent"] :is(a, button, [role="checkbox"]):not([disabled])',
          )
        : null;
      first?.focus();
      return !!first;
    }),
    () => window.removeEventListener("online", onOnline),
    () => window.removeEventListener("offline", onOffline),
    () => document.removeEventListener("visibilitychange", onVisibility),
  );
});

onBeforeUnmount(() => {
  offs.forEach((off) => off());
  if (stepTimer) clearTimeout(stepTimer);
  if (cooldownTimer) clearInterval(cooldownTimer);
  if (reviewTimer) clearInterval(reviewTimer);
});

watch(
  () => typeof sheetRequest.value?.expiresAt === "number",
  (counting) => {
    if (reviewTimer) clearInterval(reviewTimer);
    reviewClock.value = Date.now();
    reviewTimer = counting ? setInterval(() => (reviewClock.value = Date.now()), 1_000) : null;
  },
  { immediate: true },
);

// A resolved card unmounts under the pressed button; focus goes to its record's action, else the composer.
watch(
  () =>
    [
      session.value?.pendingApproval?.id ?? null,
      session.value?.turn.state === "awaiting_consent",
    ] as const,
  async ([id, consent], [before, hadConsent]) => {
    if ((!before || id) && (!hadConsent || consent)) return;
    await nextTick();
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const action = before
      ? root.value?.querySelector<HTMLElement>(
          `[data-approval-id="${CSS.escape(before)}"] :is([data-approval-line], a, button:not([data-approval-back]))`,
        )
      : null;
    if (action) action.focus();
    else focusEntry();
  },
);

watch(
  cooldownUntil,
  (until) => {
    if (cooldownTimer) clearInterval(cooldownTimer);
    cooldownTimer = null;
    clock.value = Date.now();
    if (until <= clock.value) return;
    cooldownTimer = setInterval(() => {
      clock.value = Date.now();
      if (clock.value < until || !cooldownTimer) return;
      clearInterval(cooldownTimer);
      cooldownTimer = null;
    }, 1_000);
  },
  { immediate: true },
);

let restoredText: string | null = null;

// Read after the restore lands, so the restored prompt itself never counts as an edit.
watch(
  refusal,
  (error) => {
    if (error) refusalSeenAt.value = Date.now();
    restoredText = error ? (session.value?.composer.text ?? "") : null;
  },
  { flush: "post" },
);

// A declined consent note clears on the first keystroke after it (CC-06 AC 4).
watch(
  () => session.value?.composer.text,
  (text) => {
    const turn = session.value?.turn;
    if (turn?.state !== "refused" || turn.error.code !== "consent_declined") return;
    if (restoredText !== null && text !== restoredText) dismissedRefusal.value = toRaw(turn);
  },
);

function recordKeydown(): void {
  noteAssistantKeydown();
}

function focusEntry(): void {
  if (composer.value) return composer.value.focusInput("end");
  const el = root.value;
  const target =
    el?.querySelector<HTMLElement>("[data-assistant-composer]") ??
    el?.querySelector<HTMLElement>('[data-test="assistant-gate-state"] button') ??
    el;
  target?.focus();
}

function ensureSession(): string {
  return (
    activeSid.value ??
    store.createSession({
      origin: { entryKind: "empty_state", objectKind: "none", container: container.value },
    })
  );
}

function onStarter(starter: Starter): void {
  const sid = ensureSession();
  const payload = starterPayload(starter, org.value);
  if (composer.value) return composer.value.prefill(payload);
  const draft = store.state.sessions[sid]?.composer.text.trim() ?? "";
  store.stage(sid, { ...payload, mode: draft ? "append" : "replace" });
  focusEntry();
}

function openAutoresolveRun(runId: string | null): void {
  const query = { org_identifier: session.value?.org ?? org.value };
  void router.push(
    runId
      ? { name: "autoresolveRun", params: { id: runId }, query }
      : { name: "autoresolve", query: { ...query, tab: "runs" } },
  );
}

function onAskStarter(prompt: string): void {
  void composer.value?.sendPrompt(prompt);
}

// A deleted chat shows its own state; any other failure says so instead of doing nothing.
function onOpenChat(target: { sid: Sid } | { chatId: number }): void {
  void openChat(target).catch((err: { code?: string } | null) => {
    if (err?.code === "deleted_elsewhere") return;
    void toast({ variant: "error", message: t("assistant.history.openFailed") });
  });
}

function openChat(target: { sid: Sid } | { chatId: number }): Promise<Sid> {
  const own = scopedSid.value;
  return own ? store.openInWindow(own, target) : store.openSession(target, { focus: true });
}

// A bare shell has no Chats button, so the page's rail takes the request when one is mounted.
function openChats(): void {
  if (threadHeader.value) threadHeader.value.openChats();
  else if (props.bare) runHistoryTarget();
}

function closeChats(): void {
  chatsOpen.value = false;
  void nextTick(() => threadHeader.value?.focusChats());
}

// The title menu hands focus back to its trigger after its exit animation, which would close a popover opened sooner.
function afterTitleMenu(show: () => void): void {
  const el = root.value;
  if (!el || el.contains(document.activeElement)) return show();
  const open = () => {
    clearTimeout(timer);
    el.removeEventListener("focusin", open);
    show();
  };
  const timer = setTimeout(open, MENU_FOCUS_RETURN_MS);
  el.addEventListener("focusin", open);
}

function openQuickShare(): void {
  afterTitleMenu(() => (shareQuickOpen.value = true));
}

function openShareDrawer(): void {
  shareQuickOpen.value = false;
  shareDrawerOpen.value = true;
}

// The previous chat keeps its draft; "Bring it here" moves it into the new chat (SH-03 AC 6, CT-06 AC 5, V6).
function newChat(): void {
  deletedHere.value = null;
  history.clearDeletedNotice();
  if (routeContext) return routeContext.newChat();
  const previous = session.value;
  const { text = "", chips = [], images = [] } = previous?.composer ?? {};
  const drafted = !!text.trim() || chips.length > 0 || images.length > 0;
  const sid = freshChat(previous?.sid ?? null);
  // A window's old chat keeps its draft in its own minimised window.
  if (!previous || !drafted || previous.sid === sid || store.windowOf(previous.sid)) return;
  noteDraftCleared(sid, { token: null, from: previous.sid, at: Date.now() });
  trackAssistant("ai_composer_cleared", { reason: "new_chat", undone: false });
}

// The chat flies into the tab and becomes a minimised window; the full page starts over, the side panel closes.
let minimising = false;
async function minimise(): Promise<void> {
  const sid = activeSid.value;
  if (!sid || minimising) return;
  minimising = true;
  const flight = paneCovers.value ? await flyIntoTab(paneCovers.value) : null;
  if (props.placement === "full") newChat();
  if (store.floatChat(sid, { focus: "none" }).ok) store.minimiseWindow(sid, "button");
  await nextTick();
  flight?.release();
  minimising = false;
  // The closed panel took the focused button with it, so focus follows the chat into the tray.
  if (props.placement === "sidebar")
    document.querySelector<HTMLElement>(MINIMISED_TAB_SELECTOR)?.focus();
}

// A window's New opens its own window and minimises this one; the primary container's goes through the store's active chat.
function freshChat(previous: Sid | null): Sid {
  const own = scopedSid.value;
  if (!own) {
    return store.startNewChat({
      origin: { entryKind: "thread_new", objectKind: "none", container: container.value },
    });
  }
  if (previous && isBlank(store.state.sessions[previous])) return previous;
  if (store.state.shell.windows.length >= MAX_FLOATING_CHATS) return own;
  const sid = store.createSession({
    origin: { entryKind: "thread_new", objectKind: "none", container: container.value },
    detached: true,
  });
  if (!store.newChatWindow(own, sid)) store.replaceWindowChat(own, sid);
  return sid;
}

function isBlank(chat: AssistantSession | undefined): boolean {
  if (!chat) return true;
  const { text, chips, images } = chat.composer;
  return !chat.messages.length && !text.trim() && !chips.length && !images.length;
}

// Under a cross-tab lock the retry is refused; the reader hears why instead of nothing happening.
function retry(): void {
  const sid = activeSid.value;
  if (!sid) return;
  if (turnLock.value) return region.value?.announce(t(turnLockKey(turnLock.value)));
  void store.retry(sid);
}

function sheetToFull(): void {
  const sid = activeSid.value;
  trackAssistant("ai_container_moved", {
    from: "sheet",
    to: "full",
    turn_running: !!session.value && isRunning(session.value.turn),
  });
  store.moveTo({ kind: "full" });
  void router.push({
    name: "assistant",
    params: sid ? { chatId: sid } : {},
    query: homeQueryFrom(route),
  });
}

// The locked sidebar has no placement to move, so its full view is the route's hero gate; a phone keeps it in this tab.
function openInFullView(): void {
  const to = { name: "assistant", query: homeQueryFrom(route) };
  if (!props.sheet) {
    closeLockedPanel();
    openTabWithoutOpener(router.resolve(to).href);
    return;
  }
  closeLockedPanel("move");
  void router.push(to);
}

function closeContainer(): void {
  trackAssistant("ai_container_closed", { reason: "close" });
  closeLockedPanel();
  if (scopedSid.value) return store.closeWindow(scopedSid.value);
  store.close("close");
  if (props.placement === "full") leaveFullThreadRoute(router, route);
}

// A request from the page's button, the notice or a late mount opens All chats in the primary container.
watch(
  () => runs.openRequested.value && visible.value && !scopedSid.value,
  (requested) => {
    if (!requested) return;
    runs.takeOpenRequest();
    openChats();
  },
  { immediate: true, flush: "post" },
);

// Once per refusal: a second chat ending changes nothing the reader has not been told (`95` §2.2).
let freedFor: string | null = null;
watch(
  () => runs.active.value,
  (active, before) => {
    const turn = session.value?.turn;
    if (active >= before || turn?.state !== "refused" || turn.error.code !== "run_limit_member")
      return;
    const turnId = session.value?.turnMeta.turnId ?? null;
    if (freedFor === turnId) return;
    freedFor = turnId;
    region.value?.announce(t("assistant.limit.slotFree"));
  },
);

function onGateAction(cta: GateCta): void {
  if (cta === "learn_more") learnOpen.value = true;
}

// An explicit open focuses the composer once; the sheet keeps it mounted, so this works there too.
watch(
  () => store.focusRequest.value?.seq,
  async (seq) => {
    if (seq === undefined || !visible.value || !servesRequest()) return;
    focusServed.set(store, seq);
    openedByUser.value = true;
    await nextTick();
    focusEntry();
  },
);

// A request names its window; `null` is the primary container's.
function servesRequest(): boolean {
  return (store.focusRequest.value?.window ?? null) === (scopedSid.value ?? null);
}

// A late request is served only while it is the latest and focus has not moved on; a rejected one is retired so no remount replays it.
function lateRequestVerdict(seq: number): "serve" | "retire" | "skip" {
  const request = store.focusRequest.value;
  if (
    !request ||
    request.seq !== seq ||
    focusServed.get(store) === seq ||
    !visible.value ||
    !servesRequest()
  )
    return "skip";
  if (request.superseded) return "retire";
  const active = document.activeElement;
  if (!active || active === document.body || root.value?.contains(active)) return "serve";
  return active === request.from?.deref() ? "serve" : "retire";
}

// Records the verdict and says whether to serve; only a visible shell retires, so a hidden placement never voids the visible one's request.
function takeLateRequest(seq: number): boolean {
  const verdict = lateRequestVerdict(seq);
  if (verdict !== "skip") focusServed.set(store, seq);
  return verdict === "serve";
}

// The host chunk can load after a click or chord already opened it, so no seq change is left for the watcher above.
onMounted(async () => {
  const seq = store.focusRequest.value?.seq;
  if (seq === undefined) return;
  if (lateRequestVerdict(seq) !== "serve") {
    takeLateRequest(seq);
    return;
  }
  await nextTick();
  if (!takeLateRequest(seq)) return;
  openedByUser.value = true;
  focusEntry();
  if (!scopedSid.value) region.value?.announce(t("assistant.announce.opened", { product }));
});

// Only an open that asked for focus is the user's; a restore or a silent route enter says nothing.
let seqWhenHidden = store.focusRequest.value?.seq;
watch(visible, async (shown) => {
  if (!shown) {
    seqWhenHidden = store.focusRequest.value?.seq;
    openedByUser.value = false;
    return;
  }
  await nextTick();
  if (store.focusRequest.value?.seq !== seqWhenHidden || openedByUser.value)
    region.value?.announce(t("assistant.announce.opened", { product }));
});

watch(
  () => lockedPanel.value,
  async (locked) => {
    if (!locked || props.placement !== "sidebar") return;
    openedByUser.value = true;
    await nextTick();
    region.value?.announce(t("assistant.gate.announce.locked", { product }));
  },
  { immediate: true },
);

watch(
  () => store.announcement.value,
  (line) => {
    if (!line || !visible.value || line.sid !== activeSid.value) return;
    announceLine(line.key, line.params ?? {});
  },
);

watch(
  () => state.value === "loading" && visible.value,
  (loading) => {
    if (loading) region.value?.announce(t("assistant.shell.loadingChat"));
  },
);

const MIN_SHEET_TRANSCRIPT_PX = 240;
// The cramped grow runs once per open, so a user who snaps back to half or peek keeps it.
let crampedGrown = false;
watch(visible, (shown) => shown || (crampedGrown = false));

// A half sheet whose composer area no longer fits grows to full, so no chip, cap line or control hides in a scroll box (V5).
watch(lower, (el, _was, onCleanup) => {
  if (!el || !props.sheet || typeof ResizeObserver === "undefined") return;
  // Only content that grew moves the snap; a user who drags back to half is not bounced to full.
  let lastContent = 0;
  const grow = () => {
    // A peeked or closed sheet measures 0; that is not content shrinking, so it never makes the next show look like growth.
    if (!el.clientHeight) return;
    const grew = el.scrollHeight > lastContent + 1;
    lastContent = el.scrollHeight;
    const shell = root.value;
    // On a short phone the full composer leaves too little for the transcript, so the sheet opens taller; this holds even when the content did not grow.
    const cramped =
      !crampedGrown &&
      (el.previousElementSibling?.clientHeight ?? Infinity) < MIN_SHEET_TRANSCRIPT_PX;
    if (!grew && !cramped) return;
    const overflows =
      cramped ||
      el.scrollHeight > el.clientHeight + 1 ||
      (!!shell && shell.scrollHeight > shell.clientHeight + 1);
    if (!overflows || store.state.shell.sheetSnap !== "half") return;
    store.setSheetSnap("full");
    // The cramped grow is part of opening, so it keeps the open announcement instead of saying Expanded.
    if (cramped) crampedGrown = true;
    else region.value?.announce(t("assistant.announce.sheetExpanded"));
  };
  const sizes = new ResizeObserver(grow);
  const watchChildren = () => {
    sizes.disconnect();
    sizes.observe(el);
    if (el.previousElementSibling) sizes.observe(el.previousElementSibling);
    for (const child of Array.from(el.children)) sizes.observe(child);
  };
  const children = new MutationObserver(watchChildren);
  children.observe(el, { childList: true });
  watchChildren();
  onCleanup(() => {
    sizes.disconnect();
    children.disconnect();
  });
});

// Memory opens from a menu item, so its popover has no trigger: focus left in it or dropped goes back to the menu.
function returnMemoryFocus(event: Event): void {
  const at = document.activeElement;
  const content = event.target instanceof Node ? event.target : null;
  if (at && at !== document.body && !content?.contains(at)) return;
  event.preventDefault();
  threadHeader.value?.focusActions();
}

// The full page's composer runs to the bottom edge, so the minimised chips sit above it instead of on its controls.
watch(
  // The overlay flag is a source too: turning it on can leave the composer's size unchanged, so no resize fires.
  () => [props.placement === "full" ? lower.value : null, composerOverlay.value] as const,
  ([el], _was, onCleanup) => {
    if (!el || typeof ResizeObserver === "undefined") return;
    const style = document.documentElement.style;
    const lift = (): void => {
      // The log pads its end by the composer it scrolls under, and the composer stops short of its scrollbar.
      const overlaid = getComputedStyle(el).position === "absolute" && el.clientHeight > 0;
      const log = root.value?.querySelector<HTMLElement>("[data-transcript-scroll]");
      const bar = log ? log.offsetWidth - log.clientWidth : 0;
      if (overlaid) {
        root.value?.style.setProperty("--o-composer-h", `${el.clientHeight / 16}rem`);
        root.value?.style.setProperty("--o-scrollbar-w", `${bar / 16}rem`);
      } else {
        root.value?.style.removeProperty("--o-composer-h");
        root.value?.style.removeProperty("--o-scrollbar-w");
      }
      if (!el.clientHeight) {
        style.removeProperty("--o-tray-lift");
        return;
      }
      const top = el.getBoundingClientRect().top;
      style.setProperty("--o-tray-lift", String((window.innerHeight - top) / 16 + 0.5));
    };
    const sizes = new ResizeObserver(lift);
    sizes.observe(el);
    window.addEventListener("resize", lift, { passive: true });
    lift();
    onCleanup(() => {
      sizes.disconnect();
      window.removeEventListener("resize", lift);
      style.removeProperty("--o-tray-lift");
      root.value?.style.removeProperty("--o-composer-h");
      root.value?.style.removeProperty("--o-scrollbar-w");
    });
  },
  { flush: "post" },
);

defineExpose({ focusEntry, openSharedLinks: () => (shareManagerOpen.value = true) });
</script>
