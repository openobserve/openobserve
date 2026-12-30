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
    class="rounded-default text-status-info-text bg-status-info-bg inline-flex h-8.5 min-w-24 items-center gap-1.5 px-2 font-semibold"
    data-test="session-detail-title"
  >
    <OTruncatedText class="font-mono text-sm">{{ sessionId }}</OTruncatedText>
    <OButton
      variant="ghost"
      size="icon-chip"
      icon-left="content-copy"
      :aria-label="t('traces.traceDetails.copySessionId')"
      data-test="session-detail-copy-id"
      @click="emit('copy')"
    >
      <OTooltip :content="t('traces.traceDetails.copySessionId')" />
    </OButton>
  </span>
  <span
    v-if="userId"
    class="rounded-default border-border-default bg-surface-base text-text-body inline-flex h-8.5 min-w-24 items-center gap-1.5 border px-2"
    data-test="session-detail-user-id"
  >
    <OIcon name="person" size="xs" class="text-text-secondary flex-shrink-0" />
    <OTruncatedText class="max-w-64 text-sm max-xl:max-w-44">{{ userId }}</OTruncatedText>
  </span>
</template>

<script setup lang="ts">
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";

defineProps<{ sessionId: string; userId?: string | null }>();
const emit = defineEmits<{ (e: "copy"): void }>();
const { t } = useI18nTyped();
</script>
