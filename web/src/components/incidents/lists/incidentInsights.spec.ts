import { describe, expect, it } from "vitest";
import { formatInsightTime } from "./incidentInsights";

const minute = 60_000_000;
const measured = { severity: "P2", metric: "mitigate", not_verified: 3 } as const;
const list = new Intl.ListFormat("en-US", { style: "short", type: "unit" });

describe("formatInsightTime", () => {
  it("lists each recorded value below ten verified samples", () => {
    expect(
      formatInsightTime({ ...measured, n: 3, raw: [2 * minute, 3 * minute, 5 * minute] }, list),
    ).toBe("2m, 3m, 5m");
  });

  it("prints median and p90 when there are ten verified samples", () => {
    expect(
      formatInsightTime({ ...measured, n: 10, median: 4 * minute, p90: 12 * minute }, list),
    ).toBe("4m · 12m");
  });

  it("leaves an empty measurement unknown", () => {
    expect(formatInsightTime({ ...measured, n: 0, raw: [] }, list)).toBeUndefined();
  });
});
