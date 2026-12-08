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
  <span data-test="assistant-mention-text"
    ><template v-for="part in parts" :key="part.chipId ?? part.start"
      ><span
        v-if="part.token && variant === 'layer'"
        :class="[MENTION_TOKEN_CLASS, '-mx-0.5 px-0.5']"
        :data-mention-chip="part.chipId"
        data-test="assistant-mention-token"
        ><span class="relative text-transparent"
          >{{ part.text.slice(0, 1)
          }}<OIcon
            :name="part.glyph"
            size="xs"
            class="text-assistant-primary absolute inset-0 m-auto"
            data-test="assistant-mention-token-icon" /></span
        >{{ part.text.slice(1) }}</span
      ><span
        v-else-if="part.token"
        :class="[
          MENTION_TOKEN_CLASS,
          'inline-flex items-center gap-0.5 px-1 py-px align-baseline leading-4.5',
        ]"
        :data-mention-chip="part.chipId"
        data-test="assistant-mention-token"
        ><OIcon
          :name="part.glyph"
          size="xs"
          class="text-assistant-primary shrink-0"
          data-test="assistant-mention-token-icon"
        />{{ part.text.slice(1) }}</span
      ><template v-else>{{ part.text }}</template></template
    ></span
  >
</template>

<script lang="ts">
import type { ContextChip } from "@/composables/assistant";

export interface AssistantMentionTextProps {
  text: string;
  /** The message's chips; each one's token in the text draws tinted. */
  chips: readonly ContextChip[];
  /** `layer` keeps every character where a textarea above it puts them; `chip` draws a sent message. */
  variant?: "layer" | "chip";
}
</script>

<script setup lang="ts">
import { computed } from "vue";

import { chipGlyph } from "@/components/ai-assistant/common/glyphs";
import OIcon from "@/lib/core/Icon/OIcon.vue";

import { MENTION_TOKEN_CLASS, mentionParts } from "./mentionTokens";

const props = withDefaults(defineProps<AssistantMentionTextProps>(), { variant: "chip" });

const parts = computed(() => {
  const kinds = new Map(props.chips.map((chip) => [chip.id, chip.kind]));
  return mentionParts(props.text, props.chips).map((part) => ({
    ...part,
    glyph: chipGlyph[kinds.get(part.chipId ?? "") ?? "stream"],
  }));
});
</script>
