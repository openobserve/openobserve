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

import { computed, type ComputedRef, type Ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useStore } from "vuex";
import { queryClient } from "@/composables/query/queryClient";
import type { NavItem } from "@/lib/core/Navbar/ONavbar.types";
import { incidentStatsQuery } from "@/services/incidents.queries";
import { useI18nTyped } from "@/types/i18n";

const INCIDENTS = "incidentList";

/** The menu links with the number of open, unowned incidents on Incidents; asked only while it can be opened. */
export function useUnownedIncidentsBadge(
  links: Ref<NavItem[]>,
  ready: Ref<boolean>,
): ComputedRef<NavItem[]> {
  const store = useStore();
  const { t } = useI18nTyped();
  const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
  const { data } = useQuery(
    () => ({
      ...incidentStatsQuery(org.value),
      enabled:
        ready.value &&
        !!org.value &&
        links.value.some((l) => l.name === INCIDENTS && !l.locked && !l.licenseLocked),
    }),
    queryClient,
  );
  return computed(() => {
    const badge = data.value?.unowned_open;
    if (!badge) return links.value;
    const badgeLabel = t("menu.unownedIncidents", { count: badge }, badge);
    return links.value.map((l) =>
      l.name === INCIDENTS && !l.locked && !l.licenseLocked ? { ...l, badge, badgeLabel } : l,
    );
  });
}
