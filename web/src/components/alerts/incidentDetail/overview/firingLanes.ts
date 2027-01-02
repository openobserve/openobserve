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

import { getIntlLocale } from "@/locales";
import type { IncidentAlert } from "@/services/incidents";
import { raw, type TranslateFn } from "@/types/i18n";
import type { OverviewLanes } from "@/utils/incidents/incidentOverview";
import { incidentAge } from "@/utils/incidents/incidentUnfold";
import type { FiringLane, FiringMark } from "../types";

/** One lane per alert in the model's order, most firings first, with a mark per distinct firing. */
export function firingLanes(
  t: TranslateFn,
  triggers: readonly Pick<IncidentAlert, "alert_id" | "alert_name" | "alert_fired_at">[],
  model: OverviewLanes | null,
  now: number,
): FiringLane[] {
  // One evaluation can write several rows for the same moment; they are one firing.
  const marks = new Map<string, Map<number, FiringMark>>();
  for (const { alert_id: id, alert_name: name, alert_fired_at: at } of triggers) {
    const own = marks.get(id) ?? new Map<number, FiringMark>();
    if (!own.has(at)) own.set(at, { id: `${id}@${at}`, at, tip: raw(name) });
    marks.set(id, own);
  }
  const percent = new Intl.NumberFormat(getIntlLocale(), {
    style: "percent",
    maximumFractionDigits: 0,
  });
  const factsOf = ({ count, last }: OverviewLanes["lanes"][number]) => {
    const age = incidentAge(last, now);
    // One alert always has all of them.
    if (!model || model.lanes.length === 1) {
      return t("alerts.incidents.v8.overview.firings.lane", { count, age }, count);
    }
    const share = percent.format(count / model.total);
    return t("alerts.incidents.v8.overview.firings.laneShare", { count, share, age }, count);
  };
  return (model?.lanes ?? []).map((lane, index) => ({
    key: lane.alertId,
    label: raw(lane.name),
    sub: factsOf(lane),
    kind: "alert",
    series: index,
    marks: [...(marks.get(lane.alertId)?.values() ?? [])],
  }));
}

/** The alert a mark of these lanes belongs to. */
export const alertOfMark = (markId: string) => markId.slice(0, markId.lastIndexOf("@"));
