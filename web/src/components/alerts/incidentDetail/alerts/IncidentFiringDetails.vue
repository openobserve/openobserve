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
<!-- One firing: when, on what condition, where it came from and how it joined the incident. -->
<template>
  <div class="flex min-w-0 flex-col gap-3" data-test="incident-firing-details">
    <h3 class="m-0 flex min-w-0 items-center gap-2 text-sm font-semibold">
      <span
        class="size-2 shrink-0 rounded-xs"
        :style="seriesSwatch(swatchSlot(row.series))"
        aria-hidden="true"
      />
      <span class="text-text-heading min-w-0 wrap-anywhere" data-test="incident-firing-name">{{
        row.alert_name
      }}</span>
    </h3>

    <ODescriptionList>
      <ODescriptionItem :label="t('alerts.incidents.firedAt')">
        <span class="tabular-nums" data-test="incident-firing-time">{{
          timelineMoment(row.alert_fired_at, live.zone, true)
        }}</span>
      </ODescriptionItem>
      <ODescriptionItem v-if="value" :label="t('alerts.incidents.v8.alerts.value')">
        <span class="tabular-nums" data-test="incident-firing-value">{{ value }}</span>
      </ODescriptionItem>
      <ODescriptionItem v-if="condition" :label="t('alerts.incidents.v8.alerts.condition')">
        <span data-test="incident-firing-condition">{{ condition }}</span>
      </ODescriptionItem>
      <ODescriptionItem v-if="described" :label="t('alerts.incidents.v8.alerts.described')">
        <span class="wrap-anywhere" data-test="incident-firing-description">{{ described }}</span>
      </ODescriptionItem>
      <ODescriptionItem :label="t('alerts.incidents.source')">
        <span data-test="incident-firing-source">{{ source }}</span>
      </ODescriptionItem>
      <ODescriptionItem :label="t('alerts.incidents.v8.alerts.howItJoined')">
        <span v-if="openedIncident" data-test="incident-firing-joined">{{
          t("alerts.incidents.v8.alerts.openedIncident")
        }}</span>
        <span v-else class="inline-flex" data-test="incident-firing-joined">
          <OTag type="correlationReason" :value="trigger.correlation_reason" />
          <OTooltip v-if="reasonTooltip" :content="t(reasonTooltip)" />
        </span>
      </ODescriptionItem>
      <ODescriptionItem v-if="labels.length" :label="t('alerts.incidents.labels')">
        <span class="flex min-w-0 flex-wrap gap-1.5">
          <ODimensionChip
            v-for="[key, text] in labels"
            :key="key"
            :dim-key="key"
            :value="text"
            data-test="trigger-label-chip"
          />
        </span>
      </ODescriptionItem>
    </ODescriptionList>

    <section
      v-if="trigger.alert_kind !== 'autoobserve'"
      class="flex min-w-0 flex-col gap-1.5"
      data-test="incident-firing-payload"
    >
      <h4 class="text-text-secondary m-0 text-xs font-normal">
        {{ t("alerts.incidents.v8.alerts.latestPayload") }}
      </h4>
      <p v-if="!external" class="text-text-secondary m-0 text-xs">
        {{ t("alerts.incidents.v8.alerts.payloadElsewhere") }}
      </p>
      <OSpinner v-else-if="payload.isPending.value" size="sm" />
      <OInlineNotice
        v-else-if="payload.isError.value"
        variant="error"
        :text="t('alerts.incidents.rawPayloadError')"
        :action-label="t('common.retry')"
        data-test="incident-firing-payload-error"
        action-data-test="incident-firing-payload-retry"
        @action="payload.refetch()"
      />
      <template v-else-if="payload.data.value">
        <p class="text-text-secondary m-0 text-xs">
          {{
            t("alerts.incidents.v8.alerts.latestPayloadNote", {
              time: raw(live.momentOf(payload.data.value.last_seen_at)),
            })
          }}
        </p>
        <OCodeBlock
          :code="payloadText"
          lang="json"
          wrap
          :max-lines="16"
          data-test="trigger-payload-json"
        />
      </template>
    </section>

    <div class="flex flex-wrap gap-2">
      <OButton
        v-if="rule && !external"
        :to="alertRoute"
        :as="RouterLink"
        variant="outline"
        size="sm"
        data-test="incident-firing-open-alert"
        >{{ t("alerts.incidents.panel.openAlert") }}</OButton
      >
      <OButton
        v-if="sourceUrl"
        as="a"
        variant="outline"
        size="sm"
        icon-left="open-in-new"
        :href="sourceUrl"
        target="_blank"
        rel="noopener noreferrer"
        data-test="incident-firing-open-source"
        >{{ t("alerts.incidents.panel.openSource") }}</OButton
      >
      <OButton
        v-if="logs"
        :to="logs.route"
        :as="RouterLink"
        variant="outline"
        size="sm"
        data-test="incident-firing-view-logs"
        >{{ t("alerts.incidents.panel.viewLogs") }}<OTooltip :content="logs.tooltip"
      /></OButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";
