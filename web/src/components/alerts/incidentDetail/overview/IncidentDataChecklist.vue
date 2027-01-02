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

<!-- Which data this incident has to look at; what nobody read yet says so. -->
<template>
  <OverviewCard
    :title="t('alerts.incidents.v8.overview.data.title')"
    :note="
      t('alerts.incidents.v8.overview.data.available', { count: available, total: items.length })
    "
    data-test="incident-data"
  >
    <dl class="grid grid-cols-2 gap-x-4 gap-y-3 @2xl:grid-cols-3 @5xl:grid-cols-6">
      <div
        v-for="item in items"
        :key="item.key"
        class="grid grid-cols-[max-content_minmax(0,1fr)] items-center gap-x-2"
        :data-test="`incident-data-${item.key}`"
        :data-state="item.state"
      >
        <OIcon
          :name="ICONS[item.state].name"
          size="sm"
          class="shrink-0"
          :class="ICONS[item.state].tone"
        />
        <dt class="text-text-heading text-sm font-medium">{{ item.label }}</dt>
        <dd class="text-text-secondary col-start-2 text-xs wrap-anywhere">{{ item.text }}</dd>
      </div>
    </dl>
  </OverviewCard>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IncidentWithAlerts } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import type { IncidentCorrelationView } from "../composables/useIncidentCorrelation";
import { dataChecklist, type DataState } from "./dataChecklist";
import OverviewCard from "./OverviewCard.vue";
import type { IncidentChangesView } from "./useIncidentChanges";

const ICONS: Record<DataState, { name: IconName; tone: string }> = {
  yes: { name: "check-circle", tone: "text-status-success-text" },
  no: { name: "radio-button-unchecked", tone: "text-icon-color" },
  unknown: { name: "help", tone: "text-icon-color" },
};

const props = defineProps<{
  incident: IncidentWithAlerts;
  changes: IncidentChangesView;
  correlation?: IncidentCorrelationView;
}>();

const { t } = useI18nTyped();

const items = computed(() =>
  dataChecklist(t, {
    correlation: props.correlation,
    changes: props.changes,
    alerts: props.incident.alerts ?? [],
  }),
);
const available = computed(() => items.value.filter((item) => item.state === "yes").length);
</script>
