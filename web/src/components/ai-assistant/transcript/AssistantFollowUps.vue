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
  <section
    class="flex min-w-0 flex-col items-start gap-1.5"
    :aria-label="t('assistant.transcript.followUps')"
    data-test="assistant-follow-ups"
  >
    <OButton
      v-for="item in items"
      :key="item"
      variant="outline"
      size="xs"
      :icon-left="REPLY_ICON"
      :class="[CHIP_CLASS, TOUCH_TARGET_CLASS]"
      data-test="assistant-follow-up"
      @click="emit('pick', item)"
    >
      <OTruncatedText class="min-w-0">{{ raw(item) }}</OTruncatedText>
    </OButton>
  </section>
</template>

<script setup lang="ts">
import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import OButton from "@/lib/core/Button/OButton.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { raw, useI18nTyped } from "@/types/i18n";

// A suggestion answers the turn above, so it reads as a reply, quieter than the answer itself.
const REPLY_ICON: IconName = "subdirectory-arrow-right";
const CHIP_CLASS =
  "max-w-full min-w-0 font-normal! text-text-secondary! hover:text-text-body! focus-visible:text-text-body!";

defineProps<{ items: string[] }>();

const emit = defineEmits<{ (e: "pick", text: string): void }>();

const { t } = useI18nTyped();
</script>
