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
import "@/locales";
import { gt } from "@/types/i18n";
import { alertNeedsWords, firingValueWords, isRowCount } from "./incidentAlertPanel";

describe("incidentAlertPanel", () => {
  it.each([
    [
      "a count alert",
      {
        query_condition: { type: "sql" },
        trigger_condition: { period: 15, operator: ">=", threshold: 1 },
      },
      "alert needs ≥ 1 over 15 min",
    ],
    [
      "an aggregate, with locale numbers",
      {
        condition: {
          type: "custom",
          aggregation: { function: "max", having: { column: "mem", operator: ">=", value: 2.5e9 } },
        },
        trigger_condition: { period: 60 },
      },
      "alert needs highest mem ≥ 2,500,000,000 over 1 h",
    ],
    [
      "a percentile aggregate",
      {
        condition: {
          aggregation: { function: "p95", having: { column: "took", operator: ">", value: 9 } },
        },
      },
      "alert needs p95 of took > 9",
    ],
    [
      "an aggregate whose function has no words, by its field alone",
      {
        condition: {
          aggregation: { function: "stddev", having: { column: "took", operator: ">", value: 9 } },
        },
      },
      "alert needs took > 9",
    ],
    [
      "PromQL with no window",
      { query_condition: { type: "promql", promql_condition: { operator: ">", value: 10 } } },
      "alert needs > 10",
    ],
    [
      "an SLO burn rate by its own threshold and long window, not its unused count gate",
      {
        query_condition: {
          type: "slo",
          slo_condition: {
            kind: "burn_rate",
            operator: ">",
            critical: 14.4,
            long_window_secs: 3600,
          },
        },
        trigger_condition: { period: 5, operator: "=", threshold: 0 },
      },
      "alert needs burn rate > 14.4 over 1 h",
    ],
    [
      "an SLO error budget, over the SLO's own window",
      {
        query_condition: {
          type: "slo",
          slo_condition: { kind: "error_budget", operator: ">=", critical: 80 },
        },
        trigger_condition: { period: 5, operator: "=", threshold: 0 },
      },
      "alert needs budget consumed ≥ 80%",
    ],
  ])("states what %s needs", (_case, alert, words) => {
    expect(alertNeedsWords(gt, alert, "en-US", false)).toBe(words);
  });

  it.each([
    ["a count alert", { query_condition: { type: "custom" } }, true],
    ["an SQL alert", { query_condition: { type: "sql" } }, true],
    ["an alert with no condition", {}, true],
    ["an aggregate", { condition: { type: "custom", aggregation: { function: "avg" } } }, false],
    ["a PromQL alert", { query_condition: { type: "promql" } }, false],
    ["an SLO burn rate", { query_condition: { type: "slo" } }, false],
    ["a condition type it does not know", { query_condition: { type: "anomaly" } }, false],
  ])("%s counts rows: %s", (_case, alert, rows) => {
    expect(isRowCount(alert)).toBe(rows);
  });

  it("says 100+ rows only when the check stopped counting at its row cap", () => {
    const hit = { timestamp: 1, actual_value: 100, value_is_lower_bound: true };
    expect(firingValueWords(gt, hit, true, "en-US")).toEqual({ value: "100+ rows", capped: true });
    expect(
      firingValueWords(gt, { ...hit, actual_value: 37, value_is_lower_bound: false }, true, "en-US")
        ?.value,
    ).toBe("37 rows");
    expect(
      firingValueWords(
        gt,
        { ...hit, actual_value: 17.89, value_is_lower_bound: false },
        false,
        "en-US",
      )?.value,
    ).toBe("17.89");
    expect(firingValueWords(gt, { timestamp: 1 }, false, "en-US")).toBeNull();
    const rule = { timestamp: 1, actual_value: null, rule_value: "0.125" };
    expect(firingValueWords(gt, rule, false, "en-US")?.value).toBe("0.125");
    expect(firingValueWords(gt, { ...rule, rule_value: "NaN" }, false, "en-US")).toBeNull();
  });
});
