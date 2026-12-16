// Copyright 2026 OpenObserve Inc.
//
// Schema pieces for QueryConfig.vue.
//
// `query_condition.conditions` is the engine V2 root group; a legacy V1 `items[]` group counts as a group too.
//
// Validation timing is owned by OForm; this file only describes WHAT is valid.
// Requiredness is enforced by the `refineConditionsTree` walker — NOT by the
// structural node schemas — so the issue paths land on the exact nested field
// the OForm* wrapper is bound to (e.g. ["tree", "conditions", 1, "conditions",
// 0, "column"] → `tree.conditions[1].conditions[0].column`).

import { isServerCron } from "@/utils/alerts/scheduleOverlap";
import { z } from "zod";

import { isUnaryOperator } from "@/utils/alerts/conditionsFormatter";
import { hasGroupBy } from "@/utils/alerts/alertSqlUtils";
import { isCountLimit } from "@/utils/alerts/alertReadBack";
import { modesWithContent } from "@/utils/alerts/alertCondition";
import { getCronIntervalDifferenceInSeconds } from "@/utils/queryUtils";
import { getIntlLocale } from "@/locales";
import {
  FORECAST_MAX_DAYS,
  FORECAST_MIN_DAYS,
  isForecastHorizonValid,
} from "@/utils/alerts/forecastAlert";

// The server refuses a changed schedule past a year; an older alert saved above it keeps saving, so the form only warns.
export const MAX_FREQUENCY_MINUTES = 365 * 24 * 60;

/** i18n translator injected by the component: `(key, namedParams?) => string`.
 *  Every user-facing validation message resolves through this against the
 *  `alerts.validation.*` locale keys. */
export type Translator = (key: string, named?: Record<string, unknown>) => string;

// ── Structural node schemas (deliberately loose) ────────────────────────────
// These describe SHAPE only. All per-field requiredness lives in
// `refineConditionsTree` so rules stay path-addressed and zero-safe; keeping
// the node schemas permissive guarantees an empty/absent tree parses clean.

/** One condition leaf (a FilterCondition row). */
export const conditionNodeSchema = z.looseObject({
  id: z.string().optional(),
  filterType: z.literal("condition").optional(),
  column: z.string().optional(),
  operator: z.string().optional(),
  // `value` may be a string, a number (0 is VALID — zero-safe), etc. Typed
  // `unknown` on purpose: requiredness is the walker's job.
  value: z.unknown().optional(),
  values: z.array(z.unknown()).optional(),
  logicalOperator: z.string().optional(),
});
export type ConditionNode = z.infer<typeof conditionNodeSchema>;

/** A group node — recursive: `conditions[]` holds leaves and/or sub-groups. */
export const conditionGroupNodeSchema = z.looseObject({
  filterType: z.literal("group").optional(),
  groupId: z.string().optional(),
  logicalOperator: z.string().optional(),
  get conditions() {
    return z.array(z.union([conditionGroupNodeSchema, conditionNodeSchema])).optional();
  },
});
export type ConditionGroupNode = z.infer<typeof conditionGroupNodeSchema>;

export function isConditionGroupNode(item: unknown): boolean {
  const node = item as Record<string, unknown> | null | undefined;
  // V2: filterType === "group" with a conditions array.
  if (node && node.filterType === "group" && Array.isArray(node.conditions)) {
    return true;
  }
  // V1 compatibility (legacy `items[]` + groupId) — recognised as a group so
  // it is never mis-validated as a condition leaf. It carries no V2
  // `conditions[]` rows, so the walker recurses into it and finds nothing.
  if (node && Array.isArray(node.items) && node.groupId) {
    return true;
  }
  return false;
}

// ── The recursive superRefine walker ────────────────────────────────────────
/**
 * Walk a conditions tree from `root` (a group node) and add one issue per
 * missing field of every condition leaf, at the EXACT nested path derived
 * from `basePath` (the path of `root` inside the form values, e.g.
 * `["query_condition", "conditions"]` — or `["tree"]` in specs).
 *
 * Per condition leaf:
 *   • `column`   — truthy-required
 *   • `operator` — truthy-required
 *   • `value`    — required but ZERO-SAFE: fails ONLY on undefined/null/""
 *     (numeric 0 PASSES — never `.min(1)` on a number). Unary operators
 *     (is_null/is_empty, ...) take no value and are exempt.
 * Message is the caller-supplied `requiredMessage` (i18n
 * `alerts.validation.fieldRequired` → "Field is required!").
 *
 * An EMPTY tree (no root / no conditions / empty array) adds NO issues —
 * alerts save with zero conditions today.
 */
