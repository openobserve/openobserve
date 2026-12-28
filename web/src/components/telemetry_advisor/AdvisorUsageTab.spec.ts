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
import { flushPromises, shallowMount } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import AdvisorDailyChart from "./AdvisorDailyChart.vue";
import AdvisorUsageTab from "./AdvisorUsageTab.vue";

const { usage } = vi.hoisted(() => ({ usage: vi.fn() }));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/services/telemetry_advisor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/telemetry_advisor")>();
  return { ...actual, default: { ...actual.default, usage } };
});

const NONE = '[data-test="telemetry-advisor-usage-no-queries"]';

const render = (days: { day: number; queries: number }[]) => {
  usage.mockResolvedValue({
    data: { window_days: 7, days, unparsed_searches: 0, objects: [], hidden_objects: 0 },
  });
  return shallowMount(AdvisorUsageTab, {
    props: { streamType: "logs", stream: "app" },
    global: {
      plugins: [i18n, [VueQueryPlugin, { queryClient: new QueryClient() }]],
      stubs: { OText: { template: "<p><slot /></p>" } },
    },
  });
};

describe("AdvisorUsageTab", () => {
  afterEach(() => vi.clearAllMocks());

  it("states no window until the real one has loaded", async () => {
    const wrapper = render([{ day: 1, queries: 3 }]);
    expect(wrapper.text()).not.toContain("days");
    await flushPromises();
    expect(wrapper.text()).toContain("Queries: last 7 days");
    expect(wrapper.findComponent(AdvisorDailyChart).exists()).toBe(true);
    wrapper.unmount();
  });

  it("shows one line in place of an empty chart", async () => {
    const wrapper = render([]);
    await flushPromises();
    expect(wrapper.findComponent(AdvisorDailyChart).exists()).toBe(false);
    expect(wrapper.find(NONE).exists()).toBe(true);
    wrapper.unmount();
  });
});
