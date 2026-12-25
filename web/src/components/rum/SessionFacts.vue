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
  <div class="flex min-w-0 items-center gap-x-3 gap-y-1" data-test="session-viewer-subtitle">
    <div class="flex min-w-0 items-center gap-1.5 text-xs">
      <OIcon name="language" size="sm" />
      <OTruncatedText>{{ details.ip }}</OTruncatedText>
    </div>
    <div class="flex min-w-0 items-center gap-1.5 text-xs">
      <OIcon name="calendar-month" size="sm" />
      <OTruncatedText>{{ details.date }}</OTruncatedText>
    </div>
    <div
      v-if="details.duration"
      class="flex min-w-0 items-center gap-1.5 text-xs"
      data-test="session-viewer-duration"
    >
      <OIcon name="access-time" size="sm" />
      <OTruncatedText>{{ details.duration }}</OTruncatedText>
    </div>
    <div class="flex min-w-0 items-center gap-1.5 text-xs">
      <OIcon name="person" size="sm" />
      <OTruncatedText>{{ details.user_label || t("common.unknownUser") }}</OTruncatedText>
    </div>
    <div class="flex min-w-0 items-center gap-1.5 text-xs">
      <OIcon name="location-on" size="sm" />
      <OTruncatedText>{{ details.city }}, {{ details.country }}</OTruncatedText>
    </div>
    <div class="flex min-w-0 items-center gap-1.5 text-xs">
      <OIcon name="settings" size="sm" />
      <OTruncatedText data-test="session-viewer-browser-os">{{ browserOs }}</OTruncatedText>
    </div>
    <div
      v-if="frustrationCount > 0"
      class="flex shrink-0 items-center text-xs"
      :title="t('rum.frustrationSignalsDetected', { count: frustrationCount }, frustrationCount)"
      data-test="session-viewer-frustration-summary"
    >
      <OIcon
        name="sentiment-very-dissatisfied"
        size="sm"
        class="text-severity-warning-color pe-1"
        data-test="frustration-summary-icon"
      />
      <span
        class="text-severity-warning-color font-semibold"
        data-test="frustration-summary-text"
        >{{ t("rum.frustration", { count: frustrationCount }, frustrationCount) }}</span
      >
    </div>
  </div>
</template>

<script setup lang="ts">
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useI18nTyped } from "@/types/i18n";

defineProps<{
  details: {
    ip: string;
    date: string;
    duration: string;
    city: string;
    country: string;
    user_label?: string | null;
  };
  browserOs: string;
  frustrationCount: number;
}>();

const { t } = useI18nTyped();
</script>
