// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { computed, onUnmounted, watch, type Ref } from "vue";
import { useStore } from "vuex";
import { contextRegistry, createIncidentsContextProvider } from "@/composables/contextProviders";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";

/** Gives the AI chat the incident on screen, for as long as the page shows it. */
export function useIncidentAiContext(
  incident: Ref<IncidentWithAlerts | null>,
  triggers: Ref<IncidentAlert[]>,
  reportText: () => string,
) {
  const store = useStore();

  const contextData = computed(() => {
    const shown = incident.value;
    if (!shown) return null;
    return {
      id: shown.id,
      title: shown.title,
      status: shown.status,
      severity: shown.severity,
      alert_count: shown.alert_count,
      first_alert_at: shown.first_alert_at,
      last_alert_at: shown.last_alert_at,
      group_values: shown.group_values,
      topology_context: shown.topology_context,
      triggers: triggers.value,
      rca_analysis: reportText(),
    };
  });

  watch(
    contextData,
    (data) => {
      if (data) {
        contextRegistry.register("incidents", createIncidentsContextProvider(data, store));
      }
      contextRegistry.setActive(data ? "incidents" : "");
    },
    { immediate: true },
  );
  onUnmounted(() => {
    contextRegistry.setActive("");
    contextRegistry.unregister("incidents");
  });
}
