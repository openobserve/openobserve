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

import { ref } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import AdvisorValuesTab from "./AdvisorValuesTab.vue";

const { run, push, sample, groups } = vi.hoisted(() => ({
  run: vi.fn(),
  push: vi.fn(),
  sample: { value: null as unknown },
  groups: { value: [] as unknown[] },
}));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("vue-router", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/composables/telemetryAdvisor/useStreamSample", () => ({
  useStreamSample: () => ({
    sampleQuery: {
      data: {
        get value() {
          return sample.value;
        },
      },
    },
    sampled: ref(true),
    loading: ref(false),
  }),
}));
vi.mock("@/composables/telemetryAdvisor/useAdvisorLiveSearch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/telemetryAdvisor/useAdvisorLiveSearch")>()),
  useAdvisorLiveSearch: () => ({
    groups: {
      get value() {
        return groups.value;
      },
    },
    state: ref("idle"),
    partial: ref(false),
    error: ref(""),
    run,
  }),
}));

const render = async () => {
  sample.value = {
    sampled: true,
    fields: [
      { field: "city", field_type: "Utf8", null_ratio: 0, distinct_in_sample: 4 },
      { field: "event", field_type: "Utf8", null_ratio: 0, distinct_in_sample: 3 },
      { field: "path", field_type: "Utf8View", null_ratio: 0, distinct_in_sample: 9 },
    ],
  };
  const wrapper = mount(AdvisorValuesTab, {
    props: { streamType: "logs", stream: "app" },
    global: { plugins: [i18n, [VueQueryPlugin, { queryClient: new QueryClient() }]] },
  });
  await flushPromises();
  return wrapper;
};

describe("AdvisorValuesTab", () => {
  afterEach(() => vi.clearAllMocks());

  it("lists the sampled fields as rows, with no table and no values count", async () => {
    const wrapper = await render();
    const rows = wrapper.findAll('[data-test^="o-field-list-row-"]');
    expect(rows.map((r) => r.attributes("data-test"))).toEqual([
      "o-field-list-row-city",
      "o-field-list-row-event",
      "o-field-list-row-path",
    ]);
    expect(wrapper.find('[data-test="telemetry-advisor-value-fields"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("Values from the last 7 days");
    wrapper.unmount();
  });

  it("starts on the first field and picks another by click and by keyboard", async () => {
    const wrapper = await render();
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ column: "city", days: 7 }));

    await wrapper.find('[data-test="o-field-list-row-event"]').trigger("click");
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ column: "event" }));

    await wrapper
      .find('[data-test="o-field-list-toggle-city"]')
      .trigger("keydown", { key: "Enter" });
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ column: "city" }));
    wrapper.unmount();
  });

  it("sorts values by rows and keeps Other values on the last line", async () => {
    const g = (key: string, count: number, other = false) => ({ key, count, errors: 0, other });
    groups.value = [g("a", 50), g("b", 30), g("c", 10), g("rest", 5, true)];
    const wrapper = await render();
    const keys = () =>
      wrapper.findAll('[data-test="telemetry-advisor-values-table"] tbody tr').map((r) => r.text());

    expect(keys()[0]).toContain("a");
    const rowsHeader = wrapper.findAll("th").find((h) => h.text().includes("Rows, 7 days"))!;
    await rowsHeader.find('[data-test="o2-table-th-sort-trigger"]').trigger("click");
    await flushPromises();

    const rows = keys();
    expect(rows[0]).toContain("c");
    expect(rows[rows.length - 1]).toContain("Other values");

    const other = wrapper.find('[data-test="telemetry-advisor-values-other"]');
    const headers = wrapper.findAll('[data-test="telemetry-advisor-values-table"] thead th');
    expect(other.findAll("td")).toHaveLength(headers.length);
    wrapper.unmount();
  });

  it("opens matching records over the same 7 days the values cover", async () => {
    groups.value = [{ key: "a", count: 5, errors: 0, other: false }];
    const wrapper = await render();
    await wrapper.find('[data-test="telemetry-advisor-values-logs-a"]').trigger("click");
    const { from, to } = push.mock.calls[0][0].query;
    expect(Number(to) - Number(from)).toBe(7 * 86_400_000_000);
    wrapper.unmount();
  });
});
