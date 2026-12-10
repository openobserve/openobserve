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
  buildConditionsFilter,
  buildFieldFilter,
  buildFieldSearchSql,
  buildFieldStreamIndex,
  hasMixedTypes,
  isNumericField,
  streamsWithFields,
  type FieldOperator,
} from "./fieldFirstSearch";

describe("buildFieldStreamIndex", () => {
  const list = [
    {
      name: "nginx",
      schema: [
        { name: "_timestamp", type: "Int64" },
        { name: "_original", type: "Utf8" },
        { name: "_o2_id", type: "Int64" },
        { name: "_all_values", type: "Utf8" },
        { name: "status", type: "Int64" },
        { name: "trace_id", type: "Utf8" },
      ],
    },
    {
      name: "app",
      schema: [
        { name: "status", type: "Utf8" },
        { name: "trace_id", type: "Utf8" },
        { name: "trace_id", type: "Utf8" },
      ],
    },
    { name: "_o2_internal", is_internal: true, schema: [{ name: "trace_id", type: "Utf8" }] },
    { name: "no_schema" },
  ];

  it("maps each field to the user streams holding it, most widely shared first", () => {
    expect(buildFieldStreamIndex(list, "_timestamp")).toEqual([
      {
        name: "status",
        streams: [
          { stream: "app", type: "Utf8" },
          { stream: "nginx", type: "Int64" },
        ],
      },
      {
        name: "trace_id",
        streams: [
          { stream: "app", type: "Utf8" },
          { stream: "nginx", type: "Utf8" },
        ],
      },
    ]);
  });

  it("flags a field whose type differs between streams", () => {
    const [status, traceId] = buildFieldStreamIndex(list, "_timestamp");
    expect(hasMixedTypes(status)).toBe(true);
    expect(hasMixedTypes(traceId)).toBe(false);
  });
});

describe("buildFieldFilter", () => {
  const cond = (op: FieldOperator, value = "") => ({ field: "status", op, value });

  it("matches rows that have the field when no value is given", () => {
    expect(buildFieldFilter(cond("eq", "  "), false)).toBe("status IS NOT NULL");
  });

  it("builds each operator", () => {
    expect(buildFieldFilter(cond("eq", "500"), false)).toBe("status = '500'");
    expect(buildFieldFilter(cond("neq", "500"), false)).toBe("status != '500'");
    expect(buildFieldFilter(cond("contains", "50"), false)).toBe("str_match(status, '50')");
    expect(buildFieldFilter(cond("exists", "ignored"), false)).toBe("status IS NOT NULL");
    expect(buildFieldFilter(cond("missing"), false)).toBe("status IS NULL");
  });

  it("compares a numeric field without quotes and casts it for contains", () => {
    const numeric = { field: "status", value: "500", numeric: true };
    expect(buildFieldFilter({ ...numeric, op: "eq" }, false)).toBe("status = 500");
    expect(buildFieldFilter({ ...numeric, op: "neq" }, false)).toBe("status != 500");
    expect(buildFieldFilter({ ...numeric, op: "eq", value: "abc" }, false)).toBe("status = 'abc'");
    expect(buildFieldFilter({ ...numeric, op: "contains", value: "50" }, false)).toBe(
      "str_match(CAST(status AS VARCHAR), '50')",
    );
  });

  it("splits a quote that follows a backslash, as the search service expects", () => {
    const value = String.raw`a\'b`;
    expect(buildFieldFilter({ field: "msg", op: "eq", value }, false)).toBe(
      String.raw`msg = ('a\' || '''b')`,
    );
  });

  it("escapes single quotes in the value", () => {
    expect(buildFieldFilter({ field: "user", op: "eq", value: "o'brien" }, false)).toBe(
      "user = 'o''brien'",
    );
  });

  it("quotes an identifier that needs it only in SQL mode", () => {
    const condition = { field: "k8s-pod", op: "eq" as const, value: "a" };
    expect(buildFieldFilter(condition, true)).toBe(`"k8s-pod" = 'a'`);
    expect(buildFieldFilter(condition, false)).toBe("k8s-pod = 'a'");
  });
});

describe("streamsWithFields", () => {
  const index = [
    {
      name: "status",
      streams: [
        { stream: "app", type: "Utf8" },
        { stream: "nginx", type: "Int64" },
      ],
    },
    {
      name: "trace_id",
      streams: [
        { stream: "app", type: "Utf8" },
        { stream: "jobs", type: "Utf8" },
      ],
    },
  ];

  it("narrows to the streams holding every field", () => {
    expect(streamsWithFields(index, ["status", "trace_id"])).toEqual(["app"]);
  });

  it("lists every stream when no field is picked", () => {
    expect(streamsWithFields(index, [])).toEqual(["app", "jobs", "nginx"]);
  });
});

describe("buildConditionsFilter", () => {
  it("joins every condition with AND", () => {
    expect(
      buildConditionsFilter(
        [
          { field: "status", op: "eq", value: "500" },
          { field: "trace_id", op: "eq", value: "" },
        ],
        false,
      ),
    ).toBe("status = '500' AND trace_id IS NOT NULL");
  });
});

describe("buildFieldSearchSql", () => {
  const conditions = [
    { field: "status", op: "eq" as const, value: "500" },
    { field: "trace_id", op: "exists" as const, value: "" },
  ];

  it("builds one select for a single stream", () => {
    expect(buildFieldSearchSql(["app"], conditions)).toBe(
      `SELECT *\nFROM "app"\nWHERE status = '500'\n  AND trace_id IS NOT NULL`,
    );
  });

  it("unions one select per stream by column name", () => {
    expect(buildFieldSearchSql(["app", "nginx"], conditions.slice(0, 1))).toBe(
      `SELECT *\nFROM "app"\nWHERE status = '500'\nUNION ALL BY NAME\nSELECT *\nFROM "nginx"\nWHERE status = '500'`,
    );
  });
});

describe("isNumericField", () => {
  const of = (...types: string[]) => ({
    name: "f",
    streams: types.map((type, i) => ({ stream: `s${i}`, type })),
  });

  it("is numeric only when every stream stores a number", () => {
    expect(isNumericField(of("Int64", "Float64"))).toBe(true);
    expect(isNumericField(of("Int64", "Utf8"))).toBe(false);
    expect(isNumericField(of())).toBe(false);
  });
});

describe("buildFieldSearchSql edge cases", () => {
  it("doubles a double quote inside a stream name", () => {
    expect(buildFieldSearchSql(['we"ird'], [])).toBe(`SELECT *\nFROM "we""ird"`);
  });

  it("writes contains and is missing in SQL form", () => {
    expect(
      buildFieldSearchSql(
        ["app"],
        [
          { field: "msg", op: "contains", value: "timeout" },
          { field: "user", op: "missing", value: "" },
        ],
      ),
    ).toBe(`SELECT *\nFROM "app"\nWHERE str_match(msg, 'timeout')\n  AND user IS NULL`);
  });
});
