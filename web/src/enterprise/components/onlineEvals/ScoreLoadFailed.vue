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
    v-if="rangeLimited"
    class="text-3xs text-status-error-text inline-flex min-w-0 items-center"
    :data-test="`${dataTestPrefix}-range-limited`"
  >
    <OTruncatedText class="max-w-96 max-md:max-w-60">{{
      t("onlineEvals.traceScoreChip.rangeLimited")
    }}</OTruncatedText>
  </span>
  <span
    v-else
    class="text-3xs text-status-error-text inline-flex shrink-0 items-center gap-1"
    :data-test="`${dataTestPrefix}-failed`"
  >
    {{ t("onlineEvals.traceScoreChip.loadFailed") }}
    <OButton
      variant="ghost"
      size="xs"
      :data-test="`${dataTestPrefix}-retry`"
      @click.stop="emit('retry')"
    >
      {{ t("common.retry") }}
    </OButton>
  </span>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useI18nTyped } from "@/types/i18n";

defineProps<{
  dataTestPrefix: string;
  /** The maximum query range stopped the search, so a retry would fail the same way. */
  rangeLimited?: boolean;
}>();
const emit = defineEmits<{ (e: "retry"): void }>();

const { t } = useI18nTyped();
</script>
