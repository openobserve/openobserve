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
import type { I18nKey } from "@/types/i18n";
import { thresholdSide } from "./alertCopy";
import { browserCron, cronYearFilter } from "./scheduleOverlap";

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60_000;
// A sub-minute cron would replay tens of thousands of checks; the check declines it.
const MAX_CHECKS = 24 * 60;
/** The server sends a real-time alert at most once per this long, whatever its own wait is. */
export const REALTIME_MIN_WAIT_SECONDS = 30;
/** Real-time events are read in buckets this long, so an hour bar holds its own hour's events. */
export const REALTIME_BUCKET_MINUTES = 5;
/** Alerting on more than this share of a day's checks reads as noise. */
const NOISY_SHARE = 0.25;

// Which way the threshold should move depends on the comparison; exactly / not exactly have no direction.
// A noisy alert is offered Must last first: the threshold is often a target the user was given.
// A lowest (or highest) value over the look back already ignores short spikes, so Must last is no fix there.
const HINT_KEYS: Record<
  "above" | "below" | "none",
  { never: I18nKey; noisy: I18nKey; sustained: I18nKey }
> = {
  above: {
    never: "alerts.sections.backtest.never",
    noisy: "alerts.sections.backtest.noisyMustLast",
    sustained: "alerts.sections.backtest.noisySustained",
  },
  below: {
    never: "alerts.sections.backtest.neverRaise",
    noisy: "alerts.sections.backtest.noisyMustLastLower",
    sustained: "alerts.sections.backtest.noisySustainedLower",
  },
  none: {
    never: "alerts.sections.backtest.neverCheck",
    noisy: "alerts.sections.backtest.noisyCheck",
    sustained: "alerts.sections.backtest.noisyCheck",
  },
};

export interface BacktestOptions {
  startMs: number;
  hours: number;
  /** Window length in minutes. */
  period: number;
  /** Minutes between checks; ignored when `checkTimesMs` is given. */
  frequency: number;
  /** Minutes after a notification in which further fires stay quiet. */
  silence: number;
  /** Cron check times, oldest first. */
  checkTimesMs?: number[];
  operator: string;
  threshold: number;
  /** The Warning limit; a count past it alone fires too. */
  warning?: number | null;
  /** False when a warning fires without notifying. */
  notifyOnWarning?: boolean;
  /** Where the answer starts when the server cut the range; a check that reads before it is left out. */
  readFromMs?: number;
  /** Minutes the condition must hold before it fires. */
  mustLast?: number;
  /** Seconds the alert stays firing after the condition clears; a wait outlives a clear shorter than this. */
  keepFiringFor?: number;
}

export interface BacktestResult {
  fired: number;
  total: number;
  /** Matching events in the day's rows. */
  events: number;
}

/** Matching events in one stretch of time, for counting what a real-time wait lets through. */
export interface EventWindow {
  startMs: number;
  events: number;
  minutes: number;
}

export interface BacktestReplay extends BacktestResult {
  alerts: number;
  singleCheckSpikes: number;
  refires: number;
  /** Matching checks held back by Must last. */
  pending: number;
  lastAlertMs: number | null;
}

/** One replayed check: when it ran, the count its window held, and whether the alert fired in it. */
export interface ReplayCheck {
  atMs: number;
  value: number;
  fired: boolean;
}

const COMPARE: Record<string, (value: number, limit: number) => boolean> = {
  ">=": (value, limit) => value >= limit,
  ">": (value, limit) => value > limit,
  "<=": (value, limit) => value <= limit,
  "<": (value, limit) => value < limit,
  "=": (value, limit) => value === limit,
  "==": (value, limit) => value === limit,
  "!=": (value, limit) => value !== limit,
};

/** Whether a value is past a limit, as the server compares them. */
export const crossesLimit = (operator: string, value: number, limit: number): boolean =>
  (COMPARE[operator] ?? COMPARE[">="])(value, limit);

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
const wholeMinutes = (value: number) => Math.max(1, Math.floor(Number(value)) || 1);

