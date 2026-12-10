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

import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

import OnCallFiringHistory from "@/components/oncall/OnCallFiringHistory.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

// Renders the real cell slots, so the tests exercise what the card actually
// draws rather than a column-def function OTable never calls.
const stubs = {
  OTable: {
    name: "OTable",
    props: ["data", "columns", "loading", "pagination"],
    template: `<div>
      <div v-if="loading" data-test="skeleton" />
      <div v-else-if="!data.length"><slot name="empty" /></div>
      <div v-for="row in data" :key="row.id" data-test="row">
        <slot name="cell-opened_at" :row="row" />
        <slot name="cell-state" :row="row" />
        <slot name="cell-acked_by" :row="row" />
        <slot name="cell-cause" :row="row" />
      </div>
    </div>`,
  },
};

vi.mock("@/services/users", () => ({
  default: {
    orgUsers: vi.fn().mockResolvedValue({
      data: { data: [{ email: "ana@corp.com", first_name: "Ana", last_name: "Ruiz" }] },
    }),
  },
}));

function firing(over: Record<string, unknown> = {}) {
  return {
    id: "resp_9",
    state: "resolved",
    opened_at: 1_700_000_000_000_000,
    acked_by: "ana@corp.com",
    cause: "noisy_threshold",
    ...over,
  } as any;
}

function render(firings: unknown[], loading = false) {
  return mount(OnCallFiringHistory, {
    props: { firings: firings as any, loading },
    global: { plugins: [i18n, store], stubs },
  });
}

describe("OnCallFiringHistory", () => {
  it("lists each past firing", () => {
    const wrapper = render([firing(), firing({ id: "resp_8" })]);
    expect(wrapper.findAll('[data-test="row"]')).toHaveLength(2);
  });

  /// A firing nobody ever claimed is the interesting one — it must not read as
  /// a blank cell that could equally mean "no data".
  it("says so when a firing was never acknowledged", () => {
    const wrapper = render([firing({ acked_by: null })]);
    expect(wrapper.text()).toContain("Never acknowledged");
  });

  /// The same name the Activity and Deliveries tabs show, with the email one hover away.
  it("names whoever acknowledged a firing", async () => {
    const wrapper = render([firing()]);
    await flushPromises();
    const person = wrapper.find('[data-test="oncall-firing-history-acked-resp_9"]');
    expect(person.text()).toBe("Ana Ruiz");
    expect(person.findComponent({ name: "OTooltip" }).exists()).toBe(true);
  });

  /// An earlier firing that is still open can yet be answered, so "never" would be a claim about the future.
  it.each(["triggered", "triaged"])("says a %s firing is not acknowledged yet", (state) => {
    const wrapper = render([firing({ state, acked_by: null, cause: null })]);
    const cell = wrapper.find('[data-test="oncall-firing-history-unacked-resp_9"]');
    expect(cell.text()).toBe("Not acknowledged yet");
  });

  it("shows the recorded cause", () => {
    const wrapper = render([firing()]);
    expect(wrapper.text()).toContain("Noisy threshold");
  });

  // First-ever firing is the normal case, not an error.
  it("explains an empty history rather than showing a bare frame", () => {
    const wrapper = render([]);
    expect(wrapper.find('[data-test="oncall-firing-history-empty"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("No earlier firings");
    // No column headers or pager over nothing: the empty state stands alone.
    expect(wrapper.findComponent({ name: "OTable" }).exists()).toBe(false);
  });

  /// Before `loading` existed, an in-flight fetch and a genuinely first-ever
  /// firing were indistinguishable: both rendered `firings: []`, so the "never
  /// fired before" copy flashed for every response while its history was still
  /// on the wire, then swapped to the real rows a moment later.
  it("does not claim first-ever firing while the fetch is still in flight", () => {
    const wrapper = render([], true);
    expect(wrapper.find('[data-test="oncall-firing-history-empty"]').exists()).toBe(false);
  });
});