export function refineConditionsTree(
  root: unknown,
  ctx: z.RefinementCtx,
  basePath: (string | number)[] = [],
  requiredMessage = "",
): void {
  if (!root || typeof root !== "object") return;
  const children = (root as { conditions?: unknown }).conditions;
  if (!Array.isArray(children)) return;

  children.forEach((item, index) => {
    const itemPath = [...basePath, "conditions", index];

    if (isConditionGroupNode(item)) {
      refineConditionsTree(item, ctx, itemPath, requiredMessage);
      return;
    }

    if (!item || typeof item !== "object") return;
    const row = item as { column?: unknown; operator?: unknown; value?: unknown };

    if (!row.column) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...itemPath, "column"],
        message: requiredMessage,
      });
    }
    if (!row.operator) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...itemPath, "operator"],
        message: requiredMessage,
      });
    }
    if (
      (row.value === undefined || row.value === null || row.value === "") &&
      !isUnaryOperator(row.operator)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...itemPath, "value"],
        message: requiredMessage,
      });
    }
  });
}

// ── Standalone tree schema ──────────────────────────────────────────────────
/**
 * A root group node validated by the walker (basePath = [] — issue paths are
 * relative to the tree root, e.g. ["conditions", 0, "column"]). Used for
 * schema-level tests and anywhere the tree is validated on its own; the
 * QueryConfig/AddAlert form schemas call `refineConditionsTree` from their own
 * superRefine with the real basePath instead.
 */
export const makeConditionsTreeSchema = (t: Translator) =>
  conditionGroupNodeSchema.superRefine((root, ctx) =>
    refineConditionsTree(root, ctx, [], t("alerts.validation.fieldRequired")),
  );
export type ConditionsTree = z.infer<typeof conditionGroupNodeSchema>;

// ════════════════════════════════════════════════════════════════════════════
//  FULL QueryConfig form schema — QueryConfig scalars, group_by[], PromQL
//  conditions, aggregation, and the AlertSettings cross-step checks.
//
//  DESIGN — a SINGLE schema with a `_meta` discriminator object. QueryConfig's
//  mode (query tab, event-based vs metrics, realtime vs scheduled, the selected
//  function, the frequency unit, whether group-by / conditions exist,
//  aggregation on/off) is NOT itself form data — those are bare mode-selectors
//  (tabs, function dropdown, …). They are BRIDGED into the form as `_meta.*` via
//  `watch → setFieldValue`, and the superRefine reads `_meta` to fire each rule
//  ONLY in its branch. This lets ONE static schema cover every mode (OForm reads
//  `:schema` once at creation — a per-mode schema swap would not re-wire the
//  validators).
//
//  ⚠️ Numbers come out of OFormInput as STRINGS. Requiredness / min checks are
//  done in the superRefine on the RAW value so we control empty-vs-0 exactly
//  (z.coerce.number() would turn "" into 0 and silently pass a required check).
//  `promql_condition.value` is ZERO-SAFE (0 is valid; only undefined/null/"" fail).
// ════════════════════════════════════════════════════════════════════════════

// ── Validation messages are i18n-driven (`alerts.validation.*` locale keys),
//    resolved via the injected `t` inside `makeQueryConfigSchema`:
//      threshold int   → alerts.validation.thresholdInteger
//      frequency ≥ 1   → alerts.validation.frequencyPositive
//      org min-freq    → alerts.validation.minimumFrequency ({minutes} = the
//                        ceil(min_auto_refresh_interval / 60) floor)
//      "value is"      → alerts.guard.thresholdRequired
//      promql operator → alerts.validation.fieldRequired
//      promql value    → alerts.guard.thresholdRequired
//      blank group-by  → alerts.validation.fieldRequired (per offending row;
//                        an EMPTY group_by is VALID)

/** The mode discriminators bridged into the form (NOT part of the alert
 *  payload — they gate the superRefine only). */
