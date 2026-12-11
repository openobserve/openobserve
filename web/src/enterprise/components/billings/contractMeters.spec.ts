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
import type { TranslateFn } from "@/types/i18n";
import { meterLabel, priceUnit, quantity } from "./contractMeters";

const t = i18n.global.t as unknown as TranslateFn;

describe("priceUnit", () => {
  it("names what one price unit buys", () => {
    for (const [unit, divideBy, expected] of [
      ["mb", 1, "MB"],
      ["mb", 1024, "GB"],
      ["mb", 1_048_576, "TB"],
      ["mb", 10, "10 MB"],
      ["mb_hours", 1024, "GB-hour"],
      ["credits", 1, "credit"],
      ["credits", 100, "100 credits"],
      ["steps", 1, "step"],
    ] as const) {
      expect(priceUnit(unit, divideBy, t), `${unit} / ${divideBy}`).toBe(expected);
    }
  });
});

describe("meterLabel", () => {
  it("names known meters and shows an unknown one as its key", () => {
    expect(meterLabel("query", t)).toBe("Search");
    expect(meterLabel("new_meter", t)).toBe("new_meter");
  });
});

describe("quantity", () => {
  it("writes an amount with its unit, grouped and pluralised", () => {
    expect(quantity("mb", 512000, t)).toBe("512,000 MB");
    expect(quantity("credits", 1, t)).toBe("1 credit");
    expect(quantity("steps", 3, t)).toBe("3 steps");
  });
});
