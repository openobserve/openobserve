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
import i18n from "@/locales";
import type { IncidentAlertTrigger } from "@/services/incidents";
import type { TranslateFn } from "@/types/i18n";
import {
  formatConditions,
  formatFrequency,
  formatPeriod,
  formatSilence,
  formatThreshold,
} from "./alertRuleFormat";

const t = i18n.global.t as TranslateFn;
const every = (frequency: number, over: Partial<IncidentAlertTrigger> = {}) =>
  formatFrequency(t, { frequency, frequency_type: "minutes", ...over } as IncidentAlertTrigger);

describe("alertRuleFormat", () => {
  it("reads the period as minutes", () => {
    expect(formatPeriod(t, 10)).toBe("10 min");
    expect(formatPeriod(t, 90)).toBe("90 min");
  });

  it("reads the frequency as seconds", () => {
    expect(every(3600)).toBe("60 min");
    expect(every(90)).toBe("1 min 30 sec");
    expect(every(30)).toBe("30 sec");
  });

  it("shows the cron expression for a cron frequency", () => {
    expect(every(0, { frequency_type: "cron", cron: "0 */5 * * * *" })).toBe("0 */5 * * * *");
  });

  it("shows N/A when the value is missing", () => {
    expect(formatPeriod(t, undefined)).toBe("N/A");
    expect(formatFrequency(t, undefined)).toBe("N/A");
    expect(formatThreshold(undefined)).toBe("N/A");
    expect(formatSilence(t, undefined)).toBe("N/A");
  });

  it("keeps a zero threshold and a zero silence", () => {
    expect(formatThreshold(0)).toBe("0");
    expect(formatSilence(t, 0)).toBe("0 min");
  });

  it.each([
    ["nothing", undefined, "--"],
    ["an empty list", [], "--"],
    ["a flat list", [{ column: "level", operator: "=", value: "error" }], "(level = 'error')"],
    [
      "nested and/or",
      {
        or: [
          { column: "code", operator: ">=", value: 500 },
          {
            and: [
              { column: "a", operator: "=", value: "x" },
              { column: "b", operator: "=", value: "y" },
            ],
          },
        ],
      },
      "(code >= 500 OR (a = 'x' AND b = 'y'))",
    ],
  ])("reads conditions stored as %s", (_case, conditions, expected) => {
    expect(formatConditions(conditions)).toBe(expected);
  });
});