export interface QueryConfigMeta {
  tab: "custom" | "sql" | "promql";
  /** "true" | "false" | "anomaly" — string, mirrors the prop. */
  isRealTime: string;
  isEventBased: boolean;
  /** "total_events" (COUNT, no aggregation) or a measure function. */
  selectedFunction: string;
  frequencyMode: "minutes" | "hours" | "cron";
  hasConditions: boolean;
  /** The condition builder's own verdict, which also covers rules the tree walker cannot see (list sizes). */
  conditionsValid?: boolean;
  hasGroupBy: boolean;
  aggregationEnabled: boolean;
  /** Org floor for the evaluation frequency, in SECONDS — raw
   *  `store.state.zoConfig.min_auto_refresh_interval`. Drives the
   *  "Minimum frequency should be N minutes" rule below. 0/absent → rule
   *  skipped (never invent a floor). */
  minAutoRefreshInterval: number;
}

// Value thresholds open empty, so their message shows a typical one.
const THRESHOLD_EXAMPLE = "90";

/** True when the RAW input value is empty (unset). Shared by the number checks
 *  so "" / null / undefined always count as "not provided". */
const isBlank = (v: unknown): boolean => v === undefined || v === null || v === "";

/** Why a cron schedule cannot run, or null; the server enforces the org floor. */
const cronIssue = (
  t: Translator,
  tc: Record<string, unknown>,
  minIntervalSecs: number,
): string | null => {
  const cron = String(tc.cron ?? "").trim();
  if (!cron || isBlank(tc.timezone)) return t("alerts.queryConfig.cronExpressionTimezoneRequired");
  if (!isServerCron(cron)) return t("alerts.validation.cronSixFields");
  try {
    const seconds = getCronIntervalDifferenceInSeconds(cron);
    if (typeof seconds === "number" && seconds < minIntervalSecs) {
      return t("alerts.queryConfig.frequencyGreaterThanSeconds", { seconds: minIntervalSecs - 1 });
    }
  } catch {
    return t("alerts.queryConfig.invalidCronExpression");
  }
  return null;
};

/** A number field that must be present AND ≥ 1. Empty OR NaN OR < 1 → invalid.
 *  Operates on the raw (possibly string) value so 0 fails but "" is caught as
 *  "required" rather than silently coerced to 0. */
const isBelowOne = (v: unknown): boolean => {
  if (isBlank(v)) return true;
  const n = Number(v);
  return Number.isNaN(n) || n < 1;
};

// 1.1 hours is 66.00000000000001 minutes in floating point, which is a whole number to the user.
export const isWholeMinutes = (n: number) => Math.abs(n - Math.round(n)) < 1e-6;

/** Forecast mode's own fields: the PromQL is generated from them, so they are what the user fixes. */
const refineForecast = (ctx: z.RefinementCtx, forecast: any, t: Translator): void => {
  if (!forecast) return;
  const issue = (field: string, message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["_ui", "forecast", field], message });
  if (!String(forecast.U ?? "").trim()) issue("U", t("alerts.validation.fieldRequired"));
  if (isBlank(forecast.T) || !Number.isFinite(Number(forecast.T))) {
    issue("T", t("alerts.validation.fieldRequired"));
  }
  if (isBlank(forecast.H) || !isForecastHorizonValid(Number(forecast.H))) {
    issue(
      "H",
      t("alerts.forecast.horizonRange", { min: FORECAST_MIN_DAYS, max: FORECAST_MAX_DAYS }),
    );
  }
};

/**
 * The full QueryConfig form schema. `looseObject` throughout so the many bridged
 * runtime keys (aggregation.function, conditions ids, values[], etc.) pass
 * through untouched — requiredness lives entirely in the superRefine, keyed on
 * `_meta`, so an untouched form parses clean.
 */
