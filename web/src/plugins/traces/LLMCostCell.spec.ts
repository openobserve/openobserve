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

// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import LLMCostCell from "./LLMCostCell.vue";

vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "acme" } } }),
}));

const twoDecimals = (cost: number) => `$${cost.toFixed(2)}`;

function mountCell(props: Record<string, unknown>) {
  return mount(LLMCostCell, {
    props: { scope: "trace", format: twoDecimals, ...props },
    global: {
      plugins: [i18n],
      stubs: { OTooltip: true, RouterLink: true },
    },
  });
}

const cell = (w: ReturnType<typeof mountCell>) => w.get('[data-test="llm-cost-cell"]');

describe("LLMCostCell on a stream that records cost status", () => {
  it("reads $0.00 for usage that is free, not a missing price", () => {
    const w = mountCell({ cost: 0, tokens: 1200, statusTracked: true });
    expect(cell(w).text()).toBe("$0.00");
  });

  it("reads — when nothing was priced", () => {
    const w = mountCell({ cost: 0, tokens: 1200, unpricedTokens: 1200, statusTracked: true });
    expect(w.get('[data-test="llm-cost-cell-unknown"]').text()).toBe("—");
    expect(cell(w).attributes("data-cost-kind")).toBe("unknown");
  });

  it("reads a plain — when there is no usage to price", () => {
    const w = mountCell({ cost: 0, tokens: 0, statusTracked: true });
    expect(cell(w).text()).toBe("—");
    expect(cell(w).attributes("data-cost-kind")).toBe("none");
  });

  it("reads ≥ the priced part when only some tokens have a price", () => {
    const w = mountCell({ cost: 1.2, tokens: 1000, unpricedTokens: 400, statusTracked: true });
    expect(w.get('[data-test="llm-cost-cell-partial"]').text()).toContain("≥ $1.20");
    expect(cell(w).attributes("data-cost-kind")).toBe("partial");
  });

  it("reads ≈ when some spans were priced from an estimate", () => {
    const w = mountCell({ cost: 0.5, tokens: 100, approximateSpans: 2, statusTracked: true });
    expect(cell(w).text()).toBe("≈ $0.50");
  });

  it("reads the exact cost when every token was priced", () => {
    const w = mountCell({ cost: 0.5, tokens: 100, statusTracked: true });
    expect(cell(w).text()).toBe("$0.50");
  });
});

describe("LLMCostCell on a stream without cost status", () => {
  it("reads — for a $0 it cannot tell from a missing price", () => {
    const w = mountCell({ cost: 0, tokens: 1200, statusTracked: false });
    expect(cell(w).text()).toBe("—");
  });

  it("keeps the 'cost unknown' label when the caller does not know the stream's cost status", () => {
    const w = mountCell({ cost: 0, tokens: 1200, unpricedTokens: 1200 });
    expect(w.get('[data-test="llm-cost-cell-unknown"]').text()).toBe("cost unknown");
  });
});
