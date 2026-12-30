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

<!-- What the map's own response lacks about one incident: cluster, firings and its analysis. -->
<template>
  <dl
    class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs"
    :data-test="`incident-map-node-facts-${incident.id}`"
  >
    <dt class="text-text-secondary">{{ t("alerts.incidents.v8.header.factLastFiring") }}</dt>
    <dd class="text-text-body">{{ incidentAge(incident.last_alert_at, now * 1000) }}</dd>
    <template v-if="record">
      <template v-if="cluster">
        <dt class="text-text-secondary">{{ t("alerts.incidents.v8.header.factCluster") }}</dt>
        <dd class="text-text-body min-w-0 break-words" data-test="incident-map-node-facts-cluster">
          {{ cluster }}
        </dd>
      </template>
      <dt class="text-text-secondary">{{ t("alerts.incidents.v8.overview.facts.firings") }}</dt>
      <dd class="text-text-body tabular-nums" data-test="incident-map-node-facts-firings">
        {{ formatCount(firings) }}
      </dd>
      <dt class="text-text-secondary">{{ t("alerts.incidents.aiAnalysis.column") }}</dt>
      <dd class="min-w-0" data-test="incident-map-node-facts-analysis">
        <OTag :variant="RCA_BADGE_VARIANT[analysis.tone]" size="sm" class="max-w-full">{{
          analysis.text
        }}</OTag>
      </dd>
    </template>
    <dd v-else-if="query.isLoading.value" class="col-span-2">
      <OSkeleton
        class="h-4 w-full"
        role="status"
        :aria-label="t('alerts.incidents.v8.map.factsLoading')"
        data-test="incident-map-node-facts-loading"
      />
    </dd>
  </dl>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query";
import { useNow } from "@/composables/useNow";
import OTag from "@/lib/core/Badge/OTag.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { incidentQuery } from "@/services/incidents.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import { incidentAge } from "@/utils/incidents/incidentUnfold";
import type { MapIncident } from "@/utils/incidents/incidentMap";
import { incidentCluster } from "@/utils/incidents/incidentTarget";
import { incidentFiringCounts } from "@/utils/incidents/incidentUnfold";
import { RCA_BADGE_VARIANT, rcaCellModel } from "@/utils/incidents/rcaCell";

const props = defineProps<{ incident: MapIncident }>();

const { t } = useI18nTyped();
const store = useStore();
const org = useOrgId();
const now = useNow();

// The rest of the card stands without these, so a failed read only leaves them out.
const query = useQuery(() => ({
  ...incidentQuery(org.value, props.incident.id),
  enabled: !!org.value,
}));
const record = computed(() => query.data.value);
const cluster = computed(() => incidentCluster(record.value?.group_values));
const firings = computed(() => incidentFiringCounts(record.value?.triggers ?? []).firings);

const analysis = computed(() => {
  const model = record.value
    ? rcaCellModel(record.value, {
        rcaEnabled: store.state.zoConfig?.incidents_rca_enabled === true,
        now: now.value,
        namedBand: true,
      })
    : null;
  if (!model || model.kind === "analyze") {
    return { text: t("alerts.incidents.aiAnalysis.notAnalyzed"), tone: "muted" as const };
  }
  return { text: raw([model.label, model.detail].filter(Boolean).join(" · ")), tone: model.tone };
});
</script>
