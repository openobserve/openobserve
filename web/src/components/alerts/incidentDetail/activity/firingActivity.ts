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

import type { IncidentAlert } from "@/services/incidents";
import type { I18nText } from "@/types/i18n";
import type { ActivityEntry } from "./activityTypes";

/** One evaluation of an alert that fired; `rows` is how many trigger rows it wrote. */
export interface Firing {
  id: string;
  trigger: IncidentAlert;
  rows: number;
}

export const firingId = (row: Pick<IncidentAlert, "alert_id" | "alert_fired_at">) =>
  `${row.alert_id}@${row.alert_fired_at}`;

/** Distinct firings, oldest first. */
export function firingsOf(triggers: readonly IncidentAlert[]): Firing[] {
  const byId = new Map<string, Firing>();
  for (const trigger of triggers) {
    const id = firingId(trigger);
    const known = byId.get(id);
    if (known) known.rows += 1;
    else byId.set(id, { id, trigger, rows: 1 });
  }
  return [...byId.values()].sort((a, b) => a.trigger.alert_fired_at - b.trigger.alert_fired_at);
}

const labelsOf = ({ trigger, rows }: Firing): [string, string][] | undefined => {
  // Rows of one evaluation differ in their labels, so none of them speaks for the firing.
  const labels = rows === 1 ? Object.entries(trigger.labels ?? {}) : [];
  return labels.length ? labels.sort(([a], [b]) => a.localeCompare(b)) : undefined;
};

/** One entry per firing; an alert's first one says that the alert joined the incident. */
export function firingEntries(
  firings: readonly Firing[],
  title: I18nText,
  openedBy: Firing | null,
): ActivityEntry[] {
  const joined = new Set(openedBy ? [openedBy.trigger.alert_id] : []);
  const entries: ActivityEntry[] = [];
  for (const firing of firings) {
    if (firing === openedBy) continue;
    const { alert_id: alertId, alert_name: name, alert_fired_at: at } = firing.trigger;
    const first = !joined.has(alertId);
    joined.add(alertId);
    entries.push({
      id: `firing-${firing.id}`,
      at,
      category: "firings",
      look: "firing",
      tone: "warning",
      icon: "notifications",
      title,
      sentence: {
        key: first
          ? "alerts.incidents.v8.activity.joined"
          : "alerts.incidents.v8.activity.firedAgain",
        parts: { alert: { kind: "alert", value: name } },
      },
      labels: first ? labelsOf(firing) : undefined,
    });
  }
  return entries;
}
