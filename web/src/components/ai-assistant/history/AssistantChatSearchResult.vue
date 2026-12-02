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
  <li
    :id="id"
    role="option"
    :aria-selected="active"
    :class="[
      'rounded-default flex min-w-0 cursor-pointer items-center gap-3 px-2 py-2 max-md:min-h-11 pointer-coarse:min-h-11',
      active && 'bg-surface-subtle',
      dense && 'items-start gap-2 ps-3 pe-2',
    ]"
    :data-sid="result.sid"
    :data-active="active ? '' : undefined"
    tabindex="-1"
    data-test="assistant-chat-search-result"
    @pointermove="emit('point')"
    @click="emit('choose')"
    @keydown.enter="emit('choose')"
  >
    <OIcon
      v-if="!dense"
      :name="assistantGlyph.thread"
      size="sm"
      class="text-text-secondary shrink-0"
      aria-hidden="true"
    />
    <span class="flex min-w-0 flex-1 flex-col">
      <span class="text-text-body truncate text-sm" data-test="assistant-chat-search-title">
        <template v-for="(part, n) in result.title" :key="n">
          <mark v-if="part.hit" :class="MARK_CLASS">{{ part.text }}</mark>
          <template v-else>{{ part.text }}</template>
        </template>
      </span>
      <span
        v-if="result.snippet"
        class="text-text-secondary truncate text-xs"
        data-test="assistant-chat-search-snippet"
      >
        <template v-for="(part, n) in result.snippet" :key="n">
          <mark v-if="part.hit" :class="MARK_CLASS">{{ part.text }}</mark>
          <template v-else>{{ part.text }}</template>
        </template>
      </span>
    </span>
    <span
      v-if="!dense"
      class="text-text-secondary shrink-0 text-xs tabular-nums"
      data-test="assistant-chat-search-date"
      >{{ formatRelative(result.updatedAt, now) }}</span
    >
  </li>
</template>

<script setup lang="ts">
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { formatRelative } from "@/utils/formatters";

import type { ChatSearchResult } from "./useChatSearch";

withDefaults(
  defineProps<{
    id: string;
    result: ChatSearchResult;
    active: boolean;
    now: number;
    /** In the chat list: no glyph or date, so the matches line up with the rows they replace. */
    dense?: boolean;
  }>(),
  { dense: false },
);

const emit = defineEmits<{ point: []; choose: [] }>();

const MARK_CLASS = "text-text-heading bg-transparent font-semibold";
</script>
