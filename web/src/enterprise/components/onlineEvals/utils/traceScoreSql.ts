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

import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { latestScoresFromSql } from "./latestScoreSql";

export type TraceScoreScope = "span" | "trace";

/** Rows are already one per evaluation, so the cap only guards the payload; a trace's every step must fit under it. */
export const TRACE_SCORES_LIMIT = 10000;
const SPAN_SCORES_LIMIT = 100;

/** Past this many evaluations the key list makes the SQL too long, so every score in the window is ranked instead. */
export const MAX_LISTED_KEYS = 1000;

export const targetScoresLimit = (scope: TraceScoreScope): number =>
  scope === "trace" ? TRACE_SCORES_LIMIT : SPAN_SCORES_LIMIT;

const targetFilter = (scope: TraceScoreScope, targetId: string): string =>
  `CAST(${scope === "span" ? "span_id" : "trace_id"} AS VARCHAR) = ${sqlLiteral(targetId)}`;

/** The evaluation keys of one target. No ranking here, so the engine can use the `trace_id` index. */
export function buildTargetScoreKeysSql(scope: TraceScoreScope, targetId: string): string {
  return [
    "SELECT evaluation_key",
    'FROM "_llm_scores"',
    `WHERE ${targetFilter(scope, targetId)}`,
    `LIMIT ${TRACE_SCORES_LIMIT}`,
  ].join("\n");
}

/** Matches every version of the evaluations in `keyRows`, whichever trace it names; null when they cannot be listed. */
export function scoreCandidatesSql(keyRows: { evaluation_key?: unknown }[]): string | null {
  const keys = new Set(keyRows.map((row) => String(row.evaluation_key ?? "")));
  const keyless = keys.delete("");
  if (keyRows.length >= TRACE_SCORES_LIMIT || keys.size > MAX_LISTED_KEYS) return null;
  const listed = keys.size
    ? [`CAST(evaluation_key AS VARCHAR) IN (${[...keys].map(sqlLiteral).join(", ")})`]
    : [];
  // A row without a key ranks under a derived "legacy…" one, which any such row or a stored key of that text can share.
  const legacy =
    keyless || [...keys].some((key) => key.startsWith("legacy"))
      ? [
          "NULLIF(CAST(evaluation_key AS VARCHAR), '') IS NULL",
          "CAST(evaluation_key AS VARCHAR) LIKE 'legacy%'",
        ]
      : [];
  return [...listed, ...legacy].join(" OR ");
}

/** The same `_llm_scores` records Quality aggregates, narrowed to one span or to every span and run score of a trace. */
export function buildTargetScoresSql(
  scope: TraceScoreScope,
  targetId: string,
  candidates: string | null = null,
): string {
  // `*` because older streams lack optional columns such as output_span_id, and naming one fails the query.
  return [
    "SELECT *",
    `FROM ${latestScoresFromSql(targetFilter(scope, targetId), candidates)}`,
    "ORDER BY _timestamp DESC",
    `LIMIT ${targetScoresLimit(scope)}`,
  ].join("\n");
}
