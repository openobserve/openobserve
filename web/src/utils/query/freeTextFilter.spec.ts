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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendConjunct,
  DEFAULT_TOKEN_LIMITS,
  isAuthoredStatement,
  isKeywordBeingTyped,
  looksLikeSqlStatement,
  materializeFreeText,
  phrasePlan,
  planFilter,
  preserveFilterComments,
  quoteFreeTextPhrase,
  renderPlan,
  streamTextTarget,
  stripCommentLines,
  suggestRecovery,
  staysSqlStatement,
  tokenLimitsFromConfig,
  type FreeTextContext,
  type StreamWithSchema,
  type TextSearchTarget,
} from "@/utils/query/freeTextFilter";
import { unwrapStatement } from "@/utils/query/sqlBrackets";
import { addSpacesToOperators } from "@/utils/queryUtils";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import useStreams from "@/composables/useStreams";
import store from "@/stores";
import i18nInstance from "@/locales";

const fakeStore = vi.hoisted(() => ({
  state: { selectedOrganization: { identifier: "org" }, streams: {}, zoConfig: {} },
  dispatch: () => undefined,
  commit: () => undefined,
}));

vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => fakeStore,
}));

const FIELDS: ReadonlySet<string> = new Set([
  "level",
  "is_error",
  "service_name",
  "status",
  "flags",
  "f",
  "arr",
  "k8s.pod name",
  "body",
  "s",
]);
const KNOWN = new Set([
  "level",
  "is_error",
  "service_name",
  "status",
  "flags",
  "f",
  "arr",
  "k8s.pod name",
  "body",
]);
const FTS: TextSearchTarget = { mode: "fts", fields: ["body"] };
const BLOCKED: TextSearchTarget = { mode: "blocked", candidates: ["msg_text"] };
const LONG_TOKEN = "a".repeat(65);

const legacyWhere = (query: string, knownFields: ReadonlySet<string>): string => {
  let whereClause = query.trim();
  whereClause = whereClause
    .split("\n")
    .filter((line: string) => !line.trim().startsWith("--"))
    .join("\n");
  if (whereClause.trim() == "") return "";
  whereClause = addSpacesToOperators(whereClause);
  const parsedSQL = whereClause.split(" ");
  for (const [index, token] of parsedSQL.entries()) {
    const normalizedToken = token.replaceAll('"', "");
    if (knownFields.has(normalizedToken)) {
      parsedSQL[index] = quoteSqlIdentifierIfNeeded(normalizedToken);
    }
  }
  return parsedSQL.join(" ");
};

const renderFts = (raw: string, fields: ReadonlySet<string> = FIELDS) =>
  renderPlan(planFilter(raw, fields), FTS, KNOWN);

const ctxFor = (targets: Record<string, TextSearchTarget>): FreeTextContext => ({
  fieldNames: FIELDS,
  targets,
});

const stream = (overrides: Partial<StreamWithSchema>): StreamWithSchema => ({
  name: "s",
  schema: [],
  settings: {},
  ...overrides,
});

