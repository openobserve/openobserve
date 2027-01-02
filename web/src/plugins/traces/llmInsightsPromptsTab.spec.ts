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
  managedPrompt,
  promptColumns,
  promptCoverageSql,
  promptNames,
  promptSpanSql,
  promptTableSql,
  promptVersionNumber,
  toPromptCoverage,
  toPromptRows,
  type PromptColumns,
} from "./llmInsightsPromptsTab";
import { PROMPT_METRICS, promptVersionPanels } from "./config/llmInsightsPromptsPanels";
import { traceListSql } from "./llmInsightsDrill";

const REQUIRED = [
  "gen_ai_prompt_name",
  "trace_id",
  "gen_ai_operation_name",
  "gen_ai_response_model",
  "gen_ai_usage_input_tokens",
  "gen_ai_usage_output_tokens",
  "gen_ai_usage_total_tokens",
  "gen_ai_usage_cost",
];
const OPTIONAL = ["gen_ai_prompt_version", "gen_ai_prompt_label", "gen_ai_usage_cost_status"];

const MINIMAL = promptColumns(new Set(REQUIRED))!;
const ALL = promptColumns(new Set([...REQUIRED, ...OPTIONAL]))!;

const statements = (pc: PromptColumns) => [
  promptCoverageSql("s", "", pc),
  promptTableSql("s", "", pc),
  promptSpanSql({ prompt: "p", version: "2", label: "prod" }, pc),
  ...PROMPT_METRICS.flatMap((m) => {
    const panels = promptVersionPanels("p", m, pc);
    return panels ? [panels.metric.query.sql, panels.errors.query.sql] : [];
  }),
];

describe("promptColumns", () => {
  it("is null without the prompt name, so the tab reads as not instrumented", () => {
    expect(promptColumns(new Set(REQUIRED.filter((c) => c !== "gen_ai_prompt_name")))).toBeNull();
  });

  it("flags version, label and cost status", () => {
    expect(MINIMAL).toEqual({ version: false, label: false, costStatus: false });
    expect(ALL).toEqual({ version: true, label: true, costStatus: true });
  });
});

describe("column gating", () => {
  it("never names a version, label or cost-status column the stream lacks", () => {
    for (const sql of statements(MINIMAL)) {
      for (const col of OPTIONAL) expect(sql).not.toContain(col);
    }
  });

  it("has no version charts without the version column", () => {
    expect(promptVersionPanels("p", "requests", MINIMAL)).toBeNull();
  });

  it("groups by version and label only when the stream has them", () => {
    expect(promptTableSql("s", "", MINIMAL)).toContain("GROUP BY gen_ai_prompt_name ORDER BY");
    expect(promptTableSql("s", "", ALL)).toContain(
      "GROUP BY gen_ai_prompt_name, COALESCE(CAST(gen_ai_prompt_version AS VARCHAR), ''), COALESCE(gen_ai_prompt_label, '')",
    );
  });
});

describe("SQL", () => {
  it("reads model calls that name a prompt, in scope, ranked by requests with one extra row", () => {
    const sql = promptTableSql("s", "gen_ai_agent_id = 'a'", ALL);
    expect(sql).toContain("gen_ai_response_model IS NOT NULL");
    expect(sql).toContain("gen_ai_prompt_name IS NOT NULL AND gen_ai_prompt_name != ''");
    expect(sql).toContain("AND (gen_ai_agent_id = 'a')");
    expect(sql).toMatch(/ORDER BY requests DESC, prompt, prompt_version, prompt_label LIMIT 21$/);
  });

  it("drills into exactly the spans a row counted", () => {
    expect(promptSpanSql({ prompt: "o'p", version: "3", label: "" }, ALL)).toContain(
      "gen_ai_prompt_name = 'o''p' AND CAST(gen_ai_prompt_version AS VARCHAR) = '3' AND " +
        "(gen_ai_prompt_label IS NULL OR gen_ai_prompt_label = '')",
    );
    expect(promptSpanSql({ prompt: "p", version: "", label: "x" }, MINIMAL)).not.toContain(
      "version",
    );
  });

  it("the drill's trace list keeps the row's spans", () => {
    const spanSql = promptSpanSql({ prompt: "p", version: "3", label: "prod" }, ALL);
    expect(traceListSql("s", { startTime: 0, endTime: 1, spanSql }, "")).toContain(
      `max(CASE WHEN ${spanSql} THEN 1 ELSE 0 END) = 1`,
    );
  });
});

