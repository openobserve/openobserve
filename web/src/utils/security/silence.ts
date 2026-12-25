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

// How a Security source's expected cadence and silence read on the Sources page.

import type { SilenceView } from "@/services/securitySources";
import type { I18nText, TranslateFn } from "@/types/i18n";

/** The server's bounds on an override (`MIN_GAP_MINUTES`, `MAX_GAP_MINUTES`). */
export const MIN_GAP_MINUTES = 5;
export const MAX_GAP_MINUTES = 7 * 24 * 60;
/** Watched hours before a source's cadence is learned. */
export const LEARN_HOURS = 168;
export const MIN_SETTLE_MINUTES = 5;
export const MAX_SETTLE_MINUTES = 120;

/** Minutes as the largest whole unit, the way the case-grouping spans read. */
export function durationText(t: TranslateFn, minutes: number): I18nText {
  const m = Math.max(0, Math.round(minutes));
  if (m >= 1440 && m % 1440 === 0) {
    return t("siem.detections.caseGrouping.spanShort.days", { n: m / 1440 }, m / 1440);
  }
  if (m >= 60 && m % 60 === 0) {
    return t("siem.detections.caseGrouping.spanShort.hours", { n: m / 60 }, m / 60);
  }
  if (m >= 120) {
    const h = Math.floor(m / 60);
    return t("siem.detections.caseGrouping.spanShort.hours", { n: h }, h);
  }
  return t("siem.detections.caseGrouping.spanShort.minutes", { n: m }, m);
}

/** What the source is expected to do, in one line. */
export function expectedText(t: TranslateFn, view: SilenceView): I18nText {
  const duration = durationText(t, view.expected_gap_minutes);
  if (view.mode === "override") return t("siem.sources.silence.expectedOverride", { duration });
  if (view.mode === "learned") {
    return t("siem.sources.silence.expectedLearned", {
      duration,
      busy: view.busy_hours ?? 0,
    });
  }
  return t("siem.sources.silence.expectedDefault", {
    duration,
    hours: Math.min(view.learned_hours, LEARN_HOURS),
    total: LEARN_HOURS,
  });
}

/** Minutes since the newest event, or null for a source that never sent. */
export function minutesSinceData(view: SilenceView, nowMs: number): number | null {
  if (!view.last_data_us) return null;
  return Math.max(0, Math.floor((nowMs - view.last_data_us / 1000) / 60_000));
}

/** The badge's label and tooltip, or null when the source is reporting within its cadence. */
export function silenceBadge(
  t: TranslateFn,
  view: SilenceView | undefined,
  nowMs: number,
): { label: I18nText; tooltip: I18nText } | null {
  if (!view?.silent) return null;
  const since = minutesSinceData(view, nowMs);
  const label =
    since === null
      ? t("siem.sources.silence.silent")
      : t("siem.sources.silence.silentFor", { duration: durationText(t, since) });
  const tooltip = view.outage
    ? t("siem.sources.silence.outageHint", { expected: expectedText(t, view) })
    : expectedText(t, view);
  return { label, tooltip };
}

/** A whole number of minutes the server accepts as an override. */
export function validGap(minutes: unknown): minutes is number {
  return (
    typeof minutes === "number" &&
    Number.isInteger(minutes) &&
    minutes >= MIN_GAP_MINUTES &&
    minutes <= MAX_GAP_MINUTES
  );
}

/** The request body's value: null learns, a number overrides. */
export function cadenceValue(mode: "learned" | "override", minutes: number): number | null {
  return mode === "learned" ? null : minutes;
}
