// Copyright 2026 OpenObserve Inc.
//
// Validation for SecurityCaseSettingsDialog.vue, within the bounds the server enforces.

import { z } from "zod";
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
  });

/** Field values as typed; a cleared number input holds an empty string. */
export type CaseSettingsValues = {
  quiet_after_hours: number | string;
  auto_close_low_priority_days: number | string;
  overflow_cases_per_hour: number | string;
  promote_after_evaluations: number | string;
  promote_after_hours: number | string;
};
