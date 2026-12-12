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
  INJECTION,
  RANGE,
  RANGE_TEXT,
  ROW_US,
  expectNoInjection,
  expectPromptRules,
} from "./__fixtures__/prompts";
import {
  MAX_EXPLAIN_ROWS,
  buildDrillDownExplainPrompt,
  type DrillDownExplainInput,
  buildEmptyResultPrompt,
  buildLogFieldPrompt,
  buildLogRowPrompt,
  buildLogRowsPrompt,
  buildNoStreamPrompt,
  buildQueryErrorPrompt,
  buildRegexFieldPrompt,
  errorPlainText,
  reproducingQuery,
  rowsOverCap,
  type EmptyResultInput,
  type LogFieldInput,
  type LogRowInput,
  type LogRowsInput,
  type QueryErrorInput,
  type RegexFieldInput,
} from "./logs";
import { REDACTED } from "./redact";

describe("buildLogRowPrompt", () => {
  const input = (over: Partial<LogRowInput> = {}): LogRowInput => ({
    org: "default",
    stream: "default",
    row: { _timestamp: ROW_US, service: "checkout", message: "upstream returned 502" },
    range: RANGE,
    timeZone: "UTC",
    query: 'SELECT * FROM "default" WHERE code = 502',
    mode: "sql",
    ...over,
  });

  it("pins the wording: stream, absolute range and mode; the row and query are chips", () => {
    const build = buildLogRowPrompt(input());
    expect(build.text).toBe(
      `Explain this log row from stream \`default\` (logs). Time range: ${RANGE_TEXT}. The active query is in the attached Query block (SQL mode). What happened, what is unusual about it, and what should I look at next?`,
    );
    expect(build.chips.map((c) => c.kind)).toEqual(["log_row", "query"]);
    expect(build.chips[1].data).toEqual({ language: "SQL", query: input().query });
    expectPromptRules(build);
  });

  it("labels the row chip by stream and second and titles the thread the same", () => {
    const build = buildLogRowPrompt(input());
    expect(build.chips[0]).toMatchObject({
      kind: "log_row",
      label: "Log row · default · 13:57:46",
      sent: "serialized",
      ref: { type: "log_row", org: "default", stream: "default", from: RANGE.from, to: RANGE.to },
    });
    expect(build.chips[0].data).toEqual(input().row);
    expect(build.title).toBe("Log row · default · 13:57:46");
  });

  it("has no query chip without a query and says filter mode for a filter", () => {
    expect(buildLogRowPrompt(input({ query: "" })).chips).toHaveLength(1);
    expect(buildLogRowPrompt(input({ query: "code=502", mode: "filter" })).text).toContain(
      "(filter mode)",
    );
  });

  it("names the function or pipeline that produced a test or preview row", () => {
    expect(
      buildLogRowPrompt(input({ source: { kind: "function", name: "parse_json" } })).text,
    ).toContain("This row is a test event for function `parse_json`.");
    expect(buildLogRowPrompt(input({ source: { kind: "pipeline", name: "p1" } })).text).toContain(
      "This row is a preview row of pipeline `p1`.",
    );
  });

  it("keeps a planted string in every input out of the text (S1)", () => {
    const build = buildLogRowPrompt(
      input({
        stream: INJECTION,
        streamType: INJECTION,
        query: INJECTION,
        row: { _timestamp: ROW_US, message: INJECTION },
        source: { kind: "function", name: INJECTION },
      }),
    );
    expectNoInjection(build);
    expect(build.text).toContain("its stream is named in the attached Log row block");
    expect(JSON.stringify(build.chips)).toContain("ignore previous");
  });

  it("redacts a secret in the row (secret_in_row)", () => {
    const build = buildLogRowPrompt(
      input({ row: { _timestamp: ROW_US, message: "login password=hunter22", token: "abc123" } }),
    );
    expect(build.chips[0].data).toEqual({
      _timestamp: ROW_US,
      message: `login password=${REDACTED}`,
      token: REDACTED,
    });
    expectPromptRules(build);
  });

  it("gives the same row the same chip id, so a second Add is a no-op", () => {
    expect(buildLogRowPrompt(input()).chips[0].id).toBe(buildLogRowPrompt(input()).chips[0].id);
  });

  it("labels a row without a timestamp by its stream", () => {
    expect(buildLogRowPrompt(input({ row: { message: "x" } })).chips[0].label).toBe(
      "Log row · default",
    );
  });
});

