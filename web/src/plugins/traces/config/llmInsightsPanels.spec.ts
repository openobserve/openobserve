// Copyright 2026 OpenObserve Inc.
//
// Tests for the LLM Insights panel registry + helpers.
//
// Coverage focuses on the two pure helpers (`renderPanelSql` and
// `pickInterval`) plus invariants on the static `LLM_INSIGHTS_PANELS`
// array that the renderer depends on (e.g. unique IDs, valid layout
// spans, table panels declaring columns).

import { describe, it, expect } from "vitest";
import {
  LLM_INSIGHTS_PANELS,
  renderPanelSql,
  compactSql,
  pickInterval,
  llmCallUsageSum,
  ERROR_MESSAGE_SQL,
  type LLMPanelDef,
} from "./llmInsightsPanels";
import { buildLLMPanelSchema } from "../llmPanelSchema";
import { formatUnitValue, getUnitValue } from "@/utils/dashboard/convertDataIntoUnitValue";
import { formatAxisTickValue } from "@/utils/dashboard/axisTickFormat";

describe("renderPanelSql", () => {
  // The placeholders are global — every occurrence must be replaced, not
  // just the first. SQL templates often reference {{stream}} multiple
  // times (e.g. inside a CTE plus an outer SELECT).
  it("replaces every {{stream}} occurrence and quotes the identifier", () => {
    const sql = renderPanelSql("SELECT * FROM {{stream}} JOIN {{stream}} s ON true", {
      stream: "traces",
      startTime: 1,
      endTime: 2,
      interval: "1 minute",
    });
    expect(sql).toBe(`SELECT * FROM "traces" JOIN "traces" s ON true`);
  });

  // start/end times are stamped in raw, unquoted — DataFusion expects them
  // as numeric literals on the WHERE side of the query.
  it("substitutes startTime / endTime as raw numbers (no quotes)", () => {
    const sql = renderPanelSql("WHERE _timestamp BETWEEN {{startTime}} AND {{endTime}}", {
      stream: "x",
      startTime: 1_700_000_000_000_000,
      endTime: 1_700_000_900_000_000,
      interval: "1 minute",
    });
    expect(sql).toBe("WHERE _timestamp BETWEEN 1700000000000000 AND 1700000900000000");
    // No accidental wrapping in quotes.
    expect(sql).not.toContain(`'1700000000000000'`);
    expect(sql).not.toContain(`"1700000900000000"`);
  });

  // Interval lands inside a string literal in real templates
  // (`histogram(_timestamp, '{{interval}}')`). The helper itself doesn't
  // add the quotes — verify it leaves the value verbatim and trusts the
  // template author.
  it("substitutes {{interval}} verbatim without adding quotes", () => {
    const sql = renderPanelSql("histogram(_timestamp, '{{interval}}')", {
      stream: "x",
      startTime: 1,
      endTime: 2,
      interval: "5 minutes",
    });
    expect(sql).toBe("histogram(_timestamp, '5 minutes')");
  });

  // A template with no placeholders should round-trip unchanged.
  it("returns the input unchanged when no placeholders are present", () => {
    const sql = renderPanelSql("SELECT 1", {
      stream: "x",
      startTime: 1,
      endTime: 2,
      interval: "1 minute",
    });
    expect(sql).toBe("SELECT 1");
  });

  // Verify all four placeholders coexisting in one template — the realistic
  // shape used by every config-driven panel.
  it("substitutes all four placeholders simultaneously", () => {
    const sql = renderPanelSql(
      `SELECT histogram(_timestamp, '{{interval}}') FROM {{stream}}
       WHERE _timestamp BETWEEN {{startTime}} AND {{endTime}}`,
      {
        stream: "default",
        startTime: 100,
        endTime: 200,
        interval: "1 hour",
      },
    );
    expect(sql).toContain(`FROM "default"`);
    expect(sql).toContain("'1 hour'");
    expect(sql).toContain("BETWEEN 100 AND 200");
  });

  // Stream names with special characters (hyphens, dots) must be preserved
  // verbatim inside the quotes — the wrapping quotes are what makes them
  // SQL-safe identifiers.
  it("preserves stream names with hyphens and dots inside the quotes", () => {
    const sql = renderPanelSql("FROM {{stream}}", {
      stream: "my-stream.test",
      startTime: 1,
      endTime: 2,
      interval: "1 minute",
    });
    expect(sql).toBe(`FROM "my-stream.test"`);
  });

  // Large microsecond timestamps (16-digit) must not lose precision via
  // `String(number)` — JS Number can hold integers up to 2^53.
  it("formats Number.MAX_SAFE_INTEGER timestamp without precision loss", () => {
    const big = Number.MAX_SAFE_INTEGER;
    const sql = renderPanelSql("{{startTime}}", {
      stream: "x",
      startTime: big,
      endTime: big,
      interval: "1 minute",
    });
    expect(sql).toBe(String(big));
  });

  // Empty stream name still gets the wrapping quotes — the resulting SQL
  // would be invalid but the helper isn't responsible for input validation.
  it("wraps an empty stream string in quotes (defers validation to caller)", () => {
    expect(
      renderPanelSql("FROM {{stream}}", {
        stream: "",
        startTime: 1,
        endTime: 2,
        interval: "1 minute",
      }),
    ).toBe(`FROM ""`);
  });

  // Multi-line templates (the real shape of every panel) must come back as a
  // single clean line — no leading indentation, no blank-line gaps — so the
  // SQL on the wire / in the network tab stays compact.
  it("collapses an indented multi-line template to one line", () => {
    const sql = renderPanelSql(
      `
        SELECT
          histogram(_timestamp, '{{interval}}') as ts,
          COALESCE(SUM(cost), 0) as cost
        FROM {{stream}}
        WHERE cost IS NOT NULL
        GROUP BY ts
        ORDER BY ts
      `,
      { stream: "default", startTime: 1, endTime: 2, interval: "1 hour" },
    );
    expect(sql).toBe(
      `SELECT histogram(_timestamp, '1 hour') as ts, COALESCE(SUM(cost), 0) as cost ` +
        `FROM "default" WHERE cost IS NOT NULL GROUP BY ts ORDER BY ts`,
    );
    expect(sql).not.toContain("\n");
  });

  // The spliced agent predicate must also land on the compacted single line.
  it("compacts the output even after the agent predicate is spliced in", () => {
    const sql = renderPanelSql(
      `
        SELECT COUNT(*) as c
        FROM {{stream}}
        WHERE gen_ai_operation_name IS NOT NULL
        GROUP BY ts
      `,
      {
        stream: "default",
        startTime: 1,
        endTime: 2,
        interval: "1 hour",
        agentFilter: `gen_ai_agent_id = 'a1'`,
      },
    );
    expect(sql).toBe(
      `SELECT COUNT(*) as c FROM "default" WHERE gen_ai_operation_name IS NOT NULL ` +
        `AND gen_ai_agent_id = 'a1' GROUP BY ts`,
    );
    expect(sql).not.toContain("\n");
  });

  it("scopes every marked WHERE of a UNION, not just the first", () => {
    const ctx = { stream: "s", startTime: 0, endTime: 1, interval: "1 hour" };
    const tpl =
      "SELECT a FROM {{stream}} WHERE x = 1{{scope}} GROUP BY a " +
      "UNION ALL SELECT a FROM {{stream}} WHERE y = 1{{scope}} GROUP BY a";
    const scoped = renderPanelSql(tpl, { ...ctx, agentFilter: "agent = 'a' OR b = 1" });
    expect(scoped.match(/AND \(agent = 'a' OR b = 1\)/g)).toHaveLength(2);
    expect(renderPanelSql(tpl, ctx)).not.toContain("{{scope}}");
    expect(renderPanelSql(tpl, ctx)).not.toContain("AND");
  });
});

