<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<script setup lang="ts">
import { computed } from "vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useI18nTyped } from "@/types/i18n";
import type { SilenceView } from "@/services/securitySources";
import { expectedText, silenceBadge } from "@/utils/security/silence";

const props = defineProps<{
  view?: SilenceView;
  /** Milliseconds; the page passes one clock so every row reads the same moment. */
  nowMs: number;
}>();

const { t } = useI18nTyped();
const badge = computed(() => silenceBadge(t, props.view, props.nowMs));
const expected = computed(() => (props.view ? expectedText(t, props.view) : null));
</script>

<template>
  <span
    v-if="view"
    class="inline-flex min-w-0 items-center gap-1.5"
    data-test="security-source-silence"
  >
    <template v-if="badge">
      <OTag variant="error-soft" shape="rounded" size="xs" data-test="security-source-silent">{{
        badge.label
      }}</OTag>
      <OTooltip :content="badge.tooltip" />
    </template>
    <span
      v-else
      class="text-text-secondary truncate text-xs"
      data-test="security-source-cadence-expected"
      >{{ expected }}</span
    >
  </span>
</template>
