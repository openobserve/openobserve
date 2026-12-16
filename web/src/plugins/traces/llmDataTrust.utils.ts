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

// Cost trust (unpriced / partial cost) and AI data health helpers shared by
// LLM Insights, Sessions and Traces. Ingest leaves `gen_ai_usage_cost` null and
// sets `gen_ai_usage_cost_status = 'unpriced'` when no price matches a model, and
// the trace/session APIs report those tokens as `gen_ai_unpriced_tokens`.

import type {
  DataHealthCheck,
  DataHealthCheckId,
  DataHealthModelUsage,
  DataHealthResponse,
} from "@/services/gen-ai-data-health.service";
import type { FeatureKey } from "@/utils/enterpriseFeatures";

/** How a row's cost reads: exact, a lower bound, or unknown. */
export type CostKind = "exact" | "partial" | "unknown";

export function costKind(cost: number, tokens: number, unpricedTokens: number): CostKind {
  if (!(unpricedTokens > 0)) return "exact";
  // Nothing priced: the recorded $0 is not a cost.
  if (!(cost > 0) || unpricedTokens >= tokens) return "unknown";
  return "partial";
}

/** How a scope's cost reads once ingest's cost status is known: "free" is a real $0, "none" has no usage to price. */
export type CostReading = "none" | "free" | "unpriced" | "partial" | "approximate" | "exact";

export function costReading(c: {
  cost: number;
  tokens: number;
  unpricedTokens: number;
  approximateSpans?: number;
  /** The stream has `gen_ai_usage_cost_status`; without it a $0 cannot be told from a missing price. */
  statusTracked: boolean;
}): CostReading {
  if (!(c.tokens > 0) && !(c.cost > 0)) return "none";
  const kind = costKind(c.cost, c.tokens, c.unpricedTokens);
  if (kind === "unknown") return "unpriced";
  if (kind === "partial") return "partial";
  if (!(c.cost > 0)) return c.statusTracked ? "free" : "unpriced";
  return (c.approximateSpans ?? 0) > 0 ? "approximate" : "exact";
}

/** Reads the per-row unpriced fields the trace / session APIs return (absent on older servers). */
export function unpricedFields(hit: {
  gen_ai_unpriced_tokens?: unknown;
  gen_ai_unpriced_models?: unknown;
}): { unpricedTokens: number; unpricedModels: string[] } {
  const raw = hit?.gen_ai_unpriced_models;
  const models = Array.isArray(raw)
    ? raw.filter((m): m is string => typeof m === "string" && m.length > 0)
    : [];
  return { unpricedTokens: Number(hit?.gen_ai_unpriced_tokens) || 0, unpricedModels: models };
}

export interface UnpricedTotals {
  /** Every distinct unpriced model; `models` lists at most 20 of them. */
  modelCount: number;
  /** Tokens on every unpriced span. */
  tokens: number;
  /** `models` holds only the models with the most tokens, not all `modelCount`. */
  truncated: boolean;
  models: DataHealthModelUsage[];
}

/** The unpriced check's uncapped totals from the server, not the length or sum of its list. */
export function unpricedTotals(check: DataHealthCheck): UnpricedTotals {
  const models = check.models ?? [];
  return {
    modelCount: check.model_count ?? models.length,
    tokens: check.unpriced_tokens ?? models.reduce((sum, m) => sum + (Number(m.tokens) || 0), 0),
    truncated: !!check.models_truncated,
    models,
  };
}

export interface UnpricedSummary extends UnpricedTotals {
  spans: number;
  /** Every model now has a price; the spans were recorded at $0 before it was added. */
  pricedSince: boolean;
}

/** The spans recorded unpriced, for the cost tile and charts; null when there are none. */
export function unpricedSummary(
  health: DataHealthResponse | null | undefined,
): UnpricedSummary | null {
  const check = health?.checks.find((c) => c.id === "unpriced_models");
  if (!check || check.affected <= 0) return null;
  return { ...unpricedTotals(check), spans: check.affected, pricedSince: check.status === "pass" };
}

export interface HealthCounts {
  errors: number;
  warnings: number;
  passing: number;
}

export function healthCounts(checks: DataHealthCheck[]): HealthCounts {
  return checks.reduce<HealthCounts>(
    (acc, c) => {
      if (c.status === "error") acc.errors += 1;
      else if (c.status === "warning") acc.warnings += 1;
      else acc.passing += 1;
      return acc;
    },
    { errors: 0, warnings: 0, passing: 0 },
  );
}

/** Worst first (error, warning, pass), keeping the server order within a status. */
export function sortChecks(checks: DataHealthCheck[]): DataHealthCheck[] {
  const rank = { error: 0, warning: 1, pass: 2 } as const;
  return [...checks].sort((a, b) => rank[a.status] - rank[b.status]);
}

/** With model pricing off nothing is priced, so the unpriced check is hidden. */
export function shownChecks(checks: DataHealthCheck[], pricingEnabled: boolean): DataHealthCheck[] {
  return sortChecks(checks.filter((c) => c.id !== "unpriced_models" || pricingEnabled));
}

export const AI_INSTRUMENTATION_DOCS_URL = "https://openobserve.ai/docs/integration/ai/";

export type FixTarget =
  /** `feature` gates the setting: an edition that locks it offers no fix. `null` = no gate. */
  | {
      kind: "route";
      to: { name: string; query: Record<string, string> };
      feature: FeatureKey | null;
    }
  | { kind: "url"; href: string };

/** A time window in epoch microseconds. */
export interface TimeWindow {
  start: number;
  end: number;
}

/** Where each check is fixed: a setting when one exists, else the instrumentation docs. */
export function fixTarget(
  id: DataHealthCheckId,
  stream: string,
  orgId: string,
  window?: TimeWindow | null,
): FixTarget {
  switch (id) {
    case "unpriced_models":
      return {
        kind: "route",
        to: pricingGapsRoute(stream, orgId, window),
        feature: null,
      };
    case "missing_agent_identity":
      return {
        kind: "route",
        to: { name: "genAiAgentMapping", query: { org_identifier: orgId } },
        feature: "genAiAgentMapping",
      };
    case "zero_duration_spans":
    case "missing_session_id":
      return { kind: "url", href: AI_INSTRUMENTATION_DOCS_URL };
  }
}

/**
 * Route to Model Pricing's Pricing gaps page for `stream`. Pass the window the linking
 * page counted over, or the page lists only the last 24 h and can miss what the link named.
 */
export function pricingGapsRoute(stream: string, orgId: string, window?: TimeWindow | null) {
  const query: Record<string, string> = { stream, org_identifier: orgId };
  if (window && window.start > 0 && window.end > window.start) {
    query.start_time = String(window.start);
    query.end_time = String(window.end);
  }
  return { name: "modelPricingGaps", query };
}
