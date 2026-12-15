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

<!-- The staleness dot and age of ORefreshButton's split layout, for a header that keeps them apart from its Refresh. -->
<template>
  <span class="inline-flex shrink-0 items-center gap-1.5" :data-test="dataTest">
    <!-- The dot is the one focusable stop, so its tooltip also carries the age a phone hides. -->
    <span
      role="img"
      tabindex="0"
      :aria-label="dotLabel"
      :class="[
        'focus-visible:ring-focus-ring-accent size-2 shrink-0 rounded-full transition-colors duration-700 outline-none focus-visible:ring-2',
        dotClass,
      ]"
      data-test="refresh-age-dot"
    >
      <OTooltip>
        <template #content>
          <div>{{ dotLabel }}</div>
          <div v-if="lastRunAt">{{ relativeAge(t, seconds) }} · {{ exactTime }}</div>
        </template>
      </OTooltip>
    </span>
    <span
      v-if="lastRunAt"
      class="text-text-secondary text-xs whitespace-nowrap tabular-nums select-none max-md:hidden"
    >
      <OTooltip :content="exactTime" />
      {{ relativeAge(t, seconds) }}
    </span>
  </span>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OTooltip from "../../overlay/Tooltip/OTooltip.vue";
import { ageSeconds, relativeAge, stalenessDotClass, stalenessTitle } from "./refreshAge";

const props = withDefaults(
  defineProps<{
    /** Epoch ms of the last completed load. */
    lastRunAt?: number | null;
    /** A load in flight greys the dot, as the split refresh does. */
    loading?: boolean;
    dataTest?: string;
  }>(),
  { lastRunAt: null, loading: false, dataTest: "refresh-age" },
);

const { t } = useI18nTyped();

const now = ref(Date.now());
let timer: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  timer = setInterval(() => (now.value = Date.now()), 10_000);
});
// A new load resets the age at once rather than on the next tick.
watch(
  () => props.lastRunAt,
  () => (now.value = Date.now()),
);
onBeforeUnmount(() => {
  if (timer) clearInterval(timer);
});

const seconds = computed(() => ageSeconds(props.lastRunAt, now.value));
const dotClass = computed(() => stalenessDotClass(seconds.value, props.loading));
const dotLabel = computed(() => stalenessTitle(t, seconds.value));
const exactTime = computed(() =>
  props.lastRunAt
    ? t("refreshButton.lastRefreshed", { time: new Date(props.lastRunAt).toLocaleTimeString() })
    : t("refreshButton.notYetRefreshed"),
);
</script>
