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
  toUsageCoverage,
  toUsageRows,
  usageColumns,
  usageCoverageSql,
  usageDimAvailable,
  usageFailureSql,
  usageSpanSql,
  usageSql,
  type UsageColumns,
  type UsageDim,
  type UsageSort,
} from "./llmSkillMcpUsage";
import { traceUsageSum } from "./llmAttribution";
import { searchFilterSql, traceListSql } from "./llmInsightsDrill";

const ALL: UsageColumns = {
  skillName: true,
  skillResource: true,
  skillSource: true,
  mcpMethod: true,
  toolName: true,
  serverAddress: true,
  serverPort: true,
  errorType: true,
};
const DIMS: UsageDim[] = ["skill", "mcpServer", "mcpTool"];
const SORTS: UsageSort[] = ["calls", "tokens"];
const FIXTURES = "../../../../tests/api-testing/fixtures/skill_mcp_usage";

const rows = (dim: UsageDim, sort: UsageSort, scope = "", cols = ALL) =>
  usageSql("s", dim, sort, scope, cols)!;

// Every statement the card can send for these columns.
const statements = (cols: UsageColumns) => [
  ...DIMS.filter((d) => usageDimAvailable(d, cols)).flatMap((d) => [
    ...SORTS.map((s) => rows(d, s, "", cols)),
    usageSpanSql(d, { skill: "a", server: "h:1", tool: "t" }, cols),
  ]),
  usageCoverageSql("s", "", cols),
];

describe("pinned SQL (run over _search by tests/ingest/test_skill_mcp_usage.py)", () => {
  const pinned: Record<string, () => string> = {
    skill_by_calls: () => usageSql("__STREAM__", "skill", "calls", "", ALL)!,
    skill_by_tokens: () => usageSql("__STREAM__", "skill", "tokens", "", ALL)!,
    mcp_server_by_calls: () => usageSql("__STREAM__", "mcpServer", "calls", "", ALL)!,
    mcp_server_by_tokens: () => usageSql("__STREAM__", "mcpServer", "tokens", "", ALL)!,
    mcp_tool_by_calls: () => usageSql("__STREAM__", "mcpTool", "calls", "", ALL)!,
    mcp_tool_by_tokens: () => usageSql("__STREAM__", "mcpTool", "tokens", "", ALL)!,
    coverage: () => usageCoverageSql("__STREAM__", "", ALL),
  };
  const scoped = searchFilterSql("__STREAM__", "gen_ai_operation_name = 'invoke_agent'");
  pinned.skill_scoped = () => usageSql("__STREAM__", "skill", "calls", scoped, ALL)!;
  pinned.coverage_scoped = () => usageCoverageSql("__STREAM__", scoped, ALL);
  // The trace list a row opens, as the drawer sends it.
  const drill = (dim: UsageDim, row: { skill?: string; server?: string; tool?: string }) => () =>
    traceListSql(
      "__STREAM__",
      {
        startTime: 0,
        endTime: 1,
        spanSql: usageSpanSql(dim, row, ALL),
        spanErrorSql: usageFailureSql(ALL),
      },
      "",
    );
  pinned.drill_skill_alpha = drill("skill", { skill: "alpha" });
  pinned.drill_skill_eps = drill("skill", { skill: "eps" });
  pinned.drill_mcp_tool_search = drill("mcpTool", {
    server: "mcp.example.com:443",
    tool: "search",
  });
  it.each(Object.keys(pinned))("%s", async (name) => {
    await expect(pinned[name]()).toMatchFileSnapshot(`${FIXTURES}/${name}.sql`);
  });
});

describe("usageColumns", () => {
  it("reads which optional columns the stream has", () => {
    expect(usageColumns([])).toEqual(Object.fromEntries(Object.keys(ALL).map((k) => [k, false])));
    const present = usageColumns([{ name: "gen_ai_skill_name" }, { name: "mcp_method_name" }, {}]);
    expect(present).toMatchObject({ skillName: true, mcpMethod: true });
    expect(present).toMatchObject({ skillResource: false, serverPort: false, errorType: false });
  });
});

