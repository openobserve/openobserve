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
    v-if="state === 'locked'"
    :features="['correlation']"
    data-test="incident-correlation-license-denied"
  />
  <div
    v-else-if="state === 'loading'"
    class="flex h-full flex-1 flex-col items-center justify-center"
  >
    <OSpinner size="lg" class="mb-4" data-test="incident-telemetry-loading-indicator" />
    <div v-if="loadingText" class="text-base">{{ loadingText }}</div>
  </div>
  <div
    v-else-if="state === 'empty'"
    class="flex h-full flex-1 flex-col items-center justify-center"
    data-test="incident-telemetry-empty"
  >
    <OEmptyState size="hero" :illustration="ILLUSTRATIONS[signal]" :title="emptyText">
      <template v-if="$slots.empty" #actions>
        <div class="flex flex-col items-center"><slot name="empty" /></div>
      </template>
    </OEmptyState>
  </div>
  <div
    v-else-if="state === 'error'"
    class="flex h-full flex-1 flex-col items-center justify-center gap-2"
    data-test="incident-telemetry-error"
  >
    <OIcon :name="icon.name" :class="['h-16 w-16', icon.color]" />
    <div class="mt-3 text-xl font-semibold">{{ headline }}</div>
    <div v-if="needsNewFields" class="text-text-secondary mt-2 max-w-125 text-center text-sm">
      {{ t("alerts.incidents.disambiguationChangedMessage") }}
    </div>
    <OButton
      v-else
      variant="outline"
      size="md"
      icon-left="refresh"
      class="mt-3"
      data-test="incident-telemetry-retry"
      @click="$emit('retry')"
    >
      {{ t("common.retry") }}
    </OButton>
  </div>
  <slot v-else />
</template>

<script setup lang="ts">
import { computed } from "vue";
import LicenseDeniedState from "@/components/common/LicenseDeniedState.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import type { IncidentCorrelatedStreams } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import type { TelemetrySignal, TelemetryState } from "../types";

const props = defineProps<{
  state: TelemetryState;
  signal: TelemetrySignal;
  /** Why nothing could be correlated, when the reason is known. */
  emptyReason?: IncidentCorrelatedStreams["emptyReason"];
  /** What went wrong, for the error state. */
  error?: string | null;
}>();

defineEmits<{ retry: [] }>();

defineSlots<{
  default(): unknown;
  /** Below the message when nothing correlated: more on why, and what to do. */
  empty?(): unknown;
}>();

const ILLUSTRATIONS = { logs: "logs", metrics: "board", traces: "trace" } as const;

const { t } = useI18nTyped();

const loadingText = computed(() => {
  switch (props.signal) {
    case "metrics":
      return t("alerts.incidents.loadingCorrelatedMetrics");
    case "traces":
      return t("alerts.incidents.loadingCorrelatedTraces");
    default:
      return null;
  }
});

const emptyText = computed(() => {
  if (props.emptyReason === "no_service_dimensions") {
    return t("alerts.incidents.noServiceDimensions");
  }
  switch (props.signal) {
    case "metrics":
      return t("alerts.incidents.noCorrelatedMetrics");
    case "traces":
      return t("alerts.incidents.noCorrelatedTraces");
    default:
      return t("alerts.incidents.noCorrelatedLogs");
  }
});

/** The org changed the fields that tell services apart, so a retry can't help. */
const needsNewFields = computed(
  () => props.state === "error" && !!props.error?.includes("disambiguation fields"),
);
const headline = computed(() => (props.error ? raw(props.error) : emptyText.value));
const icon = computed(() =>
  needsNewFields.value
    ? ({ name: "warning", color: "text-warning" } as const)
    : ({ name: "error-outline", color: "text-status-negative" } as const),
);
</script>
