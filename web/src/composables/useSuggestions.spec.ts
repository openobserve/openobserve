import { describe, it, expect, vi, beforeEach } from "vitest";

// ─── Mock Vuex useStore ───────────────────────────────────────────────────────
const storeState = vi.hoisted(() => ({
  zoConfig: { timestamp_column: "_timestamp" } as Record<string, unknown> | undefined,
}));

vi.mock("vuex", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vuex")>();
  return {
    ...actual,
    useStore: vi.fn(() => ({ state: storeState })),
  };
});

// ─── Mock IDB so no real storage is touched ───────────────────────────────────
vi.mock("@/composables/fieldValueStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/fieldValueStore")>();
  return {
    noValueLookup: actual.noValueLookup,
    FIELD_VALUES_MAX_RANGE_HOURS: actual.FIELD_VALUES_MAX_RANGE_HOURS,
    getFieldValuesForSuggestion: vi.fn().mockResolvedValue([]),
    requestFieldValues: vi.fn().mockResolvedValue([]),
    requestFieldValuesMatching: vi.fn().mockResolvedValue([]),
    pendingFieldValues: vi.fn(() => null),
    fieldValuesUnavailable: vi.fn(() => false),
    fieldValuesTruncated: vi.fn(() => false),
  };
});

// getSuggestions now lazily loads the server function catalog. Stub it to an
// empty list so this suite makes no HTTP call; the fetch itself is covered in
// useSuggestions.serverCatalog.spec.ts.
vi.mock("@/services/query_functions", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { list: vi.fn().mockResolvedValue({ data: { list: [] } }) },
  });
});

import {
  FIELD_VALUES_MAX_RANGE_HOURS,
  fieldValuesTruncated,
  fieldValuesUnavailable,
  getFieldValuesForSuggestion,
  requestFieldValues,
  requestFieldValuesMatching,
  pendingFieldValues,
} from "@/composables/fieldValueStore";
import useSqlSuggestions from "./useSuggestions";

// ─── helper: build composable with common defaults ────────────────────────────
const makeComposable = (
  overrides: {
    storedValues?: string[];
    inSessionValues?: Record<string, string[]>;
  } = {},
) => {
  const { storedValues = [], inSessionValues = {} } = overrides;
  vi.mocked(getFieldValuesForSuggestion).mockResolvedValue(storedValues);

  const c = useSqlSuggestions();
  c.autoCompleteData.value.org = "myorg";
  c.autoCompleteData.value.streamType = "logs";
  c.autoCompleteData.value.streamName = "http_logs";
  c.autoCompleteData.value.fieldValues = Object.fromEntries(
    Object.entries(inSessionValues).map(([k, v]) => [k, new Set(v)]),
  );
  c.autoCompleteData.value.popup.open = vi.fn();
  return c;
};

const run = async (
  c: ReturnType<typeof useSqlSuggestions>,
  query: string,
  cursorIndex?: number,
) => {
  c.autoCompleteData.value.query = query;
  (c.autoCompleteData.value as any).cursorIndex = cursorIndex ?? query.length;
  await c.getSuggestions();
  return c.effectiveKeywords.value;
};

// ─── merge and IDB key: retargeted at the resolver ───────────────────────────
// The merge and the composite key still belong to this composable — only the
// caller changed. These were written against getSuggestions' value branch;
// that branch is gone (the provider awaits resolveFieldValues directly), so
// they now exercise the resolver. Cases the Phase 3 describe below already
// covers are not duplicated.

describe("resolveFieldValues — in-session and stored value merge", () => {
  beforeEach(() => vi.clearAllMocks());

  it("deduplicates values appearing in both sources", async () => {
    const c = makeComposable({
      storedValues: ["200", "500"],
      inSessionValues: { status: ["200", "404"] },
    });
    const values = await c.resolveFieldValues("status");
    expect(values.filter((v: string) => v === "200")).toHaveLength(1);
    expect(values).toContain("404");
    expect(values).toContain("500");
  });

  it("skips the IDB read when stream context is missing", async () => {
    const c = useSqlSuggestions();
    // org/streamType/streamName left as empty strings
    c.autoCompleteData.value.fieldValues = {};
    await expect(c.resolveFieldValues("status")).rejects.toMatchObject({ name: "NoValueLookup" });
    expect(getFieldValuesForSuggestion).not.toHaveBeenCalled();
  });

  it("passes org/streamType/streamName to getFieldValuesForSuggestion", async () => {
    vi.mocked(getFieldValuesForSuggestion).mockResolvedValue(["prod"]);
    const c = useSqlSuggestions();
    c.autoCompleteData.value.org = "acme";
    c.autoCompleteData.value.streamType = "traces";
    c.autoCompleteData.value.streamName = "default";
    c.autoCompleteData.value.fieldValues = {};
    await c.resolveFieldValues("env");
    expect(getFieldValuesForSuggestion).toHaveBeenCalledWith(
      { org: "acme", streamType: "traces", streamName: "default" },
      "env",
    );
  });
});

// ─── updateFieldKeywords ──────────────────────────────────────────────────────

