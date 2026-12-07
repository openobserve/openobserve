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
    v-if="widerOffer || $slots.default"
    class="text-text-secondary flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5"
    data-test="assistant-answer-end"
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
</template>

<script setup lang="ts">
import { computed, inject } from "vue";

import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import {
  answerQueriesAllEmpty,
  assistantEvidenceHostKey,
  isTerminal,
  turnAnnotationKey,
  turnLockKey,
  useTurnLock,
  widerPeriodText,
  type AssistantTurnView,
} from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import type { ChatMessage } from "@/ts/interfaces/chat";
import { useI18nTyped, type I18nText } from "@/types/i18n";

const props = withDefaults(
  defineProps<{
    message: ChatMessage;
    readonly?: boolean;
    turn?: AssistantTurnView | null;
  }>(),
  { readonly: false, turn: null },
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

function rerunWider(): void {
  const sid = props.turn?.sid;
  if (!sid || !evidence || blocked.value || !props.turn) return;
  void evidence.dispatch(sid, { kind: "rerun_wider", turnId: props.turn.turnId });
}
</script>
