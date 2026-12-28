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

import { describe, it, expect } from "vitest";
import {
  appendSqlFilter,
  outerWhereSpan,
  replaceInOuterWhere,
  getFieldFromExpression,
  hasFieldCondition,
  removeFieldCondition,
  replaceExistingFieldCondition,
  splitUnion,
} from "./filterUtils";

// ---------------------------------------------------------------------------
// Helper: mirrors the fixed non-SQL watcher logic so integrated scenarios
// can be tested without mounting SearchBar.vue.
// ---------------------------------------------------------------------------
function applyFilterToQuery(currentQuery: string, filter: string): string {
  const fieldName = getFieldFromExpression(filter);
  if (fieldName && hasFieldCondition(currentQuery, fieldName)) {
    return replaceExistingFieldCondition(currentQuery, fieldName, filter);
  }
  return currentQuery.length === 0 ? filter : currentQuery + " and " + filter;
}

// ===========================================================================
// getFieldFromExpression
// ===========================================================================
describe("getFieldFromExpression", () => {
  it("should extract field name from a simple include expression", () => {
    expect(getFieldFromExpression("status = 'error'")).toBe("status");
  });

  it("should extract field name from a simple exclude expression", () => {
    expect(getFieldFromExpression("status != 'error'")).toBe("status");
  });

  it("should extract field name from a null-check include (is null)", () => {
    expect(getFieldFromExpression("status is null")).toBe("status");
  });

  it("should extract field name from a null-check exclude (is not null)", () => {
    expect(getFieldFromExpression("status is not null")).toBe("status");
  });

  it("should extract field name from a parenthesized multi-value group", () => {
    expect(getFieldFromExpression("(status = 'error' OR status = 'warning')")).toBe("status");
  });

  it("should extract field name from a SQL stream-prefixed expression", () => {
    expect(getFieldFromExpression("\"my_stream\".status = 'error'")).toBe("status");
  });

  it("should extract field name from a numeric value expression", () => {
    expect(getFieldFromExpression("count = 42")).toBe("count");
  });

  it("should extract field name from a boolean expression", () => {
    expect(getFieldFromExpression("active is true")).toBe("active");
  });

  it("should return null for an empty string", () => {
    expect(getFieldFromExpression("")).toBeNull();
  });

  it("should return null for a string without an operator", () => {
    expect(getFieldFromExpression("just_a_word")).toBeNull();
  });

  it.each([
    [`"k8s-pod" = 'a'`, "k8s-pod"],
    [`("k8s-pod" = 'a' OR "k8s-pod" = 'b')`, "k8s-pod"],
    [`k8s-pod = 'a'`, "k8s-pod"],
    [`a.b = 'x'`, "a.b"],
    [`"a.b" != 'x'`, "a.b"],
    [`"s"."k8s-pod" = 'a'`, "k8s-pod"],
    [`(("s"."a.b" = 'x' OR "s"."a.b" is null))`, "a.b"],
    [`"s".level = 'a'`, "level"],
    [`"say ""hi""" = 'a'`, 'say "hi"'],
  ])("reads the field of %s", (expression, field) => {
    expect(getFieldFromExpression(expression)).toBe(field);
  });

  it("re-picking a dash field replaces its condition instead of adding one", () => {
    expect(applyFilterToQuery(`"k8s-pod" = 'a' and level = 'x'`, `"k8s-pod" = 'b'`)).toBe(
      `"k8s-pod" = 'b' and level = 'x'`,
    );
  });

  it("does not read a field from a function call or a range", () => {
    expect(getFieldFromExpression("match_all('a = b')")).toBeNull();
    expect(getFieldFromExpression("axis > 1")).toBeNull();
  });
});

