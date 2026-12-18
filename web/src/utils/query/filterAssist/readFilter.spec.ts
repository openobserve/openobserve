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
import { makeReader, startsStatement, whereClauses, type Cond, type Node } from "./readFilter";

const reader = makeReader([
  { name: "level", type: "string" },
  { name: "status_code", type: "number" },
  { name: "method", type: "string" },
]);

const kinds = (items: Node[]) => items.map((item) => item.k);

describe("readFilter", () => {
  it("reads conditions and the AND/OR between them", () => {
    const tree = reader.parse("level = 'error' AND status_code >= 500 OR method != 'GET'");
    expect(kinds(tree.items)).toEqual(["cond", "cond", "cond"]);
    expect(tree.joins.map((join) => join.op)).toEqual(["AND", "OR"]);
    const [first, second] = tree.items as Cond[];
    expect(first.field.name).toBe("level");
    expect(first.values).toEqual([expect.objectContaining({ text: "error", quoted: true })]);
    expect(second.op.text).toBe(">=");
    expect(second.values[0]).toMatchObject({ text: "500", quoted: false });
  });

  it("reads an IN list with every value, open or closed", () => {
    const closed = reader.parse("method IN ('GET', 'POST')").items[0] as Cond;
    expect(closed.list).toBe(true);
    expect(closed.values.map((value) => value.text)).toEqual(["GET", "POST"]);
    const open = reader.parse("method IN ('GET', ").items[0] as Cond;
    expect(open.list).toBe(true);
    expect(open.values.map((value) => value.text)).toEqual(["GET"]);
  });

  it("marks a condition still waiting for its value", () => {
    const cond = reader.parse("level = ").items[0] as Cond;
    expect(cond.noValue).toBe(true);
  });

  it("keeps a trailing AND as a join with nothing after it", () => {
    const tree = reader.parse("level = 'error' AND ");
    expect(kinds(tree.items)).toEqual(["cond"]);
    expect(tree.joins).toEqual([expect.objectContaining({ op: "AND" })]);
  });

  it("closes a group at a bracket right after OR, leaving the OR dangling", () => {
    const group = reader.parse("(level = 'a' OR )").items[0] as Extract<Node, { k: "group" }>;
    expect(group).toMatchObject({ k: "group", closed: true });
    expect(kinds(group.items)).toEqual(["cond"]);
    expect(group.joins).toEqual([expect.objectContaining({ op: "OR" })]);
  });

  it("reads brackets as a group and NOT in front of one", () => {
    const tree = reader.parse("NOT (level = 'a' OR level = 'b')");
    expect(kinds(tree.items)).toEqual(["not"]);
    const not = tree.items[0] as Extract<Node, { k: "not" }>;
    expect(not.child.k).toBe("group");
  });

  it("reads a bare word as free text and a lone field as a label", () => {
    expect(kinds(reader.parse("timeout").items)).toEqual(["text"]);
    expect(kinds(reader.parse("level").items)).toEqual(["label"]);
  });

  it("knows fields case-insensitively and with their type", () => {
    expect(reader.known("STATUS_CODE")).toEqual({ name: "status_code", type: "number" });
    expect(reader.known("missing")).toBeUndefined();
  });
});

describe("startsStatement", () => {
  it.each(["SELECT * FROM logs", "  with x as (select 1) select * from x", "(select 1)"])(
    "hands %s to the SQL menus",
    (text) => expect(startsStatement(text)).toBe(true),
  );

  it.each(["level = 'error'", "selected = true", "select_count > 1"])(
    "keeps the filter %s",
    (text) => expect(startsStatement(text)).toBe(false),
  );
});

describe("whereClauses", () => {
  const clauses = (sql: string) =>
    whereClauses(sql).map(({ keyword, start, end }) => [
      sql.slice(keyword, start),
      sql.slice(start, end),
    ]);

  it("runs from WHERE to the next clause or the end", () => {
    expect(clauses("SELECT * FROM logs WHERE level = 'error'")).toEqual([
      ["WHERE", " level = 'error'"],
    ]);
    expect(clauses("select * from logs where a = 1 order by b limit 5")).toEqual([
      ["where", " a = 1 "],
    ]);
    expect(clauses("SELECT a FROM t WHERE a = 1\nGROUP\n BY a")).toEqual([["WHERE", " a = 1\n"]]);
  });

  it("skips a sub-query's WHERE and every WHERE inside quotes or comments", () => {
    const sql =
      "SELECT * FROM (SELECT * FROM t WHERE x = 1) -- WHERE no\nWHERE msg = 'a WHERE b' /* WHERE */ AND \"where\" = 2";
    expect(clauses(sql)).toEqual([["WHERE", " msg = 'a WHERE b' /* WHERE */ AND \"where\" = 2"]]);
  });

  it("finds none in a statement without one", () => {
    expect(whereClauses("SELECT count(*) FROM logs GROUP BY level")).toEqual([]);
    expect(whereClauses("SELECT somewhere FROM logs")).toEqual([]);
  });

  it("parses a clause from its start, with offsets in the whole statement", () => {
    const sql = "SELECT * FROM logs WHERE level = 'error' ORDER BY level";
    const [clause] = whereClauses(sql);
    const tree = reader.parse(sql.slice(0, clause.end), clause.start);
    const [cond] = tree.items as Cond[];
    expect(tree.items).toHaveLength(1);
    expect(sql.slice(cond.start, cond.end)).toBe("level = 'error'");
  });
});
