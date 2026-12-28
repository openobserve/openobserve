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

import type { IncidentWithAlerts } from "@/services/incidents";
import { raw, type TranslateFn } from "@/types/i18n";
import { resolveBadgeLabel } from "@/lib/core/Badge/badgeGroups";
import { incidentCluster } from "@/utils/incidents/incidentTarget";
import { incidentTime } from "@/utils/incidents/incidentUnfold";
import { severityWord, suggestedResolveCause } from "./incidentHeader";

export interface StatusUpdateDraftInput {
  incident: IncidentWithAlerts;
  /** The viewer's time zone, named in the text because it is read elsewhere. */
  zone: string;
  link: string;
}

/** The text a status update starts from: only what the incident itself says. */
export function statusUpdateDraft(
  t: TranslateFn,
  { incident, zone, link }: StatusUpdateDraftInput,
): string {
  const word = severityWord(t, incident.severity);
  const status = resolveBadgeLabel("incidentStatus", incident.status);
  const cluster = incidentCluster(incident.group_values);
  const cause = suggestedResolveCause(incident.rca);
  const severity = word
    ? t("alerts.incidents.v8.header.draftSeverity", { severity: incident.severity, word, status })
    : raw(`${incident.severity} · ${status}`);
  return [
    incident.title || incident.id,
    cluster ? `${severity} · ${cluster}` : severity,
    t("alerts.incidents.v8.header.draftTimes", {
      opened: incidentTime(zone, incident.first_alert_at),
      last: incidentTime(zone, incident.last_alert_at),
      zone,
    }),
    incident.assigned_to
      ? t("alerts.incidents.v8.header.draftOwner", { owner: incident.assigned_to })
      : t("alerts.incidents.v8.header.draftNoOwner"),
    ...(cause ? [t("alerts.incidents.v8.header.draftCause", { cause })] : []),
    link,
  ].join("\n");
}