// ===========================================================================
// hasFieldCondition
// ===========================================================================
describe("hasFieldCondition", () => {
  it("should return true when a single include condition exists", () => {
    expect(hasFieldCondition("status = 'error'", "status")).toBe(true);
  });

  it("should return true when a single exclude condition exists", () => {
    expect(hasFieldCondition("status != 'error'", "status")).toBe(true);
  });

  it("should return true when a null-check condition exists", () => {
    expect(hasFieldCondition("status is null", "status")).toBe(true);
  });

  it("should return true when a multi-value group exists for the field", () => {
    expect(hasFieldCondition("(status = 'error' OR status = 'warning')", "status")).toBe(true);
  });

  it("should return true when the field appears within a larger query", () => {
    expect(hasFieldCondition("level = 'info' and status = 'error'", "status")).toBe(true);
  });

  it("should return false when the field is not present in the query", () => {
    expect(hasFieldCondition("level = 'info'", "status")).toBe(false);
  });

  it("should return false for an empty query string", () => {
    expect(hasFieldCondition("", "status")).toBe(false);
  });

  it("should return false when only unrelated fields are present", () => {
    expect(hasFieldCondition("level = 'warn' and severity = 'high'", "status")).toBe(false);
  });

  it("should return true for numeric value conditions", () => {
    expect(hasFieldCondition("count = 42", "count")).toBe(true);
  });
});

// ===========================================================================
// replaceExistingFieldCondition
// ===========================================================================
describe("replaceExistingFieldCondition", () => {
  it("should replace an existing include condition with a different value", () => {
    const result = replaceExistingFieldCondition(
      "status = 'error'",
      "status",
      "status = 'warning'",
    );
    expect(result).toBe("status = 'warning'");
  });

  it("should replace an existing include condition with the same value (key bug scenario)", () => {
    // Before the fix, calling include on the same value twice would cause the
    // replaced string to equal the original, making the caller think no match
    // was found and appending — producing "status = 'error' and status = 'error'".
    // replaceExistingFieldCondition itself returns the correct string; the bug
    // was in the caller deciding whether a match was found.
    const result = replaceExistingFieldCondition("status = 'error'", "status", "status = 'error'");
    // The result is the same string — hasFieldCondition must be used by the
    // caller to know a replacement was appropriate (i.e. do NOT append).
    expect(result).toBe("status = 'error'");
  });

  it("should replace an include condition with an exclude condition for the same field", () => {
    const result = replaceExistingFieldCondition("status = 'error'", "status", "status != 'error'");
    expect(result).toBe("status != 'error'");
  });

  it("should replace an exclude condition with an include condition for the same field", () => {
    const result = replaceExistingFieldCondition(
      "status != 'warning'",
      "status",
      "status = 'warning'",
    );
    expect(result).toBe("status = 'warning'");
  });

  it("should replace a multi-value group with a single condition", () => {
    const result = replaceExistingFieldCondition(
      "(status = 'error' OR status = 'warning')",
      "status",
      "status = 'critical'",
    );
    expect(result).toBe("status = 'critical'");
  });

  it("should replace a single condition with a multi-value group", () => {
    const result = replaceExistingFieldCondition(
      "status = 'error'",
      "status",
      "(status = 'error' OR status = 'warning')",
    );
    expect(result).toBe("(status = 'error' OR status = 'warning')");
  });

  it("should replace only the target field and preserve unrelated conditions", () => {
    const result = replaceExistingFieldCondition(
      "level = 'info' and status = 'error'",
      "status",
      "status = 'warning'",
    );
    expect(result).toBe("level = 'info' and status = 'warning'");
  });

  it("should return the original query when the field is not found", () => {
    const original = "level = 'info'";
    const result = replaceExistingFieldCondition(original, "status", "status = 'error'");
    expect(result).toBe(original);
  });

  it("should replace a multi-value exclude group with a new expression", () => {
    const result = replaceExistingFieldCondition(
      "(status != 'error' AND status != 'warning')",
      "status",
      "status != 'critical'",
    );
    expect(result).toBe("status != 'critical'");
  });

  it("should handle null-check conditions", () => {
    const result = replaceExistingFieldCondition("status is null", "status", "status = 'active'");
    expect(result).toBe("status = 'active'");
  });
});