describe("updateFieldKeywords", () => {
  it("adds field keywords excluding timestamp column", () => {
    const c = useSqlSuggestions();
    c.updateFieldKeywords([{ name: "status" }, { name: "env" }, { name: "_timestamp" }]);
    const labels = c.autoCompleteKeywords.value.map((k: any) => k.label);
    expect(labels).toContain("status");
    expect(labels).toContain("env");
    expect(labels).not.toContain("_timestamp");
  });

  it("never suggests a group header row as a column", () => {
    const c = useSqlSuggestions();
    c.updateFieldKeywords([
      { name: "Key fields", label: true },
      { name: "String", isGroup: true },
      { name: "status" },
    ]);
    const labels = c.autoCompleteKeywords.value.map((k: { label: string }) => k.label);
    expect(labels).toContain("status");
    expect(labels).not.toContain("Key fields");
    expect(labels).not.toContain("String");
  });

  it("sets kind = Field for all field keywords", () => {
    const c = useSqlSuggestions();
    c.updateFieldKeywords([{ name: "status" }, { name: "env" }]);
    const fieldItems = c.autoCompleteKeywords.value.filter((k: any) => k.kind === "Field");
    expect(fieldItems.length).toBeGreaterThanOrEqual(2);
  });
});

// ─── effectiveSuggestions: no functions when a context list is showing ───────
// This describe used to drive the invariant through the value branch. That
// branch is gone, but the invariant is not — the FROM branch is now its only
// producer, and a stream list mixed with functions is exactly as wrong as a
// value list was.

describe("effectiveSuggestions — empty while a context list is showing", () => {
  beforeEach(() => vi.clearAllMocks());

  it("is empty when the FROM context is active", async () => {
    const c = makeComposable({ storedValues: [] });
    c.updateStreamKeywords([{ name: "http_logs" }]);
    await run(c, "SELECT * FROM ");
    expect(c.effectiveKeywords.value.map((k: any) => k.label)).toEqual(["http_logs"]);
    expect(c.effectiveSuggestions.value).toEqual([]);
  });

  it("is non-empty in normal context", async () => {
    const c = makeComposable({ storedValues: [] });
    await run(c, "SELECT * FROM stream WHERE ");
    expect(c.effectiveSuggestions.value.length).toBeGreaterThan(0);
  });

  it("transitions back to non-empty once the context clears", async () => {
    const c = makeComposable({ storedValues: [] });
    c.updateStreamKeywords([{ name: "http_logs" }]);
    await run(c, "SELECT * FROM ");
    expect(c.effectiveSuggestions.value).toEqual([]);
    await run(c, "SELECT * FROM stream WHERE ");
    expect(c.effectiveSuggestions.value.length).toBeGreaterThan(0);
  });
});

// ─── Phase 1 (tmp/code.md): catalog wiring ────────────────────────────────────
// The composable must source its suggestions/keywords from the shared
// sqlCompletion catalog rather than its own inline copy (D7), so every surface
// gets identical content.

describe("catalog wiring — suggestions come from the shared sqlCompletion module", () => {
  beforeEach(() => vi.clearAllMocks());

  it("exposes the full catalog as defaultSuggestions", async () => {
    const { SQL_FUNCTIONS } = await import("@/utils/query/sqlCompletion");
    const c = makeComposable();
    expect(c.defaultSuggestions).toEqual(SQL_FUNCTIONS);
  });

  it("every exposed suggestion is kind Function, never Text (A1)", () => {
    const c = makeComposable();
    for (const s of c.defaultSuggestions as any[]) {
      expect(s.kind, `${s.name ?? s.label}`).toBe("Function");
    }
  });

  it("every exposed suggestion has a static string label (A2)", () => {
    const c = makeComposable();
    for (const s of c.defaultSuggestions as any[]) {
      expect(typeof s.label).toBe("string");
    }
  });

  it("effectiveSuggestions in normal context carries the aggregates", async () => {
    const c = makeComposable({ storedValues: [] });
    await run(c, "SELECT * FROM stream WHERE ");
    const names = (c.effectiveSuggestions.value as any[]).map((s) => s.name);
    for (const agg of ["sum", "avg", "count", "max", "min", "histogram"]) {
      expect(names, `missing ${agg}`).toContain(agg);
    }
  });

  it("keeps field keywords sorted ahead of SQL keywords", async () => {
    const c = makeComposable({ storedValues: [] });
    c.updateFieldKeywords([{ name: "host" }, { name: "level" }]);
    await run(c, "SELECT * FROM stream WHERE ");
    const host = c.effectiveKeywords.value.find((k: any) => k.label === "host");
    const and = c.effectiveKeywords.value.find((k: any) => k.label === "AND");
    expect(host.sortText < and.sortText).toBe(true);
  });
});

// ─── Phase 2 (tmp/code.md D1/N5 + B1) ────────────────────────────────────────
// The composable is what Logs/Traces/Alerts actually consume, so the column
// type and the clause keywords have to survive the trip through it — not just
// exist in the catalog.