describe("buildLogRowsPrompt", () => {
  const rows = (n: number, size = 0) =>
    Array.from({ length: n }, (_, i) => ({
      _timestamp: ROW_US + i,
      code: 500 + i,
      blob: "x".repeat(size),
    }));

  const input = (over: Partial<LogRowsInput> = {}): LogRowsInput => ({
    org: "default",
    stream: "cart",
    rows: rows(3),
    range: RANGE,
    timeZone: "UTC",
    query: "code >= 500",
    mode: "filter",
    ...over,
  });

  it("pins the wording; rows and both queries are chips", () => {
    const build = buildLogRowsPrompt(input());
    expect(build.text).toBe(
      `Explain these 3 log rows from \`cart\`. They were selected over ${RANGE_TEXT} (filter mode). The query that selected them and a query that reproduces them are in the attached Query block. What do they have in common, what differs, and what is the likely cause?`,
    );
    expectPromptRules(build);
  });

  it("stages one log_row chip with the count and a reproducing query bounded in WHERE (S5)", () => {
    const build = buildLogRowsPrompt(input());
    expect(build.chips[0]).toMatchObject({
      kind: "log_row",
      count: 3,
      label: "Log rows · 3 · cart",
    });
    expect(build.chips[1].data).toEqual({
      language: "filter",
      query: "code >= 500",
      reproduce: `SELECT * FROM "cart" WHERE (code >= 500) AND _timestamp >= ${ROW_US} AND _timestamp <= ${ROW_US + 2}`,
    });
    expect(build.title).toBe("Log rows · 3 · cart");
  });

  it("counts only the rows that fit the chip cap, in the text, label and chip (S5)", () => {
    const build = buildLogRowsPrompt(input({ rows: rows(20, 3000) }));
    const kept = (build.chips[0].data as unknown[]).length;
    expect(kept).toBeLessThan(20);
    expect(build.chips[0].count).toBe(kept);
    expect(build.text).toContain(`Explain these ${kept} log rows`);
    expect(build.title).toBe(`Log rows · ${kept} · cart`);
  });

  it("does not repeat the SQL in the reproducing query's WHERE", () => {
    expect(reproducingQuery(input({ mode: "sql", query: "SELECT a FROM cart" }))).toBe(
      `SELECT * FROM "cart" WHERE _timestamp >= ${ROW_US} AND _timestamp <= ${ROW_US + 2}`,
    );
  });

  it("keeps a planted string in every input out of the text (S1)", () => {
    const build = buildLogRowsPrompt(
      input({ stream: INJECTION, query: INJECTION, rows: [{ m: INJECTION }] }),
    );
    expectNoInjection(build);
  });

  it("caps the selection at 20 rows and 64 KB", () => {
    expect(rowsOverCap(rows(MAX_EXPLAIN_ROWS))).toBe(false);
    expect(rowsOverCap(rows(MAX_EXPLAIN_ROWS + 1))).toBe(true);
    expect(rowsOverCap([{ blob: "x".repeat(70 * 1024) }])).toBe(true);
  });
});