describe("skill classification", () => {
  // A resource name makes a read, else execute_tool makes a load; anything else is `other`, never a load.
  it("counts a load only where the resource name is absent and the operation is execute_tool", () => {
    const sql = rows("skill", "calls");
    expect(sql).toContain(
      "SUM(CASE WHEN (gen_ai_skill_name IS NOT NULL AND gen_ai_skill_name != '') AND (gen_ai_skill_resource_name IS NULL OR gen_ai_skill_resource_name = '') AND gen_ai_operation_name = 'execute_tool' AND (span_status IS NULL",
    );
  });

  it("counts resource reads apart from loads, whatever their outcome", () => {
    const sql = rows("skill", "calls");
    expect(sql).toContain(
      "SUM(CASE WHEN (gen_ai_skill_name IS NOT NULL AND gen_ai_skill_name != '') AND (gen_ai_skill_resource_name IS NOT NULL AND gen_ai_skill_resource_name != '') THEN 1 ELSE 0 END) AS n_reads",
    );
    expect(sql).toContain("SUM(n_reads) AS reads");
    // A read is not a success or a failure: loads alone fill calls and failed.
    expect(sql).toMatch(/AND \(span_status IS NULL .*? AS n_ok, SUM\(CASE WHEN .*? AS n_failed, /);
    expect(rows("mcpTool", "calls")).not.toContain("reads");
  });

  it("keeps spans that are neither a read nor a load out of the rows, and counts them as other", () => {
    expect(rows("skill", "calls")).toContain(
      "AND ((gen_ai_skill_resource_name IS NOT NULL AND gen_ai_skill_resource_name != '') OR gen_ai_operation_name = 'execute_tool') GROUP BY",
    );
    const coverage = usageCoverageSql("s", "", ALL);
    expect(coverage).toContain(
      "AND (gen_ai_operation_name IS NULL OR gen_ai_operation_name != 'execute_tool')",
    );
    expect(coverage).toContain("AS skill_other");
  });

  it("treats a resource read without its resource name as a load when the column is absent", () => {
    const noResource = { ...ALL, skillResource: false };
    expect(usageSpanSql("skill", { skill: "a" }, noResource)).not.toContain(
      "gen_ai_skill_resource_name",
    );
    expect(rows("skill", "calls", "", noResource)).toContain(
      "SUM(CASE WHEN (gen_ai_skill_name IS NOT NULL AND gen_ai_skill_name != '') AND gen_ai_operation_name = 'execute_tool' AND (span_status",
    );
    expect(rows("skill", "calls", "", noResource)).toContain("AS n_reads");
  });
});

describe("failed spans", () => {
  it("fail on an ERROR status or an error type, and succeed only on neither", () => {
    const sql = rows("skill", "calls");
    expect(sql).toContain(
      "(span_status = 'ERROR' OR (error_type IS NOT NULL AND error_type != '')) THEN 1 ELSE 0 END) AS n_failed",
    );
    expect(sql).toContain(
      "AND (span_status IS NULL OR span_status != 'ERROR') AND (error_type IS NULL OR error_type = '') THEN 1 ELSE 0 END) AS n_ok",
    );
  });

  it("fall back to the status alone without an error_type column", () => {
    const sql = rows("mcpTool", "calls", "", { ...ALL, errorType: false });
    expect(sql).toContain("CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END");
    expect(sql).toContain(
      "SUM(CASE WHEN (span_status IS NULL OR span_status != 'ERROR') THEN 1 ELSE 0 END) AS n_ok",
    );
  });
});

describe("MCP tool calls", () => {
  it("count tools/call only, on spans whose kind is not SERVER (a missing kind passes)", () => {
    for (const sql of [rows("mcpServer", "calls"), rows("mcpTool", "calls")]) {
      expect(sql).toContain(
        "(mcp_method_name = 'tools/call' AND (span_kind IS NULL OR CAST(span_kind AS VARCHAR) != '2'))",
      );
      expect(sql).not.toContain("initialize");
    }
  });

  it("key the server by address and, when set, port; a missing address is the '' row", () => {
    const server = rows("mcpServer", "calls");
    expect(server).toContain(
      "CASE WHEN (server_address IS NOT NULL AND server_address != '') THEN server_address",
    );
    expect(server).toContain("':' || CAST(server_port AS VARCHAR)");
    expect(server).toContain("ELSE '' END AS server");
    const noAddress = rows("mcpServer", "calls", "", { ...ALL, serverAddress: false });
    expect(noAddress).toContain("'' AS server");
    expect(noAddress).not.toContain("server_port");
  });

  it("key a tool by server and tool name, with a missing name as ''", () => {
    expect(rows("mcpTool", "calls")).toContain("COALESCE(gen_ai_tool_name, '') AS tool");
    expect(rows("mcpTool", "calls", "", { ...ALL, toolName: false })).toContain("'' AS tool");
    expect(rows("mcpServer", "calls")).not.toContain(" AS tool");
  });

  it("are never inferred from names, patterns or text", () => {
    for (const sql of statements(ALL)) {
      expect(sql).not.toMatch(/mcp__|LIKE|SKILL\.md|gen_ai_skill_description|input_messages/i);
    }
  });
});

describe("tokens", () => {
  it("come from the per-trace usage rule, once per trace, and only where there was a successful call", () => {
    for (const dim of DIMS) {
      const sql = rows(dim, "calls");
      expect(sql).toContain(
        `(SELECT trace_id AS t_trace, ${traceUsageSum("gen_ai_usage_total_tokens")} AS tokens ` +
          `FROM "s" GROUP BY trace_id) AS usage ON u_trace = t_trace`,
      );
      expect(sql).toContain("SUM(CASE WHEN n_ok > 0 AND tokens > 0 THEN tokens END) AS tokens");
      expect(sql).toContain("SUM(CASE WHEN n_ok > 0 THEN 1 ELSE 0 END) AS traces");
      // One (trace, key) row each, so a repeat raises calls and nothing else.
      expect(sql).toMatch(/GROUP BY trace_id, .+\) LEFT JOIN \(SELECT trace_id AS t_trace/);
    }
  });

  // Ingest stores 0 for spans with no usage, so a trace with none is unknown: the sum is null and the count says how many traces measured.
  it("stay null for traces with no reported usage, and count the traces that did", () => {
    for (const dim of DIMS) {
      const sql = rows(dim, "tokens");
      expect(sql).toContain("SUM(CASE WHEN n_ok > 0 AND tokens > 0 THEN tokens END) AS tokens");
      expect(sql).toContain(
        "SUM(CASE WHEN n_ok > 0 AND tokens > 0 THEN 1 ELSE 0 END) AS token_traces",
      );
    }
    const coverage = usageCoverageSql("s", "", ALL);
    expect(coverage).toContain("SUM(CASE WHEN tokens > 0 THEN 1 ELSE 0 END) AS token_traces");
    expect(coverage).toContain(
      "SUM(CASE WHEN skill_ok > 0 AND tokens > 0 THEN 1 ELSE 0 END) AS skill_token_traces",
    );
    expect(coverage).toContain(
      "SUM(CASE WHEN mcp_ok > 0 AND tokens > 0 THEN 1 ELSE 0 END) AS mcp_token_traces",
    );
  });

  it("are totalled over the same traces in the coverage query", () => {
    const sql = usageCoverageSql("s", "", ALL);
    expect(sql).toContain(`${traceUsageSum("gen_ai_usage_total_tokens")} AS tokens`);
    expect(sql).toContain("SUM(CASE WHEN skill_ok > 0 THEN tokens ELSE 0 END) AS skill_tokens");
    expect(sql).toContain("SUM(CASE WHEN mcp_ok > 0 THEN tokens ELSE 0 END) AS mcp_tokens");
    expect(sql).toContain("SUM(tokens) AS tokens");
  });
});

describe("ranking", () => {
  it("orders by the sort alias, with null tokens last, and fetches one row past the shown 20", () => {
    expect(rows("skill", "calls")).toContain("ORDER BY calls DESC, skill LIMIT 21");
    expect(rows("skill", "tokens")).toContain(
      "ORDER BY tokens DESC NULLS LAST, calls DESC, skill LIMIT 21",
    );
    expect(rows("mcpTool", "calls")).toContain(
      "GROUP BY server, tool ORDER BY calls DESC, server, tool LIMIT 21",
    );
  });

  it("returns the skill's source and how many sources the name has", () => {
    const sql = rows("skill", "calls");
    expect(sql).toContain("MIN(source_uri) AS source_uri, MAX(source_uris) AS source_uris");
    expect(sql).toContain(
      "MIN(gen_ai_skill_source_uri) AS source_uri, COUNT(DISTINCT gen_ai_skill_source_uri) AS source_uris",
    );
    expect(rows("skill", "calls", "", { ...ALL, skillSource: false })).not.toContain("source_uri");
    expect(rows("mcpServer", "calls")).not.toContain("source_uri");
  });
});

describe("scope", () => {
  const scope = "gen_ai_agent_name = 'a'";

  it("narrows the rows and the per-trace usage alike", () => {
    for (const dim of DIMS) {
      const sql = rows(dim, "calls", scope);
      expect(sql).toContain(` WHERE (${scope}) AND `);
      expect(sql).toContain(`FROM "s" WHERE ${scope} GROUP BY trace_id`);
    }
  });

  it("narrows a skill's sources too", () => {
    expect(rows("skill", "calls", scope).match(/\(gen_ai_agent_name = 'a'\) AND/g)).toHaveLength(2);
  });

  it("narrows the coverage totals", () => {
    expect(usageCoverageSql("s", scope, ALL)).toContain(
      `FROM "s" WHERE ${scope} GROUP BY trace_id`,
    );
  });

  it("adds no WHERE term when empty", () => {
    expect(rows("skill", "calls")).not.toContain("()");
    expect(usageCoverageSql("s", "", ALL)).toContain(`FROM "s" GROUP BY trace_id`);
  });
});

describe("missing columns", () => {
  const references: Array<[keyof UsageColumns, string]> = [
    ["skillResource", "gen_ai_skill_resource_name"],
    ["skillSource", "gen_ai_skill_source_uri"],
    ["toolName", "gen_ai_tool_name"],
    ["serverAddress", "server_address"],
    ["serverPort", "server_port"],
    ["errorType", "error_type"],
  ];

  it.each(references)("never references a stream without %s (%s)", (flag, column) => {
    for (const sql of statements({ ...ALL, [flag]: false })) expect(sql).not.toContain(column);
  });

  it("never references the skill or MCP gate column the stream lacks, and sends no row query", () => {
    const noSkill = { ...ALL, skillName: false, skillResource: false, skillSource: false };
    expect(usageSql("s", "skill", "calls", "", noSkill)).toBeNull();
    for (const sql of statements(noSkill)) expect(sql).not.toContain("gen_ai_skill_");

    const noMcp = { ...ALL, mcpMethod: false };
    expect(usageSql("s", "mcpServer", "calls", "", noMcp)).toBeNull();
    expect(usageSql("s", "mcpTool", "tokens", "", noMcp)).toBeNull();
    for (const sql of statements(noMcp)) expect(sql).not.toContain("mcp_method_name");
  });
});

describe("usageSpanSql", () => {
  it("escapes quotes in every value", () => {
    const sql = usageSpanSql("mcpTool", { server: "h'x:1", tool: "it's" }, ALL);
    expect(sql).toContain("= 'h''x:1'");
    expect(sql).toContain("= 'it''s'");
    expect(usageSpanSql("skill", { skill: "o'k" }, ALL)).toContain("gen_ai_skill_name = 'o''k'");
    expect(usageSpanSql("mcpServer", { server: "x';--" }, ALL)).toContain("'x'';--'");
  });

  // A row that only has reads must still open its traces.
  it("selects every span a skill row counts: loads and resource reads", () => {
    const sql = usageSpanSql("skill", { skill: "alpha" }, ALL);
    expect(sql).toContain(
      "((gen_ai_skill_resource_name IS NOT NULL AND gen_ai_skill_resource_name != '') OR gen_ai_operation_name = 'execute_tool')",
    );
    expect(sql).not.toContain("gen_ai_skill_resource_name IS NULL");
  });

  it("selects an MCP row's calls, not its other spans", () => {
    const sql = usageSpanSql("mcpTool", { server: "h:1", tool: "t" }, ALL);
    expect(sql).toContain("mcp_method_name = 'tools/call'");
    expect(sql).toContain("(span_kind IS NULL OR CAST(span_kind AS VARCHAR) != '2')");
  });

  it("selects a row's spans whatever their outcome", () => {
    for (const dim of DIMS) {
      const sql = usageSpanSql(dim, { skill: "a", server: "", tool: "t" }, ALL);
      expect(sql).not.toMatch(/span_status|error_type/);
    }
  });

  it("matches the not-reported row by the same key expression the rows are grouped by", () => {
    const sql = usageSpanSql("mcpServer", { server: "" }, ALL);
    expect(sql).toContain("ELSE '' END = ''");
    expect(sql).toContain("mcp_method_name = 'tools/call'");
    expect(usageSpanSql("mcpTool", { server: "", tool: "" }, ALL)).toContain(
      "COALESCE(gen_ai_tool_name, '') = ''",
    );
  });
});

describe("result mapping", () => {
  it("maps rows, drops the extra row, and notes there are more", () => {
    const hits = Array.from({ length: 21 }, (_, i) => ({
      skill: `s${i}`,
      calls: 21 - i,
      traces: 1,
      tokens: 5,
      token_traces: 1,
    }));
    const { rows: mapped, more } = toUsageRows(hits, "skill");
    expect(mapped).toHaveLength(20);
    expect(more).toBe(true);
    expect(mapped[0]).toMatchObject({
      skill: "s0",
      calls: 21,
      failed: 0,
      reads: 0,
      traces: 1,
      tokens: 5,
      tokenTraces: 1,
    });
    expect(toUsageRows(hits.slice(0, 3), "skill").more).toBe(false);
  });

  it("keeps an unreported server and tool as empty strings", () => {
    const { rows: mapped } = toUsageRows([{ calls: 1, traces: 1 }], "mcpTool");
    expect(mapped[0]).toMatchObject({ server: "", tool: "", tokens: 0, tokenTraces: 0 });
  });

  it("maps the coverage row, and nothing for no row", () => {
    expect(toUsageCoverage(undefined)).toBeNull();
    expect(
      toUsageCoverage({
        traces: "4",
        tokens: "1000",
        token_traces: 4,
        skill_token_traces: 2,
        tool_spans: 11,
        skill_spans: 6,
        skill_traces: 2,
      }),
    ).toMatchObject({
      traces: 4,
      tokens: 1000,
      tokenTraces: 4,
      skillTokenTraces: 2,
      toolSpans: 11,
      skillSpans: 6,
      skillTraces: 2,
      mcpSpans: 0,
    });
  });
});
