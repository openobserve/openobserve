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

// Validation schema for AnomalyDetectionConfig.vue (the "Detection Config" step
// of the anomaly-detection wizard inside AddAlert).
//
// Mode-conditional rules live in the `superRefine` keyed on `query_mode`:
// - custom_sql mode: `custom_sql` required + the timestamp-column alias ban.
// - filters mode: `detection_function` required, and `detection_function_field`
//   required when the function is not `count`.
//
// Base rules (both modes — these controls render in BOTH query modes):
// - histogram/schedule/detection-window interval values ≥ 1.
// - `training_window_days` ≥ 1.
// - `retrain_interval_days` / units / filter rows carry NO value rules.
//
// Number inputs come out of OFormInput as STRINGS → `z.coerce.number()`; the
// component's write-back to props.config re-coerces so the parent payload keeps
// number types.

import { z } from "zod";

/** One row of the filters[] field-array. No per-field rules — incomplete rows
 * are simply skipped when the SQL is built. */
export const anomalyFilterRowSchema = z.object({
  field: z.string(),
  operator: z.string(),
  value: z.string(),
});

export type AnomalyFilterRow = z.infer<typeof anomalyFilterRowSchema>;

/** Factory for a blank filter row. */
export const makeAnomalyFilterRow = (): AnomalyFilterRow => ({
  field: "",
  operator: "=",
  value: "",
});

/** i18n translator injected by the component: `(key, namedParams?) => string`.
 *  Validation messages resolve through this against the `alerts.validation.*`
 *  (and `alerts.anomaly.sqlRequired`) locale keys. */
type Translator = (key: string, named?: Record<string, unknown>) => string;

const makeAnomalyDetectionConfigBase = (t: Translator) =>
  z.object({
    query_mode: z.enum(["filters", "custom_sql"]),
    filters: z.array(anomalyFilterRowSchema),
    // Bare-Monaco value, bridged in via form.setFieldValue. Required-ness is
    // mode-conditional → superRefine below.
    custom_sql: z.string(),
    // Required-ness is mode-conditional (filters mode only) → superRefine below.
    detection_function: z.string(),
    detection_function_field: z.string(),
    histogram_interval_value: z.coerce.number().min(1, t("alerts.validation.fieldRequired")),
    histogram_interval_unit: z.string(),
    schedule_interval_value: z.coerce.number().min(1, t("alerts.validation.fieldRequired")),
    schedule_interval_unit: z.string(),
    detection_window_value: z.coerce.number().min(1, t("alerts.validation.fieldRequired")),
    detection_window_unit: z.string(),
    training_window_days: z.coerce.number().min(1, t("alerts.validation.minimumOneDay")),
    // Type-only (fixed OSelect options).
    retrain_interval_days: z.coerce.number(),
    // Sensitivity rules are mode-conditional (superRefine): each mode judges only its own fields.
    sensitivity_mode: z.enum(["band", "budget"]),
    // Only null is Auto; a cleared manual draft must fail validation.
    band_width: z.custom<string | number | null>(
      (v) => v === null || typeof v === "string" || typeof v === "number",
    ),
    budget_count: z.coerce.number(),
    budget_period: z.enum(["day", "week"]),
  });

export type AnomalyDetectionConfigForm = z.infer<ReturnType<typeof makeAnomalyDetectionConfigBase>>;

/** True when the SQL aliases a column as the timestamp column (banned — the
 * anomaly query must alias its time column as `time_bucket`). */
export const hasTimestampAliasInSql = (sql: string, timestampColumn: string): boolean => {
  if (!sql) return false;
  const escaped = timestampColumn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\bAS\\s+["'\`]?${escaped}["'\`]?\\s*(?:,|\\s|$)`, "i").test(sql);
};

export type AnomalyIntervalUnit = "s" | "m" | "h" | "d";

const INTERVAL_UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };

/** The server's MAX_DETECTION_WINDOW_BUCKETS; the two rules must reject the same windows. */
const MAX_DETECTION_WINDOW_BUCKETS = 100_000;
/** The server's MIN_ANOMALY_SCHEDULE_SECONDS; the two rules must reject the same schedules. */
const MIN_SCHEDULE_SECONDS = 60;
/** The server's DATE_BIN_ORIGIN_SECS (2001-01-01T00:00:00Z), where histogram() buckets start counting. */
const DATE_BIN_ORIGIN_SECS = 978_307_200;