/** The replay counts events against a count threshold, so only a builder count on a timer or real time has a day to show. */
export function replaysDay(
  form: {
    stream_name?: string;
    is_real_time?: string | boolean;
    query_condition?: { type?: string };
  },
  aggregated: boolean,
): boolean {
  return (
    !!form.stream_name &&
    !["anomaly", "composite"].includes(String(form.is_real_time)) &&
    (form.query_condition?.type || "custom") === "custom" &&
    !aggregated
  );
}

/** The largest bucket that every check window starts and ends on; cron times only line up per minute. */
export function backtestBucketMinutes(
  options: Pick<BacktestOptions, "period" | "frequency" | "checkTimesMs">,
): number {
  if (options.checkTimesMs) return 1;
  return gcd(wholeMinutes(options.period), wholeMinutes(options.frequency));
}

/** The builder's count-per-bucket SQL re-bucketed to `bucketMinutes`, or null for any other query shape. */
export function windowedCountSql(query: string, bucketMinutes: number): string | null {
  const minutes = Math.floor(Number(bucketMinutes));
  if (!query || !(minutes > 0)) return null;
  const histogram = /histogram\(\s*([A-Za-z_][\w]*)\s*\)/;
  if (!histogram.test(query) || !/COUNT\(\*\)\s+as\s+zo_sql_val/i.test(query)) return null;
  return query.replace(histogram, `histogram($1, '${minutes} minute')`);
}

/** When a cron schedule would have run between the two times in its timezone, or null if it cannot be replayed. */
export function cronCheckTimes(
  cron: string,
  timezone: string | undefined,
  startMs: number,
  endMs: number,
): number[] | null {
  try {
    const interval = CronExpressionParser.parse(browserCron(cron), {
      currentDate: new Date(startMs),
      endDate: new Date(endMs),
      tz: timezone || "UTC",
    });
    const inYear = cronYearFilter(cron);
    const times: number[] = [];
    let walked = 0;
    while (interval.hasNext()) {
      const at = interval.next();
      // Every walked time counts, so a sub-minute cron is declined early whatever its year.
      if (++walked > MAX_CHECKS) return null;
      // The browser's parser never saw the year, which the server reads in the schedule's timezone.
      if (inYear(at.getFullYear())) times.push(at.getTime());
    }
    return times;
  } catch {
    return null;
  }
}

// A histogram key is either microseconds or an ISO time the server writes in UTC without a zone.
export const keyToMs = (key: unknown): number | null => {
  if (typeof key === "number") return key > 1e14 ? key / 1000 : key;
  if (typeof key !== "string" || !key) return null;
  const parsed = Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(key) ? key : `${key}Z`);
  return Number.isNaN(parsed) ? null : parsed;
};

// Checks sit on multiples of the frequency, as an aligned schedule would run them.
const frequencyCheckTimes = (startMs: number, endMs: number, frequency: number) => {
  const stepMs = wholeMinutes(frequency) * MINUTE_MS;
  const times: number[] = [];
  for (let at = Math.floor(endMs / stepMs) * stepMs; at > startMs; at -= stepMs) times.push(at);
  return times.reverse();
};

/** Replays each check of the past day over its own look-back window, with Must last and the wait after each alert. */
export function backtestWindows(
  rows: Record<string, unknown>[],
  options: BacktestOptions,
): BacktestReplay & { checks: ReplayCheck[] } {
  const endMs = options.startMs + options.hours * HOUR_MS;
  const readFromMs = (options.readFromMs ?? -Infinity) + wholeMinutes(options.period) * MINUTE_MS;
  const checks = (
    options.checkTimesMs ?? frequencyCheckTimes(options.startMs, endMs, options.frequency)
  ).filter((atMs) => atMs >= readFromMs);
  const bucketMs = backtestBucketMinutes(options) * MINUTE_MS;
  const counts = new Map<number, number>();
  let events = 0;
  for (const row of rows) {
    const at = keyToMs(row.zo_sql_key);
    if (at === null) continue;
    const bucket = Math.floor(at / bucketMs);
    const value = Number(row.zo_sql_val ?? 0);
    events += value;
    counts.set(bucket, (counts.get(bucket) ?? 0) + value);
  }
  const periodBuckets = Math.round((wholeMinutes(options.period) * MINUTE_MS) / bucketMs);
  // Windows with no events never come back as rows, yet a "fewer than" limit fires on them.
  const replayed = checks.map((atMs) => {
    const last = Math.floor(atMs / bucketMs) - 1;
    let value = 0;
    for (let b = last - periodBuckets + 1; b <= last; b++) value += counts.get(b) ?? 0;
    return { atMs, value };
  });
  const { firing, ...replay } = replayChecks(replayed, options);
  return { ...replay, events, checks: replayed.map((c, i) => ({ ...c, fired: firing[i] })) };
}

