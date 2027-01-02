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
  <LicenseDeniedState
    v-if="licenseDenied"
    :features="licenseDenied"
    data-test="incident-detail-license-denied"
  />
  <OEmptyState
    v-else-if="error === 'not-found'"
    size="hero"
    illustration="no-results"
    :title="t('alerts.incidents.v8.page.notFoundTitle')"
    :description="t('alerts.incidents.v8.page.notFoundDescription')"
    :action-label="t('alerts.incidents.v8.page.backToIncidents')"
    data-test="incident-detail-not-found"
    @action="$emit('back')"
  />
  <OEmptyState
    v-else-if="error === 'no-access'"
    size="hero"
    preset="no-access"
    data-test="incident-detail-no-access"
  />
  <OEmptyState
    v-else-if="error"
    size="hero"
    preset="load-error"
    data-test="incident-detail-load-error"
    @action="$emit('retry')"
  />
  <div v-else class="flex flex-1 items-center justify-center">
    <OSpinner size="md" />
  </div>
</template>

<script setup lang="ts">
import LicenseDeniedState from "@/components/common/LicenseDeniedState.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { useI18nTyped } from "@/types/i18n";
import type { IncidentLoadError } from "./composables/useIncidentDetail";

defineProps<{
  /** Null while the incident loads. */
  error: IncidentLoadError | null;
  /** Features the license lacks, when that is why the read was refused. */
  licenseDenied: string[] | null;
}>();

defineEmits<{ retry: []; back: [] }>();

const { t } = useI18nTyped();
</script>