describe("version panels", () => {
  it("gives each metric its own panel id, and the error chart another", () => {
    const ids = PROMPT_METRICS.map((m) => promptVersionPanels("p", m, ALL)!.metric.id);
    expect(new Set(ids).size).toBe(PROMPT_METRICS.length);
    expect(ids).not.toContain(promptVersionPanels("p", "requests", ALL)!.errors.id);
  });

  it("keeps the chosen prompt, quoted, and only versioned calls", () => {
    const { metric } = promptVersionPanels("o'p", "p95", ALL)!;
    expect(metric.query.sql).toContain("gen_ai_prompt_name = 'o''p'");
    expect(metric.query.sql).toContain("CAST(gen_ai_prompt_version AS VARCHAR) != ''");
    expect(metric.query.sql).toContain("{{scope}}");
    expect(metric.query.valueFormat).toBe("latency-ms");
  });

  it("drills a version of the chosen prompt only, errored on the error chart", () => {
    const { metric, errors } = promptVersionPanels("p", "requests", ALL)!;
    expect(metric.drill?.seriesSql).toBe(
      "CASE WHEN gen_ai_prompt_name = 'p' THEN CAST(gen_ai_prompt_version AS VARCHAR) END",
    );
    expect(metric.drill?.errored).toBeUndefined();
    expect(errors.drill?.errored).toBe(true);
  });

  it("averages cost over priced calls only", () => {
    const sql = promptVersionPanels("p", "cost", ALL)!.metric.query.sql;
    expect(sql).toContain("COALESCE(gen_ai_usage_cost_status, '') != 'unpriced'");
    expect(
      promptVersionPanels("p", "cost", { ...ALL, costStatus: false })!.metric.query.sql,
    ).not.toContain("gen_ai_usage_cost_status");
  });
});

describe("row mapping", () => {
  const hit = {
    prompt: "triage",
    prompt_version: "3",
    prompt_label: "production",
    requests: 200,
    errors: 5,
    p95_us: 1_500_000,
    input_mean: 812.4,
    output_mean: null,
    cost: 4,
    tokens: 90_000,
    unpriced: 0,
    first_seen: 10,
    last_seen: 20,
  };

  it("maps a row, keeping unreported means as null so they show —, not 0", () => {
    const [row] = toPromptRows([hit]);
    expect(row).toMatchObject({
      prompt: "triage",
      version: "3",
      label: "production",
      requests: 200,
      errorRate: 2.5,
      p95Us: 1_500_000,
      inputMean: 812.4,
      outputMean: null,
      cost: 4,
      firstSeen: 10,
      lastSeen: 20,
    });
  });

  it("keys rows by name, version and label, so an absent version stays a row of its own", () => {
    const rows = toPromptRows([hit, { ...hit, prompt_version: "" }, { ...hit, prompt_label: "" }]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(3);
  });

  it("lists distinct prompt names in row order", () => {
    const rows = toPromptRows([hit, { ...hit, prompt_version: "2" }, { ...hit, prompt: "b" }]);
    expect(promptNames(rows)).toEqual(["triage", "b"]);
  });

  it("maps coverage, with no version count without the column", () => {
    const c = { calls: 10, prompt_calls: 4, prompts: 2, versions: 3 };
    expect(toPromptCoverage(c, ALL)).toEqual({
      calls: 10,
      promptCalls: 4,
      prompts: 2,
      versions: 3,
    });
    expect(toPromptCoverage(c, MINIMAL).versions).toBeNull();
    expect(promptCoverageSql("s", "", MINIMAL)).not.toContain("versions");
  });
});

describe("managed prompts", () => {
  const prompts = [
    { name: "triage", entityId: "e1" },
    { name: "dup", entityId: "e2" },
    { name: "dup", entityId: "e3" },
  ];

  it("links a name only when exactly one prompt has it", () => {
    expect(managedPrompt(prompts, "triage")?.entityId).toBe("e1");
    expect(managedPrompt(prompts, "dup")).toBeNull();
    expect(managedPrompt(prompts, "unknown")).toBeNull();
  });

  it("reads a stored version number, not a label or free text", () => {
    expect(promptVersionNumber("3")).toBe(3);
    expect(promptVersionNumber("")).toBeNull();
    expect(promptVersionNumber("v3")).toBeNull();
    expect(promptVersionNumber("0")).toBeNull();
  });
});
