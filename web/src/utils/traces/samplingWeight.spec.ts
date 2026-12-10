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
  SAMPLING_WEIGHT_COLUMN,
  samplingWeight,
  weightedAvgDuration,
  weightedCount,
  weightedPercentile,
  weightedTotal,
} from "./samplingWeight";

const W = "COALESCE(o2_sampling_adjusted_count, 1)";

describe("samplingWeight", () => {
  it("weights a span by its adjusted count and by 1 when ingest wrote none", () => {
    expect(SAMPLING_WEIGHT_COLUMN).toBe("o2_sampling_adjusted_count");
    expect(samplingWeight()).toBe(W);
    expect(samplingWeight("c.")).toBe("COALESCE(c.o2_sampling_adjusted_count, 1)");
  });

  it("keeps today's SQL text without a weight", () => {
    expect(weightedCount("(p)")).toBe("COUNT(*) FILTER (WHERE (p))");
    expect(weightedTotal()).toBe("count(*)");
    expect(weightedAvgDuration("(p)")).toBe("AVG(CASE WHEN (p) THEN duration END)");
    expect(weightedPercentile("duration", 0.95)).toBe("approx_percentile_cont(duration, 0.95)");
  });

  it("sums weights, reads 0 for an empty filter and returns a whole number", () => {
    expect(weightedCount("(p)", W)).toBe(
      `CAST(ROUND(COALESCE(SUM(${W}) FILTER (WHERE (p)), 0)) AS BIGINT)`,
    );
    expect(weightedTotal(W)).toBe(`CAST(ROUND(SUM(${W})) AS BIGINT)`);
  });

  it("weights the mean and the percentiles", () => {
    expect(weightedAvgDuration("(p)", W)).toBe(
      `SUM(CAST(duration AS DOUBLE) * ${W}) FILTER (WHERE (p)) / SUM(${W}) FILTER (WHERE (p))`,
    );
    expect(weightedPercentile("c.duration", 0.99, W)).toBe(
      `approx_percentile_cont_with_weight(c.duration, ${W}, 0.99)`,
    );
  });
});
