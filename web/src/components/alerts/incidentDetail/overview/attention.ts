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

import type { TeamReachability } from "@/ts/interfaces/oncall";
import type { IncidentOnCallView } from "../composables/useIncidentOnCall";
import { alertsWithoutDestination, type OverviewAlert } from "./alertDefinitions";

/** What went wrong with paging; null when a page got through or nothing is known. */
export type PagingGap = "teamEmpty" | "teamUnreachable" | "unanswered" | "notPaged";

export interface Attention {
  /** On-call and the alerts both reach nobody. */
  nobody: boolean;
  paging: PagingGap | null;
  teamId: string | null;
  noDestination: OverviewAlert[];
}

export interface AttentionInput {
  resolved: boolean;
  onCall: Pick<IncidentOnCallView, "status" | "response">;
  /** The paged team's reachability; undefined until it is known. */
  reach: Pick<TeamReachability, "total" | "reachable"> | null | undefined;
  firedAlertIds: readonly string[];
  alerts: readonly OverviewAlert[];
}

type Paging = PagingGap | "reached" | "unknown";

function pagingOf({ onCall, reach }: AttentionInput): Paging {
  if (onCall.status !== "ready") return "unknown";
  const page = onCall.response;
  if (!page) return "notPaged";
  if (page.acked_by) return "reached";
  if (page.team_id && !reach) return "unknown";
  if (reach && !reach.total) return "teamEmpty";
  if (reach && !reach.reachable) return "teamUnreachable";
  return page.exhausted_at ? "unanswered" : "reached";
}

/** What needs attention about who hears of this incident, only as far as it is known to be true. */
export function attentionOf(input: AttentionInput): Attention | null {
  if (input.resolved || input.onCall.status === "loading") return null;
  const paging = pagingOf(input);
  const noDestination = alertsWithoutDestination(input.firedAlertIds, input.alerts);
  const teamId = input.onCall.response?.team_id ?? null;
  switch (paging) {
    case "teamEmpty":
    case "teamUnreachable":
      return { nobody: noDestination.length > 0, paging, teamId, noDestination };
    case "unanswered":
      return { nobody: false, paging, teamId, noDestination };
    case "notPaged":
      return noDestination.length ? { nobody: true, paging, teamId, noDestination } : null;
    case "unknown":
      // A page whose team could not be checked may have reached somebody.
      return noDestination.length && !input.onCall.response
        ? { nobody: false, paging: null, teamId, noDestination }
        : null;
    default:
      return null;
  }
}
