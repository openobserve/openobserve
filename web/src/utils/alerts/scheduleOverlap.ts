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

import CronExpressionParser from "cron-parser";
import type { I18nKey, I18nText, TranslateFn } from "@/types/i18n";
import { durationText, durationWords, everyWords } from "./alertCopy";

export type ScheduleOverlapKind = "overlap" | "equal" | "gaps";

/** How consecutive checks' look-back windows relate: shared minutes, or unread minutes between them. */
export function scheduleOverlap(
  periodMin: number,
  frequencyMin: number,
): { kind: ScheduleOverlapKind; minutes: number } {
  const diff = periodMin - frequencyMin;
  if (diff > 0) return { kind: "overlap", minutes: diff };
  if (diff < 0) return { kind: "gaps", minutes: -diff };
  return { kind: "equal", minutes: 0 };
}

/** Checks further apart than the look back leave minutes no check reads; the fix checks as often as
 * the look back, unless the org's minimum interval is longer. */
export function checkGapNote(
  periodMin: number,
  frequencyMin: number,
  floorMin: number,
  t: TranslateFn,
): { text: I18nText; fix: I18nText | null; fixMinutes: number | null } | null {
  if (!(periodMin > 0) || !(frequencyMin > 0)) return null;
  const { kind, minutes } = scheduleOverlap(periodMin, frequencyMin);
  if (kind !== "gaps") return null;
  const fixable = periodMin >= floorMin;
  return {
    text: t("alerts.form.schedule.gapNote", { minutes: durationWords(minutes, t) }, minutes),
    fix: fixable ? t("alerts.guard.checkEvery", { every: everyWords(periodMin, t) }) : null,
    fixMinutes: fixable ? periodMin : null,
  };
}

const CAPTION_KEYS = {
  overlap: "alerts.form.schedule.overlapWords",
  equal: "alerts.form.schedule.equalWords",
  gaps: "alerts.form.schedule.gapsWords",
} as const satisfies Record<ScheduleOverlapKind, I18nKey>;

const MINUTE_MS = 60_000;
// Enough runs to see a monthly schedule's spread without walking a per-second cron for long.
const CRON_SAMPLE_RUNS = 64;
const CRON_SAMPLE_SPAN_MS = 35 * 1440 * MINUTE_MS;
const RANGE_UNITS: ReadonlyArray<readonly [number, I18nKey]> = [
  [1440, "alerts.sections.timeline.rangeDays"],
  [60, "alerts.sections.timeline.rangeHours"],
  [1, "alerts.sections.timeline.rangeMinutes"],
];

/** The shorthands the server's cron parser reads, as the six fields each stands for; the browser's knows more. */
export const CRON_SHORTHANDS: Readonly<Record<string, string>> = {
  "@yearly": "0 0 0 1 1 *",
  "@monthly": "0 0 0 1 * *",
  "@weekly": "0 0 0 * * 0",
  "@daily": "0 0 0 * * *",
  "@hourly": "0 0 * * * *",
};

/** Whether a cron is written the way the server reads one: six fields, or a shorthand such as @daily. */
export const isServerCron = (cron: string): boolean =>
  cron.trim() in CRON_SHORTHANDS || cron.trim().split(/\s+/).length === 6;

/** The shortest and longest minutes between a cron's runs; null when the cron does not parse. */
export function cronRuns(
  cron: string,
  timezone: string,
  nowMs: number,
): { shortest: number; longest: number } | null {
  try {
    const back = CronExpressionParser.parse(cron, { currentDate: new Date(nowMs), tz: timezone });
    const latest = back.prev().getTime();
    const previous = back.prev().getTime();
    const ahead = CronExpressionParser.parse(cron, { currentDate: new Date(latest), tz: timezone });
    const gaps = [latest - previous];
    let at = latest;
    while (gaps.length < CRON_SAMPLE_RUNS && at - latest < CRON_SAMPLE_SPAN_MS && ahead.hasNext()) {
      const next = ahead.next().getTime();
      gaps.push(next - at);
      at = next;
    }
    const toMinutes = (ms: number) => Math.max(1, Math.round(ms / MINUTE_MS));
    return { shortest: toMinutes(Math.min(...gaps)), longest: toMinutes(Math.max(...gaps)) };
  } catch {
    return null;
  }
}

function apartWords(shortest: number, longest: number, t: TranslateFn): I18nText {
  if (shortest === longest) return durationText(shortest * 60, t);
  const unit = RANGE_UNITS.find(([size]) => shortest % size === 0 && longest % size === 0);
  if (!unit) {
    return t("alerts.sections.timeline.range", {
      from: durationText(shortest * 60, t),
      to: durationText(longest * 60, t),
    });
  }
  const [size, key] = unit;
  return t(key, { from: shortest / size, count: longest / size }, longest / size);
}

/** The number durationText shows for these minutes, so the verb agrees with it. */
function shownCount(minutes: number): number {
  const size = RANGE_UNITS.find(([unit]) => minutes % unit === 0)?.[0] ?? 1;
  return minutes / size;
}

/** How a cron schedule's checks read the data, over the spread of time between its runs. */
export function cronTimelineWords(
  shortest: number,
  longest: number,
  periodMin: number,
  t: TranslateFn,
): I18nText {
  const period = durationWords(periodMin, t);
  let reads: I18nText;
  if (shortest === longest) {
    const { kind, minutes } = scheduleOverlap(periodMin, shortest);
    reads = t(CAPTION_KEYS[kind], { period, minutes: durationWords(minutes, t) });
  } else if (longest <= periodMin) {
    reads = t("alerts.sections.timeline.cronOverlap", {
      period,
      minutes: durationText((periodMin - shortest) * 60, t),
    });
  } else {
    const unread = longest - periodMin;
    reads = t(
      shortest < periodMin
        ? "alerts.sections.timeline.cronOverlapAndGaps"
        : "alerts.sections.timeline.cronGaps",
      { period, minutes: durationText(unread * 60, t) },
      shownCount(unread),
    );
  }
  return t("alerts.sections.timeline.cronRuns", { apart: apartWords(shortest, longest, t), reads });
}