/** A real-time alert's day: it has no checks, so only the events and their hours count. */
export function realtimeDay(
  rows: Record<string, unknown>[],
  options: Pick<BacktestOptions, "startMs" | "hours">,
): Pick<BacktestResult, "events"> & {
  windows: EventWindow[];
  /** Matching events per hour, oldest first. */
  perHour: number[];
} {
  const perHour = Array.from({ length: options.hours }, () => 0);
  const windows: EventWindow[] = [];
  let events = 0;
  for (const row of rows) {
    const at = keyToMs(row.zo_sql_key);
    const value = Number(row.zo_sql_val ?? 0);
    if (at === null || !(value > 0)) continue;
    events += value;
    windows.push({ startMs: at, events: value, minutes: REALTIME_BUCKET_MINUTES });
    const hour = Math.min(
      options.hours - 1,
      Math.max(0, Math.floor((at - options.startMs) / HOUR_MS)),
    );
    perHour[hour] += value;
  }
  windows.sort((a, b) => a.startMs - b.startMs);
  return { events, windows, perHour };
}

/** The most notifications a real-time alert sends over windows in time order, and when the last one goes out. */
export function realtimeNotifications(
  windows: EventWindow[],
  waitMinutes: number,
): { count: number; lastMs: number | null } {
  const waitMs = Math.max(waitMinutes * MINUTE_MS, REALTIME_MIN_WAIT_SECONDS * 1000);
  let count = 0;
  let lastMs: number | null = null;
  for (const w of windows) {
    const from: number = lastMs === null ? w.startMs : Math.max(w.startMs, lastMs + waitMs);
    const sent = Math.min(w.events, Math.ceil((w.startMs + w.minutes * MINUTE_MS - from) / waitMs));
    if (sent <= 0) continue;
    count += sent;
    lastMs = from + (sent - 1) * waitMs;
  }
  return { count, lastMs };
}

// Two significant figures: the count stands in for a typical day, not this exact one.
const aboutCount = (count: number) => {
  if (count < 1000) return count;
  const step = 10 ** (Math.floor(Math.log10(count)) - 1);
  return Math.round(count / step) * step;
};

/** A real-time day's volume: its matching events and the most notifications its wait lets through. */
export function dailyVolume(
  day: { events: number; windows: EventWindow[] },
  silenceMinutes = 0,
): { count: number; noisy: boolean; notifications: number } | null {
  const count = day.events;
  if (count === 0) return null;
  const notifications = realtimeNotifications(day.windows, silenceMinutes).count;
  // More than one a minute, the bar the read-back uses for a noisy real-time alert.
  return {
    count: aboutCount(count),
    noisy: count > MAX_CHECKS,
    notifications: aboutCount(notifications),
  };
}

