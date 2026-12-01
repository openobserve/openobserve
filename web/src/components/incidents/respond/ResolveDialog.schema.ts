import { z } from "zod";
import type { FieldDef } from "@/ts/interfaces/incidentFieldsSurface";
import type { TranslateFn } from "@/types/i18n";
import { fieldDrafts, validateIncidentFields } from "../fields/IncidentFieldInput.schema";

export function resolveIncidentSchema(t: TranslateFn, requiredFields: () => FieldDef[]) {
  return z
    .object({
      note: z.string().refine((value) => Array.from(value.trim()).length <= 2_000, {
        message: t("alerts.incidents.resolve.noteTooLong"),
      }),
      fields: fieldDrafts,
    })
    .superRefine(({ fields }, context) =>
      validateIncidentFields(t, context, requiredFields(), fields),
    );
}
