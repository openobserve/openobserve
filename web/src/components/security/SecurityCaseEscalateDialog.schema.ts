// Copyright 2026 OpenObserve Inc.
//
// Validation for SecurityCaseEscalateDialog.vue: a new incident, or one open incident to link.

import { z } from "zod";
import type { EscalateRequest } from "@/services/securityCases";

type Translate = (key: string, named?: Record<string, unknown>) => string;

export const ESCALATE_NEW = "new";
export const ESCALATE_LINK = "link";

export const ESCALATE_SEVERITIES = ["P1", "P2", "P3", "P4"] as const;

export const makeEscalateSchema = (t: Translate) =>
  z
    .object({
      mode: z.enum([ESCALATE_NEW, ESCALATE_LINK]),
      incident: z.string(),
      title: z.string(),
      severity: z.enum(ESCALATE_SEVERITIES),
    })
    .refine((v) => v.mode === ESCALATE_NEW || !!v.incident, {
      path: ["incident"],
      message: t("siem.cases.escalate.chooseIncident"),
    })
    .refine((v) => v.mode === ESCALATE_LINK || !!v.title.trim(), {
      path: ["title"],
      message: t("siem.cases.escalate.titleRequired"),
    });

export type EscalateValues = { mode: string; incident: string; title: string; severity: string };

/** The request body: the incident to link, or a new incident's trimmed title and severity. */
export function escalateBody(v: z.output<ReturnType<typeof makeEscalateSchema>>): EscalateRequest {
  return v.mode === ESCALATE_LINK
    ? { incident_id: v.incident }
    : { incident_id: null, title: v.title.trim(), severity: v.severity };
}

/** The message key for a refused escalation; the contract's 403, 404 and 409 each say what to do. */
export function escalateErrorKey(status: number | undefined): string {
  switch (status) {
    case 403:
      return "siem.cases.escalate.forbidden";
    case 404:
      return "siem.cases.escalate.notFound";
    case 409:
      return "siem.cases.escalate.conflict";
    default:
      return "siem.cases.escalate.failed";
  }
}