// ===========================================================================
// Integrated include/exclude watcher behavior (via applyFilterToQuery)
//
// These tests document the expected end-to-end behavior when a user clicks
// Include or Exclude on a field value in the IndexList panel.
// ===========================================================================
describe("include/exclude filter deduplication (watcher behavior)", () => {
  describe("include operation", () => {
    it("should add a filter when the query is empty", () => {
      const result = applyFilterToQuery("", "status = 'error'");
      expect(result).toBe("status = 'error'");
    });

    it("should append when no existing condition for the field exists", () => {
      const result = applyFilterToQuery("level = 'info'", "status = 'error'");
      expect(result).toBe("level = 'info' and status = 'error'");
    });

    it("should REPLACE not APPEND when include is applied twice with the same value", () => {
      // First include
      let query = applyFilterToQuery("", "status = 'error'");
      expect(query).toBe("status = 'error'");

      // Second include with same value — must replace, not duplicate
      query = applyFilterToQuery(query, "status = 'error'");
      expect(query).toBe("status = 'error'");
      expect(query).not.toContain("status = 'error' and status = 'error'");
    });

    it("should REPLACE when include is applied with a different value for the same field", () => {
      let query = applyFilterToQuery("", "status = 'error'");
      query = applyFilterToQuery(query, "status = 'warning'");
      expect(query).toBe("status = 'warning'");
    });

    it("should REPLACE an exclude condition when include is applied for the same field", () => {
      let query = applyFilterToQuery("", "status != 'error'");
      expect(query).toBe("status != 'error'");

      query = applyFilterToQuery(query, "status = 'error'");
      expect(query).toBe("status = 'error'");
      expect(query).not.toContain("status != 'error'");
    });

    it("should not affect unrelated field conditions when replacing", () => {
      let query = applyFilterToQuery("", "level = 'info'");
      query = applyFilterToQuery(query, "status = 'error'");
      query = applyFilterToQuery(query, "status = 'warning'");
      expect(query).toBe("level = 'info' and status = 'warning'");
    });
  });

  describe("exclude operation", () => {
    it("should add an exclude filter when the query is empty", () => {
      const result = applyFilterToQuery("", "status != 'error'");
      expect(result).toBe("status != 'error'");
    });

    it("should append exclude when no existing condition for the field exists", () => {
      const result = applyFilterToQuery("level = 'info'", "status != 'error'");
      expect(result).toBe("level = 'info' and status != 'error'");
    });

    it("should REPLACE not APPEND when exclude is applied twice with the same value", () => {
      // First exclude
      let query = applyFilterToQuery("", "status != 'error'");
      expect(query).toBe("status != 'error'");

      // Second exclude with same value — must replace, not duplicate
      query = applyFilterToQuery(query, "status != 'error'");
      expect(query).toBe("status != 'error'");
      expect(query).not.toContain("status != 'error' and status != 'error'");
    });

    it("should REPLACE when exclude is applied with a different value for the same field", () => {
      let query = applyFilterToQuery("", "status != 'error'");
      query = applyFilterToQuery(query, "status != 'warning'");
      expect(query).toBe("status != 'warning'");
    });

    it("should REPLACE an include condition when exclude is applied for the same field", () => {
      let query = applyFilterToQuery("", "status = 'error'");
      expect(query).toBe("status = 'error'");

      query = applyFilterToQuery(query, "status != 'error'");
      expect(query).toBe("status != 'error'");
      expect(query).not.toContain("status = 'error'");
    });
  });

  describe("multi-value select (include/exclude multiple values)", () => {
    it("should add a multi-value include group when query is empty", () => {
      const result = applyFilterToQuery("", "(status = 'error' OR status = 'warning')");
      expect(result).toBe("(status = 'error' OR status = 'warning')");
    });

    it("should REPLACE existing single include when multi-value group is applied", () => {
      let query = applyFilterToQuery("", "status = 'error'");
      query = applyFilterToQuery(query, "(status = 'error' OR status = 'warning')");
      expect(query).toBe("(status = 'error' OR status = 'warning')");
      expect(query).not.toContain("status = 'error' and");
    });

    it("should REPLACE not APPEND when the same multi-value group is applied again", () => {
      let query = applyFilterToQuery("", "(status = 'error' OR status = 'warning')");
      query = applyFilterToQuery(query, "(status = 'error' OR status = 'warning')");
      expect(query).toBe("(status = 'error' OR status = 'warning')");
    });

    it("should REPLACE existing multi-value group with single include", () => {
      let query = applyFilterToQuery("", "(status = 'error' OR status = 'warning')");
      query = applyFilterToQuery(query, "status = 'critical'");
      expect(query).toBe("status = 'critical'");
    });

    it("should add a multi-value exclude group when query is empty", () => {
      const result = applyFilterToQuery("", "(status != 'error' AND status != 'warning')");
      expect(result).toBe("(status != 'error' AND status != 'warning')");
    });

    it("should REPLACE not APPEND when the same multi-value exclude group is applied again", () => {
      let query = applyFilterToQuery("", "(status != 'error' AND status != 'warning')");
      query = applyFilterToQuery(query, "(status != 'error' AND status != 'warning')");
      expect(query).toBe("(status != 'error' AND status != 'warning')");
    });
  });

  describe("null value handling", () => {
    it("should add a null include filter when query is empty", () => {
      const result = applyFilterToQuery("", "status is null");
      expect(result).toBe("status is null");
    });

    it("should REPLACE null include with a value include for the same field", () => {
      let query = applyFilterToQuery("", "status is null");
      query = applyFilterToQuery(query, "status = 'error'");
      expect(query).toBe("status = 'error'");
      expect(query).not.toContain("is null");
    });

    it("should REPLACE not APPEND when null include is applied twice", () => {
      let query = applyFilterToQuery("", "status is null");
      query = applyFilterToQuery(query, "status is null");
      expect(query).toBe("status is null");
      expect(query).not.toContain("status is null and status is null");
    });
  });
});