// Follows the scheduler's order: the wait, then Must last, then the notification.
function replayChecks(
  checks: { atMs: number; value: number }[],
  options: BacktestOptions,
): Omit<BacktestReplay, "events"> & { firing: boolean[] } {
  const minutesToMs = (minutes: unknown) => Math.max(0, Number(minutes) || 0) * MINUTE_MS;
  const silenceMs = minutesToMs(options.silence);
  const mustLastMs = minutesToMs(options.mustLast);
  const keepFiringMs = Math.max(0, Number(options.keepFiringFor) || 0) * 1000;
  const warning = options.warning ?? null;
  const levelOf = (value: number) => {
    if (crossesLimit(options.operator, value, options.threshold)) return 2;
    return warning !== null && crossesLimit(options.operator, value, warning) ? 1 : 0;
  };
  let active = false;
  let matchedSinceMs: number | null = null;
  let notifiedLevel = 0;
  let quietUntilMs = -Infinity;
  let clearSinceMs: number | null = null;
  let pending = 0;
  const alertTimes: number[] = [];
  const firing = checks.map(({ atMs, value }) => {
    const level = levelOf(value);
    const quiet = atMs < quietUntilMs;
    // Without a Warning limit the server does not check again until the wait ends.
    if (quiet && warning === null) return level > 0;
    if (level === 0) {
      active = false;
      matchedSinceMs = null;
      clearSinceMs ??= atMs;
      if (warning !== null && atMs - clearSinceMs >= keepFiringMs) {
        notifiedLevel = 0;
        quietUntilMs = -Infinity;
      }
      return false;
    }
    clearSinceMs = null;
    const notifies =
      (level === 2 || options.notifyOnWarning !== false) && (!quiet || level > notifiedLevel);
    // The server skips Must last when the window held no events at all.
    if (notifies && !active && mustLastMs > 0 && value > 0) {
      matchedSinceMs ??= atMs;
      if (atMs - matchedSinceMs < mustLastMs) {
        pending += 1;
        return false;
      }
    }
    active = true;
    matchedSinceMs = null;
    if (notifies) {
      alertTimes.push(atMs);
      notifiedLevel = level;
      quietUntilMs = atMs + silenceMs;
    }
    return true;
  });
  const alerted = new Set(alertTimes);
  let singleCheckSpikes = 0;
  let refires = 0;
  firing.forEach((fires, i) => {
    if (!fires) return;
    if (i + 2 < firing.length && !firing[i + 1] && firing[i + 2]) refires += 1;
    if (alerted.has(checks[i].atMs) && !firing[i - 1] && i + 1 < firing.length && !firing[i + 1])
      singleCheckSpikes += 1;
  });
  return {
    firing,
    fired: firing.filter(Boolean).length,
    total: checks.length,
    alerts: alertTimes.length,
    pending,
    singleCheckSpikes,
    refires,
    lastAlertMs: alertTimes.at(-1) ?? null,
  };
}

/** What a day without a single matching event says: the filters or the stream had nothing. */
export const emptyDayHintKey = (filtered: boolean): I18nKey =>
  filtered ? "alerts.guard.matchedNothing" : "alerts.discovery.noData24h";

/** The advice under a day's replay: matched nothing, never alerted, or alerted often enough to be ignored. */
export function backtestHintKey(
  alerts: number,
  total: number,
  operator: string,
  day: {
    events?: number;
    filtered?: boolean;
    pending?: number;
    compares?: boolean;
    /** The past window a comparison reads held no data. */
    baselineEmpty?: boolean;
    /** The condition is a lowest value above (or highest below), which only a whole window crosses. */
    sustained?: boolean;
  } = {},
): I18nKey | null {
  if (total === 0) return null;
  // No event to count means the threshold is not what kept it quiet (or noisy).
  if (day.events === 0) return emptyDayHintKey(day.filtered !== false);
  const direction = thresholdSide(operator) ?? "none";
  // Matches Must last held back say the threshold already caught them.
  if (alerts === 0 && (day.pending ?? 0) > 0) return "alerts.sections.backtest.heldByMustLast";
  // A comparison's threshold is its multiple, set in the comparison, not the row count.
  if (alerts === 0 && day.compares)
    return day.baselineEmpty
      ? "alerts.sections.backtest.neverNoBaseline"
      : "alerts.sections.backtest.neverCompare";
  if (alerts === 0) return HINT_KEYS[direction].never;
  if (alerts / total <= NOISY_SHARE) return null;
  // A comparison with an empty past fires on any match, which no threshold or Must last fixes.
  if (day.compares) return "alerts.sections.backtest.noisyCompare";
  return HINT_KEYS[direction][day.sustained ? "sustained" : "noisy"];
}
