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

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { shallowMount, flushPromises } from "@vue/test-utils";
import { ref } from "vue";
import BudgetsPage from "./BudgetsPage.vue";

const { executeQuery, getStream, budgets, steps, asked, store } = vi.hoisted(() => ({
  executeQuery: vi.fn(async (_sql: string, ..._rest: unknown[]) => [] as unknown[]),
  // Scope, value, period and stream of each stored budget.
  budgets: { list: [["agent", "bot", "month", "llm"]] },
  // What each step before the reads waits for, and the steps asked so far.
  steps: { folder: Promise.resolve(), list: Promise.resolve(), alert: Promise.resolve() },
  asked: [] as string[],
  getStream: vi.fn(async () => ({ schema: [{ name: "gen_ai_usage_cost_status" }] })),
  store: { state: { selectedOrganization: { identifier: "o" }, timezone: "UTC" } },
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
  default: () => ({ getStream }),
}));

vi.mock("@/utils/commons", () => ({
  getFoldersListByType: async () => {
    asked.push("folder");
    await steps.folder;
    return [{ folderId: "f1", name: "AI budgets" }];
  },
  createFolderByType: vi.fn(),
}));

vi.mock("@/services/alerts", () => ({
  default: {
    listByFolderId: async () => {
      asked.push("list");
      await steps.list;
      return { data: { list: budgets.list.map((_, i) => ({ alert_id: String(i) })) } };
    },
    get_by_alert_id: async (_org: string, id: string) => {
      const [scope, value, period, stream] = budgets.list[Number(id)];
      asked.push("alert");
      await steps.alert;
      return {
        data: {
          name: "team",
          stream_name: stream,
          context_attributes: {
            budget_name: "team",
            budget_scope: scope,
            budget_value: value,
            budget_limit_usd: "10",
            budget_period: period,
          },
        },
      };
    },
  },
}));

vi.mock("@/services/alert_destination", () => ({ default: { list: vi.fn() } }));

vi.mock("vuex", () => ({
  useStore: () => store,
}));

vi.mock("vue-router", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useRoute: () => ({ name: "aiBudgets", query: {} }),
}));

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

describe("BudgetsPage spent bar", () => {
  it.each([
    [0, 0],
    [0.03, 0.003],
    [5, 0.5],
    [25, 1],
  ])("draws a spend of %s USD on the 10 USD limit as %s of the bar", async (spent, fraction) => {
    executeQuery.mockImplementation(async (sql: string) =>
      sql.includes("'unpriced'") ? [] : [{ spent }],
    );
    const w = shallowMount(BudgetsPage, {
      global: {
        stubs: {
          AiPageShell: { template: "<div><slot /></div>" },
          AiCancelGate: { template: "<div><slot /></div>" },
          OTable: {
            props: ["data"],
            template:
              '<div><div v-for="row in data" :key="row.alertId"><slot name="cell-spent" :row="row" /></div></div>',
          },
        },
      },
    });
    await flushPromises();
    expect(w.findComponent({ name: "OProgressBar" }).props("value")).toBeCloseTo(fraction, 6);
  });
});

