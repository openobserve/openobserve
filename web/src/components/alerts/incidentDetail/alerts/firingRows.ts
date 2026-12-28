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

import type { IncidentAlert, IncidentAlertDefinition } from "@/services/incidents";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { AUTOOBSERVE_TRIGGER_KIND } from "@/utils/incidents/findingDimensions";
import { maxOf, minOf } from "@/utils/incidents/incidentUnfold";
import type { ActivityEntry } from "../activity/activityTypes";
import { firingId } from "../activity/firingActivity";
import type { FiringLane, FiringMark, FiringSelection } from "../types";

/** Alerts drawn before "Show all". */
export const LANES_SHOWN = 5;
// The chart palette has twelve series tokens.
const SERIES_SLOTS = 12;

export interface FiringRow {
  /** Unique in the table; one evaluation can write several rows. */
  key: string;
  /** The timeline mark this row belongs to. */
  markId: string;
  /** Place of its alert among the incident's alerts, most firings first. */
  series: number;
  alert_name: string;
  alert_fired_at: number;
  trigger: IncidentAlert;
}

export const swatchSlot = (series: number) => (series % SERIES_SLOTS) + 1;

/** Every firing, newest first, with its alert's colour. */
export function firingRows(
  triggers: readonly IncidentAlert[],
  findingLabels: Record<string, string> | null | undefined,
): FiringRow[] {
  // Ranked as Overview ranks its lanes, so an alert keeps its colour on both tabs.
  const alerts = new Map<string, { name: string; times: Set<number> }>();
  for (const { alert_id: id, alert_name: name, alert_fired_at: at } of triggers) {
    const alert = alerts.get(id) ?? { name, times: new Set<number>() };
    alert.times.add(at);
    alerts.set(id, alert);
  }
  const series = new Map(
    [...alerts]
      .sort(([, a], [, b]) => b.times.size - a.times.size || a.name.localeCompare(b.name))
      .map(([id], index) => [id, index] as const),
  );
  const seen = new Map<string, number>();
  return triggers
    .map((trigger): FiringRow => {
      const markId = firingId(trigger);
      const nth = seen.get(markId) ?? 0;
      seen.set(markId, nth + 1);
      // The server sends a finding's trigger with no labels; the finding's own dimensions are its labels.
      const bare =
        trigger.alert_kind === AUTOOBSERVE_TRIGGER_KIND &&
        !Object.keys(trigger.labels ?? {}).length;
      return {
        key: `${markId}#${nth}`,
        markId,
        series: series.get(trigger.alert_id) ?? 0,
        alert_name: trigger.alert_name,
        alert_fired_at: trigger.alert_fired_at,
        trigger: bare && findingLabels ? { ...trigger, labels: findingLabels } : trigger,
      };
    })
    .sort((a, b) => b.alert_fired_at - a.alert_fired_at);
}

export type FiringColumn = "alert_name" | "alert_fired_at";
export interface FiringSort {
  column: FiringColumn;
  order: "asc" | "desc";
}

export function sortFirings(rows: readonly FiringRow[], { column, order }: FiringSort) {
  const names = new Intl.Collator(undefined, { numeric: true });
  const sign = order === "asc" ? 1 : -1;
  return [...rows].sort(
    (a, b) =>
      sign *
      (column === "alert_name"
        ? names.compare(a.alert_name, b.alert_name)
        : a.alert_fired_at - b.alert_fired_at),
  );
}

export const firingsWithin = (rows: readonly FiringRow[], range: FiringSelection | null) =>
  range ? rows.filter(({ alert_fired_at: at }) => at >= range.start && at <= range.end) : [...rows];

/** One lane per alert, most firings first. */
export function alertLanes(
  rows: readonly FiringRow[],
  words: { firing: I18nText; count: (firings: number) => I18nText },
): FiringLane[] {
  const lanes = new Map<number, { lane: FiringLane; marks: Set<string> }>();
  for (const { series, alert_name: name, markId, alert_fired_at: at, trigger } of rows) {
    let found = lanes.get(series);
    if (!found) {
      found = {
        marks: new Set(),
        lane: { key: trigger.alert_id, label: raw(name), kind: "alert", series, marks: [] },
      };
      lanes.set(series, found);
    }
    if (found.marks.has(markId)) continue;
    found.marks.add(markId);
    found.lane.marks.push({ id: markId, at, tip: words.firing });
  }
  return [...lanes]
    .sort(([a], [b]) => a - b)
    .map(([, { lane }]) => ({ ...lane, sub: words.count(lane.marks.length) }));
}

/** What people did or were sent, and the analysis runs; a lane with nothing on it is left out. */
export function activityLanes(t: TranslateFn, entries: readonly ActivityEntry[]): FiringLane[] {
  const markOf = ({ id, at, title, actor, tone }: ActivityEntry): FiringMark => ({
    id,
    at,
    tip: raw(actor ? `${title} · ${actor}` : title),
    ...(tone === "critical" ? { tone: "bad" } : tone === "ok" ? { tone: "good" } : {}),
  });
  const people = entries.filter((entry) => entry.category === "paging" || !!entry.actor);
  const runs = entries.filter((entry) => !!entry.steps);
  const lanes: FiringLane[] = [
    {
      key: "people",
      kind: "people",
      label: t("alerts.incidents.v8.alerts.people"),
      marks: people.map(markOf),
    },
    {
      key: "ai",
      kind: "ai",
      label: t("alerts.incidents.v8.alerts.aiAnalysis"),
      marks: runs.map(markOf),
    },
  ];
  return lanes.filter((lane) => lane.marks.length);
}

/** The axis: from the incident's start to its end, or now; wider when a mark lies outside. */
export function timelineWindow(
  lanes: readonly FiringLane[],
  incident: { first_alert_at: number; resolved_at?: number | null },
  now: number,
): FiringSelection {
  const times = lanes.flatMap((lane) => lane.marks.map((mark) => mark.at));
  return {
    start: minOf(times, incident.first_alert_at),
    end: maxOf(times, incident.resolved_at ?? now),
  };
}

/** Matched by id: two alerts can share a name, and a renamed alert keeps its id. */
export const ruleOf = (alerts: readonly IncidentAlertDefinition[], trigger: IncidentAlert) =>
  alerts.find((alert) => alert.id === trigger.alert_id) ?? null;
