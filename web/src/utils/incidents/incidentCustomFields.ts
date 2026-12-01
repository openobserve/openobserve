import { isAxiosError } from "axios";
import type {
  FieldDef,
  FieldValue,
  FieldValueInput,
  IncidentFieldView,
  IncidentType,
} from "@/ts/interfaces/incidentFieldsSurface";

export function activeIncidentFields(fields: FieldDef[]) {
  return fields
    .filter((field) => field.archived_at == null)
    .sort((left, right) => left.position - right.position);
}

export function requiredIncidentFields(
  fields: FieldDef[],
  type: IncidentType | undefined,
  stage: "declare" | "resolve",
) {
  const requiredIds =
    stage === "declare" ? type?.required_at_declare_ids : type?.required_at_resolve_ids;
  return activeIncidentFields(fields).filter(
    (field) => field.required_at === stage || requiredIds?.includes(field.id),
  );
}

export function findIncidentType(
  types: IncidentType[],
  incident: IncidentFieldView & { incident_type_id?: string | null },
) {
  const id = incident.incident_type?.id ?? incident.incident_type_id;
  return types.find((type) => (id ? type.id === id : type.is_default));
}

export function incidentFieldValue(field: FieldValue | undefined): FieldValueInput["value"] {
  if (field?.kind === "multi_select") return field.option_ids ?? null;
  if (field?.kind === "single_select") return field.option_ids?.[0] ?? null;
  return field?.num ?? field?.text ?? null;
}

export function isFieldValueSet(value: FieldValueInput["value"] | undefined) {
  if (typeof value === "string") return !!value.trim();
  if (Array.isArray(value)) return value.length > 0;
  return value != null;
}

export function missingResolveFields(
  fields: FieldDef[],
  types: IncidentType[],
  incident: IncidentFieldView & { incident_type_id?: string | null },
) {
  const type = findIncidentType(types, incident);
  return requiredIncidentFields(fields, type, "resolve").filter((field) => {
    const current = incident.fields?.find(({ key }) => key === field.key);
    return !isFieldValueSet(incidentFieldValue(current));
  });
}

export function incidentFieldError(error: unknown) {
  if (!isAxiosError<{ field_key?: string; message?: string }>(error)) return undefined;
  const data = error.response?.data;
  if (
    error.response?.status === 422 &&
    typeof data?.field_key === "string" &&
    typeof data.message === "string"
  ) {
    return { key: data.field_key, message: data.message };
  }
  return undefined;
}
