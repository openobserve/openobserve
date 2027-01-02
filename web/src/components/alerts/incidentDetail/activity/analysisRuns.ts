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

export interface AnalysisRunEvent {
  timestamp: number;
  type: string;
}

const ANALYSIS_TYPES = new Set([
  "ai_analysis_begin",
  "ai_analysis_complete",
  "ai_analysis_failed",
  "ai_analysis_cancelled",
  "ai_analysis_steered",
  "ai_analysis_needs_input",
]);
const RUN_END_TYPES = new Set([
  "ai_analysis_complete",
  "ai_analysis_failed",
  "ai_analysis_cancelled",
]);

export const isAnalysisType = (type: string) => ANALYSIS_TYPES.has(type);

/**
 * Each analysis run's events under one key, from its begin to its end; a step with no open run starts one.
 * A begin while a run is open marks that run replaced: the server ends it without an end event.
 */
export function analysisRuns<E extends AnalysisRunEvent>(events: readonly E[]) {
  const keys = new Map<E, string>();
  const replaced = new Set<string>();
  let open: string | null = null;
  for (const event of events) {
    if (!isAnalysisType(event.type)) continue;
    const begins = event.type === "ai_analysis_begin";
    if (begins && open !== null) replaced.add(open);
    if (begins || open === null) open = `run-${event.timestamp}`;
    keys.set(event, open);
    if (RUN_END_TYPES.has(event.type)) open = null;
  }
  return { keys, replaced };
}