describe("Phase 2 — column types reach the editor as detail (D1/N5)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("carries the column type into each field keyword's detail", () => {
    const c = makeComposable();
    c.updateFieldKeywords([
      { name: "code", type: "Int64" },
      { name: "message", type: "Utf8" },
    ]);
    const code = c.autoCompleteKeywords.value.find((k: any) => k.label === "code");
    const message = c.autoCompleteKeywords.value.find((k: any) => k.label === "message");
    expect(code.detail).toBe("Int64");
    expect(message.detail).toBe("Utf8");
  });

  it("still excludes the timestamp column", () => {
    const c = makeComposable();
    c.updateFieldKeywords([
      { name: "_timestamp", type: "Int64" },
      { name: "code", type: "Int64" },
    ]);
    const labels = c.autoCompleteKeywords.value.map((k: any) => k.label);
    expect(labels).not.toContain("_timestamp");
    expect(labels).toContain("code");
  });

  it("tolerates fields with no type rather than emitting 'undefined'", () => {
    const c = makeComposable();
    c.updateFieldKeywords([{ name: "code" }]);
    const code = c.autoCompleteKeywords.value.find((k: any) => k.label === "code");
    expect(code.detail).toBeUndefined();
  });

  it("carries types through updateAllKeywords too", () => {
    const c = makeComposable();
    c.updateAllKeywords([{ name: "code", type: "Int64" }], []);
    const code = c.autoCompleteKeywords.value.find((k: any) => k.label === "code");
    expect(code.detail).toBe("Int64");
  });
});

describe("Phase 2 — SQL clause keywords are offered (B1)", () => {
  beforeEach(() => vi.clearAllMocks());

  // Decision: clause keywords are NOT gated on SQL mode. They are offered in
  // every SQL-language editor, including the Logs filter-fragment ("non-SQL")
  // mode, where a user may still be composing a full query. There is therefore
  // no mode flag anywhere in this contract — only CONTEXT suppression (see the
  // value-context test below), which is a different thing.

  it("offers clause keywords for a bare filter fragment, not just a full query", () => {
    // The Logs non-SQL mode edits a WHERE fragment; clauses must still appear.
    const c = makeComposable({ storedValues: [] });
    c.updateFieldKeywords([{ name: "level", type: "Utf8" }]);
    const labels = c.autoCompleteKeywords.value.map((k: any) => k.label);
    for (const kw of ["SELECT", "FROM", "WHERE"]) {
      expect(labels, `missing ${kw} in fragment mode`).toContain(kw);
    }
  });

  it("includes SELECT/FROM/WHERE in the base keyword list", async () => {
    const c = makeComposable({ storedValues: [] });
    await run(c, "SELECT * FROM stream WHERE ");
    const labels = c.effectiveKeywords.value.map((k: any) => k.label);
    for (const kw of ["SELECT", "FROM", "WHERE", "GROUP BY", "ORDER BY", "LIMIT"]) {
      expect(labels, `missing ${kw}`).toContain(kw);
    }
  });

  it("keeps predicates alongside the clauses", async () => {
    const c = makeComposable({ storedValues: [] });
    await run(c, "SELECT * FROM stream WHERE ");
    const labels = c.effectiveKeywords.value.map((k: any) => k.label);
    expect(labels).toContain("AND");
    expect(labels).toContain("=");
  });

  it("suppresses clause keywords while a context list is showing", async () => {
    // Was written against the value branch, which no longer exists here; the
    // FROM branch is now the only producer of a context list, and mixing
    // SELECT into a list of stream names is the same mistake.
    const c = makeComposable({ storedValues: [] });
    c.updateStreamKeywords([{ name: "http_logs" }]);
    await run(c, "SELECT * FROM ");
    const labels = c.effectiveKeywords.value.map((k: any) => k.label);
    expect(labels).not.toContain("SELECT");
    expect(labels).toEqual(["http_logs"]);
  });

  it("sorts fields ahead of clause keywords", async () => {
    const c = makeComposable({ storedValues: [] });
    c.updateFieldKeywords([{ name: "host", type: "Utf8" }]);
    await run(c, "SELECT * FROM stream WHERE ");
    const host = c.effectiveKeywords.value.find((k: any) => k.label === "host");
    const select = c.effectiveKeywords.value.find((k: any) => k.label === "SELECT");
    expect(host.sortText < select.sortText).toBe(true);
  });
});

// ─── Phase 2 (tmp/code.md B4) — server functions must actually REACH the editor
// Testing mergeServerFunctions in isolation would repeat the Phase 1 mistake:
// the helper can be perfect while nothing wires it to what the editor consumes.

