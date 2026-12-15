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

import { describe, it, expect, vi } from "vitest";
import { shallowMount, flushPromises } from "@vue/test-utils";
import { ref } from "vue";
import BudgetsPage from "./BudgetsPage.vue";

const { executeQuery } = vi.hoisted(() => ({
  executeQuery: vi.fn(async (_sql: string, ..._rest: unknown[]) => [] as unknown[]),
}));

vi.mock("@/plugins/traces/composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery, cancelAll: vi.fn() }),
}));

vi.mock("@/enterprise/composables/useLlmPageScope", () => ({
  useLlmPageScope: () => ({ stream: ref("llm"), availableStreams: ref(["llm"]), load: vi.fn() }),
}));

vi.mock("@/enterprise/composables/useAgentScope", () => ({
  storedScope: () => ({ stream: "llm" }),
}));

vi.mock("@/enterprise/composables/useAiDateController", () => ({
  useAiDateController: () => ({ timeRange: ref({ startTime: 100, endTime: 200 }) }),
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStream: async () => ({ schema: [{ name: "gen_ai_usage_cost_status" }] }),
  }),
}));

vi.mock("@/utils/commons", () => ({
  getFoldersListByType: async () => [{ folderId: "f1", name: "AI budgets" }],
  createFolderByType: vi.fn(),
}));

vi.mock("@/services/alerts", () => ({
  default: {
    listByFolderId: async () => ({ data: { list: [{ alert_id: "a1" }] } }),
    get_by_alert_id: async () => ({
      data: {
        name: "team",
        stream_name: "llm",
        context_attributes: {
          budget_name: "team",
          budget_scope: "agent",
          budget_value: "bot",
          budget_limit_usd: "10",
          budget_period: "month",
        },
      },
    }),
  },
}));

vi.mock("@/services/alert_destination", () => ({ default: { list: vi.fn() } }));

vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "o" }, timezone: "UTC" } }),
}));

vi.mock("vue-router", () => ({ useRouter: () => ({ push: vi.fn() }) }));

describe("BudgetsPage streamed reads", () => {
  it("takes each aggregate read's last streamed batch", async () => {
    shallowMount(BudgetsPage);
    await flushPromises();
    const calls = executeQuery.mock.calls as unknown[][];
    const spend = calls.find(([sql]) => String(sql).includes("gen_ai_agent_name"));
    const unpriced = calls.find(([sql]) => String(sql).includes("'unpriced'"));
    expect(spend?.[4]).toEqual({ replaceStreamingAggs: true });
    expect(unpriced?.[4]).toEqual({ replaceStreamingAggs: true });
  });
});

describe("BudgetsPage header and toolbar", () => {
  it("keeps refresh in the header, as on the Users tab, and puts New above the table", async () => {
    const w = shallowMount(BudgetsPage, {
      global: {
        stubs: {
          AiPageShell: {
            props: ["dateState"],
            template:
              '<div :data-date-state="String(!!dateState)"><header><slot name="actions" /></header><main><slot /></main></div>',
          },
        },
      },
    });
    await flushPromises();

    expect(w.find("[data-date-state]").attributes("data-date-state")).toBe("false");
    expect(w.find('main [data-test="ai-budgets-new"]').exists()).toBe(true);
    const refresh = w.findComponent({ name: "AiRefreshControls" });
    expect(refresh.exists()).toBe(true);
    expect(refresh.props("size")).toBe("header");
    expect(w.find("header").element.contains(refresh.element)).toBe(true);
  });
});

describe("BudgetsPage unpriced warning", () => {
  const shell = {
    AiPageShell: {
      emits: ["refresh", "cancel"],
      template: `<div><button data-test="shell-refresh" @click="$emit('refresh')" />
        <button data-test="shell-cancel" @click="$emit('cancel')" /><slot name="actions" /><slot /></div>`,
    },
  };

  // Before, the reload zeroed the count first, and a cancelled read never brought it back.
  it("keeps the warning when Cancel stops the reload's unpriced read", async () => {
    let hang = false;
    executeQuery.mockImplementation(async (sql: string) => {
      if (!sql.includes("'unpriced'")) return [];
      return hang ? new Promise<unknown[]>(() => {}) : [{ n: 3 }];
    });
    const w = shallowMount(BudgetsPage, { global: { stubs: shell } });
    await flushPromises();
    const warning = () =>
      w
        .findAllComponents({ name: "OBanner" })
        .some((b) => b.props("dataTest") === "ai-budgets-unpriced");
    expect(warning()).toBe(true);

    hang = true;
    await w.find('[data-test="shell-refresh"]').trigger("click");
    await flushPromises();
    await w.find('[data-test="shell-cancel"]').trigger("click");
    await flushPromises();
    expect(warning()).toBe(true);
  });
});