describe("values with embedded quotes and replacement tokens (issue 11966)", () => {
  const jsonValue = `{"sql":"where http_body = ''x'' and a = ''y''"}`;

  it("replaces a whole condition whose value has doubled quotes, leaving no residue", () => {
    const query = `http_body = '${jsonValue}'`;
    expect(replaceExistingFieldCondition(query, "http_body", "http_body = 'z'")).toBe(
      "http_body = 'z'",
    );
  });

  it("replaces a multi-value group whose values have doubled quotes", () => {
    const query = `(http_body = '${jsonValue}' OR http_body = 'b''c')`;
    expect(replaceExistingFieldCondition(query, "http_body", "http_body = 'z'")).toBe(
      "http_body = 'z'",
    );
  });

  it("inserts the new expression literally when it contains $ replacement tokens", () => {
    const expr = "http_body = 'cost $& and $` and $'' and $1'";
    expect(replaceExistingFieldCondition("http_body = 'a'", "http_body", expr)).toBe(expr);
  });
});

describe("removeFieldCondition with brackets", () => {
  it("removes only the field's comparison inside a group and keeps the rest", () => {
    expect(removeFieldCondition("svc = 'c' AND (code = '500' OR level = 'error')", "code")).toBe(
      "svc = 'c' AND (level = 'error')",
    );
  });
});

describe("removeFieldCondition with AND inside a quoted value (issue 11966)", () => {
  it("removes only the target condition and keeps a quoted ' and ' intact", () => {
    expect(removeFieldCondition("a = 'x and y' AND b = '1'", "b")).toBe("a = 'x and y'");
    expect(removeFieldCondition("a = 'x and y' AND b = '1'", "a")).toBe("b = '1'");
  });
});

