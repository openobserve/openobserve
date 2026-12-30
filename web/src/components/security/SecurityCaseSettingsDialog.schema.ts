// Copyright 2026 OpenObserve Inc.
//
// Validation for SecurityCaseSettingsDialog.vue, within the bounds the server enforces.

import { z } from "zod";
import type { SlaTargets } from "@/services/securityCases";
import {
  MAX_AUTO_CLOSE_LOW_PRIORITY_DAYS,
  MAX_QUIET_AFTER_HOURS,
} from "@/utils/security/caseGrouping";

type Translate = (key: string, named?: Record<string, unknown>) => string;

export const MAX_OVERFLOW_CASES_PER_HOUR = 1000;
export const DEFAULT_PROMOTE_AFTER_EVALUATIONS = 5;
export const MAX_PROMOTE_AFTER_EVALUATIONS = 100;
export const DEFAULT_PROMOTE_AFTER_HOURS = 2;
export const MAX_PROMOTE_AFTER_HOURS = 168;
/** The server's `MAX_GROUP_WINDOW_MINUTES`, in hours. */
export const MAX_GROUP_WINDOW_HOURS = 720;
/** The form value of `default_grouping: null`, which the server reads as Automatic. */
export const AUTOMATIC = "automatic";
export const GROUPINGS = ["entity", AUTOMATIC, "detection"] as const;

// An emptied field must fail rather than coerce to 0, which would silently switch the setting off.
export const wholeNumber = (t: Translate, min: number, max: number) =>
  z.preprocess(
    (v) => (v === "" || v === null ? undefined : v),
    z.coerce
      .number({ message: t("siem.cases.settings.wholeNumber") })
      .int(t("siem.cases.settings.wholeNumber"))
      .min(min, t("siem.cases.settings.rangeFrom", { min, max }))
      .max(max, t("siem.cases.settings.rangeFrom", { min, max })),
  );

export const makeCaseSettingsSchema = (t: Translate) =>
  z.object({
    quiet_after_hours: wholeNumber(t, 1, MAX_QUIET_AFTER_HOURS),
    auto_close_low_priority_days: wholeNumber(t, 0, MAX_AUTO_CLOSE_LOW_PRIORITY_DAYS),
    overflow_cases_per_hour: wholeNumber(t, 0, MAX_OVERFLOW_CASES_PER_HOUR),
    promote_after_evaluations: wholeNumber(t, 0, MAX_PROMOTE_AFTER_EVALUATIONS),
    promote_after_hours: wholeNumber(t, 0, MAX_PROMOTE_AFTER_HOURS),
    default_grouping: z.enum(GROUPINGS),
    group_window_hours: wholeNumber(t, 0, MAX_GROUP_WINDOW_HOURS),
    sla_p1_ack: wholeNumber(t, 0, MAX_SLA_MINUTES),
    sla_p1_resolve: wholeNumber(t, 0, MAX_SLA_MINUTES / 60),
    sla_p2_ack: wholeNumber(t, 0, MAX_SLA_MINUTES),
    sla_p2_resolve: wholeNumber(t, 0, MAX_SLA_MINUTES / 60),
    sla_p3_ack: wholeNumber(t, 0, MAX_SLA_MINUTES),
    sla_p3_resolve: wholeNumber(t, 0, MAX_SLA_MINUTES / 60),
    sla_p4_ack: wholeNumber(t, 0, MAX_SLA_MINUTES),
    sla_p4_resolve: wholeNumber(t, 0, MAX_SLA_MINUTES / 60),
    sla_due_soon: wholeNumber(t, 1, MAX_SLA_DUE_SOON_MINUTES),
  });

/** Field values as typed; a cleared number input holds an empty string. */
export type CaseSettingsValues = {
  quiet_after_hours: number | string;
  auto_close_low_priority_days: number | string;
  overflow_cases_per_hour: number | string;
  promote_after_evaluations: number | string;
  promote_after_hours: number | string;
  default_grouping: (typeof GROUPINGS)[number];
  group_window_hours: number | string;
} & SlaFields;

export const SLA_PRIORITIES = ["p1", "p2", "p3", "p4"] as const;
/** The server's `SlaTargets::MAX_MINUTES` and `MAX_DUE_SOON_MINUTES`. */
export const MAX_SLA_MINUTES = 90 * 24 * 60;
export const MAX_SLA_DUE_SOON_MINUTES = 24 * 60;
/** The server's defaults, for a server that does not send targets yet. */
export const DEFAULT_SLA_TARGETS: SlaTargets = {
  p1: { ack_minutes: 15, resolve_minutes: 4 * 60 },
  p2: { ack_minutes: 60, resolve_minutes: 24 * 60 },
  p3: { ack_minutes: 4 * 60, resolve_minutes: 72 * 60 },
  p4: { ack_minutes: 24 * 60, resolve_minutes: 7 * 24 * 60 },
  due_soon_minutes: 60,
};

/** Ack in minutes, resolve in whole hours, per priority. */
export type SlaFields = {
  [K in `sla_${(typeof SLA_PRIORITIES)[number]}_${"ack" | "resolve"}`]: number | string;
} & { sla_due_soon: number | string };

export const slaFields = (targets: SlaTargets): SlaFields =>
  ({
    ...Object.fromEntries(
      SLA_PRIORITIES.flatMap((p) => [
        [`sla_${p}_ack`, targets[p].ack_minutes],
        [`sla_${p}_resolve`, Math.round(targets[p].resolve_minutes / 60)],
      ]),
    ),
    sla_due_soon: targets.due_soon_minutes,
  }) as SlaFields;

/** The targets to save: the stored value of every field left untouched, the typed one otherwise. */
export const slaTargetsFrom = (
  value: SlaFields,
  shown: SlaFields,
  stored: SlaTargets,
  touched: ReadonlySet<string> = new Set(),
): SlaTargets => {
  // A resolve field shows whole hours, so a typed 0 over a 15-minute target equals what was shown.
  const edited = (k: keyof SlaFields) => touched.has(k) || Number(value[k]) !== Number(shown[k]);
  const out: SlaTargets = { ...stored };
  for (const p of SLA_PRIORITIES) {
    out[p] = {
      ack_minutes: edited(`sla_${p}_ack`) ? Number(value[`sla_${p}_ack`]) : stored[p].ack_minutes,
      resolve_minutes: edited(`sla_${p}_resolve`)
        ? Number(value[`sla_${p}_resolve`]) * 60
        : stored[p].resolve_minutes,
    };
  }
  if (edited("sla_due_soon")) out.due_soon_minutes = Number(value.sla_due_soon);
  return out;
};

/** The stored window in whole hours; a window that isn't whole hours is kept by `windowMinutes`. */
export const windowHours = (minutes: number) => Math.round(minutes / 60);

/** The minutes to save: the stored value until the field is edited, then exactly what was typed. */
export const windowMinutes = (hours: number, stored: number, edited: boolean) =>
  edited ? hours * 60 : stored;
