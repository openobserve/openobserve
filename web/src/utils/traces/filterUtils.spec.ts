// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";
import { Parser } from "@openobserve/node-sql-parser/build/datafusionsql";

import {
  getFieldFromExpression,
  replaceExistingFieldCondition,
  applyFilterTerm,
  buildFilterTerm,
  mergeFilterTerm,
  mergePendingFilters,
  removeFieldCondition,
  isRequiredCondition,
  dropDanglingConnectors,
  removeRequiredCondition,
} from "./filterUtils";

// ---------------------------------------------------------------------------
// getFieldFromExpression
// ---------------------------------------------------------------------------

describe("getFieldFromExpression", () => {
  describe("plain field expressions", () => {
    it("should extract field name from equality expression", () => {
      expect(getFieldFromExpression("status='active'")).toBe("status");
    });

    it("should extract field name from not-equal expression", () => {
      expect(getFieldFromExpression("status!='inactive'")).toBe("status");
    });

    it("should extract field name from greater-than expression", () => {
      expect(getFieldFromExpression("duration>100")).toBe("duration");
    });

    it("should extract field name from less-than expression", () => {
      expect(getFieldFromExpression("duration<500")).toBe("duration");
    });

    it("should extract field name from greater-than-or-equal expression", () => {
      expect(getFieldFromExpression("duration>=100")).toBe("duration");
    });

    it("should extract field name from less-than-or-equal expression", () => {
      expect(getFieldFromExpression("duration<=500")).toBe("duration");
    });

    it("should extract field name from IS expression", () => {
      expect(getFieldFromExpression("error_code is null")).toBe("error_code");
    });

    it("should extract field name with leading whitespace", () => {
      expect(getFieldFromExpression("  service_name='web'")).toBe("service_name");
    });
  });

  describe("parenthesized multi-value groups", () => {
    it("should extract field name from parenthesized OR group", () => {
      expect(getFieldFromExpression("(status='active' OR status='pending')")).toBe("status");
    });

    it("should extract field name from parenthesized AND group", () => {
      expect(getFieldFromExpression("(status='active' AND status='ok')")).toBe("status");
    });

    it("should strip leading parenthesis and whitespace before matching", () => {
      expect(getFieldFromExpression("( env='prod' OR env='staging')")).toBe("env");
    });
  });

  describe("quoted table-prefixed fields", () => {
    it("should extract field name from double-quoted table.field expression", () => {
      expect(getFieldFromExpression('"spans"."status"=\'ok\'')).toBe("status");
    });

    it("should extract field name from table.field IS expression", () => {
      expect(getFieldFromExpression('"spans"."error" is null')).toBe("error");
    });
  });

  describe("names with any characters", () => {
    it.each([
      [`"k8s-pod"='a'`, "k8s-pod"],
      [`("k8s-pod"='a' OR "k8s-pod"='b')`, "k8s-pod"],
      [`k8s-pod='a'`, "k8s-pod"],
      [`a.b>=10`, "a.b"],
      [`"s"."k8s-pod"='a'`, "k8s-pod"],
      [`"s".status='ok'`, "status"],
    ])("reads the field of %s", (expression, field) => {
      expect(getFieldFromExpression(expression)).toBe(field);
    });
  });

  describe("no match cases", () => {
    it("should return null for an empty string", () => {
      expect(getFieldFromExpression("")).toBeNull();
    });

    it("should return null for a plain value with no operator", () => {
      expect(getFieldFromExpression("active")).toBeNull();
    });

    it("should return null for a quoted string with no operator", () => {
      expect(getFieldFromExpression("'some value'")).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// replaceExistingFieldCondition
// ---------------------------------------------------------------------------

describe("replaceExistingFieldCondition", () => {
  describe("single condition replacement", () => {
    it("should replace a single equality condition", () => {
      const result = replaceExistingFieldCondition("status='active'", "status", "status='pending'");
      expect(result).toBe("status='pending'");
    });

    it("should replace a single not-equal condition", () => {
      const result = replaceExistingFieldCondition(
        "status!='inactive'",
        "status",
        "status='active'",
      );
      expect(result).toBe("status='active'");
    });

    it("should replace a condition embedded in a larger query", () => {
      const result = replaceExistingFieldCondition(
        "env='prod' and status='active'",
        "status",
        "status='error'",
      );
      expect(result).toBe("env='prod' and status='error'");
    });

    it("should be case-insensitive when matching the field name", () => {
      const result = replaceExistingFieldCondition("STATUS='active'", "STATUS", "STATUS='pending'");
      expect(result).toBe("STATUS='pending'");
    });

    it("should replace a condition with a numeric value", () => {
      const result = replaceExistingFieldCondition("code=200", "code", "code=404");
      expect(result).toBe("code=404");
    });

    it("should replace a condition with a null value", () => {
      const result = replaceExistingFieldCondition(
        "error_code is null",
        "error_code",
        "error_code is not null",
      );
      expect(result).toBe("error_code is not null");
    });

    it("should replace a condition with a boolean value", () => {
      const result = replaceExistingFieldCondition("is_error=true", "is_error", "is_error=false");
      expect(result).toBe("is_error=false");
    });
  });

  describe("parenthesized multi-value group replacement", () => {
    it("should replace a parenthesized OR group", () => {
      const result = replaceExistingFieldCondition(
        "(status='active' OR status='pending')",
        "status",
        "status='error'",
      );
      expect(result).toBe("status='error'");
    });

    it("should replace a parenthesized AND group", () => {
      const result = replaceExistingFieldCondition(
        "(status='active' AND status='pending')",
        "status",
        "status='ok'",
      );
      expect(result).toBe("status='ok'");
    });

    it("should replace a multi-value group embedded in a larger query", () => {
      const result = replaceExistingFieldCondition(
        "env='prod' and (status='a' OR status='b')",
        "status",
        "status='c'",
      );
      expect(result).toBe("env='prod' and status='c'");
    });
  });

  describe("range condition replacement", () => {
    it("should replace a range condition (>= AND <=)", () => {
      const result = replaceExistingFieldCondition(
        "duration>=100 AND duration<=500",
        "duration",
        "duration>=200 AND duration<=800",
      );
      expect(result).toBe("duration>=200 AND duration<=800");
    });

    it("should replace a range condition with lowercase and", () => {
      const result = replaceExistingFieldCondition(
        "duration>=100 and duration<=500",
        "duration",
        "duration>=0 and duration<=1000",
      );
      expect(result).toBe("duration>=0 and duration<=1000");
    });
  });

  describe("no match — returns null", () => {
    it("should return null when the field is not present in the query", () => {
      const result = replaceExistingFieldCondition("env='prod'", "status", "status='active'");
      expect(result).toBeNull();
    });

    it("should return null for an empty query string", () => {
      const result = replaceExistingFieldCondition("", "status", "status='active'");
      expect(result).toBeNull();
    });

    it("should replace a whole value that contains an escaped quote", () => {
      const result = replaceExistingFieldCondition(
        "service_name = 'O''Brien' and code = 200",
        "service_name",
        "service_name = 'beta'",
      );
      expect(result).toBe("service_name = 'beta' and code = 200");
    });

    it("should not match a different field whose name ends with the field name", () => {
      const result = replaceExistingFieldCondition(
        "db_operation_name = 'SELECT'",
        "operation_name",
        "operation_name = 'create order'",
      );
      expect(result).toBeNull();
    });
  });
});

describe("double-quoted field names", () => {
  it("should read the field from a quoted condition", () => {
    expect(getFieldFromExpression(`"service_name" = 'b'`)).toBe("service_name");
  });

  it("should replace a quoted condition with the panel's bare one", () => {
    expect(
      replaceExistingFieldCondition(
        `"service_name" = 'a' and code = 200`,
        "service_name",
        "service_name='b'",
      ),
    ).toBe("service_name='b' and code = 200");
  });

  it("should replace a quoted multi-value group", () => {
    expect(
      replaceExistingFieldCondition(
        `("service_name" = 'a' OR "service_name" = 'c') and code = 200`,
        "service_name",
        "service_name='b'",
      ),
    ).toBe("service_name='b' and code = 200");
  });

  it("should find no condition for a quoted field that only ends with the name", () => {
    expect(
      replaceExistingFieldCondition(`"db_service_name" = 'a'`, "service_name", "service_name='b'"),
    ).toBeNull();
  });

  it("should replace instead of adding a second condition that returns no rows", () => {
    expect(applyFilterTerm("service_name='b'", `"service_name" = 'a'`)).toBe("service_name='b'");
  });

  it("should replace a bare condition with a quoted term", () => {
    expect(applyFilterTerm(`"service_name" = 'b'`, "service_name = 'a'")).toBe(
      `"service_name" = 'b'`,
    );
  });

  it("should remove a quoted condition", () => {
    expect(removeFieldCondition(`"service_name" = 'a' and code = 200`, "service_name")).toBe(
      "code = 200",
    );
  });
});

// ---------------------------------------------------------------------------
// applyFilterTerm
// ---------------------------------------------------------------------------

describe("applyFilterTerm", () => {
  it("appends without replacing the field's condition in append mode", () => {
    expect(applyFilterTerm("svc != 'b'", "svc != 'a'", "append")).toBe("svc != 'a' and svc != 'b'");
    expect(applyFilterTerm("svc is null", "svc != 'a'", "append")).toBe(
      "svc != 'a' and svc is null",
    );
  });

  describe("the text null", () => {
    it("should keep ='null' a quoted text value", () => {
      const result = applyFilterTerm("error_code='null'", "");
      expect(result).toBe("error_code='null'");
    });

    it("should keep !='null' a quoted text value", () => {
      const result = applyFilterTerm("error_code!='null'", "");
      expect(result).toBe("error_code!='null'");
    });

    it("should apply an is null term as written", () => {
      const result = applyFilterTerm("error_code is null", "status='a'");
      expect(result).toBe("status='a' and error_code is null");
    });
  });

  describe("top-level OR in the base value", () => {
    it("brackets a top-level OR before ANDing the term", () => {
      expect(
        applyFilterTerm(
          "operation_name = 'POST /charge'",
          "service_name='web-frontend' OR service_name='payment-service'",
        ),
      ).toBe(
        "(service_name='web-frontend' OR service_name='payment-service') and operation_name = 'POST /charge'",
      );
    });

    it("brackets an OR that follows an AND", () => {
      expect(applyFilterTerm("d='4'", "a='1' and b='2' or c='3'")).toBe(
        "(a='1' and b='2' or c='3') and d='4'",
      );
    });

    it("does not replace a condition inside one OR branch", () => {
      expect(applyFilterTerm("a='9'", "a='1' or b='2'")).toBe("(a='1' or b='2') and a='9'");
    });

    const twoServices = "service_name='web-frontend' OR service_name='payment-service'";
    const ticked = "(service_name = 'payment-service' OR service_name = 'cart-service')";

    it("replaces a bare OR made only of the ticked field's conditions", () => {
      expect(applyFilterTerm(ticked, twoServices)).toBe(ticked);
      expect(applyFilterTerm("service_name = 'payment-service'", twoServices)).toBe(
        "service_name = 'payment-service'",
      );
      expect(
        applyFilterTerm(
          ticked,
          `(service_name='a' or service_name='b') and service_name!='c' or service_name='d'`,
        ),
      ).toBe(ticked);
    });

    it("still ANDs a field's tick onto an OR that names another field", () => {
      expect(applyFilterTerm(ticked, `${twoServices} OR k8s_ns='prod'`)).toBe(
        `(${twoServices} OR k8s_ns='prod') and ${ticked}`,
      );
    });

    it("leaves Include and Exclude, which append, ANDing onto the OR as before", () => {
      expect(applyFilterTerm("service_name = 'cart-service'", twoServices, "append")).toBe(
        `(${twoServices}) and service_name = 'cart-service'`,
      );
      expect(applyFilterTerm("service_name != 'cart-service'", twoServices, "append")).toBe(
        `(${twoServices}) and service_name != 'cart-service'`,
      );
      expect(applyFilterTerm("service_name = 'b'", "service_name = 'a'", "append")).toBe(
        "service_name = 'a' and service_name = 'b'",
      );
    });

    it("leaves a bracketed OR as one condition", () => {
      expect(applyFilterTerm("c='3'", "(a='1' or b='2')")).toBe("(a='1' or b='2') and c='3'");
    });
  });

  describe("single-part base value (no pipe)", () => {
    it("should set filter as the entire value when base is empty", () => {
      const result = applyFilterTerm("status='active'", "");
      expect(result).toBe("status='active'");
    });

    it("should replace existing condition when field already exists in base", () => {
      const result = applyFilterTerm("status='error'", "status='active'");
      expect(result).toBe("status='error'");
    });

    it("should append new condition with AND when field is not in base", () => {
      const result = applyFilterTerm("status='error'", "env='prod'");
      expect(result).toBe("env='prod' and status='error'");
    });

    it("should replace a parenthesized multi-value group with the new filter", () => {
      const result = applyFilterTerm("status='ok'", "(status='active' OR status='pending')");
      expect(result).toBe("status='ok'");
    });

    it("should replace a range condition when the same field is used", () => {
      const result = applyFilterTerm(
        "duration>=200 AND duration<=800",
        "duration>=100 AND duration<=500",
      );
      expect(result).toBe("duration>=200 AND duration<=800");
    });

    it("should append when field name cannot be extracted from filter", () => {
      // Expression with no recognisable operator — getFieldFromExpression returns null
      // replaceExistingFieldCondition is skipped; append path is taken.
      const result = applyFilterTerm("some_value", "env='prod'");
      // field cannot be extracted, replaced === parts[0] (unchanged), then returned as-is
      // then since replaced is not null (it equals parts[0]) it returns replaced
      expect(result).toBe("env='prod' and some_value");
    });

    it("should replace only the exact field, leaving a field that ends with its name", () => {
      const result = applyFilterTerm(
        "operation_name = 'create order'",
        "db_operation_name = 'SELECT' and operation_name = 'GET /checkout'",
      );
      expect(result).toBe("db_operation_name = 'SELECT' and operation_name = 'create order'");
    });

    it("should append when only a field ending with the name is present", () => {
      const result = applyFilterTerm(
        "operation_name = 'create order'",
        "db_operation_name = 'SELECT'",
      );
      expect(result).toBe("db_operation_name = 'SELECT' and operation_name = 'create order'");
    });
  });

  describe("base value containing a pipe inside a quoted term", () => {
    // The whole base value is the where clause. A pipe inside a quoted search term
    // (e.g. match_all('text | error')) must survive untouched — it is part of the
    // term the user is matching on, not a clause separator.

    it("should append the filter after a match_all term containing a pipe", () => {
      const result = applyFilterTerm("code=200", "match_all('text | error')");
      expect(result).toBe("match_all('text | error') and code=200");
    });

    it("should leave a match_all term with several pipes byte-for-byte intact", () => {
      const result = applyFilterTerm("code=200", "match_all('a | b | c')");
      expect(result).toBe("match_all('a | b | c') and code=200");
    });

    it("should replace an existing condition without disturbing the piped term", () => {
      const result = applyFilterTerm("status='error'", "match_all('a | b') and status='active'");
      expect(result).toBe("match_all('a | b') and status='error'");
    });

    it("should append a null filter after a piped term", () => {
      const result = applyFilterTerm("error_code is null", "match_all('a | b')");
      expect(result).toBe("match_all('a | b') and error_code is null");
    });
  });
});

// ---------------------------------------------------------------------------
// mergeFilterTerm (Apply & Search from a span; o2-enterprise#1578)
// ---------------------------------------------------------------------------

describe("mergeFilterTerm", () => {
  it("should use the term alone when the query is empty", () => {
    expect(mergeFilterTerm("service_name = 'a'", "  ")).toBe("service_name = 'a'");
  });

  describe("an = term", () => {
    it("should replace the earlier = on the same field instead of ANDing a second one", () => {
      expect(mergeFilterTerm("service_name = 'beta'", "service_name = 'alpha'")).toBe(
        "service_name = 'beta'",
      );
    });

    it("should replace a value that contains an escaped quote", () => {
      expect(mergeFilterTerm("service_name = 'beta'", "service_name = 'O''Brien'")).toBe(
        "service_name = 'beta'",
      );
    });

    it("should replace every = on the field, keeping the first one's position", () => {
      expect(
        mergeFilterTerm(
          "service_name = 'c'",
          "service_name = 'a' and duration > 100 and service_name = 'b'",
        ),
      ).toBe("service_name = 'c' and duration > 100");
    });

    it("should keep != conditions on the same field", () => {
      expect(
        mergeFilterTerm("service_name = 'b'", "service_name != 'z' and service_name = 'a'"),
      ).toBe("service_name != 'z' and service_name = 'b'");
    });

    it("should keep conditions on other fields, including one whose name ends with the field", () => {
      expect(
        mergeFilterTerm(
          "operation_name = 'checkout'",
          "db_operation_name = 'SELECT' and operation_name = 'GET /'",
        ),
      ).toBe("db_operation_name = 'SELECT' and operation_name = 'checkout'");
    });

    it("should match a stream-qualified or quoted field name", () => {
      expect(mergeFilterTerm("service_name = 'b'", `"traces"."service_name" = 'a'`)).toBe(
        "service_name = 'b'",
      );
      expect(mergeFilterTerm("service_name = 'b'", `"service_name" = 'a'`)).toBe(
        "service_name = 'b'",
      );
    });

    it("should match a field qualified by an unquoted stream name", () => {
      expect(mergeFilterTerm("service_name = 'b'", "traces.service_name = 'a'")).toBe(
        "service_name = 'b'",
      );
      expect(mergeFilterTerm("service_name = 'b'", `traces."service_name" = 'a'`)).toBe(
        "service_name = 'b'",
      );
    });

    it("should append when the field has no = condition yet", () => {
      expect(mergeFilterTerm("service_name = 'b'", "duration > 100")).toBe(
        "duration > 100 and service_name = 'b'",
      );
    });

    it("should replace the field's = with an is null term, the = form of a null value", () => {
      expect(mergeFilterTerm("service_name is null", "service_name = 'a' and duration > 5")).toBe(
        "service_name is null and duration > 5",
      );
    });

    it("should replace an is null on the field with the = term", () => {
      expect(mergeFilterTerm("service_name = 'c'", "service_name IS NULL")).toBe(
        "service_name = 'c'",
      );
    });

    it("should match the field name case-insensitively", () => {
      expect(mergeFilterTerm("service_name = 'b'", "SERVICE_NAME = 'a'")).toBe(
        "service_name = 'b'",
      );
      expect(mergeFilterTerm("service_name = 'b'", `"traces"."Service_Name" = 'a'`)).toBe(
        "service_name = 'b'",
      );
    });

    it("should match a field name that starts with a digit, quoted or not", () => {
      expect(mergeFilterTerm("1st_hop = 'b'", "1st_hop = 'a' and duration > 5")).toBe(
        "1st_hop = 'b' and duration > 5",
      );
      expect(mergeFilterTerm("1st_hop = 'b'", `"1st_hop" = 'a'`)).toBe("1st_hop = 'b'");
    });

    it("should split conjuncts on an and that touches a parenthesis", () => {
      expect(mergeFilterTerm("service_name = 'b'", "service_name = 'a' and(duration > 5)")).toBe(
        "service_name = 'b' and (duration > 5)",
      );
    });

    it("should not split on an and inside a quoted value", () => {
      expect(
        mergeFilterTerm(
          "service_name = 'b'",
          "operation_name = 'save and exit' and service_name = 'a'",
        ),
      ).toBe("operation_name = 'save and exit' and service_name = 'b'");
    });
  });

  describe("a != term", () => {
    it("should keep the field's other conditions and add the new exclusion", () => {
      expect(
        mergeFilterTerm("service_name != 'c'", "service_name = 'a' and service_name != 'z'"),
      ).toBe("service_name = 'a' and service_name != 'z' and service_name != 'c'");
    });

    it("should not repeat an exclusion the query already has", () => {
      expect(mergeFilterTerm("service_name != 'z'", "service_name != 'z' and duration > 5")).toBe(
        "service_name != 'z' and duration > 5",
      );
    });

    it("should treat <> as the same exclusion as !=", () => {
      expect(mergeFilterTerm("service_name != 'z'", "service_name <> 'z'")).toBe(
        "service_name <> 'z'",
      );
    });

    it("should not repeat an exclusion whose field name differs only in case", () => {
      expect(mergeFilterTerm("service_name != 'z'", "Service_Name != 'z'")).toBe(
        "Service_Name != 'z'",
      );
    });
  });

  describe("conditions it leaves untouched", () => {
    it.each([
      ["in (...)", "service_name in ('a', 'b')"],
      ["like", "service_name like '%a%'"],
      ["not like", "service_name not like '%a%'"],
      ["is not null", "service_name is not null"],
      ["a range", "service_name >= 'a' and service_name <= 'm'"],
      ["a parenthesised group", "(service_name = 'a' or service_name = 'b')"],
    ])("should keep %s on the field and append the = term", (_label, base) => {
      expect(mergeFilterTerm("service_name = 'c'", base)).toBe(`${base} and service_name = 'c'`);
    });
  });

  describe("a query with a top-level or", () => {
    it("should wrap the query in parentheses before appending", () => {
      expect(mergeFilterTerm("c = '3'", "a = '1' or b = '2'")).toBe(
        "(a = '1' or b = '2') and c = '3'",
      );
    });

    it("should not replace an = that sits inside one or branch", () => {
      expect(mergeFilterTerm("service_name = 'b'", "service_name = 'a' or duration > 5")).toBe(
        "(service_name = 'a' or duration > 5) and service_name = 'b'",
      );
    });

    it("should not wrap when the or is inside parentheses or quotes", () => {
      expect(mergeFilterTerm("c = '3'", "(a = '1' or b = '2') and d = 'x or y'")).toBe(
        "(a = '1' or b = '2') and d = 'x or y' and c = '3'",
      );
    });

    it("should wrap when the or touches an opening parenthesis", () => {
      expect(mergeFilterTerm("c = 'z'", "a = '1' or(b = '2')")).toBe(
        "(a = '1' or(b = '2')) and c = 'z'",
      );
    });

    it("should wrap when the or touches a closing parenthesis", () => {
      expect(mergeFilterTerm("c = 'z'", "(a = '1')or b = '2'")).toBe(
        "((a = '1')or b = '2') and c = 'z'",
      );
    });

    it("control: should not wrap a parenthesis-touching or inside parentheses, quotes or a field name", () => {
      expect(
        mergeFilterTerm("c = 'z'", "(a = '1' or(b = '2')) and d = 'x)or(y' and origin = 'o'"),
      ).toBe("(a = '1' or(b = '2')) and d = 'x)or(y' and origin = 'o' and c = 'z'");
    });
  });

  describe("a query with SQL comments", () => {
    it("should not wrap the query for an or inside a line comment", () => {
      expect(mergeFilterTerm("c = 'z'", "tenant = 'acme' -- either this or that")).toBe(
        "tenant = 'acme' -- either this or that\nand c = 'z'",
      );
    });

    it("should start the appended term on a new line after a bare trailing --", () => {
      expect(mergeFilterTerm("service_name = 'b'", "duration > 5 --")).toBe(
        "duration > 5 --\nand service_name = 'b'",
      );
    });

    it("should start an appended != term on a new line after a trailing comment", () => {
      expect(mergeFilterTerm("service_name != 'z'", "duration > 5 -- slow ones")).toBe(
        "duration > 5 -- slow ones\nand service_name != 'z'",
      );
    });

    it("should close the wrapping parenthesis on a new line after a trailing comment", () => {
      expect(mergeFilterTerm("c = '3'", "a = '1' or b = '2' -- either")).toBe(
        "(a = '1' or b = '2' -- either\n) and c = '3'",
      );
    });

    it("should not wrap the query for an or inside a block comment", () => {
      expect(mergeFilterTerm("c = 'z'", "a = '1' /* either or */")).toBe(
        "a = '1' /* either or */ and c = 'z'",
      );
    });

    it("should still replace the field when a block comment holds an apostrophe", () => {
      expect(
        mergeFilterTerm("service_name = 'b'", "service_name = 'a' /* don't */ and duration > 5"),
      ).toBe("service_name = 'b' and duration > 5");
    });

    it("should replace a condition that is followed by a line comment", () => {
      expect(
        mergeFilterTerm("service_name = 'b'", "service_name = 'a' -- first pick\nand duration > 5"),
      ).toBe("service_name = 'b' and duration > 5");
      expect(
        mergeFilterTerm("service_name = 'b'", "duration > 5 and service_name = 'a' -- old"),
      ).toBe("duration > 5 and service_name = 'b'");
    });

    it("control: should treat -- inside a quoted value as text, not a comment", () => {
      expect(mergeFilterTerm("d = '2'", "note = 'a -- b' or c = '1'")).toBe(
        "(note = 'a -- b' or c = '1') and d = '2'",
      );
    });

    it("should break the line after a replacing term that ends in a comment", () => {
      expect(
        mergeFilterTerm("service_name = 'a' -- pick", "service_name = 'x' and duration > 5"),
      ).toBe("service_name = 'a' -- pick\nand duration > 5");
    });

    it("should break the line after a commented term that replaces a middle condition", () => {
      expect(
        mergeFilterTerm(
          "service_name = 'a' -- pick",
          "duration > 5 and service_name = 'x' and level = 'y'",
        ),
      ).toBe("duration > 5 and service_name = 'a' -- pick\nand level = 'y'");
    });

    it("should put the term on its own line after a comment-only query", () => {
      expect(mergeFilterTerm("service_name = 'a'", "-- my notes")).toBe(
        "-- my notes\nservice_name = 'a'",
      );
    });

    it("should leave the query unchanged for a comment-only term", () => {
      expect(mergeFilterTerm("-- todo", "duration > 5")).toBe("duration > 5");
    });
  });
});

// ---------------------------------------------------------------------------
// mergePendingFilters (pending sidebar filters carried into Apply & Search)
// ---------------------------------------------------------------------------

describe("mergePendingFilters", () => {
  it("should leave the query unchanged when nothing is pending", () => {
    expect(mergePendingFilters("  ", "duration > 5")).toBe("duration > 5");
  });

  it("should use the pending conditions alone when the query is empty", () => {
    expect(mergePendingFilters("service_name = 'a' and duration > 5", "")).toBe(
      "service_name = 'a' and duration > 5",
    );
  });

  it("should merge each pending condition with the = replace and != append rules", () => {
    expect(
      mergePendingFilters(
        "service_name = 'a' and level != 'debug'",
        "service_name = 'x' and level != 'debug' and duration > 5",
      ),
    ).toBe("service_name = 'a' and level != 'debug' and duration > 5");
  });

  it("should keep a pending top-level or together as one group", () => {
    expect(mergePendingFilters("a = '1' or b = '2'", "c = '3'")).toBe(
      "c = '3' and (a = '1' or b = '2')",
    );
  });

  it("should keep the base conditions after a pending replacement with a trailing comment", () => {
    expect(
      mergePendingFilters("service_name = 'a' -- pick", "service_name = 'x' and duration > 5"),
    ).toBe("service_name = 'a' -- pick\nand duration > 5");
  });

  it("should close a pending or group on a new line after its trailing comment", () => {
    expect(mergePendingFilters("a = '1' or b = '2' -- either", "c = '3'")).toBe(
      "c = '3' and (a = '1' or b = '2' -- either\n)",
    );
  });

  it("should leave the query unchanged when the pending text is only a comment", () => {
    expect(mergePendingFilters("-- todo", "duration > 5")).toBe("duration > 5");
  });
});

// ---------------------------------------------------------------------------
// Apply & Search round trip: the merged query parses to the same filter as the comment-free one
// ---------------------------------------------------------------------------

describe("Apply & Search merge round trip", () => {
  const parser = new Parser();
  const whereOf = (condition: string) => {
    const ast = parser.astify(`select * from t where ${condition}`) as any;
    return (Array.isArray(ast) ? ast[0] : ast).where;
  };

  it.each([
    {
      pending: "service_name = 'a' -- pick",
      base: "service_name = 'x' and duration > 5",
      term: "level != 'debug'",
      expected: "service_name = 'a' and duration > 5 and level != 'debug'",
    },
    {
      pending: "a = '1' or b = '2' -- either",
      base: "c = '3'",
      term: "d = '4'",
      expected: "c = '3' and (a = '1' or b = '2') and d = '4'",
    },
    {
      pending: "",
      base: "duration > 5 -- slow\nand service_name = 'a'",
      term: "service_name = 'b'",
      expected: "duration > 5 and service_name = 'b'",
    },
    {
      pending: "",
      base: "a = '1' or b = '2' -- either",
      term: "c = '3'",
      expected: "(a = '1' or b = '2') and c = '3'",
    },
    {
      pending: "level = 'x' /* note */ and env = 'prod' -- last",
      base: "level = 'y' and duration > 5",
      term: "service_name = 'a'",
      expected: "level = 'x' and duration > 5 and env = 'prod' and service_name = 'a'",
    },
    {
      pending: "service_name = 'a' -- pick\nand duration > 5",
      base: "",
      term: "service_name = 'b'",
      expected: "service_name = 'b' and duration > 5",
    },
    {
      pending: "-- todo",
      base: "-- my notes",
      term: "service_name = 'a'",
      expected: "service_name = 'a'",
    },
  ])("pending $pending + query $base + term $term", ({ pending, base, term, expected }) => {
    const merged = mergeFilterTerm(term, mergePendingFilters(pending, base));
    expect(whereOf(merged)).toEqual(whereOf(expected));
  });
});

// ---------------------------------------------------------------------------
// buildFilterTerm
// ---------------------------------------------------------------------------

describe("buildFilterTerm", () => {
  it("keeps a quoted field name, which a later term on that field replaces", () => {
    const term = buildFilterTerm(`"order"`, "o2");
    expect(term).toBe(`"order" = 'o2'`);
    expect(applyFilterTerm(buildFilterTerm(`"order"`, "o3"), term)).toBe(`"order" = 'o3'`);
  });

  describe("equality operator (default)", () => {
    it("should build an equality term for a plain string value", () => {
      expect(buildFilterTerm("service_name", "frontend")).toBe("service_name = 'frontend'");
    });

    it("should build an equality term when operator is explicitly '='", () => {
      expect(buildFilterTerm("env", "prod", "=")).toBe("env = 'prod'");
    });

    it("should escape single quotes in the value", () => {
      expect(buildFilterTerm("message", "it's done")).toBe("message = 'it''s done'");
    });

    it("should escape multiple single quotes in the value", () => {
      expect(buildFilterTerm("label", "it's a 'test'")).toBe("label = 'it''s a ''test'''");
    });
  });

  describe("not-equal operator", () => {
    it("should build a not-equal term for a plain string value", () => {
      expect(buildFilterTerm("status", "error", "!=")).toBe("status != 'error'");
      expect(buildFilterTerm("status", "error", "!=", true)).toBe(
        "(status != 'error' or status is null)",
      );
      expect(buildFilterTerm("status", "error", "=", true)).toBe("status = 'error'");
    });

    it("should escape single quotes in a not-equal term", () => {
      expect(buildFilterTerm("message", "can't fail", "!=")).toBe("message != 'can''t fail'");
    });
  });

  describe("null value handling", () => {
    it("should quote the string 'null' as ordinary text", () => {
      expect(buildFilterTerm("error_code", "null")).toBe("error_code = 'null'");
      expect(buildFilterTerm("error_code", "null", "!=")).toBe("error_code != 'null'");
    });

    it("should produce IS NULL when value is actually null and operator is '='", () => {
      expect(buildFilterTerm("error_code", null)).toBe("error_code is null");
    });

    it("should produce IS NOT NULL when value is actually null and operator is '!='", () => {
      expect(buildFilterTerm("error_code", null, "!=")).toBe("error_code is not null");
    });
  });

  describe("numeric and boolean values stored as strings", () => {
    it("should wrap numeric string in single quotes", () => {
      expect(buildFilterTerm("code", "200")).toBe("code = '200'");
    });

    it("should wrap boolean string in single quotes", () => {
      expect(buildFilterTerm("is_error", "true")).toBe("is_error = 'true'");
    });
  });
});

// ---------------------------------------------------------------------------
// removeFieldCondition
// ---------------------------------------------------------------------------

describe("removeFieldCondition", () => {
  describe("comparison operators", () => {
    it("should remove an equality condition", () => {
      expect(removeFieldCondition("brand='Apple'", "brand")).toBe("");
    });

    it("should remove a not-equal condition", () => {
      expect(removeFieldCondition("brand!='Apple'", "brand")).toBe("");
    });

    it("should remove only the targeted field and keep the rest", () => {
      expect(removeFieldCondition("brand='Apple' AND env='prod'", "brand")).toBe("env='prod'");
    });

    it("should leave the query unchanged when the field is absent", () => {
      expect(removeFieldCondition("env='prod'", "brand")).toBe("env='prod'");
    });
  });

  describe("IS NULL / IS NOT NULL conditions", () => {
    // Regression: unchecking a null value emits remove-field, which must strip
    // the `IS NULL` / `IS NOT NULL` condition it produced. The old regex only
    // matched [=!<>] so these conditions lingered in the editor.
    it("should remove an IS NULL condition", () => {
      expect(
        removeFieldCondition("user_agent_device_brand IS NULL", "user_agent_device_brand"),
      ).toBe("");
    });

    it("should remove an IS NOT NULL condition", () => {
      expect(
        removeFieldCondition("user_agent_device_brand IS NOT NULL", "user_agent_device_brand"),
      ).toBe("");
    });

    it("should remove an IS NULL condition while keeping other conditions", () => {
      expect(removeFieldCondition("brand IS NULL AND env='prod'", "brand")).toBe("env='prod'");
    });

    it("should remove a lowercase 'is null' condition", () => {
      expect(removeFieldCondition("brand is null", "brand")).toBe("");
    });

    it("should remove a parenthesized group that starts with IS NULL", () => {
      expect(removeFieldCondition("(brand IS NULL or brand='Apple')", "brand")).toBe("");
    });

    it("should not remove a different field whose name is a prefix", () => {
      expect(removeFieldCondition("brand_name IS NULL", "brand")).toBe("brand_name IS NULL");
    });
  });

  describe("queries containing a pipe inside a quoted term", () => {
    it("should remove a condition that sits after a piped match_all term", () => {
      expect(removeFieldCondition("match_all('text | error') AND code=200", "code")).toBe(
        "match_all('text | error')",
      );
    });

    it("should remove a condition that sits before a piped match_all term", () => {
      expect(removeFieldCondition("code=200 AND match_all('a | b')", "code")).toBe(
        "match_all('a | b')",
      );
    });

    it("should leave the piped term intact when the target field is absent", () => {
      expect(removeFieldCondition("match_all('a | b')", "code")).toBe("match_all('a | b')");
    });
  });
});

describe("replaceExistingFieldCondition quotes and replacement tokens (issue 11966)", () => {
  it("replaces a condition whose value has a doubled quote", () => {
    expect(replaceExistingFieldCondition("name = 'it''s ok'", "name", "name = 'z'")).toBe(
      "name = 'z'",
    );
  });

  it("inserts the new expression literally when it contains $ tokens", () => {
    const expr = "name = 'cost $& and $` and $''";
    expect(replaceExistingFieldCondition("name = 'a'", "name", expr)).toBe(expr);
  });
});

describe("removeFieldCondition with brackets", () => {
  it.each([
    [
      "removes only the unticked comparison inside a group",
      "service_name='c' AND (http_status_code='500' OR span_status='ERROR')",
      "http_status_code",
      "service_name='c' AND (span_status='ERROR')",
    ],
    [
      "removes a comparison from a bracketed AND inside an OR",
      "(service_name='a' AND span_status='ERROR') OR duration > 1000",
      "service_name",
      "(span_status='ERROR') OR duration > 1000",
    ],
    [
      "drops a group once every comparison in it is gone",
      "env='prod' AND (code='500' OR code='502')",
      "code",
      "env='prod'",
    ],
    [
      "leaves a bracketed filter as typed when the field is absent",
      "(service_name='a' and span_status='ERROR') or duration > 1000",
      "level",
      "(service_name='a' and span_status='ERROR') or duration > 1000",
    ],
  ])("%s", (_name, query, field, expected) => {
    expect(removeFieldCondition(query, field)).toBe(expected);
  });
});

describe("removeFieldCondition with AND inside a quoted value (issue 11966)", () => {
  it("removes only the target condition and keeps a quoted ' and ' intact", () => {
    expect(removeFieldCondition("a = 'x and y' AND b = '1'", "b")).toBe("a = 'x and y'");
    expect(removeFieldCondition("a = 'x and y' AND b = '1'", "a")).toBe("b = '1'");
  });
});

describe("isRequiredCondition — a condition every returned row meets", () => {
  it.each([
    ["alone", "span_status = 'ERROR'", true],
    ["ANDed with another condition", "service_name='a' AND span_status='ERROR'", true],
    ["inside an ANDed group", "(a = '1' and span_status = 'ERROR') and b = 2", true],
    [
      "ANDed after an OR it was merged onto",
      "(service_name='a' OR span_status='ERROR') and span_status = 'ERROR'",
      true,
    ],
    ["one branch of an OR", "service_name='a' OR span_status='ERROR'", false],
    ["one branch of a bracketed OR", "(service_name='a' OR span_status='ERROR')", false],
    ["inside an OR that is ANDed", "service_name='c' AND (h='500' OR span_status='ERROR')", false],
    ["ANDed before an OR, which binds looser", "span_status='ERROR' AND a='1' OR b='2'", false],
    ["negated", "span_status != 'ERROR'", false],
    ["another value", "span_status = 'UNSET'", false],
    ["only quoted text", "msg = 'span_status = ''ERROR'''", false],
  ])("%s", (_name, query, expected) => {
    expect(isRequiredCondition(query, "span_status", "'ERROR'")).toBe(expected);
  });
});

describe("dropDanglingConnectors — tidying a filter after a condition is cut out", () => {
  it.each([
    ["a trailing OR", "service_name='a' OR ", "service_name='a'"],
    ["a leading AND", " and service_name='a'", "service_name='a'"],
    ["an OR left inside brackets", "(service_name='a' OR )", "(service_name='a')"],
    ["an empty group", "service_name='c' AND ( )", "service_name='c'"],
    ["two ANDs that met", "a = '1' and  and b = '2'", "a = '1' and b = '2'"],
    ["an AND that met an OR", "a = '1' and  OR b = '2'", "a = '1' OR b = '2'"],
    ["an OR that met an AND", "a = '1' or  and b = '2'", "a = '1' or b = '2'"],
    ["nothing left", " AND ", ""],
  ])("drops %s", (_name, query, expected) => {
    expect(dropDanglingConnectors(query)).toBe(expected);
  });

  it("leaves quoted text, comments and call parentheses alone", () => {
    expect(dropDanglingConnectors("msg = 'a or ' AND t > now()")).toBe(
      "msg = 'a or ' AND t > now()",
    );
    expect(dropDanglingConnectors("msg = '( )' -- and (\nAND b = 1")).toBe(
      "msg = '( )' -- and (\nAND b = 1",
    );
  });

  it("keeps the brackets of a zero-argument call written with a space", () => {
    expect(dropDanglingConnectors("t > now () AND a = 1")).toBe("t > now () AND a = 1");
    expect(dropDanglingConnectors("t > now ( ) and")).toBe("t > now ( )");
  });
});

describe("removeRequiredCondition — turning errors-only off", () => {
  const off = (query: string) => removeRequiredCondition(query, "span_status", "'ERROR'");

  it.each([
    [
      "the condition errors-only ANDed onto an OR filter",
      "(service_name='a' OR span_status='ERROR') and span_status = 'ERROR'",
      "service_name='a' OR span_status='ERROR'",
    ],
    ["an ANDed condition", "service_name='a' and span_status = 'ERROR'", "service_name='a'"],
    ["the only condition", "span_status = 'ERROR'", ""],
    [
      "a condition inside an ANDed group",
      "(a = '1' and span_status = 'ERROR') and b = 2",
      "(a = '1') and b = 2",
    ],
    [
      "only the top-level one, keeping the user's under an OR",
      "span_status='ERROR' AND service_name='c' AND (h='500' OR span_status='ERROR')",
      "service_name='c' AND (h='500' OR span_status='ERROR')",
    ],
  ])("removes %s", (_name, query, expected) => {
    expect(off(query)).toBe(expected);
  });

  it("leaves the rest of the filter as written", () => {
    expect(off("t > now () and span_status = 'ERROR'")).toBe("t > now ()");
  });

  it("leaves a filter that does not require it untouched", () => {
    expect(off("service_name='a' OR span_status='ERROR'")).toBe(
      "service_name='a' OR span_status='ERROR'",
    );
    expect(off("span_status = 'UNSET'")).toBe("span_status = 'UNSET'");
  });

  it.each(["service_name='a' OR span_status='ERROR'", "service_name='a' AND duration > 10", ""])(
    "undoes mergeFilterTerm for %j",
    (original) => {
      expect(off(mergeFilterTerm("span_status = 'ERROR'", original))).toBe(original);
    },
  );
});
describe("a field's included and excluded values in one group (U6)", () => {
  const mixed = "((zebra='a' or zebra='b') and zebra!='c')";

  it("reads the field from the nested group", () => {
    expect(getFieldFromExpression(mixed)).toBe("zebra");
  });

  it("replaces the whole group on the next write instead of nesting a second one", () => {
    const once = applyFilterTerm(mixed, "code=1 and (zebra='a' or zebra='b')");
    expect(once).toBe(`code=1 and ${mixed}`);
    expect(applyFilterTerm("zebra='a'", once)).toBe("code=1 and zebra='a'");
  });

  it("removes the whole group, as the values query does for the field's own condition", () => {
    expect(removeFieldCondition(`code=1 and ${mixed}`, "zebra")).toBe("code=1");
  });
  it("replaces and removes the null-safe form as one group", () => {
    const safe = "((zebra='a' or zebra is null) and (zebra!='c' or zebra is null))";
    const withSafe = applyFilterTerm(safe, `code=1 and ${mixed}`);
    expect(withSafe).toBe(`code=1 and ${safe}`);
    expect(removeFieldCondition(withSafe, "zebra")).toBe("code=1");
  });
});

describe("replaceExistingFieldCondition — where a name stands", () => {
  it.each([
    ["my-k8s-pod = 'a'", "k8s-pod"],
    ["t.level = 'info'", "level"],
    ["a.level = 'info'", "level"],
  ])("does not match the field inside %s", (query, field) => {
    expect(replaceExistingFieldCondition(query, field, `${field}='b'`)).toBeNull();
  });

  it("still matches a quoted stream-qualified name", () => {
    expect(replaceExistingFieldCondition(`"s"."k8s-pod" = 'a'`, "k8s-pod", "x")).toBe("x");
    expect(replaceExistingFieldCondition(`"s".level = 'a' and b = 1`, "level", "x")).toBe(
      "x and b = 1",
    );
  });

  it("matches a negative number", () => {
    expect(replaceExistingFieldCondition("took = -5", "took", "took = 7")).toBe("took = 7");
  });
});

describe("a base filter that ends in a semicolon", () => {
  const term = "b = '2'";

  it.each([
    ["a = '1';", `a = '1' and ${term}`],
    ["a = '1' ; ;\n", `a = '1' and ${term}`],
    ["a = '1' or c = '3';", `(a = '1' or c = '3') and ${term}`],
    [";", term],
    ["a = 'x;'", `a = 'x;' and ${term}`],
    ["\"a;\" = '1';", `"a;" = '1' and ${term}`],
    ["a = '1' /* c; */", `a = '1' /* c; */ and ${term}`],
    ["a = '1'; /* c; */", `a = '1' /* c; */ and ${term}`],
    ["a = '1' /* 🚀 */;", `a = '1' /* 🚀 */ and ${term}`],
  ])("joins the next condition to %j before the semicolon", (base, expected) => {
    expect(applyFilterTerm(term, base)).toBe(expected);
    expect(applyFilterTerm(term, base, "append")).toBe(expected);
    expect(mergeFilterTerm(term, base)).toBe(expected);
  });

  it("replaces the field's own condition", () => {
    expect(applyFilterTerm("a = '2'", "a = '1';")).toBe("a = '2'");
    expect(mergeFilterTerm("a = '2'", "a = '1';")).toBe("a = '2'");
  });

  it("keeps a comment after the semicolon and joins below it", () => {
    expect(mergeFilterTerm(term, "a = '1'; -- note;")).toBe(`a = '1' -- note;\nand ${term}`);
    expect(applyFilterTerm(term, "a = '1' or c = '3'; -- note;")).toBe(
      `(a = '1' or c = '3' -- note;\n) and ${term}`,
    );
  });

  it("leaves a base without one as typed", () => {
    expect(applyFilterTerm(term, " a = '1'  ")).toBe(` a = '1'   and ${term}`);
    expect(applyFilterTerm(term, "a = '1' -- note;")).toBe(`a = '1' -- note; and ${term}`);
  });
});
