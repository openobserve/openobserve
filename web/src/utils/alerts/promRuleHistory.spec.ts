import { describe, expect, it } from "vitest";
import { conditionSummary } from "./runOutcome";
import { alertConditionText, alertWarningConditionText } from "./alertCondition";

describe("PromQL rule display", () => {
  it.each(["NaN", "+Inf", "-Inf", "0", "0.125"])("preserves %s in history", (value) => {
    expect(conditionSummary({ rule_value: value })).toBe(value);
  });
  it("shortens a long sample", () => {
    expect(conditionSummary({ rule_value: "83.76249999999999" })).toBe("83.76");
  });
  it("keeps numeric threshold history compatible", () => {
    expect(conditionSummary({ actual_value: 5, threshold_value: 4, threshold_operator: ">" })).toBe(
      "5 > 4",
    );
  });
  it("shows the complete rule expression", () => {
    expect(
      alertConditionText({
        query_condition: { type: "promql", promql_rule_mode: true, promql: "foo > 4" },
      }),
    ).toBe("foo > 4");
  });
  it("has no warning condition in rule mode", () => {
    expect(
      alertWarningConditionText({
        query_condition: { type: "promql", promql_rule_mode: true, promql: "foo > 4" },
      }),
    ).toBe("—");
  });
});
