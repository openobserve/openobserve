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
  <OAccessLock v-if="status === 403" :denials="denials" :data-test="`${testPrefix}-forbidden`" />
  <OEmptyState
    v-else-if="status === 404"
    size="block"
    illustration="no-results"
    :title="t('alerts.downtimes.detail.notFoundTitle')"
    :description="t('alerts.downtimes.detail.notFoundDescription')"
    :action-label="t('alerts.downtimes.detail.backToList')"
    :data-test="`${testPrefix}-not-found`"
    @action="emit('back')"
  />
  <OEmptyState
    v-else
    preset="load-error"
    size="block"
    :data-test="`${testPrefix}-error`"
    @action="emit('retry')"
  />
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { failedRequests, viewDenial } from "@/composables/useAccessStore";
import OAccessLock from "@/components/access/OAccessLock.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";

const props = defineProps<{ error: unknown; testPrefix: string }>();
const emit = defineEmits<{ retry: []; back: [] }>();

const { t } = useI18nTyped();
const status = computed(() => {
  const e = props.error as { status?: number; response?: { status?: number } } | null;
  return e?.response?.status ?? e?.status;
});
const denials = computed(() => [viewDenial("downtimes", "get", failedRequests(props.error))]);
</script>
