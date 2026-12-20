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
  checkTone,
  compactNumber,
  formatClock,
  formatCostPer1m,
  formatCount,
  formatDataTo,
  formatKw,
  formatMoney,
  formatMw,
  formatMwh,
  formatPct,
  formatPue,
  formatRatioPct,
  formatTokensPerMwh,
  isMoneyMissing,
  moneyMissingCodes,
  NOT_MEASURED,
  shareOf,
  sumStates,
  withUnit,
  worstStateOf,
} from "./format";

const states = (fault = 0, throttled = 0, idle = 0, productive = 0) => ({
  fault,
  throttled,
  idle,
  productive,
});

describe("aiFactory format · null is never zero", () => {
  it.each([
    formatMw,
    formatMwh,
    formatKw,
    formatTokensPerMwh,
    formatCount,
    formatPct,
    formatRatioPct,
    formatPue,
  ])("renders null and undefined as the not-measured dash", (fn) => {
    expect(fn(null)).toBe(NOT_MEASURED);
    expect(fn(undefined)).toBe(NOT_MEASURED);
    expect(fn(Number.NaN)).toBe(NOT_MEASURED);
  });

  it("keeps a real zero as 0 with its unit", () => {
    expect(formatMw(0)).toBe("0 MW");
    expect(formatPct(0)).toBe("0.0 %");
    expect(formatCount(0)).toBe("0");
  });

  it("renders no money for a missing amount", () => {
    expect(formatMoney(null)).toBe(NOT_MEASURED);
    expect(formatMoney({ amount: null, currency: "USD" })).toBe(NOT_MEASURED);
    expect(formatCostPer1m(null, "USD")).toBe(NOT_MEASURED);
    expect(formatCostPer1m(0.03, null)).toBe(NOT_MEASURED);
  });
});

describe("aiFactory format · units", () => {
  it("puts the unit on every number", () => {
    expect(formatMw(1.4)).toBe("1.4 MW");
    expect(formatMwh(2.5)).toBe("2.5 MWh");
    expect(formatMwh(0.0042)).toBe("0.0042 MWh");
    expect(formatMwh(0)).toBe("0 MWh");
    expect(formatKw(850)).toBe("850 kW");
    expect(formatPct(12.5)).toBe("12.5 %");
  });

  it("compacts token magnitudes with an SI suffix", () => {
    expect(compactNumber(1_200_000_000)).toBe("1.2G");
    expect(compactNumber(90_000_000)).toBe("90M");
    expect(compactNumber(950)).toBe("950");
    expect(formatTokensPerMwh(1.2e9)).toBe("1.2G tokens/MWh");
    expect(withUnit(1234, "tokens", 2, true)).toBe("1.23k tokens");
  });

  it("formats money with its currency and cost per 1M tokens to three decimals", () => {
    expect(formatMoney({ amount: 12000, currency: "USD" })).toBe("$12,000");
    expect(formatCostPer1m(0.03, "USD")).toBe("$0.03 / 1M tokens");
    expect(formatCostPer1m(0.0312, "USD")).toBe("$0.031 / 1M tokens");
  });

  it("scales activity ratios to percent", () => {
    expect(formatRatioPct(0.42)).toBe("42 %");
  });
});

describe("aiFactory format · freshness", () => {
  it("renders data_to as local HH:MM and a dash when absent", () => {
    const at = new Date(2026, 10, 29, 10, 5, 0).getTime() * 1000;
    expect(formatClock(at)).toBe("10:05");
    expect(formatDataTo({ data_to: at, lag_seconds: 310 })).toBe("10:05");
    expect(formatDataTo(null)).toBe(NOT_MEASURED);
    expect(formatDataTo({ data_to: null, lag_seconds: null })).toBe(NOT_MEASURED);
    expect(formatClock(0)).toBe(NOT_MEASURED);
  });
});

describe("aiFactory format · states", () => {
  it("finds the worst state present", () => {
    expect(worstStateOf(states(0, 0, 3, 5))).toBe("idle");
    expect(worstStateOf(states(1, 4, 0, 0))).toBe("fault");
    expect(worstStateOf(states())).toBeNull();
    expect(worstStateOf(null)).toBeNull();
  });

  it("sums and shares states", () => {
    expect(sumStates(states(1, 2, 3, 4))).toBe(10);
    expect(shareOf(5, 10)).toBe(50);
    expect(shareOf(null, 10)).toBe(0);
    expect(shareOf(5, 0)).toBe(0);
  });
});

describe("aiFactory format · missing and checks", () => {
  it("detects the reasons that withhold money", () => {
    expect(isMoneyMissing(["site_meter"])).toBe(false);
    expect(isMoneyMissing(["site_meter", "rate_cards"])).toBe(true);
    expect(isMoneyMissing(undefined)).toBe(false);
    expect(moneyMissingCodes(["slas", "site_meter", "rate_cards"])).toEqual(["rate_cards", "slas"]);
  });

  it("classes a check by its pass share", () => {
    expect(checkTone(99.8)).toBe("pass");
    expect(checkTone(98.9)).toBe("fail");
    expect(checkTone(null)).toBe("unknown");
  });
});
