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

<!-- What Alert calibration says about the alert that keeps opening this incident. -->
<template>
  <span v-if="state === 'loading'" class="block w-24"><OSkeleton class="h-4 w-full" /></span>
  <div
    v-else-if="noisy"
    class="flex min-w-0 flex-col items-start gap-0.5"
    data-test="incident-calibration-noisy"
  >
    <OTag variant="warning-soft" size="sm">{{ t("alerts.incidents.v8.list.noisy") }}</OTag>
    <OTruncatedText class="text-text-secondary max-w-full text-xs">{{
      noisyAlertReason(t, noisy)
    }}</OTruncatedText>
    <RouterLink
      :to="{
        name: 'alertCalibration',
        query: {
          org_identifier: org,
          ...(noisy.findingId ? { finding: noisy.findingId } : {}),
        },
      }"
      class="text-accent text-xs hover:underline"
      data-test="incident-tune-alert"
      @click.stop
      >{{ t("alerts.incidents.v8.list.tuneAlert") }}</RouterLink
    >
  </div>
  <span v-else class="text-text-secondary" :data-test="`incident-calibration-${state}`">
    {{ quietText }}
    <OTooltip v-if="state === 'ready'" :content="t('alerts.incidents.v8.list.noFindingTooltip')" />
  </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useI18nTyped } from "@/types/i18n";
import { noisyAlertReason, type NoisyAlert } from "@/utils/incidents/noisyAlerts";

const props = defineProps<{
  org: string;
  noisy: NoisyAlert | null;
  /** `no-run`: calibration has not checked any alert yet, which is not "no finding". */
  state: "loading" | "failed" | "no-run" | "ready";
}>();

const { t } = useI18nTyped();

const quietText = computed(() => {
  if (props.state === "failed") return t("alerts.incidents.v8.list.calibrationFailed");
  if (props.state === "no-run") return t("alerts.incidents.v8.list.calibrationNoRun");
  return t("alerts.incidents.v8.list.noFinding");
});
</script>
