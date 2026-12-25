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

// Entity risk as the Entities table and the case panel read it.

import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { normalizeTactic } from "./mitre";

/** The default notable bar: a score at or past it reads as high. */
const RISK_HIGH = 100;
/** Half the bar: an entity on its way to a notable. */
const RISK_MEDIUM = 50;

export type RiskRule = "score" | "tactics" | "sources";

/** One rule a notable met, as the `RiskNotable` event stores it. */
export interface RiskRuleHit {
  rule: RiskRule;
  value: number;
  threshold: number;
  items?: string[];
}

/** One counted firing on the entity; `alert_id` and `at` name the firing. */
export interface RiskContribution {
  detection: string;
  alert_id: string;
  alert_name: string;
  rule: string;
  level?: string;
  points: number;
  /** Microseconds. */
  at: number;
  source?: string;
  tactics?: string[];
  reasons?: string[];
}

/** A case's persisted why: the rules an entity's risk met and the contributions behind them. */
export interface RiskNotable {
  entity_kind: string;
  entity: string;
  score: number;
  rules: RiskRuleHit[];
  contributions: RiskContribution[];
}

const RULES: RiskRule[] = ["score", "tactics", "sources"];
/** The server's risk-factor wording, as the keys that translate it. */
const REASON_KEYS: Record<string, "privileged" | "externalGrant" | "intel"> = {
  "privileged or critical entity": "privileged",
  "admin grant from an external address": "externalGrant",
  "threat-intel match": "intel",
};

/** The tag tone of a score: high at the bar, medium at half of it. */
export function riskVariant(score: number): BadgeVariant {
  if (score >= RISK_HIGH) return "error-soft";
  if (score >= RISK_MEDIUM) return "orange-soft";
  return "default-soft";
}

/** Whole points from 10 up; one decimal below, so a decaying score does not read as 0. */
export function formatRiskScore(score: number): string {
  return score >= 10 ? String(Math.round(score)) : score.toFixed(1);
}

/** An ATT&CK tactic by its name; anything else as the server wrote it. */
export function tacticLabel(t: TranslateFn, tactic: string): I18nText {
  const known = normalizeTactic(tactic);
  return known ? t(`siem.mitre.tactics.${known}`) : raw(tactic);
}

/** A risk factor in words; one this UI does not know as the server wrote it. */
export function reasonLabel(t: TranslateFn, reason: string): I18nText {
  const key = REASON_KEYS[reason.trim()];
  return key ? t(`siem.risk.reason.${key}`) : raw(reason);
}

/** One rule a notable met, in words. */
export function ruleText(t: TranslateFn, hit: RiskRuleHit): I18nText {
  const items =
    hit.rule === "tactics"
      ? (hit.items ?? []).map((x) => tacticLabel(t, x)).join(", ")
      : (hit.items ?? []).join(", ");
  return t(`siem.risk.rule.${hit.rule}`, { value: hit.value, threshold: hit.threshold, items });
}

/** A `RiskNotable` event's data, or null when it is not one the panel can read. */
export function asNotable(data: unknown): RiskNotable | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Partial<RiskNotable>;
  if (!Array.isArray(d.rules) || !Array.isArray(d.contributions)) return null;
  return {
    entity_kind: String(d.entity_kind ?? ""),
    entity: String(d.entity ?? ""),
    score: Number(d.score) || 0,
    rules: d.rules.filter((r) => RULES.includes(r?.rule as RiskRule)),
    contributions: d.contributions.filter((c) => c && typeof c.at === "number"),
  };
}
