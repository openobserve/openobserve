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

import type {
  AutoResolveSaved,
  AutoResolveSavedTrigger,
  AutoResolveSummary,
} from "@/services/autoresolve";
import type { I18nText, TranslateFn } from "@/types/i18n";

/** The alert an AutoResolve row, text box or picker works on. */
export interface AlertAutoResolveTarget {
  id: string;
  name: string;
  /** The alert opens incidents, so a run starts after each incident's analysis. */
  creates_incident: boolean;
  /** A real-time, anomaly or composite alert, which cannot start an AutoResolve. */
  unsupported?: boolean;
}

/** A swap whose add was refused after its remove: the pick stays in the list, not attached. */
export interface AlertAutoResolveNotAttached {
  saved: AutoResolveSaved;
  refusal: I18nText;
}

/** Why the text box cannot be offered for an alert; null when it can. */
export type AlertAutoResolveBlocked = "unsupported" | "region" | "noMcps";

type Links = Pick<AutoResolveSaved, "triggers">;
type Approvable = Pick<AutoResolveSummary, "connections"> | null | undefined;

/** The alerts behind some links: the names the person may read, and how many they may not. */
export interface LinkedAlerts {
  names: readonly string[];
  hidden: number;
}

/** A linked alert without a name is hidden from the person, or else it was deleted. */
export const linkedAlertState = (
  alert: Pick<AutoResolveSavedTrigger, "alert_name" | "alert_hidden">,
): "named" | "hidden" | "deleted" => {
  if (alert.alert_hidden) return "hidden";
  return alert.alert_name === null ? "deleted" : "named";
};

/** The alerts it starts from, each once though one may hold two links; a deleted one is left out. */
export const linkedAlerts = (saved: Links, exceptAlertId?: string): LinkedAlerts => {
  const names = new Map<string, string>();
  const hidden = new Set<string>();
  for (const link of saved.triggers) {
    if (link.alert_id === exceptAlertId) continue;
    if (linkedAlertState(link) === "hidden") hidden.add(link.alert_id);
    else if (link.alert_name !== null) names.set(link.alert_id, link.alert_name);
  }
  return { names: [...names.values()], hidden: hidden.size };
};

/** This alert's link on a saved AutoResolve: the one that runs it when both kinds exist. */
export const linkForAlert = (saved: Links, alertId: string): AutoResolveSavedTrigger | null => {
  const links = saved.triggers.filter((link) => link.alert_id === alertId);
  return links.find((link) => link.kind === "alert") ?? links[0] ?? null;
};

/** The link that starts it each time this alert fires; null when it has none. */
export const firingLink = (saved: Links, alertId: string): AutoResolveSavedTrigger | null =>
  saved.triggers.find((link) => link.alert_id === alertId && link.kind === "alert") ?? null;

/** The person may make changes through every MCP of it, and none of them was removed. */
export const mayChangeThroughAll = (
  saved: Pick<AutoResolveSaved, "connections">,
  summary: Approvable,
): boolean => {
  if (!summary) return false;
  const allowed = new Set(
    summary.connections.filter((c) => c.can_approve && !c.removed).map((c) => c.id),
  );
  return saved.connections.every((c) => !c.removed && allowed.has(c.id));
};

/** The MCPs it still has that the person may not make changes through; a delete needs them all. */
export const mcpsNotApprovable = (
  saved: Pick<AutoResolveSaved, "connections">,
  summary: Approvable,
): string[] => {
  if (!summary) return [];
  const allowed = new Set(summary.connections.filter((c) => c.can_approve).map((c) => c.id));
  return saved.connections.filter((c) => !c.removed && !allowed.has(c.id)).map((c) => c.name);
};

/** The saved AutoResolves the person may attach to this alert, which does not start them yet. */
export const attachableSaved = (
  list: readonly AutoResolveSaved[],
  summary: Approvable,
  alertId: string,
): AutoResolveSaved[] =>
  list.filter(
    (saved) =>
      mayChangeThroughAll(saved, summary) &&
      !saved.triggers.some((link) => link.alert_id === alertId),
  );

/** The AutoResolve that takes the one run of each incident this alert opens; null when none does. */
export const incidentRunner = (
  attached: readonly AutoResolveSaved[],
  alert: Pick<AlertAutoResolveTarget, "id" | "creates_incident">,
): AutoResolveSaved | null => {
  if (!alert.creates_incident) return null;
  const runs = (link: AutoResolveSavedTrigger) =>
    link.alert_id === alert.id && link.kind === "alert" && link.enabled;
  return attached.find((saved) => saved.triggers.some(runs)) ?? null;
};

/** Every saved AutoResolve under each alert it starts from, once for an alert with two links. */
export const savedByAlert = (
  list: readonly AutoResolveSaved[],
): Map<string, AutoResolveSaved[]> => {
  const byAlert = new Map<string, AutoResolveSaved[]>();
  for (const saved of list) {
    for (const alertId of new Set(saved.triggers.map((link) => link.alert_id))) {
      byAlert.set(alertId, [...(byAlert.get(alertId) ?? []), saved]);
    }
  }
  return byAlert;
};

/** Why the text box is replaced by a sentence; only the alert's kind is known before the summary. */
export const alertAutoResolveBlocked = (
  alert: Pick<AlertAutoResolveTarget, "unsupported">,
  summary: AutoResolveSummary | null | undefined,
): AlertAutoResolveBlocked | null => {
  if (alert.unsupported) return "unsupported";
  if (!summary) return null;
  if (!summary.triggers_fire_here) return "region";
  return summary.connections.some((c) => c.can_approve && !c.removed) ? null : "noMcps";
};

/** Where a run an alert starts asks for approval; null until the summary says. */
export const approvalAskedIn = (
  summary: AutoResolveSummary | null | undefined,
): "slack" | "runPage" | null => {
  if (!summary) return null;
  return summary.slack_approval_available && summary.has_slack_channel ? "slack" : "runPage";
};

/** When a link starts its AutoResolve, as the row's second line says it. */
export const linkStartsText = (
  link: Pick<AutoResolveSavedTrigger, "kind"> | null,
  alert: Pick<AlertAutoResolveTarget, "creates_incident">,
  t: TranslateFn,
): I18nText => {
  if (link?.kind === "incident") return t("autoresolve.saved.startsFrom.suggested");
  return alert.creates_incident
    ? t("alerts.autoresolve.row.afterAnalysis")
    : t("alerts.autoresolve.row.whenFires");
};
