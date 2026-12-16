// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { z } from "zod";
import { get } from "lodash-es";
import type { AlertPrefill, AlertPrefillConditionGroup } from "@/ts/interfaces/alertPrefill";
import type { AlertLibraryEntry, AlertLibraryFile } from "@/types/alertLibrary";
import { ALERT_NAME_UNSUPPORTED_CHARS } from "@/components/alerts/AddAlert.schema";
import type { TranslateFn } from "@/types/i18n";
import { MAX_PERIOD_MINUTES } from "../alertPrefill";
import { buildPrefillFromLibrary } from "./fromLibrary";

/** The prefill source of an alert the assistant proposed; `ai` is taken by the AI Observability pages. */
export const ASSISTANT_SOURCE = "assistant";

const blank = (value: unknown) => typeof value !== "string" || value.trim() === "";

/** The create payload the agent proposes, checked for what a create needs before the user sees it. */
export const makeAlertProposalSchema = (t: TranslateFn) =>
  z
    .looseObject({
      name: z
        .string()
        .min(1, t("alerts.nameRequired"))
        .refine((name) => !ALERT_NAME_UNSUPPORTED_CHARS.test(name), t("alerts.nameNoSpecialChars")),
      stream_type: z.enum(["logs", "metrics", "traces"]),
      stream_name: z.string().min(1, t("alerts.validation.streamNameRequired")),
      is_real_time: z.boolean().optional(),
      query_condition: z.looseObject({
        type: z.enum(["sql", "promql", "custom"]),
        sql: z.string().nullish(),
        promql: z.string().nullish(),
        conditions: z.unknown().optional(),
      }),
      trigger_condition: z.looseObject({
        period: z.number().int().min(0).max(MAX_PERIOD_MINUTES).optional(),
        frequency: z.number().min(0).optional(),
        silence: z.number().min(0, t("alerts.validation.silenceNonNegative")).optional(),
      }),
      destinations: z.array(z.string()).optional(),
    })
    .superRefine((alert, ctx) => {
      const query = alert.query_condition;
      if (
        (query.type === "sql" && blank(query.sql)) ||
        (query.type === "promql" && blank(query.promql)) ||
        (query.type === "custom" && !query.conditions)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["query_condition", query.type],
          message: t("alerts.prefill.warnings.emptyQuery"),
        });
      }
      if (!alert.is_real_time && !(Number(alert.trigger_condition.period) >= 1)) {
        ctx.addIssue({
          code: "custom",
          path: ["trigger_condition", "period"],
          message: t("alerts.validation.periodPositive"),
        });
      }
    });

export type AlertProposal = z.infer<ReturnType<typeof makeAlertProposalSchema>>;

// What a proposal can set that AlertPrefill has no field for, by its path in the form.
const CARRIED = [
  "trigger_condition.frequency_type",
  "trigger_condition.cron",
  "trigger_condition.timezone",
  "trigger_condition.warning_threshold",
  "query_condition.promql_rule_mode",
  "query_condition.promql_warning_value",
  "query_condition.multi_time_range",
  "recovery_destinations",
  "warning_destinations",
  "workflows",
  "oncall_team",
  "runbook_url",
  "template",
  "creates_incident",
  "incident_title_template",
  "suppress_repeats",
] as const;

/** The proposal as an alert prefill, read like an alert file. */
export const buildPrefillFromAssistant = (
  proposal: AlertProposal,
  prompt: string,
): AlertPrefill => {
  const base = buildPrefillFromLibrary({
    entry: {} as AlertLibraryEntry,
    file: proposal as unknown as AlertLibraryFile,
  });
  // Never throws (contract invariant 6): a malformed proposal comes back blocked, not as an exception.
  const query: Partial<AlertProposal["query_condition"]> = proposal?.query_condition ?? {};
  // The builder's tree travels in the payload's v2 envelope; the form wants the bare group.
  const tree =
    (query.conditions as { conditions?: unknown } | undefined)?.conditions ?? query.conditions;
  const formValues = Object.fromEntries(
    CARRIED.map((path) => [path, get(proposal, path)]).filter(
      ([, v]) => v !== undefined && v !== null,
    ),
  );
  return {
    ...base,
    source: ASSISTANT_SOURCE,
    sourceLabel: prompt,
    // Create sends the proposal as it is, so the form keeps its answer too: one alert unless it asked for more.
    ...(query.type === "promql" ? { promqlMultiAlert: query.promql_multi_alert === true } : {}),
    // A rule expression carries its own limit; an added one would fire on any series.
    ...(query.promql_rule_mode === true ? { promqlCondition: null } : {}),
    ...(query.type === "custom"
      ? { queryType: "custom", sql: undefined, conditions: tree as AlertPrefillConditionGroup }
      : {}),
    meta: {
      description: typeof proposal?.description === "string" ? proposal.description : "",
      destinations: proposal?.destinations ?? [],
      rowTemplate: proposal?.row_template,
      rowTemplateType: proposal?.row_template_type,
      priority: proposal?.priority,
      tags: proposal?.tags,
      contextAttributes: proposal?.context_attributes,
      keepFiringForSec: Number(proposal?.keep_firing_for) || 0,
      notifyOnRecovery: proposal?.notify_on_recovery === true,
      formValues,
      // AlertPrefill has no field for the schedule mode or the hold, so the form seed reads them here.
      isRealTime: proposal?.is_real_time === true,
      pendingPeriodSec: Number(proposal?.pending_period_sec) || 0,
    },
  };
};
