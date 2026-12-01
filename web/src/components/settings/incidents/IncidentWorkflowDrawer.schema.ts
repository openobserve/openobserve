// Copyright 2026 OpenObserve Inc.

import { z } from "zod";
import type { FieldDef } from "@/ts/interfaces/incidentFields";
import {
  workflowTriggers,
  workflowVerdicts,
  type WorkflowAction,
  type WorkflowCondition,
  type WorkflowInput,
} from "@/ts/interfaces/incidentWorkflows";
import type { TranslateFn } from "@/types/i18n";
import { workflowOpenedBy, workflowSeverities } from "./workflowDisplay";

const fieldLink = z.url({ protocol: /^https?$/ });

function requiredValue(value: string) {
  return value.trim().length > 0;
}

function matchingFieldValue(
  field: FieldDef,
  value: Extract<WorkflowAction, { kind: "set_field" }>["value"],
) {
  if (value === null) return true;
  const activeOption = (id: string) =>
    field.options.some((option) => option.id === id && !option.archived);
  switch (field.kind) {
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "single_select":
      return typeof value === "string" && activeOption(value);
    case "multi_select":
      return Array.isArray(value) && value.every(activeOption);
    case "text":
      return typeof value === "string" && requiredValue(value) && Array.from(value).length <= 500;
    case "link":
      return fieldLink.safeParse(value).success;
  }
}

export function incidentWorkflowSchema(t: TranslateFn, limit: number, fields: () => FieldDef[]) {
  const required = z
    .string()
    .refine(requiredValue, t("settings.incidents.workflows.validation.required"));
  const values = z.array(required).min(1, t("settings.incidents.workflows.validation.values"));
  const template = required
    .refine(
      (value) => Array.from(value).length <= 4000,
      t("settings.incidents.workflows.validation.templateLength"),
    )
    .refine(
      (value) => !/[{}]/.test(value.replace(/\{(?:title|severity|link|status_line)\}/g, "")),
      t("settings.incidents.workflows.validation.templatePlaceholders"),
    );
  const condition = z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("severity"),
      values: values.refine((items) => items.every((item) => workflowSeverities.includes(item))),
    }),
    z.object({ kind: z.literal("type"), values }),
    z.object({ kind: z.literal("owner_team"), values }),
    z.object({ kind: z.literal("service"), values }),
    z.object({ kind: z.literal("field"), key: required, values }),
    z.object({
      kind: z.literal("opened_by"),
      values: z
        .array(z.enum(workflowOpenedBy))
        .min(1, t("settings.incidents.workflows.validation.values")),
    }),
    z.object({
      kind: z.literal("verdict"),
      values: z
        .array(z.enum(workflowVerdicts))
        .min(1, t("settings.incidents.workflows.validation.values")),
    }),
  ]);
  const action = z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("notify"), destination: required, template }),
      z.object({ kind: z.literal("page_team"), team_id: required }),
      z.object({
        kind: z.literal("set_field"),
        key: required,
        value: z.union([z.string(), z.array(z.string()), z.number(), z.null()]),
      }),
      z.object({ kind: z.literal("set_type"), type_id: required }),
      z.object({ kind: z.literal("create_chat_channel") }),
      z.object({ kind: z.literal("publish_status_page") }),
      z.object({
        kind: z.literal("add_responder"),
        user_email: z.email(t("settings.incidents.workflows.validation.email")),
      }),
    ])
    .superRefine((value, context) => {
      if (value.kind !== "set_field" || !value.key) return;
      const field = fields().find(({ key }) => key === value.key);
      if (field && matchingFieldValue(field, value.value)) return;
      context.addIssue({
        code: "custom",
        path: ["value"],
        message: t("settings.incidents.workflows.validation.fieldValue"),
      });
    });

  return z
    .object({
      name: z
        .string()
        .refine(requiredValue, t("settings.incidents.workflows.validation.nameRequired"))
        .refine(
          (value) => Array.from(value).length <= 128,
          t("settings.incidents.workflows.validation.nameLength"),
        ),
      enabled: z.boolean(),
      trigger: z.enum(workflowTriggers),
      trigger_field_key: z.string().optional(),
      conditions: z.array(condition),
      actions: z
        .array(action)
        .min(1, t("settings.incidents.workflows.validation.actionsRequired"))
        .max(limit, t("settings.incidents.workflows.validation.actionsLimit", { limit })),
    })
    .superRefine((value, context) => {
      value.conditions.forEach((condition, index) => {
        if (condition.kind !== "verdict" || value.trigger === "autoresolve_verdict") return;
        context.addIssue({
          code: "custom",
          path: ["conditions", index],
          message: t("settings.incidents.workflows.validation.verdictTrigger"),
        });
      });
      if (value.trigger !== "field_changed" || value.trigger_field_key?.trim()) return;
      context.addIssue({
        code: "custom",
        path: ["trigger_field_key"],
        message: t("settings.incidents.workflows.validation.required"),
      });
    });
}

export type IncidentWorkflowForm = z.infer<ReturnType<typeof incidentWorkflowSchema>>;

export function workflowPayload(value: IncidentWorkflowForm): WorkflowInput {
  const { name, trigger, trigger_field_key, conditions, actions } = value;
  return {
    name: name.trim(),
    enabled: true,
    trigger,
    ...(trigger === "field_changed" ? { trigger_field_key } : {}),
    conditions,
    actions,
  };
}

const isPlaceholder = (value: string) => /^<[^<>]+>$/.test(value);

function templateCondition(condition: WorkflowCondition): WorkflowCondition {
  if (condition.kind === "opened_by" || condition.kind === "verdict") return condition;
  return { ...condition, values: condition.values.filter((value) => !isPlaceholder(value)) };
}

function templateAction(action: WorkflowAction): WorkflowAction {
  switch (action.kind) {
    case "notify":
      return {
        ...action,
        destination: isPlaceholder(action.destination) ? "" : action.destination,
      };
    case "page_team":
      return { ...action, team_id: isPlaceholder(action.team_id) ? "" : action.team_id };
    case "set_field":
      return {
        ...action,
        key: isPlaceholder(action.key) ? "" : action.key,
        value: typeof action.value === "string" && isPlaceholder(action.value) ? "" : action.value,
      };
    case "set_type":
      return { ...action, type_id: isPlaceholder(action.type_id) ? "" : action.type_id };
    case "add_responder":
      return { ...action, user_email: isPlaceholder(action.user_email) ? "" : action.user_email };
    case "create_chat_channel":
    case "publish_status_page":
      return action;
  }
}

export function workflowFormValues(
  workflow?: WorkflowInput,
  fromTemplate = false,
): IncidentWorkflowForm {
  return {
    name: workflow?.name ?? "",
    enabled: workflow?.enabled ?? false,
    trigger: workflow?.trigger ?? "incident_opened",
    trigger_field_key: workflow?.trigger_field_key ?? "",
    conditions: (workflow?.conditions ?? []).map((condition) =>
      fromTemplate ? templateCondition(condition) : condition,
    ),
    actions: (workflow?.actions ?? []).map((action) =>
      fromTemplate ? templateAction(action) : action,
    ),
  };
}
