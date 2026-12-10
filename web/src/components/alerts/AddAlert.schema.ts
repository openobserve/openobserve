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

// AddAlert orchestrator schema.
//
// AddAlert owns the ONE <OForm> for the whole wizard. The step children
// (QueryConfig, AlertSettings, Advanced) render as descendants
// and bind their fields by nested `name=` into THIS form, so the schema below
// must cover every nested path they bind. This file composes their exported
// rules (single source of truth) and adds the topbar scalars:
//
//   • name         — required (min 1) + no ALERT_NAME_UNSUPPORTED_CHARS
//   • stream_type  — required
//   • stream_name  — required (min 1)
//   + QueryConfig  — queryConfigSchema, self-gated by its `_meta` discriminators.
//   + AlertSettings — createAlertSettingsSchema(isRealTime) (silence ≥ 0,
//                     period ≥ 1 scheduled-only; destinations optional).
//
// Discriminator `is_real_time`: "false" (scheduled) | "true" (realtime) |
// "anomaly". The anomaly branch enforces only `name`; AnomalyDetectionConfig
// owns its own <OForm>+schema+validate() and the anomaly save path
// (saveAnomalyDetection) bypasses this form and reads `anomalyConfig`.

import { z } from "zod";

import {
  makeQueryConfigSchema,
  type QueryConfigMeta,
  type Translator,
} from "./steps/QueryConfig.schema";
import { createAlertSettingsSchema } from "./steps/AlertSettings.schema";
import { validateExpression } from "./composite/expression";

// Topbar messages are i18n-driven, resolved via the injected `t`:
//   name required      → alerts.nameRequired
//   name special chars → alerts.nameNoSpecialChars
//   stream type        → alerts.validation.streamTypeRequired
//   stream name        → alerts.validation.streamNameRequired

/** Unsupported characters in an alert name. Requiredness = min 1 AND this regex. */
export const ALERT_NAME_UNSUPPORTED_CHARS = /[:#?\s'"%&/]+/;

export const isBlank = (v: unknown): boolean =>
  v === undefined || v === null || (typeof v === "string" && v.trim() === "");

// Rust's `char::is_whitespace` set, so the client trims and refuses exactly what the server does.
const RUST_WHITESPACE =
  "\\t\\n\\v\\f\\r \\u0085\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000";
const EDGE_WHITESPACE = new RegExp(`^[${RUST_WHITESPACE}]+|[${RUST_WHITESPACE}]+$`, "g");
const ANY_WHITESPACE = new RegExp(`[${RUST_WHITESPACE}]`);

/** The runbook link as the server stores it: trimmed, or "" when blank. */
export const trimRunbookUrl = (value: unknown): string =>
  typeof value === "string" ? value.replace(EDGE_WHITESPACE, "") : "";

/** Why the server's `normalize_runbook_url` would refuse this link; null when it is blank or accepted. */
export const runbookUrlError = (value: unknown, t: Translator): string | null => {
  const url = trimRunbookUrl(value);
  if (!url) return null;
  if ([...url].length > 2048) return t("alerts.validation.runbookUrlTooLong");
  const at = url.indexOf("://");
  const scheme = at < 0 ? "" : url.slice(0, at).toLowerCase();
  if (scheme !== "http" && scheme !== "https") return t("alerts.validation.runbookUrlScheme");
  if (
    !url
      .slice(at + 3)
      .split(/[/?#]/)[0]
      .replace(EDGE_WHITESPACE, "")
  ) {
    return t("alerts.validation.runbookUrlHost");
  }
  if (ANY_WHITESPACE.test(url)) return t("alerts.validation.runbookUrlWhitespace");
  return null;
};

// Step-B field schemas (Advanced / CompareWithPast wizard step
// children). All optional/permissive. The step components bind these exact paths
// by nested `name=` into THIS orchestrator form.

/** One context-variable row. key/value are optional (a blank row is allowed;
 *  getAlertPayload only copies non-blank key/value pairs into the payload). `id`
 *  is for row identity in the help drawer / preview — it is NEVER used as the
 *  v-for `:key` (that must be the array index so an index-based `name=` binding
 *  survives a mid-list delete). */
export const contextAttributeRowSchema = z.object({
  id: z.string().optional(),
  key: z.string().optional(),
  value: z.string().optional(),
});

/** `context_attributes` as the array of key/value rows the form holds. The
 *  payload transform (getAlertPayload) folds this array → an object, dropping
 *  blank rows. */
export const contextAttributesSchema = z.array(contextAttributeRowSchema);

/** Advanced-tab composite (Advanced.vue own-mode <OForm> schema). `looseObject`
 *  so the rest of the shared alert object passes through untouched. */
export const advancedShape = {
  template: z.string().optional(),
  context_attributes: contextAttributesSchema.optional(),
  description: z.string().optional(),
  row_template: z.string().optional(),
  row_template_type: z.string().optional(),
  oncall_team: z.string().optional(),
  runbook_url: z.string().nullable().optional(),
} as const;

export const createAdvancedSchema = () => z.looseObject({ ...advancedShape });
export type AdvancedForm = z.infer<ReturnType<typeof createAdvancedSchema>>;

/** Compare-with-past reference-window row. `offSet` is a relative-time string
 *  (e.g. "15m") edited by the bare CustomDateTimePicker. `uuid` is the row
 *  identity used as the v-for `:key` — correct here because the row is bound by
 *  object reference, not by an index-based OForm* `name=` (so the mid-list-delete
 *  index bug that forces `:key="index"` on OForm* arrays does not apply). */
export const multiTimeRangeRowSchema = z.object({
  offSet: z.string(),
  uuid: z.string().optional(),
});
export const multiTimeRangeSchema = z.array(multiTimeRangeRowSchema);

/** Page facts a static schema cannot know. */
export interface AddAlertSchemaOptions {
  /** The folder already holding an alert of this name, or null; the server keys alerts by id only. */
  nameTakenIn?: (name: string) => string | null;
}

const addNameTaken = (
  opts: AddAlertSchemaOptions,
  t: Translator,
  name: string,
  ctx: z.RefinementCtx,
): void => {
  const folder = opts.nameTakenIn?.(name.trim());
  if (folder) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["name"],
      message: t("alerts.validation.nameTakenHere"),
    });
  }
};

