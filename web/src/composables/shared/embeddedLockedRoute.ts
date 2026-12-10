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

import { routeGuard } from "@/utils/zincutils";

/** The locked-feature page as a child of a section with a rail, so the rail stays in view. */
export function embeddedLockedRoute(name: string) {
  return {
    path: "locked",
    name,
    component: () => import("@/components/EnterpriseFeatureLocked.vue"),
    meta: { titleKey: "enterpriseFeature.lockedTitle" },
    beforeEnter(to: any, from: any, next: any) {
      routeGuard(to, from, next);
    },
  };
}
