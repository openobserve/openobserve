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

import { reactive } from "vue";

// A 403 on create holds for the rest of the page session, so Share stops offering what fails.
const deniedOrgs = reactive(new Set<string>());

/** True once the server refused this org's share create; the control then shows the G3 state. */
export function isShareDenied(org: string): boolean {
  return deniedOrgs.has(org);
}

/** Records a 403 on create from any surface. */
export function denyShare(org: string): void {
  deniedOrgs.add(org);
}

export function resetShareDenials(): void {
  deniedOrgs.clear();
}
