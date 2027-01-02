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
import { usageColumns, type UsageRow } from "./llmSkillMcpUsage";
import {
  mcpPanels,
  mcpStatsSql,
  serversWithTools,
  skillPanels,
  skillResourcesSql,
  skillsByAgentSql,
  toFailureRows,
  usageFailureSpanSql,
  usageFailuresSql,
  withStats,
} from "./llmUsageTabs";

const ALL = usageColumns(
  [
    "gen_ai_skill_name",
    "gen_ai_skill_resource_name",
    "gen_ai_skill_source_uri",
    "mcp_method_name",
    "gen_ai_tool_name",
    "server_address",
    "server_port",
    "error_type",
  ].map((name) => ({ name })),
);
const BARE = usageColumns([{ name: "mcp_method_name" }, { name: "gen_ai_skill_name" }]);

const row = (r: Partial<UsageRow>): UsageRow => ({
  calls: 1,
  failed: 0,
  reads: 0,
  traces: 1,
  tokens: 0,
  tokenTraces: 0,
  sourceUri: "",
  sourceUris: 0,
  ...r,
});

describe("column gating", () => {
  it("never names a column the stream lacks", () => {
    const sqls = [
      mcpStatsSql("s", "", BARE, true),
      usageFailuresSql("s", "mcp", "", BARE),
      usageFailuresSql("s", "skills", "", BARE),
      ...mcpPanels(BARE, "not reported").map((p) => p.query.sql),
      ...skillPanels(BARE).map((p) => p.query.sql),
    ];
    for (const sql of sqls) {
      expect(sql).not.toMatch(/server_address|server_port|gen_ai_tool_name|error_type\b|resource/);
    }
  });

  it("has no resources or by-agent query without their columns", () => {
    expect(skillResourcesSql("s", "", BARE)).toBeNull();
    expect(skillsByAgentSql("s", "", ALL, false)).toBeNull();
    expect(skillResourcesSql("s", "", ALL)).toContain("gen_ai_skill_resource_name AS resource");
  });

  it("scopes every query", () => {
    const scope = "gen_ai_agent_name = 'a'";
    expect(mcpStatsSql("s", scope, ALL, false)).toContain(`AND (${scope})`);
    expect(usageFailuresSql("s", "skills", scope, ALL)).toContain(`AND (${scope})`);
    expect(skillsByAgentSql("s", scope, ALL, true)).toContain(`AND (${scope})`);
  });
});

describe("failures", () => {
  it("groups failed MCP calls by server and error type, ranked with one spare row", () => {
    const sql = usageFailuresSql("s", "mcp", "", ALL);
    expect(sql).toContain("mcp_method_name = 'tools/call'");
    expect(sql).toContain("error_type ELSE '' END AS error_type_value");
    expect(sql).toMatch(/LIMIT 21$/);
  });

  it("drills the spans a failure row counted, the unreported type included", () => {
    const [r] = toFailureRows([{ server: "", error_type_value: "", failed: 2, traces: 1 }], "mcp");
    expect(r).toMatchObject({ server: "", errorType: "", failed: 2, lastSeen: null });
    const sql = usageFailureSpanSql("mcp", r, ALL);
    expect(sql).toContain("ELSE '' END = ''");
    expect(sql).toContain("span_status = 'ERROR'");
  });
});

describe("stats join", () => {
  it("keeps a percentile with no stats unknown, not 0", () => {
    const [joined] = withStats([row({ server: "h:1" })], []);
    expect(joined).toMatchObject({ key: "|h:1|", p50: null, p95: null, lastSeen: null });
  });

  it("matches stats by the full key", () => {
    const rows = withStats(
      [row({ server: "h", tool: "a" }), row({ server: "h", tool: "b" })],
      [{ server: "h", tool: "b", p50: 12, p95: 40, last_seen: 5 }],
    );
    expect(rows.map((r) => r.p95)).toEqual([null, 40]);
  });

  it("nests each server's tools under it, and none under a server without tools", () => {
    const servers = withStats([row({ server: "h" }), row({ server: "" })], []);
    const tools = withStats([row({ server: "h", tool: "a" })], []);
    const nested = serversWithTools(servers, tools);
    expect(nested[0].children?.map((t) => t.tool)).toEqual(["a"]);
    expect(nested[1].children).toBeUndefined();
  });
});

describe("chart panels", () => {
  it("drills an MCP series by its server, only on MCP calls", () => {
    const [calls] = mcpPanels(ALL, "not reported");
    expect(calls.drill?.seriesSql).toMatch(/^CASE WHEN \(mcp_method_name = 'tools\/call'/);
    expect(calls.drill?.seriesSql).toContain("'not reported'");
    expect(calls.id).toBe("mcp-calls");
  });

  it("counts successful skill loads only", () => {
    const [loads] = skillPanels(ALL);
    expect(loads.query.sql).toContain("span_status != 'ERROR'");
    expect(loads.query.sql).toContain("gen_ai_skill_resource_name IS NULL");
  });
});