describe("a field whose name ends another field's name", () => {
  it("does not see a condition on db_operation_name as one on operation_name", () => {
    expect(hasFieldCondition("db_operation_name = 'SELECT'", "operation_name")).toBe(false);
    expect(hasFieldCondition(`"qa".db_operation_name = 'SELECT'`, "operation_name")).toBe(false);
  });

  it("adds an include next to the longer field's condition", () => {
    expect(applyFilterToQuery("db_operation_name = 'SELECT'", "operation_name = 'GET /'")).toBe(
      "db_operation_name = 'SELECT' and operation_name = 'GET /'",
    );
  });

  it("adds an exclude next to the longer field's condition", () => {
    expect(applyFilterToQuery("db_operation_name = 'SELECT'", "operation_name != 'GET /'")).toBe(
      "db_operation_name = 'SELECT' and operation_name != 'GET /'",
    );
  });

  it("adds a multi-value include and exclude group next to the longer field's condition", () => {
    const include = "(operation_name = 'GET /' OR operation_name = 'POST /')";
    const exclude = "(operation_name != 'GET /' AND operation_name != 'POST /')";
    expect(applyFilterToQuery("db_operation_name = 'SELECT'", include)).toBe(
      `db_operation_name = 'SELECT' and ${include}`,
    );
    expect(applyFilterToQuery("db_operation_name = 'SELECT'", exclude)).toBe(
      `db_operation_name = 'SELECT' and ${exclude}`,
    );
  });

  it("leaves the longer field's multi-value group intact", () => {
    const group = "(db_operation_name = 'SELECT' OR db_operation_name = 'INSERT')";
    expect(applyFilterToQuery(group, "operation_name = 'GET /'")).toBe(
      `${group} and operation_name = 'GET /'`,
    );
  });

  it("still replaces the exact field's condition and keeps the longer field's", () => {
    expect(
      applyFilterToQuery(
        "db_operation_name = 'SELECT' and operation_name = 'POST /'",
        "operation_name = 'GET /'",
      ),
    ).toBe("db_operation_name = 'SELECT' and operation_name = 'GET /'");
    expect(
      applyFilterToQuery(
        "(db_operation_name = 'SELECT' OR db_operation_name = 'INSERT') and operation_name = 'POST /'",
        "(operation_name = 'GET /' OR operation_name = 'PUT /')",
      ),
    ).toBe(
      "(db_operation_name = 'SELECT' OR db_operation_name = 'INSERT') and (operation_name = 'GET /' OR operation_name = 'PUT /')",
    );
  });

  it("handles stream-qualified fields", () => {
    expect(
      applyFilterToQuery(`"qa".db_operation_name = 'SELECT'`, `"qa".operation_name = 'GET /'`),
    ).toBe(`"qa".db_operation_name = 'SELECT' and "qa".operation_name = 'GET /'`);
    expect(
      applyFilterToQuery(
        `"qa".db_operation_name = 'SELECT' and "qa".operation_name = 'POST /'`,
        `"qa".operation_name = 'GET /'`,
      ),
    ).toBe(`"qa".db_operation_name = 'SELECT' and "qa".operation_name = 'GET /'`);
  });

  it("keeps null, number and boolean conditions on the longer field", () => {
    expect(applyFilterToQuery("http_status = 500 and status is null", "status = 'ok'")).toBe(
      "http_status = 500 and status = 'ok'",
    );
    expect(applyFilterToQuery("is_enabled = true and enabled = true", "enabled = false")).toBe(
      "is_enabled = true and enabled = false",
    );
  });

  it("replaces only the exact field when called directly", () => {
    expect(
      replaceExistingFieldCondition(
        "username = 'bob' and name = 'al'",
        "name",
        "(name = 'al' OR name = 'eve')",
      ),
    ).toBe("username = 'bob' and (name = 'al' OR name = 'eve')");
  });
});

