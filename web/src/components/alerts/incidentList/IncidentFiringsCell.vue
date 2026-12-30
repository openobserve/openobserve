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

<!-- How often the incident's alerts fired, when last, and how long it has been open. -->
<template>
  <div class="flex min-w-0 flex-col items-start" data-o-tooltip-off data-test="incident-firings">
    <template v-if="mode !== 'last'">
      <OPopover
        v-if="incident.alert_groups?.length"
        side="bottom"
        align="start"
        :aria-label="t('alerts.incidents.v8.list.firingsByAlert')"
      >
        <template #trigger>
          <button
            type="button"
            class="text-text-body focus-visible:ring-focus-ring-accent rounded-default cursor-pointer decoration-dotted underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:outline-none"
            data-test="incident-firings-btn"
            @click.stop
          >
            {{ firings }}
          </button>
        </template>
        <div
          class="grid max-h-70 max-w-md grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 overflow-y-auto p-3 text-xs"
          data-test="incident-alert-group-list"
        >
          <template v-for="group in incident.alert_groups" :key="group.alert_id">
            <OTruncatedText>{{ group.alert_name }}</OTruncatedText>
            <span class="text-end tabular-nums">{{ raw(`×${group.count}`) }}</span>
          </template>
        </div>
      </OPopover>
      <span v-else>{{ firings }}</span>
    </template>
    <span v-if="mode === 'last'" class="text-text-body">
      {{ lastAge }}<OTooltip :content="lastExact" />
    </span>
    <span
      v-if="details.length"
      class="text-text-secondary flex flex-wrap gap-x-2 text-xs"
      data-test="incident-firings-detail"
    >
      <span v-for="detail in details" :key="detail">{{ detail }}</span
      ><OTooltip v-if="mode === 'full'" :content="lastExact" />
    </span>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { relativeTimeText } from "@/lib/core/Table/cells/relativeTime";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { Incident } from "@/services/incidents";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { incidentTime, unfoldDuration } from "@/utils/incidents/incidentUnfold";

const props = defineProps<{
  incident: Incident;
  /** Epoch milliseconds. */
  now: number;
  /** `count` leaves the times out, `last` leaves the count out. */
  mode: "full" | "count" | "last";
}>();

const { t } = useI18nTyped();
const timezone = useViewerTimezone();

const firings = computed(() => {
  const count = props.incident.alert_count;
  return t("alerts.incidents.unfold.firings", { count }, count);
});
const age = (us: number) => relativeTimeText(us / 1000, Math.max(props.now, us / 1000));
const lastAge = computed(() => raw(age(props.incident.last_alert_at)));
const lastExact = computed(() => raw(incidentTime(timezone.value, props.incident.last_alert_at)));

/** "open 20 h" or "resolved 2 d ago"; nothing when the resolve time is not recorded. */
const standing = computed(() => {
  const { status, resolved_at: resolvedAt, created_at: openedAt } = props.incident;
  if (status !== "resolved") {
    const duration = unfoldDuration(t, props.now * 1000 - openedAt);
    return t("alerts.incidents.v8.list.openFor", { duration });
  }
  return resolvedAt ? t("alerts.incidents.v8.list.resolvedAt", { time: age(resolvedAt) }) : null;
});

const details = computed<I18nText[]>(() => {
  if (props.mode === "count") return [];
  const last = t("alerts.incidents.v8.list.lastFired", { time: lastAge.value });
  const lines = props.mode === "last" ? [standing.value] : [last, standing.value];
  return lines.filter((line) => line !== null);
});
</script>
