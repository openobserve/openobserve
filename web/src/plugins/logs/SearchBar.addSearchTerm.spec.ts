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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import SearchBar from "@/plugins/logs/SearchBar.vue";
import { Parser } from "@openobserve/node-sql-parser/build/datafusionsql";
import { addLogsCellFilter } from "@/components/common/fieldPanel/logs/logsValueFilters";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";

/**
 * Drives the real `addSearchTerm` watcher in SearchBar.vue — the code path that
 * runs when a user clicks a field value in the index list to add it as a filter.
 *
 * These tests mount the component rather than re-implementing the watcher, so a
 * regression in the production code actually fails the suite.
 */
describe("SearchBar — adding a filter term to the query", () => {
  let wrapper: VueWrapper<any>;

  const mountSearchBar = () =>
    mount(SearchBar, {
      global: {
        provide: { store },
        plugins: [i18n, router],
        stubs: { QueryEditor: true },
      },
    });

  /**
   * Sets the filter the index list would hand over and lets the watcher run.
   * Returns the query the user ends up with in the editor.
   */
  const addFilterTerm = async (filter: string) => {
    wrapper.vm.searchObj.data.stream.addToFilter = filter;
    await nextTick();
    return wrapper.vm.searchObj.data.query;
  };

  beforeEach(() => {
    wrapper = mountSearchBar();

    // searchObj is a module-level singleton in useLogs — reset what these tests touch.
    wrapper.vm.searchObj.meta.sqlMode = false;
    wrapper.vm.searchObj.data.query = "";
    wrapper.vm.searchObj.data.editorValue = "";
    wrapper.vm.searchObj.data.stream.addToFilter = "";
    wrapper.vm.searchObj.data.stream.addToFilterMode = "replace";
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  it("appends the filter after a match_all term that contains a pipe", async () => {
    wrapper.vm.searchObj.data.query = "match_all('text | error')";

    const query = await addFilterTerm("kubernetes_namespace_name='ziox'");

    expect(query).toBe("match_all('text | error') and kubernetes_namespace_name='ziox'");
  });

  it("leaves a match_all term with several pipes intact", async () => {
    wrapper.vm.searchObj.data.query = "match_all('a | b | c')";

    const query = await addFilterTerm("code=200");

    expect(query).toBe("match_all('a | b | c') and code=200");
  });

  it("appends the filter after a match_all term with no pipe", async () => {
    wrapper.vm.searchObj.data.query = "match_all('error')";

    const query = await addFilterTerm("code=200");

    expect(query).toBe("match_all('error') and code=200");
  });

  it("uses the filter as the whole query when the query is empty", async () => {
    const query = await addFilterTerm("code=200");

    expect(query).toBe("code=200");
  });

  it("mirrors the resulting query into the editor value", async () => {
    wrapper.vm.searchObj.data.query = "match_all('text | error')";

    await addFilterTerm("code=200");

    expect(wrapper.vm.searchObj.data.editorValue).toBe("match_all('text | error') and code=200");
  });

  it("clears addToFilter once the term has been applied", async () => {
    wrapper.vm.searchObj.data.query = "match_all('text | error')";

    await addFilterTerm("code=200");

    expect(wrapper.vm.searchObj.data.stream.addToFilter).toBe("");
  });

  describe("the text null", () => {
    it.each(["code='null'", "code!='null'", "code = 'null'"])(
      "keeps %s a quoted text value",
      async (filter) => {
        expect(await addFilterTerm(filter)).toBe(filter);
      },
    );

    it("applies an is null term as written", async () => {
      wrapper.vm.searchObj.data.query = "level='error'";
      expect(await addFilterTerm("code is null")).toBe("level='error' and code is null");
    });

    it("keeps 'null' a quoted value in SQL mode", async () => {
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.data.query = `SELECT * FROM "logs"`;
      expect(await addFilterTerm("code='null'")).toBe(`SELECT * FROM "logs" where code='null'`);
    });
  });

  describe("two streams joined in SQL mode", () => {
    const base = `SELECT * FROM "a" JOIN "b" ON "a".k = "b".k WHERE "a".x = 1`;

    beforeEach(() => {
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.data.stream.selectedStream = ["a", "b"];
    });

    afterEach(() => {
      wrapper.vm.searchObj.data.stream.selectedStream = [];
    });

    it.each([
      ["k = 'v'", `"a".k = 'v'`],
      ["(k is null OR k = '')", `("a".k is null OR "a".k = '')`],
      ["(k = 'x' OR k = 'y')", `("a".k = 'x' OR "a".k = 'y')`],
    ])("qualifies every condition of %s with the first stream", async (filter, qualified) => {
      wrapper.vm.searchObj.data.query = base;
      expect(await addFilterTerm(filter)).toBe(`${base} AND ${qualified}`);
    });

    it("qualifies a field of the second stream with that stream", async () => {
      const { data } = wrapper.vm.searchObj;
      data.stream.selectedStreamFields = [
        { name: "k", streams: ["a", "b"] },
        { name: "only_b", streams: ["b"] },
      ];
      data.query = base;
      expect(await addFilterTerm("only_b = 'v'")).toBe(`${base} AND "b".only_b = 'v'`);
      data.stream.selectedStreamFields = [];
    });
  });

  describe("a field whose name ends another field's name", () => {
    const base = `SELECT * FROM "qa" WHERE db_operation_name = 'SELECT'`;

    beforeEach(() => {
      wrapper.vm.searchObj.meta.sqlMode = true;
    });

    it("adds an include and an exclude in SQL mode without touching the longer field", async () => {
      wrapper.vm.searchObj.data.query = base;
      expect(await addFilterTerm("operation_name = 'GET /'")).toBe(
        `${base} AND operation_name = 'GET /'`,
      );

      wrapper.vm.searchObj.data.query = base;
      expect(await addFilterTerm("operation_name != 'GET /'")).toBe(
        `${base} AND operation_name != 'GET /'`,
      );
    });

    it("adds a multi-value group in SQL mode without touching the longer field's group", async () => {
      const group = "(db_operation_name = 'SELECT' OR db_operation_name = 'INSERT')";
      const added = "(operation_name = 'GET /' OR operation_name = 'POST /')";
      wrapper.vm.searchObj.data.query = `SELECT * FROM "qa" WHERE ${group}`;

      expect(await addFilterTerm(added)).toBe(`SELECT * FROM "qa" WHERE ${group} AND ${added}`);
    });

    it("still replaces the exact field's condition, plain or stream-qualified", async () => {
      wrapper.vm.searchObj.data.query = `${base} AND operation_name = 'POST /'`;
      expect(await addFilterTerm("operation_name = 'GET /'")).toBe(
        `${base} AND operation_name = 'GET /'`,
      );

      wrapper.vm.searchObj.data.query = `${base} AND "qa".operation_name = 'POST /'`;
      expect(await addFilterTerm(`"qa".operation_name = 'GET /'`)).toBe(
        `${base} AND "qa".operation_name = 'GET /'`,
      );
    });

    it("still replaces a quoted exact field and leaves a quoted longer field alone", async () => {
      wrapper.vm.searchObj.data.query = `${base} AND "db_operation_name" != 'INSERT' AND "operation_name" = 'POST /' AND operation_name = 'PUT /'`;

      expect(await addFilterTerm("operation_name = 'GET /'")).toBe(
        `${base} AND "db_operation_name" != 'INSERT' AND operation_name = 'GET /' AND operation_name = 'GET /'`,
      );
    });

    it("keeps the longer field in non-SQL mode", async () => {
      wrapper.vm.searchObj.meta.sqlMode = false;
      wrapper.vm.searchObj.data.query = "db_operation_name = 'SELECT'";

      expect(await addFilterTerm("operation_name = 'GET /'")).toBe(
        "db_operation_name = 'SELECT' and operation_name = 'GET /'",
      );
    });
  });

  describe("SQL mode outer WHERE handling", () => {
    beforeEach(() => {
      wrapper.vm.searchObj.meta.sqlMode = true;
    });

    const run = async (query: string, filter: string) => {
      wrapper.vm.searchObj.data.query = query;
      return addFilterTerm(filter);
    };

    it("keeps UNION ALL on its own line after a branch ending in a line comment", async () => {
      const query = [
        "SELECT id FROM t WHERE a = 1 -- first branch",
        "UNION ALL",
        "SELECT id FROM t WHERE b = 2",
      ].join("\n");

      expect(await run(query, "c = 2")).toBe(
        [
          "SELECT id FROM t WHERE a = 1 AND c = 2 -- first branch",
          " UNION ALL ",
          "SELECT id FROM t WHERE b = 2 AND c = 2",
        ].join("\n"),
      );
    });

    it("does not replace a field that only occurs in a subquery", async () => {
      const query =
        "SELECT id FROM t\nWHERE level = 'error'\n   OR id IN (SELECT id FROM t WHERE svc_name = 'beta')";

      expect(await run(query, "svc_name = 'alpha'")).toBe(
        "SELECT id FROM t\nWHERE (level = 'error'\n   OR id IN (SELECT id FROM t WHERE svc_name = 'beta')) AND svc_name = 'alpha'",
      );
    });

    it("replaces only the outer condition when the field is also in a subquery", async () => {
      const query =
        "SELECT id FROM t WHERE svc_name = 'x' AND id IN (SELECT id FROM t WHERE svc_name = 'beta')";

      expect(await run(query, "svc_name = 'alpha'")).toBe(
        "SELECT id FROM t WHERE svc_name = 'alpha' AND id IN (SELECT id FROM t WHERE svc_name = 'beta')",
      );
    });

    it("still replaces a multi-value group in the outer WHERE", async () => {
      expect(
        await run(
          "SELECT id FROM t WHERE (svc_name = 'x' OR svc_name = 'y') ORDER BY id",
          "svc_name = 'alpha'",
        ),
      ).toBe("SELECT id FROM t WHERE svc_name = 'alpha' ORDER BY id");
    });

    it("adds the filter to the WHERE of a query with a quoted field named limit", async () => {
      expect(await run('SELECT * FROM "qb_logs" WHERE "limit" > 5', "svc_name = 'alpha'")).toBe(
        `SELECT * FROM "qb_logs" WHERE "limit" > 5 AND svc_name = 'alpha'`,
      );
    });

    it("adds a WHERE when the only limit is a quoted column", async () => {
      expect(await run('SELECT "limit", "order by" FROM "qb_logs"', "svc_name = 'alpha'")).toBe(
        `SELECT "limit", "order by" FROM "qb_logs" where svc_name = 'alpha'`,
      );
    });

    it.each([
      "order by date",
      "sort by name, order by date",
      "group by team",
      "having x",
      "limit 5",
    ])("keeps the clause words in the value '%s' inside the quotes", async (value) => {
      expect(
        await run(`SELECT * FROM "qb_logs" WHERE note = '${value}'`, "svc_name = 'alpha'"),
      ).toBe(`SELECT * FROM "qb_logs" WHERE note = '${value}' AND svc_name = 'alpha'`);
    });

    it("puts the filter before the real clauses when a value also contains them", async () => {
      expect(
        await run(
          `SELECT svc_name, count(*) FROM "qb_logs" WHERE note = 'order by date' GROUP BY svc_name HAVING count(*) > 1 ORDER BY 2 LIMIT 10`,
          "svc_name = 'alpha'",
        ),
      ).toBe(
        `SELECT svc_name, count(*) FROM "qb_logs" WHERE note = 'order by date' AND svc_name = 'alpha' GROUP BY svc_name HAVING count(*) > 1 ORDER BY 2 LIMIT 10`,
      );
    });

    it("keeps each branch's own UNION or UNION ALL and filters every branch", async () => {
      const query = await run(
        'SELECT id FROM "a" UNION SELECT id FROM "b" UNION ALL SELECT id FROM "c"',
        "svc_name = 'alpha'",
      );

      expect(query.match(/UNION( ALL)?/g)).toEqual(["UNION", "UNION ALL"]);
      expect(query.match(/svc_name = 'alpha'/g)).toHaveLength(3);
    });

    it("does not split a query at a UNION that is only text in a value", async () => {
      expect(
        await run(`SELECT * FROM "qb_logs" WHERE note = 'a union b'`, "svc_name = 'alpha'"),
      ).toBe(`SELECT * FROM "qb_logs" WHERE note = 'a union b' AND svc_name = 'alpha'`);
    });

    it("ignores a where inside a string literal and handles each UNION branch alone", async () => {
      expect(
        await run(
          "SELECT id FROM t WHERE svc_name = 'x' UNION SELECT id FROM u WHERE msg = 'where svc_name = ''z'''",
          "svc_name = 'alpha'",
        ),
      ).toBe(
        "SELECT id FROM t WHERE svc_name = 'alpha'  UNION  SELECT id FROM u WHERE msg = 'where svc_name = ''z''' AND svc_name = 'alpha'",
      );
    });
  });

  describe("a field's included and excluded values from the values panel (U6, F1)", () => {
    const steps = (q: (field: string) => string) => [
      `(${q("level")} = 'a' OR ${q("level")} = 'b')`,
      `((${q("level")} = 'a' OR ${q("level")} = 'b') AND ${q("level")} != 'c')`,
      `(${q("level")} = 'a' AND ${q("level")} != 'c')`,
      `${q("level")} != 'c'`,
    ];

    it.each([
      ["quick mode", false, "code=200", (f: string) => f],
      ["SQL mode", true, `SELECT * FROM "s" WHERE code=200`, (f: string) => f],
      [
        "SQL mode with a quoted field",
        true,
        `SELECT * FROM "s" WHERE code=200`,
        (f: string) => `"${f}"`,
      ],
    ])("replaces the field's group on every change in %s", async (_mode, sql, start, quote) => {
      wrapper.vm.searchObj.meta.sqlMode = sql;
      wrapper.vm.searchObj.data.query = start;
      const joiner = sql ? " AND " : " and ";
      for (const filter of steps(quote)) {
        expect(await addFilterTerm(filter)).toBe(`${start}${joiner}${filter}`);
      }
    });
  });

  it("replaces the + placeholder with the picked values, in quick and SQL mode (M3)", async () => {
    wrapper.vm.searchObj.data.query = "code=200 and level=''";
    expect(await addFilterTerm("(level = 'a' OR level = 'b')")).toBe(
      "code=200 and (level = 'a' OR level = 'b')",
    );
    wrapper.vm.searchObj.meta.sqlMode = true;
    wrapper.vm.searchObj.data.query = `SELECT * FROM "s" WHERE code=200 AND "level"=''`;
    expect(await addFilterTerm("level = 'a'")).toBe(
      `SELECT * FROM "s" WHERE code=200 AND level = 'a'`,
    );
  });

  describe("free text (item 1 AC6.9)", () => {
    const stream = (name: string, fts: boolean) => ({
      name,
      schema: [
        { name: fts ? "body" : "msg_text", type: "Utf8" },
        { name: "level", type: "Utf8" },
      ],
      settings: fts ? { full_text_search_keys: ["body"] } : {},
    });

    const select = (...streams: any[]) => {
      wrapper.vm.searchObj.data.stream.selectedStream = streams.map((s) => s.name);
      wrapper.vm.searchObj.data.streamResults = { list: streams };
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [{ name: "level" }];
    };

    afterEach(() => {
      wrapper.vm.searchObj.data.stream.selectedStream = [];
      wrapper.vm.searchObj.data.streamResults = { list: [] };
    });

    it("materialises the text and wraps every OR branch before adding the facet", async () => {
      select(stream("fts_a", true));
      wrapper.vm.searchObj.data.query = "timeout OR refused";

      const query = await addFilterTerm("level='error'");

      expect(query).toBe("(\nmatch_all('timeout') OR match_all('refused')\n) AND level='error'");
    });

    it("adds the facet without brackets when the filter has no top-level OR", async () => {
      select(stream("fts_a", true));
      wrapper.vm.searchObj.data.query = "match_all('x')";

      const query = await addFilterTerm("activity_name = 'Update'");

      expect(query).toBe("match_all('x') AND activity_name = 'Update'");
    });

    it("keeps today's plain append when a selected stream cannot search text", async () => {
      select(stream("fts_a", true), stream("nofts_b", false));
      wrapper.vm.searchObj.data.query = "timeout";

      const query = await addFilterTerm("level='error'");

      expect(query).toBe("timeout and level='error'");
    });

    it("uses the facet alone for a comment-only filter", async () => {
      select(stream("fts_a", true));
      wrapper.vm.searchObj.data.query = "-- note";

      expect(await addFilterTerm("level='error'")).toBe("level='error'");
    });
  });

  describe("a result row's Include / Exclude", () => {
    const parser = new Parser();
    const parse = (sql: string) => parser.astify(sql) as { where?: unknown };
    // Writes a value the way the Logs page does for a text or number field.
    const expression = (
      field: string | number,
      value: string | number | boolean | null | undefined,
      action: string,
    ) => {
      const name = wrapper.vm.searchObj.meta.sqlMode
        ? quoteSqlIdentifierIfNeeded(String(field))
        : String(field);
      if (value === null || value === undefined) {
        return `${name} ${action === "include" ? "is" : "is not"} null`;
      }
      // took is the number field, so its value is written bare.
      const literal = field === "took" ? String(value) : `'${value}'`;
      return `${name} ${action === "include" ? "=" : "!="} ${literal}`;
    };
    const cell = async (
      field: string,
      value: string | number | null,
      action: "include" | "exclude",
    ) => {
      addLogsCellFilter(wrapper.vm.searchObj, parse, expression, field, value, action);
      await nextTick();
      return wrapper.vm.searchObj.data.query;
    };

    beforeEach(() => {
      wrapper.vm.searchObj.data.stream.selectedStream = ["logs"];
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [{ name: "level" }, { name: "took" }];
    });

    afterEach(() => {
      wrapper.vm.searchObj.data.stream.selectedStream = [];
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [];
    });

    it("ORs a second Include on the same field", async () => {
      expect(await cell("level", "info", "include")).toBe("level = 'info'");
      expect(await cell("level", "error", "include")).toBe("(level = 'info' OR level = 'error')");
    });

    it("moves a value from Include to Exclude instead of writing it twice", async () => {
      wrapper.vm.searchObj.data.query = "(level = 'info' OR level = 'error')";
      expect(await cell("level", "info", "exclude")).toBe("(level = 'error' AND level != 'info')");
      expect(await cell("level", "info", "include")).toBe("(level = 'error' OR level = 'info')");
    });

    it("ANDs a second Exclude on the same field", async () => {
      wrapper.vm.searchObj.data.query = "level != 'a'";
      expect(await cell("level", "b", "exclude")).toBe(
        "((level != 'a' OR level is null) AND (level != 'b' OR level is null))",
      );
    });

    it("does not add a value already picked", async () => {
      wrapper.vm.searchObj.data.query = "level = 'info' and took > 10";
      expect(await cell("level", "info", "include")).toBe("level = 'info' and took > 10");
    });

    it("keeps a typed range and ANDs the cell when the field has no picked value", async () => {
      wrapper.vm.searchObj.data.query = "took > 10";
      expect(await cell("took", 5, "include")).toBe("took > 10 and took = 5");
    });

    it("keeps other fields' conditions when it merges", async () => {
      wrapper.vm.searchObj.data.query = "took > 10 and level = 'info'";
      expect(await cell("level", "error", "include")).toBe(
        "took > 10 and (level = 'info' OR level = 'error')",
      );
    });

    it("joins an empty or null cell to the OR group by its exact value", async () => {
      wrapper.vm.searchObj.data.query = "level = 'info'";
      expect(await cell("level", "", "include")).toBe("(level = 'info' OR level = '')");
      expect(await cell("level", null, "exclude")).toBe(
        "((level = 'info' OR level = '') AND level is not null)",
      );
      expect(await cell("level", null, "include")).toBe(
        "(level = 'info' OR level = '' OR level is null)",
      );
      expect(await cell("level", "", "exclude")).toBe(
        "((level = 'info' OR level is null) AND (level != '' OR level is null))",
      );
      expect(await cell("level", "", "include")).toBe(
        "(level = 'info' OR level is null OR level = '')",
      );
    });

    it("reads the field list's blank row back as one pick, not as two exact cells", async () => {
      wrapper.vm.searchObj.data.query = "(level is null OR level = '')";
      expect(await cell("level", "a", "include")).toBe(
        "(level is null OR level = '' OR level = 'a')",
      );
      expect(await cell("level", null, "exclude")).toBe(
        "((level = '' OR level = 'a') AND level is not null)",
      );
    });

    it("keeps the text null as a value", async () => {
      wrapper.vm.searchObj.data.query = "level = 'info'";
      expect(await cell("level", "null", "include")).toBe("(level = 'info' OR level = 'null')");
    });

    it("ANDs a null cell's Exclude when the field has no picked value", async () => {
      wrapper.vm.searchObj.data.query = "took > 10";
      expect(await cell("level", null, "exclude")).toBe("took > 10 and level is not null");
    });

    it("ANDs the cell when the field's condition is under NOT", async () => {
      wrapper.vm.searchObj.data.query = "level = 'warn' AND NOT level = 'info'";
      expect(await cell("level", "error", "include")).toBe(
        "level = 'warn' AND NOT level = 'info' and level = 'error'",
      );
    });

    it("swaps a whole unbracketed OR of the field for the merged group", async () => {
      wrapper.vm.searchObj.data.query = "level = 'info' OR level = 'warn'";
      expect(await cell("level", "error", "include")).toBe(
        "(level = 'info' OR level = 'warn' OR level = 'error')",
      );
    });

    it("swaps a whole unbracketed OR of the field in SQL mode", async () => {
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.data.query = `SELECT * FROM "logs" WHERE level = 'info' OR level = 'warn'`;
      expect(await cell("level", "error", "include")).toBe(
        `SELECT * FROM "logs" WHERE (level = 'info' OR level = 'warn' OR level = 'error')`,
      );
    });

    it("merges a group that writes an exclusion as <>", async () => {
      wrapper.vm.searchObj.data.query = "(level = 'a' AND level <> 'b')";
      expect(await cell("level", "c", "include")).toBe(
        "((level = 'a' OR level = 'c') AND level != 'b')",
      );
    });

    it("appends in SQL mode for a UNION, whose branches hold their own picks", async () => {
      wrapper.vm.searchObj.meta.sqlMode = true;
      const base = `SELECT * FROM "a" WHERE level = 'info' UNION ALL SELECT * FROM "b" WHERE level = 'warn'`;
      wrapper.vm.searchObj.data.query = base;
      expect(await cell("level", "error", "include")).toBe(
        `SELECT * FROM "a" WHERE level = 'info' AND level = 'error' UNION ALL  SELECT * FROM "b" WHERE level = 'warn' AND level = 'error'`,
      );
    });

    it("merges a boolean cell", async () => {
      wrapper.vm.searchObj.data.query = "ok is true";
      const bool = (f: string | number, v: unknown, action: string) =>
        `${f} ${action === "include" ? "is" : "is not"} ${v}`;
      addLogsCellFilter(wrapper.vm.searchObj, parse, bool, "ok", false, "include");
      await nextTick();
      expect(wrapper.vm.searchObj.data.query).toBe("(ok is true OR ok is false)");
    });

    it("replaces a negative number's condition", async () => {
      wrapper.vm.searchObj.data.query = "took = -5";
      expect(await cell("took", 7, "include")).toBe("(took = -5 OR took = 7)");
    });

    it("writes is null alone for a blank cell of a non-text field", async () => {
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [
        { name: "level" },
        { name: "took", dataType: "Int64" },
      ];
      wrapper.vm.searchObj.data.query = "took = 5";
      expect(await cell("took", null, "include")).toBe("(took = 5 OR took is null)");
    });

    it("merges with several streams when SQL Mode is off", async () => {
      wrapper.vm.searchObj.data.stream.selectedStream = ["a", "b"];
      wrapper.vm.searchObj.data.query = "level = 'info'";
      expect(await cell("level", "error", "include")).toBe("(level = 'info' OR level = 'error')");
    });

    it("merges in SQL mode", async () => {
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.data.query = `SELECT * FROM "logs" WHERE level = 'info'`;
      expect(await cell("level", "error", "include")).toBe(
        `SELECT * FROM "logs" WHERE (level = 'info' OR level = 'error')`,
      );
      expect(await cell("level", "info", "exclude")).toBe(
        `SELECT * FROM "logs" WHERE (level = 'error' AND level != 'info')`,
      );
    });

    it("ANDs in SQL mode when the field has no picked value", async () => {
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.data.query = `SELECT * FROM "logs" WHERE took > 10`;
      expect(await cell("took", 5, "include")).toBe(
        `SELECT * FROM "logs" WHERE took > 10 AND took = 5`,
      );
    });

    it("merges stream-qualified conditions with several streams in SQL mode", async () => {
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.data.stream.selectedStream = ["a", "b"];
      wrapper.vm.searchObj.data.query = `SELECT * FROM "a" WHERE "a".level = 'info'`;
      expect(await cell("level", "error", "include")).toBe(
        `SELECT * FROM "a" WHERE ("a".level = 'info' OR "a".level = 'error')`,
      );
    });

    it("ANDs the cell in SQL mode for a join, which can hold the field of another table", async () => {
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.data.stream.selectedStream = ["a", "b"];
      const base = `SELECT * FROM "a" JOIN "b" ON "a".k="b".k WHERE "b".level = 'info'`;
      wrapper.vm.searchObj.data.query = base;
      expect(await cell("level", "error", "include")).toBe(`${base} AND "a".level = 'error'`);
    });

    it("ANDs the cell in SQL mode for a table alias", async () => {
      wrapper.vm.searchObj.meta.sqlMode = true;
      const base = `SELECT * FROM "default" t WHERE t.level = 'info'`;
      wrapper.vm.searchObj.data.query = base;
      expect(await cell("level", "error", "include")).toBe(`${base} AND level = 'error'`);
    });

    it("replaces a re-pick on a stream-qualified dashed name in SQL mode", async () => {
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.data.stream.selectedStream = ["s", "b"];
      wrapper.vm.searchObj.data.stream.selectedStreamFields = [{ name: "k8s-pod" }];
      wrapper.vm.searchObj.data.query = `SELECT * FROM "s" WHERE "s"."k8s-pod" = 'a'`;
      expect(await cell("k8s-pod", "b", "include")).toBe(
        `SELECT * FROM "s" WHERE ("s"."k8s-pod" = 'a' OR "s"."k8s-pod" = 'b')`,
      );
    });
  });

  describe("removing a field's filter in SQL mode", () => {
    const removeField = async (query: string, field: string) => {
      wrapper.vm.searchObj.meta.sqlMode = true;
      wrapper.vm.searchObj.data.query = query;
      wrapper.vm.searchObj.data.editorValue = query;
      wrapper.vm.searchObj.data.stream.removeFilterField = field;
      await nextTick();
      return wrapper.vm.searchObj.data.query;
    };

    it("removes it from every UNION branch and keeps the other conditions", async () => {
      expect(
        await removeField(
          `SELECT * FROM "a" WHERE level = 'x' UNION ALL SELECT * FROM "b" WHERE code = 1 AND level = 'x' UNION SELECT * FROM "c" WHERE level = 'x'`,
          "level",
        ),
      ).toBe(
        `SELECT * FROM "a" UNION ALL SELECT * FROM "b" WHERE code = 1 UNION SELECT * FROM "c"`,
      );
    });

    it("removes it from a later branch when the first has no WHERE", async () => {
      expect(
        await removeField(
          `SELECT * FROM "a" UNION ALL SELECT * FROM "b" WHERE level = 'x'`,
          "level",
        ),
      ).toBe(`SELECT * FROM "a" UNION ALL SELECT * FROM "b"`);
    });

    it("removes it from every UNION ALL BY NAME branch and keeps BY NAME and other conditions", async () => {
      expect(
        await removeField(
          `SELECT * FROM "app" WHERE level = 'error' UNION ALL BY NAME SELECT * FROM "app2" WHERE code = 1 AND level = 'error'`,
          "level",
        ),
      ).toBe(`SELECT * FROM "app" UNION ALL BY NAME SELECT * FROM "app2" WHERE code = 1`);
    });

    it("removes it from a later UNION ALL BY NAME branch when the first has no WHERE", async () => {
      expect(
        await removeField(
          `SELECT * FROM "app" UNION ALL BY NAME SELECT * FROM "app2" WHERE level = 'warn'`,
          "level",
        ),
      ).toBe(`SELECT * FROM "app" UNION ALL BY NAME SELECT * FROM "app2"`);
    });

    it("leaves a UNION ALL BY NAME query without a WHERE as typed", async () => {
      const query = `select * from "app" union all by name select * from "app2"`;
      expect(await removeField(query, "level")).toBe(query);
    });

    it("leaves a query without a WHERE as typed", async () => {
      const query = `select * from "a" union all select * from "b"`;
      expect(await removeField(query, "level")).toBe(query);
    });
  });
});
