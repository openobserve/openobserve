import { gt } from "@/types/i18n";
import { subtractRelativeTime } from "@/utils/date";
import { fromZonedTime, toZonedTime } from "date-fns-tz";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** Every part of a time, named on the viewer's clock with no bucket grid. */
export const FULL_TIME_FORMAT: BucketFormat = { precision: "second", clock: null, grid: null };

export const TOOLTIP_TIME_FORMAT_VALUES: readonly TooltipTimeFormat[] = [
  "date",
  "time",
  "date_time",
];

type BucketPrecision = "day" | "minute" | "second";

export type TooltipTimeFormat = "date" | "time" | "date_time";

/** The panel config, read only for its `tooltip_time_format` choice. */
export type TooltipTimeConfig = { tooltip_time_format?: unknown } | null | undefined;

/** The zone the chart is drawn in, and the bucket zone's offset from UTC; a null offset reads days on the viewer's clock. */
export type BucketClock = { viewerZone: string; bucketOffsetMs: number | null };

/** A bucket width in ms, "months" for calendar buckets of varying length, or null when unknown. */
export type BucketWidth = number | "months" | null;

/** How a chart names its times: the parts kept, the clock it reads them on, and the real-time grid its starts sit on. */
export type BucketFormat = {
  precision: BucketPrecision;
  clock: BucketClock | null;
  grid: { widthMs: number; offsetMs: number } | null;
};

// A lone start at midnight may be one hourly bucket, so a day needs a known width or two starts.
const bucketPrecision = (wallMs: number[], widthMs: BucketWidth): BucketPrecision => {
  const fixedMs = typeof widthMs === "number" ? widthMs : null;
  const fits = (unitMs: number) =>
    wallMs.length > 0 &&
    wallMs.every((ms) => ms % unitMs === 0) &&
    (!fixedMs || fixedMs % unitMs === 0);
  if (fits(DAY_MS) && (widthMs !== null || new Set(wallMs).size > 1)) return "day";
  return fits(MINUTE_MS) ? "minute" : "second";
};

// An unset or unknown choice leaves the time to the bucket's own format.
const chosenTimeFormat = (config: TooltipTimeConfig): TooltipTimeFormat | null => {
  const chosen = config?.tooltip_time_format as TooltipTimeFormat;
  return TOOLTIP_TIME_FORMAT_VALUES.includes(chosen) ? chosen : null;
};

// Bucket starts sit on the bucket zone's clock; with no bucket offset that is the viewer's.
const wallClockMs = (date: Date, clock: BucketClock | null): number =>
  clock && clock.bucketOffsetMs !== null
    ? fromZonedTime(date, clock.viewerZone).getTime() + clock.bucketOffsetMs
    : chartClockMs(date);

/**
 * Formats the given date into a string in the format "YY-MM-DD HH:MM:SS".
 *
 * @param {any} date - The date to be formatted.
 * @return {string} The formatted date string.
 */
export const formatDate = (date: any) => {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");

  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
};

/** A chart time's local fields show the viewer's clock; returns that clock as UTC ms. */
export const chartClockMs = (x: Date | number | string): number => {
  const date = new Date(x);
  return date.getTime() - date.getTimezoneOffset() * MINUTE_MS;
};

/** Whether a chart names its times by bucket: always with the automatic format, else once its config picks one. */
export const namesBucketTimes = (
  config: TooltipTimeConfig,
  autoTooltipTimeFormat: boolean,
): boolean => autoTooltipTimeFormat || chosenTimeFormat(config) !== null;

/** Picks the parts that name every bucket start (`wallMs`: each start on `clock`, as UTC ms); `startMs` is one start's real instant. */
export const bucketFormat = (
  wallMs: number[],
  widthMs: BucketWidth,
  clock: BucketClock,
  startMs: number,
): BucketFormat => ({
  precision: bucketPrecision(wallMs, widthMs),
  clock,
  grid:
    typeof widthMs === "number" && wallMs.length > 0
      ? { widthMs, offsetMs: ((startMs % widthMs) + widthMs) % widthMs }
      : null,
});

/** The one format a tooltip over several queries can use: shortened only when all agree on the parts and the day's zone. */
export const sharedBucketFormat = (formats: BucketFormat[]): BucketFormat => {
  const [first] = formats;
  const agree = (it: BucketFormat) =>
    it.precision === first.precision && it.clock?.bucketOffsetMs === first.clock?.bucketOffsetMs;
  // Queries that disagree on their starts have no shorter name that is right for all of them.
  if (!first || !formats.every(agree)) return FULL_TIME_FORMAT;
  const sameGrid = (it: BucketFormat) =>
    it.grid?.widthMs === first.grid?.widthMs && it.grid?.offsetMs === first.grid?.offsetMs;
  return formats.every(sameGrid) ? first : { ...first, grid: null };
};

/** Formats any chart time with the parts its format keeps, or the parts the panel's `tooltip_time_format` picks. */
export const formatBucketTime = (
  format: BucketFormat,
  x: Date | number | string,
  config?: TooltipTimeConfig,
): string => {
  const date = new Date(x);
  const chosen = chosenTimeFormat(config);
  if (Number.isNaN(date.getTime())) return formatDate(date);
  if (chosen === "time") return formatDate(date).slice(11);
  if (chosen === "date_time" || (!chosen && format.precision === "second")) return formatDate(date);
  // A day bucket keeps its own day, which the viewer's clock can put on the evening before.
  if (chosen === "date" && format.precision !== "day") return formatDate(date).slice(0, 10);
  if (format.precision === "minute") return formatDate(date).slice(0, 16);
  return new Date(wallClockMs(date, format.clock)).toISOString().slice(0, 10);
};

