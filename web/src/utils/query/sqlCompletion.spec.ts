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

// TDD spec for the shared SQL completion catalog (tmp/code.md Phase 1).
// Covers: A1 (kinds), A2 (static labels), A3 (argument quoting),
// A5 (insertTextRules string -> enum), N7 (field forwarding), C1 (no pre-filter),
// D7/N2 (single catalog shared by every surface).

import { describe, it, expect } from "vitest";
import {
  SQL_FUNCTIONS,
  SQL_KEYWORDS,
  SQL_CLAUSE_KEYWORDS,
  buildCompletionItems,
  buildFieldEntry,
  isTimestampColumn,
  withoutTimestampColumn,
  type SqlCompletionEntry,
} from "./sqlCompletion";

// Mirrors monaco.languages.CompletionItemKind (verified in
// monaco-editor/esm/vs/editor/common/languages.js byKind map).
const KINDS = {
  Method: 0,
  Function: 1,
  Constructor: 2,
  Field: 3,
  Variable: 4,
  Operator: 11,
  Value: 13,
  Keyword: 17,
  Text: 18,
  Snippet: 27,
} as const;

// Mirrors monaco.languages.CompletionItemTag.
const TAGS = { Deprecated: 1 } as const;

// Mirrors monaco.languages.CompletionItemInsertTextRule.
const INSERT_RULES = {
  None: 0,
  KeepWhitespace: 1,
  InsertAsSnippet: 4,
} as const;

const range = { startLineNumber: 1, endLineNumber: 1, startColumn: 1, endColumn: 1 };

const build = (opts: Partial<Parameters<typeof buildCompletionItems>[0]> = {}) =>
  buildCompletionItems({
    keywords: [],
    suggestions: [],
    word: "",
    range,
    kinds: KINDS,
    insertTextRules: INSERT_RULES,
    ...opts,
  });

const byName = (name: string): SqlCompletionEntry => {
  const found = SQL_FUNCTIONS.find((f) => f.name === name);
  if (!found) throw new Error(`SQL_FUNCTIONS is missing "${name}"`);
  return found;
};

// ───────────────────────────────────────────────────────────────────────────
// A1 — completion item kinds
// ───────────────────────────────────────────────────────────────────────────