describe("BudgetsPage spend reads", () => {
  const shell = {
    AiPageShell: {
      emits: ["refresh", "cancel"],
      template: `<div><button data-test="shell-refresh" @click="$emit('refresh')" />
        <button data-test="shell-cancel" @click="$emit('cancel')" /><slot /></div>`,
    },
    AiCancelGate: { template: "<div><slot /></div>" },
    OTable: { props: ["data"], template: "<div />" },
  };
  const mountPage = () => shallowMount(BudgetsPage, { global: { stubs: shell } });
  type Page = ReturnType<typeof mountPage>;
  const readings = (w: Page) =>
    (w.findComponent(shell.OTable as any).props("data") as any[]).map((r) => [
      r.value || r.scope,
      r.error ?? r.spent,
    ]);
  const banner = (w: Page) =>
    w
      .findAllComponents({ name: "OBanner" })
      .some((b) => b.props("dataTest") === "ai-budgets-unpriced");
  const spendSqls = () =>
    executeQuery.mock.calls.map(([sql]) => sql).filter((sql) => !sql.includes("'unpriced'"));
  const fail = (status: number) => Object.assign(new Error("no"), { status });

  beforeEach(() => {
    executeQuery.mockReset();
    budgets.list = [
      ["agent", "a1", "day", "llm"],
      ["user", "", "day", "llm"],
      ["feature", "f1", "day", "llm"],
      ["agent", "b1", "day", "other"],
      ["agent", "a2", "day", "llm"],
    ];
  });
  afterEach(() => {
    budgets.list = [["agent", "bot", "month", "llm"]];
    Object.assign(steps, {
      folder: Promise.resolve(),
      list: Promise.resolve(),
      alert: Promise.resolve(),
    });
    store.state.selectedOrganization.identifier = "o";
  });

  it("reads the budgets of one stream and window together and gives each its own spend", async () => {
    executeQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("'unpriced'")) return [];
      if (sql.includes("spent_0")) return [{ spent_0: 1, spent_1: 0, spent_2: 12 }];
      if (sql.includes("key_count")) return [{ spent: 7, key_count: 2, over_count: 0, largest: 5 }];
      return [{ spent: 4 }];
    });
    const w = mountPage();
    await flushPromises();
    expect(spendSqls()).toHaveLength(3);
    expect(readings(w)).toEqual([
      ["a1", 1],
      ["user", 7],
      ["f1", 0],
      ["b1", 4],
      ["a2", 12],
    ]);
  });

  it.each([
    ["no row", []],
    ["several rows", [{ spent_0: 1, spent_1: 1, spent_2: 1 }, { spent_0: 2 }]],
    ["a missing column", [{ spent_0: 1, spent_2: 1 }]],
  ])("reads each budget alone when the shared answer has %s", async (_, answer) => {
    executeQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("'unpriced'")) return [];
      return sql.includes("spent_0") ? answer : [{ spent: 4 }];
    });
    const w = mountPage();
    await flushPromises();
    expect(spendSqls()).toHaveLength(6);
    expect(readings(w).map(([, v]) => v)).toEqual([4, 4, 4, 4, 4]);
  });

  it("refuses a partial answer to the shared read only", async () => {
    executeQuery.mockImplementation(async (sql: string, ...rest: unknown[]) => {
      if ((rest[3] as any)?.rejectIncomplete) throw new Error("Incomplete stream search");
      return sql.includes("'unpriced'") ? [] : [{ spent: 4 }];
    });
    const w = mountPage();
    await flushPromises();
    const refusing = executeQuery.mock.calls.filter(([, , , , o]) => (o as any)?.rejectIncomplete);
    expect(refusing.map(([sql]) => sql.includes("spent_0"))).toEqual([true]);
    expect(readings(w).map(([, v]) => v)).toEqual([4, 4, 4, 4, 4]);
  });

  it("shows an unknown spend when the single reads fail too", async () => {
    executeQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('"llm"')) throw fail(500);
      return [{ spent: 4 }];
    });
    const w = mountPage();
    await flushPromises();
    expect(readings(w).map(([, v]) => v)).toEqual(["failed", "failed", "failed", 4, "failed"]);
  });

  it.each([
    ["Cancel", (w: Page) => w.find('[data-test="shell-cancel"]').trigger("click")],
    ["leaving the page", (w: Page) => w.unmount()],
    ["a switch of organization", () => (store.state.selectedOrganization.identifier = "o2")],
  ])("starts no query for definitions that arrive after %s", async (_, stop) => {
    const ready = Promise.withResolvers<void>();
    steps.alert = ready.promise;
    getStream.mockClear();
    const w = mountPage();
    await flushPromises();
    await stop(w);
    ready.resolve();
    await flushPromises();
    expect(executeQuery).not.toHaveBeenCalled();
    expect(getStream).not.toHaveBeenCalled();
  });

  it.each([
    ["folder", ["folder"]],
    ["list", ["folder", "list"]],
  ] as const)("asks nothing more when Cancel comes during the %s step", async (step, seen) => {
    const ready = Promise.withResolvers<void>();
    steps[step] = ready.promise;
    asked.length = 0;
    const w = mountPage();
    await flushPromises();
    await w.find('[data-test="shell-cancel"]').trigger("click");
    ready.resolve();
    await flushPromises();
    expect(asked).toEqual(seen);
    expect(executeQuery).not.toHaveBeenCalled();
  });

  it("reads once for the newer of two loads whose definitions arrive together", async () => {
    const ready = Promise.withResolvers<void>();
    steps.alert = ready.promise;
    executeQuery.mockResolvedValue([{ spent: 1, spent_0: 1, spent_1: 1, spent_2: 1 }]);
    const w = mountPage();
    await flushPromises();
    await w.find('[data-test="shell-refresh"]').trigger("click");
    await flushPromises();
    ready.resolve();
    await flushPromises();
    expect(spendSqls()).toHaveLength(3);
    expect(readings(w)).toHaveLength(5);
  });

  it("reads each budget alone when the shared read fails, so one cannot blank the others", async () => {
    executeQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("feature_name")) throw fail(400);
      return sql.includes("'unpriced'") ? [] : [{ spent: 4 }];
    });
    const w = mountPage();
    await flushPromises();
    expect(readings(w)).toEqual([
      ["a1", 4],
      ["user", 4],
      ["f1", "failed"],
      ["b1", 4],
      ["a2", 4],
    ]);
  });

  it("marks only the stream without read access as forbidden, without asking again", async () => {
    executeQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('"llm"')) throw fail(403);
      return [{ spent: 4 }];
    });
    const w = mountPage();
    await flushPromises();
    expect(spendSqls()).toHaveLength(3);
    expect(readings(w).map(([, v]) => v)).toEqual([
      "forbidden",
      "forbidden",
      "forbidden",
      4,
      "forbidden",
    ]);
  });

  it("starts no single reads for a shared read that fails after Cancel", async () => {
    const shared = Promise.withResolvers<unknown[]>();
    executeQuery.mockImplementation((sql: string) =>
      sql.includes("spent_0") ? shared.promise : new Promise<unknown[]>(() => {}),
    );
    const w = mountPage();
    await flushPromises();
    await w.find('[data-test="shell-cancel"]').trigger("click");
    const before = executeQuery.mock.calls.length;
    shared.reject(fail(500));
    await flushPromises();
    expect(executeQuery).toHaveBeenCalledTimes(before);
    expect(readings(w)).toEqual([]);
  });

  it("asks for the unpriced count beside the spend, and warns only once the budgets show", async () => {
    const spend = Promise.withResolvers<unknown[]>();
    executeQuery.mockImplementation((sql: string) =>
      sql.includes("'unpriced'") ? Promise.resolve([{ n: 3 }]) : spend.promise,
    );
    const w = mountPage();
    await flushPromises();
    expect(executeQuery.mock.calls.some(([sql]) => sql.includes("'unpriced'"))).toBe(true);
    expect(banner(w)).toBe(false);
    spend.resolve([{ spent: 1, spent_0: 1, spent_1: 1, spent_2: 1 }]);
    await flushPromises();
    expect(readings(w)).toHaveLength(5);
    expect(banner(w)).toBe(true);
  });
});
