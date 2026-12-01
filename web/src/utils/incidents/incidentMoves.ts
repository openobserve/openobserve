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

import type { Incident, IncidentLink } from "@/services/incidents";

export type MoveIncident = Pick<
  Incident,
  | "id"
  | "title"
  | "number"
  | "first_alert_at"
  | "severity"
  | "phase"
  | "archived_at"
  | "security_case"
  | "owner_team_id"
> & { owner_team_name?: string };

type MoveState = Pick<Incident, "phase" | "archived_at" | "security_case">;

export function canMoveIncident(incident?: MoveState): boolean {
  return (
    !!incident &&
    !incident.security_case &&
    incident.archived_at == null &&
    (incident.phase === "open" || incident.phase === "mitigated")
  );
}

export function canUnmergeIncident(source?: MoveState, target?: MoveState): boolean {
  return (
    source?.phase === "merged_away" &&
    source.archived_at == null &&
    !source.security_case &&
    canMoveIncident(target)
  );
}

export function confirmedMergeLinks(links: readonly IncidentLink[] | undefined) {
  return (links ?? []).filter(
    (link) => link.kind === "merged_into" && link.state === "confirmed" && !!link.merge_record,
  );
}

export function canSplitAlertSelection(selected: readonly string[], all: readonly string[]) {
  return (
    selected.length > 0 && selected.length < all.length && selected.every((id) => all.includes(id))
  );
}
