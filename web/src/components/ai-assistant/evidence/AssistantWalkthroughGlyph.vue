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
  <span
    class="flex size-3.5 shrink-0 items-center justify-center motion-reduce:**:animate-none"
    :data-state="state"
    aria-hidden="true"
  >
    <OSpinner v-if="state === 'running'" variant="ring" size="xs" />
    <OIcon
      v-else
      :name="GLYPHS[state]"
      size="xs"
      :class="
        state === 'done'
          ? 'text-status-success-text'
          : state === 'failed'
            ? 'text-status-error-text'
            : 'text-text-secondary'
      "
    />
  </span>
</template>

<script setup lang="ts">
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import type { StepStateName } from "@/composables/assistant/pure";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";

const GLYPHS = {
  done: assistantGlyph.done,
  failed: assistantGlyph.failed,
  interrupted: assistantGlyph.interrupted,
  waiting: assistantGlyph.waiting,
} as const;

defineProps<{ state: StepStateName }>();
</script>