describe("freeTextFilter", () => {
  describe("J2 rows on an fts stream (AC2.1)", () => {
    it.each([
      ["timeout", "match_all('timeout')"],
      ["TIMEOUT", "match_all('TIMEOUT')"],
      ["'connection is closed'", "match_all('connection is closed')"],
      ["*rro*", "match_all('*rro*')"],
      ["-debug", "NOT match_all('debug')"],
      ["error -debug", "match_all('error') AND NOT match_all('debug')"],
      ["error OR -debug", "match_all('error') OR NOT match_all('debug')"],
      ["NOT -debug", "match_all('debug')"],
      ["limit 50", "match_all('limit') AND match_all('50')"],
      ["-'quoted'", "NOT match_all('quoted')"],
      ['"connection refused"', "match_all('connection refused')"],
      ["'connection refused'", "match_all('connection refused')"],
      ["timeout error", "match_all('timeout') AND match_all('error')"],
      ["timeout OR refused", "match_all('timeout') OR match_all('refused')"],
      ["timeout or refused", "match_all('timeout') OR match_all('refused')"],
      ["NOT timeout", "NOT match_all('timeout')"],
      [
        "timeout AND (error OR refused)",
        "match_all('timeout') AND (match_all('error') OR match_all('refused'))",
      ],
      ["500", "match_all('500')"],
      ["-500", "NOT match_all('500')"],
      ["error -404", "match_all('error') AND NOT match_all('404')"],
      ["-5xx", "NOT match_all('5xx')"],
      ["-_internal", "NOT match_all('_internal')"],
      ["-200ms", "NOT match_all('200ms')"],
      ["-0xdeadbeef", "NOT match_all('0xdeadbeef')"],
      ["NOT connection refused", "NOT match_all('connection') AND match_all('refused')"],
      ["NOT (connection refused)", "NOT (match_all('connection') AND match_all('refused'))"],
      ["user@example.com", "match_all('user@example.com')"],
      ["10.0.0.1", "match_all('10.0.0.1')"],
      ["/api/v1/users", "match_all('/api/v1/users')"],
      ["ERR-42", "match_all('ERR-42')"],
      ["time*", "match_all('time*')"],
      ["it's", "match_all('it''s')"],
      ['"connection is closed"', "match_all('connection is closed')"],
      ["ERR:42", "match_all('ERR:42')"],
    ])("%s renders %s", (raw, expected) => {
      const plan = planFilter(raw, FIELDS);
      expect(plan.kind).toBe("freeText");
      expect(renderPlan(plan, FTS, KNOWN)).toBe(expected);
    });

    it.each([["a"], ["5"], ["x"], [LONG_TOKEN]])(
      "%s has no index-eligible token and is sent unchanged",
      (raw) => {
        const plan = planFilter(raw, FIELDS);
        expect(plan).toEqual({ kind: "sql", filter: raw });
        expect(renderPlan(plan, FTS, KNOWN)).toBe(legacyWhere(raw, KNOWN));
      },
    );

    it.each([
      ["timeout AND service_name='api'", "match_all('timeout') AND service_name='api'"],
      [
        "(timeout OR refused) AND status>=500",
        "(match_all('timeout') OR match_all('refused')) AND status>=500",
      ],
      ["error AND status=500", "match_all('error') AND status=500"],
    ])("mix %s with connectives is sent as %s (1-Q7 replaced)", (raw, rendered) => {
      const plan = planFilter(raw, FIELDS);
      expect(plan).toEqual({ kind: "sql", filter: rendered });
      expect(renderPlan(plan, FTS, KNOWN)).toBe(legacyWhere(rendered, KNOWN));
      expect(suggestRecovery(raw, FIELDS, true).runSuggestion).toBe(rendered);
    });

    it("keeps a field name inside a searched phrase as typed when the rendering is re-run", () => {
      const first = renderPlan(planFilter(`'request "level" failed'`, FIELDS), FTS, KNOWN);
      expect(first).toBe(`match_all('request "level" failed')`);
      expect(renderPlan(planFilter(first!, FIELDS), FTS, KNOWN)).toBe(first);
    });

    it.each([
      `/* user's filter */ match_all('request "level" failed')`,
      `match_all('before') -- user's filter\nAND match_all('request "level" failed')`,
      `/* user's filter */ match_all('user''s "level" failed')`,
      `match_all('before') -- user's filter\nAND match_all('user''s "level" failed')`,
      `match_all('user''s "level" failed')`,
      `match_all('/* user''s filter */ "level" failed')`,
      `match_all('-- user''s filter "level" failed')`,
      `"user'field" IS NULL AND match_all('request "level" failed')`,
      `"user''field" IS NULL AND match_all('request "level" failed')`,
    ])("preserves searched literals when re-running %s", (raw) => {
      const first = renderPlan(planFilter(raw, FIELDS), FTS, KNOWN);
      expect(first).toBe(raw);
      expect(renderPlan(planFilter(first!, FIELDS), FTS, KNOWN)).toBe(raw);
    });

    it("still normalizes known identifiers after comments and escaped literals", () => {
      const raw = `/* user's filter */ match_all('user''s "level" failed') AND "level" = 'error'`;
      const expected = `/* user's filter */ match_all('user''s "level" failed') AND level = 'error'`;
      const first = renderPlan(planFilter(raw, FIELDS), FTS, KNOWN);
      expect(first).toBe(expected);
      expect(renderPlan(planFilter(first!, FIELDS), FTS, KNOWN)).toBe(expected);
    });

    it.each([
      ["service_name='api' timeout", "service_name='api' AND match_all('timeout')"],
      ["f IS NOT NULL timeout", "f IS NOT NULL AND match_all('timeout')"],
    ])("mix %s with no connective is sent unchanged and Run as reads %s", (raw, suggestion) => {
      const plan = planFilter(raw, FIELDS);
      expect(plan.kind).toBe("sql");
      expect(renderPlan(plan, FTS, KNOWN)).toBe(legacyWhere(raw, KNOWN));
      expect(suggestRecovery(raw, FIELDS, true)).toEqual({
        runSuggestion: suggestion,
        freeTextCandidate: null,
      });
    });

    it.each([
      ["level"],
      ["LEVEL"],
      ["s.level"],
      ['"level"'],
      ["level:error"],
      ["-level"],
      ["-LEVEL"],
      ["-s.level"],
      ["-level:error"],
      ["-a"],
      ["error -a"],
      ["-" + "a".repeat(64)],
      ["-flags[1]"],
      ["-"],
      ["I/O"],
      ["%"],
      ["_"],
      ["**"],
      ["a".repeat(64)],
      ["timeout a"],
      ["response time"],
      ["null pointer"],
      ["selected from cache"],
      ["enabled limit 5"],
      ["TRUE"],
      ["re_match(f,'x')"],
      ["f LIKE '%x%'"],
      ["f IN ('a')"],
      ["f > 5"],
      ["status=500 timeout"],
      ["''"],
      ['""'],
      [""],
      ["s.is_error"],
      ["flags[1]"],
      ['"is_error"'],
      ["is_error"],
      ["IS_ERROR"],
      ["(IS_ERROR)"],
      ["S.IS_ERROR"],
      ["connection is closed"],
      ["request in progress"],
    ])("%s is unchanged", (raw) => {
      const fields = new Set([...FIELDS, "enabled"]);
      const plan = planFilter(raw, fields);
      expect(plan.kind).toBe("sql");
      expect(renderPlan(plan, FTS, KNOWN)).toBe(legacyWhere(raw, KNOWN));
    });

    it.each([
      ["status=500"],
      ["match_all('x')"],
      ["str_match(f,'x')"],
      ["level IN ('a','b')"],
      ["a BETWEEN 1 AND 5"],
      ["f IS NOT NULL"],
      ["CASE WHEN status > 1 THEN 1 ELSE 0 END = 1"],
      ["f::int > 5"],
      ["arr[1] = 'x'"],
      ["\"k8s.pod name\" = 'x'"],
      ["lower(f) = 'x'"],
      ["a + b > 5"],
      ["a = b AT TIME ZONE 'UTC'"],
      ["TRUE IS DISTINCT FROM FALSE"],
      ["is_error --note"],
      ["1 + 2 timeout"],
      ["s.is_error AND status=500"],
      ["service_name:api"],
    ])("%s is byte-identical to today (AC2.3)", (raw) => {
      const plan = planFilter(raw, FIELDS);
      expect(plan).toEqual({ kind: "sql", filter: raw });
      expect(renderPlan(plan, FTS, KNOWN)).toBe(legacyWhere(raw, KNOWN));
      expect(renderPlan(plan, BLOCKED, KNOWN)).toBe(legacyWhere(raw, KNOWN));
    });

    it("quotes a known field the way today's loop does", () => {
      expect(renderFts("\"k8s.pod name\" = 'x'")).toBe("\"k8s.pod name\" = 'x'");
      expect(renderFts("")).toBe("");
      expect(renderFts("  -- only a comment  ")).toBe("");
    });
  });

  describe("field names that are also SQL grammar in the sent filter", () => {
    const WORD_FIELDS = new Set(["end", "End", "order", "level", "user", "k8s-pod"]);
    const render = (raw: string) => renderPlan(planFilter(raw, WORD_FIELDS), FTS, WORD_FIELDS);
    let zoConfig: unknown;
    beforeEach(() => {
      zoConfig = store.state.zoConfig;
      store.state.zoConfig = { ...(zoConfig as object), sql_reserved_keywords: ["user"] };
    });
    afterEach(() => {
      store.state.zoConfig = zoConfig;
    });

    it.each([
      `case when level = 'a' then 1 end = 1`,
      `CASE WHEN level = 'a' THEN 1 END = 1`,
      `case when level = 'a' then 1 End = 1`,
      `level in (select level from "t" order by level)`,
      `level IN (SELECT level FROM "t" ORDER BY level)`,
      `order = 'x'`,
    ])("leaves a bare grammar word as typed: %s", (raw) => {
      expect(render(raw)).toBe(raw);
    });

    it.each([
      [`"order" = 'a' AND "end" = 'b'`, `"order" = 'a' AND "end" = 'b'`],
      [`s.order = 'a'`, `s."order" = 'a'`],
      [`"s"."order" = 'a'`, `"s"."order" = 'a'`],
      [`user = 'a'`, `"user" = 'a'`],
      [`"level" = 'a'`, `level = 'a'`],
      [`"k8s-pod" = 'a'`, `"k8s-pod" = 'a'`],
    ])("quotes a name that needs it exactly once: %s", (raw, expected) => {
      expect(render(raw)).toBe(expected);
    });
  });

  describe("SQL-word field names in the sent filter", () => {
    const ORDER_FIELDS = new Set(["order", "level", "k8s-pod"]);
    const render = (raw: string) => renderPlan(planFilter(raw, ORDER_FIELDS), FTS, ORDER_FIELDS);
    let zoConfig: unknown;
    beforeEach(() => {
      zoConfig = store.state.zoConfig;
      store.state.zoConfig = { ...(zoConfig as object), sql_reserved_keywords: ["ORDER"] };
    });
    afterEach(() => {
      store.state.zoConfig = zoConfig;
    });

    it.each([
      [`(order = 'a' OR order = 'b')`, `("order" = 'a' OR "order" = 'b')`],
      [`(order='a' OR order='b')`, `("order"='a' OR "order"='b')`],
      [`(order IS NULL OR order = '')`, `("order" IS NULL OR "order" = '')`],
      [`order = 'order' AND level = 'x'`, `"order" = 'order' AND level = 'x'`],
      [`str_match(order, 'order')`, `str_match("order", 'order')`],
      [`"order" = 'a'`, `"order" = 'a'`],
      [`(k8s-pod = 'a')`, `("k8s-pod" = 'a')`],
      [`"level" = 'a'`, `level = 'a'`],
      [`(order~'x')`, `("order"~'x')`],
      [`order||'x' = 'y'`, `"order"||'x' = 'y'`],
      [`order::int > 1`, `"order"::int > 1`],
      [`order+1 > 2`, `"order"+1 > 2`],
      [`order*2>1`, `"order"*2 > 1`],
      [`order%2=0`, `"order"%2 = 0`],
      [`order/2=1`, `"order"/2 = 1`],
      [`order[1] = 'a'`, `"order"[1] = 'a'`],
      [`order = 'a';`, `"order" = 'a';`],
      [`a.b = 'x' AND k8s-pod = 'y'`, `a.b = 'x' AND "k8s-pod" = 'y'`],
      [`"s".order = 'a'`, `"s"."order" = 'a'`],
      [`logs.order = 'a'`, `logs."order" = 'a'`],
      [`"we""ird" = 'a'`, `"we""ird" = 'a'`],
    ])("quotes every name in %s", (raw, sent) => {
      expect(render(raw)).toBe(sent);
    });

    it("quotes names on every line of a newline-separated filter", () => {
      expect(render(`order = 'a'\nAND (order = 'b')`)).toBe(`"order" = 'a'\nAND ("order" = 'b')`);
    });

    it("leaves names inside comments and literals alone", () => {
      expect(render(`order = 'a' /* order */`)).toBe(`"order" = 'a' /* order */`);
      expect(render(`order = 'a'/* order */`)).toBe(`"order" = 'a'/* order */`);
      expect(render(`order/* order */ = 'a'`)).toBe(`"order"/* order */ = 'a'`);
      expect(render(`level = 'it''s order'`)).toBe(`level = 'it''s order'`);
    });
  });

  describe("§7 edge cases", () => {
    it("treats and/or/not as operators and their quoted forms as text", () => {
      expect(renderFts("timeout and not error")).toBe(
        "match_all('timeout') AND NOT match_all('error')",
      );
      expect(renderFts("'and' 'or' 'not'")).toBe(
        "match_all('and') AND match_all('or') AND match_all('not')",
      );
    });

    it.each([
      ["timeout AND"],
      ["AND timeout"],
      ["timeout OR"],
      ["(timeout"],
      ["timeout)"],
      ["()"],
      ["NOT"],
      ["timeout AND OR error"],
    ])("dangling or unbalanced connective %s is unclassified and sent unchanged", (raw) => {
      const plan = planFilter(raw, FIELDS);
      expect(plan).toEqual({ kind: "unclassified", filter: raw });
      expect(renderPlan(plan, FTS, KNOWN)).toBe(legacyWhere(raw, KNOWN));
    });

    it.each([
      ['-"connection refused"', "NOT match_all('connection refused')"],
      ["-'connection refused'", "NOT match_all('connection refused')"],
      ["-'debug'", "NOT match_all('debug')"],
      ["-ошибка", "NOT match_all('ошибка')"],
      ["-über", "NOT match_all('über')"],
      ["-500", "NOT match_all('500')"],
      ["-404", "NOT match_all('404')"],
      ["ERR-42", "match_all('ERR-42')"],
      ["error--timeout", "match_all('error--timeout')"],
      ["error---timeout", "match_all('error---timeout')"],
      ["Weird---Hyphen", "match_all('Weird---Hyphen')"],
      ["ошибка----сервер", "match_all('ошибка----сервер')"],
    ])("renders exclusion or literal %s", (raw, expected) => {
      expect(renderFts(raw)).toBe(expected);
    });

    it("classifies a 50,000-dash word in under a second", () => {
      const raw = `error${"-".repeat(50_000)}timeout`;
      const start = performance.now();
      const plan = planFilter(raw, FIELDS);
      const elapsed = performance.now() - start;
      expect(plan).toMatchObject({ kind: "freeText", units: [raw] });
      expect(elapsed).toBeLessThan(1000);
    });

    it.each([
      ["error--timeout", "match_all('error--timeout')"],
      ["error---timeout", "match_all('error---timeout')"],
      ["Weird---Hyphen", "match_all('Weird---Hyphen')"],
      ["ошибка----сервер", "match_all('ошибка----сервер')"],
      ["error --- note\ntimeout", "match_all('error') AND match_all('timeout')"],
      ["error--- timeout", "match_all('error')"],
      ["error -- note", "match_all('error')"],
      ["--- note\nerror", "match_all('error')"],
    ])("preserves round-3 dash classification: %s", (raw, expected) => {
      expect(renderFts(raw)).toBe(expected);
    });

    it.each(['-"level"', "-'level'", "-level", "-a", "-'a'", "-"])(
      "keeps field-like and ineligible excluded units unchanged: %s",
      (raw) => expect(planFilter(raw, FIELDS).kind).not.toBe("freeText"),
    );

    it.each(['-"connection refused"', "-'connection refused'", "-ошибка", "-über"])(
      "renders exclusions in a predicate mix: %s",
      (raw) =>
        expect(planFilter(`${raw} AND code=500`, FIELDS)).toEqual({
          kind: "sql",
          filter: `${renderFts(raw)} AND code=500`,
        }),
    );

    it.each([
      ["error -404 AND status=500", "match_all('error') AND NOT match_all('404') AND status=500"],
      ["-5xx AND status=500", "NOT match_all('5xx') AND status=500"],
      ["status > -1 AND error", "status > -1 AND match_all('error')"],
      ["status = -1 AND -404", "status = -1 AND NOT match_all('404')"],
    ])("excludes a digit-led -term in a predicate mix: %s", (raw, filter) => {
      expect(planFilter(raw, FIELDS)).toEqual({ kind: "sql", filter });
    });

    it.each([
      ["-"],
      ["--"],
      ["- 404"],
      ["-5"],
      ["status = -1"],
      ["status=-1"],
      ["status > -1.5"],
      ["a - -1 > 0"],
      ["status IN (-1, -2)"],
      ["error AND -1"],
    ])("keeps bare dashes and SQL negative literals as typed: %s", (raw) => {
      expect(planFilter(raw, FIELDS)).toEqual({ kind: "sql", filter: raw });
    });

    it("binds NOT to the next single term, and to the whole group only when bracketed", () => {
      const bare = planFilter("NOT connection refused", FIELDS);
      expect(bare).toMatchObject({
        kind: "freeText",
        root: {
          k: "and",
          children: [
            { k: "not", child: { k: "text", value: "connection" } },
            { k: "text", value: "refused" },
          ],
        },
      });
      expect(planFilter("NOT (connection refused)", FIELDS)).toMatchObject({
        kind: "freeText",
        root: { k: "not", child: { k: "group", child: { k: "and" } } },
      });
      expect(planFilter("NOT connection refused AND status=500", FIELDS)).toEqual({
        kind: "sql",
        filter: "NOT match_all('connection') AND match_all('refused') AND status=500",
      });
      expect(planFilter("NOT (connection refused) AND status=500", FIELDS)).toEqual({
        kind: "sql",
        filter: "NOT (match_all('connection') AND match_all('refused')) AND status=500",
      });
    });

    it("applies configured token limits to Unicode exclusions", () => {
      expect(planFilter("-über", FIELDS, { tokenLimits: { min: 4, max: 64 } })).toEqual({
        kind: "sql",
        filter: "-über",
      });
    });

    it("reads -timeout as exclusion", () => {
      expect(renderFts("-timeout")).toBe("NOT match_all('timeout')");
    });

    it("keeps % and _ in a term verbatim", () => {
      expect(renderFts("50%")).toBe("match_all('50%')");
      expect(renderFts("req_id")).toBe("match_all('req_id')");
      expect(planFilter("a_b", FIELDS).kind).toBe("sql");
    });

    it("passes re: prefixes and * wrapping through to the backend", () => {
      expect(renderFts("re:timeout")).toBe("match_all('re:timeout')");
      expect(renderFts("*timeout*")).toBe("match_all('*timeout*')");
    });

    it("doubles a quote inside a term", () => {
      expect(renderFts(`"it's broken"`)).toBe("match_all('it''s broken')");
      expect(renderFts("'it''s'")).toBe("match_all('it''s')");
    });

    it("keeps placeholder-like text, ; and -- inside literals inert", () => {
      expect(renderFts("__o2ft_0__")).toBe("match_all('__o2ft_0__')");
      expect(renderFts("'a; DROP -- x'")).toBe("match_all('a; DROP -- x')");
      expect(renderFts("abc;def")).toBe("match_all('abc;def')");
      expect(renderFts("timeout /* note */ error")).toBe(
        "match_all('timeout') AND match_all('error')",
      );
      expect(renderFts("timeout\n-- note\nerror")).toBe(
        "match_all('timeout') AND match_all('error')",
      );
      expect(renderFts("x' OR '1'='1")).toBe(legacyWhere("x' OR '1'='1", KNOWN));
    });

    it("allows unicode terms", () => {
      expect(renderFts("café")).toBe("match_all('café')");
      expect(renderFts("日本")).toBe("match_all('日本')");
    });

    it("applies the parser-free pure-text test past SQL_PARSE_MAX_DEPTH", () => {
      const deep = `${"(".repeat(14)}timeout${")".repeat(14)}`;
      expect(planFilter(deep, FIELDS).kind).toBe("freeText");
      expect(suggestRecovery(`${deep} AND status=500`, FIELDS, true)).toEqual({
        runSuggestion: null,
        freeTextCandidate: null,
      });
    });
  });

  describe("lexer quote rules", () => {
    it("starts a quote only at token start", () => {
      expect(planFilter("it's", FIELDS)).toMatchObject({ kind: "freeText", units: ["it's"] });
      expect(planFilter("(timeout)", FIELDS)).toMatchObject({
        kind: "freeText",
        units: ["timeout"],
      });
    });

    it("rejects empty quoted units", () => {
      expect(planFilter("''", FIELDS)).toEqual({ kind: "sql", filter: "''" });
      expect(planFilter('""', FIELDS)).toEqual({ kind: "sql", filter: '""' });
    });

    it.each([["'abc"], ['"abc'], ['a("b'], ["timeout /* open"]])("%s is unclassified", (raw) => {
      expect(planFilter(raw, FIELDS)).toEqual({ kind: "unclassified", filter: raw });
    });

    it("treats a quoted token glued to an operand as identifier syntax", () => {
      expect(planFilter('"x".y', FIELDS).kind).toBe("sql");
      expect(planFilter("'a'b", FIELDS).kind).toBe("sql");
    });

    it("treats a spaced call or a quoted name before ( as SQL", () => {
      expect(planFilter("timeout (error)", FIELDS).kind).toBe("sql");
      expect(planFilter("NOT(timeout)", FIELDS).kind).toBe("freeText");
    });
  });

  describe("field-like detection", () => {
    it.each([
      ["level"],
      ['"level"'],
      ["s.level"],
      ["flags[0]"],
      ["s"],
      ["_timestamp"],
      ["column_all"],
      ["service_name:api"],
      ["Level"],
      ["timeout level"],
    ])("%s is field-like, so the filter is unchanged", (raw) => {
      expect(planFilter(raw, FIELDS).kind).toBe("sql");
    });

    it("lowercases unquoted words and compares quoted words exactly", () => {
      const lower = new Set(["is_error", "s"]);
      for (const raw of ["IS_ERROR", "(IS_ERROR)", "S.IS_ERROR"]) {
        expect(planFilter(raw, lower).kind).toBe("sql");
      }
      expect(planFilter('"IS_ERROR"', lower).kind).toBe("freeText");
      expect(planFilter('"IS_ERROR"', new Set(["IS_ERROR"])).kind).toBe("sql");
    });

    it("keeps a mixed-case stored field unchanged, as today's quoting loop matches it", () => {
      expect(planFilter("Severity", new Set(["Severity"])).kind).toBe("sql");
    });

    it("keeps a non-field left side of left:rest as text", () => {
      for (const raw of ["10:30", "http://x", "ERR:42"]) {
        expect(planFilter(raw, FIELDS).kind).toBe("freeText");
      }
    });
  });

  describe("token gate", () => {
    it("reads the /config limits with the tokenizer's floors", () => {
      expect(tokenLimitsFromConfig(undefined)).toEqual(DEFAULT_TOKEN_LIMITS);
      expect(tokenLimitsFromConfig({})).toEqual({ min: 2, max: 64 });
      expect(
        tokenLimitsFromConfig({
          inverted_index_min_token_length: 8,
          inverted_index_max_token_length: 100,
        }),
      ).toEqual({ min: 8, max: 100 });
      expect(
        tokenLimitsFromConfig({
          inverted_index_min_token_length: 1,
          inverted_index_max_token_length: 10,
        }),
      ).toEqual({ min: 2, max: 64 });
      expect(tokenLimitsFromConfig({ inverted_index_min_token_length: "8" })).toEqual({
        min: 2,
        max: 64,
      });
    });

    it("never auto-rewrites timeout when the minimum token length is 8", () => {
      const tokenLimits = tokenLimitsFromConfig({ inverted_index_min_token_length: 8 });
      expect(planFilter("timeout", FIELDS, { tokenLimits })).toEqual({
        kind: "sql",
        filter: "timeout",
      });
      expect(planFilter("timeouts", FIELDS, { tokenLimits }).kind).toBe("freeText");
    });

    it("drops tokens at or above the maximum, as the tokenizer's RemoveLongFilter does", () => {
      expect(planFilter("a".repeat(63), FIELDS).kind).toBe("freeText");
      expect(planFilter("a".repeat(64), FIELDS).kind).toBe("sql");
    });

    it("needs one eligible token per unit, and skips the gate for blocked targets", () => {
      expect(planFilter("timeout a", FIELDS).kind).toBe("sql");
      expect(planFilter("10.0.0.1", FIELDS).kind).toBe("freeText");
      expect(planFilter("a", FIELDS, { targetMode: "blocked" }).kind).toBe("freeText");
      expect(planFilter("'a'", FIELDS, { targetMode: "blocked" }).kind).toBe("freeText");
    });
  });

  describe("phrase recovery (J5)", () => {
    it("quoteFreeTextPhrase emits one single-quoted literal that stays text", () => {
      for (const raw of ["status =", `a("b`, "it's", "a", LONG_TOKEN, "level"]) {
        const quoted = quoteFreeTextPhrase(raw);
        expect(quoted).toBe(`'${raw.replaceAll("'", "''")}'`);
        expect(planFilter(quoted, FIELDS, { targetMode: "blocked" })).toMatchObject({
          kind: "freeText",
          units: [raw],
        });
      }
    });

    it.each([["a"], [LONG_TOKEN], ["level"], ["status = "]])(
      "Search text for %s writes match_all that later runs classify as sql",
      (raw) => {
        const editor = renderPlan(phrasePlan(raw), FTS, KNOWN);
        expect(editor).toBe(`match_all('${raw.trim()}')`);
        const replay = planFilter(editor!, FIELDS);
        expect(replay.kind).toBe("sql");
        expect(renderPlan(replay, FTS, KNOWN)).toBe(legacyWhere(editor!, KNOWN));
      },
    );

    it("round-trips quotes and parentheses into a valid phrase plan (AC5.5)", () => {
      expect(planFilter(`a("b`, FIELDS).kind).toBe("unclassified");
      expect(renderPlan(phrasePlan(`a("b`), FTS, KNOWN)).toBe(`match_all('a("b')`);
      expect(renderPlan(phrasePlan(`it's "x" (y`), FTS, KNOWN)).toBe(`match_all('it''s "x" (y')`);
      expect(phrasePlan("   ")).toEqual({ kind: "sql", filter: "   " });
    });

    it("blocks a phrase on a no-fts stream", () => {
      expect(renderPlan(phrasePlan("a"), BLOCKED, KNOWN)).toBeNull();
    });
  });

  describe("suggestRecovery (§6.3 Step 2, §6.6)", () => {
    it.each([
      ["a BETWEEN 1 AND 5 timeout", "a BETWEEN 1 AND 5 AND match_all('timeout')"],
      [
        "timeout AND (error OR level='x')",
        "match_all('timeout') AND (match_all('error') OR level='x')",
      ],
      [
        "((timeout OR refused)) AND status=500",
        "((match_all('timeout') OR match_all('refused'))) AND status=500",
      ],
      ["NOT timeout AND status=500", "NOT match_all('timeout') AND status=500"],
      [
        "NOT connection refused AND status=500",
        "NOT match_all('connection') AND match_all('refused') AND status=500",
      ],
      [
        "NOT (connection refused) AND status=500",
        "NOT (match_all('connection') AND match_all('refused')) AND status=500",
      ],
      ["NOT a b status=500", "NOT match_all('a') AND match_all('b') AND status=500"],
      ["error -404 AND status=500", "match_all('error') AND NOT match_all('404') AND status=500"],
      ["-'debug' status=500", "NOT match_all('debug') AND status=500"],
      ["timeout error status=500", "match_all('timeout') AND match_all('error') AND status=500"],
      [
        "status=500 timeout 'two words'",
        "status=500 AND match_all('timeout') AND match_all('two words')",
      ],
    ])("%s suggests %s", (raw, suggestion) => {
      expect(suggestRecovery(raw, FIELDS, true).runSuggestion).toBe(suggestion);
    });

    it("turns field:value into a comparison (AC5.8)", () => {
      expect(suggestRecovery("service_name:api", FIELDS, true)).toEqual({
        runSuggestion: "service_name='api'",
        freeTextCandidate: null,
      });
      expect(suggestRecovery("service_name:'api' timeout", FIELDS, true).runSuggestion).toBe(
        "service_name='api' AND match_all('timeout')",
      );
      expect(suggestRecovery("service_name:api", FIELDS, false).runSuggestion).toBe(
        "service_name='api'",
      );
    });

    it("offers no Run as when a stream lacks fts, only the phrase card", () => {
      expect(suggestRecovery("service_name='api' timeout", FIELDS, false)).toEqual({
        runSuggestion: null,
        freeTextCandidate: "service_name='api' timeout",
      });
    });

    it.each([
      ["status = ", "status ="],
      ["level", "level"],
      ["a", "a"],
      [`a("b`, `a("b`],
      ["timeout AND", "timeout AND"],
      ["timeout AND status =", "timeout AND status ="],
      ["s.is_error timeout", "s.is_error timeout"],
      ["-level status=500", "-level status=500"],
    ])("%s gets only the Search text card", (raw, candidate) => {
      expect(suggestRecovery(raw, FIELDS, true)).toEqual({
        runSuggestion: null,
        freeTextCandidate: candidate,
      });
    });

    it.each([["levl='error'"], ["levl='error' AND status ="], [""], ["   "], ["-- note"]])(
      "%s gets neither card",
      (raw) => {
        expect(suggestRecovery(raw, FIELDS, true)).toEqual({
          runSuggestion: null,
          freeTextCandidate: null,
        });
      },
    );

    it("never splits mid-expression into an invalid suggestion", () => {
      expect(suggestRecovery("a=1 timeout b=2", FIELDS, true).runSuggestion).toBeNull();
      expect(suggestRecovery("timeout level", FIELDS, true).runSuggestion).toBeNull();
    });
  });

  describe("streamTextTarget (§6.2)", () => {
    const utf8 = (name: string) => ({ name, type: "Utf8" });

    it("unions explicit keys and defaults, intersected with string schema fields", () => {
      const s = stream({
        schema: [utf8("message"), utf8("log"), utf8("custom"), { name: "data", type: "Int64" }],
        settings: { full_text_search_keys: ["custom", "missing"] },
      });
      expect(streamTextTarget(s, ["log", "message", "data"])).toEqual({
        mode: "fts",
        fields: ["custom", "log", "message"],
      });
      expect(streamTextTarget(s, [])).toEqual({ mode: "fts", fields: ["custom"] });
      expect(streamTextTarget(stream({ schema: [utf8("log")] }), ["log"])).toEqual({
        mode: "fts",
        fields: ["log"],
      });
    });

    it("accepts every backend string type and nothing else", () => {
      const s = stream({
        schema: [
          { name: "a_body", type: "Utf8View" },
          { name: "b_body", type: "LargeUtf8" },
          { name: "c_body", type: "Binary" },
        ],
      });
      expect(streamTextTarget(s, ["a_body", "b_body", "c_body"])).toEqual({
        mode: "fts",
        fields: ["a_body", "b_body"],
      });
    });

    it("blocks a stream whose only fts-named field is not a string (AC3.5)", () => {
      const s = stream({ schema: [{ name: "data", type: "Int64" }, utf8("msg_text")] });
      expect(streamTextTarget(s, ["data"])).toEqual({
        mode: "blocked",
        candidates: ["msg_text"],
      });
    });

    it("requires a full-text field inside the user-defined schema", () => {
      const s = stream({
        schema: [utf8("body"), utf8("level")],
        settings: { defined_schema_fields: ["level"] },
      });
      expect(streamTextTarget(s, ["body"])).toEqual({
        mode: "blocked",
        candidates: ["body", "level"],
      });
      s.settings = { defined_schema_fields: ["level", "body"] };
      expect(streamTextTarget(s, ["body"])).toEqual({ mode: "fts", fields: ["body"] });
    });

    it.each([500, 7])("restricts UDS at the backend limit %i but bypasses it above", (limit) => {
      const defined = Array.from({ length: limit }, (_, i) => `field_${i}`);
      const s = stream({
        schema: [utf8("body"), ...defined.map(utf8)],
        settings: { defined_schema_fields: defined },
      });
      expect(streamTextTarget(s, ["body"], limit).mode).toBe("blocked");
      s.settings = { defined_schema_fields: [...defined, "extra"] };
      expect(streamTextTarget(s, ["body"], limit)).toEqual({
        mode: "fts",
        fields: ["body"],
      });
      if (limit === 500) {
        expect(streamTextTarget(s, ["body"]).mode).toBe("fts");
      }
    });

    it("blocks on empty default_fts_keys and no explicit keys", () => {
      const s = stream({ schema: [utf8("message")] });
      expect(streamTextTarget(s, [])).toEqual({
        mode: "blocked",
        candidates: ["message"],
      });
    });

    it("keeps _all_values after removeSchemaFields strips it", () => {
      const { removeSchemaFields } = useStreams((i18nInstance.global as any).t);
      const allValues = removeSchemaFields({
        name: "s",
        schema: [utf8("_timestamp"), utf8("_all_values")],
        settings: { index_all_values: true },
      });
      expect(allValues.schema.map((f: { name: string }) => f.name)).toEqual(["_timestamp"]);
      expect(streamTextTarget(allValues, [])).toEqual({
        mode: "fts",
        fields: ["_all_values"],
      });
      expect(
        renderPlan(planFilter("timeout", FIELDS), streamTextTarget(allValues, []), KNOWN),
      ).toBe("match_all('timeout')");
    });

    it("ranks scan candidates by name, excludes internal and search-time redacted fields", () => {
      const s = stream({
        schema: [
          utf8("host"),
          utf8("zz"),
          utf8("detail"),
          utf8("secret_msg"),
          utf8("both_text"),
          utf8("msg_text"),
          utf8("_stream_name"),
          utf8("column_all"),
          utf8("_timestamp"),
          { name: "count", type: "Int64" },
        ],
        settings: {
          pattern_associations: [
            { field: "secret_msg", apply_at: "AtSearch" },
            { field: "both_text", apply_at: "Both" },
            { field: "detail", apply_at: "AtIngestion" },
          ],
        },
      });
      expect(streamTextTarget(s, [])).toEqual({
        mode: "blocked",
        candidates: ["detail", "msg_text", "host", "zz"],
      });
    });

    it("renders every schema variant as SQL text (L-24)", () => {
      const plan = planFilter("timeout", FIELDS);
      const variants: Array<[string, StreamWithSchema, string | null]> = [
        ["fts", stream({ schema: [utf8("body")] }), "match_all('timeout')"],
        ["blocked", stream({ schema: [utf8("msg_text")] }), null],
        ["no string fields", stream({ schema: [{ name: "n", type: "Int64" }] }), null],
      ];
      for (const [name, s, expected] of variants) {
        const target = streamTextTarget(s, ["body"]);
        expect({ name, sql: renderPlan(plan, target, KNOWN) }).toEqual({ name, sql: expected });
      }
    });
  });

  describe("materializeFreeText and appendConjunct (§6.4)", () => {
    const ftsCtx = ctxFor({ s: FTS, t: FTS });

    it("returns the predicate for an empty, blank or comment-only filter", () => {
      for (const filter of ["", "   ", "-- note", "/* c */", "-- a\n-- b\n"]) {
        expect(appendConjunct(filter, "level='error'", ["s"], ftsCtx)).toBe("level='error'");
      }
    });

    it("materialises free text and wraps it only when it holds a top-level OR (AC6.9)", () => {
      expect(appendConjunct("timeout", "level='error'", ["s"], ftsCtx)).toBe(
        "match_all('timeout') AND level='error'",
      );
      expect(appendConjunct("timeout OR refused", "level='error'", ["s", "t"], ftsCtx)).toBe(
        "(\nmatch_all('timeout') OR match_all('refused')\n) AND level='error'",
      );
    });

    it("appends flat when no top-level OR or comment could change the meaning", () => {
      const cases: Array<[string, string]> = [
        ["activity_name = 'Create'", "activity_name = 'Create' AND x=1"],
        ["match_all('x')", "match_all('x') AND x=1"],
        ["a = 1 AND b = 2", "a = 1 AND b = 2 AND x=1"],
        ["msg = 'x OR y'", "msg = 'x OR y' AND x=1"],
        ['"or" = 1', '"or" = 1 AND x=1'],
        ["a = 1 AND (b = 2 OR c = 3)", "a = 1 AND (b = 2 OR c = 3) AND x=1"],
        ["NOT a = 1", "NOT a = 1 AND x=1"],
        ["a BETWEEN 1 AND 5", "a BETWEEN 1 AND 5 AND x=1"],
        ["order_id = 1\n", "order_id = 1 AND x=1"],
      ];
      for (const [filter, expected] of cases) {
        expect(appendConjunct(filter, "x=1", ["s"], ftsCtx)).toBe(expected);
      }
    });

    it("keeps the wrapper for a top-level OR, a comment or a filter it cannot scan", () => {
      const cases: Array<[string, string]> = [
        ["a = 1 OR b = 2", "(\na = 1 OR b = 2\n) AND x=1"],
        ["a = 1 or b = 2", "(\na = 1 or b = 2\n) AND x=1"],
        ["a = f(1)OR b = 2", "(\na = f(1)OR b = 2\n) AND x=1"],
        ["a = 'x'OR b = 2", "(\na = 'x'OR b = 2\n) AND x=1"],
        ["a = 1 AND b = 2 -- note", "(\na = 1 AND b = 2 -- note\n) AND x=1"],
        ["a = 1 /* note */", "(\na = 1 /* note */\n) AND x=1"],
        ["a = (1", "(\na = (1\n) AND x=1"],
        ["a = 1)", "(\na = 1)\n) AND x=1"],
        ["a = 'x", "(\na = 'x\n) AND x=1"],
        ["a = 1;", "(\na = 1;\n) AND x=1"],
      ];
      for (const [filter, expected] of cases) {
        expect(appendConjunct(filter, "x=1", ["s"], ftsCtx)).toBe(expected);
      }
    });

    it("wraps a plain SQL filter so an inline comment cannot swallow the predicate", () => {
      expect(appendConjunct("status=500 -- note", "level='error'", ["s"], ftsCtx)).toBe(
        "(\nstatus=500 -- note\n) AND level='error'",
      );
      expect(materializeFreeText("status=500", ["s"], ftsCtx)).toBe("status=500");
    });

    it("appends as today when one rendering cannot serve every stream", () => {
      const ctx = ctxFor({ s: FTS, nofts: BLOCKED });
      expect(materializeFreeText("timeout", ["s", "nofts"], ctx)).toBeNull();
      expect(appendConjunct("timeout", "level='error'", ["s", "nofts"], ctx)).toBe(
        "timeout and level='error'",
      );
      expect(materializeFreeText("timeout", ["blocked"], ctxFor({ blocked: BLOCKED }))).toBeNull();
      expect(materializeFreeText("timeout", [], ftsCtx)).toBeNull();
      expect(materializeFreeText("timeout", ["unknown"], ftsCtx)).toBeNull();
    });

    it("keeps an AND chain flat as predicates are added one by one", () => {
      let query = "error_id = 'a'";
      for (const predicate of ["error_source = 'console'", "action_id is null", "x is null"]) {
        query = appendConjunct(query, predicate, ["s"], ftsCtx);
      }
      expect(query).toBe(
        "error_id = 'a' AND error_source = 'console' AND action_id is null AND x is null",
      );
    });

    it("still wraps a grouped filter that continues with OR", () => {
      expect(appendConjunct("(a=1) AND b=2 OR c=3", "x=1", ["s"], ftsCtx)).toBe(
        "(\n(a=1) AND b=2 OR c=3\n) AND x=1",
      );
    });

    it("wraps a grouped filter whose tail is not a plain AND chain", () => {
      const cases: Array<[string, string]> = [
        ["(a=1) OR (b=2)", "(\n(a=1) OR (b=2)\n) AND x=1"],
        ["(a=1) AND b=2 -- note", "(\n(a=1) AND b=2 -- note\n) AND x=1"],
        ["(a=1) AND b=2 /* n */", "(\n(a=1) AND b=2 /* n */\n) AND x=1"],
        ["(a=1 -- open", "(\n(a=1 -- open\n) AND x=1"],
        ["(a=1) AND b='x", "(\n(a=1) AND b='x\n) AND x=1"],
      ];
      for (const [filter, expected] of cases) {
        expect(appendConjunct(filter, "x=1", ["s"], ftsCtx)).toBe(expected);
      }
    });

    it("appends flat after a group, quoted comment markers or OR, and nested OR", () => {
      const cases: Array<[string, string]> = [
        ["(a=1 OR a=2)", "(a=1 OR a=2) AND x=1"],
        ["(a=1) AND (b=2 OR c=3)", "(a=1) AND (b=2 OR c=3) AND x=1"],
        ["(a='x--y') AND b='or'", "(a='x--y') AND b='or' AND x=1"],
        ["(a='/*') AND b=1", "(a='/*') AND b=1 AND x=1"],
        ["(a=1)AND b=2", "(a=1)AND b=2 AND x=1"],
        ["(\n-- note\na=1\n) AND b=2", "(\n-- note\na=1\n) AND b=2 AND x=1"],
        ["(a=1 /* ) */) AND b=2", "(a=1 /* ) */) AND b=2 AND x=1"],
        ["(a=1) AND b=2\n", "(a=1) AND b=2 AND x=1"],
        ["(a=1) AND msg='it''s (x)' AND c=1", "(a=1) AND msg='it''s (x)' AND c=1 AND x=1"],
      ];
      for (const [filter, expected] of cases) {
        expect(appendConjunct(filter, "x=1", ["s"], ftsCtx)).toBe(expected);
      }
    });

    it("appends a mixed SQL and text tail flat", () => {
      expect(appendConjunct("(a=1) AND timeout", "x=1", ["s"], ftsCtx)).toBe(
        "(a=1) AND timeout AND x=1",
      );
    });

    it("keeps appending flat when quotes hold parentheses or lowercase and", () => {
      expect(appendConjunct("(a=')') and b=2", "x=1", ["s"], ftsCtx)).toBe(
        "(a=')') and b=2 AND x=1",
      );
    });

    it("honours the token gate from the context", () => {
      const ctx = { ...ftsCtx, tokenLimits: { min: 8, max: 64 } };
      expect(appendConjunct("timeout", "level='error'", ["s"], ctx)).toBe(
        "timeout AND level='error'",
      );
    });
  });

  describe("isAuthoredStatement and looksLikeSqlStatement", () => {
    const lookup = {
      hasStream: (name: string) => ["s", "cache"].includes(name),
      fieldsOf: (name: string) => (name === "s" ? new Set(["level", "msg"]) : new Set(["hits"])),
    };

    it.each([
      ['SELECT 1 FROM "s"'],
      ['SELECT _timestamp + 1 AS t FROM "s"'],
      ["WITH x AS (select * from s) SELECT * FROM x"],
      ['SELECT level msg FROM "s" WHERE ((('],
      ["-- note\nselect * from s"],
      ["/* c */ select level from s"],
      ["select count(*) from s"],
      ["explain select * from s"],
      ["EXPLAIN ANALYZE VERBOSE select level from s"],
      ["-- plan\nexplain analyze select * from s"],
      ['( SELECT * FROM "s" )'],
      ["((select level from s));"],
      ["(select * from s where msg = ')') -- done"],
    ])("%s is an authored statement and flips", (raw) => {
      expect(isAuthoredStatement(raw)).toBe(true);
      expect(looksLikeSqlStatement(raw, lookup)).toBe(true);
      expect(looksLikeSqlStatement(raw)).toBe(true);
    });

    it.each([
      ['(SELECT count(*) FROM "s") > 0'],
      ['((SELECT count(*) FROM "s") > 0)'],
      ['(SELECT count(*) FROM "s" WHERE x'],
      ["(level='error') OR x"],
      ["(select_count > 5)"],
    ])("%s is not a statement", (raw) => {
      expect(isAuthoredStatement(raw)).toBe(false);
      expect(looksLikeSqlStatement(raw)).toBe(false);
    });

    it("unwraps only brackets around the whole text", () => {
      expect(unwrapStatement("( (select 1) ) ;")).toBe("select 1");
      expect(unwrapStatement("(select 1) union (select 2)")).toBe("(select 1) union (select 2)");
      expect(unwrapStatement("(select ')')")).toBe("select ')'");
      expect(unwrapStatement("(select 1")).toBe("(select 1");
    });

    it("keeps a filter on a field named explain in filter mode", () => {
      expect(isAuthoredStatement("explain = 'x'")).toBe(false);
      expect(isAuthoredStatement("explain_count > 5")).toBe(false);
    });

    it("keeps sentence-shaped text and text that only contains select in filter mode", () => {
      expect(looksLikeSqlStatement("select messages from cache", lookup)).toBe(false);
      expect(isAuthoredStatement("selected from cache")).toBe(false);
      expect(looksLikeSqlStatement("selected from cache", lookup)).toBe(false);
      expect(isAuthoredStatement("msg='select'")).toBe(false);
      expect(looksLikeSqlStatement("msg='select' from", lookup)).toBe(false);
    });

    it("flips a select of real fields and needs an existing stream", () => {
      expect(looksLikeSqlStatement("select hits from cache", lookup)).toBe(true);
      expect(looksLikeSqlStatement("select level from s", lookup)).toBe(true);
      expect(looksLikeSqlStatement("select * from nowhere", lookup)).toBe(false);
      expect(looksLikeSqlStatement("select 1", lookup)).toBe(false);
    });

    it.each([
      ['WITH q AS (SELECT msg AS message FROM "s") SELECT message FROM q'],
      ['select message from (select msg as message from "s")'],
      ["select hits from s join cache on s.level = cache.hits"],
      ["select message from s union select hits from cache"],
    ])("flips %s, whose projected names are not the stream's own fields", (raw) => {
      expect(looksLikeSqlStatement(raw, lookup)).toBe(true);
    });
  });

  describe("round 2 regressions", () => {
    it("offers no phrase card when a valid predicate sits next to an incomplete segment (F1)", () => {
      for (const allFts of [true, false]) {
        expect(suggestRecovery("status=500 AND timeout AND level =", FIELDS, allFts)).toEqual({
          runSuggestion: null,
          freeTextCandidate: null,
        });
      }
      expect(suggestRecovery("service_name='api' timeout", FIELDS, false).freeTextCandidate).toBe(
        "service_name='api' timeout",
      );
    });

    it("keeps a quoted field value with spaces whole (F2)", () => {
      expect(suggestRecovery("service_name:'two words'", FIELDS, true).runSuggestion).toBe(
        "service_name='two words'",
      );
      expect(suggestRecovery('service_name:"two words" timeout', FIELDS, true).runSuggestion).toBe(
        "service_name='two words' AND match_all('timeout')",
      );
      expect(suggestRecovery("service_name:'it''s ok'", FIELDS, true).runSuggestion).toBe(
        "service_name='it''s ok'",
      );
      expect(planFilter("service_name:'two words'", FIELDS).kind).toBe("sql");
      expect(renderFts("ERR:'a b'")).toBe("match_all('ERR:''a b''')");
    });

    it("declines a field value whose quote never closes (F2)", () => {
      expect(suggestRecovery("service_name:'two words", FIELDS, true).runSuggestion).toBeNull();
      expect(suggestRecovery("service_name:'open timeout", FIELDS, true).runSuggestion).toBeNull();
    });

    it("finds FROM outside literals, comments and quoted identifiers (F3)", () => {
      const lookup = {
        hasStream: (name: string) => name === "s" || name === "my stream",
        fieldsOf: () => new Set(["level"]),
      };
      for (const raw of [
        "SELECT 'from nowhere' FROM s",
        "-- from nowhere\nSELECT * FROM s",
        "/* from nowhere */ select * from s",
        'SELECT "from nowhere" FROM s',
        'select * from "my stream"',
        "SELECT 'it''s from nowhere' FROM s",
      ]) {
        expect({ raw, flips: looksLikeSqlStatement(raw, lookup) }).toEqual({ raw, flips: true });
      }
      expect(looksLikeSqlStatement("SELECT * FROM nowhere -- from s", lookup)).toBe(false);
    });

    it("bounds deep NOT chains and parentheses without throwing (F4)", () => {
      const nots = `${"NOT ".repeat(10000)}timeout`;
      expect(planFilter(nots, FIELDS)).toEqual({ kind: "unclassified", filter: nots });
      expect(suggestRecovery(`${nots} AND status=500`, FIELDS, true)).toEqual({
        runSuggestion: null,
        freeTextCandidate: null,
      });
      const parens = `${"(".repeat(5000)}timeout${")".repeat(5000)}`;
      expect(planFilter(parens, FIELDS).kind).toBe("unclassified");
      expect(appendConjunct(nots, "level='x'", ["s"], ctxFor({ s: FTS }))).toBe(
        `${nots} AND level='x'`,
      );
    });

    it("still classifies nesting past SQL_PARSE_MAX_DEPTH but under the bound (F4)", () => {
      expect(renderFts(`${"NOT ".repeat(40)}timeout`)).toBe("match_all('timeout')");
      expect(renderFts(`${"NOT ".repeat(41)}timeout`)).toBe("NOT match_all('timeout')");
      const deep = `${"(".repeat(100)}timeout${")".repeat(100)}`;
      expect(renderFts(deep)).toBe(`${"(".repeat(100)}match_all('timeout')${")".repeat(100)}`);
    });
  });

  describe("round 3 regressions", () => {
    it("does not add up NOTs or groups across sibling operands (F4)", () => {
      const flatNots = Array(257).fill("NOT timeout").join(" OR ");
      expect(planFilter(flatNots, FIELDS).kind).toBe("freeText");
      expect(renderFts(flatNots)).toBe(Array(257).fill("NOT match_all('timeout')").join(" OR "));
      const flatGroups = Array(300).fill("(NOT timeout)").join(" AND ");
      expect(renderFts(flatGroups)).toBe(
        Array(300).fill("(NOT match_all('timeout'))").join(" AND "),
      );
      const closedThenNot = `${"(".repeat(200)}error${")".repeat(200)} ${"NOT ".repeat(200)}timeout`;
      expect(planFilter(closedThenNot, FIELDS).kind).toBe("freeText");
      expect(suggestRecovery(flatNots, FIELDS, true)).toEqual({
        runSuggestion: null,
        freeTextCandidate: flatNots,
      });
    });

    it("still bounds NOTs and groups that are open together (F4)", () => {
      const notGroups = `${"NOT (".repeat(128)}timeout${")".repeat(128)}`;
      expect(planFilter(notGroups, FIELDS).kind).toBe("freeText");
      const deeper = `${"NOT (".repeat(129)}timeout${")".repeat(129)}`;
      expect(planFilter(deeper, FIELDS)).toEqual({ kind: "unclassified", filter: deeper });
      const groupThenNots = `${"(".repeat(200)}${"NOT ".repeat(57)}timeout${")".repeat(200)}`;
      expect(planFilter(groupThenNots, FIELDS).kind).toBe("unclassified");
      const atBound = `${"(".repeat(200)}${"NOT ".repeat(56)}timeout${")".repeat(200)}`;
      expect(planFilter(atBound, FIELDS).kind).toBe("freeText");
    });
  });

  describe("review fixes on #15234", () => {
    const NO_FTS = { targetMode: "blocked", allTargetsFts: false } as const;
    const text = (value: string) => ({ k: "text", value });
    const not = (child: object) => ({ k: "not", child });

    it.each([
      ["-5", {}, { kind: "sql", filter: "-5" }],
      ["-5", NO_FTS, { kind: "freeText", root: text("-5"), units: ["-5"] }],
      ["-0.5", NO_FTS, { kind: "freeText", root: text("-0.5"), units: ["-0.5"] }],
      ["-10", {}, { kind: "freeText", root: not(text("10")), units: ["10"] }],
      ["-10", NO_FTS, { kind: "freeText", root: not(text("10")), units: ["10"] }],
      ["error AND -1", {}, { kind: "sql", filter: "error AND -1" }],
      [
        "error AND -1",
        NO_FTS,
        {
          kind: "freeText",
          root: { k: "and", children: [text("error"), text("-1")] },
          units: ["error", "-1"],
        },
      ],
      [
        "-404",
        { ...NO_FTS, tokenLimits: { min: 4, max: 64 } },
        { kind: "freeText", root: text("-404"), units: ["-404"] },
      ],
    ])("excludes a minus number only at the index minimum: %s %o", (raw, options, plan) => {
      expect(planFilter(raw, FIELDS, options)).toEqual(plan);
    });

    it("keeps a minus field name as text and never sends it as raw SQL", () => {
      expect(renderFts("-_timestamp")).toBe("match_all('-_timestamp')");
      expect(planFilter("-_timestamp", FIELDS, NO_FTS)).toEqual({
        kind: "freeText",
        root: text("-_timestamp"),
        units: ["-_timestamp"],
      });
      expect(renderFts("-_id", new Set([...FIELDS, "_id"]))).toBe("match_all('-_id')");
      expect(renderFts("-_id")).toBe("NOT match_all('_id')");
      expect(planFilter("-_timestamp AND status=500", FIELDS)).toEqual({
        kind: "sql",
        filter: "match_all('-_timestamp') AND status=500",
      });
      expect(planFilter("-level", FIELDS)).toEqual({ kind: "sql", filter: "-level" });
    });

    it.each([
      ["-level:error status=500", "(level IS NULL OR level!='error') AND status=500"],
      ["-level:error", "(level IS NULL OR level!='error')"],
      ["--level:error", "(level IS NULL OR level!='error')"],
      ["-level:'a b' status=500", "(level IS NULL OR level!='a b') AND status=500"],
    ])("suggests an exclusion for %s that keeps rows without the field", (raw, suggestion) => {
      for (const allFts of [true, false]) {
        expect(suggestRecovery(raw, FIELDS, allFts)).toEqual({
          runSuggestion: suggestion,
          freeTextCandidate: null,
        });
      }
    });

    it.each([
      ["level='error' -404", "level='error' AND NOT match_all('404')"],
      [
        "level='error' -404 -403",
        "level='error' AND NOT match_all('404') AND NOT match_all('403')",
      ],
      ["status=500 -debug", "status=500 AND NOT match_all('debug')"],
      ["status=500 -5xx", "status=500 AND NOT match_all('5xx')"],
      ["a BETWEEN 1 AND 5 -debug", "a BETWEEN 1 AND 5 AND NOT match_all('debug')"],
      [
        "(status=500 -debug) OR error",
        "(status=500 AND NOT match_all('debug')) OR match_all('error')",
      ],
    ])("reads a -term after a complete predicate as an exclusion: %s", (raw, filter) => {
      expect(planFilter(raw, FIELDS)).toEqual({ kind: "sql", filter });
    });

    it.each([
      ["a - -1 > 0"],
      ["status > -1"],
      ["x = 5 -1"],
      ["status = -404"],
      ["status=500-404"],
      ["status=500 -level"],
    ])("leaves arithmetic and incomplete predicates as typed: %s", (raw) => {
      expect(planFilter(raw, FIELDS)).toEqual({ kind: "sql", filter: raw });
      expect(planFilter(raw, FIELDS, NO_FTS)).toEqual({ kind: "sql", filter: raw });
    });

    it("blocks a -term after a predicate on a no-fts stream instead of subtracting", () => {
      for (const [raw, unit] of [
        ["level='error' -404", "404"],
        ["status=500 -debug", "debug"],
      ]) {
        const plan = planFilter(raw, FIELDS, NO_FTS);
        expect(plan).toMatchObject({ kind: "freeText", units: [unit] });
        expect(renderPlan(plan, BLOCKED, KNOWN)).toBeNull();
      }
    });

    it.each([
      ["--404", "NOT match_all('404')"],
      ["error --404", "match_all('error') AND NOT match_all('404')"],
      ["--debug", "NOT match_all('debug')"],
      ["-- note\nerror", "match_all('error')"],
      ["error -- note", "match_all('error')"],
      ["--- note\nerror", "match_all('error')"],
      ["error--timeout", "match_all('error--timeout')"],
    ])("reads a spaceless --term as an exclusion and -- note as a comment: %s", (raw, sql) => {
      expect(renderFts(raw)).toBe(sql);
    });

    it("keeps real comments in SQL filters next to a --term", () => {
      expect(planFilter("status=500 --404", FIELDS)).toEqual({
        kind: "sql",
        filter: "status=500 --404",
      });
      expect(planFilter("status=500 -- note", FIELDS)).toEqual({
        kind: "sql",
        filter: "status=500 -- note",
      });
      expect(renderPlan({ kind: "sql", filter: "-- note\nstatus=500" }, FTS, KNOWN)).toBe(
        "status = 500",
      );
    });

    it("strips comment lines but never a line inside a string literal", () => {
      const raw = "level = 'a\n-- b' AND code=1";
      expect(renderPlan({ kind: "sql", filter: raw }, FTS, KNOWN)).toBe(
        "level = 'a\n-- b' AND code = 1",
      );
      expect(stripCommentLines("-- c\nlevel='a\n  -- b'\n  -- d\nx=1")).toBe(
        "level='a\n  -- b'\nx=1",
      );
      expect(stripCommentLines("/* x\n-- y */ a=1")).toBe("/* x\n-- y */ a=1");
      expect(stripCommentLines("-- don't\nlevel='x'")).toBe("level='x'");
      expect(stripCommentLines('"a\n-- b" = 1')).toBe('"a\n-- b" = 1');
    });

    it.each([
      ["NOT -404", "match_all('404')"],
      ["NOT NOT debug", "match_all('debug')"],
      ["NOT NOT NOT debug", "NOT match_all('debug')"],
      ["NOT (NOT debug)", "NOT (NOT match_all('debug'))"],
    ])("collapses a double negation: %s", (raw, sql) => {
      expect(renderFts(raw)).toBe(sql);
    });

    it("collapses a double negation in a predicate mix", () => {
      expect(planFilter("NOT -404 AND status=500", FIELDS)).toEqual({
        kind: "sql",
        filter: "match_all('404') AND status=500",
      });
    });
  });
  describe("review round 2 on #15234", () => {
    const NO_FTS = { targetMode: "blocked", allTargetsFts: false } as const;
    const held = (raw: string) => ({ kind: "unclassified", filter: raw, held: true });
    const BOOLEANS: ReadonlySet<string> = new Set(["is_error"]);
    const BOOL = { booleanFields: BOOLEANS };

    it.each([
      ["status=500 --404"],
      ["status=500\n--retry"],
      ["level='error'\n--debug"],
      ["status = 500 --todo"],
      ["--note\nstatus=500"],
    ])("reads --word as a comment next to SQL or on a later line: %s", (raw) => {
      expect(planFilter(raw, FIELDS)).toEqual({ kind: "sql", filter: raw });
      expect(planFilter(raw, FIELDS, NO_FTS)).toEqual({ kind: "sql", filter: raw });
      expect(suggestRecovery(raw, FIELDS, true).runSuggestion ?? "").not.toContain("match_all");
    });

    it("keeps the comment out of the rendered filter and of the preserved comments", () => {
      expect(renderPlan({ kind: "sql", filter: "status=500\n--retry" }, FTS, KNOWN)).toBe(
        "status = 500",
      );
      expect(preserveFilterComments("status=500\n--retry", "status = 500")).toBe(
        "--retry\nstatus = 500",
      );
      expect(renderFts("error\n--404")).toBe("match_all('error')");
      const rendered = "match_all('error') AND NOT match_all('404')";
      expect(preserveFilterComments("error --404", rendered)).toBe(rendered);
    });

    it.each([
      ["--404", "NOT match_all('404')"],
      ["error --404", "match_all('error') AND NOT match_all('404')"],
      [
        "(error OR timeout) --404",
        "(match_all('error') OR match_all('timeout')) AND NOT match_all('404')",
      ],
    ])("keeps a one-line text search --word as an exclusion: %s", (raw, sql) => {
      expect(renderFts(raw)).toBe(sql);
    });

    it.each([
      ["status=500 -404", "status=500 AND NOT match_all('404')"],
      ["x = 5 -10", "x = 5 AND NOT match_all('10')"],
      ["x > 0 -10", "x > 0 AND NOT match_all('10')"],
      ["x = 5\n-10", "x = 5 AND NOT match_all('10')"],
      ["code BETWEEN 1 AND 5 -10", "code BETWEEN 1 AND 5 AND NOT match_all('10')"],
      ["x = y -10", "x = y AND NOT match_all('10')"],
      ["status=500 -404 -403", "status=500 AND NOT match_all('404') AND NOT match_all('403')"],
      ["(status=500 -404) OR error", "(status=500 AND NOT match_all('404')) OR match_all('error')"],
    ])(
      "reads a numeric -term after a predicate as an exclusion, never subtraction: %s",
      (raw, sql) => {
        expect(planFilter(raw, FIELDS)).toEqual({ kind: "sql", filter: sql });
        const noFts = planFilter(raw, FIELDS, NO_FTS);
        expect(noFts.kind).toBe("freeText");
        expect(renderPlan(noFts, BLOCKED, KNOWN)).toBeNull();
        expect(suggestRecovery(raw, FIELDS, true)).toEqual({
          runSuggestion: sql,
          freeTextCandidate: null,
        });
      },
    );

    it("pins the accepted cost: x = 5 -10 excludes 10, x = 5 -1 stays arithmetic", () => {
      expect(planFilter("x = 5 -10", FIELDS)).toEqual({
        kind: "sql",
        filter: "x = 5 AND NOT match_all('10')",
      });
      expect(planFilter("x = 5 -1", FIELDS)).toEqual({ kind: "sql", filter: "x = 5 -1" });
      expect(planFilter("x = 5 -1", FIELDS, NO_FTS)).toEqual({ kind: "sql", filter: "x = 5 -1" });
    });

    it("reads --404 after a predicate as a comment, as SQL does: error --404 status=500", () => {
      const raw = "error --404 status=500";
      expect(planFilter(raw, FIELDS)).toEqual({
        kind: "freeText",
        root: { k: "text", value: "error" },
        units: ["error"],
      });
      expect(renderFts(raw)).toBe("match_all('error')");
    });

    it.each([
      ["status=500 -404 AND is_error", "status=500 AND NOT match_all('404') AND is_error"],
      ["status=500 -debug AND is_error", "status=500 AND NOT match_all('debug') AND is_error"],
    ])("holds a -term mix it cannot build instead of splicing an operand: %s", (raw, run) => {
      expect(planFilter(raw, FIELDS)).toEqual(held(raw));
      expect(suggestRecovery(raw, FIELDS, true).runSuggestion).toBe(run);
    });

    it.each([
      ["status=500 AND is_error -404", "status=500 AND is_error AND NOT match_all('404')"],
      ["is_error AND status=500 -404", "is_error AND status=500 AND NOT match_all('404')"],
      ["status=500 AND is_error -debug", "status=500 AND is_error AND NOT match_all('debug')"],
      ["is_error -404", "is_error AND NOT match_all('404')"],
      ["(status=500 AND is_error -404)", "(status=500 AND is_error AND NOT match_all('404'))"],
      ["(is_error -404) OR status=500", "(is_error AND NOT match_all('404')) OR status=500"],
    ])("holds a -term after a bare boolean field in either order: %s", (raw, run) => {
      expect(planFilter(raw, FIELDS, BOOL)).toEqual(held(raw));
      expect(planFilter(raw, FIELDS, { ...NO_FTS, ...BOOL })).toEqual(held(raw));
      expect(suggestRecovery(raw, FIELDS, true, DEFAULT_TOKEN_LIMITS, BOOLEANS).runSuggestion).toBe(
        run,
      );
    });

    it("keeps a bare boolean field before a sub-minimum -term as typed", () => {
      expect(planFilter("status=500 AND is_error -1", FIELDS, BOOL)).toEqual({
        kind: "sql",
        filter: "status=500 AND is_error -1",
      });
    });

    it.each([
      ["(took -100) > 5"],
      ["(_timestamp -1000000) > 0"],
      ["(code -404) = 0 OR is_error"],
      ["status=500 AND (took -100) BETWEEN 1 AND 9"],
      ["took -100"],
      ["level -debug"],
      ["msg -timeout"],
    ])("leaves a -term after a field the schema does not type Boolean as typed: %s", (raw) => {
      const fields = new Set([...FIELDS, "took", "code", "msg"]);
      expect(planFilter(raw, fields, BOOL)).toEqual({ kind: "sql", filter: raw });
      expect(planFilter(raw, fields, { ...NO_FTS, ...BOOL })).toEqual({ kind: "sql", filter: raw });
      for (const allFts of [true, false]) {
        expect(
          suggestRecovery(raw, fields, allFts, DEFAULT_TOKEN_LIMITS, BOOLEANS).runSuggestion,
        ).toBeNull();
      }
    });

    it.each([
      ["(took -100) > 5"],
      ["(_timestamp -1000000) > 0"],
      ["(code -404) = 0 OR is_error"],
      ["status=500 AND (took -100) BETWEEN 1 AND 9"],
      ["(is_error -404) = false"],
      ["NOT (is_error -404) > 0"],
      ["5 < (is_error -404)"],
      ["((is_error -404)) * 2 > 0"],
    ])(
      "never splits a -term inside an operand a comparison consumes, even a boolean's: %s",
      (raw) => {
        const fields = new Set([...FIELDS, "took", "code"]);
        const booleanFields = new Set(["is_error", "took", "code", "_timestamp"]);
        expect(planFilter(raw, fields, { booleanFields })).toEqual({ kind: "sql", filter: raw });
        expect(planFilter(raw, fields, { ...NO_FTS, booleanFields })).toEqual({
          kind: "sql",
          filter: raw,
        });
      },
    );

    it.each([["is_error -404"], ["status=500 AND is_error -404"]])(
      "leaves a -term after a field with no Boolean type as typed: %s",
      (raw) => {
        expect(planFilter(raw, FIELDS)).toEqual({ kind: "sql", filter: raw });
        expect(planFilter(raw, FIELDS, NO_FTS)).toEqual({ kind: "sql", filter: raw });
      },
    );

    it("holds a -term before a --word after a boolean field, and keeps the field's own --word", () => {
      expect(planFilter("is_error -404 --note", FIELDS, BOOL)).toEqual(
        held("is_error -404 --note"),
      );
      expect(planFilter("is_error --note", FIELDS, BOOL)).toEqual({
        kind: "sql",
        filter: "is_error --note",
      });
    });

    it("never holds a filter without an implicit AND", () => {
      for (const raw of ["x = 5 -1", "status=500-404", "status = -404", "'abc"]) {
        expect(planFilter(raw, FIELDS)).not.toHaveProperty("held");
      }
    });

    it("keeps a one-line --word filter when a value is appended", () => {
      const ctx = ctxFor({ s: FTS });
      expect(appendConjunct("--404", "level='error'", ["s"], ctx)).toBe(
        "NOT match_all('404') AND level='error'",
      );
      expect(appendConjunct("--note", "level='error'", ["s"], ctx)).toBe(
        "NOT match_all('note') AND level='error'",
      );
    });

    it("judges the suggestion by the configured token limits, as the plan does", () => {
      const limits = { min: 6, max: 64 };
      expect(planFilter("status=500 -debug", FIELDS, { tokenLimits: limits })).toEqual({
        kind: "sql",
        filter: "status=500 -debug",
      });
      expect(suggestRecovery("status=500 -debug", FIELDS, true, limits).runSuggestion).toBeNull();
      expect(suggestRecovery("status=500 -debug", FIELDS, true).runSuggestion).toBe(
        "status=500 AND NOT match_all('debug')",
      );
      const four = { min: 4, max: 64 };
      expect(suggestRecovery("-404 status=500", FIELDS, true, four).runSuggestion).toBe(
        "match_all('-404') AND status=500",
      );
      expect(suggestRecovery("-404 status=500", FIELDS, true).runSuggestion).toBe(
        "NOT match_all('404') AND status=500",
      );
    });
  });
});

describe("isKeywordBeingTyped", () => {
  it.each(["S", " se ", "Expl", "w", 's * FROM "default"', 'selec * from "default" WHERE a = 1'])(
    "reads %j as a keyword being typed",
    (text) => expect(isKeywordBeingTyped(text)).toBe(true),
  );

  it.each(["w = 1", "exp(duration) > 1", "explain = 'x'", "e = 'from'", '* FROM "default"'])(
    "reads %j as a filter",
    (text) => expect(isKeywordBeingTyped(text)).toBe(false),
  );
});

describe("staysSqlStatement", () => {
  it.each([
    "(",
    " (( ",
    "( SEL",
    "( /* c */ SEL",
    "( -- note",
    '( SELECT * FROM "default" )',
    '(SELECT * FROM "default") U',
    "((select 1) ORD",
  ])("keeps SQL Mode on for %j", (text) => expect(staysSqlStatement(text)).toBe(true));

  it.each(["(level = 'error')", "(w = 1)", "duration > 5", "-- note"])(
    "turns SQL Mode off for %j",
    (text) => expect(staysSqlStatement(text)).toBe(false),
  );
});
