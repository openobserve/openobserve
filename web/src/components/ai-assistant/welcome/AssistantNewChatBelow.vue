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
  <div class="flex min-w-0 flex-col" data-test="assistant-new-chat-below">
    <div
      v-if="firstChat"
      class="flex min-w-0 justify-center"
      data-test="assistant-first-chat-starter"
    >
      <OButton
        variant="outline"
        size="sm"
        class="text-text-body! font-normal max-md:min-h-11 pointer-coarse:min-h-11"
        data-test="assistant-first-chat-ask"
        @click="emit('ask', String(t('assistant.welcome.whatCanYouDo')))"
      >
        {{ t("assistant.welcome.whatCanYouDo") }}
      </OButton>
    </div>
  </div>
</template>

<script lang="ts">
export interface AssistantNewChatBelowEmits {
  (e: "ask", prompt: string): void;
}
</script>

<script setup lang="ts">
import { computed, onMounted } from "vue";

import { useAssistantHistory } from "@/composables/assistant";
import OButton from "@/lib/core/Button/OButton.vue";
import { useI18nTyped } from "@/types/i18n";

const emit = defineEmits<AssistantNewChatBelowEmits>();

const { t } = useI18nTyped();
const history = useAssistantHistory();
const rows = history.recent(1);

// Only a list read that came back empty makes a first chat; a failed read never claims there are none.
const firstChat = computed(
  () => rows.value.length === 0 && history.listState.value.status === "ready",
);

onMounted(() => history.ensureLoaded());
</script>
