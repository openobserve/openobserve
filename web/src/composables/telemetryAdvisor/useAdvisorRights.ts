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

import { computed } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useOrgId } from "@/composables/query";
import { advisorConfigQuery } from "@/services/telemetry_advisor.queries";

/** `can_run` is the POST grant, which Ignore and Analyse need as much as Run now does. */
export function useAdvisorRights() {
  const orgId = useOrgId();
  const configQuery = useQuery(() =>
    Object.assign(advisorConfigQuery(orgId.value), { enabled: !!orgId.value }),
  );
  return {
    config: computed(() => configQuery.data.value ?? null),
    canEdit: computed(() => configQuery.data.value?.can_edit !== false),
    canPost: computed(() => configQuery.data.value?.can_run !== false),
  };
}
