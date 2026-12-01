// Copyright 2026 OpenObserve Inc.

import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import type { FieldDef, IncidentType } from "@/ts/interfaces/incidentFields";
import type {
  WorkflowAction,
  WorkflowCondition,
  WorkflowRunState,
} from "@/ts/interfaces/incidentWorkflows";
import type { TranslateFn } from "@/types/i18n";

export interface WorkflowCatalogs {
  fields: FieldDef[];
  types: IncidentType[];
  teams: { id: string; name: string }[];
}

export const conditionKinds = [
  "severity",
  "type",
  "owner_team",
  "service",
  "field",
  "opened_by",
  "verdict",
] as const;
export const actionKinds = [
  "notify",
  "page_team",
  "set_field",
  "set_type",
  "create_chat_channel",
  "publish_status_page",
  "add_responder",
] as const;
export const workflowSeverities = ["P1", "P2", "P3", "P4"];
export const workflowOpenedBy = ["person", "alert"] as const;

export const runStateTones: Record<WorkflowRunState, BadgeVariant> = {
  pending: "default-soft",
  done: "success-soft",
  partial: "warning-soft",
  failed: "error-soft",
  skipped: "default-soft",
};

export function workflowIncidentRef(id: string) {
  return id.startsWith("INC-") ? id : `INC-${id}`;
}

export function workflowIncidentRoute(org: string, id: string) {
  return { name: "incidentDetail", params: { id }, query: { org_identifier: org } };
}

export function workflowDate(at: number, locale: string, full = false) {
  const date = new Date(at / 1000);
  if (full) {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
      date,
    );
  }
  const today = new Date().toDateString() === date.toDateString();
  return new Intl.DateTimeFormat(
    locale,
    today ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short" },
  ).format(date);
}

export function workflowConditionSummary(
  t: TranslateFn,
  condition: WorkflowCondition,
  catalog: WorkflowCatalogs,
  index: number,
) {
  let label: string = t(`settings.incidents.workflows.conditionKinds.${condition.kind}`);
  if (index > 0) label = label.toLocaleLowerCase();
  let values = condition.values;
  if (condition.kind === "field") {
    const field = catalog.fields.find(({ key }) => key === condition.key);
    label = field?.label ?? condition.key;
  } else if (condition.kind === "type" || condition.kind === "owner_team") {
    const options = condition.kind === "type" ? catalog.types : catalog.teams;
    values = values.map((value) => options.find(({ id }) => id === value)?.name ?? value);
  } else if (condition.kind === "opened_by") {
    values = condition.values.map((value) => t(`settings.incidents.workflows.openedBy.${value}`));
  } else if (condition.kind === "verdict") {
    values = condition.values.map((value) => t(`settings.incidents.workflows.verdicts.${value}`));
  }
  return `${label} ${values.join(", ")}`;
}

export function fieldValueLabel(field: FieldDef | undefined, value: string) {
  const values = field?.kind === "multi_select" ? value.split(",") : [value];
  return values
    .map((id) => field?.options.find((option) => option.id === id)?.label ?? id)
    .join(", ");
}

export function workflowActionTarget(action: WorkflowAction, catalog: WorkflowCatalogs) {
  switch (action.kind) {
    case "notify":
      return action.destination;
    case "page_team":
      return catalog.teams.find(({ id }) => id === action.team_id)?.name ?? action.team_id;
    case "set_field":
      return catalog.fields.find(({ key }) => key === action.key)?.label ?? action.key;
    case "set_type":
      return catalog.types.find(({ id }) => id === action.type_id)?.name ?? action.type_id;
    case "add_responder":
      return action.user_email;
    case "create_chat_channel":
    case "publish_status_page":
      return "";
  }
}

export function workflowFieldValue(
  action: Extract<WorkflowAction, { kind: "set_field" }>,
  fields: FieldDef[],
) {
  const field = fields.find(({ key }) => key === action.key);
  return action.value === null ? "" : fieldValueLabel(field, String(action.value));
}

export function workflowActionSummary(
  t: TranslateFn,
  action: WorkflowAction,
  catalog: WorkflowCatalogs,
) {
  return t(`settings.incidents.workflows.actionSummary.${action.kind}`, {
    target: workflowActionTarget(action, catalog),
    value: action.kind === "set_field" ? workflowFieldValue(action, catalog.fields) : "",
  });
}