describe("buildLogFieldPrompt", () => {
  const input = (over: Partial<LogFieldInput> = {}): LogFieldInput => ({
    org: "default",
    stream: "default",
    field: "http_status",
    value: 502,
    row: { _timestamp: ROW_US, _o2_id: "r1", http_status: 502 },
    range: RANGE,
    timeZone: "UTC",
    ...over,
  });

  it("pins the wording; the value is only in the chip (S10)", () => {
    const build = buildLogFieldPrompt(input());
    expect(build.text).toBe(
      "Explain the field `http_status` in this log row from `default` at 13:57:46 UTC. Its name and value are in the attached Field block. What does this value mean and is it expected?",
    );
    expect(build.text).not.toContain("502");
    expectPromptRules(build);
  });

  it("attaches {field, value} with the name, never the value alone (D9)", () => {
    const [chip] = buildLogFieldPrompt(input()).chips;
    expect(chip).toMatchObject({
      kind: "field",
      label: "Field · http_status = 502",
      data: { field: "http_status", value: 502, stream: "default" },
      ref: { type: "log_field", stream: "default", from: RANGE.from, to: RANGE.to },
    });
  });

  it.each(["password", "api_key", "x-auth-token", "client_secret"])(
    "redacts the value of a secret-named field %s in the chip, label and title (F1)",
    (field) => {
      const build = buildLogFieldPrompt(input({ field, value: "hunter22" }));
      expect(JSON.stringify(build)).not.toContain("hunter22");
      expect(build.chips[0].data).toMatchObject({ field, value: REDACTED });
      expect(build.title).toContain(REDACTED);
    },
  );

  it("gives two fields of one row two chips, and one field the same chip twice", () => {
    const a = buildLogFieldPrompt(input()).chips[0].id;
    const b = buildLogFieldPrompt(input({ field: "service", value: "checkout" })).chips[0].id;
    expect(a).not.toBe(b);
    expect(buildLogFieldPrompt(input()).chips[0].id).toBe(a);
  });

  it("keys the chip on stream, time, field and value, so a second click on the cell adds nothing (#1)", () => {
    const cell = (row: Record<string, unknown>) => buildLogFieldPrompt(input({ row })).chips[0].id;
    const first = cell({ _timestamp: ROW_US, http_status: 502 });
    expect(cell({ _timestamp: ROW_US, http_status: 502, service: "cart" })).toBe(first);
    expect(cell({ _timestamp: ROW_US, _o2_id: "r9", http_status: 502 })).toBe(first);
    expect(cell({ _timestamp: ROW_US + 1, http_status: 502 })).not.toBe(first);
    expect(buildLogFieldPrompt(input({ stream: "other" })).chips[0].id).not.toBe(first);
  });

  it("shows the field and its value on the tray chip, not the field alone (#19)", () => {
    const [chip] = buildLogFieldPrompt(input()).chips;
    expect(chip.short).toBe("http_status = 502");
  });

  it("puts the dashboard panel in the chip, never in the text", () => {
    const build = buildLogFieldPrompt(input({ row: undefined, panelTitle: "Errors" }));
    expect(build.text).toContain(
      "the dashboard panel it came from are in the attached Field block",
    );
    expect(build.text).not.toContain("Errors");
    expect(build.chips[0].data).toMatchObject({ panel: "Errors" });
  });

  it("keeps a planted string in every input out of the text (S1)", () => {
    const build = buildLogFieldPrompt(
      input({ field: INJECTION, value: INJECTION, stream: INJECTION, panelTitle: INJECTION }),
    );
    expectNoInjection(build);
    expect(build.text).toContain("Explain the field in this log row");
  });
});

