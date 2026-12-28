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

import { describe, expect, it } from "vitest";
import {
  scoreConfigsWithoutHealthyThreshold,
  type ScoreDimension,
} from "./experimentHealthyThreshold";

const score = (scoreConfigId: string | null, canAffectOutcome = false): ScoreDimension => ({
  kind: "score" as const,
  scoreConfigId,
  canAffectOutcome,
});
const latency: ScoreDimension = { kind: "latency", scoreConfigId: null, canAffectOutcome: true };
const row = (...dimensions: ScoreDimension[]) => ({ dimensions });

describe("scoreConfigsWithoutHealthyThreshold", () => {
  it("names each score config once across rows when no score has a threshold", () => {
    // Cost and latency can always vote, but they are opt-in, so they do not rescue the default.
    expect(
      scoreConfigsWithoutHealthyThreshold([
        { dimensions: [score("recall"), latency, score(null)] },
        { dimensions: [score("cache_tokens"), score("recall")] },
      ]),
    ).toEqual(["recall", "cache_tokens"]);
  });

  it("has nothing to fix when a score in any row can already decide the outcome", () => {
    expect(
      scoreConfigsWithoutHealthyThreshold([row(score("recall")), row(score("quality", true))]),
    ).toBe(null);
  });

  it("has nothing to fix when the runs carry no scores", () => {
    expect(scoreConfigsWithoutHealthyThreshold([row(latency)])).toBe(null);
    expect(scoreConfigsWithoutHealthyThreshold([])).toBe(null);
  });
});
