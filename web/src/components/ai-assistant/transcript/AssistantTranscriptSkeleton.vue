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
  <!-- The transcript's own padding and turn shape, so the loaded chat lands where the skeleton stood -->
  <div
    :class="[
      'mx-auto flex min-h-0 w-full max-w-180 flex-1 flex-col',
      density === 'roomy' ? 'gap-6 px-4 py-4' : 'gap-4 px-4 py-3',
    ]"
    aria-busy="true"
    data-test="assistant-transcript-skeleton"
  >
    <span class="sr-only">{{ t("assistant.shell.loadingChat") }}</span>
    <div
      v-for="(turn, index) in TURNS"
      :key="index"
      class="flex min-w-0 flex-col gap-3"
      aria-hidden="true"
    >
      <div class="flex justify-end">
        <OSkeleton type="rect" :class="['h-9', turn.prompt]" />
      </div>
      <div class="flex min-w-0 flex-col gap-2.5 py-1">
        <OSkeleton
          v-for="line in turn.lines"
          :key="line"
          type="text"
          :class="['h-3.5', line]"
          data-test="assistant-transcript-skeleton-line"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { useI18nTyped } from "@/types/i18n";

withDefaults(defineProps<{ density?: "compact" | "roomy" }>(), { density: "compact" });

const TURNS = [
  { prompt: "w-2/5", lines: ["w-11/12", "w-full", "w-4/5", "w-3/5"] },
  { prompt: "w-1/4", lines: ["w-10/12", "w-2/3"] },
] as const;

const { t } = useI18nTyped();
</script>
