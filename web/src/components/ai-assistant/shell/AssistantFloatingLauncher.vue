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
    class="flex max-w-[calc(100vw-2rem)] flex-wrap-reverse items-center justify-end gap-2"
    data-test="assistant-launcher"
  >
    <OButton
      v-if="othersShown && othersCount > 0"
      ref="toggleButton"
      variant="outline"
      size="sm"
      :class="['gap-1.5', CHIP_FILL]"
      :aria-expanded="expanded ? 'true' : 'false'"
      :data-signal="othersSignal ?? undefined"
      data-test="assistant-launcher-toggle"
      @click="emit('toggle')"
    >
      <AssistantStatusDot v-if="othersSignal" :state="othersSignal" placement="inline" />
      <AssistantSpark v-else :size="16" />
      <span>{{ t("assistant.threadsBar.title") }}</span>
      <span class="text-text-secondary tabular-nums" data-test="assistant-launcher-count">{{
        othersCount
      }}</span>
    </OButton>
  </div>
</template>

<script lang="ts">
import type { AssistantSignal } from "@/components/ai-assistant/common/assistantUi";

export interface AssistantFloatingLauncherProps {
  /** Chats and live incidents not on screen, behind the Threads chip. */
  othersCount: number;
  /** The most urgent signal among them. */
  othersSignal: AssistantSignal | null;
  /** A chat container is open, which already says what the Threads chip would. */
  othersShown: boolean;
  expanded: boolean;
}

// The outline variant paints bg-transparent, which outranks a plain bg utility.
const CHIP_FILL =
  "bg-surface-base! enabled:hover:bg-button-outline-hover-bg! enabled:active:bg-button-outline-active-bg! shadow-md";
</script>

<script setup lang="ts">
import { ref } from "vue";

import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import AssistantStatusDot from "@/components/ai-assistant/common/AssistantStatusDot.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { useI18nTyped } from "@/types/i18n";

defineProps<AssistantFloatingLauncherProps>();

const emit = defineEmits<{ toggle: [] }>();

const { t } = useI18nTyped();
const root = ref<HTMLElement | null>(null);
const toggleButton = ref<{ $el?: HTMLElement } | null>(null);

function focus(): void {
  toggleButton.value?.$el?.focus();
}

defineExpose({ focus });
</script>
