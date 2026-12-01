import { z } from "zod";
import type { FieldDef } from "@/ts/interfaces/incidentFieldsSurface";
import type { TranslateFn } from "@/types/i18n";
import { fieldDrafts, validateIncidentFields } from "../fields/IncidentFieldInput.schema";

export function declareIncidentSchema(
  t: TranslateFn,
  requiredFields: (typeId: string) => FieldDef[],
) {
  return z
    .object({
      title: z.string().trim().min(1, t("alerts.incidents.declare.titleRequired")).max(256),
      service: z.string(),
      note: z
        .string()
        .max(1000)
        .regex(/^[^\r\n]*$/, t("alerts.incidents.declare.oneLine")),
      typeId: z.string(),
      fields: fieldDrafts,
    })
    .superRefine(({ typeId, fields }, context) =>
      validateIncidentFields(t, context, requiredFields(typeId), fields),
    );
}
