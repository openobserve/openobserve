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
import { autoresolveErrorStatus, type AutoResolveSaved } from "@/services/autoresolve";
import { autoresolveSavedQuietListQuery } from "@/services/autoresolve.queries";
import { savedByAlert } from "@/utils/autoresolve/alertAutoResolve";

const NONE: readonly AutoResolveSaved[] = [];

/** Every saved AutoResolve of the org, read once and grouped by the alerts it starts from. */
export function useAutoResolveSavedList() {
  const store = useStore();
  const orgId = useOrgId();

  // The gate of the incident drawer's AutoResolve section.
  const enabled = computed(
    () => config.isEnterprise == "true" && store.state.zoConfig?.autoresolve_enabled === true,
  );
  const list = useQuery(() =>
    Object.assign(autoresolveSavedQuietListQuery(orgId.value), {
      enabled: enabled.value && !!orgId.value,
    }),
  );
  // No access to AutoResolve, or a server without it: the list draws nothing of it. The wrench
  // waits for the answer, so it does not show and then leave for a person without access.
  const refused = computed(() => [403, 404].includes(autoresolveErrorStatus(list.error.value)));
  const shown = computed(() => enabled.value && !list.isPending.value && !refused.value);
  const byAlert = computed(() => savedByAlert(shown.value ? (list.data.value ?? []) : NONE));
  // Still reading, or failed for another reason than no access: what starts from an alert is unknown.
  const unsure = computed(
    () =>
      enabled.value &&
      !!orgId.value &&
      !refused.value &&
      (list.isPending.value || list.isError.value),
  );

  return {
    /** AutoResolve is on for this build and org, whatever the list answered. */
    enabled,
    refused,
    shown,
    unsure,
    /** The list was read, so a saved AutoResolve absent from it is not linked. */
    loaded: computed(() => shown.value && list.data.value !== undefined),
    /** Every saved AutoResolve of the org; none while the list draws nothing of them. */
    listed: computed(() => (shown.value ? (list.data.value ?? NONE) : NONE)),
    savedFor: (alertId: string) => byAlert.value.get(alertId) ?? NONE,
    /** Reads the list again; resolves with the new answer. */
    reload: () => list.refetch(),
  };
}
