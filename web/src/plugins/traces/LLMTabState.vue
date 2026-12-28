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

<!-- A tab with nothing to show, and why: the stream never sets the fields, the window has none, or the load failed. -->
<template>
  <div class="flex flex-1 items-center justify-center py-10" :data-test="`llm-tab-state-${kind}`">
    <OEmptyState
      v-if="kind === 'failed'"
      size="hero"
      illustration="broken-panel"
      variant="error"
      :title="t('llmInsightsTabs.common.loadFailed')"
      :description="description"
      :actions="[{ id: 'retry', icon: 'refresh', titleKey: 'traces.lLMInsightsDashboard.retry' }]"
      @action="emit('retry')"
    />
    <OEmptyState
      v-else-if="kind === 'unset'"
      size="hero"
      illustration="constellation"
      :title="t('llmInsightsTabs.common.notInstrumented')"
      :description="
        description ??
        t('llmInsightsTabs.common.notInstrumentedDesc', { attributes: attributes ?? '' })
      "
    />
    <OEmptyState
      v-else
      size="hero"
      illustration="no-results"
      :title="t('llmInsightsTabs.common.nothingInWindow')"
      :description="description ?? t('llmInsightsTabs.common.nothingInWindowDesc')"
    />
  </div>
</template>

<script lang="ts" setup>
import { useI18nTyped, type I18nText } from "@/types/i18n";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";

defineProps<{
  kind: "unset" | "empty" | "failed";
  /** The attributes the tab reads, named in the "not instrumented" text. */
  attributes?: string;
  description?: I18nText;
}>();
const emit = defineEmits<{ (e: "retry"): void }>();
const { t } = useI18nTyped();
</script>
