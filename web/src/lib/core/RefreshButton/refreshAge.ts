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

import type { useI18nTyped } from "@/types/i18n";

type T = ReturnType<typeof useI18nTyped>["t"];

/** Whole seconds since `ts`, or Infinity when there was no load yet. */
export function ageSeconds(ts: number | null | undefined, now = Date.now()): number {
  return ts ? Math.floor((now - ts) / 1000) : Infinity;
}

export function relativeAge(t: T, sec: number) {
  if (sec < 5) return t("refreshButton.justNow");
  if (sec < 60) return t("refreshButton.secondsAgo", { sec });
  const min = Math.floor(sec / 60);
  if (min < 60) return t("refreshButton.minutesAgo", { min });
  return t("refreshButton.hoursAgo", { h: Math.floor(min / 60) });
}

// green < 30s, amber 30s–5min, red > 5min
export function stalenessDotClass(sec: number, loading = false): string {
  if (loading || sec === Infinity) return "bg-refresh-dot-idle";
  if (sec < 30) return "bg-refresh-dot-fresh";
  if (sec < 300) return "bg-refresh-dot-stale";
  return "bg-refresh-dot-critical";
}

export function stalenessTitle(t: T, sec: number) {
  if (sec === Infinity) return t("refreshButton.notYetRefreshed");
  if (sec < 30) return t("refreshButton.dataFresh");
  if (sec < 300) return t("refreshButton.dataGettingStale");
  return t("refreshButton.dataStale");
}
