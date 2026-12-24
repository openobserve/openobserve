// Copyright 2026 OpenObserve Inc.
//
// Validation schema for OrganizationSettings.vue (Settings > Organization > Log
// Details). The trace-id / span-id field names are required and must match the
// allowed character set; the two switches are non-validated form state; the
// crossLinks composite (CrossLinkManager) has no OForm* equivalent so it stays
// bare and is merged at submit (declared optional here for documentation).
//
// Validation TIMING is owned by OForm (submit-then-change via revalidateLogic);
// this file only describes WHAT is valid.

import { z } from "zod";
import { makeDataRetentionDefaultsSchema } from "./DataRetentionDefaults.schema";

export const orgSettingsFieldNameRegex = /^[a-zA-Z0-9+=,.@_-]+$/;

export const makeOrganizationSettingsSchema = (t: (_key: string) => string) => {
  const FIELD_FORMAT_MESSAGE = t("settings.organizationSettings.fieldNameHelp");

  return z.object({
    // NO .trim(): OForm/TanStack validates with the schema but SAVES the raw value,
    // so .trim() would let "trace_id " pass yet persist the space (breaks field lookup).
    // Validate the raw value; the regex already rejects spaces.
    traceIdFieldName: z
      .string()
      .min(1, t("common.nameRequired"))
      .regex(orgSettingsFieldNameRegex, FIELD_FORMAT_MESSAGE),
    spanIdFieldName: z
      .string()
      .min(1, t("common.nameRequired"))
      .regex(orgSettingsFieldNameRegex, FIELD_FORMAT_MESSAGE),
    // Non-validated form state (still form-owned via OFormSwitch).
    toggleIngestionLogs: z.boolean().optional().default(false),
    usageStreamEnabled: z.boolean().optional().default(false),
    redInsightsEnabled: z.boolean().optional().default(false),
    aiRcaThreadToolOutput: z.boolean().optional().default(false),
    // CrossLinkManager is a composite custom control — kept bare and merged at
    // submit; optional so it never blocks.
    crossLinks: z.array(z.any()).optional(),
    // The AutoObserve mode saves through its own route; see AutoObserveModeSection.
    aoMode: z.enum(["advise", "ask", "auto", "full"]).optional(),
    // Data retention defaults: `default` and `types[]`, saved in the same request.
    ...makeDataRetentionDefaultsSchema(t).shape,
  });
};

export type OrganizationSettingsForm = z.infer<ReturnType<typeof makeOrganizationSettingsSchema>>;
