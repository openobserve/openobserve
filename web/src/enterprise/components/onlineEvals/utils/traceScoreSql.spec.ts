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
  MAX_LISTED_KEYS,
  TRACE_SCORES_LIMIT,
  buildTargetScoreKeysSql,
  buildTargetScoresSql,
  scoreCandidatesSql,
} from "./traceScoreSql";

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

describe("scoreCandidatesSql", () => {
  it("lists each key once and escapes quotes", () => {
    expect(
      scoreCandidatesSql([
        { evaluation_key: "a" },
        { evaluation_key: "o'k" },
        { evaluation_key: "a" },
      ]),
    ).toBe("CAST(evaluation_key AS VARCHAR) IN ('a', 'o''k')");
  });

  it("keeps every row that can share a derived legacy key when the target has one", () => {
    const legacy =
      "NULLIF(CAST(evaluation_key AS VARCHAR), '') IS NULL OR CAST(evaluation_key AS VARCHAR) LIKE 'legacy%'";
    expect(scoreCandidatesSql([{}, { evaluation_key: "" }])).toBe(legacy);
    expect(scoreCandidatesSql([{ evaluation_key: null }, { evaluation_key: "a" }])).toBe(
      `CAST(evaluation_key AS VARCHAR) IN ('a') OR ${legacy}`,
    );
    for (const key of ["legacy:1", "legacy-row:1:trace"]) {
      expect(scoreCandidatesSql([{ evaluation_key: key }])).toBe(
        `CAST(evaluation_key AS VARCHAR) IN ('${key}') OR ${legacy}`,
      );
    }
  });

  it("gives up on a list that may be cut or is too long, so nothing is left out of the ranking", () => {
    const keys = (n: number) => Array.from({ length: n }, (_, i) => ({ evaluation_key: `k${i}` }));
    expect(MAX_LISTED_KEYS).toBe(1000);
    expect(scoreCandidatesSql(keys(1000))).not.toBeNull();
    expect(scoreCandidatesSql([...keys(1000), {}])).not.toBeNull();
    expect(scoreCandidatesSql(keys(1001))).toBeNull();
    expect(
      scoreCandidatesSql(
        Array.from({ length: TRACE_SCORES_LIMIT }, () => ({ evaluation_key: "k" })),
      ),
    ).toBeNull();
  });

  it("narrows the rows by key before ranking and by trace only after it", () => {
    const sql = buildTargetScoresSql("trace", "t-1", scoreCandidatesSql([{ evaluation_key: "a" }]));
    const rankAt = sql.indexOf("WHERE _latest_score_rank = 1");
    expect(sql.indexOf("trace_id")).toBeGreaterThan(rankAt);
    expect(sql).toMatch(
      /FROM "_llm_scores"\n\s+WHERE CAST\(evaluation_key AS VARCHAR\) IN \('a'\)/,
    );
  });

  it("escapes the target id in both steps", () => {
    for (const build of [buildTargetScoreKeysSql, buildTargetScoresSql]) {
      expect(build("trace", "t'1")).toContain("CAST(trace_id AS VARCHAR) = 't''1'");
    }
  });
});