describe("cost and token trends add up to the tiles", () => {
  const render = (id: string, includeAgentOnly = false) => {
    const panel = LLM_INSIGHTS_PANELS.find((p) => p.id === id)!;
    const template =
      includeAgentOnly && panel.query.agentOnlySql ? panel.query.agentOnlySql : panel.query.sql;
    return renderPanelSql(template, {
      stream: "s",
      startTime: 0,
      endTime: 1,
      interval: "1 hour",
      agentFilter: "gen_ai_agent_name = 'a'",
      unattributedLabel: "Unattributed",
    });
  };

  // Each agent-only fallback reads only the spans carrying the usage columns it sums.
  const usageSpans: Record<string, string> = {
    "cost-trend": "(gen_ai_usage_cost IS NOT NULL)",
    "token-trend":
      "(gen_ai_usage_input_tokens IS NOT NULL OR gen_ai_usage_output_tokens IS NOT NULL " +
      "OR gen_ai_usage_total_tokens IS NOT NULL)",
  };

  it("uses flat single-pass SQL (no UNION ALL, no GROUP BY trace_id, no window) by default", () => {
    const costSql = render("cost-trend");
    expect(costSql).not.toContain("UNION ALL");
    expect(costSql).not.toContain("GROUP BY trace_id");
    expect(costSql).not.toContain("OVER (");
    expect(costSql.match(/FROM "s"/g)).toHaveLength(1);
    expect(costSql).toContain("histogram(_timestamp, '1 hour') as ts");
    expect(costSql).toContain("GROUP BY ts, gen_ai_response_model");
    expect(costSql.match(/AND \(gen_ai_agent_name = 'a'\)/g)).toHaveLength(1);

    const tokenSql = render("token-trend");
    expect(tokenSql).not.toContain("UNION ALL");
    expect(tokenSql).not.toContain("GROUP BY trace_id");
    expect(tokenSql).not.toContain("OVER (");
    expect(tokenSql.match(/FROM "s"/g)).toHaveLength(1);
    expect(tokenSql).toContain("histogram(_timestamp, '1 hour') as ts");
    expect(tokenSql).toContain(
      "WHERE gen_ai_operation_name IS NOT NULL AND (gen_ai_agent_name = 'a')",
    );
    expect(tokenSql.match(/AND \(gen_ai_agent_name = 'a'\)/g)).toHaveLength(1);
  });

  it("preserves exact agent-only UNION ALL fallback in agentOnlySql for streams with agent-only usage", () => {
    const costSql = render("cost-trend", true);
    expect(costSql).toContain("UNION ALL");
    expect(costSql).toContain("'Unattributed' as model");
    expect(costSql).toContain("MIN(_timestamp) as first_ts");
    expect(costSql).toContain("GROUP BY trace_id HAVING");
    expect(costSql.match(/AND \(gen_ai_agent_name = 'a'\)/g)).toHaveLength(2);

    for (const id of ["cost-trend", "token-trend"]) {
      const sql = render(id, true);
      expect(sql).toContain(
        `FROM "s" WHERE trace_id IS NOT NULL AND ${usageSpans[id]} ` +
          `AND (gen_ai_agent_name = 'a') GROUP BY trace_id`,
      );
      expect(sql).toContain("SUM(CASE WHEN gen_ai_operation_name = 'invoke_agent' THEN");
      expect(sql).not.toContain("MAX(CASE WHEN gen_ai_operation_name = 'invoke_agent'");
      expect(sql).not.toContain("JOIN");
    }

    const tokenSql = render("token-trend", true);
    expect(tokenSql).toContain("UNION ALL");
    expect(tokenSql).toContain(
      "gen_ai_operation_name = 'invoke_agent' THEN gen_ai_usage_input_tokens",
    );
    expect(tokenSql).toContain(
      "gen_ai_operation_name = 'invoke_agent' THEN gen_ai_usage_output_tokens",
    );
    expect(tokenSql.match(/AND \(gen_ai_agent_name = 'a'\)/g)).toHaveLength(2);
  });

  it("scans the stream once per panel across all 6 default panels (zero UNION ALL)", () => {
    let totalScans = 0;
    for (const panel of LLM_INSIGHTS_PANELS) {
      const sql = render(panel.id);
      expect(sql, `panel ${panel.id} should not use UNION ALL`).not.toMatch(/\bUNION\s+ALL\b/i);
      const scans = sql.match(/FROM "s"/g)?.length ?? 0;
      expect(scans, `panel ${panel.id} FROM scan count`).toBe(1);
      totalScans += scans;
    }
    expect(totalScans).toBe(LLM_INSIGHTS_PANELS.length);
  });
});

