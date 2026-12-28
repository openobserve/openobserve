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
  <IncidentTargetChip v-if="target" :target="target" />

  <!-- A label and not a control: Acknowledge, Resolve and Reopen are the buttons beside it. -->
  <span class="inline-flex cursor-default">
    <OTag type="incidentStatus" :value="incident.status" data-test="incident-detail-status-chip">{{
      statusLabel
    }}</OTag>
    <OTooltip :content="t('common.status')" />
  </span>

  <ODropdown align="start">
    <template #trigger>
      <OTag
        type="severity"
        :value="incident.severity"
        clickable
        :disabled="updating"
        :aria-label="t('alerts.incidents.overview.changeSeverity', { severity: severityLabel })"
        data-test="incident-detail-severity-chip"
        >{{ severityLabel }}<OIcon name="expand-more" size="xs" aria-hidden="true"
      /></OTag>
    </template>
    <ODropdownGroup :label="t('alerts.incidents.severity')">
      <ODropdownItem
        v-for="severity in SEVERITIES"
        :key="severity"
        role="menuitemradio"
        :aria-checked="incident.severity === severity"
        :data-test="`incident-severity-menu-${severity}`"
        @select="incident.severity !== severity && $emit('change-severity', severity)"
      >
        <OTag type="severity" :value="severity" size="sm" />
        <span :class="{ 'text-accent': incident.severity === severity }">{{
          severityWord(t, severity)
        }}</span>
        <template #icon-right>
          <OIcon
            name="check"
            size="sm"
            class="ms-auto"
            :class="incident.severity === severity ? 'text-accent' : 'invisible'"
          />
        </template>
      </ODropdownItem>
    </ODropdownGroup>
  </ODropdown>

  <span v-if="externalSources" class="inline-flex cursor-default">
    <OTag variant="default-outline" data-test="incident-external-source-badge">
      <OIcon name="webhook" size="xs" />
      {{ externalSources }}
    </OTag>
    <OTooltip
      :content="raw(`${t('alerts.incidents.externalSourceTooltip')}: ${externalSources}`)"
    />
  </span>

  <OTag
    v-if="findingBadge"
    :variant="findingBadge.quiet ? 'error-soft' : 'default-soft'"
    icon="shield"
    :label="findingBadge.label"
    data-test="incident-detail-security-source"
  />
  <LinkedRecordTag
    v-if="incident.linked_ids?.length"
    kind="case"
    size="sm"
    :ids="incident.linked_ids"
  />
</template>

<script setup lang="ts">
import { computed } from "vue";
import LinkedRecordTag from "@/components/shared/LinkedRecordTag.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownGroup from "@/lib/overlay/Dropdown/ODropdownGroup.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { Incident, IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import { incidentTarget } from "@/utils/incidents/incidentTarget";
import type { IncidentFindingView } from "./composables/useIncidentFinding";
import { severityWord } from "./header/incidentHeader";
import IncidentTargetChip from "./header/IncidentTargetChip.vue";

const SEVERITIES = ["P1", "P2", "P3", "P4"] as const;

const props = defineProps<{
  incident: IncidentWithAlerts;
  triggers: IncidentAlert[];
  findingBadge: IncidentFindingView["badge"];
  updating: boolean;
}>();

defineEmits<{ "change-severity": [severity: Incident["severity"]] }>();

const { t } = useI18nTyped();

const target = computed(() => incidentTarget(props.incident.group_values));

const statusLabel = computed(() => {
  switch (props.incident.status) {
    case "open":
      return t("alerts.incidents.statusOpen");
    case "acknowledged":
      return t("alerts.incidents.statusAcknowledged");
    case "resolved":
      return t("alerts.incidents.statusResolved");
    default:
      return raw(props.incident.status);
  }
});

const severityLabel = computed(() => {
  const { severity } = props.incident;
  const word = severityWord(t, severity);
  return word
    ? t("alerts.incidents.v8.header.severityWithWord", { severity, word })
    : raw(severity);
});

/** The outside systems (Grafana, Alertmanager, …) that fed this incident; empty for our own alerts. */
const externalSources = computed(() =>
  raw(
    [
      ...new Set(
        props.triggers.flatMap((trigger) =>
          trigger.alert_kind === "external" && trigger.detected_source
            ? [trigger.detected_source]
            : [],
        ),
      ),
    ].join(", "),
  ),
);
</script>
