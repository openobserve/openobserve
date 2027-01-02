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

import type { IncidentAlertDefinition } from "@/services/incidents";

/** An alert as the incident holds it: the whole alert, so its destinations come along. */
export type OverviewAlert = IncidentAlertDefinition & { destinations?: string[] | null };

/** Every alert that fired, when the incident holds them all and none of them notifies anyone. */
export function alertsWithoutDestination(
  firedAlertIds: readonly string[],
  alerts: readonly OverviewAlert[],
): OverviewAlert[] {
  const fired = [...new Set(firedAlertIds)].map((id) => alerts.find((alert) => alert.id === id));
  const known = fired.filter((alert): alert is OverviewAlert => !!alert);
  // One alert without a definition here, such as an external one, may well notify somebody.
  if (known.length !== fired.length) return [];
  return known.every((alert) => Array.isArray(alert.destinations) && !alert.destinations.length)
    ? known
    : [];
}

/** The alert's own page or its form; its folder rides along, as links from the alert list do. */
export const alertRoute = (
  name: "alertDetail" | "editAlert",
  org: string,
  alertId: string,
  folder?: string,
) => ({
  name,
  params: { alert_id: alertId },
  query: { org_identifier: org, ...(folder ? { folder } : {}) },
});