describe("compactSql", () => {
  it("collapses runs of whitespace (newlines, tabs, indentation) to single spaces", () => {
    expect(compactSql("SELECT\n  a,\n  b\nFROM\tx")).toBe("SELECT a, b FROM x");
  });

  it("trims leading and trailing whitespace", () => {
    expect(compactSql("\n   SELECT 1   \n")).toBe("SELECT 1");
  });

  // Single spaces inside string literals (interval strings) are preserved —
  // only *runs* of whitespace collapse, and these literals carry exactly one.
  it("preserves single spaces inside string literals", () => {
    expect(compactSql("histogram(_timestamp, '5 minutes')")).toBe(
      "histogram(_timestamp, '5 minutes')",
    );
  });
});

describe("pickInterval", () => {
  // Each branch is exercised with a value safely inside its range.
  // Thresholds compare `target = seconds/30`; comparison is strict `<`,
  // so the value at the boundary moves to the *next* bucket.

  // 10 min window: 600s / 30 = 20 → < 30 → "10 seconds"
  it('returns "10 seconds" for windows under 15 minutes', () => {
    expect(pickInterval(10 * 60 * 1_000_000)).toBe("10 seconds");
  });

  // 30 min window: 1800s / 30 = 60 → < 120 → "1 minute"
  it('returns "1 minute" for windows in [15 min, 1 hr)', () => {
    expect(pickInterval(30 * 60 * 1_000_000)).toBe("1 minute");
  });

  // 3 hr window: 10800s / 30 = 360 → < 600 → "5 minutes"
  it('returns "5 minutes" for windows in [1 hr, 5 hr)', () => {
    expect(pickInterval(3 * 60 * 60 * 1_000_000)).toBe("5 minutes");
  });

  // 12 hr window: 43200s / 30 = 1440 → < 1800 → "15 minutes"
  it('returns "15 minutes" for windows in [5 hr, 15 hr)', () => {
    expect(pickInterval(12 * 60 * 60 * 1_000_000)).toBe("15 minutes");
  });

  // 24 hr window: 86400s / 30 = 2880 → < 3600 → "30 minutes"
  it('returns "30 minutes" for windows in [15 hr, 30 hr)', () => {
    expect(pickInterval(24 * 60 * 60 * 1_000_000)).toBe("30 minutes");
  });

  // 5 day window: 432000s / 30 = 14400 → < 21600 → "1 hour"
  it('returns "1 hour" for windows in [30 hr, 7.5 d)', () => {
    expect(pickInterval(5 * 24 * 60 * 60 * 1_000_000)).toBe("1 hour");
  });

  // 14 day window: 1209600s / 30 = 40320 → < 86400 → "6 hours"
  it('returns "6 hours" for windows in [7.5 d, 30 d)', () => {
    expect(pickInterval(14 * 24 * 60 * 60 * 1_000_000)).toBe("6 hours");
  });

  // 60 day window: 5184000s / 30 = 172800 → "1 day"
  it('returns "1 day" for windows ≥ 30 days', () => {
    expect(pickInterval(60 * 24 * 60 * 60 * 1_000_000)).toBe("1 day");
  });

  // Edge: zero / negative durations. The helper isn't designed for these
  // but should fail gracefully into the smallest bucket so a panel with
  // bad inputs doesn't crash the page.
  it("returns smallest bucket for zero / negative durations", () => {
    expect(pickInterval(0)).toBe("10 seconds");
    expect(pickInterval(-1)).toBe("10 seconds");
  });

  // Strict `<` means values exactly at a threshold fall through to the
  // next bucket. Pin this behaviour so a future tweak (e.g. switching to
  // `<=`) doesn't silently shift a whole class of windows by one bucket.
  it("uses strict `<` at every boundary (exact threshold falls through)", () => {
    // 15 min exactly → target = 30 → first `< 30` fails → "1 minute"
    expect(pickInterval(15 * 60 * 1_000_000)).toBe("1 minute");
    // 1 hr exactly → target = 120 → `< 120` fails → "5 minutes"
    expect(pickInterval(60 * 60 * 1_000_000)).toBe("5 minutes");
    // 5 hr exactly → target = 600 → `< 600` fails → "15 minutes"
    expect(pickInterval(5 * 60 * 60 * 1_000_000)).toBe("15 minutes");
    // 30 day exactly → target = 86_400 → `< 86_400` fails → "1 day"
    expect(pickInterval(30 * 24 * 60 * 60 * 1_000_000)).toBe("1 day");
  });
});

