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
import { useStore } from "vuex";
import { useQuery } from "@tanstack/vue-query";
import config from "@/aws-exports";
import { useOrgId } from "@/composables/query/useOrgId";
import { autoresolveErrorStatus } from "@/services/autoresolve";
import { autoresolveSavedQuietListQuery } from "@/services/autoresolve.queries";

/** AutoResolve is built in and on: `autoresolve_enabled` folds in the licence and the deployment flag. */
export function useAutoResolveEnabled() {
  const store = useStore();
  return computed(
    () => config.isEnterprise == "true" && store.state.zoConfig?.autoresolve_enabled === true,
  );
}

/** Whether a list page draws AutoResolve, from one quiet read of every saved AutoResolve. */
export function useAutoResolveAccess() {
  const orgId = useOrgId();
  const enabled = useAutoResolveEnabled();
  const saved = useQuery(() =>
    Object.assign(autoresolveSavedQuietListQuery(orgId.value), {
      enabled: enabled.value && !!orgId.value,
    }),
  );
  // No access to AutoResolve, or a server without it: the page draws nothing of it. An entry
  // waits for the answer, so it does not show and then leave for a person without access.
  const refused = computed(() => [403, 404].includes(autoresolveErrorStatus(saved.error.value)));
  const shown = computed(() => enabled.value && !saved.isPending.value && !refused.value);
  return { shown, saved };
}
