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
  <span class="inline-flex max-w-60 min-w-0" data-test="incident-target">
    <OTag :variant="LOOK[target.kind].variant" shape="rounded" class="min-w-0">
      <OIcon :name="LOOK[target.kind].icon" size="xs" aria-hidden="true" />
      <OTruncatedText :tooltip="false">{{ shownName }}</OTruncatedText>
    </OTag>
    <OTooltip
      :content="t('alerts.incidents.v8.header.targetTooltip', { kind: kindLabel, name: shownName })"
    />
  </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import OTag from "@/lib/core/Badge/OTag.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { dimensionLabel } from "@/utils/dimensionLabels";
import type { IncidentTarget, IncidentTargetKind } from "@/utils/incidents/incidentTarget";

const LOOK: Record<IncidentTargetKind, { variant: BadgeVariant; icon: IconName }> = {
  workload: { variant: "teal-soft", icon: "deployed-code" },
  node: { variant: "purple-soft", icon: "dns" },
  job: { variant: "amber-soft", icon: "schedule" },
  service: { variant: "cyan-soft", icon: "hub" },
  host: { variant: "purple-soft", icon: "dns" },
  other: { variant: "default-soft", icon: "label" },
};

const props = defineProps<{
  target: IncidentTarget;
  /** The name people know it by, when the server sent one. */
  displayName?: string;
}>();

const { t } = useI18nTyped();

const shownName = computed(() => raw(props.displayName || props.target.name));
const kindLabel = computed<I18nText>(() => {
  switch (props.target.kind) {
    case "workload":
      return t("alerts.incidents.map.infra.kind.workload");
    case "node":
      return t("alerts.incidents.v8.header.targetNode");
    case "job":
      return t("alerts.incidents.map.infra.controllerKind.job");
    case "service":
      return t("alerts.incidents.v8.header.targetService");
    case "host":
      return t("alerts.incidents.map.infra.kind.host");
    default:
      return dimensionLabel(props.target.key, t);
  }
});
</script>
