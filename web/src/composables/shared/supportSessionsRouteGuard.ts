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

import store from "@/stores";
import { routeGuard } from "@/utils/zincutils";

/** Sends Settings › Support sessions to General while the server has them off; a cold load has not read /config yet, so only an explicit `false` redirects. */
export const supportSessionsRouteGuard = (to: any, from: any, next: any) => {
  if (store.state.zoConfig?.support_sessions_enabled === false) {
    next({ name: "general", query: { org_identifier: to.query?.org_identifier } });
    return;
  }
  routeGuard(to, from, next);
};
