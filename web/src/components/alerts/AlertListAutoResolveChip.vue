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
  <!-- The bolt in this column already marks a real-time alert, so AutoResolve is a wrench. -->
  <button
    v-if="saved.length"
    type="button"
    class="rounded-default focus-visible:outline-accent/40 inline-flex shrink-0 cursor-pointer outline-none focus-visible:outline-2"
    :aria-label="names"
    @click.stop="emit('open')"
  >
    <OTag variant="default-soft" size="sm" icon="build" :label="raw(saved.length)" />
    <OTooltip side="bottom" :content="names" />
  </button>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { AutoResolveSaved } from "@/services/autoresolve";
import { raw, useI18nTyped } from "@/types/i18n";
import { andList } from "@/utils/autoresolve/autoresolveText";

const props = defineProps<{
  /** The saved AutoResolves that start from the row's alert; none draws nothing. */
  saved: readonly AutoResolveSaved[];
  /** The row is a Security detection, so the tooltip says detection. */
  detection?: boolean;
}>();

const emit = defineEmits<{ open: [] }>();

const { t } = useI18nTyped();

const names = computed(() => {
  const all = props.saved.map((saved) => saved.name);
  const key = props.detection ? "alerts.autoresolve.detection.chip" : "alerts.autoresolve.chip";
  return t(key, { count: all.length, names: andList(all, t) }, all.length);
});
</script>
