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

/** The same `_llm_scores` records Quality aggregates, narrowed to one span or to every span and run score of a trace. */
export function buildTargetScoresSql(scope: TraceScoreScope, targetId: string): string {
  const column = scope === "span" ? "span_id" : "trace_id";
  const where = `CAST(${column} AS VARCHAR) = ${sqlLiteral(targetId)}`;
  // `*` because older streams lack optional columns such as output_span_id, and naming one fails the query.
  return [
    "SELECT *",
    `FROM ${latestScoresFromSql(where)}`,
    "ORDER BY _timestamp DESC",
    `LIMIT ${scope === "trace" ? TRACE_SCORES_LIMIT : SPAN_SCORES_LIMIT}`,
  ].join("\n");
}
