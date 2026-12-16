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
import { danglingEnds, menuAt, type MenuInput } from "./filterMenu";
import { makeReader } from "./readFilter";

const reader = makeReader([
  { name: "level", type: "string" },
  { name: "status_code", type: "number" },
  { name: "method", type: "string" },
  { name: "msg", type: "string" },
]);
const VALUES: Record<string, string[]> = {
  msg: Array.from({ length: 12 }, (_, i) => `m-${i}`),
  level: ["debug", "error", "info"],
  method: ["DELETE", "GET", "POST"],
  status_code: ["200", "500"],
};

const menu = (raw: string, caret = raw.length, extra: Partial<MenuInput> = {}) =>
  menuAt({
    reader,
    raw,
    caret,
    entered: false,
    values: (field, typed) =>
      (VALUES[field] ?? []).filter((value) => value.toLowerCase().includes(typed.toLowerCase())),
    fullTextSearch: true,
    say: (key) => key,
    ...extra,
  });
const labels = (raw: string, caret?: number, extra?: Partial<MenuInput>) =>
  (menu(raw, caret, extra) ?? []).map((row) => row.label);

describe("filterMenu — the list at each step", () => {
  it("offers the fields on an empty filter", () => {
    expect(labels("")).toEqual(["level", "status_code", "method", "msg"]);
  });

  it("offers the text operators after a text field", () => {
    expect(labels("level ")).toEqual([
      "=",
      "!=",
      "IN",
      "NOT IN",
      "LIKE",
      "NOT LIKE",
      "IS NULL",
      "IS NOT NULL",
      "str_match(level, …)",
      "str_match_ignore_case(level, …)",
      "re_match(level, …)",
      "re_not_match(level, …)",
    ]);
  });

  it("offers the comparison operators after a number field", () => {
    expect(labels("status_code ")).toEqual([
      "=",
      "!=",
      ">",
      ">=",
      "<",
      "<=",
      "IN",
      "NOT IN",
      "IS NULL",
      "IS NOT NULL",
    ]);
  });

  it("offers the seen values after =, then a way to pick several", () => {
    const rows = menu("level = ")!;
    expect(rows.map((row) => row.label)).toEqual([
      "debug",
      "error",
      "info",
      "filterAssist.pickSeveral",
    ]);
    expect(rows[1].insert).toBe("'error' ");
  });

  it("opens no list for a value no one has seen, so Enter can close its quote", () => {
    expect(menu("level = 'zzqx")).toBeNull();
  });

  it("lists the first ten values and says so in a row the keys step over", () => {
    const rows = menu("msg = ", undefined, {
      say: (key, params, plural) => `${key}:${params?.count ?? ""}:${plural ?? ""}`,
    })!;
    expect(rows.filter((row) => row.kind === "value")).toHaveLength(10);
    expect(rows[10]).toMatchObject({
      kind: "status",
      label: "sqlEditor.completion.valuesCap:10:10",
    });
  });

  it("writes number values without quotes", () => {
    expect(menu("status_code >= ")![1].insert).toBe("500 ");
  });

  it("offers AND and OR once a condition is complete", () => {
    expect(labels("level = 'error' ")).toEqual(["AND", "OR"]);
  });

  it("offers match_all for a word only where full-text search runs", () => {
    expect(labels("timeout")).toContain("match_all('timeout')");
    expect(labels("timeout", undefined, { fullTextSearch: false })).not.toContain(
      "match_all('timeout')",
    );
  });

  it("opens tick boxes inside an IN list, with the ticked values on", () => {
    const raw = "method IN ('GET', )";
    const rows = menu(raw, raw.length - 1)!;
    expect(rows.map((row) => [row.label, row.kind])).toEqual([
      ["filterAssist.done", "action"],
      ["DELETE", "tick-off"],
      ["GET", "tick-on"],
      ["POST", "tick-off"],
    ]);
    expect(rows[0].then).toMatchObject({ name: "done", ticked: ["GET"] });
  });

  it("moved into a value, lists that value first and highlights it", () => {
    const raw = "level = 'info'";
    const rows = menu(raw, raw.indexOf("info"), { entered: true })!;
    expect(rows[0]).toMatchObject({ label: "info", preselect: true });
  });

  it("moved into a field, also offers removing the condition", () => {
    const rows = menu("level = 'info'", 2, { entered: true })!;
    expect(rows.map((row) => row.label)).toContain("filterAssist.remove");
    expect(rows[0]).toMatchObject({ label: "level", preselect: true });
  });
});

describe("filterMenu — dangling ends cut before a run", () => {
  const tidy = (raw: string) =>
    danglingEnds(reader.parse(raw), raw)
      .reverse()
      .reduce((text, [start, end]) => text.slice(0, start) + text.slice(end), raw);

  it("drops the comma left before an IN list's closing bracket", () => {
    expect(tidy("method IN ('GET', 'POST', 'DELETE', )")).toBe(
      "method IN ('GET', 'POST', 'DELETE')",
    );
  });

  it("drops the comma and a trailing AND together", () => {
    expect(tidy("method IN ('GET', 'POST', 'DELETE', ) AND")).toBe(
      "method IN ('GET', 'POST', 'DELETE')",
    );
  });

  it("drops a trailing AND or OR with nothing after it", () => {
    expect(tidy("level = 'error' AND ")).toBe("level = 'error' ");
    expect(tidy("level = 'error' OR")).toBe("level = 'error'");
  });

  it("drops a trailing NOT and the AND before it", () => {
    expect(tidy("level = 'error' AND NOT")).toBe("level = 'error'");
  });

  it("drops a dangling AND inside brackets", () => {
    expect(tidy("(level = 'a' OR )")).toBe("(level = 'a' )");
  });

  it("leaves a finished filter alone", () => {
    const raw = "level = 'error' AND method IN ('GET', 'POST')";
    expect(danglingEnds(reader.parse(raw), raw)).toEqual([]);
  });
});

describe("filterMenu — inside a SQL statement's WHERE clause", () => {
  const sql = "SELECT * FROM logs WHERE ";
  const from = sql.length - 1;
  const inClause = (text: string, extra: Partial<MenuInput> = {}) =>
    labels(sql + text, undefined, { from, statement: true, ...extra });

  it("offers fields, operators and values as the filter does", () => {
    expect(inClause("")).toEqual(["level", "status_code", "method", "msg"]);
    expect(inClause("method ")).toEqual(expect.arrayContaining(["=", "IN", "LIKE"]));
    expect(inClause("method = ")).toEqual(["DELETE", "GET", "POST", "filterAssist.pickSeveral"]);
  });

  it("leaves a word that names no field to the SQL menus, which offer functions", () => {
    expect(inClause("meth")[0]).toBe("method");
    expect(inClause("lower")).toEqual([]);
    expect(labels("lower")).toEqual(expect.arrayContaining([expect.stringMatching(/^str_match/)]));
  });

  it("leaves what follows a finished condition to the SQL menus", () => {
    expect(menu(`${sql}level = 'error' `, undefined, { from, statement: true })).toBeNull();
    expect(menu(`${sql}level = 'error' ORD`, undefined, { from, statement: true })).toBeNull();
    expect(menu(`${sql}level = 'error' AND`, undefined, { from, statement: true })).toBeNull();
  });

  it("still offers AND and OR when the caret moves into one", () => {
    const raw = `${sql}level = 'error' AND method = 'GET'`;
    const caret = raw.indexOf("AND") + 1;
    expect(labels(raw, caret, { from, statement: true, entered: true })).toEqual(["AND", "OR"]);
  });
});
