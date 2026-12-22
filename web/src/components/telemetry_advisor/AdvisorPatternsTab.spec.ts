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
import AdvisorPatternsTab from "./AdvisorPatternsTab.vue";

const { patterns } = vi.hoisted(() => ({ patterns: vi.fn() }));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/composables/telemetryAdvisor/useAdvisorLiveSearch", () => ({
  useAdvisorSearch: () => ({
    hits: ref([]),
    state: ref("idle"),
    partial: ref(false),
    error: ref(""),
    run: vi.fn(),
    cancel: vi.fn(),
  }),
}));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/services/telemetry_advisor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/telemetry_advisor")>();
  return { ...actual, default: { ...actual.default, patterns } };
});

const row = { pattern_key: "k", template: "GET <*> took <*> ms", pattern_share: 0.5, last_seen: 1 };
const OTable = {
  props: ["data"],
  template: `<table><tbody><template v-for="row in data" :key="row.pattern_key">
    <tr data-test="o2-table-row-0" tabindex="0"><td><slot name="cell-actions" :row="row" /></td></tr>
    <tr><td><slot name="expansion" :row="row" /></td></tr>
  </template></tbody></table>`,
};
const render = (textField?: string) => {
  patterns.mockResolvedValue({
    data: {
      sampled: true,
      sample: { text_field: textField, rows_sampled: 10, measured_at: 1 },
      total: null,
      patterns: textField ? [row] : [],
    },
  });
  return mount(AdvisorPatternsTab, {
    attachTo: document.body,
    props: { stream: "app" },
    global: {
      plugins: [i18n, [VueQueryPlugin, { queryClient: new QueryClient() }]],
      stubs: { OTable, ORefreshButton: true, AdvisorAboutButton: true, OTooltip: true },
    },
  });
};

describe("AdvisorPatternsTab", () => {
  afterEach(() => vi.clearAllMocks());

  it("says there is no text field only once the sample is known", async () => {
    const wrapper = render();
    expect(wrapper.text()).not.toContain("No full-text-search field");
    await flushPromises();
    expect(wrapper.text()).toContain("No full-text-search field in the sample");
    wrapper.unmount();
  });

  it("shows the full pattern in the detail and reaches row actions with the arrow keys", async () => {
    const wrapper = render("message");
    await flushPromises();
    expect(wrapper.get('[data-test="telemetry-advisor-patterns-full"]').text()).toBe(row.template);
    const drop = wrapper.get('[data-test="telemetry-advisor-patterns-drop-k"]');
    expect(drop.attributes("tabindex")).toBe("-1");
    const tr = wrapper.get('[data-test="o2-table-row-0"]');
    (tr.element as HTMLElement).focus();
    await tr.trigger("keydown", { key: "ArrowRight" });
    expect(document.activeElement).toBe(drop.element);
    await drop.trigger("keydown", { key: "ArrowLeft" });
    expect(document.activeElement).toBe(tr.element);
    wrapper.unmount();
  });
});
