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
import { useSecurityAccess } from "@/composables/security/useSecurityAccess";

/** How an ordinary alert view reads runs: SIEM runs live in Security's own stream. */
export type SiemRunsMode = "plain" | "siem" | "inSecurity" | "pending";

/** A Security detection's runs need Security read; without it the view points to Security instead. */
export const siemRunsMode = (
  isSiem: boolean,
  access: { loaded: boolean; canRead: boolean },
): SiemRunsMode => {
  if (!isSiem) return "plain";
  if (!access.loaded) return "pending";
  return access.canRead ? "siem" : "inSecurity";
};

/** The mode for `isSiem`, and whether the caller can read SIEM runs at all. */
export function useSiemRuns(isSiem: () => boolean) {
  const access = useSecurityAccess();
  const mode = computed(() =>
    siemRunsMode(isSiem(), { loaded: access.loaded.value, canRead: access.canEnter.value }),
  );
  return { mode, canReadSiemRuns: access.canEnter };
}
