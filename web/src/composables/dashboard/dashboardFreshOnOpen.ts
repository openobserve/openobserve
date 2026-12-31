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

import type { InjectionKey } from "vue";
import type { PanelTimeSource } from "@/utils/dashboard/panelTimeUtils";

export interface DashboardFreshOnOpen {
  /** Whether the panel's effective time range is relative; read when the panel loads, not live. */
  isRelativeRange: (panel: any) => boolean;
  /** Whether the panel's effective range is a calendar period, whose cache must come from that same period. */
  isCalendarRange?: (panel: PanelTimeSource) => boolean;
  /** Whether a panel restored from cache re-queries; read when the panel loads, not live. */
  appliesTo: (panel: any) => boolean;
  wasRefreshed: (key: string) => boolean;
  markRefreshed: (key: string) => void;
  /** Called with the panel id each time that panel finishes a complete load. */
  onLoadCompleted?: (panelId: string) => void;
  reset: () => void;
}

// Dashboard-only: RUM AppPerformance also provides "dashboardAutoRun", so that key cannot gate this.
export const DASHBOARD_FRESH_ON_OPEN: InjectionKey<DashboardFreshOnOpen> =
  Symbol("dashboardFreshOnOpen");

export const createDashboardFreshOnOpen = ({
  isAutoRunOn,
  isRelativeRange,
  isCalendarRange = () => false,
  onLoadCompleted,
}: {
  isAutoRunOn: () => boolean;
  isRelativeRange: (panel: any) => boolean;
  isCalendarRange?: (panel: PanelTimeSource) => boolean;
  onLoadCompleted?: (panelId: string) => void;
}): DashboardFreshOnOpen => {
  // Lives as long as one dashboard visit, so a revisited tab restores its fresh entry without a query.
  const refreshed = new Set<string>();
  return {
    isRelativeRange,
    isCalendarRange,
    appliesTo: (panel) => isAutoRunOn() && isRelativeRange(panel),
    wasRefreshed: (key) => refreshed.has(key),
    markRefreshed: (key) => {
      refreshed.add(key);
    },
    onLoadCompleted,
    reset: () => refreshed.clear(),
  };
};
