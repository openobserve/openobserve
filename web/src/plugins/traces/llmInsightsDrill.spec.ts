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

import { describe, it, expect } from "vitest";
import {
  addSearchClause,
  equalsClause,
  searchFilterSql,
  traceListSql,
  traceRowTimeFormat,
  type TraceListSelection,
} from "./llmInsightsDrill";
import { autoHistogramBucketMicros } from "./config/llmInsightsPanels";
import { traceUsageSum } from "./llmAttribution";

const HOUR = 3_600_000_000;

describe("insights search filter", () => {
  it("narrows by trace, so a model filter keeps the trace's tool spans", () => {
    expect(searchFilterSql("default", " gen_ai_response_model = 'gpt-4o' ")).toBe(
      `trace_id IN (SELECT trace_id FROM "default" WHERE (gen_ai_response_model = 'gpt-4o'))`,
    );
    expect(searchFilterSql("s", "  ")).toBe("");
  });

  it("adds a clicked value as a quoted clause, once", () => {
    const clause = equalsClause("user", "o'k");
    expect(clause).toBe("user_id = 'o''k'");
    expect(addSearchClause("", clause)).toBe(clause);
    expect(addSearchClause("a = 1", clause)).toBe("a = 1 and user_id = 'o''k'");
    expect(addSearchClause("a = 1 and user_id = 'o''k'", clause)).toBe(
      "a = 1 and user_id = 'o''k'",
    );
  });

  it("wraps a search with an OR so the clause narrows all of it", () => {
    expect(addSearchClause("a = 1 OR b = 2", "c = 3")).toBe("(a = 1 OR b = 2) and c = 3");
  });
});

