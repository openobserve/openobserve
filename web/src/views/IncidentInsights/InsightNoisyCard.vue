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

<!-- The alerts the latest calibration run called noisy; each opens its recurring incidents. -->
<template>
  <InsightCard
    :title="t('alerts.incidents.v8.insights.noisyAlerts')"
    :caption="t('alerts.incidents.v8.insights.noisySource')"
    :link="{
      to: incidentListRoute(org, { status: 'active', view: 'recurring' }),
      label: t('alerts.incidents.v8.insights.recurringIncidents'),
    }"
    :loading="noisy.loading.value"
    :empty-text="emptyText"
    test="incident-insights-noisy"
  >
    <OEmptyState
      v-if="noisy.failed.value"
      size="compact"
      preset="load-error"
      :title="t('alerts.incidents.v8.insights.noisyFailed')"
      data-test="incident-insights-noisy-error"
      @action="noisy.retry()"
    />
    <template v-else>
      <ul class="flex flex-col">
        <li v-for="alert in shown" :key="alert.alertId">
          <component
            :is="alert.alertName ? RouterLink : 'div'"
            v-bind="alert.alertName ? { to: recurringOf(alert) } : {}"
            class="rounded-default -mx-2 grid grid-cols-2 items-center gap-3 px-2 py-1.5 text-sm"
            :class="
              alert.alertName &&
              'hover:bg-surface-subtle-hover focus-visible:outline-focus-ring-accent outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid'
            "
            data-test="incident-insights-noisy-row"
          >
            <OTruncatedText class="text-text-body min-w-0">{{
              alert.alertName || t("alerts.incidents.v8.insights.unnamedAlert")
            }}</OTruncatedText>
            <OTruncatedText class="text-text-secondary min-w-0 text-end text-xs">{{
              noisyAlertReason(t, alert)
            }}</OTruncatedText>
          </component>
        </li>
      </ul>
      <RouterLink
        v-if="more > 0"
        :to="{ name: 'alertCalibration', query: { org_identifier: org } }"
        class="text-text-link mt-2 inline-block text-xs hover:underline"
        data-test="incident-insights-noisy-more"
      >
        {{ t("alerts.incidents.v8.insights.noisyMore", { count: formatCount(more) }, more) }}
      </RouterLink>
    </template>
  </InsightCard>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";
import { useOrgId } from "@/composables/query";
import type { useNoisyAlerts } from "@/composables/useNoisyAlerts";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useI18nTyped } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import { noisyAlertReason, type NoisyAlert } from "@/utils/incidents/noisyAlerts";
import InsightCard from "./InsightCard.vue";
import { incidentListRoute } from "./insightLinks";
import { TOP_GROUPS } from "./insightsModel";

/** Read by the page, which leaves this card out when calibration is off. */
const props = defineProps<{ noisy: ReturnType<typeof useNoisyAlerts> }>();

const { t } = useI18nTyped();
const org = useOrgId();

const alerts = computed(() => [...props.noisy.byAlertId.value.values()]);
const shown = computed(() => alerts.value.slice(0, TOP_GROUPS));
const more = computed(() => alerts.value.length - shown.value.length);

const emptyText = computed(() => {
  if (props.noisy.refused.value) return t("alerts.incidents.v8.insights.noisyForbidden");
  if (props.noisy.failed.value || alerts.value.length) return undefined;
  return props.noisy.hasRun.value
    ? t("alerts.incidents.v8.insights.noisyNone")
    : t("alerts.incidents.v8.insights.noisyNoRun");
});

const recurringOf = (alert: NoisyAlert) =>
  incidentListRoute(org.value, {
    status: "active",
    view: "recurring",
    alert: alert.alertId,
    alert_name: alert.alertName || t("alerts.incidents.v8.insights.unnamedAlert"),
  });
</script>
