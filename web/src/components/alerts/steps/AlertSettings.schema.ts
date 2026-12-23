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

// Validation rules for the AlertSettings step of AddAlert. The step is a
// DESCENDANT of the ONE AddAlert <OForm>; these fragments are composed into
// the orchestrator schema (AddAlert.schema.ts). SCOPED STRICTLY to this step's
// OWN fields:
//   - trigger_condition.silence  (cooldown, minutes)   — required, ≥ 0
//   - trigger_condition.period   (evaluation window)   — required, ≥ 1
//                                                         (SCHEDULED-only, see below)
//   - destinations               (multi-select)        — optional; none saves an alert that notifies nobody
//   - creates_incident           (switch)              — optional boolean
//   - _ui.pendingPeriod          (display value, in the
//     selected unit — minutes/hours) — optional, ≥ 0. Blank = 0 (fire
//     immediately), so unlike silence this coerces rather than distinguishing
//     "" from 0. Rendered for scheduled AND composite alerts (AlertSettings.vue
//     owns the field for both); the composite branch of AddAlert.schema.ts
//     applies the same rule directly since it returns before reaching here.
//
// The cross-step threshold / promql / aggregation / group_by / frequency / cron
// checks are NOT here — they belong to QueryConfig / the AddAlert orchestrator.
// Do not add them.
//
// Number inputs emit STRINGS out of OFormInput → `z.coerce.number()`. TanStack
// does NOT write the coerced value back onto the field, so the component
// re-coerces (`Number(...)`) when it emits the payload up so the parent's
// trigger_condition keeps number types.

import { z } from "zod";
import { isWholeMinutes, type Translator } from "./QueryConfig.schema";

// Validation messages are i18n-driven — `alerts.validation.*` locale keys,
// resolved via the injected `t`.

// ── Composable field FRAGMENTS (factories over the injected `t`) ─────────────
// Exposed so the AddAlert orchestrator schema can compose the SAME rules into
// its (bigger) alert schema — call these instead of re-declaring the rules, so
// the step and the orchestrator can never drift.
//
// The orchestrator applies the period rule MODE-CONDITIONALLY (scheduled only)
// via `createAlertSettingsSchema(t, isRealTime)`.

/** True when the RAW input value is empty (unset). */
const isBlank = (v: unknown): boolean => v === undefined || v === null || v === "";

/** silence ≥ 0 (required).
 *
 *  ⚠️ Checked on the RAW value — NOT `z.coerce.number()`. Because
 *  `Number("") === 0`, a coerced blank would PASS `.min(0)` (0 is a legal
 *  silence!), save, and then `parseInt("")` in getAlertPayload → `NaN` →
 *  serialised to `null`. Zero-safety is exactly why this rule cannot coerce:
 *  it must tell "" apart from 0. */
export const makeSilenceSchema = (t: Translator) =>
  z
    .unknown()
    .refine(
      (v) => !isBlank(v) && !Number.isNaN(Number(v)) && Number(v) >= 0,
      t("alerts.validation.silenceNonNegative"),
    )
    // The payload cuts a part of a minute, so 2.5 would save as 2.
    .refine(
      (v) => !(Number(v) >= 0) || isWholeMinutes(Number(v)),
      t("alerts.validation.wholeMinutes"),
    )
    // Output stays `number` so composed z.infer types are unchanged. Inert at
    // runtime — TanStack does not write a validator's parsed output back onto
    // the field.
    .transform((v) => Number(v));

/** period ≥ 1 (required). Applies in the SCHEDULED branch only (the period input
 *  only renders for scheduled alerts). Compose it conditionally in the
 *  orchestrator; standalone AlertSettings applies it via
 *  `createAlertSettingsSchema(t, isRealTime)` below. */
export const makePeriodSchema = (t: Translator) =>
  z.coerce.number().min(1, t("alerts.validation.periodPositive"));

/** pending period ≥ 0 (optional — blank OR ABSENT coerces to 0, which is a
 *  valid, meaningful value: fire immediately). Unlike silence, blank does NOT
 *  need to be told apart from 0, so this can safely `z.coerce.number()` the
 *  raw value. `.optional()` covers the key being missing entirely — a form
 *  built without `withFormExtras`/`buildDefaultForm` (e.g. a hand-built test
 *  fixture) never seeds `_ui.pendingPeriod`, and `z.coerce.number()` alone
 *  would reject `undefined` as a required field rather than treating a never
 *  -configured pending period as 0. */