export const makeQueryConfigSchema = (t: Translator) =>
  z
    .looseObject({
      trigger_condition: z
        .looseObject({
          operator: z.string().optional(),
          threshold: z.unknown().optional(),
          /** Optional count-family WARNING threshold (alerts_2.md Feature 1). */
          warning_threshold: z.unknown().optional(),
          frequency: z.unknown().optional(),
        })
        .optional(),
      query_condition: z
        .looseObject({
          conditions: conditionGroupNodeSchema.optional(),
          aggregation: z
            .looseObject({
              group_by: z.array(z.string()).nullable().optional(),
              function: z.string().optional(),
              /** Optional aggregate-value WARNING (shares having.operator). */
              warning_value: z.unknown().optional(),
              having: z
                .looseObject({
                  column: z.string().optional(),
                  operator: z.string().optional(),
                  value: z.unknown().optional(),
                })
                .optional(),
            })
            .nullable()
            .optional(),
          promql_condition: z
            .looseObject({
              operator: z.string().optional(),
              value: z.unknown().optional(),
            })
            .nullable()
            .optional(),
          /** Optional PromQL-value WARNING (shares promql_condition.operator). */
          promql_warning_value: z.unknown().optional(),
          promql_rule_mode: z.boolean().optional(),
          promql_multi_alert: z.boolean().optional(),
        })
        .optional(),
      /** Logs/traces group-by lives on its own field (metrics group-by lives on
       *  query_condition.aggregation.group_by). */
      logGroupBy: z.array(z.string()).optional(),
      /** DISPLAY-ONLY form state — never sent to the backend (stripped by
       *  getAlertPayload alongside `_meta`/`logGroupBy`). `checkEvery` holds the
       *  number the user actually sees in the "Check every" input: a HOURS-count
       *  in hours mode, a MINUTES-count otherwise. The stored
       *  `trigger_condition.frequency` is ALWAYS minutes — QueryConfig's
       *  onCheckEveryChange bridges display → minutes. Both frequency rules live
       *  on this path because it is the one bound to the visible input. */
      _ui: z
        .looseObject({
          checkEvery: z.unknown().optional(),
        })
        .optional(),
      _meta: z.looseObject({
        tab: z.string(),
        isRealTime: z.string(),
        isEventBased: z.boolean(),
        selectedFunction: z.string(),
        frequencyMode: z.string(),
        hasConditions: z.boolean(),
        hasGroupBy: z.boolean(),
        aggregationEnabled: z.boolean(),
        minAutoRefreshInterval: z.number().optional(),
      }),
    })
    .superRefine((val, ctx) => {
      const meta = val._meta as QueryConfigMeta;
      const scheduled = meta.isRealTime === "false";
      const isCustom = meta.tab === "custom";
      const isSql = meta.tab === "sql";
      const isPromql = meta.tab === "promql";
      const isMeasure = meta.selectedFunction !== "total_events";

      const tc = (val.trigger_condition ?? {}) as Record<string, unknown>;
      const qc = (val.query_condition ?? {}) as Record<string, any>;

      // ── Conditions tree (custom mode, realtime + scheduled) ──────────────────
      // Blocks save on partially-filled rows.
      if (isCustom && qc.conditions) {
        refineConditionsTree(
          qc.conditions,
          ctx,
          ["query_condition", "conditions"],
          t("alerts.validation.fieldRequired"),
        );
        if (meta.conditionsValid === false) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["query_condition", "conditions"],
            message: t("alerts.validation.fieldRequired"),
          });
        }
      }

      // Everything below is SCHEDULED-only (realtime alerts show filters only —
      // no threshold sentence / "Check every").
      if (!scheduled) return;

      // ── Threshold: a whole number ────────────────────────────────────────────
      // Shown+required in every scheduled branch: custom (count OR the measure
      // "having groups" — pinned to 1 by the payload when no group-by), SQL
      // ("no. of events"), PromQL ("having series"). One rule covers them all.
      if (!isCountLimit(tc.threshold)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["trigger_condition", "threshold"],
          message: t("alerts.validation.thresholdInteger"),
        });
      }

      // ── Frequency ≥ 1 ────────────────────────────────────────────────────────
      // Only when NOT in cron mode (cron has its own rule below, on `trigger_condition.cron`).
      // Keyed on the DISPLAY value (`_ui.checkEvery`) because that is the path the
      // visible "Check every" input binds, so the message renders inline. Display
      // ≥ 1 ⇔ stored ≥ 1 in both modes (hours multiplies by 60).
      const ui = (val._ui ?? {}) as Record<string, unknown>;
      const display = ui.checkEvery;
      if (meta.frequencyMode !== "cron") {
        const displayMinutes =
          meta.frequencyMode === "hours" ? Number(display) * 60 : Number(display);
        if (isBelowOne(display)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["_ui", "checkEvery"],
            message: t("alerts.validation.frequencyPositive"),
          });
        } else if (!isWholeMinutes(displayMinutes)) {
          // The payload cuts a part of a minute, so 1.5 would save as 1.
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["_ui", "checkEvery"],
            message: t("alerts.validation.wholeMinutes"),
          });
        } else {
          // ── Org min-frequency floor ─────────────────────────────────────────
          // Compare the frequency in MINUTES against ceil(min_auto_refresh_interval
          // / 60): convert the display value the same way onCheckEveryChange does.
          // Skipped entirely when the org sets no floor.
          const floorSecs = Number(meta.minAutoRefreshInterval) || 0;
          if (floorSecs > 0) {
            const floorMins = Math.ceil(floorSecs / 60);
            if (displayMinutes < floorMins) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["_ui", "checkEvery"],
                message: t("alerts.validation.minimumFrequency", {
                  minutes: floorMins,
                }),
              });
            }
          }
        }
      }

      const period = Number(tc.period);
      if (period > 1 && !isWholeMinutes(period)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["trigger_condition", "period"],
          message: t("alerts.validation.wholeMinutes"),
        });
      }

      if (tc.frequency_type === "cron") {
        const cronMessage = cronIssue(t, tc, Number(meta.minAutoRefreshInterval) || 1);
        if (cronMessage) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["trigger_condition", "cron"],
            message: cronMessage,
          });
        }
      }

      // An empty editor is fine while another mode holds the query: Save then asks which one runs.
      const otherQuery = modesWithContent({
        sql: qc.sql,
        promql: qc.promql,
        conditions: qc.conditions,
        streamType: String((val as Record<string, unknown>).stream_type ?? ""),
      });
      if ((isSql || isPromql) && !String(qc[meta.tab] ?? "").trim() && !otherQuery.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["query_condition", meta.tab],
          message: t(isSql ? "alerts.messages.sqlQueryEmpty" : "alerts.messages.promqlQueryEmpty"),
        });
      }

      // ── Warning/critical matrix (alerts_2.md §4.5) ──────────────────────────
      // The same operator-direction rules the backend enforces
      // (validate_thresholds): for `>`/`>=` warning must be LOWER than
      // critical, for `<`/`<=` HIGHER, and `=`/`!=` cannot carry a warning at
      // all. Path-addressed per family so the offending input paints, and the
      // form BLOCKS submit instead of relying on the backend 400. Blank
      // warning = single-level alert = always valid.
      const matrixIssue = (w: unknown, c: unknown, op: unknown): string | null => {
        if (isBlank(w)) return null;
        const wn = Number(w);
        const cn = Number(c);
        if (Number.isNaN(wn) || Number.isNaN(cn)) return null;
        if (op === "=" || op === "!=") {
          const comparison = t(`alerts.sections.operators.${op === "=" ? "eq" : "ne"}`);
          return t("alerts.validation.warnNotWith", { comparison });
        }
        const limit = new Intl.NumberFormat(getIntlLocale(), { maximumFractionDigits: 20 }).format(
          cn,
        );
        if ((op === ">" || op === ">=") && !(wn < cn)) {
          return t("alerts.validation.warnBeforeLower", { limit });
        }
        if ((op === "<" || op === "<=") && !(wn > cn)) {
          return t("alerts.validation.warnBeforeHigher", { limit });
        }
        return null;
      };
      // Count family: SQL tab, or builder count mode.
      if (isSql || (isCustom && !isMeasure)) {
        // A warning count follows the same whole-number rule as the count it warns before.
        const msg =
          !isBlank(tc.warning_threshold) && !isCountLimit(tc.warning_threshold)
            ? t("alerts.validation.thresholdInteger")
            : matrixIssue(tc.warning_threshold, tc.threshold, tc.operator);
        if (msg) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["trigger_condition", "warning_threshold"],
            message: msg,
          });
        }
      }
      // Aggregation family: warning_value vs having.value on having.operator.
      if (isCustom && isMeasure && meta.aggregationEnabled && qc.aggregation) {
        const havingCfg = (qc.aggregation.having ?? {}) as Record<string, unknown>;
        const msg = matrixIssue(qc.aggregation.warning_value, havingCfg.value, havingCfg.operator);
        if (msg) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["query_condition", "aggregation", "warning_value"],
            message: msg,
          });
        }
      }
      // PromQL family: promql_warning_value vs promql_condition. Forecast mode has no warning.
      if (
        isPromql &&
        !qc.promql_rule_mode &&
        !(val._ui as Record<string, any> | undefined)?.forecast
      ) {
        const pc = (qc.promql_condition ?? {}) as Record<string, unknown>;
        const msg = matrixIssue(qc.promql_warning_value, pc.value, pc.operator);
        if (msg) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["query_condition", "promql_warning_value"],
            message: msg,
          });
        }
      }

      // ── PromQL branch ────────────────────────────────────────────────────────
      if (isPromql && qc.promql_rule_mode) {
        if (
          (Number(val.pending_period_sec ?? 0) > 0 && !qc.promql_multi_alert) ||
          qc.promql_condition != null ||
          !isBlank(qc.promql_warning_value) ||
          !isBlank(tc.warning_threshold)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["query_condition", "promql_rule_mode"],
            message: t("alerts.form.ruleMode.conflict"),
          });
        }
      }
      if (isPromql && !qc.promql_rule_mode) {
        const pc = (qc.promql_condition ?? {}) as Record<string, unknown>;
        if (!pc.operator) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["query_condition", "promql_condition", "operator"],
            message: t("alerts.validation.fieldRequired"),
          });
        }
        // ZERO-SAFE: 0 is a valid PromQL threshold; only unset fails.
        if (isBlank(pc.value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["query_condition", "promql_condition", "value"],
            message: t("alerts.guard.thresholdRequired", { example: THRESHOLD_EXAMPLE }),
          });
        }
        refineForecast(ctx, (val._ui as Record<string, any> | undefined)?.forecast, t);
      }

      // ── Custom + measure aggregation ─────────────────────────────────────────
      if (isCustom && isMeasure) {
        const having = (qc.aggregation?.having ?? {}) as Record<string, unknown>;

        // ── Measure column — required ───────────────────────────────────────────
        // Must live in form state, not an imperative gate: the two selects are
        // name-bound <OFormSelect>, which derives `:error` from
        // `field.state.meta.errors` and OMITS a parent-passed `:error`. Form state
        // is the ONLY thing that can paint the field.
        //
        // ONE path covers BOTH branches — the logs select and the metrics select
        // bind the same `query_condition.aggregation.having.column` name.
        //
        // Predicate: aggregation ON + an aggregation object carrying a non-count
        // function.
        const aggregation = qc.aggregation;
        const fn = aggregation?.function;
        if (meta.aggregationEnabled && aggregation && fn && fn !== "total_events") {
          // Trim-aware — a whitespace-only column is not a column.
          const column = having.column;
          if (column == null || String(column).trim() === "") {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["query_condition", "aggregation", "having", "column"],
              message: t("alerts.validation.aggregationColumnRequired"),
            });
          }
        }

        // "value is" field — required (non-empty).
        if (isBlank(having.value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["query_condition", "aggregation", "having", "value"],
            message: t("alerts.guard.thresholdRequired", { example: THRESHOLD_EXAMPLE }),
          });
        }
        // Group-by rows — PARITY with pre-migration AlertSettings.validate()
        // (HEAD ~828-837): "if any are added, they must not be empty".
        //   • EMPTY group_by array  → VALID. A measure alert with NO group-by
        //     saves, exactly as before. alertPayload.ts (~:88-96) is purpose-built
        //     for that state: it forces threshold=1 / operator=">=" because the
        //     "Having groups" row is hidden. Requiring a group-by here would make
        //     that pre-existing branch dead code.
        //   • A BLANK row          → INVALID (the old loop rejected any empty
        //     entry). The issue is attached to THAT row's index so the row's own
        //     <OFormSelect> (name="…group_by[i]" / "logGroupBy[i]") surfaces it,
        //     matching the old "show inline error only" behavior.
        // Predicate `!g` mirrors the old `!field || field === ""` exactly.
        if (meta.aggregationEnabled) {
          const groupByPath = meta.isEventBased
            ? ["logGroupBy"]
            : ["query_condition", "aggregation", "group_by"];
          const groupBy =
            (meta.isEventBased
              ? (val.logGroupBy as unknown[])
              : (qc.aggregation?.group_by as unknown[])) ?? [];
          if (Array.isArray(groupBy)) {
            groupBy.forEach((g, i) => {
              if (!g) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: [...groupByPath, i],
                  message: t("alerts.validation.fieldRequired"),
                });
              }
            });
          }
        }
      }

      // Per-group alerting has no severity direction for `=` / `!=`; the server rejects them.
      const perGroupOp = isPromql
        ? !qc.promql_rule_mode && qc.promql_multi_alert
          ? {
              path: ["query_condition", "promql_condition", "operator"],
              op: qc.promql_condition?.operator,
            }
          : null
        : qc.aggregation?.multi_alert && (isSql || (isCustom && isMeasure))
          ? {
              path: ["query_condition", "aggregation", "having", "operator"],
              op: qc.aggregation?.having?.operator,
            }
          : qc.aggregation?.multi_alert && isCustom
            ? { path: ["trigger_condition", "operator"], op: tc.operator }
            : null;
      if (perGroupOp && (perGroupOp.op === "=" || perGroupOp.op === "!=")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: perGroupOp.path,
          message: t("alerts.validation.perGroupOrderedOperator"),
        });
      }

      // ── SQL Multi Alert — value column required ──────────────────────────────
      // The value column is a dropdown sourced from the query's own resolved
      // output columns (sql_simple_multi_alert_fe_prd.md §11), not a fixed
      // literal — an unselected column is a real gap, not a placeholder, so
      // it must block save the same way Custom's measure column does above.
      // Same name-bound-OFormSelect reasoning: this must live in form state
      // so the column <OFormSelect> paints its own error.
      if (isSql && qc.aggregation?.multi_alert) {
        const having = (qc.aggregation?.having ?? {}) as Record<string, unknown>;
        if (having.column == null || String(having.column).trim() === "") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["query_condition", "aggregation", "having", "column"],
            message: t("alerts.validation.aggregationColumnRequired"),
          });
        }
        if (isBlank(having.value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["query_condition", "aggregation", "having", "value"],
            message: t("alerts.guard.thresholdRequired", { example: THRESHOLD_EXAMPLE }),
          });
        }
      }

      // The server refuses these with one alert per group, so the form says it first.
      const perGroup = isPromql
        ? qc.promql_multi_alert
        : qc.aggregation?.multi_alert &&
          (isSql || (isCustom && isMeasure && meta.aggregationEnabled));
      if (perGroup) {
        const sql = String(qc.sql ?? "");
        const message = (val as Record<string, unknown>).creates_incident
          ? isPromql && (val as any)._ui?.forecast
            ? t("alerts.validation.forecastNoIncident")
            : t("alerts.validation.perGroupNoIncident")
          : isSql && qc.multi_time_range?.length
            ? t("alerts.validation.perGroupNoCompare")
            : isSql && sql.trim() && !hasGroupBy(sql)
              ? t("alerts.validation.perRowNeedsGroupBy")
              : null;
        if (message) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: isPromql
              ? ["query_condition", "promql_multi_alert"]
              : ["query_condition", "aggregation", "multi_alert"],
            message,
          });
        }
      }
    });

