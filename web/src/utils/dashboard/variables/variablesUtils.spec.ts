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

import { describe, expect, it, vi } from "vitest";
import {
  DATE_VARIABLE_FORMATS,
  formatDateVariable,
  formatDateVariableValue,
  formatInterval,
  getTimeInSecondsBasedOnUnit,
  formatRateInterval,
  processVariableContent,
  escapeHtmlValue,
  normalizeVariableSyntax,
  replaceSqlVariablePlaceholders,
  replaceVariablePlaceholders,
  getReferencedVariableNames,
  placeholderNamesIn,
  getVariablesReferencedInQueries,
  withTimeRangeVariables,
} from "./variablesUtils";
import { SELECT_ALL_VALUE } from "@/utils/dashboard/constants";
import { escapeSqlLiteral, type SqlLiteralSides } from "@/utils/queryUtils";

describe("Variables Utils", () => {
  describe("formatInterval", () => {
    it("should return milliseconds for very small intervals", () => {
      expect(formatInterval(5)).toEqual({ value: 1, unit: "ms" });
      expect(formatInterval(10)).toEqual({ value: 1, unit: "ms" });
    });

    it("should return appropriate millisecond values for small intervals", () => {
      expect(formatInterval(12)).toEqual({ value: 10, unit: "ms" });
      expect(formatInterval(15)).toEqual({ value: 10, unit: "ms" });
      expect(formatInterval(30)).toEqual({ value: 20, unit: "ms" });
      expect(formatInterval(50)).toEqual({ value: 50, unit: "ms" });
      expect(formatInterval(100)).toEqual({ value: 100, unit: "ms" });
    });

    it("should return seconds for medium intervals", () => {
      expect(formatInterval(1000)).toEqual({ value: 1, unit: "s" });
      expect(formatInterval(1500)).toEqual({ value: 1, unit: "s" });
      expect(formatInterval(3000)).toEqual({ value: 2, unit: "s" });
      expect(formatInterval(5000)).toEqual({ value: 5, unit: "s" });
      expect(formatInterval(10000)).toEqual({ value: 10, unit: "s" });
      expect(formatInterval(15000)).toEqual({ value: 15, unit: "s" });
      expect(formatInterval(20000)).toEqual({ value: 20, unit: "s" });
      expect(formatInterval(30000)).toEqual({ value: 30, unit: "s" });
    });

    it("should return minutes for larger intervals", () => {
      expect(formatInterval(60000)).toEqual({ value: 1, unit: "m" });
      expect(formatInterval(90000)).toEqual({ value: 1, unit: "m" });
      expect(formatInterval(120000)).toEqual({ value: 2, unit: "m" });
      expect(formatInterval(300000)).toEqual({ value: 5, unit: "m" });
      expect(formatInterval(600000)).toEqual({ value: 10, unit: "m" });
      expect(formatInterval(900000)).toEqual({ value: 15, unit: "m" });
      expect(formatInterval(1200000)).toEqual({ value: 20, unit: "m" });
      expect(formatInterval(1800000)).toEqual({ value: 30, unit: "m" });
    });

    it("should return hours for very large intervals", () => {
      expect(formatInterval(3600000)).toEqual({ value: 1, unit: "h" });
      expect(formatInterval(7200000)).toEqual({ value: 2, unit: "h" });
      expect(formatInterval(10800000)).toEqual({ value: 3, unit: "h" });
      expect(formatInterval(21600000)).toEqual({ value: 6, unit: "h" });
      expect(formatInterval(43200000)).toEqual({ value: 12, unit: "h" });
      expect(formatInterval(86400000)).toEqual({ value: 12, unit: "h" });
    });

    it("should return days and weeks for massive intervals", () => {
      expect(formatInterval(172800000)).toEqual({ value: 24, unit: "h" });
      expect(formatInterval(604800000)).toEqual({ value: 24, unit: "h" });
      expect(formatInterval(1209600000)).toEqual({ value: 1, unit: "w" });
      expect(formatInterval(2592000000)).toEqual({ value: 30, unit: "d" });
    });

    it("should return years for extremely large intervals", () => {
      expect(formatInterval(31536000000)).toEqual({ value: 1, unit: "y" });
      expect(formatInterval(63072000000)).toEqual({ value: 1, unit: "y" });
    });

    it("should handle edge cases", () => {
      expect(formatInterval(0)).toEqual({ value: 1, unit: "ms" });
      expect(formatInterval(-10)).toEqual({ value: 1, unit: "ms" });
    });
  });

  describe("getTimeInSecondsBasedOnUnit", () => {
    it("should convert milliseconds to seconds", () => {
      expect(getTimeInSecondsBasedOnUnit(1000, "ms")).toBe(1);
      expect(getTimeInSecondsBasedOnUnit(5000, "ms")).toBe(5);
      expect(getTimeInSecondsBasedOnUnit(500, "ms")).toBe(0.5);
    });

    it("should return seconds unchanged", () => {
      expect(getTimeInSecondsBasedOnUnit(60, "s")).toBe(60);
      expect(getTimeInSecondsBasedOnUnit(1, "s")).toBe(1);
      expect(getTimeInSecondsBasedOnUnit(0, "s")).toBe(0);
    });

    it("should convert minutes to seconds", () => {
      expect(getTimeInSecondsBasedOnUnit(1, "m")).toBe(60);
      expect(getTimeInSecondsBasedOnUnit(5, "m")).toBe(300);
      expect(getTimeInSecondsBasedOnUnit(0.5, "m")).toBe(30);
    });

    it("should convert hours to seconds", () => {
      expect(getTimeInSecondsBasedOnUnit(1, "h")).toBe(3600);
      expect(getTimeInSecondsBasedOnUnit(2, "h")).toBe(7200);
      expect(getTimeInSecondsBasedOnUnit(0.5, "h")).toBe(1800);
    });

    it("should convert days to seconds", () => {
      expect(getTimeInSecondsBasedOnUnit(1, "d")).toBe(86400);
      expect(getTimeInSecondsBasedOnUnit(7, "d")).toBe(604800);
      expect(getTimeInSecondsBasedOnUnit(0.5, "d")).toBe(43200);
    });

    it("should convert weeks to seconds", () => {
      expect(getTimeInSecondsBasedOnUnit(1, "w")).toBe(604800);
      expect(getTimeInSecondsBasedOnUnit(2, "w")).toBe(1209600);
      expect(getTimeInSecondsBasedOnUnit(0.5, "w")).toBe(302400);
    });

    it("should convert years to seconds (using approximation)", () => {
      expect(getTimeInSecondsBasedOnUnit(1, "y")).toBe(7257600); // 1 * 60 * 60 * 24 * 7 * 12 (approximate)
      expect(getTimeInSecondsBasedOnUnit(2, "y")).toBe(14515200);
    });

    it("should return original value for unknown units", () => {
      expect(getTimeInSecondsBasedOnUnit(100, "unknown")).toBe(100);
      expect(getTimeInSecondsBasedOnUnit(50, "")).toBe(50);
      expect(getTimeInSecondsBasedOnUnit(25, null)).toBe(25);
    });

    it("should handle edge cases", () => {
      expect(getTimeInSecondsBasedOnUnit(0, "h")).toBe(0);
      expect(getTimeInSecondsBasedOnUnit(-5, "m")).toBe(-300);
    });
  });

  describe("formatRateInterval", () => {
    it("should format intervals with only seconds", () => {
      expect(formatRateInterval(30)).toBe("30s");
      expect(formatRateInterval(45)).toBe("45s");
      expect(formatRateInterval(59)).toBe("59s");
    });

    it("should format intervals with minutes and seconds", () => {
      expect(formatRateInterval(90)).toBe("1m30s");
      expect(formatRateInterval(125)).toBe("2m5s");
      expect(formatRateInterval(3599)).toBe("59m59s");
    });

    it("should format intervals with hours, minutes and seconds", () => {
      expect(formatRateInterval(3661)).toBe("1h1m1s");
      expect(formatRateInterval(7200)).toBe("2h");
      expect(formatRateInterval(7290)).toBe("2h1m30s");
    });

    it("should format intervals with days, hours, minutes and seconds", () => {
      expect(formatRateInterval(86400)).toBe("1d");
      expect(formatRateInterval(90061)).toBe("1d1h1m1s");
      expect(formatRateInterval(172800)).toBe("2d");
      expect(formatRateInterval(176461)).toBe("2d1h1m1s");
    });

    it("should handle zero interval", () => {
      expect(formatRateInterval(0)).toBe("");
    });

    it("should handle intervals with only minutes", () => {
      expect(formatRateInterval(60)).toBe("1m");
      expect(formatRateInterval(120)).toBe("2m");
      expect(formatRateInterval(600)).toBe("10m");
    });

    it("should handle intervals with only hours", () => {
      expect(formatRateInterval(3600)).toBe("1h");
      expect(formatRateInterval(10800)).toBe("3h");
    });

    it("should handle large intervals", () => {
      expect(formatRateInterval(604800)).toBe("7d");
      expect(formatRateInterval(694861)).toBe("8d1h1m1s");
    });
  });

  describe("processVariableContent", () => {
    const mockVariablesData = {
      values: [
        { name: "region", value: "us-east-1" },
        { name: "service", value: ["api", "web", "db"] },
        { name: "env", value: "production" },
        { name: "empty", value: "" },
        { name: "null", value: null },
      ],
    };

    it("should replace simple variable placeholders", () => {
      const content = "SELECT * FROM logs WHERE region = '${region}' AND env = '${env}'";
      const expected = "SELECT * FROM logs WHERE region = 'us-east-1' AND env = 'production'";

      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should replace alternative syntax variable placeholders", () => {
      const content = "SELECT * FROM logs WHERE region = '$region' AND env = '$env'";
      const expected = "SELECT * FROM logs WHERE region = 'us-east-1' AND env = 'production'";

      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    // Deliberate: this function only renders HTML/Markdown panel text (its sole callers are
    // HTMLRenderer.vue and MarkdownRenderer.vue), where a comma list is the readable form.
    // PromQL/SQL panel queries go through usePanelVariableSubstitution.replaceQueryValue,
    // which already pipe-joins for promql — do not "fix" this default to `|`.
    it("should handle array values with default comma separation", () => {
      const content = "SELECT * FROM logs WHERE service IN (${service})";
      const expected = "SELECT * FROM logs WHERE service IN (api,web,db)";

      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("keeps the comma default for a regex-shaped placeholder in display text", () => {
      const content = 'up{service=~"$service"}';

      expect(processVariableContent(content, mockVariablesData)).toBe('up{service=~"api,web,db"}');
    });

    it("should handle array values with CSV formatting", () => {
      const content = "SELECT * FROM logs WHERE service IN (${service:csv})";
      const expected = "SELECT * FROM logs WHERE service IN (api,web,db)";

      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should handle array values with pipe formatting", () => {
      const content = "SELECT * FROM logs WHERE service REGEXP '${service:pipe}'";
      const expected = "SELECT * FROM logs WHERE service REGEXP 'api|web|db'";

      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should handle array values with double quote formatting", () => {
      const content = "SELECT * FROM logs WHERE service IN (${service:doublequote})";
      const expected = 'SELECT * FROM logs WHERE service IN ("api","web","db")';

      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should handle array values with single quote formatting", () => {
      const content = "SELECT * FROM logs WHERE service IN (${service:singlequote})";
      const expected = "SELECT * FROM logs WHERE service IN ('api','web','db')";

      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should handle empty values", () => {
      const content = "SELECT * FROM logs WHERE field = '${empty}'";
      const expected = "SELECT * FROM logs WHERE field = ''";

      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should handle null values", () => {
      const content = "SELECT * FROM logs WHERE field = '${null}'";
      // Null values are replaced with SELECT_ALL_VALUE sentinel
      const expected = "SELECT * FROM logs WHERE field = '_o2_all_'";

      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should handle multiple occurrences of the same variable", () => {
      const content = "${region}-${region}-${region}";
      const expected = "us-east-1-us-east-1-us-east-1";

      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should handle content with no variables", () => {
      const content = "SELECT * FROM logs WHERE timestamp > '2023-01-01'";

      expect(processVariableContent(content, mockVariablesData)).toBe(content);
    });

    it("should handle undefined variables data", () => {
      const content = "SELECT * FROM logs WHERE region = '${region}'";

      expect(processVariableContent(content, null)).toBe(content);
      expect(processVariableContent(content, undefined)).toBe(content);
    });

    it("should handle empty variables data", () => {
      const content = "SELECT * FROM logs WHERE region = '${region}'";
      const emptyData = { values: [] };

      expect(processVariableContent(content, emptyData)).toBe(content);
    });

    it("should handle variables without names", () => {
      const content = "SELECT * FROM logs WHERE region = '${region}'";
      const invalidData = {
        values: [
          { value: "us-east-1" }, // missing name
          { name: "", value: "test" }, // empty name
        ],
      };

      expect(processVariableContent(content, invalidData)).toBe(content);
    });

    it("should handle complex content with mixed variable types", () => {
      const content = `
        SELECT * FROM logs 
        WHERE region = '\${region}' 
        AND service IN (\${service:singlequote})
        AND env = '$env'
        AND query REGEXP '\${service:pipe}'
      `;

      const expected = `
        SELECT * FROM logs 
        WHERE region = 'us-east-1' 
        AND service IN ('api','web','db')
        AND env = 'production'
        AND query REGEXP 'api|web|db'
      `;

      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should escape special regex characters in placeholders", () => {
      const specialCharContent = "test ${region} test";
      const result = processVariableContent(specialCharContent, mockVariablesData);
      expect(result).toBe("test us-east-1 test");
    });

    it("passes each formatted value through escapeValue", () => {
      const data = {
        values: [
          { name: "x", value: '<b a="1">\'&' },
          { name: "list", value: ["<a>", "b"] },
          { name: "none", value: null },
        ],
      };

      expect(
        processVariableContent("$x ${list:doublequote} $none", data, undefined, {
          escapeValue: escapeHtmlValue,
        }),
      ).toBe(
        "&lt;b&#32;a&#61;&quot;1&quot;&gt;&#39;&amp; &quot;&lt;a&gt;&quot;,&quot;b&quot; _o2_all_",
      );
    });
  });

  describe("Additional Edge Cases and Boundary Tests", () => {
    describe("formatInterval additional tests", () => {
      it("should handle exactly boundary values", () => {
        // Test exact boundary values
        expect(formatInterval(11)).toEqual({ value: 10, unit: "ms" }); // Just over 10
        expect(formatInterval(16)).toEqual({ value: 20, unit: "ms" }); // Just over 15
        expect(formatInterval(151)).toEqual({ value: 200, unit: "ms" }); // Just over 150
        expect(formatInterval(1501)).toEqual({ value: 2, unit: "s" }); // Just over 1500
      });

      it("should handle very large numbers", () => {
        expect(formatInterval(Number.MAX_SAFE_INTEGER)).toEqual({ value: 1, unit: "y" });
        expect(formatInterval(999999999999)).toEqual({ value: 1, unit: "y" });
      });

      it("should handle floating point numbers", () => {
        expect(formatInterval(10.5)).toEqual({ value: 10, unit: "ms" });
        expect(formatInterval(1500.7)).toEqual({ value: 2, unit: "s" });
        expect(formatInterval(3600000.1)).toEqual({ value: 1, unit: "h" });
      });

      it("should handle negative numbers", () => {
        expect(formatInterval(-5)).toEqual({ value: 1, unit: "ms" });
        expect(formatInterval(-100)).toEqual({ value: 1, unit: "ms" });
      });

      it("should handle non-numeric inputs as best as possible", () => {
        expect(formatInterval(null)).toEqual({ value: 1, unit: "ms" }); // null <= 10 is true
        expect(formatInterval(undefined)).toEqual({ value: 1, unit: "y" }); // undefined comparisons fail, goes to default
        expect(formatInterval(NaN)).toEqual({ value: 1, unit: "y" }); // NaN comparisons are all false, goes to default
      });
    });

    describe("getTimeInSecondsBasedOnUnit additional tests", () => {
      it("should handle floating point inputs", () => {
        expect(getTimeInSecondsBasedOnUnit(1.5, "m")).toBe(90);
        expect(getTimeInSecondsBasedOnUnit(2.5, "h")).toBe(9000);
        expect(getTimeInSecondsBasedOnUnit(0.1, "d")).toBe(8640);
      });

      it("should handle very large numbers", () => {
        expect(getTimeInSecondsBasedOnUnit(1000, "y")).toBe(7257600000);
        expect(getTimeInSecondsBasedOnUnit(10000, "d")).toBe(864000000);
      });

      it("should handle case sensitivity in units", () => {
        expect(getTimeInSecondsBasedOnUnit(1, "MS")).toBe(1); // Different case should return original
        expect(getTimeInSecondsBasedOnUnit(1, "S")).toBe(1);
        expect(getTimeInSecondsBasedOnUnit(1, "M")).toBe(1);
      });

      it("should handle null and undefined inputs", () => {
        expect(getTimeInSecondsBasedOnUnit(null, "s")).toBe(null); // null * 1 = null
        expect(getTimeInSecondsBasedOnUnit(undefined, "s")).toBe(undefined); // undefined * 1 = undefined
        expect(getTimeInSecondsBasedOnUnit(5, null)).toBe(5);
        expect(getTimeInSecondsBasedOnUnit(5, undefined)).toBe(5);
      });
    });

    describe("formatRateInterval additional tests", () => {
      it("should handle very large intervals", () => {
        expect(formatRateInterval(31536000)).toBe("365d"); // 1 year in seconds
        expect(formatRateInterval(2592000)).toBe("30d"); // 30 days
      });

      it("should handle complex combinations", () => {
        expect(formatRateInterval(90061)).toBe("1d1h1m1s"); // 1 day, 1 hour, 1 minute, 1 second
        expect(formatRateInterval(93784)).toBe("1d2h3m4s"); // 1 day, 2 hours, 3 minutes, 4 seconds
      });

      it("should handle floating point inputs", () => {
        expect(formatRateInterval(90.5)).toBe("1m30.5s"); // Floating point seconds are preserved
        expect(formatRateInterval(3661.7)).toBe("1h1m1.699999999999818s"); // Account for floating point precision
      });

      it("should handle negative and edge case inputs", () => {
        expect(formatRateInterval(-1)).toBe("");
        expect(formatRateInterval(null)).toBe("");
        expect(formatRateInterval(undefined)).toBe("");
        expect(formatRateInterval(NaN)).toBe("");
      });
    });

    describe("processVariableContent additional tests", () => {
      const extendedMockData = {
        values: [
          { name: "region", value: "us-east-1" },
          { name: "service", value: ["api", "web", "db", "cache"] },
          { name: "env", value: "production" },
          { name: "numbers", value: [1, 2, 3, 4, 5] },
          { name: "booleans", value: [true, false] },
          { name: "mixed", value: ["string", 123, true] },
          { name: "special_chars", value: "test@#$%^&*()_+" },
          { name: "unicode", value: "测试数据" },
        ],
      };

      it("should handle numeric array values", () => {
        const content = "SELECT * WHERE id IN (${numbers})";
        const expected = "SELECT * WHERE id IN (1,2,3,4,5)";
        expect(processVariableContent(content, extendedMockData)).toBe(expected);
      });

      it("should handle boolean array values", () => {
        const content = "SELECT * WHERE active IN (${booleans:csv})";
        const expected = "SELECT * WHERE active IN (true,false)";
        expect(processVariableContent(content, extendedMockData)).toBe(expected);
      });

      it("should handle mixed type array values", () => {
        const content = "SELECT * WHERE field IN (${mixed})";
        const expected = "SELECT * WHERE field IN (string,123,true)";
        expect(processVariableContent(content, extendedMockData)).toBe(expected);
      });

      it("should handle special characters in variable values", () => {
        const content = "SELECT * WHERE field = '${special_chars}'";
        const expected = "SELECT * WHERE field = 'test@#$%^&*()_+'";
        expect(processVariableContent(content, extendedMockData)).toBe(expected);
      });

      it("should handle unicode characters", () => {
        const content = "SELECT * WHERE field = '${unicode}'";
        const expected = "SELECT * WHERE field = '测试数据'";
        expect(processVariableContent(content, extendedMockData)).toBe(expected);
      });

      it("should handle larger arrays with formatting", () => {
        const content = "SELECT * FROM logs WHERE service IN (${service:doublequote})";
        const expected = 'SELECT * FROM logs WHERE service IN ("api","web","db","cache")';
        expect(processVariableContent(content, extendedMockData)).toBe(expected);
      });

      it("should handle nested variable-like patterns that aren't variables", () => {
        const content =
          "SELECT * FROM logs WHERE field LIKE '${region}' AND other = '$not_a_variable'";
        const expected =
          "SELECT * FROM logs WHERE field LIKE 'us-east-1' AND other = '$not_a_variable'";
        expect(processVariableContent(content, extendedMockData)).toBe(expected);
      });

      it("should handle malformed variable patterns", () => {
        const content =
          "SELECT * FROM logs WHERE field = '${' AND other = '}' AND valid = '${region}'";
        const expected =
          "SELECT * FROM logs WHERE field = '${' AND other = '}' AND valid = 'us-east-1'";
        expect(processVariableContent(content, extendedMockData)).toBe(expected);
      });

      it("should handle variables in different contexts", () => {
        const content = `
          {
            "query": "\${region}",
            "filters": [
              { "field": "service", "value": "\${service:pipe}" },
              { "field": "env", "operator": "=", "value": "\${env}" }
            ]
          }
        `;
        const expected = `
          {
            "query": "us-east-1",
            "filters": [
              { "field": "service", "value": "api|web|db|cache" },
              { "field": "env", "operator": "=", "value": "production" }
            ]
          }
        `;
        expect(processVariableContent(content, extendedMockData)).toBe(expected);
      });

      it("should handle variables with very long content", () => {
        const longArray = new Array(100).fill(0).map((_, i) => `item${i}`);
        const longData = { values: [{ name: "longlist", value: longArray }] };
        const content = "SELECT * WHERE id IN (${longlist:csv})";
        const result = processVariableContent(content, longData);
        expect(result).toContain("item0,item1,item2");
        expect(result).toContain("item99");
      });
    });
  });

  describe("normalizeVariableSyntax", () => {
    it("should normalize mustache with spaces", () => {
      expect(normalizeVariableSyntax("{{ hello }}")).toBe("{{hello}}");
      expect(normalizeVariableSyntax("{{  hello  }}")).toBe("{{hello}}");
      expect(normalizeVariableSyntax("{{ hello}}")).toBe("{{hello}}");
      expect(normalizeVariableSyntax("{{hello }}")).toBe("{{hello}}");
    });

    it("should normalize mustache with format specifier and spaces", () => {
      expect(normalizeVariableSyntax("{{ hello : csv }}")).toBe("{{hello:csv}}");
      expect(normalizeVariableSyntax("{{ hello:csv }}")).toBe("{{hello:csv}}");
      expect(normalizeVariableSyntax("{{hello : pipe}}")).toBe("{{hello:pipe}}");
      expect(normalizeVariableSyntax("{{ hello :doublequote }}")).toBe("{{hello:doublequote}}");
      expect(normalizeVariableSyntax("{{ hello : singlequote }}")).toBe("{{hello:singlequote}}");
    });

    it("should normalize dollar-brace with spaces", () => {
      expect(normalizeVariableSyntax("${ hello }")).toBe("${hello}");
      expect(normalizeVariableSyntax("${  hello  }")).toBe("${hello}");
      expect(normalizeVariableSyntax("${ hello}")).toBe("${hello}");
      expect(normalizeVariableSyntax("${hello }")).toBe("${hello}");
    });

    it("should normalize dollar-brace with format specifier and spaces", () => {
      expect(normalizeVariableSyntax("${ hello : csv }")).toBe("${hello:csv}");
      expect(normalizeVariableSyntax("${ hello:pipe }")).toBe("${hello:pipe}");
      expect(normalizeVariableSyntax("${hello : doublequote}")).toBe("${hello:doublequote}");
    });

    it("should not alter already-normalized syntax", () => {
      expect(normalizeVariableSyntax("{{hello}}")).toBe("{{hello}}");
      expect(normalizeVariableSyntax("${hello}")).toBe("${hello}");
      expect(normalizeVariableSyntax("$hello")).toBe("$hello");
      expect(normalizeVariableSyntax("{{hello:csv}}")).toBe("{{hello:csv}}");
    });

    it("should not alter bare dollar-sign variables", () => {
      expect(normalizeVariableSyntax("$hello")).toBe("$hello");
    });

    it("should handle multiple variables in one string", () => {
      expect(normalizeVariableSyntax("{{ a }} and ${ b } and {{c:csv}}")).toBe(
        "{{a}} and ${b} and {{c:csv}}",
      );
    });

    it("should handle variables with hyphens and underscores", () => {
      expect(normalizeVariableSyntax("{{ k8s-cluster_name }}")).toBe("{{k8s-cluster_name}}");
      expect(normalizeVariableSyntax("${ k8s-cluster_name }")).toBe("${k8s-cluster_name}");
    });

    it("should not break non-variable content", () => {
      const content = "SELECT * FROM logs WHERE timestamp > '2023-01-01'";
      expect(normalizeVariableSyntax(content)).toBe(content);
    });
  });

  describe("processVariableContent with spaces", () => {
    const mockVariablesData = {
      values: [
        { name: "region", value: "us-east-1" },
        { name: "service", value: ["api", "web", "db"] },
      ],
    };

    it("should replace mustache variables with spaces", () => {
      const content = "SELECT * FROM logs WHERE region = '{{ region }}'";
      const expected = "SELECT * FROM logs WHERE region = 'us-east-1'";
      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should replace dollar-brace variables with spaces", () => {
      const content = "SELECT * FROM logs WHERE region = '${ region }'";
      const expected = "SELECT * FROM logs WHERE region = 'us-east-1'";
      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should replace mustache variables with format specifier and spaces", () => {
      const content = "SELECT * FROM logs WHERE service IN ({{ service : csv }})";
      const expected = "SELECT * FROM logs WHERE service IN (api,web,db)";
      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should replace dollar-brace variables with format specifier and spaces", () => {
      const content = "SELECT * FROM logs WHERE service REGEXP '${ service : pipe }'";
      const expected = "SELECT * FROM logs WHERE service REGEXP 'api|web|db'";
      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });

    it("should handle mixed spaced and non-spaced variables", () => {
      const content = "{{ region }} and ${region} and {{ service : csv }}";
      const expected = "us-east-1 and us-east-1 and api,web,db";
      expect(processVariableContent(content, mockVariablesData)).toBe(expected);
    });
  });

  describe("Integration Tests", () => {
    it("should work together for time-based variable processing", () => {
      const interval = 3600000; // 1 hour in ms
      const formatted = formatInterval(interval);
      const seconds = getTimeInSecondsBasedOnUnit(formatted.value, formatted.unit);
      const rateFormatted = formatRateInterval(seconds);

      expect(formatted).toEqual({ value: 1, unit: "h" });
      expect(seconds).toBe(3600);
      expect(rateFormatted).toBe("1h");
    });

    it("should handle variable replacement with time formatting", () => {
      const variablesData = {
        values: [
          { name: "interval", value: "1h" },
          { name: "services", value: ["api", "web"] },
        ],
      };

      const query =
        "rate(requests[${interval}]) by (service) where service in (${services:singlequote})";
      const processed = processVariableContent(query, variablesData);

      expect(processed).toBe("rate(requests[1h]) by (service) where service in ('api','web')");
    });
  });

  describe("replaceVariablePlaceholders", () => {
    const values: Record<string, string> = { traceid: "abc123", traceid_sql: "xyz789" };
    const resolveFrom =
      (map: Record<string, string>) =>
      ({ name }: { name: string }) =>
        map[name];

    it.each([
      ["$traceid_sql", "xyz789"],
      ["${traceid_sql}", "xyz789"],
      ["{{traceid_sql}}", "xyz789"],
      ["$traceid", "abc123"],
    ])("resolves %s to the longest matching variable", (placeholder, expected) => {
      expect(
        replaceVariablePlaceholders(placeholder, ["traceid", "traceid_sql"], resolveFrom(values)),
      ).toBe(expected);
      expect(
        replaceVariablePlaceholders(placeholder, ["traceid_sql", "traceid"], resolveFrom(values)),
      ).toBe(expected);
    });

    it("keeps concatenating a literal suffix onto the longest defined prefix", () => {
      expect(
        replaceVariablePlaceholders("'$env-api' $env_west", ["env"], resolveFrom({ env: "prod" })),
      ).toBe("'prod-api' prod_west");
    });

    it("leaves unknown placeholders untouched", () => {
      expect(
        replaceVariablePlaceholders("$other ${other} {{other}}", ["traceid"], resolveFrom(values)),
      ).toBe("$other ${other} {{other}}");
    });

    it("keeps the placeholder when resolve returns undefined instead of using a shorter name", () => {
      expect(
        replaceVariablePlaceholders(
          "$traceid_sql",
          ["traceid", "traceid_sql"],
          resolveFrom({ traceid: "abc123" }),
        ),
      ).toBe("$traceid_sql");
    });

    it("does not rescan substituted values", () => {
      expect(
        replaceVariablePlaceholders(
          "$traceid",
          ["traceid", "traceid_sql"],
          resolveFrom({ traceid: "$traceid_sql", traceid_sql: "xyz789" }),
        ),
      ).toBe("$traceid_sql");
    });

    it("inserts replacement-pattern characters literally", () => {
      expect(replaceVariablePlaceholders("$v", ["v"], () => "$& $1 $$")).toBe("$& $1 $$");
    });

    it("matches names containing regex metacharacters literally", () => {
      expect(replaceVariablePlaceholders("$a.b $aXb", ["a.b"], () => "hit")).toBe("hit $aXb");
    });

    it("passes the format of braced and mustache placeholders", () => {
      const seen: (string | undefined)[] = [];
      replaceVariablePlaceholders("${v:csv} {{ v : pipe }} $v", ["v"], ({ format }) => {
        seen.push(format);
        return "";
      });
      expect(seen).toEqual(["csv", "pipe", undefined]);
    });

    it("leaves unsupported formats untouched", () => {
      expect(replaceVariablePlaceholders("${v:json} {{v:json}}", ["v"], () => "hit")).toBe(
        "${v:json} {{v:json}}",
      );
    });

    it("flags placeholders wrapped in single quotes", () => {
      const quoted: boolean[] = [];
      replaceVariablePlaceholders("'$v' $v '${v}' '$v-x'", ["v"], (p) => {
        quoted.push(p.quoted);
        return "";
      });
      expect(quoted).toEqual([true, false, true, false]);
    });

    it("returns the text unchanged when there are no names", () => {
      expect(replaceVariablePlaceholders("$v", [], () => "hit")).toBe("$v");
    });
  });

  describe("replaceSqlVariablePlaceholders", () => {
    const escaped =
      (value: string) =>
      ({ sides }: { sides: SqlLiteralSides }) =>
        escapeSqlLiteral(value, sides);

    it.each([
      "WHERE a = '$v' AND b LIKE '%$v%' AND c NOT LIKE '${v}%' AND d IN ('$v', 'z')",
      "WHERE b LIKE $v OR c LIKE '%' || '$v'",
      `SELECT '$v' AS "x LIKE" FROM "t" WHERE c ILIKE '{{v}}%' -- LIKE`,
    ])(
      "writes exactly what replaceVariablePlaceholders writes when no pattern is split: %s",
      (text) => {
        for (const value of ["plain", "it's", "C:\\temp\\", "50%", "a\\b"]) {
          expect(replaceSqlVariablePlaceholders(text, ["v"], escaped(value))).toBe(
            replaceVariablePlaceholders(text, ["v"], escaped(value)),
          );
        }
      },
    );

    it("puts only the author's LIKE and ILIKE patterns that hold pieces in parentheses", () => {
      expect(
        replaceSqlVariablePlaceholders(
          "WHERE a = '$v' AND b LIKE '%$v%' AND c ilike '$v%' AND d NOT LIKE '%${v}'",
          ["v"],
          escaped("a''b"),
        ),
      ).toBe(
        "WHERE a = 'a''' || '''b' AND b LIKE ('%a''' || '''b%') AND c ilike ('a''' || '''b%')" +
          " AND d NOT LIKE ('%a''' || '''b')",
      );
    });

    it("wraps a pattern that a trailing backslash splits, wherever its placeholder sits", () => {
      expect(
        replaceSqlVariablePlaceholders(
          "WHERE p LIKE '%$dir' OR p LIKE '$dir%$dir'",
          ["dir"],
          escaped("C:\\logs\\"),
        ),
      ).toBe(
        "WHERE p LIKE ('%C:\\logs' || chr(92) || '') OR p LIKE ('C:\\logs\\%C:\\logs' || chr(92) || '')",
      );
    });

    it("skips quotes in names and comments when it finds the patterns", () => {
      expect(
        replaceSqlVariablePlaceholders(
          `SELECT "it's" FROM "t" /* don't LIKE */ WHERE c = '$v' -- it's LIKE`,
          ["v"],
          escaped("x\\"),
        ),
      ).toBe(`SELECT "it's" FROM "t" /* don't LIKE */ WHERE c = 'x' || chr(92) || '' -- it's LIKE`);
    });

    it("leaves a placeholder the resolver skips", () => {
      expect(replaceSqlVariablePlaceholders("WHERE c LIKE '%$v%'", ["v"], () => undefined)).toBe(
        "WHERE c LIKE '%$v%'",
      );
    });
  });

  describe("getReferencedVariableNames", () => {
    it("reports only the longest matching name for each placeholder", () => {
      expect([
        ...getReferencedVariableNames(
          ["WHERE a = '$traceid_sql'", undefined, "{{env}}"],
          ["traceid", "traceid_sql", "env"],
        ),
      ]).toEqual(["traceid_sql", "env"]);
    });
  });

  describe("getVariablesReferencedInQueries", () => {
    it("returns referenced non ad hoc variables in definition order", () => {
      const variables = [
        { name: "traceid", type: "textbox" },
        { name: "traceid_sql", type: "textbox" },
        { name: "env", type: "dynamic_filters" },
      ];
      expect(
        getVariablesReferencedInQueries(variables, [
          { query: "WHERE a = '$traceid_sql' AND $env" },
        ])?.map((v) => v.name),
      ).toEqual(["traceid_sql"]);
    });

    it("returns undefined without variables", () => {
      expect(getVariablesReferencedInQueries(undefined, [{ query: "$a" }])).toBeUndefined();
    });

    it("includes variables used only in a formula", () => {
      expect(
        getVariablesReferencedInQueries(
          [{ name: "factor", type: "textbox" }],
          [{ query: "", config: { formula: "A * $factor" } }],
        )?.map((v) => v.name),
      ).toEqual(["factor"]);
    });
  });

  describe("processVariableContent with shared name prefixes", () => {
    it("resolves each placeholder to its own variable regardless of definition order", () => {
      const variablesData = {
        values: [
          { name: "traceid", value: "abc123" },
          { name: "traceid_sql", value: "xyz789" },
        ],
      };
      expect(processVariableContent("$traceid | $traceid_sql", variablesData)).toBe(
        "abc123 | xyz789",
      );
    });
  });

  describe("processVariableContent URL formats", () => {
    const data = {
      values: [
        { name: "q", value: "a b&c#d" },
        { name: "hosts", value: ["web 1", "db/2"] },
        { name: "all", value: [SELECT_ALL_VALUE] },
        { name: "single_all", value: SELECT_ALL_VALUE },
        { name: "cleared", value: [] },
      ],
    };

    it("percent-encodes scalar and multi values", () => {
      expect(processVariableContent("?q=${q:percentencode}", data)).toBe("?q=a%20b%26c%23d");
      expect(processVariableContent("?h={{hosts:percentencode}}", data)).toBe(
        "?h=web%201%2Cdb%2F2",
      );
    });

    it("renders queryparam as one var- pair per value", () => {
      expect(processVariableContent("?${q:queryparam}", data)).toBe("?var-q=a%20b%26c%23d");
      expect(processVariableContent("?${hosts:queryparam}", data)).toBe(
        "?var-hosts=web%201&var-hosts=db%2F2",
      );
    });

    it("keeps the All sentinel in URL formats so dashboard links round-trip", () => {
      const options = { allLabel: "All" };
      expect(processVariableContent("${all:queryparam}", data, undefined, options)).toBe(
        `var-all=${SELECT_ALL_VALUE}`,
      );
      expect(processVariableContent("${single_all:percentencode}", data, undefined, options)).toBe(
        SELECT_ALL_VALUE,
      );
      expect(processVariableContent("${cleared:queryparam}", data, undefined, options)).toBe(
        `var-cleared=${SELECT_ALL_VALUE}`,
      );
    });

    it("does not parse the content-only formats in query substitution", () => {
      const resolve = () => "X";
      expect(replaceVariablePlaceholders("${q:percentencode}", ["q"], resolve)).toBe(
        "${q:percentencode}",
      );
    });
  });

  describe("processVariableContent listSeparator", () => {
    const data = { values: [{ name: "h", value: ["a", "b"] }] };

    it("joins an unformatted multi-value with the given separator", () => {
      expect(processVariableContent("$h", data, undefined, { listSeparator: ", " })).toBe("a, b");
    });

    it("leaves explicit formats and the default join alone", () => {
      const options = { listSeparator: ", " };
      expect(processVariableContent("${h:csv}", data, undefined, options)).toBe("a,b");
      expect(processVariableContent("${h:pipe}", data, undefined, options)).toBe("a|b");
      expect(processVariableContent("$h", data)).toBe("a,b");
    });
  });

  describe("processVariableContent mask", () => {
    const data = {
      values: [
        { name: "q", type: "query_values", value: "alice" },
        { name: "c", type: "custom", value: "logo" },
        { name: "s", type: "custom", scope: "global", value: "g" },
        { name: "s", type: "query_values", scope: "panels", panelId: "p1", value: "bob" },
      ],
    };

    it("prints the token for masked types in every format and fills the rest", () => {
      const options = { mask: { types: ["query_values"], token: "T" } };
      expect(
        processVariableContent(
          "$q ${q:percentencode} ${q:queryparam} $c",
          data,
          undefined,
          options,
        ),
      ).toBe("T T T logo");
    });

    it("calls onUse only when a masked placeholder is substituted", () => {
      const onUse = vi.fn();
      const mask = { types: ["query_values"], token: "T", onUse };
      processVariableContent("$c q", data, undefined, { mask });
      expect(onUse).not.toHaveBeenCalled();
      processVariableContent("$q ${q}", data, undefined, { mask });
      expect(onUse).toHaveBeenCalledTimes(2);
    });

    it("masks a name when any scope's variable has a masked type", () => {
      expect(
        processVariableContent(
          "$s",
          data,
          { panelId: "p1" },
          { mask: { types: ["query_values"], token: "T" } },
        ),
      ).toBe("T");
    });
  });

  describe("processVariableContent All and cleared values", () => {
    const data = {
      values: [
        { name: "multi_all", value: [SELECT_ALL_VALUE] },
        { name: "single_all", value: SELECT_ALL_VALUE },
        { name: "cleared", value: [] },
        { name: "unset", value: null },
      ],
    };

    it("prints the All label and an empty string with allLabel", () => {
      const options = { allLabel: "All" };
      expect(
        processVariableContent(
          "$multi_all|${single_all}|${multi_all:doublequote}|$cleared|$unset",
          data,
          undefined,
          options,
        ),
      ).toBe('All|All|"All"||');
    });

    it("keeps the sentinel in a link query value so saved links round-trip", () => {
      expect(
        processVariableContent(
          "[d](/web/dashboards?var-a=$multi_all&var-b={{single_all}}&var-c=${cleared}) $multi_all",
          data,
          undefined,
          { allLabel: "All" },
        ),
      ).toBe(
        `[d](/web/dashboards?var-a=${SELECT_ALL_VALUE}&var-b=${SELECT_ALL_VALUE}&var-c=${SELECT_ALL_VALUE}) All`,
      );
    });

    it("keeps the sentinel after an HTML-escaped query separator", () => {
      expect(
        processVariableContent("[d](/d?var-a=x&amp;var-b=$multi_all)", data, undefined, {
          allLabel: "All",
        }),
      ).toBe(`[d](/d?var-a=x&amp;var-b=${SELECT_ALL_VALUE})`);
    });

    it("prints a scalar All unformatted and a multi-select All formatted", () => {
      expect(
        processVariableContent(
          "${single_all:doublequote} ${multi_all:doublequote}",
          data,
          undefined,
          {
            allLabel: "All",
          },
        ),
      ).toBe('All "All"');
    });

    it("prints the All label after an = that is not a URL query value", () => {
      expect(processVariableContent("env=$multi_all", data, undefined, { allLabel: "All" })).toBe(
        "env=All",
      );
    });

    it("prints the All label for the sentinel inside a mixed selection", () => {
      const mixed = { values: [{ name: "m", value: ["web", SELECT_ALL_VALUE] }] };
      expect(processVariableContent("$m", mixed, undefined, { allLabel: "All" })).toBe("web,All");
    });

    it("keeps the sentinel without allLabel", () => {
      expect(processVariableContent("$multi_all|$single_all|$cleared|$unset", data)).toBe(
        [SELECT_ALL_VALUE, SELECT_ALL_VALUE, SELECT_ALL_VALUE, SELECT_ALL_VALUE].join("|"),
      );
    });
  });

  describe("withTimeRangeVariables", () => {
    const time = {
      start_time: new Date(1_700_000_000_000_000),
      end_time: new Date(1_700_000_360_000_000),
    };

    it("appends start_time and end_time in the selected time's unit", () => {
      const result = withTimeRangeVariables({ values: [{ name: "env", value: "prod" }] }, time);
      expect(processVariableContent("${start_time}-{{end_time}}", result)).toBe(
        "1700000000000000-1700000360000000",
      );
      expect(result.values[0]).toEqual({ name: "env", value: "prod" });
    });

    it("keeps an unset scoped variable of the same name unset", () => {
      const result = withTimeRangeVariables(
        { values: [{ name: "start_time", scope: "panels", panelId: "p1", value: null }] },
        time,
      );
      expect(result.values).toHaveLength(2);
      expect(processVariableContent("${start_time}", result, { panelId: "p1" })).toBe(
        SELECT_ALL_VALUE,
      );
    });

    it("lets a dashboard variable of the same name win", () => {
      const result = withTimeRangeVariables(
        { values: [{ name: "start_time", value: "mine" }] },
        time,
      );
      expect(processVariableContent("${start_time}", result, { panelId: "p1" })).toBe("mine");
    });

    it("leaves the placeholder untouched while the range is unset", () => {
      const data = { values: [] };
      expect(withTimeRangeVariables(data, undefined)).toBe(data);
      expect(
        withTimeRangeVariables(data, { start_time: new Date(NaN), end_time: new Date() }),
      ).toBe(data);
      expect(processVariableContent("${start_time}", withTimeRangeVariables(data, undefined))).toBe(
        "${start_time}",
      );
    });
  });

  describe("formatDateVariableValue", () => {
    it("formats the six named formats", () => {
      expect(formatDateVariableValue("2026-03-08", "iso")).toBe("2026-03-08");
      expect(formatDateVariableValue("2026-03-08", "dmy")).toBe("08/03/2026");
      expect(formatDateVariableValue("2026-03-08", "mdy")).toBe("03/08/2026");
      expect(formatDateVariableValue("2026-03-08", "epoch")).toBe("1772928000");
      expect(formatDateVariableValue("2026-03-08", "epochms")).toBe("1772928000000");
      expect(formatDateVariableValue("2026-03-08", "epochus")).toBe("1772928000000000");
    });

    it("lists every format and tries the longer epoch names first", () => {
      expect([...DATE_VARIABLE_FORMATS]).toEqual([
        "iso",
        "dmy",
        "mdy",
        "epochms",
        "epochus",
        "epoch",
      ]);
    });

    it("gives 00:00 UTC of the date for every epoch format", () => {
      expect(formatDateVariableValue("2026-07-01", "epoch")).toBe("1782864000");
      expect(formatDateVariableValue("2026-07-01", "epochms")).toBe("1782864000000");
      expect(formatDateVariableValue("2026-07-01", "epochus")).toBe("1782864000000000");
      expect(formatDateVariableValue("1969-12-31", "epoch")).toBe("-86400");
    });

    it("returns undefined for empty, malformed or impossible dates", () => {
      for (const bad of [
        "",
        null,
        undefined,
        5,
        "2026-3-8",
        "2026-02-30",
        "2026-13-01",
        " 2026-03-08",
        "2026-03-08T00:00",
      ]) {
        expect(formatDateVariableValue(bad, "iso")).toBeUndefined();
      }
      expect(formatDateVariableValue("2028-02-29", "iso")).toBe("2028-02-29");
      expect(formatDateVariableValue("2026-02-29", "iso")).toBeUndefined();
    });
  });

  describe("formatDateVariable", () => {
    const date = { type: "date", value: "2026-03-08", dateFormat: "dmy" };

    it("uses the variable's dateFormat, defaulting to iso", () => {
      expect(formatDateVariable(date)).toBe("08/03/2026");
      expect(formatDateVariable({ ...date, dateFormat: undefined })).toBe("2026-03-08");
      expect(formatDateVariable({ ...date, dateFormat: "bogus" })).toBe("2026-03-08");
    });

    it("lets a date format on the placeholder override the default", () => {
      expect(formatDateVariable(date, "epochus")).toBe("1772928000000000");
      expect(formatDateVariable(date, "mdy")).toBe("03/08/2026");
    });

    it("formats with the default for any other placeholder format", () => {
      expect(formatDateVariable(date, "csv")).toBe("08/03/2026");
      expect(formatDateVariable(date, "percentencode")).toBe("08/03/2026");
    });

    it("returns undefined for a non-date variable or an unusable value", () => {
      expect(formatDateVariable({ type: "textbox", value: "2026-03-08" }, "dmy")).toBeUndefined();
      expect(formatDateVariable({ ...date, value: "" })).toBeUndefined();
      expect(formatDateVariable({ ...date, value: "nope" })).toBeUndefined();
      expect(formatDateVariable(null)).toBeUndefined();
    });
  });

  describe("date formats in placeholders", () => {
    it("parses date formats in all three placeholder styles", () => {
      const resolve = (p: { name: string; format?: string }) => `${p.name}/${p.format ?? "-"}`;
      expect(
        replaceVariablePlaceholders("$d ${d:epochus} {{d:dmy}} ${ d : epoch }", ["d"], resolve),
      ).toBe("d/- d/epochus d/dmy d/epoch");
      expect(
        replaceVariablePlaceholders(normalizeVariableSyntax("${ d : epochms }"), ["d"], resolve),
      ).toBe("d/epochms");
    });

    it("matches format names case-sensitively", () => {
      expect(replaceVariablePlaceholders("${d:EPOCH}", ["d"], () => "x")).toBe("${d:EPOCH}");
    });

    it("counts a placeholder with a date format as a reference", () => {
      expect([...getReferencedVariableNames(["x ${d:epochus}"], ["d", "e"])]).toEqual(["d"]);
    });
  });

  describe("processVariableContent with date variables", () => {
    const data = (extra: Record<string, unknown> = {}) => ({
      values: [
        { name: "d", type: "date", value: "2026-03-08", scope: "global", ...extra },
        { name: "t", type: "textbox", value: "2026-03-08", scope: "global" },
      ],
    });

    it("prints the variable's default format", () => {
      expect(processVariableContent("$d", data({ dateFormat: "dmy" }))).toBe("08/03/2026");
      expect(processVariableContent("$d", data())).toBe("2026-03-08");
    });

    it("lets the placeholder override the default", () => {
      expect(processVariableContent("${d:epoch}", data({ dateFormat: "dmy" }))).toBe("1772928000");
      expect(processVariableContent("{{d:epochms}}", data())).toBe("1772928000000");
    });

    it("applies the formatted text to the other placeholder formats", () => {
      expect(processVariableContent("?q=${d:percentencode}", data({ dateFormat: "dmy" }))).toBe(
        "?q=08%2F03%2F2026",
      );
      expect(processVariableContent("${d:csv}", data({ dateFormat: "mdy" }))).toBe("03/08/2026");
    });

    it("ignores a date format on a non-date variable", () => {
      expect(processVariableContent("${t:epochus} $t", data())).toBe("2026-03-08 2026-03-08");
    });

    it("renders an empty or malformed date as before", () => {
      expect(
        processVariableContent("$d", { values: [{ name: "d", type: "date", value: "" }] }),
      ).toBe("");
      expect(
        processVariableContent("${d:dmy}", { values: [{ name: "d", type: "date", value: "x" }] }),
      ).toBe("x");
    });

    it("uses the scope-resolved value", () => {
      const scoped = {
        values: [
          { name: "d", type: "date", scope: "global", value: "2026-03-08", dateFormat: "dmy" },
          {
            name: "d",
            type: "date",
            scope: "tabs",
            tabId: "t1",
            value: "2026-04-01",
            dateFormat: "dmy",
          },
        ],
      };
      expect(processVariableContent("$d", scoped, { tabId: "t1" })).toBe("01/04/2026");
    });
  });
});

describe("placeholderNamesIn", () => {
  it("takes every permitted name character inside braces, a trailing hyphen included", () => {
    expect(placeholderNamesIn("a = '${svc-}' AND b = {{ x-y : csv }} AND c = ${ 1st }")).toEqual([
      "svc-",
      "x-y",
      "1st",
    ]);
  });

  it("stops a bare name before a trailing hyphen", () => {
    expect(placeholderNamesIn("rate(x[$interval-1m])")).toEqual(["interval-1m"]);
    expect(placeholderNamesIn("$a- 1")).toEqual(["a"]);
  });
});
