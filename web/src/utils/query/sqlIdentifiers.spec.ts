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

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { Parser } from "@openobserve/node-sql-parser/build/datafusionsql";
import store from "@/stores";
import {
  needsSqlIdentifierQuoting,
  quoteSqlIdentifierIfNeeded,
  requoteFilterFieldNames,
} from "@/utils/query/sqlIdentifiers";

const fields = new Set(["message", "_timestamp", "level", "k8s-pod"]);

describe("requoteFilterFieldNames", () => {
  it("keeps a double quote inside a single-quoted LIKE literal", () => {
    expect(requoteFilterFieldNames(`message LIKE '%"%'`, fields)).toBe(`message LIKE '%"%'`);
  });

  it("keeps the quotes and spaces inside a str_match literal", () => {
    const filter = `str_match(message,'File "app.py"')`;
    expect(requoteFilterFieldNames(filter, fields)).toBe(filter);
  });

  it("keeps the phrase quotes inside a match_all literal", () => {
    const filter = `match_all('"timeout retry"')`;
    expect(requoteFilterFieldNames(filter, fields)).toBe(filter);
  });

  it("keeps an escaped single quote from ending the literal early", () => {
    const filter = `message = 'it''s "x"' AND level = 'a'`;
    expect(requoteFilterFieldNames(filter, fields)).toBe(filter);
  });

  it("adds spaces around operators and keeps the single-quoted literals", () => {
    expect(requoteFilterFieldNames(`level='error' AND message LIKE '%x%'`, fields)).toBe(
      `level = 'error' AND message LIKE '%x%'`,
    );
  });

  it("unquotes a quoted field name that needs no quoting", () => {
    expect(requoteFilterFieldNames(`"_timestamp" > 5 AND "level" = 'a'`, fields)).toBe(
      `_timestamp > 5 AND level = 'a'`,
    );
  });

  it("keeps the quotes on a field name that needs them and adds them when missing", () => {
    expect(requoteFilterFieldNames(`"k8s-pod" = 'a'`, fields)).toBe(`"k8s-pod" = 'a'`);
    expect(requoteFilterFieldNames(`k8s-pod = 'a'`, fields)).toBe(`"k8s-pod" = 'a'`);
  });

  it("does not touch a quoted name that is not a known field", () => {
    expect(requoteFilterFieldNames(`"other col" = 'a'`, fields)).toBe(`"other col" = 'a'`);
  });

  it("never strips quotes the parser needs, and leaves a bare SQL word as typed", () => {
    const words = new Set(["order", "end", "is"]);
    expect(requoteFilterFieldNames(`"order" = 'a'`, words)).toBe(`"order" = 'a'`);
    const filter = `case when a is null then 1 end = 1`;
    expect(requoteFilterFieldNames(filter, words)).toBe(filter);
  });
});

describe("quoteSqlIdentifierIfNeeded", () => {
  const parser = new Parser();

  // Each place a field or stream name is written, and where the parser should then report that name.
  const nameOf = (node: any) => node?.column?.expr?.value ?? node?.column;
  const PLACES: [(name: string) => string, (ast: any) => unknown][] = [
    [(n) => `SELECT * FROM "t" WHERE ${n} = 'x'`, (ast) => nameOf(ast.where.left)],
    [(n) => `SELECT * FROM "t" WHERE ${n} IS NULL`, (ast) => nameOf(ast.where.left)],
    [(n) => `SELECT * FROM "t" WHERE f(${n}, 'x')`, (ast) => nameOf(ast.where.args.value[0])],
    [(n) => `SELECT ${n} FROM "t"`, (ast) => nameOf(ast.columns[0].expr)],
    [(n) => `SELECT * FROM "t" ORDER BY ${n} DESC`, (ast) => nameOf(ast.orderby[0].expr)],
    [(n) => `SELECT * FROM ${n} WHERE a = 1`, (ast) => ast.from[0].table],
  ];
  const reads = (written: string, name: string) =>
    PLACES.every(([sql, read]) => {
      try {
        const parsed: any = parser.astify(sql(written));
        return read(Array.isArray(parsed) ? parsed[0] : parsed) === name;
      } catch {
        return false;
      }
    });

  // Every word the parser's own grammar spells out.
  const source = readFileSync(
    createRequire(import.meta.url).resolve("@openobserve/node-sql-parser/build/datafusionsql"),
    "utf8",
  );
  const words = [
    ...new Set(
      [...source.matchAll(/["'`]([A-Za-z_]\w*)["'`]|\b([A-Z][A-Z_]+):!0/g)].map((m) =>
        (m[1] ?? m[2]).toLowerCase(),
      ),
    ),
  ];

  it("quotes exactly the grammar words the parser cannot read as a plain name", () => {
    const zoConfig = store.state.zoConfig;
    store.state.zoConfig = { ...zoConfig, sql_reserved_keywords: [] };
    try {
      const unreadable = words.filter((word) => !reads(word, word));
      expect(unreadable).toEqual(expect.arrayContaining(["order", "group", "limit", "desc"]));
      expect(words.filter(needsSqlIdentifierQuoting).sort()).toEqual(unreadable.sort());
      expect(unreadable.filter((word) => !reads(quoteSqlIdentifierIfNeeded(word), word))).toEqual(
        [],
      );
    } finally {
      store.state.zoConfig = zoConfig;
    }
  }, 60_000);

  it("still quotes a word only the server lists", () => {
    const zoConfig = store.state.zoConfig;
    store.state.zoConfig = { ...zoConfig, sql_reserved_keywords: ["interval"] };
    try {
      expect(quoteSqlIdentifierIfNeeded("interval")).toBe(`"interval"`);
    } finally {
      store.state.zoConfig = zoConfig;
    }
  });

  it("matches any case and never quotes a name twice", () => {
    expect(quoteSqlIdentifierIfNeeded("Order")).toBe(`"Order"`);
    expect(quoteSqlIdentifierIfNeeded(`"order"`)).toBe(`"order"`);
    expect(quoteSqlIdentifierIfNeeded("service_name")).toBe("service_name");
  });
});
