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

<!-- The Incident cell: what broke and on what, then how often it came back. -->
<template>
  <div class="flex min-w-0 flex-col gap-0.5" data-o-tooltip-off>
    <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <RouterLink
        :to="to"
        class="text-text-heading max-w-full min-w-0 font-semibold hover:underline"
        data-test="incident-list-title-link"
        @click.stop
      >
        <OTruncatedText :lines="2" class="break-words">{{ title }}</OTruncatedText>
      </RouterLink>
      <IncidentTargetChip
        v-if="target"
        :target="target"
        :display-name="incident.group_values_display?.[target.key]"
      />
      <IncidentMutedTag v-if="muted" :label="muted.label" :tooltip="muted.tooltip" :to="muted.to" />
      <LinkedRecordTag
        v-if="incident.linked_ids?.length"
        kind="case"
        :ids="incident.linked_ids"
        @click.stop
      />
    </div>
    <div
      v-if="fromPage || seen || noisy"
      class="text-text-secondary flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs"
    >
      <span v-if="fromPage" data-test="incident-list-from-page">{{ fromPage }}</span>
      <span v-else-if="seen" data-test="incident-list-repeat">
        {{ seen.text }}<OTooltip :content="seen.tooltip" />
      </span>
      <OTag v-if="noisy" variant="warning-soft" size="sm" data-test="incident-list-noisy">
        {{ t("alerts.incidents.v8.insights.noisyAlert") }}
        <OTooltip
          :content="
            t('alerts.incidents.v8.list.noisyTooltip', { finding: noisyAlertReason(t, noisy) })
          "
        />
      </OTag>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { RouterLink, type RouteLocationRaw } from "vue-router";
import IncidentMutedTag from "@/components/alerts/downtimes/IncidentMutedTag.vue";
import IncidentTargetChip from "@/components/alerts/incidentDetail/header/IncidentTargetChip.vue";
import LinkedRecordTag from "@/components/shared/LinkedRecordTag.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { Incident } from "@/services/incidents";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { incidentTarget } from "@/utils/incidents/incidentTarget";
import { noisyAlertReason, type NoisyAlert } from "@/utils/incidents/noisyAlerts";
import { fromPageText, incidentTitle, seenBefore } from "./incidentRowText";

const props = defineProps<{
  incident: Incident;
  to: RouteLocationRaw;
  /** Epoch milliseconds. */
  now: number;
  noisy: NoisyAlert | null;
  /** Set while a downtime mutes the incident. */
  muted: { label: I18nText; tooltip: I18nText; to: RouteLocationRaw | null } | null;
  /** The Recurring view has a column of its own for the count. */
  hideRepeat?: boolean;
}>();

const { t } = useI18nTyped();

const title = computed(() => incidentTitle(t, props.incident));
const target = computed(() => incidentTarget(props.incident.group_values));
const fromPage = computed(() => fromPageText(t, props.incident));
const seen = computed(() =>
  props.hideRepeat
    ? null
    : seenBefore(t, props.incident.repeat, target.value?.kind ?? "other", props.now),
);
</script>