import { useQuery } from "@tanstack/vue-query";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { seriesSwatch } from "@/lib/data/SegmentedBar/OSegmentedBar.types";
import { getIntlLocale } from "@/locales";
import incidentsService, { type IncidentAlertDefinition } from "@/services/incidents";
import { incidentKeys } from "@/services/incidents.querykeys";
import { raw, useI18nTyped, type I18nKey } from "@/types/i18n";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import { timelineMoment } from "../incidentFiringTimeline";
import {
  firingCondition,
  firingDescription,
  firingLogs,
  firingValue,
  safeUrl,
} from "./firingDetails";
import { swatchSlot, type FiringRow } from "./firingRows";

const REASON_TOOLTIP: Record<string, I18nKey> = {
  service_discovery: "alerts.incidents.correlationServiceDiscoveryTooltip",
  primary_match: "alerts.incidents.correlationPrimaryMatchTooltip",
  secondary_match: "alerts.incidents.correlationSecondaryMatchTooltip",
  alert_id: "alerts.incidents.correlationAlertIdTooltip",
};

const props = defineProps<{
  orgId: string;
  row: FiringRow;
  /** The alert's rule, when it still exists and may be read. */
  rule: IncidentAlertDefinition | null;
  /** The firing that opened the incident. */
  openedIncident: boolean;
  live: IncidentLiveView;
}>();

const { t } = useI18nTyped();
const locale = getIntlLocale();

const trigger = computed(() => props.row.trigger);
const external = computed(() => trigger.value.alert_kind === "external");

const value = computed(() => firingValue(t, trigger.value, props.rule, locale));
const condition = computed(() => firingCondition(t, props.rule, locale));
const described = computed(() => (external.value ? firingDescription(trigger.value) : null));
const source = computed(() => {
  if (external.value) {
    return raw(trigger.value.detected_source || t("alerts.incidents.v8.alerts.anotherTool"));
  }
  return trigger.value.alert_kind === "autoobserve"
    ? t("alerts.incidents.triggerSourceAutoObserve")
    : raw("OpenObserve");
});
const reasonTooltip = computed(() => REASON_TOOLTIP[trigger.value.correlation_reason]);
const labels = computed(() =>
  Object.entries(trigger.value.labels ?? {}).sort(([a], [b]) => a.localeCompare(b)),
);

const payload = useQuery(() => ({
  queryKey: [...incidentKeys.all(props.orgId), "external-payload", trigger.value.alert_id],
  queryFn: async () =>
    (await incidentsService.getExternalAlertPayload(props.orgId, trigger.value.alert_id)).data,
  enabled: external.value && !!props.orgId,
}));
const payloadText = computed(() => JSON.stringify(payload.data.value?.last_payload, null, 2) ?? "");
const sourceUrl = computed(() => (external.value ? safeUrl(trigger.value.source_url) : null));

const alertRoute = computed(() => ({
  name: "alertDetail",
  params: { alert_id: trigger.value.alert_id },
  query: { org_identifier: props.orgId, folder: props.rule?.folder_id },
}));
const logs = computed(() => {
  const target = firingLogs(props.orgId, trigger.value, props.rule, props.live.now);
  return (
    target && {
      route: target.route,
      tooltip: t("alerts.incidents.panel.logsRange", {
        from: timelineMoment(target.from, props.live.zone),
        to: timelineMoment(target.to, props.live.zone),
      }),
    }
  );
});
</script>
