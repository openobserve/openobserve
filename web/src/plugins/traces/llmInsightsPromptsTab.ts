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

// The Prompts tab: runtime behavior of each prompt name, version and label, read from model-call spans.

import { quoteStream } from "@/composables/firstEvent/confirmQuery";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { unpricedTokensSum } from "./llmAttribution";
import {
  andScope,
  isSet,
  limitRanked,
  MODEL_CALL_SPANS,
  type StreamColumns,
} from "./llmInsightsTabs";

const NAME = "gen_ai_prompt_name";
// A version an SDK sent as a number lands in a numeric column; reading it as text works either way.
export const VERSION = "CAST(gen_ai_prompt_version AS VARCHAR)";
const LABEL = "gen_ai_prompt_label";
const COST = "gen_ai_usage_cost";
const TOKENS = "gen_ai_usage_total_tokens";

const REQUIRED = [
  NAME,
  "trace_id",
  "gen_ai_operation_name",
  "gen_ai_response_model",
  "gen_ai_usage_input_tokens",
  "gen_ai_usage_output_tokens",
  TOKENS,
  COST,
];

/** The attribute named in the tab's "not instrumented" text. */
export const PROMPT_ATTRIBUTES = "gen_ai.prompt.name";

export interface PromptColumns {
  version: boolean;
  label: boolean;
  costStatus: boolean;
}

/** Null when a required column is missing. */
export function promptColumns(cols: StreamColumns): PromptColumns | null {
  if (!REQUIRED.every((c) => cols.has(c))) return null;
  return {
    version: cols.has("gen_ai_prompt_version"),
    label: cols.has(LABEL),
    costStatus: cols.has("gen_ai_usage_cost_status"),
  };
}

/** Model calls that name a prompt: the spans every prompt figure counts. */
export const PROMPT_SPANS = `${MODEL_CALL_SPANS} AND ${isSet(NAME)}`;
/** A model call fails when its span does. */
export const PROMPT_ERROR_SQL = "span_status = 'ERROR'";

const count = (predicate: string) => `SUM(CASE WHEN ${predicate} THEN 1 ELSE 0 END)`;

/** One row over every model call: how many name a prompt, and the distinct prompts and versions. */
export function promptCoverageSql(stream: string, scope: string, pc: PromptColumns): string {
  const named = (expr: string) => `CASE WHEN ${isSet(NAME)} THEN ${expr} END`;
  return (
    `SELECT COUNT(*) AS calls, ${count(isSet(NAME))} AS prompt_calls, ` +
    `approx_distinct(${named(NAME)}) AS prompts` +
    (pc.version
      ? `, approx_distinct(${named(`${NAME} || '@' || COALESCE(${VERSION}, '')`)}) AS versions`
      : "") +
    ` FROM ${quoteStream(stream)} WHERE ${MODEL_CALL_SPANS}${andScope(scope)}`
  );
}

export interface PromptCoverage {
  calls: number;
  promptCalls: number;
  prompts: number;
  /** Null without the version column. */
  versions: number | null;
}

const num = (value: unknown) => Number(value) || 0;
/** A number, or null when nothing reported it. */
const maybe = (value: unknown) =>
  value === null || value === undefined || value === "" || !Number.isFinite(Number(value))
    ? null
    : Number(value);

export function toPromptCoverage(
  hit: Record<string, unknown> | undefined,
  pc: PromptColumns,
): PromptCoverage {
  return {
    calls: num(hit?.calls),
    promptCalls: num(hit?.prompt_calls),
    prompts: num(hit?.prompts),
    versions: pc.version ? num(hit?.versions) : null,
  };
}

/** The row key's expressions; an absent column is the empty value, never named. */
function keyColumns(pc: PromptColumns): Array<[alias: string, expr: string | null]> {
  return [
    ["prompt", NAME],
    ["prompt_version", pc.version ? `COALESCE(${VERSION}, '')` : null],
    ["prompt_label", pc.label ? `COALESCE(${LABEL}, '')` : null],
  ];
}