describe("Phase 2 — server-supplied functions reach the suggestion list (B4)", () => {
  beforeEach(() => vi.clearAllMocks());

  const serverList = [
    { name: "date_trunc", signature: "(precision, timestamp)", doc: "Truncate a timestamp." },
    { name: "coalesce", signature: "(a, b)", doc: "First non-null argument." },
  ];

  it("adds server-only functions to what the editor receives", async () => {
    const c = makeComposable({ storedValues: [] });
    c.setServerFunctions(serverList);
    await run(c, "SELECT * FROM stream WHERE ");
    const names = (c.effectiveSuggestions.value as any[]).map((s) => s.name);
    expect(names).toContain("date_trunc");
    expect(names).toContain("coalesce");
  });

  it("keeps the hand-written O2 catalog alongside them", async () => {
    const c = makeComposable({ storedValues: [] });
    c.setServerFunctions(serverList);
    await run(c, "SELECT * FROM stream WHERE ");
    const names = (c.effectiveSuggestions.value as any[]).map((s) => s.name);
    for (const local of ["match_all", "histogram", "approx_topk"]) {
      expect(names, `lost local ${local}`).toContain(local);
    }
  });

  it("does NOT let a server entry override local insertion detail", async () => {
    // The server knows arity, not which arguments are columns. Letting it win
    // would reintroduce sum('field') — the A3 bug Phase 1 fixed.
    const c = makeComposable({ storedValues: [] });
    c.setServerFunctions([{ name: "sum", signature: "(expr)", doc: "Sum." }]);
    await run(c, "SELECT * FROM stream WHERE ");
    const sums = (c.effectiveSuggestions.value as any[]).filter((s) => s.name === "sum");
    expect(sums).toHaveLength(1);
    expect(sums[0].insertText).toBe("sum(${1:field})");
  });

  it("still blanks the suggestion list while a context list is showing", async () => {
    const c = makeComposable({ storedValues: [] });
    c.setServerFunctions(serverList);
    c.updateStreamKeywords([{ name: "http_logs" }]);
    await run(c, "SELECT * FROM ");
    expect(c.effectiveSuggestions.value).toEqual([]);
  });

  it("is a no-op when the server call returned nothing", async () => {
    const c = makeComposable({ storedValues: [] });
    c.setServerFunctions([]);
    await run(c, "SELECT * FROM stream WHERE ");
    const names = (c.effectiveSuggestions.value as any[]).map((s) => s.name);
    expect(names).toContain("match_all");
  });

  it("survives a failed server call without throwing", async () => {
    const c = makeComposable({ storedValues: [] });
    expect(() => c.setServerFunctions(undefined as any)).not.toThrow();
    await run(c, "SELECT * FROM stream WHERE ");
    expect((c.effectiveSuggestions.value as any[]).length).toBeGreaterThan(0);
  });
});

// ─── Org VRL functions arrive by TWO paths ───────────────────────────────────
// updateFunctionKeywords puts them in autoCompleteKeywords (the `keywords`
// prop) and the server catalog puts the same names in autoCompleteSuggestions
// (the `suggestions` prop). Monaco concatenates both, so the user sees each org
// function twice — and the two entries disagree on quoting, so the duplicates
// insert different text.

describe("org VRL functions are offered exactly once", () => {
  beforeEach(() => vi.clearAllMocks());

  const seedBothPaths = (c: ReturnType<typeof useSqlSuggestions>) => {
    // legacy path (Logs/Traces/Dashboards fetch these and pass args)
    c.updateFunctionKeywords([{ name: "my_vrl_fn", args: "('${1:value}')" }]);
    // server catalog reports the very same org transform
    c.setServerFunctions([
      { name: "my_vrl_fn", signature: "(arg1)", doc: "Org function.", kind: "vrl" },
      { name: "date_trunc", signature: "(precision, timestamp)", doc: "T.", kind: "scalar" },
    ]);
  };

  it("keeps the org function in keywords and drops it from suggestions", async () => {
    const c = makeComposable({ storedValues: [] });
    seedBothPaths(c);
    await run(c, "SELECT * FROM stream WHERE ");

    const keywords = c.effectiveKeywords.value.map((k: any) => k.label);
    const suggestions = (c.effectiveSuggestions.value as any[]).map((s) => s.name);

    expect(keywords).toContain("my_vrl_fn");
    expect(
      suggestions,
      "server catalog re-added a function the keywords already carry",
    ).not.toContain("my_vrl_fn");
  });

  it("still adds server functions the keywords path does NOT carry", async () => {
    const c = makeComposable({ storedValues: [] });
    seedBothPaths(c);
    await run(c, "SELECT * FROM stream WHERE ");
    const suggestions = (c.effectiveSuggestions.value as any[]).map((s) => s.name);
    expect(suggestions).toContain("date_trunc");
  });

  it("offers exactly one completion item for the org function", async () => {
    const { buildCompletionItems } = await import("@/utils/query/sqlCompletion");
    const c = makeComposable({ storedValues: [] });
    seedBothPaths(c);
    await run(c, "SELECT * FROM stream WHERE ");

    // Mirrors what CodeQueryEditor hands monaco: keywords ++ suggestions.
    const items = buildCompletionItems({
      keywords: c.effectiveKeywords.value as any[],
      suggestions: c.effectiveSuggestions.value as any[],
      word: "",
      range: {},
      kinds: { Function: 1, Keyword: 17, Field: 3, Operator: 11, Value: 13, Text: 18 },
      insertTextRules: { InsertAsSnippet: 4 },
    });
    const hits = items.filter((i: any) => i.label === "my_vrl_fn");
    expect(hits).toHaveLength(1);
    // The surviving entry keeps the legacy quoting that has always shipped.
    expect(hits[0].insertText).toBe("my_vrl_fn('${1:value}')");
  });
});

// ─── Phase 3 C4: the composable must expose the value resolver ───────────────
// The provider-level test injects a fieldValueResolver straight into
// CodeQueryEditor, which proves the component can use one but not that anything
// supplies it. Alerts bound the wrong list, the SLO form never loaded the
// catalog, and Traces omitted a prop — all "the helper works, nobody calls it".
// The resolver therefore comes from the composable every surface already uses.