export const makePendingPeriodSchema = (t: Translator) =>
  z.coerce.number().min(0, t("alerts.validation.pendingPeriodNonNegative")).optional();

/** creates_incident: optional boolean. */
export const alertSettingsCreatesIncidentSchema = z.boolean().optional();

export const alertSettingsIncidentTitleTemplateSchema = z.string().max(1024).optional();

export const alertSettingsNotifyOnRecoverySchema = z.boolean().optional();

/** suppress_repeats: optional. Enterprise only; on = notify once per state change. */
export const alertSettingsSuppressRepeatsSchema = z.boolean().optional();

/** recovery_destinations: optional. Empty = the recovery follows the firing's destinations. */
export const alertSettingsRecoveryDestinationsSchema = z.array(z.string()).optional();

/** warning_destinations: optional. Empty = warning-level sends use the firing's destinations. */
export const alertSettingsWarningDestinationsSchema = z.array(z.string()).optional();

// Seconds the condition must stay clear before recovering; 0 recovers immediately.
export const makeKeepFiringForSchema = (t: Translator) =>
  z.coerce
    .number({ message: t("alerts.alertSettings.keepFiringForInvalid") })
    .int({ message: t("alerts.alertSettings.keepFiringForInvalid") })
    .min(0, { message: t("alerts.alertSettings.keepFiringForInvalid") })
    .max(86400, { message: t("alerts.alertSettings.keepFiringForTooLong") })
    .optional();

/**
 * Shape object for composition — spread into a bigger `z.object({ ... })` so the
 * alert schema reuses the EXACT same field rules. The period rule is
 * unconditional here; the orchestrator overrides it with a mode-conditional
 * (scheduled-only) refinement.
 */
export const makeAlertSettingsShape = (t: Translator) =>
  ({
    trigger_condition: z.object({
      silence: makeSilenceSchema(t),
      period: makePeriodSchema(t),
    }),
    _ui: z.object({ pendingPeriod: makePendingPeriodSchema(t) }).optional(),
    destinations: z.array(z.string()).optional(),
    creates_incident: alertSettingsCreatesIncidentSchema,
    incident_title_template: alertSettingsIncidentTitleTemplateSchema,
    notify_on_recovery: alertSettingsNotifyOnRecoverySchema,
    recovery_destinations: alertSettingsRecoveryDestinationsSchema,
    warning_destinations: alertSettingsWarningDestinationsSchema,
    keep_firing_for: makeKeepFiringForSchema(t),
    suppress_repeats: alertSettingsSuppressRepeatsSchema,
  }) as const;

// ── Mode-conditional composite ──────────────────────────────────────────────

/**
 * The AlertSettings rule set, composed into the AddAlert orchestrator schema.
 *
 * `isRealTime` gates the period rule: the period input renders (and is validated
 * ≥ 1) only for scheduled alerts. In realtime mode period is not rendered and
 * keeps its default value, so it has no rule.
 * Must last and Keep firing are hidden for realtime too, and the payload sends 0 for them.
 */
export const createAlertSettingsSchema = (t: Translator, isRealTime: boolean) =>
  z.object({
    trigger_condition: z.object({
      silence: makeSilenceSchema(t),
      period: isRealTime ? z.unknown().optional() : makePeriodSchema(t),
    }),
    _ui: isRealTime
      ? z.unknown().optional()
      : z.object({ pendingPeriod: makePendingPeriodSchema(t) }).optional(),
    destinations: z.array(z.string()).optional(),
    creates_incident: alertSettingsCreatesIncidentSchema,
    incident_title_template: isRealTime
      ? z.unknown().optional()
      : alertSettingsIncidentTitleTemplateSchema,
    notify_on_recovery: alertSettingsNotifyOnRecoverySchema,
    recovery_destinations: alertSettingsRecoveryDestinationsSchema,
    warning_destinations: alertSettingsWarningDestinationsSchema,
    keep_firing_for: isRealTime ? z.unknown().optional() : makeKeepFiringForSchema(t),
    suppress_repeats: alertSettingsSuppressRepeatsSchema,
  });

export type AlertSettingsForm = z.infer<ReturnType<typeof createAlertSettingsSchema>>;
