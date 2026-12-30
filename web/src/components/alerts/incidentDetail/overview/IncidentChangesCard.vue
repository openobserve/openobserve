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

<!-- What changed on the affected workload in the hours before the first firing. -->
<template>
  <OverviewCard
    :title="t('alerts.incidents.v8.overview.changes.title')"
    :note="note"
    :link="
      !hasSource(changes.eventsState) || noLogsTab
        ? undefined
        : t('alerts.incidents.v8.overview.changes.clusterEvents')
    "
    data-test="incident-changes"
    @link="$emit('open-tab', 'logs', CLUSTER_EVENTS_ANCHOR)"
  >
    <div class="flex flex-col gap-2">
      <OverviewRetry
        v-if="failed"
        :text="
          changes.rows.length
            ? t('alerts.incidents.v8.overview.changes.partial')
            : t('alerts.incidents.v8.overview.changes.failed')
        "
        @retry="changes.retry()"
      />
      <ol
        v-if="shown.length"
        class="divide-border-default grid grid-cols-[max-content_max-content_minmax(0,1fr)] gap-x-3 divide-y"
        data-test="incident-changes-list"
      >
        <li
          v-for="row in shown"
          :key="row.key"
          class="col-span-full grid grid-cols-subgrid items-baseline gap-x-3 gap-y-1 py-1.5 text-sm @max-xl:grid-cols-[max-content_1fr]"
          data-test="incident-change"
        >
          <time class="text-text-secondary text-xs tabular-nums">{{
            incidentTime(zone, row.at)
          }}</time>
          <span>
            <OTag :variant="row.warning ? 'warning-soft' : 'default-soft'" size="sm">{{
              row.badge
            }}</OTag>
          </span>
          <span class="text-text-body min-w-0 wrap-anywhere @max-xl:col-span-full">
            {{ row.text }}
            <span
              v-if="row.object && !row.text.includes(row.object)"
              class="text-text-secondary font-mono text-xs"
              >{{ row.object }}</span
            >
          </span>
        </li>
      </ol>
      <OSkeleton v-if="loading" class="h-6 w-full" data-test="incident-changes-loading" />
      <p
        v-else-if="!changes.rows.length && !failed"
        class="text-text-secondary text-sm"
        data-test="incident-changes-empty"
      >
        {{
          t("alerts.incidents.v8.overview.changes.none", {
            duration: unfoldDuration(t, CHANGE_WINDOW_US),
          })
        }}
      </p>
      <OButton
        v-if="changes.rows.length > SHOWN_ROWS"
        variant="link"
        class="self-start text-xs no-underline! enabled:hover:underline!"
        data-test="incident-changes-more"
        @click="expanded = !expanded"
        >{{
          expanded
            ? t("alerts.incidents.v8.overview.changes.fewer")
            : t("alerts.incidents.v8.overview.changes.more", {
                count: changes.rows.length - SHOWN_ROWS,
              })
        }}</OButton
      >
    </div>
  </OverviewCard>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { incidentTime, unfoldDuration } from "@/utils/incidents/incidentUnfold";
import { CLUSTER_EVENTS_ANCHOR, type OpenTabEmits } from "../types";
import { CHANGE_WINDOW_US } from "./changeEvents";
import OverviewCard from "./OverviewCard.vue";
import OverviewRetry from "./OverviewRetry.vue";
import { zoneName } from "./overviewText";
import { hasSource, type IncidentChangesView } from "./useIncidentChanges";

/** The changes closest to the first firing show first; the earlier ones are one click away. */
const SHOWN_ROWS = 8;

const props = defineProps<{
  changes: IncidentChangesView;
  zone: string;
  /** Microseconds; names the zone the times are in. */
  firstFiring: number;
  /** A finding's Logs tab links to its own stream and shows no cluster events. */
  noLogsTab?: boolean;
}>();

defineEmits<OpenTabEmits>();

const { t } = useI18nTyped();
const expanded = ref(false);

const states = computed(() => [props.changes.eventsState, props.changes.deploysState]);
const failed = computed(() => states.value.includes("failed"));
const loading = computed(() => states.value.includes("loading"));
const shown = computed(() =>
  expanded.value ? props.changes.rows : props.changes.rows.slice(-SHOWN_ROWS),
);

const note = computed(() => {
  const [events, deploys] = states.value.map(hasSource);
  const from =
    events && deploys
      ? t("alerts.incidents.v8.overview.changes.fromBoth")
      : events
        ? t("alerts.incidents.v8.overview.changes.fromEvents")
        : t("alerts.incidents.v8.overview.changes.fromDeploys");
  return raw(`${from} · ${zoneName(props.zone, props.firstFiring)}`);
});
</script>
