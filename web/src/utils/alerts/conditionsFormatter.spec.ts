import { describe, it, expect } from "vitest";
import { buildConditionsString, isUnaryOperator } from "./conditionsFormatter";
import type { StreamFieldsMap } from "./alertQueryBuilder";
import { raw } from "@/types/i18n";

describe("conditionsFormatter", () => {
  const streamFieldsMap: StreamFieldsMap = {
    age: { label: "age", value: "age", type: "Int64" },
    name: { label: "name", value: "name", type: "String" },
    city: { label: "city", value: "city", type: "String" },
  };

  describe("isUnaryOperator", () => {
    it("matches the canonical spellings and the serde aliases", () => {
      expect(isUnaryOperator("is_null")).toBe(true);
      expect(isUnaryOperator("is_not_null")).toBe(true);
      expect(isUnaryOperator("is_empty")).toBe(true);
      expect(isUnaryOperator("is_not_empty")).toBe(true);
      expect(isUnaryOperator("IsNull")).toBe(true);
      expect(isUnaryOperator("IsNotEmpty")).toBe(true);
      expect(isUnaryOperator("=")).toBe(false);
      expect(isUnaryOperator("Contains")).toBe(false);
      expect(isUnaryOperator(undefined)).toBe(false);
    });

    it("does not match inherited object properties", () => {
      expect(isUnaryOperator("constructor")).toBe(false);
      expect(isUnaryOperator("__proto__")).toBe(false);
      expect(isUnaryOperator("toString")).toBe(false);
    });
  });

  describe("buildConditionsString", () => {
    it("generates display format (lowercase operators, no WHERE)", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "age",
            operator: ">",
            value: 30,
            logicalOperator: "AND",
          },
          {
            filterType: "condition",
            column: "city",
            operator: "=",
            value: "delhi",
            logicalOperator: "AND",
          },
        ],
      };

      const result = buildConditionsString(group, {
        sqlMode: false,
        addWherePrefix: false,
        formatValues: false,
      });

      expect(result).toBe("age > '30' and city = 'delhi'");
    });

    it("generates SQL format (uppercase operators, with WHERE)", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "age",
            operator: ">",
            value: 30,
            logicalOperator: "AND",
          },
          {
            filterType: "condition",
            column: "city",
            operator: "=",
            value: "delhi",
            logicalOperator: "AND",
          },
        ],
      };

      const result = buildConditionsString(group, {
        sqlMode: true,
        addWherePrefix: true,
        formatValues: true,
        streamFieldsMap,
      });

      expect(result).toBe("WHERE age > 30 AND city = 'delhi'");
    });

    it("handles nested groups correctly in display mode", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "age",
            operator: ">",
            value: 30,
            logicalOperator: "AND",
          },
          {
            filterType: "group",
            logicalOperator: "AND",
            conditions: [
              {
                filterType: "condition",
                column: "city",
                operator: "=",
                value: "delhi",
                logicalOperator: "OR",
              },
              {
                filterType: "condition",
                column: "city",
                operator: "=",
                value: "mumbai",
                logicalOperator: "OR",
              },
            ],
          },
        ],
      };

      const result = buildConditionsString(group, {
        sqlMode: false,
        addWherePrefix: false,
        formatValues: false,
      });

      expect(result).toBe("age > '30' and (city = 'delhi' or city = 'mumbai')");
    });

    it("handles nested groups correctly in SQL mode", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "age",
            operator: ">",
            value: 30,
            logicalOperator: "AND",
          },
          {
            filterType: "group",
            logicalOperator: "AND",
            conditions: [
              {
                filterType: "condition",
                column: "city",
                operator: "=",
                value: "delhi",
                logicalOperator: "OR",
              },
              {
                filterType: "condition",
                column: "city",
                operator: "=",
                value: "mumbai",
                logicalOperator: "OR",
              },
            ],
          },
        ],
      };

      const result = buildConditionsString(group, {
        sqlMode: true,
        addWherePrefix: true,
        formatValues: true,
        streamFieldsMap,
      });

      expect(result).toBe("WHERE age > 30 AND (city = 'delhi' OR city = 'mumbai')");
    });

    it("handles contains operator in display mode", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "name",
            operator: "contains",
            value: "john",
            logicalOperator: "AND",
          },
        ],
      };

      const result = buildConditionsString(group, {
        sqlMode: false,
        addWherePrefix: false,
        formatValues: false,
      });

      expect(result).toBe("name contains 'john'");
    });

    it("handles contains operator in SQL mode (LIKE)", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "name",
            operator: "contains",
            value: "john",
            logicalOperator: "AND",
          },
        ],
      };

      const result = buildConditionsString(group, {
        sqlMode: true,
        addWherePrefix: true,
        formatValues: true,
        streamFieldsMap,
      });

      expect(result).toBe("WHERE name LIKE '%john%'");
    });

    it("handles Int64 type without quotes in SQL mode", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "age",
            operator: ">=",
            value: 25,
            logicalOperator: "AND",
          },
        ],
      };

      const result = buildConditionsString(group, {
        sqlMode: true,
        addWherePrefix: true,
        formatValues: true,
        streamFieldsMap,
      });

      expect(result).toBe("WHERE age >= 25");
    });

    it("handles String type with quotes in SQL mode", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "name",
            operator: "=",
            value: "Alice",
            logicalOperator: "AND",
          },
        ],
      };

      const result = buildConditionsString(group, {
        sqlMode: true,
        addWherePrefix: true,
        formatValues: true,
        streamFieldsMap,
      });

      expect(result).toBe("WHERE name = 'Alice'");
    });

    it("returns empty string for empty conditions", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [],
      };

      const result = buildConditionsString(group, {
        sqlMode: true,
        addWherePrefix: true,
        formatValues: true,
        streamFieldsMap,
      });

      expect(result).toBe("");
    });

    it("handles not_contains operator in SQL mode", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "name",
            operator: "not_contains",
            value: "test",
            logicalOperator: "AND",
          },
        ],
      };

      const result = buildConditionsString(group, {
        sqlMode: true,
        addWherePrefix: true,
        formatValues: true,
        streamFieldsMap,
      });

      expect(result).toBe("WHERE name NOT LIKE '%test%'");
    });

    it("handles null-check operators without a value", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "name",
            operator: "is_null",
            value: "",
            logicalOperator: "AND",
          },
          {
            filterType: "condition",
            column: "city",
            operator: "is_not_null",
            logicalOperator: "AND",
          },
        ],
      };

      expect(
        buildConditionsString(group, {
          sqlMode: true,
          addWherePrefix: true,
          formatValues: true,
          streamFieldsMap,
        }),
      ).toBe("WHERE name IS NULL AND city IS NOT NULL");

      expect(buildConditionsString(group, { sqlMode: false })).toBe(
        "name is null and city is not null",
      );
    });

    it("handles empty-check operators, degrading to null checks on numeric columns", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "name",
            operator: "is_empty",
            value: "",
            logicalOperator: "AND",
          },
          {
            filterType: "condition",
            column: "age",
            operator: "is_not_empty",
            logicalOperator: "AND",
          },
        ],
      };

      expect(
        buildConditionsString(group, {
          sqlMode: true,
          addWherePrefix: true,
          formatValues: true,
          streamFieldsMap,
        }),
      ).toBe("WHERE (name IS NULL OR name = '') AND age IS NOT NULL");

      expect(buildConditionsString(group, { sqlMode: false })).toBe(
        "name is empty and age is not empty",
      );
    });

    it("treats every known string type as string for empty checks", () => {
      const typedMap: StreamFieldsMap = {
        v: { label: "v", value: "v", type: "Utf8View" },
        n: { label: "n", value: "n", type: "Int32" },
      };
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          { filterType: "condition", column: "v", operator: "is_empty", logicalOperator: "AND" },
          { filterType: "condition", column: "n", operator: "is_empty", logicalOperator: "AND" },
        ],
      };

      expect(
        buildConditionsString(group, {
          sqlMode: true,
          formatValues: true,
          streamFieldsMap: typedMap,
        }),
      ).toBe("(v IS NULL OR v = '') AND n IS NULL");
    });

    it("handles mixed OR and AND operators", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          {
            filterType: "condition",
            column: "age",
            operator: ">",
            value: 18,
            logicalOperator: "AND",
          },
          {
            filterType: "condition",
            column: "age",
            operator: "<",
            value: 65,
            logicalOperator: "AND",
          },
          {
            filterType: "condition",
            column: "city",
            operator: "=",
            value: "NYC",
            logicalOperator: "OR",
          },
        ],
      };

      const result = buildConditionsString(group, {
        sqlMode: true,
        addWherePrefix: true,
        formatValues: true,
        streamFieldsMap,
      });

      expect(result).toBe("WHERE age > 18 AND age < 65 OR city = 'NYC'");
    });

    // Regression: a value containing a literal ' must double it before being
    // wrapped in the outer quotes, in both display and SQL mode, and whether
    // or not formatValues routes through the type-aware formatValue() path.
    it("escapes an embedded single quote in display mode (formatValues=false)", () => {
      const group = {
        filterType: "condition",
        column: "city",
        operator: "=",
        value: "O'Hare",
      };

      expect(buildConditionsString(group, { sqlMode: false, formatValues: false })).toBe(
        "city = 'O''Hare'",
      );
    });

    it("escapes an embedded single quote in SQL mode (formatValues=true)", () => {
      const group = {
        filterType: "condition",
        column: "city",
        operator: "=",
        value: "O'Hare",
      };

      expect(
        buildConditionsString(group, { sqlMode: true, formatValues: true, streamFieldsMap }),
      ).toBe("city = 'O''Hare'");
    });

    it("escapes an embedded single quote in a LIKE (contains) pattern", () => {
      const group = {
        filterType: "condition",
        column: "name",
        operator: "contains",
        value: "O'Hare",
      };

      expect(
        buildConditionsString(group, { sqlMode: true, formatValues: true, streamFieldsMap }),
      ).toBe("name LIKE '%O''Hare%'");
    });

    it("escapes an embedded single quote in a NOT LIKE (not_contains) pattern", () => {
      const group = {
        filterType: "condition",
        column: "name",
        operator: "not_contains",
        value: "O'Hare",
      };

      expect(
        buildConditionsString(group, { sqlMode: true, formatValues: true, streamFieldsMap }),
      ).toBe("name NOT LIKE '%O''Hare%'");
    });
  });

  describe("a condition that writes no SQL", () => {
    const leaf = (column: string, operator: string, value: unknown, logicalOperator = "AND") => ({
      filterType: "condition",
      column,
      operator,
      value,
      logicalOperator,
    });
    const sql = (conditions: unknown[]) =>
      buildConditionsString(
        { filterType: "group", logicalOperator: "AND", conditions },
        { sqlMode: true, addWherePrefix: true, formatValues: true, streamFieldsMap },
      );

    it("leaves no dangling connector when it comes first", () => {
      expect(sql([leaf("age", "starts_with", "1"), leaf("city", "=", "x")])).toBe(
        "WHERE city = 'x'",
      );
      expect(sql([leaf("age", "re_match", "1"), leaf("city", "=", "x", "OR")])).toBe(
        "WHERE city = 'x'",
      );
    });

    it("keeps the connectors of the conditions written after the first", () => {
      expect(
        sql([leaf("age", "starts_with", "1"), leaf("city", "=", "x"), leaf("age", ">", 3, "OR")]),
      ).toBe("WHERE city = 'x' OR age > 3");
      expect(sql([leaf("city", "=", "x"), leaf("age", "starts_with", "1")])).toBe(
        "WHERE city = 'x'",
      );
    });

    it("writes the original operators with their connectors as before", () => {
      expect(sql([leaf("city", "=", "x"), leaf("name", "Contains", "a", "OR")])).toBe(
        "WHERE city = 'x' OR name LIKE '%a%'",
      );
    });
  });

  describe("numericLiterals", () => {
    const typed = {
      latency: { label: raw("latency"), value: "latency", type: "Int64" },
      load: { label: raw("load"), value: "load", type: "Float64" },
      name: { label: raw("name"), value: "name", type: "Utf8" },
    };
    const sql = (column: string, operator: string, value: unknown, numericLiterals = true) =>
      buildConditionsString(
        { filterType: "condition", column, operator, value },
        { sqlMode: true, formatValues: true, streamFieldsMap: typed, numericLiterals },
      );

    it("writes numbers unquoted on every numeric type, and only numbers", () => {
      expect(sql("latency", ">", "140")).toBe("latency > 140");
      expect(sql("load", "<=", "1.5")).toBe("load <= 1.5");
      expect(sql("latency", "in", ["95", "180"])).toBe("latency IN (95, 180)");
      expect(sql("latency", "=", "1 OR 1=1")).toBe("latency = '1 OR 1=1'");
      expect(sql("latency", ">", "$min")).toBe("latency > '$min'");
      expect(sql("name", "=", "140")).toBe("name = '140'");
      expect(sql("name", "contains", "1")).toBe("name LIKE '%1%'");
    });

    it("writes a text operator on a numeric column instead of dropping the condition", () => {
      expect(sql("latency", "starts_with", "1")).toBe("latency LIKE '1%'");
      expect(sql("latency", "re_match", "^1")).toBe("regexp_like(latency, '^1')");
    });

    it("changes nothing for callers that leave it out", () => {
      expect(sql("load", "<=", "1.5", false)).toBe("load <= '1.5'");
      expect(sql("latency", ">", "$min", false)).toBe("latency > $min");
      expect(sql("latency", "starts_with", "1", false)).toBe("");
    });
  });

  describe("regex operators", () => {
    const sql = (condition: Record<string, unknown>) =>
      buildConditionsString(
        { filterType: "condition", column: "name", ...condition },
        { sqlMode: true, formatValues: true, streamFieldsMap },
      );

    it("writes re_match as regexp_like with the raw pattern, as the backend does", () => {
      expect(sql({ operator: "re_match", value: "\\bprod\\b" })).toBe(
        "regexp_like(name, '\\bprod\\b')",
      );
    });

    it("writes re_not_match as NOT regexp_like", () => {
      expect(sql({ operator: "re_not_match", value: "^api-" })).toBe(
        "NOT regexp_like(name, '^api-')",
      );
    });

    it("prefixes (?i) for case_insensitive and doubles quotes", () => {
      expect(sql({ operator: "re_match", value: "o'h", case_insensitive: true })).toBe(
        "regexp_like(name, '(?i)o''h')",
      );
    });

    it("leaves the original operators' SQL unchanged", () => {
      expect(sql({ operator: "=", value: "x" })).toBe("name = 'x'");
      expect(sql({ operator: "contains", value: "a" })).toBe("name LIKE '%a%'");
      expect(sql({ operator: "not_contains", value: "a" })).toBe("name NOT LIKE '%a%'");
    });
  });
});
