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
import { scoreConfigsWithoutHealthyThreshold } from "./experimentHealthyThreshold";

const score = (scoreConfigId: string | null, canAffectOutcome = false) => ({
  kind: "score" as const,
  scoreConfigId,
  canAffectOutcome,
});
const latency = { kind: "latency" as const, scoreConfigId: null, canAffectOutcome: true };

describe("scoreConfigsWithoutHealthyThreshold", () => {
  it("names each score config once when no score has a threshold", () => {
    // Cost and latency can always vote, but they are opt-in, so they do not rescue the default.
    expect(
      scoreConfigsWithoutHealthyThreshold([
        score("recall"),
        latency,
        score("cache_tokens"),
        score("recall"),
        score(null),
      ]),
    ).toEqual(["recall", "cache_tokens"]);
  });

  it("has nothing to fix when one score can already decide the outcome", () => {
    expect(scoreConfigsWithoutHealthyThreshold([score("recall"), score("quality", true)])).toBe(
      null,
    );
  });

  it("has nothing to fix when the runs carry no scores", () => {
    expect(scoreConfigsWithoutHealthyThreshold([latency])).toBe(null);
    expect(scoreConfigsWithoutHealthyThreshold([])).toBe(null);
  });
});
