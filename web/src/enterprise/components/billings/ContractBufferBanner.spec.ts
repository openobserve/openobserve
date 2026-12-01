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
import { mount } from "@vue/test-utils";
import { createStore } from "vuex";
import i18n from "@/locales";
import ContractBufferBanner from "./ContractBufferBanner.vue";

vi.mock("@/utils/featureGate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/featureGate")>()),
  usageBlockEnd: vi.fn(() => "Dec 1 00:00 UTC (in 4 days)"),
}));

const mountWith = (zoConfig: Record<string, unknown>) =>
  mount(ContractBufferBanner, {
    global: { plugins: [i18n, createStore({ state: { zoConfig } })] },
  });

describe("ContractBufferBanner", () => {
  it("shows nothing while no limit is billed in the buffer", () => {
    expect(mountWith({}).find('[data-test="contract-buffer-banner"]').exists()).toBe(false);
    expect(
      mountWith({ contract_buffer_overages: [] })
        .find('[data-test="contract-buffer-banner"]')
        .exists(),
    ).toBe(false);
  });

  it("says which limit is over, its price per readable unit and until when", () => {
    const wrapper = mountWith({
      contract_buffer_overages: [
        { meter: "ingestion", unit: "mb", unit_amount: "0.50", divide_by: 1024, until: 1 },
        { meter: "ai_credits", unit: "credits", unit_amount: "0.01", divide_by: 1, until: 1 },
      ],
    });
    const text = wrapper.find('[data-test="contract-buffer-banner"]').text();
    expect(text).toContain(
      "Over your Ingestion limit: extra usage is billed at $0.50 per GB until Dec 1 00:00 UTC (in 4 days).",
    );
    expect(text).toContain("Over your AI credits limit: extra usage is billed at $0.01 per credit");
  });
});
