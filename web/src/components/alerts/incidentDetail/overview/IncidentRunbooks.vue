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

<!-- One row per alert that has a runbook link; the incident has no runbooks of its own. -->
<template>
  <div v-if="runbooks.length === 1" data-test="incident-runbooks">
    <IncidentRunbookRow :runbook="runbooks[0]" />
  </div>
  <ul
    v-else-if="runbooks.length"
    class="rounded-default border-border-default border"
    data-test="incident-runbooks"
  >
    <RcaFoldRow v-model:open="open">
      <template #lead>
        <OIcon name="menu-book" size="sm" class="text-icon-chip-success-text shrink-0" />
      </template>
      {{
        t(
          "alerts.incidents.v8.overview.nextSteps.runbookCount",
          { count: runbooks.length },
          runbooks.length,
        )
      }}
      <template #body>
        <IncidentRunbookRow
          v-for="runbook in runbooks"
          :key="runbook.url"
          class="first:mt-2"
          :runbook="runbook"
        />
      </template>
    </RcaFoldRow>
  </ul>
  <p
    v-else-if="alerts.length"
    class="text-text-secondary flex flex-wrap items-center gap-x-1.5 text-sm"
    data-test="incident-runbooks-none"
  >
    <span>{{ t("alerts.incidents.v8.overview.nextSteps.noRunbook", alerts.length) }}</span>
    <router-link
      v-if="first?.id"
      :to="alertRoute('editAlert', orgId, first.id, first.folder_id)"
      class="text-accent hover:underline"
      data-test="incident-runbooks-add"
      >{{ t("alerts.incidents.v8.overview.nextSteps.addTo", { alert: first.name }) }}</router-link
    >
  </p>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import RcaFoldRow from "@/components/alerts/rca/RcaFoldRow.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IncidentAlertDefinition } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { alertRoute } from "./alertDefinitions";
import IncidentRunbookRow from "./IncidentRunbookRow.vue";
import { incidentRunbooks } from "./incidentRunbooks";

const props = defineProps<{ orgId: string; alerts: IncidentAlertDefinition[] }>();

const { t } = useI18nTyped();

const runbooks = computed(() => incidentRunbooks(props.alerts));
const open = ref(false);
const first = computed(() => props.alerts.find((alert) => !!alert.id));
</script>
