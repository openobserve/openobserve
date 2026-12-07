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

import { reactive } from "vue";
import { describe, expect, it } from "vitest";

import type { AiFactorySettingsResponse } from "@/services/ai_factory";
import {
  blankRateCard,
  blankSla,
  formatList,
  numberOrNull,
  parseList,
  settingsErrorMessage,
  toSettingsDocument,
} from "./settings";

describe("aiFactory settings helpers", () => {
  it("parses comma-separated lists", () => {
    expect(parseList("a, b ,,c")).toEqual(["a", "b", "c"]);
    expect(parseList("")).toEqual([]);
    expect(formatList(["a", "b"])).toBe("a, b");
    expect(formatList(undefined)).toBe("");
  });

  it("turns an empty or invalid number into null, not zero", () => {
    expect(numberOrNull("")).toBeNull();
    expect(numberOrNull(null)).toBeNull();
    expect(numberOrNull("abc")).toBeNull();
    expect(numberOrNull("0")).toBe(0);
    expect(numberOrNull("3.5")).toBe(3.5);
  });

  it("drops the read-only help map from the document it saves, without mutating the response", () => {
    const response = reactive({
      site: {
        name: "s",
        site_meter_id: "",
        cooling_meter_ids: [],
        energy_price_per_kwh: null,
        currency: "USD",
      },
      tenants: [],
      thresholds: { tensor_floor: 0.05 },
      rate_cards: [],
      slas: [],
      threshold_help: { tensor_floor: "text" },
    }) as AiFactorySettingsResponse;
    const document = toSettingsDocument(response);
    expect("threshold_help" in document).toBe(false);
    expect(response.threshold_help).toEqual({ tensor_floor: "text" });
    expect(document.thresholds).toEqual({ tensor_floor: 0.05 });
  });

  it("reads the server's validation message", () => {
    expect(
      settingsErrorMessage({ response: { data: { code: 400, message: "unknown field `x`" } } }),
    ).toBe("unknown field `x`");
    expect(settingsErrorMessage(new Error("boom"))).toBe("boom");
    expect(settingsErrorMessage(undefined)).toBe("");
  });

  it("starts a blank SLA on the given tenant", () => {
    expect(blankSla("acme").tenant_id).toBe("acme");
  });

  it("starts blank rate cards and SLAs without a number, so Save stays blocked", () => {
    expect(blankRateCard().price_per_gpu_hour).toBeNull();
    const sla = blankSla("acme");
    expect([sla.target, sla.credit_pct_per_point, sla.max_credit_pct]).toEqual([null, null, null]);
  });
});
