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
// Long enough to see a monthly schedule's spread.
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
  "@weekly": "0 0 0 * * SUN",
  "@daily": "0 0 0 * * *",
  "@hourly": "0 0 * * * *",
};

/** Whether a cron is written the way the server reads one: six fields and an optional year, or a shorthand such as @daily. */
export const isServerCron = (cron: string): boolean =>
  cron.trim() in CRON_SHORTHANDS || [6, 7].includes(cron.trim().split(/\s+/).length);

const YEAR_FIELD = /^(\*|\d{4}(-\d{4})?)(\/\d+)?$/;
// No weekday has this number, so the browser's parser refuses it as the server does.
const NO_WEEKDAY = "99";

/**
 * A server cron as the browser's parser reads it: the server counts weekdays from 1 = Sunday to
 * 7 = Saturday, the browser from 0, and only the server takes a year. Never save the result.
 */
export const browserCron = (cron: string): string => {
  const written = cron.trim();
  const fields = (CRON_SHORTHANDS[written] ?? written).split(/\s+/);
  if (fields.length === 7 && fields[6].split(",").every((year) => YEAR_FIELD.test(year)))
    fields.pop();
  if (fields.length !== 6) return written;
  fields[5] = fields[5]
    .split(",")
    .map((part) => {
      const [days, step] = part.split("/");
      const shifted = days.replace(/\d+/g, (day) =>
        /^[1-7]$/.test(day) ? String(Number(day) - 1) : NO_WEEKDAY,
      );
      if (step === undefined) return shifted;
      // An open step ends on Saturday; the browser's parser would run on into a second Sunday.
      return `${/^\d+$/.test(shifted) ? `${shifted}-6` : shifted}/${step}`;
    })
    .join(",");
  return fields.join(" ");
};

/** Whether a year is one a server cron's year field names; browserCron drops that field, so
 * callers generating run times filter by this to avoid inventing runs in other years. */
export const cronYearIncludes = (cron: string, year: number): boolean => {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 7) return true;
  const parts = fields[6].split(",");
  if (!parts.every((part) => YEAR_FIELD.test(part))) return true;
  return parts.some((part) => {
    const [range, stepText] = part.split("/");
    const [fromText, toText] = range.split("-");
    // The server steps from the first year a part names; a wildcard starts at 1970.
    const from = fromText === "*" ? 1970 : Number(fromText);
    const to =
      toText !== undefined
        ? Number(toText)
        : stepText !== undefined || fromText === "*"
          ? Infinity
          : from;
    const step = stepText === undefined ? 1 : Number(stepText);
    return year >= from && year <= to && (year - from) % step === 0;
  });
};

/** The shortest and longest minutes between a cron's runs; null when the cron does not parse. */
export function cronRuns(
  cron: string,
  timezone: string,
  nowMs: number,
): { shortest: number; longest: number } | null {
  if (!isServerCron(cron)) return null;
  try {
    const written = browserCron(cron);
    const { second, minute } = CronExpressionParser.parse(written).fields;
    const seconds = second.values as number[];
    const inHour = (minute.values as number[]).flatMap((m) =>
      seconds.map((s) => m * MINUTE_MS + s * 1000),
    );
    const gaps = inHour.slice(1).map((ms, i) => ms - inHour[i]);
    const hourSpan = inHour[inHour.length - 1] - inHour[0];
    // Every hour repeats the same runs, so only each hour's first run is walked.
    const hourly = [seconds[0], minute.values[0], ...written.split(" ").slice(2)].join(" ");
    const at = (ms: number) => ({ currentDate: new Date(ms), tz: timezone });
    const start = CronExpressionParser.parse(hourly, at(nowMs)).prev().getTime();
    const ahead = CronExpressionParser.parse(hourly, at(start));
    for (let last = start; last - start < CRON_SAMPLE_SPAN_MS;) {
      const next = ahead.next().getTime();
      gaps.push(next - last - hourSpan);
      last = next;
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
