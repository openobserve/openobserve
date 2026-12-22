<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div
    ref="strip"
    tabindex="-1"
    class="px-page-edge flex min-h-8 shrink-0 items-center gap-2 text-xs"
    data-test="field-panel-refresh-all-strip"
  >
    <span
      role="status"
      class="min-w-0 flex-1"
      :class="state.old && !state.progress ? 'text-icon-chip-warning-text' : 'text-text-secondary'"
      data-test="field-panel-refresh-all-text"
      >{{ text }}</span
    >
    <!-- The spinner is a live region of its own; hidden, it leaves the text as the only one. -->
    <span v-if="state.progress" class="inline-flex shrink-0" aria-hidden="true">
      <OSpinner size="xs" instant />
    </span>
    <!-- One button for both actions, so focus stays on it when Refresh turns into Stop. -->
    <OButton
      v-if="hasAction"
      :variant="state.progress ? 'ghost-neutral' : 'ghost-warning'"
      size="xs"
      class="shrink-0"
      :class="state.progress ? '' : 'text-icon-chip-warning-text!'"
      :icon-left="state.progress ? 'stop' : 'refresh'"
      :data-test="
        state.progress ? 'field-panel-refresh-all-stop-btn' : 'field-panel-refresh-all-btn'
      "
      @keydown.enter="onEnter"
      @click="onClick"
    >
      {{ state.progress ? t("search.stopRefreshingCounts") : t("search.refreshOldCounts") }}
    </OButton>
  </div>
</template>

<script setup lang="ts">
import { computed, useTemplateRef, watch } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import type { RefreshAllState } from "./useRefreshQueue";

const props = defineProps<{ state: RefreshAllState }>();

const emit = defineEmits<{ refresh: []; stop: [] }>();

const { t } = useI18nTyped();

const strip = useTemplateRef<HTMLElement>("strip");

const text = computed(() => {
  const { open, old, failed, progress } = props.state;
  if (progress) return t("search.updatingCountsProgress", progress);
  if (!old) return t("search.openFieldsCount", { count: open }, open);
  if (!failed) return t("search.oldCountsFields", { count: old }, old);
  if (failed === old) return t("search.failedCountsFields", { count: failed }, failed);
  return t("search.oldCountsFieldsSomeFailed", { old: old - failed, failed }, old - failed);
});

const hasAction = computed(() => !!props.state.progress || props.state.old > 0);

// Runs before the button is removed, which would drop keyboard focus to the page body.
watch(hasAction, (shown) => {
  if (!shown && strip.value?.contains(document.activeElement)) strip.value.focus();
});

// A held Enter clicks again and again, which would switch between Refresh and Stop.
const onEnter = (event: KeyboardEvent) => {
  if (event.repeat) event.preventDefault();
};

const onClick = (event: MouseEvent) => {
  // The second click of a double click would land on the action that just took the button over.
  if (event.detail > 1) return;
  if (props.state.progress) emit("stop");
  else emit("refresh");
};
</script>