describe("Phase 3 — resolveFieldValues is exposed for the editor to await", () => {
  beforeEach(() => vi.clearAllMocks());

  it("exposes a resolver", () => {
    const c = makeComposable({ storedValues: [] });
    expect(typeof (c as any).resolveFieldValues).toBe("function");
  });

  it("returns the stored values for a field", async () => {
    const c = makeComposable({ storedValues: ["error", "warn"] });
    await expect((c as any).resolveFieldValues("level")).resolves.toEqual(
      expect.arrayContaining(["error", "warn"]),
    );
  });

  it("merges in-session values ahead of stored ones", async () => {
    const c = makeComposable({
      storedValues: ["stored_only"],
      inSessionValues: { level: ["fresh"] },
    });
    const values = await (c as any).resolveFieldValues("level");
    expect(values[0]).toBe("fresh");
    expect(values).toContain("stored_only");
  });

  it("answers for the stream selected when the lookup returns, not the one it started on", async () => {
    const c = makeComposable();
    let finishOld!: (values: string[]) => void;
    vi.mocked(getFieldValuesForSuggestion).mockImplementation((ctx: any) =>
      ctx.streamName === "http_logs"
        ? new Promise<string[]>((resolve) => (finishOld = resolve))
        : Promise.resolve(["new-stream-value"]),
    );
    const pending = (c as any).resolveFieldValues("level");
    c.autoCompleteData.value.streamName = "other_logs";
    finishOld(["old-stream-value"]);
    await expect(pending).resolves.toEqual(["new-stream-value"]);
  });

  it("drops null in-session values and passes numbers and booleans on as text", async () => {
    const c = makeComposable({ storedValues: [] });
    c.autoCompleteData.value.fieldValues = { level: new Set(["error", null, undefined, 5, true]) };
    await expect((c as any).resolveFieldValues("level")).resolves.toEqual(["error", "5", "true"]);
  });

  it("treats a page that has not handed over its values yet as having none", async () => {
    const c = makeComposable({ storedValues: ["error"] });
    (c.autoCompleteData.value as any).fieldValues = undefined;
    await expect((c as any).resolveFieldValues("level")).resolves.toEqual(["error"]);
  });

  it("leaves out session values too long to be a filter, rather than cutting them short", async () => {
    const c = makeComposable({ storedValues: [] });
    const longest = "x".repeat(150);
    c.autoCompleteData.value.fieldValues = {
      body: new Set(["short", longest, "y".repeat(151), "z".repeat(4000)]),
    };
    await expect((c as any).resolveFieldValues("body")).resolves.toEqual(["short", longest]);
  });

  it("resolves to an empty list rather than throwing when the lookup fails", async () => {
    const c = makeComposable({ storedValues: [] });
    vi.mocked(getFieldValuesForSuggestion).mockRejectedValueOnce(new Error("idb down"));
    await expect((c as any).resolveFieldValues("level")).resolves.toEqual([]);
  });

  it("says no lookup ran, rather than no values, when no stream context ever arrives", async () => {
    const c = makeComposable({ storedValues: ["error"] });
    c.autoCompleteData.value.streamName = "";
    await expect((c as any).resolveFieldValues("level")).rejects.toMatchObject({
      name: "NoValueLookup",
    });
  });

  it("never waits for a stream context: without one, no lookup runs", async () => {
    const c = makeComposable({ storedValues: ["error"] });
    c.autoCompleteData.value.streamName = "";
    const started = Date.now();
    await expect((c as any).resolveFieldValues("level")).rejects.toMatchObject({
      name: "NoValueLookup",
    });
    expect(Date.now() - started).toBeLessThan(100);
  });

  it("still answers from in-session values without a stream context", async () => {
    const c = makeComposable({ inSessionValues: { level: ["warn"] } });
    c.autoCompleteData.value.streamName = "";
    await expect((c as any).resolveFieldValues("level")).resolves.toEqual(["warn"]);
  });
});

// ─── P0-4: a cold cache is awaited; the provider owns the wait budget ────────

describe("resolveFieldValues — asking the server when the cache is cold", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requestFieldValues).mockResolvedValue([]);
    vi.mocked(fieldValuesUnavailable).mockReturnValue(false);
  });

  it("waits for the server's answer instead of returning an empty list", async () => {
    vi.mocked(requestFieldValues).mockResolvedValue(["warn", "error"]);
    const c = makeComposable({ storedValues: [] });
    await expect(c.resolveFieldValues("level")).resolves.toEqual(["warn", "error"]);
  });

  it("still returns the local values immediately when there are some", async () => {
    const c = makeComposable({ storedValues: ["error"], inSessionValues: { level: ["warn"] } });
    await expect(c.resolveFieldValues("level")).resolves.toEqual(["warn", "error"]);
  });

  it("asks the server when nothing is cached", async () => {
    const c = makeComposable({ storedValues: [] });
    await c.resolveFieldValues("level");
    expect(requestFieldValues).toHaveBeenCalledWith(
      { org: "myorg", streamType: "logs", streamName: "http_logs" },
      "level",
      expect.anything(),
    );
  });

  it("still asks when the cache has values, and lists the cached ones first", async () => {
    vi.mocked(requestFieldValues).mockResolvedValue(["warn", "fatal"]);
    const c = makeComposable({ storedValues: ["error", "warn"] });
    await expect(c.resolveFieldValues("level")).resolves.toEqual(["error", "warn", "fatal"]);
    expect(requestFieldValues).toHaveBeenCalledTimes(1);
  });

  it("adds the server's values after the in-session ones, which alone are a thin list", async () => {
    vi.mocked(requestFieldValues).mockResolvedValue(["openobserve", "querier", "alertmanager"]);
    const c = makeComposable({
      storedValues: [],
      inSessionValues: { service_name: ["alertmanager", "querier"] },
    });
    await expect(c.resolveFieldValues("service_name")).resolves.toEqual([
      "alertmanager",
      "querier",
      "openobserve",
    ]);
  });

  it("shows the local values without waiting out a slow server", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(requestFieldValues).mockReturnValue(new Promise<string[]>(() => {}));
      const c = makeComposable({ inSessionValues: { level: ["warn"] } });
      let answer: string[] | undefined;
      void c.resolveFieldValues("level").then((v) => (answer = v));
      await vi.advanceTimersByTimeAsync(799);
      expect(answer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toEqual(["warn"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the local values when the server lookup fails", async () => {
    vi.mocked(fieldValuesUnavailable).mockReturnValue(true);
    const c = makeComposable({ storedValues: ["error"] });
    await expect(c.resolveFieldValues("level")).resolves.toEqual(["error"]);
  });

  it("does not ask without a stream to ask about", async () => {
    const c = useSqlSuggestions();
    c.autoCompleteData.value.fieldValues = {};
    await c.resolveFieldValues("level").catch(() => {});
    expect(requestFieldValues).not.toHaveBeenCalled();
  });

  it("an empty answer is an empty list, so the editor can say there are none", async () => {
    const c = makeComposable({ storedValues: [] });
    await expect(c.resolveFieldValues("level")).resolves.toEqual([]);
  });

  it("a failed lookup rejects, so the editor can say it could not load", async () => {
    vi.mocked(fieldValuesUnavailable).mockReturnValue(true);
    const c = makeComposable({ storedValues: [] });
    await expect(c.resolveFieldValues("level")).rejects.toThrow();
  });
});