describe("LLM_INSIGHTS_PANELS — registry invariants", () => {
  // The renderer keys panels by `id`. Duplicate ids would produce ambiguous
  // results in the for-each grid render and break Vue's keyed-list updates.
  it("every panel has a unique id", () => {
    const ids = LLM_INSIGHTS_PANELS.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // colSpan is constrained to 1 or 2 by the type, but verify at runtime
  // since static analysis doesn't catch literal "3" snuck into JSON.
  it("every panel declares a layout.colSpan of 1 or 2", () => {
    for (const p of LLM_INSIGHTS_PANELS) {
      expect([1, 2]).toContain(p.layout.colSpan);
    }
  });

  // Every SQL template references `{{stream}}` so it can be re-pointed at
  // the user's selected stream. A template missing this would silently
  // query the wrong table on stream switches.
  it("every panel SQL references the {{stream}} placeholder", () => {
    for (const p of LLM_INSIGHTS_PANELS) {
      expect(p.query.sql, `panel ${p.id} sql missing {{stream}}`).toContain("{{stream}}");
    }
  });

  // Time-series panels need a `timeField` so the renderer can pull the
  // x-axis values out of the result rows. (The trend panels render as
  // stacked BARS; stacked-area remains a valid type for any future panel.)
  it("stacked time-series panels declare a timeField", () => {
    const areas = LLM_INSIGHTS_PANELS.filter(
      (p) => p.type === "stacked-area" || p.type === "stacked-bar",
    );
    expect(areas.length).toBeGreaterThan(0);
    for (const p of areas) {
      expect(p.query.timeField, `panel ${p.id} missing timeField`).toBeTruthy();
    }
  });

  it("orders the panels health, errors, cost, two to a row", () => {
    expect(LLM_INSIGHTS_PANELS.map((p) => p.id)).toEqual([
      "traces-over-time",
      "latency-trend",
      "top-errors",
      "failing-tools",
      "cost-trend",
      "token-trend",
    ]);
    expect(LLM_INSIGHTS_PANELS.every((p) => p.layout.colSpan === 1)).toBe(true);
  });

  it("traces-over-time stacks OK and errored traces, clicked as such", () => {
    const traces = LLM_INSIGHTS_PANELS.find((p) => p.id === "traces-over-time")!;
    expect(traces.type).toBe("stacked-bar");
    const sql = compactSql(traces.query.sql);
    // Each LLM trace once, at its first LLM span, errored if one of its LLM spans is.
    expect(sql).toContain("histogram(first_ts, '{{interval}}') as ts");
    expect(sql).toContain("COUNT(*) - SUM(errored) as ok");
    expect(sql).toContain("SUM(errored) as errored");
    expect(sql).toContain("MIN(_timestamp) as first_ts");
    expect(sql).toContain("GROUP BY trace_id");
    expect(traces.drill).toEqual({ byTraceStart: true, llmSpans: true });
    expect(traces.query.measures?.map((m) => [m.field, m.errored])).toEqual([
      ["ok", false],
      ["errored", true],
    ]);
    expect(traces.query.measures?.every((m) => m.color)).toBe(true);
    // The dashboards stack a breakdown only: the measures share a stack group.
    const schema = buildLLMPanelSchema({ panel: traces, sql: "", stream: "s", t: (k) => k });
    expect(
      schema.config.override_config.map((o: any) => [
        o.field.value,
        o.config.find((c: any) => c.type === "stack_group")?.value,
      ]),
    ).toEqual([
      ["aiObservability.panels.tracesOverTime.ok", "total"],
      ["aiObservability.panels.tracesOverTime.errored", "total"],
    ]);
  });

  // A mixed stream's non-LLM traces stay out of the bars. Agent attributes sit on every span of an
  // agent trace, so its errored child span is an LLM span: the per-trace read needs LLM spans only.
  it("traces-over-time groups only LLM spans per trace, with no semi-join", () => {
    const traces = LLM_INSIGHTS_PANELS.find((p) => p.id === "traces-over-time")!;
    const sql = renderPanelSql(traces.query.sql, {
      stream: "s",
      startTime: 0,
      endTime: 1,
      interval: "1 hour",
      agentFilter: "gen_ai_agent_name = 'a'",
    });
    // The agent filter narrows the per-trace read, not the outer bucketing.
    expect(sql).toContain(
      `FROM "s" WHERE gen_ai_operation_name IS NOT NULL AND (gen_ai_agent_name = 'a') GROUP BY trace_id ) GROUP BY ts`,
    );
    expect(sql).not.toMatch(/trace_id IN|UNION ALL/);
  });

  // What fails, by message: the rows the errors chart cannot show.
  it("top-errors groups errored spans by message, most traces first, ties in a stable order", () => {
    const top = LLM_INSIGHTS_PANELS.find((p) => p.id === "top-errors")!;
    expect(top.type).toBe("error-table");
    expect(top.drill).toEqual({ seriesSql: ERROR_MESSAGE_SQL, errored: true, llmSpans: true });
    const sql = compactSql(top.query.sql);
    expect(sql).toContain(`${ERROR_MESSAGE_SQL} as message`);
    for (const alias of ["as operation", "as operations", "as traces", "as last_seen"]) {
      expect(sql).toContain(alias);
    }
    expect(sql).toContain("WHERE span_status = 'ERROR' AND gen_ai_operation_name IS NOT NULL");
    expect(sql).toMatch(/ORDER BY traces DESC, last_seen DESC, message LIMIT 10$/);
  });

  it("latency-trend is each model's p95 per time bucket, not stacked", () => {
    const latency = LLM_INSIGHTS_PANELS.find((p) => p.id === "latency-trend");
    expect(latency?.type).toBe("line");
    expect(latency?.query).toMatchObject({
      timeField: "ts",
      seriesField: "model",
      valueField: "p95",
      valueFormat: "latency-ms",
    });
    const sql = compactSql(latency!.query.sql);
    expect(sql).toContain("histogram(_timestamp, '{{interval}}') as ts");
    expect(sql).toContain("approx_percentile_cont(duration, 0.95)");
  });

  it("token-trend stacks input and output tokens per bucket", () => {
    const tokens = LLM_INSIGHTS_PANELS.find((p) => p.id === "token-trend")!;
    expect(tokens.type).toBe("stacked-bar");
    expect(tokens.query.seriesField).toBeUndefined();
    expect(tokens.query.measures?.map((m) => m.field)).toEqual(["input_tokens", "output_tokens"]);
    const sql = compactSql(tokens.query.sql);
    expect(sql).toContain("THEN gen_ai_usage_input_tokens ELSE 0 END");
    expect(sql).toContain("THEN gen_ai_usage_output_tokens ELSE 0 END");
  });

  it("failing-tools ranks the 10 tools with the most failed calls", () => {
    const tools = LLM_INSIGHTS_PANELS.find((p) => p.id === "failing-tools")!;
    expect(tools.type).toBe("tool-table");
    const sql = compactSql(tools.query.sql);
    for (const alias of ["as tool", "as failures", "as calls", "as traces", "as last_failed"]) {
      expect(sql).toContain(alias);
    }
    expect(sql).toMatch(/ORDER BY failures DESC LIMIT 10$/);
  });

  // Every panel that groups by model must exclude spans with no model.
  // `gen_ai_operation_name IS NOT NULL` alone also matches `execute_tool`
  // and evaluator spans, which carry no model by design — bucketing them
  // as "unknown" made that synthetic bucket outrank the real models on
  // both the span-count and the (always-zero) token panels.
  it("model-grouped panels filter out spans with no model", () => {
    const modelPanels = ["cost-trend", "latency-trend"];
    for (const id of modelPanels) {
      const panel = LLM_INSIGHTS_PANELS.find((p: LLMPanelDef) => p.id === id);
      expect(panel, `panel ${id} not found`).toBeTruthy();
      const sql = compactSql(panel!.query.sql);
      expect(sql, `panel ${id} must scope to spans that have a model`).toContain(
        "gen_ai_response_model IS NOT NULL",
      );
      expect(sql, `panel ${id} must not invent an "unknown" model bucket`).not.toContain(
        "'unknown'",
      );
    }
  });

  it("per-model trends keep the top 10 models; cost folds the rest, latency drops it", () => {
    const schemaOf = (id: string) =>
      buildLLMPanelSchema({
        panel: LLM_INSIGHTS_PANELS.find((p) => p.id === id)!,
        sql: "",
        stream: "s",
        t: (k) => k,
      });
    expect(schemaOf("cost-trend").config).toMatchObject({
      top_results: 10,
      top_results_others: true,
    });
    // Percentiles of several models do not add up into an "others" line.
    expect(schemaOf("latency-trend").config).toMatchObject({
      top_results: 10,
      top_results_others: false,
    });
    expect(schemaOf("token-trend").config.top_results).toBeUndefined();
  });

  describe("value precision", () => {
    const configOf = (id: string) =>
      buildLLMPanelSchema({
        panel: LLM_INSIGHTS_PANELS.find((p) => p.id === id)!,
        sql: "",
        stream: "s",
        t: (k) => k,
      }).config;
    // The same call the tooltip and the crosshair label make.
    const shown = (id: string, value: number) => {
      const c = configOf(id);
      return formatUnitValue(getUnitValue(value, c.unit, c.unit_custom, c.decimals));
    };

    it("traces-over-time shows exact whole counts, never scaled or with decimals", () => {
      expect(configOf("traces-over-time")).toMatchObject({
        unit: "custom",
        unit_custom: "",
        decimals: 0,
        y_axis_min_interval: 1,
      });
      expect(shown("traces-over-time", 8)).toBe("8");
      expect(shown("traces-over-time", 1450)).toBe("1450");
      expect(shown("traces-over-time", 1_450_000)).toBe("1450000");
      expect(shown("traces-over-time", 0)).toBe("0");
      const c = configOf("traces-over-time");
      expect(formatAxisTickValue(1500, c.unit, c.unit_custom, c.decimals, 500)).toBe("1500");
      expect(formatAxisTickValue(3, c.unit, c.unit_custom, c.decimals, 1)).toBe("3");
    });

    it("token-trend keeps two decimals so scaled token counts stay precise", () => {
      const c = configOf("token-trend");
      expect(c).toMatchObject({ unit: "numbers", decimals: 2 });
      expect(c.y_axis_min_interval).toBeUndefined();
      expect(shown("token-trend", 1_450_000)).toBe("1.45M");
      expect(shown("token-trend", 1450)).toBe("1.45K");
    });

    it("cost and latency keep two decimals in their own units", () => {
      expect(configOf("cost-trend")).toMatchObject({ unit: "currency-dollar", decimals: 2 });
      expect(configOf("latency-trend")).toMatchObject({ unit: "milliseconds", decimals: 2 });
      expect(configOf("cost-trend").y_axis_min_interval).toBeUndefined();
    });
  });
});

/**
 * Evaluate a generated `SUM(CASE WHEN <op predicate> THEN col ELSE 0 END)`
 * over in-memory spans: reads the IN list and the IS NULL branch out of the
 * SQL so the test checks what the query would actually sum.
 */
function evalUsageSum(
  sql: string,
  column: string,
  spans: Array<Record<string, string | number | null>>,
): number {
  const ops = [
    ...(sql.match(/gen_ai_operation_name IN \(([^)]*)\)/)?.[1] ?? "").matchAll(/'([^']+)'/g),
  ].map((m) => m[1]);
  const nullCounts = /gen_ai_operation_name IS NULL OR/.test(sql);
  expect(sql).toContain(`THEN ${column} ELSE 0 END`);
  return spans
    .filter((s) => {
      const op = s.gen_ai_operation_name;
      return op == null ? nullCounts : ops.includes(String(op));
    })
    .reduce((acc, s) => acc + Number(s[column] ?? 0), 0);
}

