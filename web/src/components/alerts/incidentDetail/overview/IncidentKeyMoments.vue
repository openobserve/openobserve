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

<!-- How the incident began, what people and the AI did, and where it stands. -->
<template>
  <OverviewCard
    :title="t('alerts.incidents.v8.overview.moments.title')"
    :note="note"
    :link="t('alerts.incidents.v8.overview.moments.all')"
    data-test="incident-moments"
    @link="$emit('open-tab', 'activity')"
  >
    <OverviewRetry
      v-if="events.isError.value && !events.data.value"
      class="mb-2"
      :text="t('alerts.incidents.v8.overview.moments.failed')"
      @retry="events.refetch()"
    />
    <OSkeleton
      v-if="events.isPending.value"
      class="h-24 w-full"
      data-test="incident-moments-loading"
    />
    <ol v-else class="flex flex-col gap-2.5" data-test="incident-moments-list">
      <template v-for="(part, index) in [folded.head, folded.tail]" :key="index">
        <li
          v-if="index && folded.hidden"
          class="text-text-secondary ps-7 text-xs"
          data-test="incident-moments-hidden"
        >
          {{ t("alerts.incidents.v8.overview.timeline.more", { count: folded.hidden }) }}
        </li>
        <li
          v-for="moment in part"
          :key="moment.key"
          class="grid grid-cols-[max-content_max-content_minmax(0,1fr)] items-baseline gap-x-3 text-sm @max-md:grid-cols-[max-content_minmax(0,1fr)]"
          data-test="incident-moment"
        >
          <OIcon
            :name="moment.icon"
            size="sm"
            class="shrink-0 self-start"
            :class="TONES[moment.tone]"
          />
          <time class="text-text-secondary text-xs tabular-nums">{{
            incidentTime(live.zone, moment.at)
          }}</time>
          <span class="text-text-body min-w-0 wrap-anywhere @max-md:col-start-2">
            <strong v-if="moment.strong" class="text-text-heading font-semibold">{{
              moment.strong
            }}</strong>
            {{ moment.text }}
          </span>
        </li>
      </template>
    </ol>
  </OverviewCard>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import { incidentEventsQuery } from "@/services/incidents.queries";
import { useI18nTyped } from "@/types/i18n";
import { incidentTime } from "@/utils/incidents/incidentUnfold";
import type { ActivityTone } from "../activity/activityTypes";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import type { IncidentOnCallView } from "../composables/useIncidentOnCall";
import type { OpenTabEmits } from "../types";
import type { ChangeRow } from "./changeEvents";
import { foldMoments, keyMoments } from "./keyMoments";
import OverviewCard from "./OverviewCard.vue";
import OverviewRetry from "./OverviewRetry.vue";
import { zoneName } from "./overviewText";

const TONES: Record<ActivityTone, string> = {
  neutral: "text-icon-color",
  critical: "text-status-error-text",
  warning: "text-status-warning-text",
  info: "text-status-info-text",
  ok: "text-status-success-text",
  ai: "text-badge-purple-soft-text",
  accent: "text-accent",
};

const props = defineProps<{
  orgId: string;
  incident: IncidentWithAlerts;
  triggers: IncidentAlert[];
  live: IncidentLiveView;
  onCall: IncidentOnCallView;
  /** The first warning event before the first firing. */
  earliest: ChangeRow | null;
}>();

defineEmits<OpenTabEmits>();

const { t } = useI18nTyped();
const { nameOf } = useOrgUserNames();
// One read with the Activity tab's: both use the same query key.
const events = useQuery(() => incidentEventsQuery(props.orgId, props.incident.id));

const moments = computed(() =>
  keyMoments({
    t,
    incident: props.incident,
    events: events.data.value ?? [],
    triggers: props.triggers,
    page: props.onCall.response,
    teamNameFor: props.onCall.teamNameFor,
    nameOf,
    momentOf: props.live.momentOf,
    earliest: props.earliest,
    now: props.live.now,
  }),
);
const folded = computed(() => foldMoments(moments.value));
const note = computed(() => {
  const count = moments.value.filter((moment) => moment.key !== "now").length;
  const zone = zoneName(props.live.zone, props.live.now);
  return t("alerts.incidents.v8.overview.moments.note", { count, zone }, count);
});
</script>