/**
 * Full alert form schema. `looseObject` so all the non-form alert fields
 * (template, context_attributes, enabled, description, row_template*, folder_id,
 * multi_time_range, vrl_function, …) that the payload reads pass through
 * untouched — requiredness lives entirely in the superRefine.
 *
 * `is_real_time` discriminates; the QueryConfig `_meta` discriminators (bridged
 * into this form by QueryConfig's syncMeta watcher) gate the QueryConfig rules.
 */
export const makeAddAlertSchema = (t: Translator, opts: AddAlertSchemaOptions = {}) =>
  z
    .looseObject({
      name: z.string().optional(),
      stream_type: z.string().optional(),
      stream_name: z.string().optional(),
      is_real_time: z.string().optional(),
      alert_type: z.string().optional(),
      composite_condition: z.looseObject({}).optional(),
      children: z.array(z.looseObject({})).optional(),
      destinations: z.array(z.string()).optional(),
      creates_incident: z.boolean().optional(),
      incident_title_template: z.string().optional(),
      trigger_condition: z.looseObject({}).optional(),
      query_condition: z.looseObject({}).optional(),
      logGroupBy: z.array(z.string()).optional(),
      // Step-B fields (Advanced tab). Permissive pass-throughs,
      // not validated — the superRefine below adds no issues for them.
      context_attributes: contextAttributesSchema.optional(),
      template: z.string().optional(),
      description: z.string().optional(),
      row_template: z.string().optional(),
      row_template_type: z.string().optional(),
      runbook_url: z.string().nullable().optional(),
      // Required by the composed queryConfigSchema; QueryConfig keeps it fresh.
      _meta: z.looseObject({}).optional(),
    })
    .superRefine((val: any, ctx) => {
      const mode = val.is_real_time;

      // ANOMALY branch: the detection-config fields are validated by
      // AnomalyDetectionConfig's own OForm; only `name` lives on THIS form. No
      // special-chars refine here — that rule is alert-only.
      if (mode === "anomaly") {
        if (isBlank(val.name)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["name"],
            message: t("alerts.anomalyNameRequired"),
          });
        }
        return;
      }

      if (mode === "composite") {
        if (isBlank(val.name)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["name"],
            message: t("alerts.nameRequired"),
          });
        } else if (ALERT_NAME_UNSUPPORTED_CHARS.test(String(val.name))) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["name"],
            message: t("alerts.nameNoSpecialChars"),
          });
        } else addNameTaken(opts, t, String(val.name), ctx);

        const localValidation = validateExpression(
          String(val.composite_condition?.expression ?? ""),
          Array.isArray(val.children) ? val.children : [],
        );
        if (!localValidation.valid) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["composite_condition", "expression"],
            message: t("alerts.composite.invalidExpression"),
          });
        }

        const silence = val.trigger_condition?.silence;
        if (isBlank(silence) || Number.isNaN(Number(silence)) || Number(silence) < 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["trigger_condition", "silence"],
            message: t("alerts.validation.silenceNonNegative"),
          });
        }
        // Pending period is optional (blank = 0 = fire immediately), so unlike
        // silence a blank value is NOT an error — only an explicit negative is.
        // AlertSettings.vue owns the field for composite too, but this branch
        // returns before reaching createAlertSettingsSchema below, so the rule
        // is duplicated here (same message/path convention as makePendingPeriodSchema).
        const pendingPeriod = val._ui?.pendingPeriod;
        if (
          !isBlank(pendingPeriod) &&
          (Number.isNaN(Number(pendingPeriod)) || Number(pendingPeriod) < 0)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["_ui", "pendingPeriod"],
            message: t("alerts.validation.pendingPeriodNonNegative"),
          });
        }
        return;
      }

      // Topbar: name required + no special chars, stream type/name required.
      if (isBlank(val.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["name"],
          message: t("alerts.nameRequired"),
        });
      } else if (ALERT_NAME_UNSUPPORTED_CHARS.test(String(val.name))) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["name"],
          message: t("alerts.nameNoSpecialChars"),
        });
      } else addNameTaken(opts, t, String(val.name), ctx);
      if (isBlank(val.stream_type)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["stream_type"],
          message: t("alerts.validation.streamTypeRequired"),
        });
      }
      const runbookError = runbookUrlError(val.runbook_url, t);
      if (runbookError) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["runbook_url"], message: runbookError });
      }
      // No SLO exemption here any more: SLO alerts are authored on the SLO
      // page, never in this form, so every alert this schema validates does
      // have a stream. Re-adding an exemption would quietly re-open
      // generic-form SLO authoring.
      if (
        isBlank(val.stream_name) &&
        !(val.query_condition?.promql_rule_mode && val._meta?.tab === "promql")
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["stream_name"],
          message: t("alerts.validation.streamNameRequired"),
        });
      }

      // QueryConfig rules. Delegate to the exported schema and re-home every issue
      // at its exact nested path so the descendant OForm* fields surface them. Its
      // superRefine self-gates realtime vs scheduled via `_meta.isRealTime`.
      const qc = makeQueryConfigSchema(t).safeParse(val);
      if (!qc.success) {
        for (const issue of qc.error.issues) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: issue.path as (string | number)[],
            message: issue.message,
          });
        }
      }

      // AlertSettings rules. Period is enforced ≥ 1 for scheduled only; realtime
      // keeps period rule-free (createAlertSettingsSchema toggles it). silence ≥ 0
      // applies in both non-anomaly modes.
      const isRealTime = mode === "true";
      const as = createAlertSettingsSchema(t, isRealTime).safeParse(val);
      if (!as.success) {
        for (const issue of as.error.issues) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: issue.path as (string | number)[],
            message: issue.message,
          });
        }
      }
    });

export type AddAlertForm = z.infer<ReturnType<typeof makeAddAlertSchema>>;

/** A complete, valid `_meta` block for the form defaults (before QueryConfig
 *  mounts and takes over via its syncMeta watcher). Mirrors QueryConfig's
 *  initialMeta for a fresh custom/logs/scheduled alert. */
export const defaultAddAlertMeta = (overrides: Partial<QueryConfigMeta> = {}): QueryConfigMeta => ({
  tab: "custom",
  isRealTime: "false",
  isEventBased: true,
  selectedFunction: "total_events",
  frequencyMode: "minutes",
  hasConditions: false,
  hasGroupBy: false,
  aggregationEnabled: false,
  // No org floor by default — the rule is skipped until QueryConfig/useAlertForm
  // bridge the real zoConfig value in.
  minAutoRefreshInterval: 0,
  ...overrides,
});