/** One row per prompt name, version and label, by requests. */
export function promptTableSql(stream: string, scope: string, pc: PromptColumns): string {
  const keys = keyColumns(pc);
  const measures = [
    "COUNT(*) AS requests",
    `${count(PROMPT_ERROR_SQL)} AS errors`,
    "approx_percentile_cont(duration, 0.95) AS p95_us",
    "AVG(gen_ai_usage_input_tokens) AS input_mean",
    "AVG(gen_ai_usage_output_tokens) AS output_mean",
    `COALESCE(SUM(${COST}), 0) AS cost`,
    `COALESCE(SUM(${TOKENS}), 0) AS tokens`,
    `${unpricedTokensSum(pc.costStatus)} AS unpriced`,
    "MIN(_timestamp) AS first_seen",
    "MAX(_timestamp) AS last_seen",
  ];
  const grouped = keys.filter(([, expr]) => expr).map(([, expr]) => expr);
  return limitRanked(
    `SELECT ${keys.map(([alias, expr]) => `${expr ?? "''"} AS ${alias}`).join(", ")}, ` +
      `${measures.join(", ")} FROM ${quoteStream(stream)} ` +
      `WHERE ${PROMPT_SPANS}${andScope(scope)} GROUP BY ${grouped.join(", ")} ` +
      `ORDER BY requests DESC, ${keys.map(([alias]) => alias).join(", ")}`,
  );
}

export interface PromptRow {
  key: string;
  prompt: string;
  /** "" when the calls report none. */
  version: string;
  label: string;
  requests: number;
  errors: number;
  /** Failed share of requests, 0–100. */
  errorRate: number;
  /** Span duration, µs. */
  p95Us: number | null;
  /** Null when no call reported the tokens. */
  inputMean: number | null;
  outputMean: number | null;
  cost: number;
  tokens: number;
  unpriced: number;
  firstSeen: number;
  lastSeen: number;
}

export function toPromptRows(hits: Array<Record<string, unknown>>): PromptRow[] {
  return hits.map((h) => {
    const prompt = String(h.prompt ?? "");
    const version = String(h.prompt_version ?? "");
    const label = String(h.prompt_label ?? "");
    const requests = num(h.requests);
    const errors = num(h.errors);
    return {
      key: JSON.stringify([prompt, version, label]),
      prompt,
      version,
      label,
      requests,
      errors,
      errorRate: requests > 0 ? (100 * errors) / requests : 0,
      p95Us: maybe(h.p95_us),
      inputMean: maybe(h.input_mean),
      outputMean: maybe(h.output_mean),
      cost: num(h.cost),
      tokens: num(h.tokens),
      unpriced: num(h.unpriced),
      firstSeen: num(h.first_seen),
      lastSeen: num(h.last_seen),
    };
  });
}

/** Exactly the spans a row counted: an empty version or label matches the calls that report none. */
export function promptSpanSql(
  row: Pick<PromptRow, "prompt" | "version" | "label">,
  pc: PromptColumns,
): string {
  const keyed = (expr: string, value: string) =>
    value ? `${expr} = ${sqlLiteral(value)}` : `(${expr} IS NULL OR ${expr} = '')`;
  return [
    PROMPT_SPANS,
    `${NAME} = ${sqlLiteral(row.prompt)}`,
    ...(pc.version ? [keyed(VERSION, row.version)] : []),
    ...(pc.label ? [keyed(LABEL, row.label)] : []),
  ].join(" AND ");
}

/** The distinct prompt names of the rows, in row order (most requests first). */
export const promptNames = (rows: PromptRow[], limit = 10): string[] =>
  [...new Set(rows.map((r) => r.prompt))].slice(0, limit);

/** The Prompts page entry with this name, when exactly one prompt has it. */
export function managedPrompt<P extends { name: string; entityId: string }>(
  prompts: readonly P[],
  name: string,
): P | null {
  const matches = prompts.filter((p) => p.name === name);
  return matches.length === 1 ? matches[0] : null;
}

/** A stored version number, or null for a label-only or non-numeric version. */
export function promptVersionNumber(version: string): number | null {
  const n = Number(version);
  return version && Number.isInteger(n) && n >= 1 ? n : null;
}