describe("llmCallUsageSum", () => {
  // An agent span repeats its children's usage; only the LLM calls count.
  it("sums an agent span with two chat children to the children's total", () => {
    const spans = [
      { gen_ai_operation_name: "invoke_agent", gen_ai_usage_total_tokens: 60 },
      { gen_ai_operation_name: "chat", gen_ai_usage_total_tokens: 30 },
      { gen_ai_operation_name: "chat", gen_ai_usage_total_tokens: 30 },
    ];
    const sql = llmCallUsageSum("gen_ai_usage_total_tokens");
    expect(evalUsageSum(sql, "gen_ai_usage_total_tokens", spans)).toBe(60);
  });

  it("counts every generation operation and spans with no operation name", () => {
    const spans = [
      { gen_ai_operation_name: "text_completion", gen_ai_usage_cost: 1 },
      { gen_ai_operation_name: "generate_content", gen_ai_usage_cost: 2 },
      { gen_ai_operation_name: "embeddings", gen_ai_usage_cost: 4 },
      { gen_ai_operation_name: null, gen_ai_usage_cost: 8 },
      { gen_ai_operation_name: "execute_tool", gen_ai_usage_cost: 16 },
      { gen_ai_operation_name: "create_agent", gen_ai_usage_cost: 32 },
    ];
    const sql = llmCallUsageSum("gen_ai_usage_cost");
    expect(evalUsageSum(sql, "gen_ai_usage_cost", spans)).toBe(15);
  });

  it("every panel sums usage columns only over LLM-call spans", () => {
    const usagePanels = LLM_INSIGHTS_PANELS.filter((p) => /gen_ai_usage_/.test(p.query.sql));
    expect(usagePanels.length).toBeGreaterThan(0);
    for (const p of usagePanels) {
      const sql = compactSql(p.query.sql);
      expect(sql, `panel ${p.id} sums usage over every span`).not.toMatch(/SUM\(\s*gen_ai_usage_/i);
      const column = sql.match(/THEN (gen_ai_usage_\w+) ELSE 0 END/)![1];
      const spans = [
        { gen_ai_operation_name: "invoke_agent", [column]: 60 },
        { gen_ai_operation_name: "chat", [column]: 30 },
        { gen_ai_operation_name: "chat", [column]: 30 },
      ];
      expect(evalUsageSum(sql, column, spans), `panel ${p.id}`).toBe(60);
    }
  });
});
