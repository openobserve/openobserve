// Copyright 2026 OpenObserve Inc.
//
// Validation for SecurityDetectionCaseGrouping.vue, and the form's mapping to the server's case options.

import { z } from "zod";
import type { CaseOptions } from "@/services/securitySigma";
import {
  MAX_SPAN_MINUTES,
  MIN_SPAN_MINUTES,
  spanField,
  spanMinutes,
  type SpanUnit,
} from "@/utils/security/caseGrouping";

type Translate = (key: string, named?: Record<string, unknown>) => string;

const SPAN_ERROR: Record<SpanUnit, string> = {
  minutes: "siem.detections.caseGrouping.spanMinutes",
  hours: "siem.detections.caseGrouping.spanHours",
  days: "siem.detections.caseGrouping.spanDays",
};

/** The form value standing for "leave it to the server's default". */
export const DEFAULT_CHOICE = "default";

export type CaseGroupingValues = {
  grouping: string;
  spanValue: number | string;
  spanUnit: SpanUnit;
  reopen: string;
  notify: string;
};

export const makeCaseGroupingSchema = (t: Translate) =>
  z
    .object({
      grouping: z.enum([DEFAULT_CHOICE, "entity", "detection"]),
      spanValue: z.preprocess(
        (v) => (v === "" || v === null ? undefined : v),
        z.coerce.number().optional(),
      ),
      spanUnit: z.enum(["minutes", "hours", "days"]),
      reopen: z.enum(["new", "reopen"]),
      notify: z.enum([DEFAULT_CHOICE, "hourly", "off"]),
    })
    .superRefine((v, ctx) => {
      const n = v.spanValue;
      const minutes = n === undefined ? NaN : spanMinutes(n, v.spanUnit);
      const ok =
        n !== undefined &&
        Number.isInteger(n) &&
        minutes >= MIN_SPAN_MINUTES &&
        minutes <= MAX_SPAN_MINUTES;
      if (!ok) {
        ctx.addIssue({
          code: "custom",
          path: ["spanValue"],
          message: t(SPAN_ERROR[v.spanUnit]),
        });
      }
    });

/** The form's starting values for a detection's stored options. */
export function caseGroupingValues(options: CaseOptions): CaseGroupingValues {
  const span = spanField(options.span_minutes);
  return {
    grouping: options.grouping ?? DEFAULT_CHOICE,
    spanValue: span.value,
    spanUnit: span.unit,
    reopen: options.reopen ? "reopen" : "new",
    notify: options.notify_new_entities ?? DEFAULT_CHOICE,
  };
}

/** The case options a valid form saves; a default choice is sent as null so the server keeps deciding. */
export function caseOptionsFrom(values: CaseGroupingValues): CaseOptions {
  const pick = <T extends string>(v: string) => (v === DEFAULT_CHOICE ? null : (v as T));
  return {
    grouping: pick<"entity" | "detection">(values.grouping),
    reopen: values.reopen === "reopen",
    span_minutes: spanMinutes(Number(values.spanValue), values.spanUnit),
    notify_new_entities: pick<"hourly" | "off">(values.notify),
  };
}
