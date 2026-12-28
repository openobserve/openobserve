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

import { computed, nextTick, ref, watch, type Ref } from "vue";
import type { IncidentRow } from "./useIncidentListData";

/** Which row's analysis is open beside the list, and where focus goes when it closes. */
export function useIncidentListPanel(rows: Ref<IncidentRow[]>, root: Ref<HTMLElement | null>) {
  const openId = ref<string | null>(null);
  // A refetch or another filter can take the row away; the open analysis stays.
  const incident = ref<IncidentRow | null>(null);
  watch(rows, (current) => {
    const fresh = current.find((row) => row.id === openId.value);
    if (fresh) incident.value = fresh;
  });

  const rowIndex = computed(() => {
    const index = openId.value ? rows.value.findIndex((row) => row.id === openId.value) : -1;
    return index < 0 ? null : index;
  });

  let lastId = "";
  /** The chat icon of the row last shown, when it is still on screen. */
  const invoker = () =>
    [...(root.value?.querySelectorAll<HTMLElement>("[data-incident-panel-btn]") ?? [])].find(
      (button) => button.dataset.incidentPanelBtn === lastId,
    ) ?? null;

  const close = async () => {
    openId.value = null;
    incident.value = null;
    await nextTick();
    invoker()?.focus();
  };

  const toggle = (row: IncidentRow) => {
    if (openId.value === row.id) {
      void close();
      return;
    }
    openId.value = row.id;
    lastId = row.id;
    incident.value = row;
  };

  return { incident, rowIndex, toggle, close, invoker };
}
