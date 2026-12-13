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

export function useMapIncidentNav() {
  const router = useRouter();
  const store = useStore();
  const org = () => store.state.selectedOrganization?.identifier;

  const openMap = (incidentId?: string) =>
    router.push({
      name: "incidentMap",
      query: { org_identifier: org(), ...(incidentId ? { incident: incidentId } : {}) },
    });

  const openIncident = (incident: { id: string }) =>
    router.push({
      name: "incidentDetail",
      params: { id: incident.id },
      query: { org_identifier: org() },
    });

  return { openIncident, openMap };
}