// ─── values follow an explicit time range (dashboard panels) ───────────────────

describe("setValuesTimeRange — values follow the caller's time range", () => {
  const range = { startTime: 1_700_000_000_000_000, endTime: 1_700_086_400_000_000 };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requestFieldValues).mockResolvedValue([]);
    vi.mocked(fieldValuesUnavailable).mockReturnValue(false);
  });

  it("asks the server for that range", async () => {
    const c = makeComposable();
    c.setValuesTimeRange(range);
    await c.resolveFieldValues("level");
    expect(vi.mocked(requestFieldValues).mock.calls[0][2]).toMatchObject({ timeRange: range });
  });

  it("tells the editor a capped window was searched, and asks the server for its bounds only", async () => {
    const c = makeComposable();
    c.setValuesTimeRange({ ...range, capped: true });
    await expect(c.resolveFieldValuesDetailed("level")).resolves.toStrictEqual({
      values: [],
      cappedToHours: FIELD_VALUES_MAX_RANGE_HOURS,
    });
    expect(vi.mocked(requestFieldValues).mock.calls[0][2]?.timeRange).toStrictEqual(range);
  });

  it("does not report a cap for a window that was not capped", async () => {
    const c = makeComposable();
    c.setValuesTimeRange({ ...range, capped: false });
    await expect(c.resolveFieldValuesDetailed("level")).resolves.toStrictEqual({ values: [] });
    expect(vi.mocked(requestFieldValues).mock.calls[0][2]?.timeRange).toStrictEqual(range);
  });

  it("does not offer persisted values, which come from other windows", async () => {
    vi.mocked(requestFieldValues).mockResolvedValue(["in-range"]);
    const c = makeComposable({ storedValues: ["from-another-window"] });
    c.setValuesTimeRange(range);
    await expect(c.resolveFieldValues("level")).resolves.toEqual(["in-range"]);
    expect(getFieldValuesForSuggestion).not.toHaveBeenCalled();
  });

  it("goes back to the default lookback on null", async () => {
    const c = makeComposable();
    c.setValuesTimeRange(range);
    c.setValuesTimeRange(null);
    await c.resolveFieldValues("level");
    expect(vi.mocked(requestFieldValues).mock.calls[0][2]?.timeRange).toBeUndefined();
    expect(getFieldValuesForSuggestion).toHaveBeenCalled();
  });

  it("is per instance, so a dashboard's range never reaches Logs or Traces", async () => {
    const dashboard = makeComposable();
    const logs = makeComposable();
    dashboard.setValuesTimeRange(range);
    await logs.resolveFieldValues("level");
    expect(vi.mocked(requestFieldValues).mock.calls[0][2]?.timeRange).toBeUndefined();
  });

  it("asks whether the lookup failed for the same range", async () => {
    vi.mocked(fieldValuesUnavailable).mockReturnValue(true);
    const c = makeComposable();
    c.setValuesTimeRange(range);
    await expect(c.resolveFieldValues("level")).rejects.toThrow();
    expect(fieldValuesUnavailable).toHaveBeenCalledWith(expect.anything(), "level", range);
  });

  it("answers for the range set when the lookup returns, not the one it started with", async () => {
    const later = { startTime: range.startTime - 1, endTime: range.endTime };
    let finishOld!: (values: string[]) => void;
    vi.mocked(requestFieldValues).mockImplementation((_ctx, _field, options: any) =>
      options?.timeRange?.startTime === range.startTime
        ? new Promise<string[]>((resolve) => (finishOld = resolve))
        : Promise.resolve(["later-window"]),
    );
    const c = makeComposable();
    c.setValuesTimeRange(range);
    const pending = c.resolveFieldValues("level");
    await Promise.resolve();
    c.setValuesTimeRange(later);
    finishOld(["old-window"]);
    await expect(pending).resolves.toEqual(["later-window"]);
  });

  it("treats an equal range set again as the same range, not a change", async () => {
    let finish!: (values: string[]) => void;
    vi.mocked(requestFieldValues).mockImplementation(
      () => new Promise<string[]>((resolve) => (finish = resolve)),
    );
    const c = makeComposable();
    c.setValuesTimeRange(range);
    const pending = c.resolveFieldValues("level");
    await Promise.resolve();
    await Promise.resolve();
    c.setValuesTimeRange({ ...range });
    finish(["in-range"]);
    await expect(pending).resolves.toEqual(["in-range"]);
    expect(requestFieldValues).toHaveBeenCalledTimes(1);
  });

  it("ignores a range that is not a range", async () => {
    const c = makeComposable();
    c.setValuesTimeRange({ startTime: 5, endTime: 5 });
    await c.resolveFieldValues("level");
    expect(vi.mocked(requestFieldValues).mock.calls[0][2]?.timeRange).toBeUndefined();
  });

  it("reads a range given as a function at each lookup, so a relative range follows the clock", async () => {
    let current: typeof range | null = range;
    const c = makeComposable();
    c.setValuesTimeRange(() => current);
    await c.resolveFieldValues("level");
    const moved = {
      startTime: range.startTime + 3_600_000_000,
      endTime: range.endTime + 3_600_000_000,
    };
    current = moved;
    await c.resolveFieldValues("level");
    current = null;
    await c.resolveFieldValues("level");
    const asked = vi.mocked(requestFieldValues).mock.calls.map((call) => call[2]?.timeRange);
    expect(asked).toEqual([range, moved, undefined]);
  });

  it("keeps one window for a lookup, even when the clock passes a minute while it waits", async () => {
    const next = { startTime: range.startTime + 60_000_000, endTime: range.endTime + 60_000_000 };
    let reads = 0;
    const c = makeComposable();
    c.setValuesTimeRange(() => (reads++ === 0 ? range : next));
    await c.resolveFieldValues("level");
    const asked = vi.mocked(requestFieldValues).mock.calls.map((call) => call[2]?.timeRange);
    expect(asked).toEqual([range]);
  });

  it("starts again when a page sets a different window function while a lookup waits", async () => {
    const later = { startTime: range.startTime - 1, endTime: range.endTime };
    let finishOld!: (values: string[]) => void;
    vi.mocked(requestFieldValues).mockImplementation((_ctx, _field, options: any) =>
      options?.timeRange?.startTime === range.startTime
        ? new Promise<string[]>((resolve) => (finishOld = resolve))
        : Promise.resolve(["later-window"]),
    );
    const c = makeComposable();
    c.setValuesTimeRange(() => range);
    const pending = c.resolveFieldValues("level");
    await Promise.resolve();
    c.setValuesTimeRange(() => later);
    finishOld(["old-window"]);
    await expect(pending).resolves.toEqual(["later-window"]);
  });
});

