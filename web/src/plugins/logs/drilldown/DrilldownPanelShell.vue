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
    ref="rootRef"
    data-test="logs-drilldown-card-skeleton"
    :data-field="field"
    class="border-border-default bg-surface-base rounded-default flex h-90 flex-col overflow-hidden border"
  >
    <PanelBar class="w-full min-w-0">
      <OTruncatedText class="min-w-0">{{ title }}</OTruncatedText>
    </PanelBar>
    <div class="relative min-h-0 flex-1">
      <LoadingProgress :loading="true" :loading-progress-percentage="0" />
      <PanelChartPlaceholder />
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import type { I18nText } from "@/types/i18n";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import LoadingProgress from "@/components/common/LoadingProgress.vue";
import PanelChartPlaceholder from "@/components/dashboards/PanelChartPlaceholder.vue";
import PanelBar from "@/components/common/PanelBar.vue";

const props = defineProps<{
  /** The field this panel will chart; empty for an untitled loading shell. */
  field: string;
  title: I18nText;
}>();

const emit = defineEmits<{
  /** On screen or off, so the page queries a field only once its panel can be seen. */
  visible: [field: string, visible: boolean];
}>();

const rootRef = ref<HTMLElement | null>(null);
let observer: IntersectionObserver | null = null;
let inView = false;

const setInView = (visible: boolean) => {
  if (props.field === "" || visible === inView) return;
  inView = visible;
  emit("visible", props.field, visible);
};

// The dashboard panel gate, so a placeholder below the fold sends nothing.
onMounted(() => {
  if (typeof IntersectionObserver === "undefined" || !rootRef.value) {
    setInView(true);
    return;
  }
  observer = new IntersectionObserver(
    (items) => setInView(items.some((item) => item.isIntersecting)),
    // eslint-disable-next-line local/no-hardcoded-px -- IntersectionObserver rootMargin parses px/% only
    { rootMargin: "0px", threshold: 0 },
  );
  observer.observe(rootRef.value);
});

onBeforeUnmount(() => {
  observer?.disconnect();
  if (inView) emit("visible", props.field, false);
});
</script>
