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
import insights from "./insights-metrics.json";

const panels = insights.tabs.flatMap((tab) => tab.panels) as any[];
const panel = (id: string) => panels.find((p) => p.id === id);

describe("insights-metrics execution time", () => {
  it("never shows the query window (end_time - start_time) as an execution time", () => {
    const shown = panels.filter((p) => p.id !== "Panel_Alert_Volume");
    for (const p of shown) expect(p.queries[0].query).not.toContain("end_time - start_time");
  });

  it.each(["Panel_Avg_Duration_Metric", "Panel_Execution_Duration"])(
    "%s averages the evaluation time, in seconds",
    (id) => {
      expect(panel(id).queries[0].query).toContain("AVG(evaluation_took_in_secs)");
      expect(panel(id).config.unit).toBe("seconds");
    },
  );
});
