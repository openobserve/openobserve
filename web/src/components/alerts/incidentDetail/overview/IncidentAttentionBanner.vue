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

<!-- Says who does not hear about this incident, with a way to fix each part. -->
<template>
  <OBanner
    v-if="attention"
    variant="error-soft"
    inline-actions
    dense
    icon="error-outline"
    data-test="incident-attention"
    class="shrink-0"
  >
    <p class="flex flex-wrap gap-x-1">
      <strong class="font-semibold">{{ t("alerts.incidents.v8.overview.banner.title") }}</strong>
      <span v-for="sentence in sentences" :key="sentence">{{ sentence }}</span>
    </p>
    <template #actions>
      <OButton
        v-if="attention.paging === 'unanswered' && onCall.response"
        variant="outline"
        size="sm"
        data-test="incident-attention-open-page"
        @click="openPage(onCall.response.id)"
        >{{ t("alerts.incidents.openPage") }}</OButton
      >
      <OButton
        v-else-if="attention.teamId && attention.paging"
        variant="outline"
        size="sm"
        data-test="incident-attention-add-people"
        @click="openTeam(attention.teamId)"
        >{{ t("alerts.incidents.v8.overview.banner.addPeople") }}</OButton
      >
      <OButton
        v-if="editable.length === 1"
        variant="outline"
        size="sm"
        data-test="incident-attention-add-destination"
        @click="openAlert(editable[0])"
        >{{ t("alerts.incidents.v8.overview.banner.addDestination") }}</OButton
      >
      <ODropdown v-else-if="editable.length" align="end">
        <template #trigger>
          <OButton
            variant="outline"
            size="sm"
            icon-right="expand-more"
            data-test="incident-attention-add-destination"
            >{{ t("alerts.incidents.v8.overview.banner.addDestination") }}</OButton
          >
        </template>
        <ODropdownItem
          v-for="alert in editable"
          :key="alert.id"
          data-test="incident-attention-alert"
          @select="openAlert(alert)"
          >{{ alert.name }}</ODropdownItem
        >
      </ODropdown>
    </template>
  </OBanner>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useRouter } from "vue-router";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import { teamReachabilityQuery } from "@/services/oncall.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { IncidentOnCallView } from "../composables/useIncidentOnCall";
import { alertRoute, type OverviewAlert } from "./alertDefinitions";
import { attentionOf } from "./attention";

const props = defineProps<{
  orgId: string;
  incident: IncidentWithAlerts;
  triggers: IncidentAlert[];
  onCall: IncidentOnCallView;
}>();

const { t } = useI18nTyped();
const router = useRouter();

const resolved = computed(() => props.incident.status === "resolved");
const teamId = computed(() => props.onCall.response?.team_id ?? "");
const reach = useQuery(() => ({
  ...teamReachabilityQuery(props.orgId, teamId.value),
  enabled: !!props.orgId && !!teamId.value && !resolved.value,
}));

const attention = computed(() =>
  attentionOf({
    resolved: resolved.value,
    onCall: props.onCall,
    reach: reach.data.value,
    firedAlertIds: props.triggers.map((trigger) => trigger.alert_id),
    alerts: (props.incident.alerts ?? []) as OverviewAlert[],
  }),
);
const editable = computed(() =>
  (attention.value?.noDestination ?? []).flatMap((alert) =>
    alert.id ? [{ id: alert.id, name: raw(alert.name), folder: alert.folder_id }] : [],
  ),
);

const pagingText = (): I18nText | null => {
  const shown = attention.value;
  if (!shown?.paging) return null;
  if (shown.paging === "notPaged") return t("alerts.incidents.v8.overview.banner.notPaged");
  return t(`alerts.incidents.v8.overview.banner.${shown.paging}`, {
    team: raw(reach.data.value?.team_name || props.onCall.teamNameFor(shown.teamId)),
  });
};
const sentences = computed<I18nText[]>(() => {
  const shown = attention.value;
  if (!shown) return [];
  const paging = pagingText();
  const count = shown.noDestination.length;
  return [
    ...(shown.nobody ? [t("alerts.incidents.v8.overview.banner.nobodyAlerted")] : []),
    ...(paging ? [paging] : []),
    ...(count ? [t("alerts.incidents.v8.overview.banner.noDestination", { count }, count)] : []),
  ];
});

const openTeam = (id: string) =>
  router.push({
    name: "onCallTeamDetail",
    params: { teamId: id, tab: "members" },
    query: { org_identifier: props.orgId },
  });
const openPage = (id: string) =>
  router.push({
    name: "onCallResponseDetail",
    params: { responseId: id },
    query: { org_identifier: props.orgId },
  });
const openAlert = (alert: { id: string; folder?: string }) =>
  router.push(alertRoute("editAlert", props.orgId, alert.id, alert.folder));
</script>