/** Seconds for one interval value + unit pair; null when either part is not a positive s/m/h/d interval. */
export const anomalyIntervalSeconds = (value: number, unit: string): number | null => {
  const mult = INTERVAL_UNIT_SECONDS[unit];
  if (!mult || !Number.isFinite(value) || value <= 0) return null;
  return value * mult;
};

/** One governing interval as stored on the server: the raw wire value plus the form state it seeded. */
export interface AnomalyStoredInterval {
  raw: string | number | null;
  value: number;
  unit: string;
  parsed: boolean;
}

/** The function a stored custom_sql row carries, as the edit fetch returned it. */
export interface AnomalyStoredSqlFunction {
  detection_function: string;
  detection_function_field?: string | null;
}

/** The value column a stored custom_sql function declares, once the query no longer names it: the server reads it as authoritative. */
export const anomalyMissingValueColumn = (
  c: { query_mode?: string; custom_sql?: string | null },
  storedSql: AnomalyStoredSqlFunction | null,
): string | null => {
  if (c.query_mode !== "custom_sql" || !storedSql) return null;
  const declared = (
    storedSql.detection_function_field ||
    /\(([^)]*)\)\s*$/.exec(storedSql.detection_function)?.[1] ||
    ""
  ).trim();
  if (!declared || declared === "*") return null;
  // Substring on purpose: a quoted or dotted alias ("p99.ms") has no word boundary to split on.
  return (c.custom_sql ?? "").includes(declared) ? null : declared;
};

/** The default custom_sql query the form seeds for a stream. */
export const buildAnomalyDefaultSql = (
  streamName: string,
  intervalValue: number | string,
  intervalUnit: string,
): string =>
  `SELECT histogram(_timestamp, '${intervalValue}${intervalUnit}') AS time_bucket, count(*) AS value\nFROM "${streamName}"\nGROUP BY time_bucket\nORDER BY time_bucket`;

/** True when the SQL is still the untouched default for some stream at this interval. */
export const isAnomalyDefaultSql = (
  sql: string,
  intervalValue: number | string,
  intervalUnit: string,
): boolean => {
  const stream = /\nFROM "([^"]*)"\n/.exec(sql)?.[1];
  return (
    stream !== undefined && sql === buildAnomalyDefaultSql(stream, intervalValue, intervalUnit)
  );
};

