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

import { computed, ref, watch, type Ref } from "vue";
import useBreakpoint from "@/composables/useBreakpoint";
import type { IncidentWithAlerts } from "@/services/incidents";

const STORAGE_KEY = "o2-incident-thread-closed";

// Private windows and full storage throw; the choice then lasts until the page closes.
const readClosed = (): boolean => {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
};
const writeClosed = (closed: boolean): void => {
  try {
    window.localStorage.setItem(STORAGE_KEY, String(closed));
  } catch {
    return;
  }
};

/**
 * Whether the investigation thread shows beside the tabs. Wide pages open it once there is a run
 * and remember a closed one; on narrow pages it is a drawer that only opens when asked for.
 */
export function useIncidentThreadOpen(incident: Ref<IncidentWithAlerts | null>) {
  const { lgUp: wide } = useBreakpoint();
  const closed = ref(readClosed());
  /** The reader's choice on this page and width; null until they make one. */
  const choice = ref<boolean | null>(null);

  // An incident opened by a case shows the case's thread, which only its links reveal here.
  const hasThread = computed(
    () => !!incident.value && (!!incident.value.rca || !!incident.value.linked_ids?.length),
  );

  watch([wide, () => incident.value?.id], () => (choice.value = null));

  return computed<boolean>({
    get: () => choice.value ?? (wide.value && hasThread.value && !closed.value),
    set: (open) => {
      choice.value = open;
      if (!wide.value) return;
      closed.value = !open;
      writeClosed(!open);
    },
  });
}
