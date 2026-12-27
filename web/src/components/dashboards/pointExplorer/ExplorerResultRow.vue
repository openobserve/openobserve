<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- One result row of the Logs and Metrics explorers: the left chevron shows the record's JSON inline;
     the row and the right › open its detail. -->
<script setup lang="ts">
import { onBeforeUnmount, ref } from "vue";
import type { I18nText } from "@/types/i18n";
import { useI18nTyped } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import LogsHighLighting from "@/components/logs/LogsHighLighting.vue";

defineProps<{
  record: Record<string, any>;
  /** The record's time, already formatted. */
  time: string;
  expanded: boolean;
  openLabel: I18nText;
  openDataTest: string;
}>();

const emit = defineEmits<{ toggle: []; open: [] }>();

const { t } = useI18nTyped();
const rowRef = ref<HTMLElement | null>(null);

// A click that ends a text selection made in the row keeps the selection rather than leaving the list.
const endsSelectionInRow = (): boolean => {
  const selection = window.getSelection?.();
  if (!selection || selection.isCollapsed || !selection.toString().trim()) return false;
  const row = rowRef.value;
  return (
    !!row &&
    [selection.anchorNode, selection.focusNode].some((node) => !!node && row.contains(node))
  );
};
// A double-click selects a word, so a row click waits out the double-click gap before it opens; the
// second click cancels it. Enter and the › open at once.
const DOUBLE_CLICK_GAP_MS = 250;
let pendingOpen: ReturnType<typeof setTimeout> | null = null;
const cancelPendingOpen = () => {
  if (pendingOpen) clearTimeout(pendingOpen);
  pendingOpen = null;
};
const openFromRow = (event: MouseEvent) => {
  cancelPendingOpen();
  if (event.detail > 1 || endsSelectionInRow()) return;
  pendingOpen = setTimeout(() => {
    pendingOpen = null;
    if (!endsSelectionInRow()) emit("open");
  }, DOUBLE_CLICK_GAP_MS);
};
onBeforeUnmount(cancelPendingOpen);
</script>

<template>
  <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- Enter opens the focused row; a button role cannot hold the buttons inside -->
  <div
    ref="rowRef"
    class="dld-result-row border-border-default hover:bg-surface-subtle flex cursor-pointer items-center gap-2 border-b px-2 py-1"
    tabindex="0"
    @click="openFromRow"
    @dblclick="cancelPendingOpen"
    @keydown.enter.self.prevent="emit('open')"
  >
    <!-- size-5! keeps the 25px row the 20px chevron gave it. -->
    <OButton
      variant="ghost-neutral"
      size="icon-chip"
      class="dld-expand-btn text-text-secondary hover:text-text-body size-5! p-0.5!"
      :aria-label="expanded ? t('common.collapse') : t('common.expand')"
      :aria-expanded="expanded"
      @click.stop="emit('toggle')"
    >
      <OIcon :name="expanded ? 'expand-less' : 'expand-more'" size="xs" />
    </OButton>
    <span class="text-text-secondary shrink-0 text-xs whitespace-nowrap tabular-nums">{{
      time
    }}</span>
    <OTruncatedText
      class="flex-1 font-mono text-xs"
      :tooltip="false"
      data-test="explorer-result-record"
    >
      <LogsHighLighting :data="record" :show-braces="true" />
    </OTruncatedText>
    <OButton
      variant="ghost-neutral"
      size="icon-chip"
      class="text-text-secondary hover:text-accent h-5! w-8!"
      :aria-label="openLabel"
      :data-test="openDataTest"
      @click.stop="emit('open')"
    >
      <OIcon name="chevron-right" size="sm" />
      <OTooltip :content="openLabel" />
    </OButton>
  </div>
</template>
