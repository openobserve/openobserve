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
import { describe, expect, it, vi } from "vitest";
import OTable from "@/lib/core/Table/OTable.vue";
import i18n from "@/locales";
import type { FindingParams } from "@/services/telemetry_advisor";
import AdvisorIndexTab from "./AdvisorIndexTab.vue";
import AdvisorStreamSettingsDrawer from "./AdvisorStreamSettingsDrawer.vue";

const { findings, push } = vi.hoisted(() => ({ findings: vi.fn(), push: vi.fn() }));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/composables/telemetryAdvisor/useAdvisorRights", () => ({
  useAdvisorRights: () => ({ canPost: ref(true) }),
}));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push }),
}));
vi.mock("@/services/telemetry_advisor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/telemetry_advisor")>();
  return { ...actual, default: { ...actual.default, findings } };
});

describe("AdvisorIndexTab", () => {
  it("reports partial pattern coverage even when no suggestions are on the page", async () => {
    findings.mockResolvedValue({ data: { items: [], total: 0, page: 1, page_size: 20 } });
    const queryClient = new QueryClient();
    const wrapper = shallowMount(AdvisorIndexTab, {
      props: { streamType: "logs", stream: "app", windowDays: 30, patternDays: 1 },
      global: {
        plugins: [i18n, [VueQueryPlugin, { queryClient }]],
        stubs: {
          OTable: { template: '<div><slot name="toolbar" /></div>' },
          OText: { template: "<p><slot /></p>" },
        },
      },
    });
    try {
      await flushPromises();
      expect(wrapper.text()).toContain("Text patterns cover 1 of the last 30 days");
      await wrapper.setProps({ patternDays: 0 });
      expect(wrapper.text()).toContain("Text patterns cover 0 of the last 30 days");
      await wrapper.setProps({ patternDays: 30 });
      expect(wrapper.text()).toContain("Queries: last 30 days");
      await wrapper.setProps({ patternDays: undefined });
      expect(wrapper.text()).toContain("Queries: last 30 days");
    } finally {
      wrapper.unmount();
      queryClient.clear();
      findings.mockReset();
    }
  });

  it("requests a bounded later page of index advice when the table changes page", async () => {
    const last = {
      kind: "query_use_match_all",
      finding_key: "query_use_match_all/logs/app/message",
      stream_type: "logs",
      stream_name: "app",
      field: "message",
    };
    const firstPage = Array.from({ length: 20 }, (_, i) => ({
      ...last,
      kind: "index_add_full_text",
      finding_key: `index_add_full_text/logs/app/f${i}`,
      field: `f${i}`,
    }));
    findings.mockImplementation(async (_org: string, params: FindingParams) => ({
      data: {
        items: params.page === 26 ? [last] : firstPage,
        page: params.page,
        page_size: params.page_size,
        total: 501,
      },
    }));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const props = {
      streamType: "logs" as const,
      stream: "app",
      windowDays: 30,
    };
    const wrapper = shallowMount(AdvisorIndexTab, {
      props,
      global: { plugins: [i18n, [VueQueryPlugin, { queryClient }]] },
    });
    try {
      await flushPromises();
      const table = wrapper.getComponent(OTable);
      expect(table.props("pagination")).toBe("server");
      expect(table.props("totalCount")).toBe(501);
      expect(table.props("data")).toEqual(firstPage);
      const scope = { group: "index_advice", stream_type: "logs", stream_name: "app" };
      expect(findings).toHaveBeenCalledExactlyOnceWith(
        "acme",
        { ...scope, page: 1, page_size: 20 },
        expect.any(AbortSignal),
      );

      table.vm.$emit("pagination-change", { page: 26, size: 20 });
      await flushPromises();

      expect(findings).toHaveBeenLastCalledWith(
        "acme",
        { ...scope, page: 26, page_size: 20 },
        expect.any(AbortSignal),
      );
      expect(table.props("data")).toEqual([last]);
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("opens the stream settings for index advice and Logs for query advice", async () => {
    const items = [
      { kind: "index_remove", finding_key: "a", stream_type: "logs", field: "host" },
      { kind: "query_use_match_all", finding_key: "b", stream_type: "logs", field: "message" },
    ];
    findings.mockResolvedValue({ data: { items, total: 2, page: 1, page_size: 20 } });
    const wrapper = shallowMount(AdvisorIndexTab, {
      props: { streamType: "logs", stream: "app", windowDays: 30 },
      global: {
        plugins: [i18n, [VueQueryPlugin, { queryClient: new QueryClient() }]],
        stubs: {
          OTable: {
            props: ["data", "rowActions"],
            template: `<div><button
              v-for="row in data"
              :key="row.finding_key"
              :data-test="'o2-table-row-action-open-' + row.field"
              @click="rowActions.find((a) => a.id === 'open').onSelect(row)"
            >{{ rowActions.find((a) => a.id === 'open').label(row) }}</button></div>`,
          },
        },
      },
    });
    await flushPromises();
    await wrapper.get('[data-test="o2-table-row-action-open-host"]').trigger("click");
    expect(push).not.toHaveBeenCalled();
    expect(wrapper.getComponent(AdvisorStreamSettingsDrawer).props("open")).toBe(true);
    expect(wrapper.getComponent(AdvisorStreamSettingsDrawer).props("tab")).toBe("schemaSettings");
    await wrapper.get('[data-test="o2-table-row-action-open-message"]').trigger("click");
    expect(push).toHaveBeenLastCalledWith(expect.objectContaining({ name: "logs" }));
    wrapper.unmount();
  });
});
