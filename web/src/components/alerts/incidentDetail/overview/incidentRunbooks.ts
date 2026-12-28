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

/** The runbook one of the incident's alerts links to. */
export interface IncidentRunbook {
  alertName: string;
  url: string;
  /** The link's host and path, without its scheme and query. */
  address: string;
}

/** Each alert's runbook, one row per link; only http and https links count. */
export function incidentRunbooks(alerts: readonly IncidentAlertDefinition[]): IncidentRunbook[] {
  const byUrl = new Map<string, IncidentRunbook>();
  for (const alert of alerts) {
    const url = typeof alert.runbook_url === "string" ? alert.runbook_url.trim() : "";
    const parts = /^https?:\/\/(?:[^/?#\s@]*@)?([^/?#\s]+)([^?#\s]*)/i.exec(url);
    if (!parts || byUrl.has(url)) continue;
    const address = `${parts[1]}${parts[2].replace(/\/$/, "")}`;
    byUrl.set(url, { alertName: alert.name, url, address });
  }
  return [...byUrl.values()];
}
