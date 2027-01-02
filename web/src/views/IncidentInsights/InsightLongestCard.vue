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

<!-- The incidents that have been open for the longest, each a link to its own page. -->
<template>
  <InsightCard
    :title="t('alerts.incidents.v8.insights.openLongest')"
    :loading="loading"
    :empty-text="incidents.length ? undefined : t('alerts.incidents.v8.insights.noOpenIncidents')"
    test="incident-insights-longest"
  >
    <ul class="flex flex-col">
      <li v-for="incident in incidents" :key="incident.id">
        <RouterLink
          :to="incidentDetailRoute(org, incident.id)"
          class="hover:bg-surface-subtle-hover focus-visible:outline-focus-ring-accent rounded-default -mx-2 flex items-center gap-2 px-2 py-1.5 text-sm outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid"
          data-test="incident-insights-longest-row"
        >
          <OTag type="severity" :value="incident.severity" />
          <OTruncatedText class="text-text-body min-w-0 flex-1">{{
            incident.title || incident.id
          }}</OTruncatedText>
          <span class="text-text-secondary shrink-0 text-xs tabular-nums">{{
            unfoldDuration(t, now * 1000 - incident.created_at)
          }}</span>
        </RouterLink>
      </li>
    </ul>
  </InsightCard>
</template>

<script setup lang="ts">
import { RouterLink } from "vue-router";
import { useNow } from "@/composables/useNow";
import { useOrgId } from "@/composables/query";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type { IncidentInsights } from "@/services/incidentInsights";
import { useI18nTyped } from "@/types/i18n";
import { unfoldDuration } from "@/utils/incidents/incidentUnfold";
import InsightCard from "./InsightCard.vue";
import { incidentDetailRoute } from "./insightLinks";

defineProps<{ incidents: IncidentInsights["open"]["longest"]; loading?: boolean }>();

const { t } = useI18nTyped();
const org = useOrgId();
const now = useNow();
</script>
