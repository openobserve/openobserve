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

<!-- One read of the cluster events fold: its title, where it opens, and every state it can be in. -->
<template>
  <section class="min-w-0" :data-test="dataTest">
    <div class="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-1 py-1">
      <h4 class="text-text-heading text-sm font-medium">{{ title }}</h4>
      <span class="text-text-secondary font-mono text-xs">{{ raw(source) }}</span>
      <div class="ms-auto"><slot name="action" /></div>
    </div>
    <OSkeleton v-if="loading" class="h-16 w-full" :data-test="`${dataTest}-loading`" />
    <OEmptyState
      v-else-if="refused"
      size="inline"
      preset="no-access"
      :data-test="`${dataTest}-refused`"
    />
    <div
      v-else-if="failed"
      class="text-text-secondary flex items-center gap-3 py-2 text-sm"
      role="alert"
      :data-test="`${dataTest}-error`"
    >
      {{ t("alerts.incidents.v8.telemetry.clusterFailed") }}
      <OButton
        variant="outline"
        size="xs"
        icon-left="refresh"
        :data-test="`${dataTest}-retry`"
        @click="$emit('retry')"
        >{{ t("common.retry") }}</OButton
      >
    </div>
    <p v-else-if="empty" class="text-text-secondary py-2 text-sm" :data-test="`${dataTest}-empty`">
      {{ emptyText }}
    </p>
    <slot v-else />
  </section>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

defineProps<{
  title: I18nText;
  /** The stream it reads. */
  source: string;
  loading: boolean;
  failed: boolean;
  refused: boolean;
  empty: boolean;
  emptyText: I18nText;
  dataTest: string;
}>();

defineEmits<{ retry: [] }>();

const { t } = useI18nTyped();
</script>