/** True when the SQL names the stream as a whole identifier; a heuristic, so callers only warn on it. */
export const anomalySqlReadsStream = (sql: string, streamName: string): boolean => {
  const escaped = streamName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w-])${escaped}($|[^\\w-])`).test(sql);
};

/** The stored governing triple, captured once from the edit-fetch response (D4). */
export interface AnomalyStoredIntervals {
  histogram: AnomalyStoredInterval;
  schedule: AnomalyStoredInterval;
  window: AnomalyStoredInterval;
}

export type AnomalyBandGrouping = "weekend_hour" | "global";

// The two retired groupings stay labelled: a row keeps its value until it retrains.
export const ANOMALY_BAND_GROUPING_KEYS: Record<string, string> = {
  weekend_hour: "alerts.anomaly.bandGroupingWeekendHour",
  global: "alerts.anomaly.bandGroupingGlobal",
  hour_of_week: "alerts.anomaly.bandGroupingHourOfWeek",
  hour_of_day: "alerts.anomaly.bandGroupingHourOfDay",
};

/** The trainer fetches at least this many days of history, whatever the configured window. */
export const ANOMALY_MIN_TRAINING_DAYS = 21;

/** Closed measures training needs before it fits (`O2_ANOMALY_MIN_TRAINING_DATA_POINTS` default). */
export const ANOMALY_MIN_TRAINING_MEASURES = 100;

/** Days of data before the normal level follows the hour of day. */
export const ANOMALY_HOURLY_PATTERN_DAYS = 3;

/** What training will learn from, given the stream's whole days of data (undefined while unknown). */
export type AnomalyTrainingFact =
  | { kind: "reads"; days: number }
  | { kind: "has"; days: number }
  | { kind: "flat"; days: number }
  | { kind: "waits"; measures: number; minutes: number };

export function anomalyTrainingFact(
  windowDays: number,
  streamDays: number | undefined,
  measureSeconds: number | null,
): AnomalyTrainingFact {
  const reads = Math.max(Number(windowDays) || 1, ANOMALY_MIN_TRAINING_DAYS);
  if (streamDays === undefined || streamDays >= reads) return { kind: "reads", days: reads };
  const hourly = anomalyBandGrouping(measureSeconds) === "weekend_hour";
  if (streamDays >= ANOMALY_HOURLY_PATTERN_DAYS || (streamDays >= 1 && !hourly))
    return { kind: "has", days: streamDays };
  if (streamDays >= 1) return { kind: "flat", days: streamDays };
  const minutes = (ANOMALY_MIN_TRAINING_MEASURES * (measureSeconds || 300)) / 60;
  return {
    kind: "waits",
    measures: ANOMALY_MIN_TRAINING_MEASURES,
    minutes: minutes > 60 ? Math.ceil(minutes / 60) * 60 : Math.ceil(minutes),
  };
}

/** The grouping the trainer picks (absence.rs `slot_resolution_for`): weekday/weekend × hour, unless a bucket is coarser than 1h. */
export const anomalyBandGrouping = (intervalSeconds: number | null): AnomalyBandGrouping =>
  intervalSeconds !== null && intervalSeconds > 3600 ? "global" : "weekend_hour";

/** Pre-training label key: the trainer groups by the data the stream returns, so the label names every outcome. */
export const anomalyExpectedGroupingKey = (intervalSeconds: number | null): string =>
  anomalyBandGrouping(intervalSeconds) === "global"
    ? ANOMALY_BAND_GROUPING_KEYS.global
    : "alerts.anomaly.bandGroupingWeekendHourIfData";

/** A window narrower than one schedule gap plus one bucket deterministically skips buckets (spec §4.3). */
export const lookBackWindowFloorSeconds = (
  scheduleValue: number,
  scheduleUnit: string,
  histogramValue: number,
  histogramUnit: string,
): number | null => {
  const schedule = anomalyIntervalSeconds(scheduleValue, scheduleUnit);
  const histogram = anomalyIntervalSeconds(histogramValue, histogramUnit);
  if (schedule === null || histogram === null) return null;
  return schedule + histogram;
};

/** The longest look-back the server accepts for a detection resolution; null when it does not parse. */
export const lookBackWindowCapSeconds = (
  histogramValue: number,
  histogramUnit: string,
): number | null => {
  const histogram = anomalyIntervalSeconds(histogramValue, histogramUnit);
  return histogram === null ? null : histogram * MAX_DETECTION_WINDOW_BUCKETS;
};

/** Compact human form for a seconds count, e.g. 3900 → "1h 5m". */
export const formatAnomalySeconds = (secs: number): string => {
  const units: Array<[number, AnomalyIntervalUnit]> = [
    [86400, "d"],
    [3600, "h"],
    [60, "m"],
    [1, "s"],
  ];
  const parts: string[] = [];
  let rest = Math.max(0, Math.floor(secs));
  for (const [size, label] of units) {
    const n = Math.floor(rest / size);
    if (n > 0) {
      parts.push(`${n}${label}`);
      rest -= n * size;
    }
  }
  return parts.length ? parts.join(" ") : "0s";
};

const isBlankNumber = (v: unknown): boolean => v === "" || v === null || v === undefined;

/** Balanced: the same k the trainer never goes below. */
export const ANOMALY_BALANCED_BAND_WIDTH = 3;

// Mirrors the server's band_width rule: finite and within [1, 10].
const isBandWidth = (n: number): boolean => Number.isFinite(n) && n >= 1 && n <= 10;

const sameInterval = (stored: AnomalyStoredInterval, value: unknown, unit: unknown): boolean =>
  Number(value) === stored.value && unit === stored.unit;

/**
 * Schema factory — takes a getter for the org's timestamp column
 * (store.state.zoConfig.timestamp_column) so the alias rule stays live without
 * the schema file importing the store, and one for the stored governing triple
 * so legacy rows are grandfathered by value, not by touched-flags (spec §4.5).
 */
export const createAnomalyDetectionConfigSchema = (
  t: Translator,
  getTimestampColumn: () => string = () => "_timestamp",
  getStoredIntervals: () => AnomalyStoredIntervals | null = () => null,
  getStoredSqlFunction: () => AnomalyStoredSqlFunction | null = () => null,
) =>
  makeAnomalyDetectionConfigBase(t).superRefine((value, ctx) => {
    if (value.query_mode === "custom_sql") {
      // SQL required in custom SQL mode.
      if (!value.custom_sql || !value.custom_sql.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["custom_sql"],
          message: t("alerts.anomaly.sqlRequired"),
        });
      } else if (hasTimestampAliasInSql(value.custom_sql, getTimestampColumn())) {
        // Timestamp column can't be an alias.
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["custom_sql"],
          message: t("alerts.validation.timestampAliasBanned", {
            column: getTimestampColumn(),
          }),
        });
      } else {
        // Blocked, not rewritten to count: that rewrite saves and then fails every training run.
        const missing = anomalyMissingValueColumn(value, getStoredSqlFunction());
        if (missing) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["custom_sql"],
            message: t("alerts.anomaly.valueColumnMissing", { column: missing }),
          });
        }
      }
    }

    if (value.query_mode === "filters") {
      // Required, only where the control renders (filters mode).
      if (!value.detection_function) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["detection_function"],
          message: t("alerts.validation.detectionFunctionRequired"),
        });
      } else if (value.detection_function !== "count" && !value.detection_function_field) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["detection_function_field"],
          message: t("alerts.validation.fieldRequiredPlain"),
        });
      }
    }

    if (value.sensitivity_mode === "band") {
      if (
        value.band_width !== null &&
        (String(value.band_width).trim() === "" || !isBandWidth(Number(value.band_width)))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["band_width"],
          message: t("alerts.anomaly.bandWidthRange"),
        });
      }
    } else if (!Number.isFinite(value.budget_count) || value.budget_count <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["budget_count"],
        message: t("alerts.anomaly.budgetRange"),
      });
    }

    const stored = getStoredIntervals();
    const histogramUntouched =
      stored !== null &&
      sameInterval(stored.histogram, value.histogram_interval_value, value.histogram_interval_unit);
    const scheduleUntouched =
      stored !== null &&
      sameInterval(stored.schedule, value.schedule_interval_value, value.schedule_interval_unit);
    const windowUntouched =
      stored !== null &&
      sameInterval(stored.window, value.detection_window_value, value.detection_window_unit);
    // D9 tolerance: an unparsable stored value the user has not replaced yields no floor computation.
    const scheduleReliable = stored === null || stored.schedule.parsed || !scheduleUntouched;
    const histogramReliable = stored === null || stored.histogram.parsed || !histogramUntouched;
    // Mirrors validate_interval_pair, which the server judges only when the schedule or the resolution changes.
    if (stored === null || !histogramUntouched || !scheduleUntouched) {
      const scheduleSecs = anomalyIntervalSeconds(
        value.schedule_interval_value,
        value.schedule_interval_unit,
      );
      const histogramSecs = histogramReliable
        ? anomalyIntervalSeconds(value.histogram_interval_value, value.histogram_interval_unit)
        : null;
      if (
        histogramSecs !== null &&
        Number.isInteger(histogramSecs) &&
        DATE_BIN_ORIGIN_SECS % histogramSecs !== 0
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["histogram_interval_value"],
          message: t("alerts.anomaly.histogramIntervalOrigin", {
            interval: formatAnomalySeconds(histogramSecs),
            remainder: formatAnomalySeconds(DATE_BIN_ORIGIN_SECS % histogramSecs),
          }),
        });
      }
      if (scheduleSecs !== null && scheduleSecs < MIN_SCHEDULE_SECONDS) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["schedule_interval_value"],
          message: t("alerts.anomaly.scheduleIntervalFloor", {
            min: formatAnomalySeconds(MIN_SCHEDULE_SECONDS),
          }),
        });
      } else if (
        scheduleSecs !== null &&
        histogramSecs !== null &&
        scheduleReliable &&
        Number.isInteger(scheduleSecs) &&
        Number.isInteger(histogramSecs)
      ) {
        if (scheduleSecs < histogramSecs) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["schedule_interval_value"],
            message: t("alerts.anomaly.scheduleShorterThanResolution", {
              resolution: formatAnomalySeconds(histogramSecs),
            }),
          });
        } else if (scheduleSecs % histogramSecs !== 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["schedule_interval_value"],
            message: t("alerts.anomaly.scheduleNotResolutionMultiple", {
              resolution: formatAnomalySeconds(histogramSecs),
              suggestion: formatAnomalySeconds(
                Math.ceil(scheduleSecs / histogramSecs) * histogramSecs,
              ),
            }),
          });
        }
      }
    }
    // D4 grandfathering: an untouched stored triple round-trips verbatim, so the floor judges only edits.
    const grandfathered =
      stored !== null && histogramUntouched && scheduleUntouched && windowUntouched;
    if (!grandfathered && scheduleReliable && histogramReliable) {
      const floor = lookBackWindowFloorSeconds(
        value.schedule_interval_value,
        value.schedule_interval_unit,
        value.histogram_interval_value,
        value.histogram_interval_unit,
      );
      const windowSecs = anomalyIntervalSeconds(
        value.detection_window_value,
        value.detection_window_unit,
      );
      if (floor !== null && windowSecs !== null && windowSecs < floor) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["detection_window_value"],
          message: t("alerts.anomaly.lookBackWindowFloor", { min: formatAnomalySeconds(floor) }),
        });
      }
    }
    // The schedule does not size the grid, so a schedule-only edit keeps an over-limit row editable.
    const capGrandfathered = stored !== null && histogramUntouched && windowUntouched;
    if (!capGrandfathered && histogramReliable) {
      const cap = lookBackWindowCapSeconds(
        value.histogram_interval_value,
        value.histogram_interval_unit,
      );
      const windowSecs = anomalyIntervalSeconds(
        value.detection_window_value,
        value.detection_window_unit,
      );
      if (cap !== null && windowSecs !== null && windowSecs > cap) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["detection_window_value"],
          message: t("alerts.anomaly.lookBackWindowCap", { max: formatAnomalySeconds(cap) }),
        });
      }
    }
  });

/** Badge copy keys for a config's `notice_class` (§4.8); the class is the ONLY key — never error-string prefixes. */
export const anomalyNoticeBadgeKeys = (
  noticeClass: unknown,
): { labelKey: string; tooltipKeys: string[] } | null => {
  switch (noticeClass) {
    case "window_floor":
      return {
        labelKey: "alerts.anomaly.noticeWindowFloor",
        tooltipKeys: ["alerts.anomaly.noticeWindowFloorTooltip"],
      };
    case "window_skip":
      // One class carries two server message constants (§4.8) — the tooltip names both causes.
      return {
        labelKey: "alerts.anomaly.noticeWindowSkip",
        tooltipKeys: ["alerts.anomaly.noticeSkipScored", "alerts.anomaly.noticeSkipAbsence"],
      };
    case "retrain":
      return {
        labelKey: "alerts.anomaly.noticeRetrain",
        tooltipKeys: ["alerts.anomaly.noticeRetrainTooltip"],
      };
    case "duplicate_rows":
      return {
        labelKey: "alerts.anomaly.noticeDuplicateRows",
        tooltipKeys: ["alerts.anomaly.noticeDuplicateRowsTooltip"],
      };
    default:
      return null;
  }
};

/** The stored per-day budget, or null; absent/invalid = percentile mode — the only wire contract assumed. */
export const anomalyBudgetPerDay = (cfg: Record<string, any> | null | undefined): number | null => {
  const budget = Number(cfg?.alert_budget_per_day);
  return Number.isFinite(budget) && budget > 0 ? budget : null;
};

/** Band width to show on edit: a stored override, else null (Auto) — never the trained k, which saving would pin. */
export const anomalyBandWidthPrefill = (
  cfg: Record<string, any> | null | undefined,
): number | null => {
  if (anomalyBudgetPerDay(cfg) !== null) return null;
  if (!isBlankNumber(cfg?.band_width) && Number.isFinite(Number(cfg?.band_width))) {
    return Number(cfg?.band_width);
  }
  return null;
};

/** The trained k rounded for display, or null before training. */
export const anomalyTrainedK = (cfg: Record<string, any> | null | undefined): number | null => {
  const k = isBlankNumber(cfg?.band_k) ? NaN : Number(cfg?.band_k);
  return Number.isFinite(k) ? Math.round(k * 100) / 100 : null;
};

// Query edits invalidate a learned level before the server has saved the new query.
export const anomalyModelQuery = (cfg: Record<string, any>): string =>
  JSON.stringify([
    cfg.stream_type,
    cfg.stream_name,
    cfg.query_mode,
    cfg.query_mode === "custom_sql"
      ? cfg.custom_sql
      : [cfg.detection_function, cfg.detection_function_field, cfg.filters],
    cfg.histogram_interval_value,
    cfg.histogram_interval_unit,
  ]);

/** Expected data states: the config is enabled and re-evaluated, and `last_error` holds the reason. */
export const isAnomalyDataReadinessStatus = (status: unknown): boolean =>
  status === "waiting_for_data" || status === "not_applicable";

/** The server refuses to train a disabled config, so a disabled row offers no Check now. */
export const anomalyCanCheckDataNow = (cfg: Record<string, any>): boolean =>
  cfg.enabled !== false && isAnomalyDataReadinessStatus(cfg.status);

export const anomalySensitivityModel = (cfg: Record<string, any>) => {
  const level = anomalyTrainedK(cfg);
  const invalidated =
    cfg.sensitivity_model_stale ||
    cfg.current_model_version === 0 ||
    cfg.status === "waiting" ||
    isAnomalyDataReadinessStatus(cfg.status);
  const available =
    !invalidated &&
    cfg.status === "ready" &&
    cfg.is_trained === true &&
    Number(cfg.current_model_version) > 0;
  const previous = !invalidated && level !== null;
  const state:
    | "untrained"
    | "training"
    | "failed"
    | "waitingForData"
    | "notApplicable"
    | "retraining"
    | "retrainFailed"
    | "trained"
    | "unconfirmed" = cfg.sensitivity_model_stale
    ? "untrained"
    : cfg.status === "training"
      ? previous
        ? "retraining"
        : "training"
      : cfg.status === "failed"
        ? previous
          ? "retrainFailed"
          : "failed"
        : cfg.status === "waiting_for_data"
          ? "waitingForData"
          : cfg.status === "not_applicable"
            ? "notApplicable"
            : available && level !== null
              ? "trained"
              : previous
                ? "unconfirmed"
                : "untrained";
  return { level: previous ? level : null, current: available, state };
};

export const ANOMALY_DIRECTION_KEYS: Record<string, string> = {
  both: "alerts.anomaly.directionBoth",
  above: "alerts.anomaly.directionAbove",
  below: "alerts.anomaly.directionBelow",
};

/** Window share as the server applies it: blank buckets mean 1, blank fire 100%, blank recover = fire. */
export const anomalyWindowShareEffective = (
  cfg: Record<string, any> | null | undefined,
): { buckets: number; fire: number; recover: number } => {
  const fire = isBlankNumber(cfg?.alert_window_fire_pct) ? 100 : Number(cfg?.alert_window_fire_pct);
  return {
    buckets: isBlankNumber(cfg?.alert_window_buckets) ? 1 : Number(cfg?.alert_window_buckets),
    fire,
    recover: isBlankNumber(cfg?.alert_window_recover_pct)
      ? fire
      : Number(cfg?.alert_window_recover_pct),
  };
};

/** The window share as whole counts of the last N measures: the server fires at count × 100 / N ≥ fire %. */
export const anomalyWindowCounts = (
  cfg: Record<string, any> | null | undefined,
): { buckets: number; fire: number; recover: number } => {
  const { buckets, fire, recover } = anomalyWindowShareEffective(cfg);
  // The epsilon absorbs float drift: 1 × 100 / 3 × 3 / 100 is a hair above 1.
  const count = (pct: number) => Math.ceil((pct * buckets) / 100 - 1e-9);
  return { buckets, fire: count(fire), recover: count(recover) };
};

/** The percent stored for "count of the last N", computed as the server computes its share. */
export const anomalyWindowPct = (count: number, buckets: number): number => (count * 100) / buckets;

/** Locale keys for the window-share inputs that break the server's rules; null where the value is valid. */
export const anomalyWindowShareErrors = (
  cfg: Record<string, any> | null | undefined,
): { buckets: string | null; fire: string | null; recover: string | null } => {
  const buckets = cfg?.alert_window_buckets;
  const fireRaw = cfg?.alert_window_fire_pct;
  const recoverRaw = cfg?.alert_window_recover_pct;
  const bucketsOk =
    isBlankNumber(buckets) || (Number.isInteger(Number(buckets)) && Number(buckets) >= 1);
  const fire = isBlankNumber(fireRaw) ? 100 : Number(fireRaw);
  const fireOk = Number.isFinite(fire) && fire > 0 && fire <= 100;
  const interval = anomalyIntervalSeconds(
    Number(cfg?.histogram_interval_value),
    String(cfg?.histogram_interval_unit),
  );
  // Mirrors the server rule: N > 1 buckets × resolution must fit in 24h; one looks back nowhere.
  const spanOk =
    !bucketsOk ||
    isBlankNumber(buckets) ||
    Number(buckets) <= 1 ||
    interval === null ||
    Number(buckets) * interval <= 86400;
  const recover = Number(recoverRaw);
  const recoverOk =
    isBlankNumber(recoverRaw) ||
    (Number.isFinite(recover) && recover > 0 && recover <= (fireOk ? fire : 100));
  return {
    buckets: !bucketsOk
      ? "alerts.anomaly.windowBucketsRange"
      : spanOk
        ? null
        : "alerts.anomaly.windowBucketsSpan",
    fire: fireOk ? null : "alerts.anomaly.windowFireCountRange",
    recover: recoverOk ? null : "alerts.anomaly.windowRecoverCountRange",
  };
};

/** A stored per-day budget below 1 is surfaced as alerts/week. */
export const budgetFieldsFromPerDay = (
  perDay: number | null,
): { budget_count: number; budget_period: "day" | "week" } => {
  if (perDay === null) return { budget_count: 1, budget_period: "day" };
  // Rounds only the DISPLAY decimals float noise introduces (1/7*7 = 0.9999…), never the magnitude.
  const round = (n: number) => Math.round(n * 1e6) / 1e6;
  return perDay < 1
    ? { budget_count: round(perDay * 7), budget_period: "week" }
    : { budget_count: round(perDay), budget_period: "day" };
};

/**
 * Typed defaults, projected from the parent-owned config object
 * (useAlertForm's `anomalyConfig` — passed in as props.config). The parent
 * replaces the whole config object on async edit-load; the component re-seeds
 * via form.reset(anomalyDetectionConfigDefaults(cfg)).
 */
export const anomalyDetectionConfigDefaults = (
  cfg: Record<string, any> | null | undefined,
): AnomalyDetectionConfigForm => ({
  query_mode: cfg?.query_mode === "custom_sql" ? "custom_sql" : "filters",
  filters: Array.isArray(cfg?.filters)
    ? cfg.filters.map((f: any) => ({
        field: f?.field ?? "",
        operator: f?.operator ?? "=",
        value: f?.value ?? "",
      }))
    : [],
  custom_sql: cfg?.custom_sql ?? "",
  detection_function: cfg?.detection_function ?? "count",
  detection_function_field: cfg?.detection_function_field ?? "",
  histogram_interval_value: cfg?.histogram_interval_value ?? 5,
  histogram_interval_unit: cfg?.histogram_interval_unit ?? "m",
  schedule_interval_value: cfg?.schedule_interval_value ?? 1,
  schedule_interval_unit: cfg?.schedule_interval_unit ?? "h",
  // 3h is the smallest round window meeting §4.3's recommendation (2×(1h+5m) + the absence allowance).
  detection_window_value: cfg?.detection_window_value ?? 3,
  detection_window_unit: cfg?.detection_window_unit ?? "h",
  training_window_days: cfg?.training_window_days ?? 28,
  retrain_interval_days: cfg?.retrain_interval_days ?? 7,
  sensitivity_mode: anomalyBudgetPerDay(cfg) !== null ? "budget" : "band",
  band_width: cfg?.band_width == null ? null : cfg.band_width,
  ...budgetFieldsFromPerDay(anomalyBudgetPerDay(cfg)),
});
