// Copyright 2026 OpenObserve Inc.
//
// Validation for SecurityHuntDialog.vue, with the server's limits.

import { z } from "zod";

import { sqlStream } from "@/utils/security/hunts";
import {
  MAX_SCHEDULE_MINUTES,
  MIN_SCHEDULE_MINUTES,
  type HuntDraft,
  type HuntOnNew,
  type HuntOutcome,
  type HuntQuerySpec,
  type HuntStatus,
} from "@/services/securityHunts";

type Translate = (key: string, named?: Record<string, unknown>) => string;

export const MAX_NAME_CHARS = 256;
export const MAX_HYPOTHESIS_CHARS = 4000;
export const MAX_TECHNIQUES = 20;
export const HUNT_STATUSES: HuntStatus[] = ["active", "paused", "closed"];
export const HUNT_OUTCOMES: HuntOutcome[] = ["confirmed", "no_findings", "inconclusive"];
/** Relative windows offered, in minutes; a hunt's own window is offered beside them. */
export const RANGE_MINUTES = [15, 60, 240, 1440, 4320, 10080, 43200];
/** Schedule intervals offered, in minutes. */
export const SCHEDULE_MINUTES = [60, 360, 720, 1440, 10080];
/** The range value that keeps a hunt's fixed window. */
export const FIXED_RANGE = 0;

const TECHNIQUE = /^T\d{4}(\.\d{3})?$/i;

export type HuntFormValues = {
  name: string;
  hypothesis: string;
  techniques: string[];
  status: HuntStatus;
  outcome: HuntOutcome | "";
  rangeMinutes: number;
  /** One entry per query; only a SQL query's entry is read. */
  sqls: string[];
  scheduled: boolean;
  intervalMinutes: number;
  onNew: HuntOnNew;
};

export const makeHuntSchema = (t: Translate, kinds: () => HuntQuerySpec["kind"][]) =>
  z
    .object({
      name: z
        .string()
        .trim()
        .min(1, t("siem.hunts.form.nameRequired"))
        .max(MAX_NAME_CHARS, t("siem.hunts.form.nameTooLong", { max: MAX_NAME_CHARS })),
      hypothesis: z
        .string()
        .max(
          MAX_HYPOTHESIS_CHARS,
          t("siem.hunts.form.hypothesisTooLong", { max: MAX_HYPOTHESIS_CHARS }),
        ),
      techniques: z
        .array(z.string())
        .max(MAX_TECHNIQUES, t("siem.hunts.form.tooManyTechniques", { max: MAX_TECHNIQUES }))
        .refine((list) => list.every((id) => TECHNIQUE.test(id.trim())), {
          message: t("siem.hunts.form.techniqueInvalid"),
        }),
      status: z.enum(["active", "paused", "closed"]),
      outcome: z.enum(["", "confirmed", "no_findings", "inconclusive"]),
      rangeMinutes: z.coerce.number().int().min(0),
      sqls: z.array(z.string()),
      scheduled: z.boolean(),
      intervalMinutes: z.coerce
        .number()
        .int()
        .min(MIN_SCHEDULE_MINUTES, t("siem.hunts.form.intervalRange"))
        .max(MAX_SCHEDULE_MINUTES, t("siem.hunts.form.intervalRange")),
      onNew: z.enum(["notify", "case"]),
    })
    .superRefine((v, ctx) => {
      if (v.status === "closed" && !v.outcome) {
        ctx.addIssue({
          code: "custom",
          path: ["outcome"],
          message: t("siem.hunts.form.outcomeRequired"),
        });
      }
      kinds().forEach((kind, i) => {
        if (kind === "sql" && !v.sqls[i]?.trim()) {
          ctx.addIssue({
            code: "custom",
            path: ["sqls", i],
            message: t("siem.hunts.form.sqlRequired"),
          });
        }
      });
    });

/** The form for a draft or a stored hunt. */
export function huntFormValues(draft: HuntDraft): HuntFormValues {
  return {
    name: draft.name,
    hypothesis: draft.hypothesis,
    techniques: [...draft.techniques],
    status: draft.status,
    outcome: draft.outcome ?? "",
    rangeMinutes:
      "relativeMinutes" in draft.timeRange ? draft.timeRange.relativeMinutes : FIXED_RANGE,
    sqls: draft.queries.map((q) => (q.kind === "sql" ? q.sql : "")),
    scheduled: !!draft.schedule,
    intervalMinutes: draft.schedule?.intervalMinutes ?? 1440,
    onNew: draft.schedule?.onNew ?? "notify",
  };
}

/** The draft the form describes; queries keep their kind, plans and labels. */
export function draftOf(values: HuntFormValues, base: HuntDraft): HuntDraft {
  const rangeMinutes = Number(values.rangeMinutes);
  return {
    name: values.name.trim(),
    hypothesis: values.hypothesis.trim(),
    techniques: [...new Set(values.techniques.map((id) => id.trim().toUpperCase()))].filter(
      Boolean,
    ),
    status: values.status,
    outcome: values.status === "closed" && values.outcome ? values.outcome : null,
    timeRange:
      rangeMinutes === FIXED_RANGE && !("relativeMinutes" in base.timeRange)
        ? base.timeRange
        : { relativeMinutes: rangeMinutes || 1440 },
    queries: base.queries.map((q, i) => (q.kind === "sql" ? sqlQueryOf(q, values.sqls[i]) : q)),
    schedule: values.scheduled
      ? { intervalMinutes: Number(values.intervalMinutes), onNew: values.onNew }
      : null,
    templateId: base.templateId,
  };
}

/** A SQL query with edited text; a stream named for the old text gives way to the new FROM. */
function sqlQueryOf(
  q: Extract<HuntQuerySpec, { kind: "sql" }>,
  edited: string | undefined,
): HuntQuerySpec {
  const sql = (edited ?? q.sql).trim();
  if (sql === q.sql.trim()) return { ...q, sql };
  const { stream: _old, ...rest } = q;
  const stream = sqlStream(sql);
  return stream ? { ...rest, sql, stream } : { ...rest, sql };
}