describe("appendSqlFilter", () => {
  const f = "svc_name = 'alpha'";
  const base = `SELECT * FROM "qb_logs"`;
  const or = "level = 'error' OR level = 'warn'";

  it("brackets a top-level OR before AND", () => {
    expect(appendSqlFilter(`${base} WHERE ${or}`, f)).toBe(`${base} WHERE (${or}) AND ${f}`);
  });

  it.each([
    ["ORDER BY _timestamp DESC", "ORDER BY _timestamp DESC"],
    ["LIMIT 10", "LIMIT 10"],
    ["GROUP BY level", "GROUP BY level"],
    ["group by level having count(*) > 1", "group by level having count(*) > 1"],
    ["ORDER BY a LIMIT 5 OFFSET 2", "ORDER BY a LIMIT 5 OFFSET 2"],
    ["OFFSET 2", "OFFSET 2"],
  ])("brackets the OR and keeps trailing %s", (tail, expectedTail) => {
    expect(appendSqlFilter(`${base} WHERE ${or} ${tail}`, f)).toBe(
      `${base} WHERE (${or}) AND ${f} ${expectedTail}`,
    );
  });

  it("adds WHERE when there is none, before a trailing clause", () => {
    expect(appendSqlFilter(base, f)).toBe(`${base} where ${f}`);
    expect(appendSqlFilter(`${base} ORDER BY a`, f)).toBe(`${base} where ${f} ORDER BY a`);
  });

  it("does not bracket AND-only conditions", () => {
    expect(appendSqlFilter(`${base} WHERE a = 1 AND b = 2`, f)).toBe(
      `${base} WHERE a = 1 AND b = 2 AND ${f}`,
    );
  });

  it("does not re-bracket an already bracketed expression or nested OR", () => {
    expect(appendSqlFilter(`${base} WHERE (${or})`, f)).toBe(`${base} WHERE (${or}) AND ${f}`);
    expect(appendSqlFilter(`${base} WHERE a = 1 AND (b = 1 OR b = 2)`, f)).toBe(
      `${base} WHERE a = 1 AND (b = 1 OR b = 2) AND ${f}`,
    );
  });

  it("ignores OR and keywords inside quoted literals", () => {
    expect(appendSqlFilter(`${base} WHERE msg = 'a OR b'`, f)).toBe(
      `${base} WHERE msg = 'a OR b' AND ${f}`,
    );
    expect(appendSqlFilter(`${base} WHERE msg = 'order by x'`, f)).toBe(
      `${base} WHERE msg = 'order by x' AND ${f}`,
    );
  });

  it("ignores keywords inside comments, escaped quotes and quoted identifiers", () => {
    expect(appendSqlFilter(`${base} WHERE a = 1 /* order by x */`, f)).toBe(
      `${base} WHERE a = 1 AND ${f} /* order by x */`,
    );
    expect(appendSqlFilter(`${base} WHERE a = 1 /* ( */ ORDER BY a`, f)).toBe(
      `${base} WHERE a = 1 AND ${f} /* ( */ ORDER BY a`,
    );
    expect(appendSqlFilter(`${base} WHERE msg = 'it''s limit 5 or x'`, f)).toBe(
      `${base} WHERE msg = 'it''s limit 5 or x' AND ${f}`,
    );
    expect(appendSqlFilter(`${base} WHERE "limit" = 1 AND order_by_col = 2`, f)).toBe(
      `${base} WHERE "limit" = 1 AND order_by_col = 2 AND ${f}`,
    );
  });

  it("matches keywords case-insensitively across newlines", () => {
    expect(appendSqlFilter(`${base}\nwhere a = 1\nor b = 2\norder\nby a`, f)).toBe(
      `${base}\nwhere (a = 1\nor b = 2) AND ${f} order\nby a`,
    );
  });

  it("keeps offsets right for leading whitespace and indented UNION branches", () => {
    expect(appendSqlFilter(`  ${base} WHERE ${or}`, f)).toBe(`  ${base} WHERE (${or}) AND ${f}`);
    expect(appendSqlFilter(`\t\n${base} WHERE ${or} LIMIT 1`, f)).toBe(
      `\t\n${base} WHERE (${or}) AND ${f} LIMIT 1`,
    );
    expect(appendSqlFilter(`\n  ${base} WHERE a = 1`, f)).toBe(`\n  ${base} WHERE a = 1 AND ${f}`);
  });

  it("keeps a trailing comment after the appended filter", () => {
    expect(appendSqlFilter(`${base} WHERE ${or} -- note`, f)).toBe(
      `${base} WHERE (${or}) AND ${f} -- note`,
    );
    expect(appendSqlFilter(`${base} WHERE a = 1 -- note`, f)).toBe(
      `${base} WHERE a = 1 AND ${f} -- note`,
    );
    expect(appendSqlFilter(`${base} WHERE ${or} /* note */`, f)).toBe(
      `${base} WHERE (${or}) AND ${f} /* note */`,
    );
    expect(appendSqlFilter(`${base} -- note`, f)).toBe(`${base} where ${f} -- note`);
    expect(appendSqlFilter(`${base} WHERE ${or} -- note\nORDER BY a`, f)).toBe(
      `${base} WHERE (${or}) AND ${f} -- note\nORDER BY a`,
    );
  });

  it("works for Exclude filters", () => {
    expect(appendSqlFilter(`${base} WHERE ${or}`, "svc_name != 'alpha'")).toBe(
      `${base} WHERE (${or}) AND svc_name != 'alpha'`,
    );
  });

  it("does not touch a WHERE inside a subquery or CTE", () => {
    expect(
      appendSqlFilter(`WITH x AS (SELECT * FROM t WHERE a = 1 OR b = 2) SELECT * FROM x`, f),
    ).toBe(`WITH x AS (SELECT * FROM t WHERE a = 1 OR b = 2) SELECT * FROM x where ${f}`);
    expect(
      appendSqlFilter(`SELECT * FROM (SELECT * FROM t WHERE a = 1 OR b = 2 LIMIT 5) ORDER BY a`, f),
    ).toBe(`SELECT * FROM (SELECT * FROM t WHERE a = 1 OR b = 2 LIMIT 5) where ${f} ORDER BY a`);
  });
});