export type QueryConfigForm = z.infer<ReturnType<typeof makeQueryConfigSchema>>;

/**
 * Typed defaults projected from the parent-owned runtime model (props). A
 * factory over the live records, NOT an inline literal (playbook Step-1). The
 * `_meta` block seeds the discriminators from the initial props; the component
 * keeps them fresh via `watch → setFieldValue`.
 */
export const queryConfigDefaults = (args: {
  triggerCondition: Record<string, any> | null | undefined;
  inputData: Record<string, any> | null | undefined;
  logGroupBy: string[];
  meta: QueryConfigMeta;
}): QueryConfigForm => {
  const tc = args.triggerCondition ?? {};
  const inputData = args.inputData ?? {};
  return {
    trigger_condition: {
      operator: tc.operator ?? ">=",
      threshold: tc.threshold ?? 1,
      frequency: tc.frequency ?? 10,
    },
    query_condition: {
      conditions: inputData.conditions ?? {
        filterType: "group",
        logicalOperator: "AND",
        groupId: "",
        conditions: [],
      },
      aggregation: inputData.aggregation ?? null,
      promql_condition: inputData.promql_condition ?? null,
      promql_rule_mode: inputData.promql_rule_mode ?? false,
      promql_multi_alert: inputData.promql_multi_alert ?? false,
    },
    logGroupBy: [...args.logGroupBy],
    _meta: { ...args.meta },
  } as QueryConfigForm;
};