describe("traceListSql", () => {
  it("selects the traces that have the clicked series", () => {
    const sql = traceListSql(
      "s",
      { startTime: 0, endTime: 1, seriesSql: "gen_ai_response_model", seriesValue: "m" },
      "gen_ai_agent_name = 'a'",
    );
    expect(sql).toContain("WHERE gen_ai_agent_name = 'a' GROUP BY trace_id HAVING");
    expect(sql).toContain(
      "HAVING max(CASE WHEN gen_ai_response_model = 'm' THEN 1 ELSE 0 END) = 1",
    );
    expect(sql).toMatch(/ORDER BY ts DESC LIMIT 50$/);
  });

  // The tool's own span must be the one that errored, not any span of a trace calling it.
  it("needs one span that is both the series and errored", () => {
    const sql = traceListSql(
      "s",
      {
        startTime: 0,
        endTime: 1,
        seriesSql: "gen_ai_tool_name",
        seriesValue: "grep",
        errored: true,
      },
      "",
    );
    expect(sql).toContain(
      "HAVING max(CASE WHEN gen_ai_tool_name = 'grep' AND span_status = 'ERROR' THEN 1 ELSE 0 END) = 1",
    );
    expect(sql).not.toContain("AND max(");
  });

  it("selects the errored traces when there is no series", () => {
    const sql = traceListSql("s", { startTime: 0, endTime: 1, errored: true }, "");
    expect(sql).toContain("HAVING max(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) = 1");
  });

  it("selects the traces without an errored span (the OK part of a bar)", () => {
    const sql = traceListSql("s", { startTime: 0, endTime: 1, errored: false }, "");
    expect(sql).toContain("HAVING max(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) = 0");
  });

  it("keeps only the traces that start in the clicked bucket, judged over the whole window", () => {
    const sql = traceListSql(
      "s",
      { startTime: 0, endTime: 100, errored: true, startedFrom: 10, startedTo: 20 },
      "",
    );
    expect(sql).toContain(
      "HAVING max(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) = 1 AND MIN(_timestamp) >= 10 AND MIN(_timestamp) < 20",
    );
  });

  it("has no HAVING for a whole-window list", () => {
    expect(traceListSql("s", { startTime: 0, endTime: 1 }, "")).not.toContain("HAVING");
  });

  // A panel that reads LLM spans only: the list has to judge each trace by those spans, or a
  // mixed stream's other traces and a plain child span's error would list what the bar did not count.
  describe("for a panel that counts LLM spans only", () => {
    const llm = "gen_ai_operation_name IS NOT NULL";
    const having = (sel: Partial<TraceListSelection>) =>
      traceListSql("s", { startTime: 0, endTime: 100, llmSpans: true, ...sel }, "").match(
        /HAVING (.*) ORDER BY/,
      )?.[1];

    it("lists the traces that hold an LLM span (a tokens bar)", () => {
      expect(having({})).toBe(`max(CASE WHEN ${llm} THEN 1 ELSE 0 END) = 1`);
    });

    it("fails a trace only by an errored LLM span (the errored part of a traces bar)", () => {
      expect(having({ errored: true })).toBe(
        `max(CASE WHEN ${llm} AND span_status = 'ERROR' THEN 1 ELSE 0 END) = 1`,
      );
    });

    it("keeps an LLM trace whose only error is on a plain span in the OK part", () => {
      expect(having({ errored: false })).toBe(
        `max(CASE WHEN ${llm} THEN 1 ELSE 0 END) = 1 AND ` +
          `max(CASE WHEN ${llm} AND span_status = 'ERROR' THEN 1 ELSE 0 END) = 0`,
      );
    });

    it("dates a trace by its first LLM span, as the chart bins it", () => {
      const first = `MIN(_timestamp) FILTER (WHERE ${llm})`;
      expect(having({ errored: true, startedFrom: 10, startedTo: 20 })).toBe(
        `max(CASE WHEN ${llm} AND span_status = 'ERROR' THEN 1 ELSE 0 END) = 1 AND ` +
          `${first} >= 10 AND ${first} < 20`,
      );
    });

    // An LLM trace whose only error is on a plain span is listed as OK, so its row says OK too.
    it("shows a row as failed only for an errored LLM span", () => {
      const errorSpans = (sel: TraceListSelection) =>
        traceListSql("s", sel, "").match(/, (sum\(.*\)) AS error_spans/)?.[1];
      expect(errorSpans({ startTime: 0, endTime: 1, llmSpans: true })).toBe(
        `sum(CASE WHEN ${llm} AND span_status = 'ERROR' THEN 1 ELSE 0 END)`,
      );
      expect(errorSpans({ startTime: 0, endTime: 1 })).toBe(
        "sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END)",
      );
    });

    it("needs the Top errors message on an errored LLM span, as the row counted", () => {
      expect(having({ seriesSql: "msg", seriesValue: "timeout", errored: true })).toBe(
        `max(CASE WHEN msg = 'timeout' AND ${llm} AND span_status = 'ERROR' THEN 1 ELSE 0 END) = 1`,
      );
    });
  });

  // The drawer costs a trace as the tiles do, agent-only traces included.
  it("costs each trace by the per-trace usage rule", () => {
    const sql = traceListSql("s", { startTime: 0, endTime: 1 }, "gen_ai_agent_name = 'a'");
    expect(sql).not.toContain("SUM(gen_ai_usage_cost)");
    expect(sql).toContain(`${traceUsageSum("gen_ai_usage_cost")} AS cost`);
    expect(sql).toContain(`FROM "s" WHERE gen_ai_agent_name = 'a' GROUP BY trace_id`);
    expect(traceListSql("s", { startTime: 0, endTime: 1 }, "")).toContain(
      `FROM "s" GROUP BY trace_id`,
    );
  });

  it("lists only agent-span-only traces for the cost trend's unattributed series", () => {
    const sql = traceListSql("s", { startTime: 0, endTime: 1, agentOnly: true }, "");
    expect(sql).toMatch(/HAVING CASE WHEN COALESCE\(SUM\(.*\), 0\) = 0 THEN .* > 0/);
    expect(sql).toContain("gen_ai_operation_name = 'invoke_agent' THEN gen_ai_usage_cost");
  });
});

describe("traceRowTimeFormat", () => {
  // 2026-11-05 22:00 UTC, in µs.
  const t0 = Date.UTC(2026, 10, 5, 22) * 1000;
  it("dates the rows when the window spans more than one calendar day", () => {
    expect(traceRowTimeFormat({ startTime: t0, endTime: t0 + HOUR }, "UTC")).toBe("HH:mm:ss");
    expect(traceRowTimeFormat({ startTime: t0, endTime: t0 + 3 * HOUR }, "UTC")).toBe(
      "MMM d, HH:mm",
    );
    expect(traceRowTimeFormat({ startTime: t0, endTime: t0 + 7 * 24 * HOUR }, "UTC")).toBe(
      "MMM d, HH:mm",
    );
  });
});

describe("autoHistogramBucketMicros", () => {
  it("mirrors the backend's auto histogram widths", () => {
    expect(autoHistogramBucketMicros(0, 24 * HOUR)).toBe(HOUR);
    expect(autoHistogramBucketMicros(0, 3 * HOUR)).toBe(60_000_000);
    expect(autoHistogramBucketMicros(0, 15 * 60_000_000)).toBe(10_000_000);
    expect(autoHistogramBucketMicros(0, 30 * 24 * HOUR)).toBe(12 * HOUR);
  });
});
