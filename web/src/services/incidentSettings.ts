// Copyright 2026 OpenObserve Inc.

import { mutationOptions, queryOptions } from "@tanstack/vue-query";
import { z } from "zod";
import { NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import type {
  FieldDef,
  FieldDefInput,
  FieldsResponse,
  IncidentSettings,
  IncidentSettingsResponse,
  IncidentSettingsUpdate,
  IncidentType,
  IncidentTypeInput,
  StatusPageComponentMapping,
  StatusPageImpactBySeverity,
  TypesResponse,
} from "@/ts/interfaces/incidentFields";
import http from "./http";
import { incidentKeys } from "./incidents.querykeys";

const base = (org: string) => `/api/v2/${org}/alerts/incidents`;
const handled = { silentForbidden: true };

export const getSettings = (org: string, signal?: AbortSignal) =>
  http().get<IncidentSettingsResponse>(`${base(org)}/settings`, { ...handled, signal });

export const updateSettings = (org: string, patch: IncidentSettingsUpdate) =>
  http().put<IncidentSettings>(`${base(org)}/settings`, patch, handled);

export const listFields = (org: string, signal?: AbortSignal) =>
  http().get<FieldsResponse>(`${base(org)}/fields`, { ...handled, signal });

export const createField = (org: string, field: FieldDefInput) =>
  http().post<FieldDef>(`${base(org)}/fields`, field, handled);

export const updateField = (org: string, id: string, field: FieldDefInput) =>
  http().put<FieldDef>(`${base(org)}/fields/${id}`, field, handled);

export const archiveField = (org: string, id: string) =>
  http().delete<void>(`${base(org)}/fields/${id}`, handled);

export const listTypes = (org: string, signal?: AbortSignal) =>
  http().get<TypesResponse>(`${base(org)}/types`, { ...handled, signal });

export const createType = (org: string, type: IncidentTypeInput) =>
  http().post<IncidentType>(`${base(org)}/types`, type, handled);

export const updateType = (org: string, id: string, type: IncidentTypeInput) =>
  http().put<IncidentType>(`${base(org)}/types/${id}`, type, handled);

export const archiveType = (org: string, id: string) =>
  http().delete<void>(`${base(org)}/types/${id}`, handled);

export default {
  getSettings,
  updateSettings,
  listFields,
  createField,
  updateField,
  archiveField,
  listTypes,
  createType,
  updateType,
  archiveType,
};

export const incidentSettingsQuery = (org: string) =>
  queryOptions({
    queryKey: incidentKeys.settings(org),
    queryFn: async ({ signal }) => (await getSettings(org, signal)).data,
    staleTime: NORMAL_STALE_TIME,
  });

export const updateIncidentSettingsMutation = (org: string) =>
  mutationOptions({
    mutationFn: async (patch: IncidentSettingsUpdate) => (await updateSettings(org, patch)).data,
    scope: { id: `incident-settings:${org}` },
    onSuccess: async (data, patch, _result, { client }) => {
      const queryKey = incidentKeys.settings(org);
      await client.cancelQueries({ queryKey });
      client.setQueryData<IncidentSettingsResponse>(queryKey, (previous) =>
        previous ? { ...data, slack: previous.slack } : undefined,
      );
      if (patch.chat_channel_per_incident !== undefined) {
        await client.invalidateQueries({ queryKey });
      }
    },
    meta: { silentError: true },
  });

export const incidentFieldsQuery = (org: string) =>
  queryOptions({
    queryKey: incidentKeys.fields(org),
    queryFn: async ({ signal }) => (await listFields(org, signal)).data,
    staleTime: NORMAL_STALE_TIME,
  });

export const incidentTypesQuery = (org: string) =>
  queryOptions({
    queryKey: incidentKeys.types(org),
    queryFn: async ({ signal }) => (await listTypes(org, signal)).data,
    staleTime: NORMAL_STALE_TIME,
  });

export const createIncidentFieldMutation = (org: string) =>
  mutationOptions({
    mutationFn: (field: FieldDefInput) => createField(org, field),
    onSuccess: (_, _field, _result, { client }) =>
      client.invalidateQueries(incidentFieldsQuery(org)),
    meta: { silentError: true },
  });

export const updateIncidentFieldMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({ id, field }: { id: string; field: FieldDefInput }) =>
      updateField(org, id, field),
    onSuccess: (_, _field, _result, { client }) =>
      client.invalidateQueries(incidentFieldsQuery(org)),
    meta: { silentError: true },
  });

export const archiveIncidentFieldMutation = (org: string) =>
  mutationOptions({
    mutationFn: (id: string) => archiveField(org, id),
    onSuccess: (_, _id, _result, { client }) => client.invalidateQueries(incidentFieldsQuery(org)),
    meta: { silentError: true },
  });

export const createIncidentTypeMutation = (org: string) =>
  mutationOptions({
    mutationFn: (type: IncidentTypeInput) => createType(org, type),
    onSuccess: (_, _type, _result, { client }) => client.invalidateQueries(incidentTypesQuery(org)),
    meta: { silentError: true },
  });

export const updateIncidentTypeMutation = (org: string) =>
  mutationOptions({
    mutationFn: ({ id, type }: { id: string; type: IncidentTypeInput }) =>
      updateType(org, id, type),
    onSuccess: (_, _type, _result, { client }) => client.invalidateQueries(incidentTypesQuery(org)),
    meta: { silentError: true },
  });

export const archiveIncidentTypeMutation = (org: string) =>
  mutationOptions({
    mutationFn: (id: string) => archiveType(org, id),
    onSuccess: (_, _id, _result, { client }) => client.invalidateQueries(incidentTypesQuery(org)),
    meta: { silentError: true },
  });

const defaults: StatusPageImpactBySeverity = {
  P1: "major_outage",
  P2: "partial_outage",
  P3: "degraded",
  P4: "none",
};

const impact = z.enum(["none", "degraded", "partial_outage", "major_outage"]);
const impacts = z.object({ P1: impact, P2: impact, P3: impact, P4: impact }).partial();
const components = z.array(
  z.object({
    component_id: z.string().trim().min(1).max(27),
    service: z.string().refine((value) => !!value.trim()),
  }),
);

function decodeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export function parseStatusPageImpactBySeverity(value: unknown): StatusPageImpactBySeverity {
  const result = impacts.safeParse(decodeJson(value));
  if (!result.success) return { ...defaults };
  const { P1, P2, P3, P4 } = result.data;
  return {
    P1: P1 ?? defaults.P1,
    P2: P2 ?? defaults.P2,
    P3: P3 ?? defaults.P3,
    P4: P4 ?? defaults.P4,
  };
}

export function parseStatusPageComponents(value: unknown): StatusPageComponentMapping[] {
  const result = components.safeParse(decodeJson(value));
  return result.success ? result.data : [];
}
