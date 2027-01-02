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
  <ODropdown align="end">
    <template #trigger>
      <OButton
        variant="outline"
        size="icon-sm"
        icon-left="more-horiz"
        :aria-label="t('alerts.moreActions')"
        data-test="incident-more-btn"
      >
        <OTooltip :content="t('alerts.moreActions')" />
      </OButton>
    </template>
    <div class="flex w-80 max-w-[calc(100vw-1.5rem)] flex-col" data-test="incident-more-menu">
      <ODropdownItem
        v-if="triageLabel"
        icon-left="build"
        data-test="incident-more-triage"
        @select="$emit('triage')"
        >{{ triageLabel }}</ODropdownItem
      >
      <ODropdownItem
        icon-left="link"
        :description="t('alerts.incidents.v8.header.copyLinkNote')"
        data-test="incident-more-copy-link"
        @select="copy(link, t('alerts.incidents.v8.header.linkCopied'))"
        >{{ t("alerts.incidents.v8.header.copyLink") }}</ODropdownItem
      >
      <ODropdownItem
        icon-left="content-copy"
        data-test="incident-more-copy-id"
        @select="copy(incident.id, t('alerts.incidents.v8.header.idCopied'))"
        >{{ t("alerts.incidents.overview.copyId") }}</ODropdownItem
      >
      <ODropdownItem
        icon-left="campaign"
        :description="t('alerts.incidents.v8.header.postUpdateNote')"
        data-test="incident-more-status-update"
        @select="updateOpen = true"
        >{{ t("alerts.incidents.v8.header.postUpdate") }}</ODropdownItem
      >
      <ODropdownSeparator v-if="muteAlerts.length || showAnalysis || acknowledged" />

      <ODropdownItem
        v-if="muteAlerts.length === 1"
        icon-left="notifications-off"
        :description="muteNote(muteAlerts[0])"
        data-test="incident-more-mute"
        @select="mute(muteAlerts[0])"
        >{{ muteLabel }}</ODropdownItem
      >
      <ODropdownSub
        v-else-if="muteAlerts.length"
        :text-value="t('alerts.incidents.v8.header.muteOneOf')"
        data-test="incident-more-mute"
      >
        <template #icon-left><OIcon name="notifications-off" size="sm" /></template>
        <template #trigger>{{ t("alerts.incidents.v8.header.muteOneOf") }}</template>
        <div class="flex max-h-80 w-72 flex-col overflow-y-auto">
          <ODropdownItem
            v-for="alert in muteAlerts"
            :key="alert.alertId"
            :description="muteNote(alert)"
            :data-test="`incident-more-mute-${alert.alertId}`"
            @select="mute(alert)"
            ><OTruncatedText>{{ alert.name }}</OTruncatedText></ODropdownItem
          >
        </div>
      </ODropdownSub>
      <ODropdownItem
        v-if="showAnalysis"
        icon-left="refresh"
        :disabled="analysisLive"
        focusable-unavailable
        :description="
          analysisLive
            ? t('alerts.incidents.v8.header.runAnalysisLive')
            : t('alerts.incidents.v8.header.runAnalysisNote')
        "
        data-test="incident-more-analyze"
        @select="$emit('reanalyze')"
        >{{
          incident.rca
            ? t("alerts.incidents.v8.header.runAnalysisAgain")
            : t("alerts.incidents.v8.header.runAnalysis")
        }}</ODropdownItem
      >
      <ODropdownItem
        v-if="acknowledged"
        icon-left="undo"
        :disabled="updating"
        :description="t('alerts.incidents.v8.header.unacknowledgeNote')"
        data-test="incident-more-unacknowledge"
        @select="$emit('unacknowledge')"
        >{{ t("alerts.ack.unacknowledge") }}</ODropdownItem
      >
    </div>
  </ODropdown>

  <IncidentStatusUpdateDialog
    v-model:open="updateOpen"
    :org-id="orgId"
    :incident="incident"
    :zone="zone"
    :link="link"
    @posted="$emit('changed')"
  />
  <QuickMuteDialog
    v-if="downtimesEnabled"
    v-model:open="muteOpen"
    :selection="muting ? [{ module: 'alerts', ids: [muting.alertId] }] : []"
    :alert="muting"
  />
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import QuickMuteDialog from "@/components/alerts/downtimes/QuickMuteDialog.vue";
import { useDowntimesEnabled } from "@/composables/downtimes/useDowntimesEnabled";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import ODropdownSub from "@/lib/overlay/Dropdown/ODropdownSub.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { IncidentWithAlerts } from "@/services/incidents";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";
import type { QuickMuteAlertContext } from "@/utils/downtimes/quickMute";
import { incidentTarget } from "@/utils/incidents/incidentTarget";
import { incidentZone } from "@/utils/incidents/incidentUnfold";
import { isAnalysisLive, muteTargets } from "./incidentHeader";
import IncidentStatusUpdateDialog from "./IncidentStatusUpdateDialog.vue";

const props = defineProps<{
  orgId: string;
  incident: IncidentWithAlerts;
  updating: boolean;
  /** The triage action, when the header has no room for its own button. */
  triageLabel?: I18nText | null;
  /** The analysis is the case's, which starts its own runs. */
  fromCase?: boolean;
}>();

defineEmits<{ triage: []; reanalyze: []; unacknowledge: []; changed: [] }>();

const { t } = useI18nTyped();
const store = useStore();
const router = useRouter();
const downtimesEnabled = useDowntimesEnabled();

const zone = computed(() => incidentZone(store.state.timezone));
const link = computed(() => {
  const { href } = router.resolve({
    name: "incidentDetail",
    params: { id: props.incident.id },
    query: { org_identifier: props.orgId },
  });
  return new URL(href, window.location.origin).toString();
});
const copy = (text: string, successMessage: I18nText) =>
  void copyToClipboard(text, t, { successMessage });

const updateOpen = ref(false);

const acknowledged = computed(() => props.incident.status === "acknowledged");
// The server's flag already includes the AI license.
const showAnalysis = computed(
  () => store.state.zoConfig?.incidents_rca_enabled === true && !props.fromCase,
);
const analysisLive = computed(() => isAnalysisLive(props.incident.rca));

const muteAlerts = computed(() =>
  downtimesEnabled.value
    ? muteTargets(props.incident.triggers ?? [], [
        ...(props.incident.alerts ?? []),
        ...(props.incident.composite_alerts ?? []),
      ])
    : [],
);
const muteLabel = computed(() => {
  const target = muteAlerts.value[0]?.groupKey && incidentTarget(props.incident.group_values);
  return target
    ? t("alerts.incidents.v8.header.muteAlertOn", { target: target.name })
    : t("alerts.incidents.v8.header.muteAlert");
});
const muteNote = (alert: QuickMuteAlertContext) =>
  alert.groupKey
    ? t("alerts.incidents.v8.header.muteGroupNote")
    : t("alerts.incidents.v8.header.muteWholeNote");

const muteOpen = ref(false);
const muting = ref<QuickMuteAlertContext | null>(null);
const mute = (alert: QuickMuteAlertContext) => {
  muting.value = alert;
  muteOpen.value = true;
};
</script>
