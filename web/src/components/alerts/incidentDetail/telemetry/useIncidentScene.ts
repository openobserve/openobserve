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

import { computed, type Ref } from "vue";
import { useStore } from "vuex";
import type { IncidentWithAlerts } from "@/services/incidents";
import { incidentZone } from "@/utils/incidents/incidentUnfold";
import type { IncidentCorrelationView } from "../composables/useIncidentCorrelation";
import { clusterPlace } from "./clusterEvents";
import type { TimeRange } from "./logSearch";

/** Where and when the incident happened, for the telemetry around it. */
export function useIncidentScene(
  incident: Readonly<Ref<IncidentWithAlerts>>,
  correlation: Readonly<Ref<IncidentCorrelationView>>,
) {
  const store = useStore();
  const zone = computed(() => incidentZone(store.state.timezone));
  // The incident is read again while it is open; an unchanged window must not search again.
  const wholeRange = computed<TimeRange>((before) => {
    const { startTime, endTime } = correlation.value.timeRange;
    return before?.startTime === startTime && before.endTime === endTime
      ? before
      : { startTime, endTime };
  });
  const place = computed(() =>
    clusterPlace(
      { ...correlation.value.data?.matchedDimensions, ...incident.value.group_values },
      correlation.value.alertFirings,
    ),
  );
  return { zone, wholeRange, place };
}
