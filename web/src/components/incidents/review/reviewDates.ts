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

import { DateTime } from "luxon";
import type { TranslateFn } from "@/types/i18n";
import { incidentZoneLabel } from "@/utils/incidents/incidentClock";

export function formatReviewDate(at: number, timezone: string, t: TranslateFn, format = "d LLL") {
  const date = DateTime.fromMillis(at / 1_000, { zone: timezone });
  return [date.toFormat(format), incidentZoneLabel(date, t)].filter(Boolean).join(" ");
}

export function businessDaysBetween(from: number, to: number, timezone: string): number {
  if (from > to) return -businessDaysBetween(to, from, timezone);

  const start = DateTime.fromMillis(from / 1_000, { zone: timezone }).startOf("day");
  const end = DateTime.fromMillis(to / 1_000, { zone: timezone }).startOf("day");
  const days = Math.round(end.diff(start, "days").days);
  const weeks = Math.floor(days / 7);
  let weekdays = weeks * 5;
  let day = start.plus({ weeks });
  while (day < end) {
    day = day.plus({ days: 1 });
    if (day.weekday <= 5) weekdays += 1;
  }
  return weekdays;
}
