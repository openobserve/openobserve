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
  <div class="flex flex-col gap-3">
    <div class="space-y-2">
      <div class="flex flex-col gap-0.5">
        <span class="text-text-secondary text-3xs">{{ t("alerts.incidents.alertName") }}</span>
        <span class="text-text-body text-sm font-medium">{{ raw(alert.name || "N/A") }}</span>
      </div>

      <!-- A composite has no stream or query of its own, so only its type shows. -->
      <div v-if="isComposite" class="flex flex-col gap-0.5">
        <span class="text-text-secondary text-3xs">{{ t("alerts.alertType") }}</span>
        <OTag type="alertType" value="composite" class="w-fit" />
      </div>
      <template v-else>
        <div class="grid grid-cols-2 gap-2">
          <div class="flex flex-col gap-0.5">
            <span class="text-text-secondary text-3xs">{{ t("alerts.streamType") }}</span>
            <OTag type="streamType" :value="alert.stream_type || raw('N/A')" class="w-fit" />
          </div>
          <div class="flex flex-col gap-0.5">
            <span class="text-text-secondary text-3xs">{{ t("alerts.stream_name") }}</span>
            <OTruncatedText class="text-text-body text-sm font-medium">
              {{ raw(alert.stream_name || "N/A") }}
            </OTruncatedText>
          </div>
        </div>
        <div class="grid grid-cols-2 gap-2">
          <div class="flex flex-col gap-0.5">
            <span class="text-text-secondary text-3xs">{{
              t("alerts.messages.thresholdMarkLine")
            }}</span>
            <span class="text-text-body text-sm font-medium" data-test="incident-alert-threshold">
              {{ raw(trigger?.operator ?? "") }}
              {{ formatThreshold(trigger?.threshold) }}
            </span>
          </div>
          <div class="flex flex-col gap-0.5">
            <span class="text-text-secondary text-3xs">{{ t("alerts.incidents.period") }}</span>
            <span class="text-text-body text-sm font-medium">{{
              formatPeriod(t, trigger?.period)
            }}</span>
          </div>
        </div>
        <div class="grid grid-cols-2 gap-2">
          <div class="flex flex-col gap-0.5">
            <span class="text-text-secondary text-3xs">{{ t("alerts.incidents.frequency") }}</span>
            <span class="text-text-body text-sm font-medium">{{
              formatFrequency(t, trigger)
            }}</span>
          </div>
          <div class="flex flex-col gap-0.5">
            <span class="text-text-secondary text-3xs">{{ t("alerts.incidents.silence") }}</span>
            <span class="text-text-body text-sm font-medium" data-test="incident-alert-silence">
              {{ formatSilence(t, trigger?.silence) }}
            </span>
          </div>
        </div>
      </template>
    </div>

    <div
      v-if="!isComposite"
      class="border-card-glass-border rounded-default flex h-98 flex-col overflow-hidden border"
    >
      <div
        class="!bg-theme-table-header-bg border-border-default flex flex-shrink-0 items-center justify-between border-b px-2.5 py-1.5"
      >
        <span class="text-text-secondary text-2xs font-semibold">{{ queryTitle }}</span>
      </div>
      <div class="flex-1 overflow-y-auto p-2.5">
        <pre
          v-if="queryText"
          class="text-compact text-text-body overflow-x-auto break-words whitespace-pre-wrap"
          >{{ queryText }}</pre>
        <div v-else class="text-text-muted text-sm italic">
          {{ t("alerts.incidents.noConditionsDefined") }}
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type { IncidentAlertDefinition } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  formatConditions,
  formatFrequency,
  formatPeriod,
  formatSilence,
  formatThreshold,
} from "./alertRuleFormat";

const props = defineProps<{ alert: IncidentAlertDefinition }>();

const { t } = useI18nTyped();

const isComposite = computed(() => props.alert.alert_type === "composite");
const trigger = computed(() => props.alert.trigger_condition);
const query = computed(() => props.alert.query_condition);

const queryTitle = computed(() => {
  switch (query.value?.type) {
    case "sql":
      return t("alerts.alertDetails.sqlQuery");
    case "promql":
      return t("alerts.alertDetails.promqlQuery");
    default:
      return t("alerts.alertDetails.conditions");
  }
});

const queryText = computed(() => {
  const condition = query.value;
  if (condition?.sql) return raw(condition.sql);
  if (condition?.promql) return raw(condition.promql);
  return condition?.conditions
    ? raw(`${t("alerts.incidents.ifPrefix")} ${formatConditions(condition.conditions)}`)
    : null;
});
</script>
