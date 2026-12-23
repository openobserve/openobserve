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
  costByDimensionSql,
  costByModelSql,
  coverageSql,
  toAttributionRows,
  traceUsageSum,
  usersSql,
} from "./llmAttribution";
import { llmCallUsageSum } from "./config/llmInsightsPanels";

const USAGE_SPANS = "(gen_ai_usage_cost IS NOT NULL OR gen_ai_usage_total_tokens IS NOT NULL)";

/** Query rows as the search returns them: each carries the whole window's totals. */
const withTotals = <T extends object>(
  rows: T[],
  totals: { n_values: number; cost: number; tokens: number; traces: number; unpriced?: number },
) =>
  rows.map((r) => ({
    ...r,
    n_values: totals.n_values,
    total_cost: totals.cost,
    total_tokens: totals.tokens,
    total_traces: totals.traces,
    total_unpriced: totals.unpriced,
  }));

type Span = { op: string | null; usage: number };

/** One trace's usage as the generated SQL computes it over in-memory spans; an unparseable fallback fails the test. */
function traceUsageOver(rule: string, column: string, spans: Span[]): number {
  const llmOps = [
    ...(rule.match(/gen_ai_operation_name IN \(([^)]*)\)/)?.[1] ?? "").matchAll(/'([^']+)'/g),
  ].map((m) => m[1]);
  const llm = spans
    .filter((s) => (s.op == null ? rule.includes("IS NULL OR") : llmOps.includes(s.op)))
    .reduce((acc, s) => acc + s.usage, 0);
  const fallback = new RegExp(
    `SUM\\(CASE WHEN gen_ai_operation_name = '(\\w+)' THEN ${column} END\\)`,
  ).exec(rule);
  expect(fallback, rule).not.toBeNull();
  const agents = spans.filter((s) => s.op === fallback![1]).reduce((acc, s) => acc + s.usage, 0);
  return llm || agents;
}

