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
    v-if="widerOffer || $slots.default || unavailable > 0"
    class="flex min-w-0 flex-col gap-1"
    data-test="assistant-answer-end"
  >
    <div
      v-if="widerOffer || $slots.default"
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
      <slot />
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
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, inject } from "vue";

import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import {
  answerQueriesAllEmpty,
  assistantEvidenceHostKey,
  isTerminal,
  stepsOf,
  turnAnnotationKey,
  turnLockKey,
  useTurnLock,
  widerPeriodText,
  type AssistantTurnView,
} from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import type { ChatMessage } from "@/ts/interfaces/chat";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

import { chatStreamOf } from "./evidenceText";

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
  }>(),
  { readonly: false, turn: null, unavailable: 0 },
);

defineSlots<{ default?: () => unknown }>();

const { t } = useI18nTyped();
const evidence = props.readonly ? null : inject(assistantEvidenceHostKey, null);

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
  const stream = chatStreamOf(stepsOf(props.message, props.turn?.org ?? ""));
  return stream
    ? t("assistant.evidence.noAccess", { n, stream: raw(stream) }, n)
    : t("assistant.evidence.noAccessPlain", { n }, n);
});

function rerunWider(): void {
  const sid = props.turn?.sid;
  if (!sid || !evidence || blocked.value || !props.turn) return;
  void evidence.dispatch(sid, { kind: "rerun_wider", turnId: props.turn.turnId });
}
</script>