describe("A1 — every function is kind Function, never Text", () => {
  it("no catalog function is kind Text (the 'abc' glyph)", () => {
    const textKinded = SQL_FUNCTIONS.filter((f) => f.kind === "Text");
    expect(textKinded).toEqual([]);
  });

  it("every catalog function declares kind Function", () => {
    for (const fn of SQL_FUNCTIONS) {
      expect(fn.kind, `${fn.name} should be kind Function`).toBe("Function");
    }
  });

  it("maps kind Function to monaco's numeric 1 (symbolFunction glyph)", () => {
    const items = build({ suggestions: [byName("approx_topk")] });
    expect(items[0].kind).toBe(KINDS.Function);
  });

  it("comparison operators are kind Operator, not Keyword", () => {
    for (const op of ["=", "!=", "<>", ">", "<", ">=", "<="]) {
      const entry = SQL_KEYWORDS.find((k) => k.label === op);
      expect(entry, `SQL_KEYWORDS is missing operator "${op}"`).toBeDefined();
      expect(entry!.kind, `operator ${op}`).toBe("Operator");
    }
  });

  it("logical/predicate words are kind Keyword", () => {
    for (const kw of ["and", "or", "like", "in", "not in", "between", "is null"]) {
      const entry = SQL_KEYWORDS.find((k) => k.name === kw);
      expect(entry, `SQL_KEYWORDS is missing keyword "${kw}"`).toBeDefined();
      expect(entry!.kind, `keyword ${kw}`).toBe("Keyword");
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
// A2 — static labels (no typed-token interpolation)
// ───────────────────────────────────────────────────────────────────────────

describe("A2 — labels are static strings, never functions of the typed token", () => {
  it("no catalog entry exposes a callable label", () => {
    for (const entry of [...SQL_FUNCTIONS, ...SQL_KEYWORDS]) {
      expect(typeof entry.label, `${entry.name} label`).toBe("string");
    }
  });

  it("no catalog entry exposes a callable insertText", () => {
    for (const entry of [...SQL_FUNCTIONS, ...SQL_KEYWORDS]) {
      expect(typeof entry.insertText, `${entry.name} insertText`).toBe("string");
    }
  });

  it("function labels are the bare function name — no embedded arguments", () => {
    // The screenshot bug: label read "approx_topk('a', 10)" with a frozen 'a'.
    expect(byName("approx_topk").label).toBe("approx_topk");
    expect(byName("match_all").label).toBe("match_all");
    expect(byName("histogram").label).toBe("histogram");
  });

  it("labels never contain a quote character", () => {
    for (const fn of SQL_FUNCTIONS) {
      expect(fn.label, `${fn.name} label must not embed a literal`).not.toContain("'");
    }
  });

  it("produces identical items regardless of what the user has typed", () => {
    // Guards the staleness class of bug outright: item content cannot depend on `word`.
    const atA = build({ suggestions: SQL_FUNCTIONS, word: "a" });
    const atAppr = build({ suggestions: SQL_FUNCTIONS, word: "appr" });
    expect(atA).toEqual(atAppr);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// A3 — argument quoting
// ───────────────────────────────────────────────────────────────────────────

describe("A3 — column arguments are unquoted, literal arguments are quoted", () => {
  // Functions whose FIRST argument is a column/expression reference.
  const COLUMN_FIRST = [
    "re_match",
    "re_not_match",
    "str_match",
    "str_match_ignore_case",
    "arr_descending",
    "arrcount",
    "arrsort",
    "cast_to_arr",
    "arrindex",
    "arrjoin",
    "arrzip",
    "spath",
    "to_array_string",
    "sum",
    "avg",
    "count",
    "max",
    "min",
    "histogram",
    "approx_topk",
    "approx_topk_distinct",
    "unnest",
    "array_extract",
  ];

  it.each(COLUMN_FIRST)("%s does not wrap its first argument in quotes", (name) => {
    const insertText = byName(name).insertText;
    // First argument begins right after "name(" and must not open with a quote.
    const firstArg = insertText.slice(name.length + 1);
    expect(firstArg.startsWith("'"), `${name} => ${insertText}`).toBe(false);
  });

  it("sum/avg/count/max/min take a bare column tab stop", () => {
    for (const agg of ["sum", "avg", "count", "max", "min"]) {
      expect(byName(agg).insertText).toBe(`${agg}(\${1:field})`);
    }
  });

  it("histogram takes an unquoted column and a quoted interval", () => {
    // Real usage in the app: histogram(_timestamp, '30 second') — useAlertForm.ts:463
    expect(byName("histogram").insertText).toBe("histogram(${1:_timestamp}, '${2:30 second}')");
  });

  it("spath takes an unquoted column and a quoted path", () => {
    // Backend tests use spath(object, 'nested.value') — first arg is an expression.
    expect(byName("spath").insertText).toBe("spath(${1:field}, '${2:path}')");
  });

  it("approx_topk takes an unquoted column and a numeric k", () => {
    expect(byName("approx_topk").insertText).toBe("approx_topk(${1:field}, ${2:10})");
  });

  it("arrcount takes a bare array column (arrcount_udf.rs:51)", () => {
    expect(byName("arrcount").insertText).toBe("arrcount(${1:field})");
  });

  // The COLUMN_FIRST sweep above only inspects argument 1. Functions with more
  // than one column argument need an exact snippet so a later one cannot stay
  // quoted unnoticed.
  it("arrzip keeps BOTH column arguments unquoted and quotes only the delimiter", () => {
    expect(byName("arrzip").insertText).toBe("arrzip(${1:field1}, ${2:field2}, '${3:delimiter}')");
  });

  it("arrindex keeps the column unquoted and both bounds numeric", () => {
    expect(byName("arrindex").insertText).toBe("arrindex(${1:field}, ${2:1}, ${3:10})");
  });

  it("arrjoin keeps the column unquoted and quotes only the delimiter", () => {
    expect(byName("arrjoin").insertText).toBe("arrjoin(${1:field}, '${2:delimiter}')");
  });

  it("approx_topk_distinct keeps both column arguments unquoted", () => {
    expect(byName("approx_topk_distinct").insertText).toBe(
      "approx_topk_distinct(${1:field}, ${2:field2}, ${3:10})",
    );
  });

  it("unnest inserts a callable form, not a bare word", () => {
    // Real usage: unnest(flatten(cast_to_arr(phase_data)))
    expect(byName("unnest").insertText).toBe("unnest(${1:array})");
    expect(byName("unnest").insertTextRules).toBe("InsertAsSnippet");
  });

  it("array_extract inserts a callable form with its index argument", () => {
    // Real usage: array_extract(regexp_match(log, '...'), 1)
    expect(byName("array_extract").insertText).toBe("array_extract(${1:array}, ${2:1})");
    expect(byName("array_extract").insertTextRules).toBe("InsertAsSnippet");
  });

  it("no catalog function inserts a bare name — accepting one must yield callable SQL", () => {
    for (const fn of SQL_FUNCTIONS) {
      expect(fn.insertText, `${fn.name} inserts a bare name`).toContain("(");
    }
  });

  it("match_all quotes its search term — it is a literal", () => {
    expect(byName("match_all").insertText).toBe("match_all('${1:value}')");
  });

  it("str_match takes an unquoted column and a quoted value", () => {
    expect(byName("str_match").insertText).toBe("str_match(${1:field}, '${2:value}')");
  });
});

// ───────────────────────────────────────────────────────────────────────────
// A5 — insertTextRules must reach monaco as a NUMBER
// ───────────────────────────────────────────────────────────────────────────

describe("A5 — snippet rules are mapped from string name to numeric enum", () => {
  const snippetEntry: SqlCompletionEntry = {
    name: "demo",
    label: "demo",
    kind: "Function",
    insertText: "demo(${1:field})",
    insertTextRules: "InsertAsSnippet",
  };

  it("emits the numeric InsertAsSnippet flag, never the string", () => {
    const [item] = build({ suggestions: [snippetEntry] });
    expect(item.insertTextRules).toBe(INSERT_RULES.InsertAsSnippet);
    expect(typeof item.insertTextRules).toBe("number");
  });

  it("survives monaco's bitwise test", () => {
    const [item] = build({ suggestions: [snippetEntry] });
    // suggestController.js:368 — if (!(insertTextRules & 4)) escape as plain text.
    // A string value coerces to 0 here, which is the bug this pins.
    expect(item.insertTextRules & INSERT_RULES.InsertAsSnippet).toBeTruthy();
  });

  it("applies the same mapping on the keywords path", () => {
    const [item] = build({
      keywords: [
        {
          name: "like",
          label: "like",
          kind: "Keyword",
          insertText: "like '%${1:params}%' ",
          insertTextRules: "InsertAsSnippet",
        },
      ],
    });
    expect(item.insertTextRules).toBe(INSERT_RULES.InsertAsSnippet);
  });

  it("omits insertTextRules for plain-text entries", () => {
    const [item] = build({
      keywords: [{ name: "and", label: "and", kind: "Keyword", insertText: "and " }],
    });
    expect(item.insertTextRules).toBeUndefined();
  });

  it("every catalog entry containing a ${…} tab stop declares InsertAsSnippet", () => {
    for (const entry of [...SQL_FUNCTIONS, ...SQL_KEYWORDS, ...SQL_CLAUSE_KEYWORDS]) {
      if (entry.insertText.includes("${")) {
        expect(entry.insertTextRules, `${entry.name} has tab stops but no snippet rule`).toBe(
          "InsertAsSnippet",
        );
      }
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
// N7 — the push site must forward every field, not just four
// ───────────────────────────────────────────────────────────────────────────

describe("N7 — optional metadata is forwarded to monaco", () => {
  const rich: SqlCompletionEntry = {
    name: "approx_topk",
    label: "approx_topk",
    kind: "Function",
    detail: "(field, k) → top-k values",
    documentation: "Approximate top-k aggregation.",
    insertText: "approx_topk(${1:field}, ${2:10})",
    insertTextRules: "InsertAsSnippet",
    sortText: "\u0002approx_topk",
  };

  it("forwards detail", () => {
    expect(build({ suggestions: [rich] })[0].detail).toBe("(field, k) → top-k values");
  });

  it("forwards documentation as an IMarkdownString so backticks render", () => {
    // A plain string renders literally in the docs panel — `match_all` would
    // show its backticks. monaco renders markdown only for { value }.
    expect(build({ suggestions: [rich] })[0].documentation).toEqual({
      value: "Approximate top-k aggregation.",
    });
  });

  it("forwards sortText", () => {
    expect(build({ suggestions: [rich] })[0].sortText).toBe("\u0002approx_topk");
  });

  it("attaches the supplied range to every item", () => {
    const items = build({ suggestions: SQL_FUNCTIONS, keywords: SQL_KEYWORDS });
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(item.range).toBe(range);
  });

  it("every catalog function ships a detail signature for the docs column", () => {
    for (const fn of SQL_FUNCTIONS) {
      expect(fn.detail, `${fn.name} needs a detail signature`).toBeTruthy();
    }
  });

  // `detail` renders in the suggest widget's NARROW inline column. Prose there
  // gets clipped ("...frequent values"). It must stay a compact signature; the
  // description belongs in `documentation`, which gets the resizable panel.
  it("detail is a compact signature, short enough for the inline column", () => {
    for (const fn of SQL_FUNCTIONS) {
      expect(
        fn.detail!.length,
        `${fn.name} detail is too long for the inline column: ${fn.detail}`,
      ).toBeLessThanOrEqual(32);
    }
  });

  it("detail carries no prose separator — that belongs in documentation", () => {
    for (const fn of SQL_FUNCTIONS) {
      expect(fn.detail, `${fn.name} detail should not embed prose`).not.toContain("—");
    }
  });

  it("every catalog function carries prose documentation", () => {
    for (const fn of SQL_FUNCTIONS) {
      expect(fn.documentation, `${fn.name} needs documentation`).toBeTruthy();
      expect(fn.documentation!.length, `${fn.name} documentation too terse`).toBeGreaterThan(15);
    }
  });

  it("forwards documentation from the catalog through to monaco", () => {
    const [item] = build({ suggestions: [byName("approx_topk")] });
    expect(item.documentation).toEqual({ value: byName("approx_topk").documentation });
  });

  // `deprecated` was previously data that nothing consumed: set on two entries
  // and asserted by a test, but never translated into anything monaco renders.
  it("translates deprecated into monaco's Deprecated tag", () => {
    const [item] = build({ suggestions: [byName("match_all_raw")], tags: TAGS });
    expect(item.tags).toEqual([TAGS.Deprecated]);
  });

  it("leaves non-deprecated entries untagged", () => {
    const [item] = build({ suggestions: [byName("match_all")], tags: TAGS });
    expect(item.tags).toBeUndefined();
  });

  it("omits tags entirely when the caller supplies no tag enum", () => {
    const [item] = build({ suggestions: [byName("match_all_raw")] });
    expect(item.tags).toBeUndefined();
  });
});

// ───────────────────────────────────────────────────────────────────────────
// C1 — no substring pre-filter; monaco does the scoring
// ───────────────────────────────────────────────────────────────────────────

describe("C1 — candidates are not pre-filtered by substring", () => {
  const fields = [
    {
      name: "kubernetes_namespace_name",
      label: "kubernetes_namespace_name",
      kind: "Field" as const,
      insertText: "kubernetes_namespace_name",
    },
    { name: "code", label: "code", kind: "Field" as const, insertText: "code" },
  ];

  it("returns every keyword even when the typed word matches none of them", () => {
    const items = build({ keywords: fields, word: "zzz" });
    expect(items).toHaveLength(2);
  });

  it("keeps subsequence matches that String.includes would have dropped", () => {
    // "knn" is a subsequence of kubernetes_namespace_name but not a substring.
    const items = build({ keywords: fields, word: "knn" });
    expect(items.map((i: any) => i.label)).toContain("kubernetes_namespace_name");
  });

  it("returns suggestions unfiltered too", () => {
    const items = build({ suggestions: SQL_FUNCTIONS, word: "zzz" });
    expect(items).toHaveLength(SQL_FUNCTIONS.length);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// D7 / N2 — one catalog, shared everywhere
// ───────────────────────────────────────────────────────────────────────────

describe("D7/N2 — the catalog is complete and internally consistent", () => {
  it("carries all 26 historical suggestions", () => {
    expect(SQL_FUNCTIONS.length).toBeGreaterThanOrEqual(26);
  });

  it("includes the aggregates Traces was missing", () => {
    for (const name of ["sum", "avg", "count", "max", "min", "histogram", "approx_topk"]) {
      expect(
        SQL_FUNCTIONS.some((f) => f.name === name),
        `missing ${name}`,
      ).toBe(true);
    }
  });

  it("includes the array family", () => {
    for (const name of ["arrcount", "arrsort", "arrindex", "arrjoin", "arrzip", "arr_descending"]) {
      expect(
        SQL_FUNCTIONS.some((f) => f.name === name),
        `missing ${name}`,
      ).toBe(true);
    }
  });

  it("has no duplicate function names", () => {
    const names = SQL_FUNCTIONS.map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("marks the backward-compatibility aliases deprecated", () => {
    // sql/rewriter/match_all_raw.rs:41 rewrites these to match_all.
    for (const name of ["match_all_raw", "match_all_raw_ignore_case"]) {
      expect(byName(name).deprecated, `${name} should be flagged deprecated`).toBe(true);
    }
  });

  it("does not mark match_all itself deprecated", () => {
    expect(byName("match_all").deprecated).toBeFalsy();
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Back-compat — the `suggestions` prop is public; legacy shape must still work
// ───────────────────────────────────────────────────────────────────────────

// ───────────────────────────────────────────────────────────────────────────
// Custom (VRL) function argument snippets
// ───────────────────────────────────────────────────────────────────────────

describe("buildFunctionArgs — one tab stop per argument", () => {
  const args = async () => (await import("./sqlCompletion")).buildFunctionArgs;

  it("gives each argument its OWN tab stop index", async () => {
    // All-identical ${1:...} placeholders are LINKED by monaco: typing in one
    // mirrors into every other, so a 3-arg function could not be filled in.
    expect((await args())(3)).toBe("('${1:value}','${2:value}','${3:value}')");
  });

  it("handles a single argument", async () => {
    expect((await args())(1)).toBe("('${1:value}')");
  });

  it("emits empty parens for a zero-argument function", async () => {
    expect((await args())(0)).toBe("()");
  });

  it("accepts the string form the API returns", async () => {
    expect((await args())("2")).toBe("('${1:value}','${2:value}')");
  });

  it("degrades to empty parens for junk input", async () => {
    expect((await args())(undefined as any)).toBe("()");
    expect((await args())("abc")).toBe("()");
    expect((await args())(-1)).toBe("()");
  });

  it("never repeats a tab stop index", async () => {
    const out = (await args())(5);
    const indices = [...out.matchAll(/\$\{(\d+):/g)].map((m) => m[1]);
    expect(new Set(indices).size).toBe(indices.length);
    expect(indices).toEqual(["1", "2", "3", "4", "5"]);
  });
});

describe("A2 — dynamic entries must be reported as an incomplete list", () => {
  it("reports static catalog entries as complete", async () => {
    const { hasDynamicEntries } = await import("./sqlCompletion");
    expect(hasDynamicEntries(SQL_FUNCTIONS)).toBe(false);
    expect(hasDynamicEntries(SQL_KEYWORDS)).toBe(false);
  });

  it("reports a callable label as dynamic", async () => {
    const { hasDynamicEntries } = await import("./sqlCompletion");
    expect(hasDynamicEntries([{ label: (w: string) => w, kind: "Text" } as any])).toBe(true);
  });

  it("reports a callable insertText as dynamic", async () => {
    const { hasDynamicEntries } = await import("./sqlCompletion");
    expect(
      hasDynamicEntries([{ label: "x", insertText: (w: string) => w, kind: "Text" } as any]),
    ).toBe(true);
  });
});

describe("back-compat — legacy callable label/insertText entries still build", () => {
  const legacy = {
    label: (kw: string) => `custom_fn('${kw}')`,
    kind: "Text",
    insertText: (kw: string) => `custom_fn('${kw}')`,
  };

  it("invokes callable label/insertText with the typed word", () => {
    const [item] = build({ suggestions: [legacy as any], word: "abc" });
    expect(item.label).toBe("custom_fn('abc')");
    expect(item.insertText).toBe("custom_fn('abc')");
  });

  it("still maps a legacy string kind through the enum", () => {
    const [item] = build({ suggestions: [legacy as any], word: "abc" });
    expect(item.kind).toBe(KINDS.Text);
  });

  // A4: the old code derived the token with textUntilPosition.split(" "), which
  // broke on newlines ("*\nFROM") and on partially quoted tokens ("'err").
  // buildCompletionItems must receive monaco's own word and nothing else.
  it("uses only the supplied word — never a space-split of the whole buffer", () => {
    const [item] = build({ suggestions: [legacy as any], word: "err" });
    expect(item.label).toBe("custom_fn('err')");
    expect(item.label).not.toContain("\n");
    expect(item.label).not.toContain("FROM");
  });
});

// ───────────────────────────────────────────────────────────────────────────
// N2 / D7 — prop fallback resolution (pure; the component delegates to this)
// ───────────────────────────────────────────────────────────────────────────

describe("N2/D7 — resolveSuggestions / resolveKeywords", () => {
  it("falls back to the shared catalog when the SQL suggestions prop is null", async () => {
    const { resolveSuggestions } = await import("./sqlCompletion");
    expect(resolveSuggestions("sql", null)).toEqual(SQL_FUNCTIONS);
  });

  it("honours an explicit empty array (value context must stay empty)", async () => {
    const { resolveSuggestions } = await import("./sqlCompletion");
    expect(resolveSuggestions("sql", [])).toEqual([]);
  });

  it("passes a caller-supplied list through untouched", async () => {
    const { resolveSuggestions } = await import("./sqlCompletion");
    const custom = [{ name: "x", label: "x", kind: "Function", insertText: "x" }] as any;
    expect(resolveSuggestions("sql", custom)).toBe(custom);
  });

  it("does not inject SQL suggestions into non-SQL editors", async () => {
    const { resolveSuggestions } = await import("./sqlCompletion");
    expect(resolveSuggestions("json", null)).toEqual([]);
    expect(resolveSuggestions("promql", null)).toEqual([]);
  });

  it("falls back to predicates AND clause keywords when the SQL prop is empty", async () => {
    // Was `toEqual(SQL_KEYWORDS)` — written before clause keywords existed, and
    // directly contradicted by the B1 expectations below (which require SELECT
    // to come back from this same call). A SQL editor needs both lists.
    const { resolveKeywords } = await import("./sqlCompletion");
    expect(resolveKeywords("sql", [])).toEqual([...SQL_KEYWORDS, ...SQL_CLAUSE_KEYWORDS]);
  });

  it("prefers caller-supplied keywords over the defaults", async () => {
    const { resolveKeywords } = await import("./sqlCompletion");
    const custom = [{ name: "host", label: "host", kind: "Field", insertText: "host" }] as any;
    expect(resolveKeywords("sql", custom)).toBe(custom);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// PHASE 2
// ═══════════════════════════════════════════════════════════════════════════

// ───────────────────────────────────────────────────────────────────────────
// B1 — SQL clause keywords
//
// monaco's sql.contribution.js is TOKENIZER-ONLY (zero matches for
// registerCompletionItemProvider). Nothing ever offered SELECT/FROM/WHERE; the
// only reason they appeared to work was the word-based provider echoing text
// already in the buffer.
// ───────────────────────────────────────────────────────────────────────────

describe("B1 — the clause keyword catalog", () => {
  const clause = (label: string) => SQL_CLAUSE_KEYWORDS.find((k) => k.label === label);

  const REQUIRED = [
    "SELECT",
    "FROM",
    "WHERE",
    "GROUP BY",
    "ORDER BY",
    "HAVING",
    "LIMIT",
    "OFFSET",
    "DISTINCT",
    "AS",
    "WITH",
    "UNION",
    "UNION ALL",
    "INNER JOIN",
    "LEFT JOIN",
    "RIGHT JOIN",
    "FULL OUTER JOIN",
    "ON",
    "CASE",
    "CAST",
    "OVER",
    "PARTITION BY",
    "ASC",
    "DESC",
    "NULLS FIRST",
    "NULLS LAST",
    "EXISTS",
    // Standalone CASE parts: a user editing an existing CASE expression needs
    // to complete these individually. Their presence inside the CASE snippet
    // does not make them completable.
    "WHEN",
    "THEN",
    "ELSE",
    "END",
    "ANY",
    "ALL",
  ];

  it.each(REQUIRED)("offers %s", (label) => {
    expect(clause(label), `SQL_CLAUSE_KEYWORDS is missing ${label}`).toBeDefined();
  });

  it("labels clause keywords in uppercase — the SQL convention", () => {
    for (const k of SQL_CLAUSE_KEYWORDS) {
      expect(k.label, `${k.name} should be uppercase`).toBe(k.label.toUpperCase());
    }
  });

  it("marks every clause keyword as kind Keyword", () => {
    for (const k of SQL_CLAUSE_KEYWORDS) expect(k.kind, k.name).toBe("Keyword");
  });

  it("gives every clause keyword a detail so the widget explains it", () => {
    for (const k of SQL_CLAUSE_KEYWORDS) expect(k.detail, `${k.name} needs detail`).toBeTruthy();
  });

  it("gives every clause keyword prose documentation for the docs panel", () => {
    // Phase 2 item 10 is "detail AND documentation"; asserting only detail let
    // the whole clause catalog ship with an empty docs panel.
    for (const k of SQL_CLAUSE_KEYWORDS) {
      expect(k.documentation, `${k.name} needs documentation`).toBeTruthy();
      expect(k.documentation!.length, `${k.name} documentation too terse`).toBeGreaterThan(15);
    }
  });

  it("documents the predicate keywords too — operators may rely on detail alone", () => {
    // `=` and `>` are self-explanatory from detail; `between`/`is null` are not.
    for (const k of SQL_KEYWORDS.filter((x) => x.kind === "Keyword")) {
      expect(k.documentation, `${k.name} needs documentation`).toBeTruthy();
    }
  });

  it("keeps a detail on every operator even without documentation", () => {
    for (const k of SQL_KEYWORDS.filter((x) => x.kind === "Operator")) {
      expect(k.detail, `${k.name} needs detail`).toBeTruthy();
    }
  });

  it("forwards clause documentation through to monaco as markdown", () => {
    const select = SQL_CLAUSE_KEYWORDS.find((k) => k.label === "SELECT")!;
    const [item] = build({ keywords: [select] });
    expect(item.documentation).toEqual({ value: select.documentation });
  });

  it("does not duplicate anything already in SQL_KEYWORDS", () => {
    const predicates = new Set(SQL_KEYWORDS.map((k) => k.name.toLowerCase()));
    for (const k of SQL_CLAUSE_KEYWORDS) {
      expect(predicates.has(k.name.toLowerCase()), `${k.name} duplicates a predicate`).toBe(false);
    }
  });

  it("has no duplicates within itself", () => {
    const names = SQL_CLAUSE_KEYWORDS.map((k) => k.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("expands CASE into a full snippet, not a bare word", () => {
    const c = clause("CASE")!;
    expect(c.insertText).toContain("WHEN");
    expect(c.insertText).toContain("END");
    expect(c.insertTextRules).toBe("InsertAsSnippet");
  });

  it("expands JOINs with an ON clause tab stop", () => {
    const j = clause("INNER JOIN")!;
    expect(j.insertText).toContain("ON");
    expect(j.insertTextRules).toBe("InsertAsSnippet");
  });

  it("gives multi-tab-stop clause snippets distinct indices", () => {
    for (const k of SQL_CLAUSE_KEYWORDS) {
      const indices = [...k.insertText.matchAll(/\$\{(\d+)[:}]/g)].map((m) => m[1]);
      expect(new Set(indices).size, `${k.name} reuses a tab stop index`).toBe(indices.length);
    }
  });

  it("declares InsertAsSnippet for every entry carrying a tab stop", () => {
    for (const k of SQL_CLAUSE_KEYWORDS) {
      if (k.insertText.includes("${")) {
        expect(k.insertTextRules, `${k.name}`).toBe("InsertAsSnippet");
      }
    }
  });

  it("sorts every clause keyword behind a field of the same name-space", () => {
    // Clause keywords are structural: useful, but never ahead of a column name.
    // Assert the ORDERING the title claims, not merely that a sortText exists.
    const field = buildFieldEntry({ name: "zzz_last_field", type: "Utf8" });
    for (const k of SQL_CLAUSE_KEYWORDS) {
      expect(k.sortText, `${k.name} needs an explicit sortText`).toBeTruthy();
      expect(
        field.sortText! < k.sortText!,
        `${k.name} (${k.sortText}) must sort after fields (${field.sortText})`,
      ).toBe(true);
    }
  });
});

describe("B1 — keyword ordering is coherent in the raw catalog", () => {
  it("gives predicates an explicit sortText too, not just clauses", () => {
    // useSuggestions assigns one at runtime, but the component fallback used by
    // Traces and Dashboards consumes the catalog directly. Without it there,
    // predicates sort by label and interleave with the clause keywords.
    for (const k of SQL_KEYWORDS) {
      expect(k.sortText, `${k.name} needs an explicit sortText`).toBeTruthy();
    }
  });

  it("orders predicates and clauses in the same name-space", () => {
    const field = buildFieldEntry({ name: "zzz", type: "Utf8" });
    for (const k of [...SQL_KEYWORDS, ...SQL_CLAUSE_KEYWORDS]) {
      expect(field.sortText! < k.sortText!, `${k.name} sorts ahead of fields`).toBe(true);
    }
  });

  it("gives every function an explicit sortText, not just keywords/clauses", () => {
    for (const fn of SQL_FUNCTIONS) {
      expect(fn.sortText, `${fn.name} needs an explicit sortText`).toBeTruthy();
    }
  });

  it("pins match_all ahead of every other function regardless of label", () => {
    const matchAll = byName("match_all");
    for (const fn of SQL_FUNCTIONS) {
      if (fn.name === "match_all") continue;
      expect(
        matchAll.sortText! < fn.sortText!,
        `match_all (${matchAll.sortText}) must sort ahead of ${fn.name} (${fn.sortText})`,
      ).toBe(true);
    }
  });
});

describe("B1 — clause keywords reach a SQL editor through the fallback", () => {
  it("resolveKeywords serves predicates AND clauses for SQL", async () => {
    const { resolveKeywords } = await import("./sqlCompletion");
    const resolved = resolveKeywords("sql", []) as SqlCompletionEntry[];
    const names = resolved.map((k) => k.name);
    expect(names).toContain("SELECT");
    expect(names).toContain("GROUP BY");
    expect(names).toContain("and"); // predicates still there
  });

  it("does not leak SQL clauses into non-SQL editors", async () => {
    const { resolveKeywords } = await import("./sqlCompletion");
    expect(resolveKeywords("json", [])).toEqual([]);
    expect(resolveKeywords("promql", [])).toEqual([]);
  });

  it("still prefers caller-supplied keywords over the defaults", async () => {
    const { resolveKeywords } = await import("./sqlCompletion");
    const custom = [{ name: "host", label: "host", kind: "Field", insertText: "host" }] as any;
    expect(resolveKeywords("sql", custom)).toBe(custom);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// D1 / N5 — column type in `detail`
//
// The type is already carried on every field object (Utf8, Int64, …) and was
// discarded when building keywords. It is exactly what belongs in the suggest
// widget's inline column.
// ───────────────────────────────────────────────────────────────────────────

describe("D1/N5 — field entries surface the column type", () => {
  it("puts the column type in detail", () => {
    expect(buildFieldEntry({ name: "code", type: "Int64" }).detail).toBe("Int64");
  });

  it("keeps the field name as label and insertText", () => {
    const e = buildFieldEntry({ name: "k8s_pod_name", type: "Utf8" });
    expect(e.label).toBe("k8s_pod_name");
    expect(e.insertText).toBe("k8s_pod_name");
  });

  it("marks it kind Field", () => {
    expect(buildFieldEntry({ name: "code", type: "Int64" }).kind).toBe("Field");
  });

  it("inserts the field's own expression when it has one, still matched by its name", () => {
    const e = buildFieldEntry({
      name: "http_status_code",
      type: "Int64 · in _all",
      insertText: "json_get_int(_all, 'http_status_code')",
    });
    expect(e.label).toBe("http_status_code");
    expect(e.insertText).toBe("json_get_int(_all, 'http_status_code')");
  });

  it("sorts fields ahead of functions and keywords", () => {
    const field = buildFieldEntry({ name: "code", type: "Int64" });
    const clause = SQL_CLAUSE_KEYWORDS[0];
    expect(field.sortText! < clause.sortText!).toBe(true);
  });

  it("omits detail rather than inventing one when the type is unknown", () => {
    expect(buildFieldEntry({ name: "code" } as any).detail).toBeUndefined();
  });

  // Two field shapes exist in the app and both must work. Logs SCHEMA fields
  // carry the type as `dataType` (useStreamFields.ts:452) while Logs DYNAMIC
  // fields and the Alerts columns carry it as `type`. Reading only `type` left
  // every schema field in Logs — the common case — with a blank detail, which
  // 13k passing tests missed because every fixture used `type`.
  it("reads the type from `dataType` as Logs schema fields supply it", () => {
    expect(buildFieldEntry({ name: "host_name", dataType: "Utf8" } as any).detail).toBe("Utf8");
  });

  it("still reads `type` as dynamic fields and Alerts columns supply it", () => {
    expect(buildFieldEntry({ name: "code", type: "Int64" }).detail).toBe("Int64");
  });

  it("prefers `type` when a field carries both", () => {
    expect(buildFieldEntry({ name: "x", type: "Int64", dataType: "Utf8" } as any).detail).toBe(
      "Int64",
    );
  });

  it("does not mark a plain field name as a snippet", () => {
    expect(buildFieldEntry({ name: "code", type: "Utf8" }).insertTextRules).toBeUndefined();
  });

  it("forwards the type through to monaco as detail", () => {
    const [item] = build({ keywords: [buildFieldEntry({ name: "code", type: "Int64" })] });
    expect(item.detail).toBe("Int64");
    expect(item.kind).toBe(KINDS.Field);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Robustness: callers pass field lists in more than one shape
// ───────────────────────────────────────────────────────────────────────────

describe("tolerates the keyword shapes callers actually pass", () => {
  it("accepts a bare string as a field name", () => {
    // AnomalyDetectionConfig binds a string[] of field names. Before this, such
    // an entry produced { label: undefined, insertText: "undefined" }.
    const [item] = build({ keywords: ["host_name"] as any });
    expect(item.label).toBe("host_name");
    expect(item.insertText).toBe("host_name");
    expect(item.kind).toBe(KINDS.Field);
  });

  it("never emits the literal string 'undefined' as insert text", () => {
    const items = build({ keywords: ["a", { label: "b" }] as any });
    for (const i of items) {
      expect(i.insertText).not.toBe("undefined");
      expect(i.label).toBeTruthy();
    }
  });

  it("drops entries with no usable label instead of rendering undefined", () => {
    expect(build({ keywords: [null, undefined, {}, ""] as any })).toEqual([]);
  });
});

describe("buildFieldEntry — the column type has four spellings in this app", () => {
  it.each([
    ["type", { name: "a", type: "Int64" }],
    ["dataType", { name: "a", dataType: "Int64" }],
    ["data_type", { name: "a", data_type: "Int64" }],
    ["field_type", { name: "a", field_type: "Int64" }],
  ])("reads the type from `%s`", (_k, field) => {
    expect(buildFieldEntry(field as any).detail).toBe("Int64");
  });
});

describe("a function's signature sits after its name, not in the type column", () => {
  it("moves a Function's (…) detail into the label", () => {
    const [item] = build({ suggestions: [byName("cast_to_arr")] });
    expect(item.label).toEqual({ label: "cast_to_arr", detail: "(field)", description: undefined });
  });

  it("leaves a field's column type as a string label with its detail", () => {
    const [item] = build({
      keywords: [{ name: "level", label: "level", kind: "Field", detail: "Utf8" }],
    });
    expect(item.label).toBe("level");
    expect(item.detail).toBe("Utf8");
  });

  it("keeps a row's own label detail", () => {
    const [item] = build({
      keywords: [
        {
          name: "str_match",
          label: "str_match",
          kind: "Function",
          detail: "(field, pattern)",
          labelDetail: "(level, …)",
        },
      ],
    });
    expect((item.label as any).detail).toBe("(level, …)");
  });
});

describe("isTimestampColumn", () => {
  it("matches the literal _timestamp with or without a configured column", () => {
    expect(isTimestampColumn("_timestamp")).toBe(true);
    expect(isTimestampColumn("_timestamp", "")).toBe(true);
    expect(isTimestampColumn("_timestamp", "event_time")).toBe(true);
  });

  it("matches the configured column", () => {
    expect(isTimestampColumn("event_time", "event_time")).toBe(true);
    expect(isTimestampColumn("event_time")).toBe(false);
  });

  it("leaves every other column alone", () => {
    for (const name of ["_all", "timestamp_ms", "Timestamp", "_timestamp_x", "ts", ""]) {
      expect(isTimestampColumn(name, "event_time")).toBe(false);
    }
    expect(isTimestampColumn(undefined)).toBe(false);
    expect(isTimestampColumn(null)).toBe(false);
  });
});

describe("withoutTimestampColumn", () => {
  const field = (name: string) => buildFieldEntry({ name });

  it("drops field entries and bare field names for the time column", () => {
    const kept = withoutTimestampColumn(
      [field("_timestamp"), field("event_time"), field("status"), "_timestamp", "message"],
      "event_time",
    );
    expect(kept).toEqual([field("status"), "message"]);
  });

  it("keeps non-field entries even when they share the name", () => {
    const fn: SqlCompletionEntry = { name: "_timestamp", label: "_timestamp", kind: "Function" };
    expect(withoutTimestampColumn([fn])).toEqual([fn]);
  });

  it("reads the name from the label when an entry has no name", () => {
    const entry = { label: "_timestamp", kind: "Field" };
    expect(withoutTimestampColumn([entry])).toEqual([]);
  });

  it("returns the same array when nothing is dropped", () => {
    const list = [field("status")];
    expect(withoutTimestampColumn(list)).toBe(list);
  });
});