describe("replaceInOuterWhere", () => {
  const swap = (piece: string) =>
    piece.includes("a = 1") ? piece.replace("a = 1", "a = 9") : null;

  it("skips sub-selects and string literals", () => {
    expect(
      replaceInOuterWhere("SELECT 1 FROM t WHERE x IN (SELECT 1 FROM u WHERE a = 1)", swap),
    ).toBeNull();
    expect(replaceInOuterWhere("SELECT 1 FROM t WHERE m = 'a = 1'", swap)).toBeNull();
    expect(replaceInOuterWhere("SELECT 1 FROM t WHERE m = 'a = 1' AND a = 1", swap)).toBe(
      "SELECT 1 FROM t WHERE m = 'a = 1' AND a = 9",
    );
  });

  it("ignores a comment and stops at the next clause", () => {
    expect(replaceInOuterWhere("SELECT 1 FROM t WHERE b = 2 /* a = 1 */", swap)).toBeNull();
    expect(replaceInOuterWhere("SELECT 1 FROM t WHERE b = 2 ORDER BY a = 1", swap)).toBeNull();
    expect(replaceInOuterWhere("SELECT 1 FROM t", swap)).toBeNull();
  });
});

describe("appendSqlFilter trailing line break", () => {
  it("keeps the newline after a trailing line comment", () => {
    expect(appendSqlFilter("SELECT 1 FROM t WHERE a = 1 -- c\n", "b = 2")).toBe(
      "SELECT 1 FROM t WHERE a = 1 AND b = 2 -- c\n",
    );
    expect(appendSqlFilter("SELECT 1 FROM t -- c\n", "b = 2")).toBe(
      "SELECT 1 FROM t where b = 2 -- c\n",
    );
  });
});

describe("splitUnion", () => {
  it("splits at UNION and UNION ALL and keeps each operator", () => {
    expect(splitUnion("select 1 union select 2 UNION ALL select 3")).toEqual({
      parts: ["select 1 ", " select 2 ", " select 3"],
      ops: ["UNION", "UNION ALL"],
    });
  });

  it("returns the query whole when there is no UNION", () => {
    expect(splitUnion("select * from t")).toEqual({ parts: ["select * from t"], ops: [] });
  });

  it("ignores a UNION inside a string literal, a quoted name, a comment or brackets", () => {
    for (const sql of [
      "select * from t where note = 'a union b'",
      "select * from t where note = 'it''s a union all'",
      'select "union" from t',
      "select * from t -- union select 2",
      "select * from t /* union */ where x = 1",
      "select * from t where x in (select 1 union select 2)",
      "select 1 as reunion, unionized from t",
    ]) {
      expect(splitUnion(sql)).toEqual({ parts: [sql], ops: [] });
    }
  });

  it("keeps UNION ALL BY NAME's trailing words with the next branch", () => {
    expect(splitUnion('select * from "a" UNION ALL BY NAME select * from "b"')).toEqual({
      parts: ['select * from "a" ', ' BY NAME select * from "b"'],
      ops: ["UNION ALL"],
    });
  });
});

