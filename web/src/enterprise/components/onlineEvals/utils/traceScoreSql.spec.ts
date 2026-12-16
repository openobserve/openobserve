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
import { TRACE_SCORES_LIMIT, buildTargetScoresSql } from "./traceScoreSql";

describe("buildTargetScoresSql", () => {
  it("reads a whole trace up to the trace cap, so a long run keeps its oldest steps' scores", () => {
    const sql = buildTargetScoresSql("trace", "t-1");
    expect(sql).toContain("CAST(trace_id AS VARCHAR) = 't-1'");
    expect(sql).toContain(`LIMIT ${TRACE_SCORES_LIMIT}`);
    expect(TRACE_SCORES_LIMIT).toBeGreaterThan(1000);
  });

  it("keeps the small cap for one span", () => {
    const sql = buildTargetScoresSql("span", "s-1");
    expect(sql).toContain("CAST(span_id AS VARCHAR) = 's-1'");
    expect(sql).toMatch(/LIMIT 100$/);
  });
});