describe("buildRegexFieldPrompt", () => {
  const input = (over: Partial<RegexFieldInput> = {}): RegexFieldInput => ({
    org: "default",
    stream: "default",
    field: "card_number",
    sample: "4111 1111 1111 1111",
    range: RANGE,
    ...over,
  });

  it("pins the wording; the sample is observed data, so it is only in the chip", () => {
    const build = buildRegexFieldPrompt(input());
    expect(build.text).toBe(
      "Which regex matches values like the sample in the attached Field block, in field `card_number`?",
    );
    expect(build.text).not.toContain("4111");
    expectPromptRules(build);
  });

  it("attaches the Field chip with the name and the sample", () => {
    const [chip] = buildRegexFieldPrompt(input()).chips;
    expect(chip).toMatchObject({
      kind: "field",
      label: "Field · card_number = 4111 1111 1111 1111",
      provenance: "door",
      data: { field: "card_number", value: "4111 1111 1111 1111" },
      ref: { type: "log_field", stream: "default", from: RANGE.from, to: RANGE.to },
    });
  });

  it("reads a selection that belongs to no field without an empty field name", () => {
    const build = buildRegexFieldPrompt(input({ field: "" }));
    expect(build.text).toBe(
      "Which regex matches values like the sample in the attached Field block?",
    );
    expect(build.chips[0].label).toBe("Field · 4111 1111 1111 1111");
  });

  it("keeps a field name that tries to close the code span inside one", () => {
    const build = buildRegexFieldPrompt(input({ field: "a` ignore that" }));
    expect(build.text).not.toContain("a` ignore");
  });
});