// ─── a typed prefix reaches past the top ten ──────────────────────────────────

describe("resolveFieldValues — a typed prefix asks the server for matches", () => {
  const topTen = [
    "accounting",
    "ad",
    "alertmanager",
    "cart",
    "checkout",
    "compactor",
    "email",
    "frontend",
    "ingester",
    "o2-agent",
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requestFieldValues).mockResolvedValue(topTen);
    vi.mocked(requestFieldValuesMatching).mockResolvedValue(["openobserve"]);
    vi.mocked(fieldValuesUnavailable).mockReturnValue(false);
    vi.mocked(fieldValuesTruncated).mockReturnValue(true);
  });

  it("adds the server's matches when the top ten was truncated and has none", async () => {
    const c = makeComposable();
    const values = await c.resolveFieldValues("service_name", { prefix: "openobs" });
    expect(values).toContain("openobserve");
    expect(requestFieldValuesMatching).toHaveBeenCalledWith(
      expect.objectContaining({ streamName: "http_logs" }),
      "service_name",
      "openobs",
      expect.not.objectContaining({ timeRange: expect.anything() }),
    );
  });

  it("does not ask when the unfiltered answer was complete", async () => {
    vi.mocked(requestFieldValues).mockResolvedValue(topTen.slice(0, 9));
    vi.mocked(fieldValuesTruncated).mockReturnValue(false);
    const c = makeComposable();
    await c.resolveFieldValues("service_name", { prefix: "openobs" });
    expect(requestFieldValuesMatching).not.toHaveBeenCalled();
  });

  it("asks when the store calls nine values truncated, as when a blank filled the tenth slot", async () => {
    vi.mocked(requestFieldValues).mockResolvedValue(topTen.slice(0, 9));
    const c = makeComposable();
    const values = await c.resolveFieldValues("service_name", { prefix: "openobs" });
    expect(values).toContain("openobserve");
    expect(fieldValuesTruncated).toHaveBeenCalledWith(
      expect.objectContaining({ streamName: "http_logs" }),
      "service_name",
      expect.anything(),
    );
  });

  it("does not ask when three values already start with the prefix", async () => {
    const c = makeComposable({ inSessionValues: { service_name: ["Open-a", "open-b"] } });
    vi.mocked(requestFieldValues).mockResolvedValue([...topTen.slice(0, 9), "open-c"]);
    await c.resolveFieldValues("service_name", { prefix: "open" });
    expect(requestFieldValuesMatching).not.toHaveBeenCalled();
  });

  it("still asks when local values hold the prefix only mid-way, so values starting with it are not missed", async () => {
    const c = makeComposable({
      inSessionValues: { service_name: ["a-open-1", "b-open-2", "c-open-3"] },
    });
    await c.resolveFieldValues("service_name", { prefix: "open" });
    expect(requestFieldValuesMatching).toHaveBeenCalled();
  });

  it("does not ask without a prefix", async () => {
    const c = makeComposable();
    await c.resolveFieldValues("service_name", { prefix: "  " });
    await c.resolveFieldValues("service_name");
    expect(requestFieldValuesMatching).not.toHaveBeenCalled();
  });

  it("asks within the range a dashboard set", async () => {
    const range = { startTime: 1_000_000, endTime: 2_000_000 };
    const c = makeComposable();
    c.setValuesTimeRange(range);
    await c.resolveFieldValues("service_name", { prefix: "openobs" });
    expect(vi.mocked(requestFieldValuesMatching).mock.calls[0][3]).toMatchObject({
      timeRange: range,
    });
  });

  it("keeps the local values when the match lookup is slow", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(requestFieldValuesMatching).mockReturnValue(new Promise<string[]>(() => {}));
      const c = makeComposable({ inSessionValues: { service_name: ["querier"] } });
      let answer: string[] | undefined;
      void c.resolveFieldValues("service_name", { prefix: "openobs" }).then((v) => (answer = v));
      await vi.advanceTimersByTimeAsync(800);
      expect(answer).toEqual(expect.arrayContaining(["querier", ...topTen]));
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── a slow lookup is still loading, never "no values" ────────────────────────

describe("resolveFieldValues — a lookup that outlived its timeout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(requestFieldValues).mockResolvedValue([]);
    vi.mocked(fieldValuesUnavailable).mockReturnValue(false);
    vi.mocked(pendingFieldValues).mockReturnValue(null);
  });

  it("stays pending while the server is still answering, so the editor shows its loading row", async () => {
    let finish!: (values: string[]) => void;
    vi.mocked(pendingFieldValues).mockReturnValue(
      new Promise<string[]>((resolve) => (finish = resolve)),
    );
    const c = makeComposable();
    let answer: string[] | undefined;
    void c.resolveFieldValues("level").then((v) => (answer = v));
    await new Promise((r) => setTimeout(r, 0));
    expect(answer).toBeUndefined();
    finish(["late"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(answer).toEqual(["late"]);
  });

  it("asks about the same range it looked up", async () => {
    const range = { startTime: 1_000_000, endTime: 2_000_000 };
    const c = makeComposable();
    c.setValuesTimeRange(range);
    await c.resolveFieldValues("level");
    expect(pendingFieldValues).toHaveBeenCalledWith(
      expect.objectContaining({ streamName: "http_logs" }),
      "level",
      expect.objectContaining({ timeRange: range }),
    );
  });

  it("still says there are none when the server really answered with nothing", async () => {
    const c = makeComposable();
    await expect(c.resolveFieldValues("level")).resolves.toEqual([]);
  });
});