describe("cost attribution", () => {
  // The value may sit on a non-LLM root span, so spans with usage or the value are read, and no others.
  it("attributes a trace's whole cost to the value set on any of its spans", () => {
    const sql = costByDimensionSql("s", "tenant_id", "gen_ai_agent_name = 'a'", {});
    expect(sql).toContain("COALESCE(MAX(tenant_id), '') AS v");
    expect(sql).toContain(
      `FROM "s" WHERE (${USAGE_SPANS} OR tenant_id IS NOT NULL) AND (gen_ai_agent_name = 'a') GROUP BY trace_id`,
    );
    expect(costByDimensionSql("s", "tenant_id", "", {})).toContain(
      `WHERE (${USAGE_SPANS} OR tenant_id IS NOT NULL) GROUP BY trace_id`,
    );
  });

  // Usage is LLM-call usage, else the usage of every agent span.
  describe("a trace's usage (traceUsageSum)", () => {
    const usage = (spans: Span[]) =>
      traceUsageOver(traceUsageSum("gen_ai_usage_cost"), "gen_ai_usage_cost", spans);

    it("sums every agent span of a trace whose LLM calls report no usage", () => {
      expect(
        usage([
          { op: "invoke_workflow", usage: 0.5 },
          { op: "invoke_agent", usage: 0.1 },
          { op: "invoke_agent", usage: 0.04 },
          { op: "chat", usage: 0 },
        ]),
      ).toBeCloseTo(0.14);
    });

    it("keeps LLM-call usage over any agent span", () => {
      expect(
        usage([
          { op: "invoke_agent", usage: 0.15 },
          { op: "chat", usage: 0.01 },
          { op: "invoke_agent", usage: 0.5 },
        ]),
      ).toBeCloseTo(0.01);
    });

    it("reads LLM calls first and agent spans only, never every span", () => {
      const rule = traceUsageSum("gen_ai_usage_cost");
      expect(rule).toContain(`NULLIF(${llmCallUsageSum("gen_ai_usage_cost")}, 0)`);
      expect(rule).not.toContain("SUM(gen_ai_usage_cost)");
    });
  });

  it("sums each trace's usage with the shared rule in Cost by dims and Users", () => {
    for (const sql of [
      costByDimensionSql("s", "tenant_id", "gen_ai_agent_name = 'a'", {}),
      usersSql("s", { scope: "gen_ai_agent_name = 'a'", tenantColumn: "tenant_id" }),
    ]) {
      for (const [column, alias] of [
        ["gen_ai_usage_cost", "cost"],
        ["gen_ai_usage_total_tokens", "tokens"],
      ]) {
        expect(sql).toContain(`${traceUsageSum(column)} AS ${alias}`);
      }
      expect(sql).toContain(`FROM "s" WHERE`);
      expect(sql).toContain("GROUP BY trace_id");
    }
  });

  // Flat single-pass GROUP BY model by default; appends agent-only UNION ALL only when includeAgentOnly is set.
  it("uses flat single-pass GROUP BY model by default and keeps UNION ALL when includeAgentOnly is true", () => {
    const flat = costByModelSql("s", "gen_ai_agent_name = 'a'", {});
    expect(flat).not.toContain("UNION ALL");
    expect(flat).not.toContain("GROUP BY trace_id");
    expect(flat).not.toContain("OVER (PARTITION BY");
    expect(flat.match(/FROM "s"/g)).toHaveLength(1);
    expect(flat).toContain("SELECT gen_ai_response_model AS v");
    expect(flat).toContain(`COALESCE(${llmCallUsageSum("gen_ai_usage_cost")}, 0) AS cost`);
    expect(flat).toContain(
      "WHERE gen_ai_response_model IS NOT NULL AND (gen_ai_agent_name = 'a') GROUP BY gen_ai_response_model",
    );
    expect(flat).not.toContain("invoke_agent");
    expect(flat).toContain("COUNT(DISTINCT trace_id) AS traces");

    const full = costByModelSql("s", "gen_ai_agent_name = 'a'", { includeAgentOnly: true });
    const [models, agentOnly] = full.split(" UNION ALL ");
    expect(agentOnly).toBeDefined();
    expect(models).toContain("GROUP BY trace_id, gen_ai_response_model");
    expect(agentOnly).toContain("SELECT trace_id, '' AS v");
    expect(agentOnly).toContain("gen_ai_operation_name = 'invoke_agent' THEN gen_ai_usage_cost");
    expect(agentOnly).toContain(
      `FROM "s" WHERE ${USAGE_SPANS} AND (gen_ai_agent_name = 'a') GROUP BY trace_id HAVING`,
    );
  });

  // The search layer ignores ORDER BY on an expression, so the '' row sorts first via a projected alias.
  it("fetches the top values plus unattributed in one query, each row carrying the whole-window totals", () => {
    for (const sql of [
      costByDimensionSql("s", "user_id", "", {}),
      costByModelSql("s", "", {}),
      costByModelSql("s", "", { includeAgentOnly: true }),
    ]) {
      expect(sql.slice(0, sql.indexOf(" FROM ("))).toBe(
        "SELECT v, cost, tokens, traces, unpriced, CASE WHEN v = '' THEN 0 ELSE 1 END AS unattributed_last, " +
          "SUM(cost) OVER () AS total_cost, SUM(tokens) OVER () AS total_tokens, " +
          "SUM(traces) OVER () AS total_traces, SUM(unpriced) OVER () AS total_unpriced, " +
          "SUM(CASE WHEN v != '' THEN 1 ELSE 0 END) OVER () AS n_values",
      );
      expect(sql).toMatch(/ORDER BY unattributed_last, cost DESC LIMIT 51$/);
    }
  });

  it("keeps unattributed spend visible so the shares add up", () => {
    const out = toAttributionRows(
      withTotals(
        [
          { v: "acme", cost: 6, tokens: 10, traces: 3 },
          { v: "", cost: 2, tokens: 4, traces: 1 },
          { v: "globex", cost: 1, tokens: 2, traces: 1 },
          { v: "initech", cost: 1, tokens: 2, traces: 1 },
        ],
        { n_values: 3, cost: 10, tokens: 18, traces: 6 },
      ),
      2,
    );
    expect(out.total).toBe(10);
    expect(out.rows.map((r) => r.value)).toEqual(["acme", "globex"]);
    expect(out.more).toMatchObject({ value: "1", cost: 1 });
    expect(out.unattributed).toMatchObject({ cost: 2, share: 0.2 });
    expect(out.attributedShare).toBe(0.8);
  });

  // 60 values but only the top 2 fetched: total, shares and "N more" cover all of them.
  it("computes the total, shares and the more row from the whole-window totals", () => {
    const out = toAttributionRows(
      withTotals(
        [
          { v: "acme", cost: 5, tokens: 50, traces: 5 },
          { v: "globex", cost: 3, tokens: 30, traces: 3 },
          { v: "", cost: 2, tokens: 20, traces: 2 },
        ],
        { n_values: 60, cost: 20, tokens: 200, traces: 30 },
      ),
      1,
    );
    expect(out.total).toBe(20);
    expect(out.rows[0]).toMatchObject({ value: "acme", share: 0.25 });
    expect(out.more).toMatchObject({ value: "59", cost: 13, tokens: 130, traces: 23 });
    expect(out.unattributed).toMatchObject({ cost: 2, share: 0.1 });
    expect(out.attributedShare).toBe(0.9);
  });

  it("totals nothing for an empty window, and lists no value when only unattributed spend came back", () => {
    expect(toAttributionRows([])).toMatchObject({
      rows: [],
      more: null,
      unattributed: null,
      total: 0,
    });
    const out = toAttributionRows(
      withTotals([{ v: "", cost: 2, tokens: 20, traces: 2 }], {
        n_values: 0,
        cost: 2,
        tokens: 20,
        traces: 2,
      }),
    );
    expect(out).toMatchObject({ rows: [], more: null, total: 2, attributedShare: 0 });
    expect(out.unattributed).toMatchObject({ cost: 2, share: 1 });
  });

  it("lists users without a tenant column and escapes the search, ignoring case", () => {
    const sql = usersSql("s", { scope: "", tenantColumn: null, search: "U_1%" });
    expect(sql).toContain("'' AS tenant");
    expect(sql).toContain("LOWER(user_id) LIKE '%u\\_1\\%%'");
  });

  it("matches a backslash in the search literally instead of escaping the next character", () => {
    const sql = usersSql("s", { scope: "", tenantColumn: null, search: "a\\" });
    // `a\` must become the LIKE pattern `%a\\%`, not `%a\%` (which matches a literal `%`).
    expect(sql).toContain("LOWER(user_id) LIKE '%a\\\\%'");
  });

  it("counts unpriced LLM-call tokens per row only when the stream has the status column", () => {
    const withStatus = usersSql("s", { scope: "", tenantColumn: null, hasCostStatus: true });
    expect(withStatus).toContain("gen_ai_usage_cost_status = 'unpriced'");
    expect(withStatus).toContain("SUM(unpriced) AS unpriced");
    expect(usersSql("s", { scope: "", tenantColumn: null })).not.toContain("cost_status");
    const cols = { hasCostStatus: true };
    for (const sql of [
      costByDimensionSql("s", "user_id", "", cols),
      costByModelSql("s", "", cols),
    ]) {
      expect(sql).toContain("gen_ai_usage_cost_status = 'unpriced'");
      expect(sql).toContain("SUM(unpriced) OVER () AS total_unpriced");
    }
    // Without the column each trace's unpriced is the literal 0, summed by alias like any other.
    const plain = costByDimensionSql("s", "user_id", "", {});
    expect(plain).not.toContain("cost_status");
    expect(plain).toContain(", 0 AS unpriced FROM");
  });

  it("carries unpriced tokens into the more row from the whole-window totals", () => {
    const out = toAttributionRows(
      withTotals(
        [
          { v: "a", cost: 1, tokens: 10, traces: 1, unpriced: 4 },
          { v: "b", cost: 1, tokens: 10, traces: 1, unpriced: 0 },
        ],
        { n_values: 2, cost: 2, tokens: 20, traces: 2, unpriced: 6 },
      ),
      1,
    );
    expect(out.rows[0].unpriced).toBe(4);
    expect(out.more?.unpriced).toBe(2);
  });

  it("counts the traces carrying each column, and still counts traces when the stream has none", () => {
    const sql = coverageSql("s", ["tenant_id"], "");
    expect(sql).toContain("SUM(tenant_id_set) AS tenant_id");
    expect(sql).toContain("GROUP BY trace_id");
    expect(coverageSql("s", [], "")).toBe(
      'SELECT COUNT(*) AS traces FROM (SELECT trace_id FROM "s" GROUP BY trace_id)',
    );
  });
});