describe("a field's included and excluded values in one group (U6)", () => {
  const mixed = "((level = 'a' OR level = 'b') AND level != 'c')";

  it("reads the field from the nested group", () => {
    expect(getFieldFromExpression(mixed)).toBe("level");
  });

  it("finds and replaces the whole group, whichever form held the field before", () => {
    const base = "code = 1 AND (level = 'a' OR level = 'b') AND host = 'x'";
    const withMixed = applyFilterToQuery(base, mixed);
    expect(withMixed).toBe(`code = 1 AND ${mixed} AND host = 'x'`);
    expect(hasFieldCondition(withMixed, "level")).toBe(true);
    expect(applyFilterToQuery(withMixed, "level = 'a'")).toBe(
      "code = 1 AND level = 'a' AND host = 'x'",
    );
    expect(applyFilterToQuery(withMixed, "(level != 'c' AND level != 'd')")).toBe(
      "code = 1 AND (level != 'c' AND level != 'd') AND host = 'x'",
    );
  });

  it("removes the whole group and keeps the other conditions", () => {
    expect(removeFieldCondition(`code = 1 AND ${mixed}`, "level")).toBe("code = 1");
  });
  it("replaces and removes the null-safe form as one group", () => {
    const safe = "((level = 'a' OR level is null) AND (level != 'c' OR level is null))";
    const withSafe = applyFilterToQuery(`code = 1 AND ${mixed}`, safe);
    expect(withSafe).toBe(`code = 1 AND ${safe}`);
    expect(removeFieldCondition(withSafe, "level")).toBe("code = 1");
  });
});

describe("columns named offset and limit", () => {
  const f = "level = 'error'";

  it.each(["offset", "limit"])("adds WHERE after FROM when %s is selected", (col) => {
    expect(appendSqlFilter(`SELECT ${col}, count(*) FROM t GROUP BY ${col}`, f)).toBe(
      `SELECT ${col}, count(*) FROM t where ${f} GROUP BY ${col}`,
    );
  });

  it.each(["offset", "limit"])("keeps a condition on %s inside the WHERE", (col) => {
    expect(appendSqlFilter(`SELECT * FROM t WHERE a = 1 AND ${col} > 5 LIMIT 10`, f)).toBe(
      `SELECT * FROM t WHERE a = 1 AND ${col} > 5 AND ${f} LIMIT 10`,
    );
  });

  it.each(["LIMIT ALL", "LIMIT $n", "LIMIT(10)", "OFFSET\n5"])(
    "still ends the WHERE at %s",
    (tail) => {
      expect(appendSqlFilter(`SELECT * FROM t WHERE a = 1 ${tail}`, f)).toBe(
        `SELECT * FROM t WHERE a = 1 AND ${f} ${tail}`,
      );
    },
  );
});

describe("outerWhereSpan", () => {
  it("spans the outer conditions, skipping a keyword in a literal and a sub-select", () => {
    const sql = `SELECT * FROM t WHERE m = 'no limit' AND id IN (SELECT id FROM u WHERE a = 1) ORDER BY b`;
    const span = outerWhereSpan(sql)!;
    expect(sql.slice(span.keyword, span.start)).toBe("WHERE");
    expect(sql.slice(span.start, span.end).trim()).toBe(
      "m = 'no limit' AND id IN (SELECT id FROM u WHERE a = 1)",
    );
  });

  it("is null without a WHERE", () => {
    expect(outerWhereSpan("SELECT * FROM t ORDER BY a")).toBeNull();
  });
});

describe("re-picking a field by where its name stands", () => {
  it("leaves t.level alone, which names level in table t", () => {
    expect(hasFieldCondition("t.level = 'info'", "level")).toBe(false);
    expect(applyFilterToQuery("t.level = 'info'", "level = 'warn'")).toBe(
      "t.level = 'info' and level = 'warn'",
    );
  });

  it("reads a bare dotted name as one field", () => {
    expect(getFieldFromExpression("a.b = 'y'")).toBe("a.b");
    expect(applyFilterToQuery("a.b = 'x' and c = 1", "a.b = 'y'")).toBe("a.b = 'y' and c = 1");
  });

  it("swaps a filter that is only the field's unbracketed conditions whole", () => {
    expect(applyFilterToQuery("level = 'a' OR level <> 'b'", "(level = 'a' OR level = 'c')")).toBe(
      "(level = 'a' OR level = 'c')",
    );
  });
});
