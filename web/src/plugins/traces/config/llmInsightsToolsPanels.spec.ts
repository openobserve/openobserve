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
import { EXECUTE_TOOL_SPANS, TAB_ROWS } from "../llmInsightsTabs";
import { MCP_CALL } from "../llmSkillMcpUsage";
import { failureSql } from "./llmInsightsModelsPanels";
import {
  TOOLS_REQUIRED,
  toolFailureSpanSql,
  toolFailuresSql,
  toolKinds,
  toolKindSql,
  toolRowSpanSql,
  toolsCoverageSql,
  toolSourceSql,
  toolsPanels,
  toolTableSql,
  toToolFailureRows,
  toToolRows,
  toToolsCoverage,
  type ToolKindFilter,
} from "./llmInsightsToolsPanels";

const REQUIRED = TOOLS_REQUIRED.map(([column]) => column);
const OPTIONAL = [
  "mcp_method_name",
  "span_kind",
  "gen_ai_skill_name",
  "error_type",
  "status_message",
];
const MIN = new Set(REQUIRED);
const ALL = new Set([...REQUIRED, ...OPTIONAL]);
const NAMED = `(gen_ai_tool_name IS NOT NULL AND gen_ai_tool_name != '')`;

const statements = (cols: Set<string>) => {
  const panels = toolsPanels(cols);
  return [
    toolsCoverageSql("s", "", cols),
    ...(["all", ...toolKinds(cols)] as ToolKindFilter[]).map((k) => toolTableSql("s", "", cols, k)),
    toolFailuresSql("s", "", cols),
    toolRowSpanSql({ tool: "t", kind: "function" }, cols),
    panels.calls.query.sql,
    panels.p95.query.sql,
  ];
};

describe("column gating", () => {
  it("never names an optional column the stream lacks", () => {
    for (const sql of statements(MIN)) {
      for (const col of OPTIONAL) expect(sql).not.toContain(col);
    }
  });

  it("reads each optional column once the stream has it", () => {
    const all = statements(ALL).join("\n");
    for (const col of OPTIONAL) expect(all).toContain(col);
  });

  it("offers only the kinds the stream can tell apart", () => {
    expect(toolKinds(MIN)).toEqual(["function"]);
    expect(toolKinds(ALL)).toEqual(["mcp", "skill", "function"]);
  });
});

describe("tool source and kind", () => {
  it("counts MCP client calls as tools when the MCP column exists", () => {
    expect(toolSourceSql(MIN)).toBe(`${EXECUTE_TOOL_SPANS} AND ${NAMED}`);
    expect(toolSourceSql(ALL)).toBe(`(${EXECUTE_TOOL_SPANS} OR ${MCP_CALL}) AND ${NAMED}`);
  });

  it("builds the kind from the present columns, a skill winning over MCP", () => {
    expect(toolKindSql(MIN)).toBe("'function'");
    expect(toolKindSql(new Set([...REQUIRED, "mcp_method_name"]))).toBe(
      `CASE WHEN ${MCP_CALL} THEN 'mcp' ELSE 'function' END`,
    );
    expect(toolKindSql(ALL)).toBe(
      `CASE WHEN (gen_ai_skill_name IS NOT NULL AND gen_ai_skill_name != '') THEN 'skill' WHEN ${MCP_CALL} THEN 'mcp' ELSE 'function' END`,
    );
  });

  // DataFusion reads `GROUP BY 0` as a column position, which fails the whole query.
  it("never groups by a constant a missing column leaves", () => {
    expect(toolFailuresSql("s", "", MIN)).toContain("GROUP BY gen_ai_tool_name ORDER BY");
    expect(toolTableSql("s", "", MIN, "all")).toContain("GROUP BY trace_id, gen_ai_tool_name)");
  });

  it("filters the table by kind, and only when a kind is picked", () => {
    const kind = toolKindSql(ALL);
    expect(toolTableSql("s", "", ALL, "all")).not.toContain(`${kind} = '`);
    const mcp = toolTableSql("s", "", ALL, "mcp");
    // Both the span and the per-trace halves are filtered.
    expect(mcp.split(`AND ${kind} = 'mcp'`).length).toBe(3);
    expect(mcp).toMatch(new RegExp(`LIMIT ${TAB_ROWS + 1}$`));
  });
});

describe("rows and the — rule", () => {
  it("maps calls per trace and a tool that never failed", () => {
    const [row] = toToolRows([
      {
        tool: "bash",
        kind: "function",
        calls: 30,
        failures: 3,
        p50: 1000,
        p95: 5000,
        traces: 12,
        max_per_trace: 7,
        last_failure: null,
      },
    ]);
    expect(row).toMatchObject({
      key: "bash|function",
      failureRate: 10,
      callsPerTrace: 2.5,
      maxPerTrace: 7,
      lastFailure: undefined,
    });
  });

  it("reads kind shares only from present columns", () => {
    const hit = {
      spans: 200,
      tools: 9,
      mcp_spans: 50,
      skill_spans: 20,
      mcp_tools: 3,
      skill_tools: 2,
      function_tools: 4,
    };
    expect(toToolsCoverage(hit, MIN)).toEqual({
      spans: 200,
      tools: 9,
      mcpShare: undefined,
      skillShare: undefined,
      toolsByKind: { all: 9, function: 4 },
    });
    expect(toToolsCoverage(hit, ALL)).toMatchObject({
      mcpShare: 25,
      skillShare: 10,
      toolsByKind: { all: 9, mcp: 3, skill: 2, function: 4 },
    });
  });

  it("maps a failure row, typed or by message", () => {
    const [typed, untyped] = toToolFailureRows([
      { tool: "run_sql", kind: "mcp", label: "timeout", by_type: 1, failures: 4, traces: 3 },
      { tool: "run_sql", kind: "mcp", label: "", by_type: 0, failures: 1, traces: 1 },
    ]);
    expect(typed).toMatchObject({ byType: true, label: "timeout", failures: 4 });
    expect(untyped.byType).toBe(false);
    expect(typed.key).not.toBe(untyped.key);
  });
});

describe("row drills select exactly the counted spans", () => {
  it("a tool row: that tool's calls of that kind", () => {
    expect(toolRowSpanSql({ tool: "it's", kind: "mcp" }, ALL)).toBe(
      `${toolSourceSql(ALL)} AND gen_ai_tool_name = 'it''s' AND ${toolKindSql(ALL)} = 'mcp'`,
    );
  });

  it("a failure row: that tool's failures of that error.type", () => {
    const row = toToolFailureRows([
      { tool: "bash", kind: "function", label: "exit_1", by_type: 1, failures: 1, traces: 1 },
    ])[0];
    expect(toolFailureSpanSql(row, ALL)).toBe(
      `${toolRowSpanSql(row, ALL)} AND ${failureSql(ALL)} AND error_type = 'exit_1'`,
    );
  });
});
