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

import { MAP_WINDOW_US } from "@/utils/incidents/incidentMap";

/** From the first firing until it was resolved, or until now, and never too short to hold calls. */
export function wholeIncidentWindow(
  incident: { status: string; first_alert_at: number; resolved_at?: number },
  nowUs: number,
): { startTime: number; endTime: number } {
  const { status, first_alert_at, resolved_at } = incident;
  const ended = status === "resolved" ? (resolved_at ?? first_alert_at) : nowUs;
  return { startTime: first_alert_at, endTime: Math.max(ended, first_alert_at + MAP_WINDOW_US) };
}
