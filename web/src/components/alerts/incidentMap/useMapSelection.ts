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

import { computed, nextTick, ref, watch } from "vue";
import { useServicePanelRoute } from "@/plugins/traces/composables/useServicePanelRoute";
import { placedFocus, type MapIncident } from "@/utils/incidents/incidentMap";

/** Picks an incident's service on the map from outside the graph, as a click on its node would. */
export function useMapSelection(currentFocus: () => string | null) {
  const panel = useServicePanelRoute();
  const picked = ref<string | null>(null);

  // The graph names a node by its service and kind, and only the panel's own link tells the kind.
  const kinds = new Map<string, string>();
  watch(
    panel.state,
    ({ open, service, kind }) => {
      if (open) kinds.set(service, kind);
    },
    { immediate: true },
  );

  const isShown = (incident: MapIncident): boolean => {
    // A host or pod has no panel of its own, so another node's panel means the map shows that one.
    if (incident.anchors?.length)
      return !panel.state.value.open && currentFocus() === placedFocus(incident);
    return panel.state.value.open && panel.state.value.service === incident.service;
  };

  const select = async (incident: MapIncident) => {
    const focus = placedFocus(incident);
    if (!focus || isShown(incident)) return;
    // The graph keeps a panel that is open when its first focus arrives, so that one is closed first.
    if (panel.state.value.open) await panel.close();
    if (focus !== currentFocus()) {
      picked.value = focus;
      return;
    }
    // The graph opens a focus once; asked for again after its panel closed, it needs the link.
    if (incident.anchors?.length) return;
    await nextTick();
    await panel.open(focus, "", "operations", kinds.get(focus) ?? "");
  };

  const reset = () => {
    picked.value = null;
  };

  return { picked: computed(() => picked.value), isShown, select, reset };
}
