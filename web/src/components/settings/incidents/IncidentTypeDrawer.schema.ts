// Copyright 2026 OpenObserve Inc.

import { z } from "zod";
import type { TranslateFn } from "@/types/i18n";

export function incidentTypeSchema(t: TranslateFn) {
  return z.object({
    name: z
      .string()
      .trim()
      .min(1, t("settings.incidents.fields.validation.nameRequired"))
      .max(64, t("settings.incidents.fields.validation.nameLength")),
    description: z.string(),
    required_at_declare_ids: z.array(z.string()),
    required_at_resolve_ids: z.array(z.string()),
    review_template_key: z
      .string()
      .trim()
      .max(32, t("settings.incidents.fields.validation.template")),
  });
}

export type IncidentTypeForm = z.infer<ReturnType<typeof incidentTypeSchema>>;
