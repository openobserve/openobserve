// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest";
import {
  applyPromMatchers,
  conditionValueLabel,
  filterTreeToPromMatchers,
  filterTreeToSql,
  groupNodes,
  toFilterFields,
  toFilterFieldType,
  type FilterCondition,
  type FilterField,
  type FilterGroup,
  type FilterNode,
  splitPromRegexLiterals,
} from "./filterBar";

const fields: FilterField[] = [
  { name: "level", type: "string" },
  { name: "status", type: "number" },
  { name: "ok", type: "boolean" },
  { name: "k8s-pod", type: "string" },
];

const cond = (
  field: string,
  operator: FilterCondition["operator"],
  values: string[] = [],
  connector: FilterCondition["connector"] = "AND",
): FilterCondition => ({ kind: "condition", id: field, connector, field, operator, values });

const root = (...items: FilterNode[]): FilterGroup => ({
  kind: "group",
  id: "root",
  connector: "AND",
  items,
});

describe("toFilterFieldType", () => {
  it("maps arrow schema types onto the three kinds", () => {
    expect(toFilterFieldType("Utf8")).toBe("string");
    expect(toFilterFieldType("Int64")).toBe("number");
    expect(toFilterFieldType("Float64")).toBe("number");
    expect(toFilterFieldType("UInt32")).toBe("number");
    expect(toFilterFieldType("Boolean")).toBe("boolean");
    expect(toFilterFieldType(undefined)).toBe("string");
  });
});

describe("toFilterFields", () => {
  // The logs field list keeps one row per field shared by the selected streams, typed by one of them.
  const merged = [
    { name: "Common group fields", label: true },
    { name: "code", dataType: "Int64" },
    { name: "level", dataType: "Utf8" },
    { name: "took", dataType: "Int64" },
  ];
  const aaLogs = [
    { name: "code", type: "Utf8" },
    { name: "level", type: "Utf8" },
    { name: "took", type: "Int64" },
  ];
  const appLogs = [
    { name: "code", type: "Int64" },
    { name: "level", type: "Utf8" },
    { name: "took", type: "Float64" },
  ];
  const typeOf = (list: FilterField[], name: string) => list.find((f) => f.name === name)?.type;

  it("types a field the selected streams disagree on as text, in either stream order", () => {
    for (const schemas of [
      [aaLogs, appLogs],
      [appLogs, aaLogs],
    ]) {
      const list = toFilterFields(merged, schemas);
      expect(list.map((f) => [f.name, f.type])).toEqual([
        ["code", "string"],
        ["level", "string"],
        ["took", "number"],
      ]);
      expect(filterTreeToSql(root(cond("code", "eq", ["500"])), list)).toBe("code = '500'");
    }
  });

  it("keeps the field list's own type for one stream", () => {
    expect(typeOf(toFilterFields(merged, [appLogs]), "code")).toBe("number");
    expect(typeOf(toFilterFields(merged), "code")).toBe("number");
  });
});

describe("conditionValueLabel", () => {
  it("quotes the text null so the chip does not read as a null check", () => {
    expect(conditionValueLabel(cond("level", "in", ["null", "a"]))).toBe('"null", a');
    expect(conditionValueLabel(cond("level", "eq", ["NULL"]))).toBe('"NULL"');
    expect(conditionValueLabel(cond("level", "in", ["nullable"]))).toBe("nullable");
    expect(conditionValueLabel(cond("level", "is_null"))).toBe("");
  });
});

