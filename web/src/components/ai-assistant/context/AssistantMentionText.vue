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
    ><template v-for="part in parts" :key="part.start"
      ><span v-if="part.token" :class="MENTION_TOKEN_CLASS" data-test="assistant-mention-token">{{
        part.text
      }}</span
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
}
</script>

<script setup lang="ts">
import { computed } from "vue";

import { MENTION_TOKEN_CLASS, mentionParts } from "./mentionTokens";

const props = defineProps<AssistantMentionTextProps>();

const parts = computed(() => mentionParts(props.text, props.chips));
</script>
