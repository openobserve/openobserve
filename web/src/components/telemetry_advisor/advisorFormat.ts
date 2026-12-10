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

import { uiIntlLocale } from "@/utils/formatters";

const DAY_MICROS = 86_400_000_000;

/** One group of a live Advisor search; the `other` row holds every group past the cut. */
export interface LiveGroup {
  key: string | null;
  count: number;
  errors: number;
  other: boolean;
}

/** Reads the GROUP BY rows the live endpoints send; a null key is a row without the field. */
export const toGroups = (hits: Record<string, unknown>[]): LiveGroup[] =>
  hits.map((hit) => ({
    key: hit.zo_sql_key == null ? null : String(hit.zo_sql_key),
    count: Number(hit.zo_sql_num ?? 0),
    errors: Number(hit.zo_sql_errors ?? 0),
    other: hit.other === true,
  }));

/** One point per UTC day of the window, oldest first; a day with no row is a zero, not a gap. */
export function dailySeries(
  days: { day: number; queries: number }[],
  windowDays: number,
  nowMs: number,
): { day: number; queries: number }[] {
  const byDay = new Map(days.map((d) => [d.day, d.queries]));
  const today = Math.floor((nowMs * 1000) / DAY_MICROS) * DAY_MICROS;
  return Array.from({ length: Math.max(1, windowDays) }, (_, i) => {
    const day = today - (windowDays - 1 - i) * DAY_MICROS;
    return { day, queries: byDay.get(day) ?? 0 };
  });
}

/** "Dec 10" for a UTC day in microseconds; the days are UTC, so the org zone would shift them. */
export function formatUtcDay(dayMicros: number): string {
  return new Intl.DateTimeFormat(uiIntlLocale(), {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(dayMicros / 1000));
}

/** A ratio as "12.5%", with "<0.1%" for a share too small to round to a figure. */
export function formatShare(ratio: number | null | undefined): string {
  if (ratio == null || !Number.isFinite(ratio)) return "—";
  const pct = ratio * 100;
  if (pct > 0 && pct < 0.1) return "<0.1%";
  return `${pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

/** The rows a live search counted; the "other" row carries every group past the cut. */
export const groupTotal = (groups: LiveGroup[]) => groups.reduce((sum, g) => sum + g.count, 0);
