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

import { useRouter } from "vue-router";
import { useStore } from "vuex";
import config from "@/aws-exports";
import { incidentMapWindow } from "@/utils/incidents/incidentMap";

export function useMapIncidentNav() {
  const router = useRouter();
  const store = useStore();
  const org = () => store.state.selectedOrganization?.identifier;

  // The window rides along, so an old or resolved incident is inside the map it opens on.
  const openMap = (incident?: { id: string; status: string; first_alert_at: number }) => {
    const window = incident ? incidentMapWindow(incident, Date.now() * 1000) : null;
    return router.push({
      name: "incidentMap",
      query: {
        org_identifier: org(),
        ...(incident ? { incident: incident.id } : {}),
        ...(window ? { from: String(window.startTime), to: String(window.endTime) } : {}),
      },
    });
  };

  const openIncident = (incident: { id: string }) =>
    router.push({
      name: "incidentDetail",
      params: { id: incident.id },
      query: { org_identifier: org() },
    });

  const openTraceSetup = () =>
    router.push({ name: "ingestTraces", query: { org_identifier: org() } });

  // Only an enterprise build registers the map's route; a cloud build may set isCloud alone.
  const mapBuilt = config.isEnterprise == "true";

  return { openIncident, openMap, openTraceSetup, mapBuilt };
}