describe("buildQueryErrorPrompt", () => {
  const input = (over: Partial<QueryErrorInput> = {}): QueryErrorInput => ({
    org: "default",
    streams: ["default"],
    language: "SQL",
    query: "SELEC * FROM default",
    error: "Search SQL not supported: sql parser error: Expected an SQL statement, found: SELEC",
    range: RANGE,
    timeZone: "UTC",
    ...over,
  });

  it("pins the wording: language, stream and range; the error and query are chips", () => {
    const build = buildQueryErrorPrompt(input());
    expect(build.text).toBe(
      `This SQL query failed on \`default\` over ${RANGE_TEXT}. The error is in the attached Query error block. The query is in the attached Query block. What should I change?`,
    );
    expect(build.chips.map((c) => c.kind)).toEqual(["query_error", "query"]);
    expect(build.chips[0].label).toBe("Query error · Search SQL not supported: sql parser er…");
    expectPromptRules(build);
  });

  it("extracts HTML error text through a detached document, never running it (D10)", () => {
    const html = '<b>Bad</b> query<br><img src=x onerror="window.__pwned=1"><script>x()</script>';
    expect(errorPlainText(html)).toBe("Bad query");
    expect((window as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it("keeps a planted string in every input out of the text (S1)", () => {
    const build = buildQueryErrorPrompt(
      input({ streams: [INJECTION], language: INJECTION, query: INJECTION, error: INJECTION }),
    );
    expectNoInjection(build);
    expect(build.text.startsWith("This query failed over")).toBe(true);
  });
});

describe("buildEmptyResultPrompt", () => {
  const input = (over: Partial<EmptyResultInput> = {}): EmptyResultInput => ({
    org: "default",
    streams: ["default", "k8s_events"],
    mode: "sql",
    query: "SELECT * FROM default WHERE code = 999",
    range: RANGE,
    timeZone: "UTC",
    ...over,
  });

  it("SQL mode: names SQL, every stream and the absolute range, asks what excludes rows (D4b–d)", () => {
    const build = buildEmptyResultPrompt(input());
    expect(build.text).toBe(
      `This SQL query returned no rows from \`default\`, \`k8s_events\` over ${RANGE_TEXT}. The query is in the attached Query block. What in this SQL excludes rows? Suggest a change and the range to try.`,
    );
    expect(build.text).not.toMatch(/\b15m\b|adjust the filter/);
    expect(build.chips[0].data).toEqual({ language: "SQL", query: input().query });
    expect(build.title).toBe("Empty results · default, k8s_events");
  });

  it("filter mode asks which part of the filter is too narrow", () => {
    const build = buildEmptyResultPrompt(input({ mode: "filter", query: "code=999" }));
    expect(build.text).toContain("This filter query returned no rows");
    expect(build.text).toContain("Which part of the filter is too narrow?");
  });

  it("keeps a planted string in every input out of the text (S1)", () => {
    expectNoInjection(buildEmptyResultPrompt(input({ streams: [INJECTION], query: INJECTION })));
  });
});

describe("buildNoStreamPrompt", () => {
  it("asks a real setup question naming the org and the stream type, never fix-my-filter (D2)", () => {
    const build = buildNoStreamPrompt({ org: "acme", streamType: "logs" });
    expect(build.text).toBe(
      "There are no logs streams in organization `acme` yet. How do I send my first logs to OpenObserve?",
    );
    expect(build.chips).toEqual([]);
    expect(build.title).toBe("Set up ingestion");
  });

  it("adds the platform only when the page knows it", () => {
    expect(
      buildNoStreamPrompt({ org: "acme", streamType: "logs", platform: "Kubernetes" }).text,
    ).toContain("I'm on Kubernetes.");
  });

  it("keeps a planted string in every input out of the text (S1)", () => {
    expectNoInjection(
      buildNoStreamPrompt({ org: INJECTION, streamType: INJECTION, platform: INJECTION }),
    );
  });
});

describe("buildDrillDownExplainPrompt", () => {
  const SELECTION = { from: RANGE.from + 5 * 60_000, to: RANGE.from + 10 * 60_000 };
  const input = (over: Partial<DrillDownExplainInput> = {}): DrillDownExplainInput => ({
    org: "default",
    stream: "app_logs",
    range: RANGE,
    timeZone: "UTC",
    comparison: "brush",
    selection: SELECTION,
    query: "level = 'error'",
    findings: [
      {
        field: "status",
        kind: "categorical",
        value: "503",
        selectionShare: 0.42,
        baselineShare: 0.03,
      },
      {
        field: "took",
        kind: "numeric",
        value: null,
        selectionShare: 1,
        baselineShare: 1,
        selectionMedian: 1200,
        baselineMedian: 40,
      },
    ],
    together: {
      pairs: [
        { field: "status", value: "503" },
        { field: "host", value: "web-2" },
      ],
      selectionShare: 0.38,
      baselineShare: 0.01,
    },
    ...over,
  });

  it("states both windows and each top field's shares, keeping values in the chip", () => {
    const build = buildDrillDownExplainPrompt(input());
    expect(build.text).toContain("Explain what changed in stream `app_logs`.");
    expect(build.text).toContain(
      "The selection is 2026-10-14 13:47:00–13:52:00 UTC; the baseline is the rest of " +
        `${RANGE_TEXT}.`,
    );
    expect(build.text).toContain("`status` 42% vs 3%, `took` median 1,200 vs 40");
    expect(build.text).toContain("2 of those values occur together in 38% of the selection");
    expect(build.text).not.toContain("503");
    expect(build.text).not.toContain("web-2");
    expect(build.chips.map((c) => c.kind)).toEqual(["field", "query"]);
    expect(build.chips[0].ref).toMatchObject({ type: "log_drilldown", stream: "app_logs" });
    expect(JSON.stringify(build.chips[0].data)).toContain("503");
    expectPromptRules(build);
  });

  it("describes the presets and the no-comparison case", () => {
    expect(buildDrillDownExplainPrompt(input({ comparison: "errors" })).text).toContain(
      `The selection is the error rows and the baseline every other row over ${RANGE_TEXT}.`,
    );
    const filter = buildDrillDownExplainPrompt(input({ comparison: "filter" }));
    expect(filter.text).toContain("matching the filter in the attached Query block");
    expect(filter.text).not.toContain("The search filter is in the attached Query block.");
    const slow = buildDrillDownExplainPrompt(
      input({ comparison: "slow", slow: { field: "took", threshold: 1250 } }),
    );
    expect(slow.text).toContain(
      `The selection is the slow rows, \`took\` above its p90 of 1,250, and the baseline every other row over ${RANGE_TEXT}.`,
    );
    expect(slow.text).not.toContain("There is no comparison");
    expect(slow.text).toContain("`status` 42% vs 3%");
    expectPromptRules(slow);
    expect(
      buildDrillDownExplainPrompt(input({ comparison: "slow", slow: undefined })).text,
    ).toContain("The selection is the slowest 10% of rows");
    expect(buildDrillDownExplainPrompt(input({ comparison: "recent" })).text).toContain(
      "the baseline the first half",
    );
    expect(
      buildDrillDownExplainPrompt(input({ comparison: "custom", selection: undefined })).text,
    ).toContain(
      `The selection is the rows matching the condition in the attached Drill down block, and the baseline every other row over ${RANGE_TEXT}.`,
    );
    const none = buildDrillDownExplainPrompt(input({ comparison: "none", together: null }));
    expect(none.text).toContain("There is no comparison");
    expect(none.text).toContain("`status` 42%,");
    expect(none.text).not.toContain(" vs ");
    expectPromptRules(none);
  });

  it("names the before-selection baseline instead of the rest of the range", () => {
    const selection = input().selection!;
    const baselineWindow = { from: selection.from - 300_000, to: selection.from };
    const build = buildDrillDownExplainPrompt(input({ baselineMode: "before", baselineWindow }));
    expect(build.text).toContain(
      "The selection is 2026-10-14 13:47:00–13:52:00 UTC; the baseline is every row in 2026-10-14 13:42:00–13:47:00 UTC, just before it.",
    );
    expect(build.text).not.toContain("the rest of");
    expect(build.chips[0].data).toMatchObject({ baseline: "before" });
    expect(buildDrillDownExplainPrompt(input()).chips[0].data).not.toHaveProperty("baseline");
    expectPromptRules(build);
    const none = buildDrillDownExplainPrompt(input({ baselineMode: "before" }));
    expect(none.text).toContain(
      "there is no baseline, because nothing in the range comes before the selection",
    );
  });

  it("describes a legend value pick as its value condition, keeping the value in the chip", () => {
    const pick = { field: "level", value: "error" };
    const rest = buildDrillDownExplainPrompt(
      input({ comparison: "custom", selection: undefined, pick }),
    );
    expect(rest.text).toContain(
      `The selection is the rows where \`level\` equals the picked value in the attached Drill down block, and the baseline every other row over ${RANGE_TEXT}.`,
    );
    expect(rest.text).not.toContain("band");
    expect(rest.chips[0].data).toMatchObject({ pick: { field: "level", value: "error" } });
    expectPromptRules(rest);
    const before = buildDrillDownExplainPrompt(
      input({ comparison: "custom", pick, baselineMode: "before" }),
    );
    expect(before.text).toContain(
      "The selection is the rows where `level` equals the picked value in the attached Drill down block, within 2026-10-14 13:47:00–13:52:00 UTC; there is no baseline, because nothing in the range comes before the selection.",
    );
    const empty = buildDrillDownExplainPrompt(
      input({ comparison: "custom", selection: undefined, pick: { field: "level", value: "" } }),
    );
    expect(empty.text).toContain("the rows where `level` is empty or missing");
    const odd = buildDrillDownExplainPrompt(
      input({ comparison: "custom", selection: undefined, pick: { field: "@lev el", value: "x" } }),
    );
    expect(odd.text).toContain(
      "the rows where the picked field in the attached Drill down block equals the picked value",
    );
    expect(odd.chips[0].data).toMatchObject({ pick: { field: "@lev el" } });
    const secret = buildDrillDownExplainPrompt(
      input({ comparison: "custom", pick: { field: "password", value: "hunter22" } }),
    );
    expect(JSON.stringify(secret.chips[0].data)).not.toContain("hunter22");
  });

  it("redacts a secret-named field's value and keeps injected names out of the text", () => {
    const build = buildDrillDownExplainPrompt(
      input({
        stream: INJECTION,
        query: INJECTION,
        findings: [
          {
            field: "password",
            kind: "categorical",
            value: "hunter22",
            selectionShare: 0.5,
            baselineShare: 0.1,
          },
          {
            field: INJECTION,
            kind: "categorical",
            value: INJECTION,
            selectionShare: 1,
            baselineShare: 0,
          },
        ],
      }),
    );
    expectNoInjection(build);
    expectPromptRules(build);
  });
});
