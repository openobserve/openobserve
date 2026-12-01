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
  <OButton
    variant="ghost-primary"
    size="chip"
    :aria-expanded="open ? 'true' : 'false'"
    :aria-label="
      live || label
        ? undefined
        : open
          ? t('assistant.walkthrough.hide')
          : t('assistant.walkthrough.show')
    "
    :aria-controls="WALKTHROUGH_PANE_ID"
    :class="[
      'max-w-full self-start px-2.5! font-medium',
      open ? 'bg-surface-accent-active! text-text-heading!' : 'bg-surface-accent-hover!',
      TOUCH_TARGET_CLASS,
    ]"
    data-test="assistant-walkthrough-chip"
    :data-open="open ? '' : undefined"
    @click="emit('toggle')"
  >
    <!-- A live chip is named by its text, so a screen reader hears the step and elapsed time too. -->
    <span v-if="live" class="sr-only">{{
      open ? t("assistant.walkthrough.hide") : t("assistant.walkthrough.show")
    }}</span>
    <AssistantTurnStatus
      v-if="live"
      variant="chip"
      :turn="live.turn"
      :meta="live.meta"
      :owned-by-this-tab="live.ownedByThisTab"
      :answer="live.answer"
    />
    <span v-else class="truncate">{{
      label ?? (open ? t("assistant.walkthrough.hide") : t("assistant.walkthrough.show"))
    }}</span>
    <OIcon :name="assistantGlyph.next" size="xs" class="shrink-0" aria-hidden="true" />
  </OButton>
</template>

<script lang="ts">
import type { TurnMeta, TurnState } from "@/composables/assistant/pure";
import type { ChatMessage } from "@/ts/interfaces/chat";

/** The pane the chip opens; one per page, so its id is fixed. */
export const WALKTHROUGH_PANE_ID = "assistant-walkthrough-pane";

export interface WalkthroughLiveStatus {
  turn: TurnState;
  meta: TurnMeta;
  ownedByThisTab: boolean;
  answer: ChatMessage | null;
}
</script>

<script setup lang="ts">
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import AssistantTurnStatus from "@/components/ai-assistant/turn/AssistantTurnStatus.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";

withDefaults(
  defineProps<{
    open: boolean;
    /** A running turn's status replaces the label, so the answer has one status line (D4). */
    live?: WalkthroughLiveStatus | null;
    /** The answer's step count, the same words the inline steps toggle shows in a narrower view. */
    label?: I18nText | null;
  }>(),
  { live: null, label: null },
);

const emit = defineEmits<{ (e: "toggle"): void }>();

const { t } = useI18nTyped();
</script>
