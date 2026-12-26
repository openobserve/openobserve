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

import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import type {
  CaseSla,
  QueueFilters,
  QueueView,
  SecurityTeam,
  SlaState,
} from "@/services/securityCases";

/** Built-in view ids the server serves; their names come from the locale, not the API. */
export const BUILTIN_VIEW_KEYS: Record<string, string> = {
  "builtin:my_open": "siem.queue.views.myOpen",
  "builtin:unassigned_high": "siem.queue.views.unassignedHigh",
  "builtin:breaching": "siem.queue.views.breaching",
  "builtin:my_team": "siem.queue.views.myTeam",
};

export const SLA_STATES: SlaState[] = ["breached", "due_soon", "on_track"];
/** Team filter tokens the server resolves for each caller. */
export const MY_TEAMS = "mine";
export const NO_TEAM = "none";

/** The badge colour of an SLA state: only a breach and a near breach draw the eye. */
export const SLA_VARIANT: Record<SlaState, BadgeVariant> = {
  breached: "error-soft",
  due_soon: "warning-soft",
  on_track: "default-soft",
};

/** The locale key and the minutes left (negative once overdue) a badge shows. */
export function slaBadge(sla: CaseSla, nowMs: number): { key: string; minutes: number } {
  const leftMs = sla.due_at / 1000 - nowMs;
  const minutes = Math.round(leftMs / 60_000);
  // Rounding the span to minutes must not call a case overdue before its deadline.
  const late = sla.state === "breached" || leftMs <= 0;
  const clock = sla.clock === "ack" ? "ack" : "resolve";
  return { key: `siem.queue.sla.${clock}${late ? "Overdue" : "Due"}`, minutes };
}

/** "12 min", "3 h 5 min" or "2 d 4 h" for a span of whole minutes. */
export function spanText(totalMinutes: number): string {
  const m = Math.max(Math.abs(Math.round(totalMinutes)), 1);
  if (m < 60) return `${m} min`;
  const hours = Math.floor(m / 60);
  if (hours < 24) return m % 60 ? `${hours} h ${m % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}

/** Whether the filters on screen are exactly a view's, so the picker can name it. */
export function sameFilters(a: QueueFilters, b: QueueFilters): boolean {
  const set = (v: readonly string[] | undefined) => [...(v ?? [])].sort().join(",");
  return (
    set(a.status) === set(b.status) &&
    set(a.priority) === set(b.priority) &&
    set(a.team) === set(b.team) &&
    set(a.sla) === set(b.sla) &&
    (a.assignee ?? "") === (b.assignee ?? "") &&
    (a.sort ?? "activity") === (b.sort ?? "activity")
  );
}

/** The view on screen: the one picked while its filters still hold, else the only match. */
export function activeView(
  views: QueueView[],
  filters: QueueFilters,
  pickedId?: string | null,
): QueueView | undefined {
  const matches = views.filter((v) => sameFilters(v.filters, filters));
  // Two views can share filters, and Delete acts on the one named here.
  return matches.find((v) => v.id === pickedId) ?? (matches.length === 1 ? matches[0] : undefined);
}

/** A team's name for a case row; `null` for none, and `removed` when the team is gone. */
export function teamLabel(
  teams: SecurityTeam[],
  id: string | null | undefined,
): { name: string | null; removed: boolean } {
  if (!id) return { name: null, removed: false };
  const team = teams.find((t) => t.id === id);
  return team ? { name: team.name, removed: false } : { name: null, removed: true };
}

/** Cases handed to `user` since `sinceMs`, for the arrival notice. */
export function handedToSince(
  rows: { assigned_to?: string | null; handed_off_at?: number | null }[],
  user: string,
  sinceMs: number,
): number {
  const me = user.toLowerCase();
  return rows.filter(
    (r) =>
      (r.assigned_to ?? "").toLowerCase() === me &&
      !!r.handed_off_at &&
      r.handed_off_at / 1000 > sinceMs,
  ).length;
}