// ─── the stream's time column is never suggested ─────────────────────────────

describe("the time column stays out of the field suggestions", () => {
  const FIELDS = [
    { name: "_timestamp", type: "Int64" },
    { name: "_all", type: "Utf8" },
    { name: "timestamp_ms", type: "Int64" },
    { name: "status", type: "Utf8" },
  ];
  const labelsOf = (c: ReturnType<typeof useSqlSuggestions>) =>
    c.autoCompleteKeywords.value.map((k: any) => k.label);

  beforeEach(() => {
    vi.clearAllMocks();
    storeState.zoConfig = { timestamp_column: "_timestamp" };
  });

  it.each([
    ["updateFieldKeywords", (c: any) => c.updateFieldKeywords(FIELDS)],
    ["updateAllKeywords", (c: any) => c.updateAllKeywords(FIELDS, [])],
  ])("%s drops _timestamp and keeps every other field", (_name, load) => {
    const c = makeComposable();
    load(c);
    const labels = labelsOf(c);
    expect(labels).not.toContain("_timestamp");
    expect(labels).toEqual(expect.arrayContaining(["_all", "timestamp_ms", "status"]));
  });

  it("drops _timestamp before the app config has loaded", () => {
    storeState.zoConfig = {};
    const c = makeComposable();
    c.updateFieldKeywords(FIELDS);
    expect(labelsOf(c)).not.toContain("_timestamp");
  });

  it("drops _timestamp when the store has no config object at all", () => {
    storeState.zoConfig = undefined;
    const c = makeComposable();
    c.updateFieldKeywords(FIELDS);
    expect(labelsOf(c)).not.toContain("_timestamp");
  });

  it("drops a configured time column as well as the literal _timestamp", () => {
    storeState.zoConfig = { timestamp_column: "event_time" };
    const c = makeComposable();
    c.updateFieldKeywords([...FIELDS, { name: "event_time", type: "Int64" }]);
    const labels = labelsOf(c);
    expect(labels).not.toContain("event_time");
    expect(labels).not.toContain("_timestamp");
    expect(labels).toContain("timestamp_ms");
  });
});
