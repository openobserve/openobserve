import { z } from "zod";
import type { FieldDef, FieldValueInput } from "@/ts/interfaces/incidentFieldsSurface";
import type { TranslateFn } from "@/types/i18n";
import { isFieldValueSet } from "@/utils/incidents/incidentCustomFields";

const fieldDraft = z.union([z.string(), z.number(), z.array(z.string()), z.null()]).optional();
export const fieldDrafts = z.record(z.string(), fieldDraft);
export type FieldDrafts = z.infer<typeof fieldDrafts>;

export function fieldInputValue(field: FieldDef, value: FieldValueInput["value"] | undefined) {
  if (!isFieldValueSet(value)) return null;
  if (field.kind === "number") return Number(value);
  if (field.kind === "text" || field.kind === "link") {
    return typeof value === "string" ? value.trim() : null;
  }
  return value ?? null;
}

function fieldValidation(
  t: TranslateFn,
  field: FieldDef,
  value: FieldValueInput["value"],
  required: boolean,
) {
  if (value === null) {
    return required ? t("alerts.incidents.fields.fill", { label: field.label }) : undefined;
  }
  if (field.kind === "number" && !Number.isFinite(value)) {
    return t("alerts.incidents.fields.invalidNumber");
  }
  if (
    field.kind === "link" &&
    !z
      .string()
      .url()
      .regex(/^https?:\/\//i)
      .safeParse(value).success
  ) {
    return t("alerts.incidents.fields.invalidLink");
  }
  if (field.kind === "text" && typeof value === "string" && Array.from(value).length > 500) {
    return t("alerts.incidents.fields.textTooLong");
  }
  return undefined;
}

export function validateIncidentFields(
  t: TranslateFn,
  context: z.RefinementCtx,
  fields: FieldDef[],
  drafts: FieldDrafts,
) {
  for (const field of fields) {
    const message = fieldValidation(t, field, fieldInputValue(field, drafts[field.id]), true);
    if (message) context.addIssue({ code: "custom", path: ["fields", field.id], message });
  }
}

export function incidentFieldEditSchema(t: TranslateFn, selectedField: () => FieldDef | undefined) {
  return z.object({ value: fieldDraft }).superRefine(({ value }, context) => {
    const field = selectedField();
    if (!field) return;
    const message = fieldValidation(t, field, fieldInputValue(field, value), false);
    if (message) context.addIssue({ code: "custom", path: ["value"], message });
  });
}

export function incidentFieldInputs(fields: FieldDef[], drafts: FieldDrafts): FieldValueInput[] {
  return fields.map((field) => ({
    field_key: field.key,
    value: fieldInputValue(field, drafts[field.id]),
  }));
}
