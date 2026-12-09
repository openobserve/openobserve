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
    v-if="steer"
    class="flex min-w-0 flex-col items-end gap-1"
    data-test="assistant-steer"
    :data-state="steer.state"
  >
    <p
      class="text-text-body rounded-surface border-border-strong max-w-[80%] min-w-0 border border-dashed px-3.5 py-2 text-sm break-words whitespace-pre-wrap"
      data-test="assistant-steer-text"
    >
      {{ steer.text }}
    </p>
    <OText
      variant="meta"
      as="p"
      class="flex items-center gap-1 text-end"
      data-test="assistant-steer-tag"
    >
      <OIcon
        v-if="steer.state === 'read'"
        :name="assistantGlyph.done"
        size="xs"
        class="text-status-success-text shrink-0"
        aria-hidden="true"
      />
      <span>{{ tag }}</span>
    </OText>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";

import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import type { ContentBlock } from "@/ts/interfaces/chat";
import { useI18nTyped } from "@/types/i18n";

const props = withDefaults(
  defineProps<{
    /** As a registered renderer: the `steer` block of the answer. */
    block?: ContentBlock | null;
    readonly?: boolean;
    blockId?: string;
    density?: "compact" | "roomy";
    message?: unknown;
    turn?: unknown;
  }>(),
  { block: null, readonly: false, blockId: "", density: "compact" },
);

const { t } = useI18nTyped();

const steer = computed(() => props.block?.steer ?? null);

const tag = computed(() => {
  switch (steer.value?.state) {
    case "read":
      return t("assistant.steer.read");
    case "unread":
      return t("assistant.steer.unread");
    case "pending":
      return t("assistant.steer.pending");
    default:
      return t("assistant.steer.sent");
  }
});
</script>
