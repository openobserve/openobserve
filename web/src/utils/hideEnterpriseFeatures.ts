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

import { ref } from "vue";

const STORAGE_KEY = "o2_hide_enterprise_features";

function readStored(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

const hidden = ref(readStored());

// Another tab flipping the switch must not leave this one stale until reload.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.storageArea !== localStorage) return;
    if (event.key === null) hidden.value = false;
    else if (event.key === STORAGE_KEY) hidden.value = event.newValue === "true";
  });
}

/** Reactive, so any computed that reads it re-evaluates when the user flips the switch. */
export function useHideEnterpriseFeatures() {
  return {
    hidden,
    setHidden(value: boolean) {
      hidden.value = value;
      try {
        if (value) localStorage.setItem(STORAGE_KEY, "true");
        else localStorage.removeItem(STORAGE_KEY);
      } catch {
        // Storage can be blocked; the choice then lasts until reload.
      }
    },
  };
}
