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

// The Insights page's tabs. Overview is the original page; each other tab answers one question in depth over the same scope and window.

import type { I18nText } from "@/types/i18n";
import { LLM_SPAN_FILTER } from "./config/llmInsightsPanels";

export const INSIGHTS_TABS = [
  "overview",
  "models",
  "cost",
  "tools",
  "mcp",
  "skills",
  "prompts",
] as const;
export type InsightsTab = (typeof INSIGHTS_TABS)[number];

export const INSIGHTS_TAB_ICONS: Record<InsightsTab, string> = {
  overview: "dashboard",
  models: "view-in-ar",
  cost: "payments",
  tools: "build",
  mcp: "mcp",
  skills: "menu-book",
  prompts: "article",
};

/** The `?tab=` value; absent or unknown opens Overview, so old links land where they did. */
export function parseInsightsTab(value: unknown): InsightsTab {
  return typeof value === "string" && (INSIGHTS_TABS as readonly string[]).includes(value)
    ? (value as InsightsTab)
    : "overview";
}

/** Rows a ranked tab table shows; its query fetches one more to know it is capped. */
export const TAB_ROWS = 20;

/** The stream's column names, as the schema lists them. */
export type StreamColumns = ReadonlySet<string>;

/** A tab row's drill: the traces with any span matching `spanSql`. */
export interface TabRowDrill {
  spanSql: string;
  /** The failure rule of the matched span, for the list's status column. */
  spanErrorSql?: string;
  title: I18nText;
}

/** Spans that are LLM calls with a model, the rows every model-level tab reads. */
export const MODEL_CALL_SPANS = `${LLM_SPAN_FILTER} AND gen_ai_response_model IS NOT NULL`;
export const EXECUTE_TOOL_SPANS = "gen_ai_operation_name = 'execute_tool'";

/** `AND (scope)`, or nothing without a scope. */
export const andScope = (scope: string) => (scope ? ` AND (${scope})` : "");

/** NULL and '' both mean the attribute is absent. */
export const isSet = (column: string) => `(${column} IS NOT NULL AND ${column} != '')`;

/** Ranks with one extra row so the table can say it is capped. */
export const limitRanked = (sql: string, cap = TAB_ROWS) => `${sql} LIMIT ${cap + 1}`;