describe("filterTreeToSql", () => {
  it("returns an empty string for no conditions", () => {
    expect(filterTreeToSql(root(), fields)).toBe("");
  });

  it("ANDs basic conditions and types literals by field", () => {
    const sql = filterTreeToSql(
      root(
        cond("level", "eq", ["error"]),
        cond("status", "gte", ["500"]),
        cond("ok", "eq", ["false"]),
      ),
      fields,
    );
    expect(sql).toBe("level = 'error' AND status >= 500 AND ok = false");
  });

  it("quotes a number field value that is not numeric instead of injecting it", () => {
    expect(filterTreeToSql(root(cond("status", "eq", ["1 OR 1=1"])), fields)).toBe(
      "status = '1 OR 1=1'",
    );
  });

  it("escapes single quotes and quotes identifiers that need it", () => {
    expect(filterTreeToSql(root(cond("k8s-pod", "eq", ["o'brien"])), fields)).toBe(
      `"k8s-pod" = 'o''brien'`,
    );
  });

  it("backslash-escapes LIKE wildcards and backslashes in pattern operators like the backend", () => {
    const sql = (operator: FilterCondition["operator"]) =>
      filterTreeToSql(root(cond("level", operator, ["50%_o'k\\"])), fields);
    expect(sql("starts_with")).toBe("level LIKE '50\\%\\_o''k\\\\%'");
    expect(sql("ends_with")).toBe("level LIKE '%50\\%\\_o''k\\\\'");
    expect(sql("not_contains")).toBe("level NOT LIKE '%50\\%\\_o''k\\\\%'");
    expect(sql("not_starts_with")).toBe("level NOT LIKE '50\\%\\_o''k\\\\%'");
    expect(sql("not_ends_with")).toBe("level NOT LIKE '%50\\%\\_o''k\\\\'");
  });

  it("compiles every text operator", () => {
    const sql = (operator: FilterCondition["operator"], values: string[] = ["x"]) =>
      filterTreeToSql(root(cond("level", operator, values)), fields);
    expect(sql("contains")).toBe("str_match(level, 'x')");
    expect(sql("not_contains")).toBe("level NOT LIKE '%x%'");
    expect(sql("starts_with")).toBe("level LIKE 'x%'");
    expect(sql("ends_with")).toBe("level LIKE '%x'");
    expect(sql("regex")).toBe("regexp_like(level, 'x')");
    expect(sql("not_regex")).toBe("NOT regexp_like(level, 'x')");
    expect(sql("in", ["a", "b"])).toBe("level IN ('a', 'b')");
    expect(sql("not_in", ["a"])).toBe("level NOT IN ('a')");
    expect(sql("is_null", [])).toBe("level IS NULL");
    expect(sql("is_not_null", [])).toBe("level IS NOT NULL");
  });

  it("skips incomplete conditions", () => {
    expect(
      filterTreeToSql(root(cond("level", "eq", []), cond("status", "eq", ["1"])), fields),
    ).toBe("status = 1");
  });

  it("keeps OR connectors and parenthesises groups", () => {
    const group: FilterGroup = {
      kind: "group",
      id: "g",
      connector: "AND",
      items: [cond("level", "eq", ["error"]), cond("level", "eq", ["warn"], "OR")],
    };
    expect(filterTreeToSql(root(cond("status", "gte", ["500"]), group), fields)).toBe(
      "status >= 500 AND (level = 'error' OR level = 'warn')",
    );
  });

  it("drops parentheses around a group with a single condition", () => {
    const group: FilterGroup = {
      kind: "group",
      id: "g",
      connector: "OR",
      items: [cond("ok", "eq", ["true"])],
    };
    expect(filterTreeToSql(root(cond("status", "eq", ["1"]), group), fields)).toBe(
      "status = 1 OR ok = true",
    );
  });
});

describe("PromQL", () => {
  it("builds label matchers and escapes in-lists as a regex alternation", () => {
    expect(
      filterTreeToPromMatchers(
        root(
          cond("job", "eq", ['a"b']),
          cond("env", "in", ["prod", "us.east"]),
          cond("x", "eq", []),
        ),
      ),
    ).toEqual(['job="a\\"b"', 'env=~"prod|us\\\\.east"']);
  });

  it("merges matchers into a selector", () => {
    expect(applyPromMatchers("up", ['job="api"'])).toBe('up{job="api"}');
    expect(applyPromMatchers('up{env="p"}', ['job="api"'])).toBe('up{env="p", job="api"}');
    expect(applyPromMatchers("up{}", ['job="api"'])).toBe('up{job="api"}');
    expect(applyPromMatchers("up", [])).toBe("up");
  });
});

describe("splitPromRegexLiterals", () => {
  it("reads back the alternation that is any of writes", () => {
    expect(splitPromRegexLiterals("a\\.b|c")).toEqual(["a.b", "c"]);
    expect(splitPromRegexLiterals("a:9090|b:9090")).toEqual(["a:9090", "b:9090"]);
  });

  it("leaves a real pattern, or a single literal, as a regex", () => {
    expect(splitPromRegexLiterals("api-.*")).toBeNull();
    expect(splitPromRegexLiterals("\\d+|x")).toBeNull();
    expect(splitPromRegexLiterals("api")).toBeNull();
  });
});

describe("groupNodes", () => {
  const cond = (id: string, field: string, connector: "AND" | "OR" = "AND"): FilterNode => ({
    kind: "condition",
    id,
    connector,
    field,
    operator: "eq",
    values: ["1"],
  });
  const fields: FilterField[] = ["a", "b", "c"].map((name) => ({ name, type: "number" }));
  const root = (items: FilterNode[]): FilterGroup => ({
    kind: "group",
    id: "root",
    connector: "AND",
    items,
  });

  it("wraps a run of siblings in a group that takes the first one's connector", () => {
    const tree = root([cond("1", "a"), cond("2", "b", "OR"), cond("3", "c", "OR")]);
    const next = groupNodes(tree, "root", 1, 3, "g");
    expect(filterTreeToSql(tree, fields)).toBe("a = 1 OR b = 1 OR c = 1");
    expect(filterTreeToSql(next, fields)).toBe("a = 1 OR (b = 1 OR c = 1)");
    expect(next.items[1]).toMatchObject({ kind: "group", id: "g", connector: "OR" });
  });

  it("groups inside a nested group and leaves the tree alone for an empty or out-of-range run", () => {
    const inner: FilterGroup = {
      kind: "group",
      id: "in",
      connector: "AND",
      items: [cond("2", "b"), cond("3", "c", "OR")],
    };
    const tree = root([cond("1", "a"), inner]);
    const next = groupNodes(tree, "in", 0, 2, "g");
    const outer = next.items[1] as FilterGroup;
    expect(outer.items.map((item) => item.id)).toEqual(["g"]);
    expect((outer.items[0] as FilterGroup).items.map((item) => item.id)).toEqual(["2", "3"]);
    expect(groupNodes(tree, "root", 1, 1)).toBe(tree);
    expect(groupNodes(tree, "root", 0, 5)).toBe(tree);
    expect(groupNodes(tree, "missing", 0, 1)).toBe(tree);
  });
});
