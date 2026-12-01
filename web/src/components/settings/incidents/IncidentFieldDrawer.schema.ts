// Copyright 2026 OpenObserve Inc.

import { z } from "zod";
import type { TranslateFn } from "@/types/i18n";

export const fieldKinds = ["single_select", "multi_select", "text", "number", "link"] as const;
export const requiredStages = ["never", "declare", "resolve"] as const;

export function incidentFieldSchema(t: TranslateFn) {
  return z
    .object({
      label: z
        .string()
        .trim()
        .min(1, t("settings.incidents.fields.validation.labelRequired"))
        .max(128, t("settings.incidents.fields.validation.labelLength")),
      key: z.string().regex(/^[a-z0-9_]{1,64}$/, t("settings.incidents.fields.validation.key")),
      kind: z.enum(fieldKinds),
      options: z.array(z.object({ id: z.string(), label: z.string(), archived: z.boolean() })),
      required_at: z.enum(requiredStages),
      export_to_stream: z.boolean(),
    })
    .superRefine(({ kind, options }, context) => {
      if (kind !== "single_select" && kind !== "multi_select") return;
      options.forEach(({ label, archived }, index) => {
        if (archived || (label.trim().length > 0 && label.trim().length <= 128)) return;
        context.addIssue({
          code: "custom",
          path: ["options", index, "label"],
          message: t("settings.incidents.fields.validation.option"),
        });
      });
    });
}

export type IncidentFieldForm = z.infer<ReturnType<typeof incidentFieldSchema>>;

export function fieldKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
}
