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

import type { ExperimentComparisonDimension } from "@/services/llm-experiments.service";

export type ScoreDimension = Pick<
  ExperimentComparisonDimension,
  "kind" | "canAffectOutcome" | "scoreConfigId"
>;

/**
 * The score configs to give a healthy threshold when no score can decide a row's outcome,
 * or `null` when one already can (or the runs have no scores at all).
 */
export function scoreConfigsWithoutHealthyThreshold(
  rows: readonly { dimensions: readonly ScoreDimension[] }[],
): string[] | null {
  const configs = new Set<string>();
  let hasScore = false;
  for (const { dimensions } of rows) {
    for (const dimension of dimensions) {
      if (dimension.kind !== "score") continue;
      if (dimension.canAffectOutcome) return null;
      hasScore = true;
      if (dimension.scoreConfigId) configs.add(dimension.scoreConfigId);
    }
  }
  return hasScore ? [...configs] : null;
}
