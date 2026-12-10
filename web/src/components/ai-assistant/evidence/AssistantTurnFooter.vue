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
    v-if="visible"
    class="text-text-secondary flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1 text-xs leading-5"
    data-test="assistant-turn-footer"
  >
    <OPopover
      side="top"
      align="start"
      :aria-label="t('assistant.footer.notSaved')"
      content-class="p-2 text-xs"
    >
      <template #trigger>
        <OButton
          variant="ghost"
          size="xs"
          :class="TOUCH_TARGET_CLASS"
          data-test="assistant-turn-footer-not-saved"
        >
          {{ t("assistant.footer.notSaved") }}
        </OButton>
      </template>
      <OText variant="meta" as="p" data-dd-privacy="mask" data-assistant-surface>{{
        t("assistant.footer.notSavedHint")
      }}</OText>
    </OPopover>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";

import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import { footerOf, type AssistantTurnView } from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import type { ChatMessage, ContentBlock } from "@/ts/interfaces/chat";
import { useI18nTyped } from "@/types/i18n";

const props = withDefaults(
  defineProps<{
    block?: ContentBlock;
    blockId?: string;
    message: ChatMessage;
    readonly?: boolean;
    density?: "compact" | "roomy";
    turn?: AssistantTurnView | null;
  }>(),
  { block: undefined, blockId: "", readonly: false, density: "compact", turn: null },
);

const { t } = useI18nTyped();

const outcome = computed(() => props.turn?.outcome ?? "done");
const footer = computed(() => footerOf(props.message));
const notSaved = computed(
  () => outcome.value === "done_not_saved" || footer.value?.persisted === false,
);
const visible = computed(() => outcome.value !== "live" && notSaved.value);
</script>