/** Names the bucket under the crosshair; a pointer that does not snap to a point is kept exact when the grid is unknown. */
export const formatBucketPointer = (
  format: BucketFormat,
  x: Date | number | string,
  snapped: boolean,
  config?: TooltipTimeConfig,
): string => {
  const date = new Date(x);
  if (snapped) return formatBucketTime(format, date, config);
  if (!format.grid || !format.clock || Number.isNaN(date.getTime()))
    return formatBucketTime(FULL_TIME_FORMAT, date, config);
  // A bar is centred on its start, and starts are evenly spaced in real time, not on a wall clock that DST shifts.
  const { widthMs, offsetMs } = format.grid;
  const { viewerZone } = format.clock;
  const instantMs = fromZonedTime(date, viewerZone).getTime();
  const nearestMs = Math.round((instantMs - offsetMs) / widthMs) * widthMs + offsetMs;
  return formatBucketTime(format, toZonedTime(nearestMs, viewerZone), config);
};

// Check if the sample is time series
export const isTimeSeries = (sample: any) => {
  const iso8601Pattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
  return sample.every((value: any) => {
    return iso8601Pattern.test(value);
  });
};

// Check if the sample is timestamp (16 digit microseconds)
/**
 * Checks if the sample is timestamp (16 digit microseconds) based on treatAsNonTimestamp object.
 * treatAsNonTimestamp: { value: true | false | null | undefined | "auto" }
 * - If treatAsNonTimestamp.value === true (not timestamp field): Return false
 * - If treatAsNonTimestamp.value === false (timestamp field): Check if all values are 16 digits, return true if they are
 * - If treatAsNonTimestamp.value === null or undefined (auto mode): Check if all values are 16 digits, return true if they are
 * - Otherwise: Return false
 */
export const isTimeStamp = (sample: any, treatAsNonTimestamp: any) => {
  const microsecondsPattern = /^\d{16}$/;

  // If treatAsNonTimestamp is true (not timestamp field), return false
  if (treatAsNonTimestamp === true) {
    return false;
  }

  // If treatAsNonTimestamp is false (timestamp field), check if all values are 16 digit numbers
  if (treatAsNonTimestamp === false) {
    return sample.every((value: any) => microsecondsPattern.test(value?.toString()));
  }
  // If treatAsNonTimestamp is null or undefined, check if all values are 16 digits
  if (treatAsNonTimestamp === null || treatAsNonTimestamp === undefined) {
    return sample.every((value: any) => microsecondsPattern.test(value?.toString()));
  }
};

export function convertOffsetToSeconds(offset: string, endISOTimestamp: number) {
  try {
    const periodValue = parseInt(offset.slice(0, -1)); // Extract the numeric part
    const period = offset.slice(-1); // Extract the last character (unit)

    if (isNaN(periodValue)) {
      return {
        seconds: 0,
        periodAsStr: "",
      };
    }

    const subtractObject: any = {};

    let periodAsStr = "";

    switch (period) {
      case "s": // Seconds
        subtractObject.seconds = periodValue;
        periodAsStr = gt("dashboard.utils.secondsAgo", { count: periodValue });
        break;
      case "m": // Minutes
        subtractObject.minutes = periodValue;
        periodAsStr = gt("dashboard.utils.minutesAgo", { count: periodValue });
        break;
      case "h": // Hours
        subtractObject.hours = periodValue;
        periodAsStr = gt("dashboard.utils.hoursAgo", { count: periodValue });
        break;
      case "d": // Days
        subtractObject.days = periodValue;
        periodAsStr = gt("dashboard.utils.daysAgo", { count: periodValue });
        break;
      case "w": // Weeks
        subtractObject.days = periodValue * 7;
        periodAsStr = gt("dashboard.utils.weeksAgo", { count: periodValue });
        break;
      case "M": // Months (approximate, using 30 days per month)
        subtractObject.months = periodValue;
        periodAsStr = gt("dashboard.utils.monthsAgo", { count: periodValue });
        break;
      default:
        return {
          seconds: 0,
          periodAsStr: "",
        };
    }

    // subtract period from endISOTimestamp
    const startTimeStamp = subtractRelativeTime(endISOTimestamp, subtractObject);

    // return difference of seconds between endISOTimestamp and startTimeStamp
    return {
      seconds: endISOTimestamp - startTimeStamp.getTime(),
      periodAsStr: periodAsStr,
    };
  } catch (error) {
    console.log(error);
    return {
      seconds: 0,
      periodAsStr: "",
    };
  }
}

// Function to convert chart timestamp (timezone-adjusted) back to UTC
export const getUTCTimestampFromZonedTimestamp = (timestampMs: number, currentTimeZone: string) => {
  if (!timestampMs) return null;

  // Use fromZonedTime to convert from currentTimeZone back to UTC
  const zonedDate = new Date(timestampMs);
  const utcDate = fromZonedTime(zonedDate, currentTimeZone);
  const utcMs = utcDate.getTime();

  return Math.trunc(utcMs * 1000); // milliseconds to microseconds
};
