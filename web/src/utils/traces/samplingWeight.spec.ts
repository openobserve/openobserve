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
  SAMPLING_WEIGHT,
  SAMPLING_WEIGHT_COLUMN,
  weightedAvgDuration,
  weightedCount,
  weightedPercentile,
} from "./samplingWeight";

describe("samplingWeight", () => {
  it("weights a span by its adjusted count and by 1 when ingest wrote none", () => {
    expect(SAMPLING_WEIGHT_COLUMN).toBe("o2_sampling_adjusted_count");
    expect(SAMPLING_WEIGHT).toBe("COALESCE(o2_sampling_adjusted_count, 1)");
  });

  it("keeps today's SQL text for unweighted streams", () => {
    expect(weightedCount("(p)", false)).toBe("COUNT(*) FILTER (WHERE (p))");
    expect(weightedAvgDuration("(p)", false)).toBe("AVG(CASE WHEN (p) THEN duration END)");
    expect(weightedPercentile("(p)", 0.95, false)).toBe(
      "approx_percentile_cont(CASE WHEN (p) THEN duration END, 0.95)",
    );
  });

  it("sums weights, reads 0 for an empty group and returns a whole number", () => {
    expect(weightedCount("(p)", true)).toBe(
      "CAST(ROUND(COALESCE(SUM(COALESCE(o2_sampling_adjusted_count, 1)) FILTER (WHERE (p)), 0)) AS BIGINT)",
    );
  });

  it("weights the mean and the percentiles", () => {
    expect(weightedAvgDuration("(p)", true)).toBe(
      "SUM(CAST(duration AS DOUBLE) * COALESCE(o2_sampling_adjusted_count, 1)) FILTER (WHERE (p)) " +
        "/ SUM(COALESCE(o2_sampling_adjusted_count, 1)) FILTER (WHERE (p))",
    );
    expect(weightedPercentile("(p)", 0.99, true)).toBe(
      "approx_percentile_cont_with_weight(CASE WHEN (p) THEN duration END, COALESCE(o2_sampling_adjusted_count, 1), 0.99)",
    );
  });
});
