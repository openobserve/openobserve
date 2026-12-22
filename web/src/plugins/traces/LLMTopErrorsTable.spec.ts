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

const executeQuery = vi.fn();
const cancelAll = vi.fn();

vi.mock("./composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery, cancelAll }),
}));

const { cancelHandlers } = vi.hoisted(() => ({ cancelHandlers: [] as Array<() => void> }));
vi.mock("@/enterprise/composables/useAiCancelView", () => ({
  useAiOnCancel: (handler: () => void) => cancelHandlers.push(handler),
}));

vi.mock("vuex", () => ({ useStore: () => ({ state: { timezone: "UTC" } }) }));

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

vi.mock("./LLMPanelCard.vue", () => ({
  default: { name: "LLMPanelCard", props: ["partialReasons"], template: "<div><slot /></div>" },
}));

vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: ["data", "emptyMessage", "columns"],
    emits: ["row-click"],
    template: `<div><div v-for="(row, i) in data" :key="i" :data-test="'row-' + i"
      @click="$emit('row-click', row)">
      <span data-test="message"><slot name="cell-message" :value="row.message" /></span>
      <span data-test="where"><slot name="cell-operation" :row="row" /></span>
      <span data-test="last"><slot name="cell-last" :value="row.last_seen" /></span></div>
      <span data-test="empty">{{ emptyMessage }}</span></div>`,
  },
}));

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { COL, type OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { LLM_EVENT_TIME_FORMAT } from "@/utils/llmUtils";
import LLMTopErrorsTable from "./LLMTopErrorsTable.vue";
import { LLM_INSIGHTS_PANELS } from "./config/llmInsightsPanels";
import { clearInsightsCaches } from "./llmInsightsCache";

const panel = LLM_INSIGHTS_PANELS.find((p) => p.id === "top-errors")!;

async function mountTable(agentFilter = "") {
  const wrapper = mount(LLMTopErrorsTable, {
    props: { panel, streamName: "llm", startTime: 1, endTime: 2, agentFilter },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearInsightsCaches();
});

describe("LLMTopErrorsTable", () => {
  it("shows each message with where it came from and opens its traces on click", async () => {
    executeQuery.mockResolvedValue([
      { message: "429 from the provider", operation: "chat gpt-4o", operations: 3, traces: 31 },
    ]);
    const wrapper = await mountTable("gen_ai_agent_name = 'omp'");

    expect(executeQuery.mock.calls[0][0]).toContain("AND gen_ai_agent_name = 'omp'");
    expect(wrapper.find('[data-test="message"]').text()).toBe("429 from the provider");
    const where = wrapper.find('[data-test="llm-top-errors-where"]');
    expect(where.findComponent({ name: "OTooltip" }).props("content")).toBe("chat gpt-4o +2");
    // The target sits apart from the operation, so a narrow column clips the operation, not the tool or model.
    expect(
      where
        .findAll("span")
        .map((s) => s.text())
        .filter((text) => text !== ""),
    ).toEqual(["chat", "gpt-4o +2"]);
    await wrapper.find('[data-test="row-0"]').trigger("click");
    expect(wrapper.emitted("drill")?.[0]).toEqual([
      { panel, series: "429 from the provider", atMicros: null },
    ]);
  });

  it("names a row with no message instead of leaving it blank", async () => {
    executeQuery.mockResolvedValue([
      { message: "", operation: "execute_tool grep", operations: 1, traces: 2 },
    ]);
    const wrapper = await mountTable();
    expect(wrapper.find('[data-test="message"]').text()).toBe(
      "aiObservability.panels.topErrors.noMessage",
    );
    expect(
      wrapper
        .find('[data-test="llm-top-errors-where"]')
        .findComponent({ name: "OTooltip" })
        .props("content"),
    ).toBe("execute_tool grep");
  });

  it("says it could not load instead of reporting no errors", async () => {
    executeQuery.mockRejectedValue(new Error("boom"));
    const wrapper = await mountTable();
    expect(wrapper.find('[data-test="empty"]').text()).toBe(
      "aiObservability.panels.topErrors.loadFailed",
    );
  });

  it("shows Last seen in the AI event-time format at a width its widest value fits", async () => {
    executeQuery.mockResolvedValue([
      { message: "boom", traces: 1, last_seen: 1_765_000_000_000_000 },
    ]);
    const wrapper = await mountTable();
    const cell = wrapper.findComponent(OTimeCell);
    expect(cell.props("mode")).toBe("absolute");
    expect(cell.props("format")).toBe(LLM_EVENT_TIME_FORMAT);
    expect(cell.props("value")).toBe(1_765_000_000_000_000);
    const columns = wrapper.findComponent({ name: "OTable" }).props("columns") as OTableColumnDef[];
    expect(columns.find((c) => c.id === "last")?.size).toBe(COL.eventTime);
  });

  it("says the search was cancelled, not that the window is clean, when Cancel beats the first answer", async () => {
    executeQuery.mockReturnValue(new Promise(() => {}));
    const wrapper = await mountTable();
    cancelHandlers.at(-1)?.();
    await flushPromises();
    expect(wrapper.find('[data-test="empty"]').text()).toBe("emptyState.searchCancelled.title");
    expect(wrapper.emitted("empty")?.at(-1)).toEqual([false]);
  });

  it("keeps the rows already shown when Cancel stops a refresh", async () => {
    executeQuery.mockResolvedValueOnce([{ message: "boom", traces: 1, last_seen: 1 }]);
    const wrapper = await mountTable();
    executeQuery.mockReturnValueOnce(new Promise(() => {}));
    await wrapper.setProps({ startTime: 60_001, endTime: 60_002, refreshKey: 1 });
    expect(cancelAll).toHaveBeenCalledTimes(1);
    cancelHandlers.at(-1)?.();
    await flushPromises();
    expect(wrapper.findAll('[data-test^="row-"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="empty"]').text()).toBe(
      "aiObservability.panels.topErrors.empty",
    );
  });

  it("does not keep another selection's rows when Cancel stops the refresh of one that never answered", async () => {
    executeQuery.mockResolvedValueOnce([{ message: "boom", traces: 1, last_seen: 1 }]);
    const wrapper = await mountTable("agent = 'a'");
    executeQuery.mockReturnValue(new Promise(() => {}));
    await wrapper.setProps({ agentFilter: "agent = 'b'" });
    await wrapper.setProps({ refreshKey: 1 });
    cancelHandlers.at(-1)?.();
    await flushPromises();
    expect(wrapper.findAll('[data-test^="row-"]')).toHaveLength(0);
    expect(wrapper.find('[data-test="empty"]').text()).toBe("emptyState.searchCancelled.title");
    expect(wrapper.emitted("empty")?.at(-1)).toEqual([false]);
  });

  it("still says it could not load when Cancel stops the refresh of a failed load", async () => {
    executeQuery.mockResolvedValueOnce([{ message: "boom", traces: 1, last_seen: 1 }]);
    const wrapper = await mountTable();
    executeQuery.mockRejectedValueOnce(new Error("boom"));
    await wrapper.setProps({ refreshKey: 1 });
    await flushPromises();
    executeQuery.mockReturnValueOnce(new Promise(() => {}));
    await wrapper.setProps({ refreshKey: 2 });
    cancelHandlers.at(-1)?.();
    await flushPromises();
    expect(wrapper.find('[data-test="empty"]').text()).toBe(
      "aiObservability.panels.topErrors.loadFailed",
    );
    expect(wrapper.emitted("empty")?.at(-1)).toEqual([false]);
  });

  it("draws an empty panel as an empty dashboard panel: the shared inline empty state", async () => {
    executeQuery.mockResolvedValue([]);
    const wrapper = await mountTable();

    const empty = wrapper.findComponent({ name: "OEmptyState" });
    expect(empty.exists()).toBe(true);
    expect(empty.props()).toMatchObject({ size: "inline", icon: "bar-chart", backdrop: false });
    expect(empty.attributes("data-test")).toBe("llm-top-errors-empty");
    expect(empty.text()).toContain("aiObservability.panels.topErrors.empty");
    expect(wrapper.findComponent({ name: "OTable" }).exists()).toBe(false);
  });

  it("bypasses cached rows when refreshKey increments for the same window", async () => {
    executeQuery.mockResolvedValueOnce([{ message: "first", traces: 1, last_seen: 1 }]);
    const wrapper = await mountTable();
    expect(executeQuery).toHaveBeenCalledTimes(1);

    executeQuery.mockResolvedValueOnce([{ message: "fresh", traces: 2, last_seen: 2 }]);
    await wrapper.setProps({ refreshKey: 1 });
    await flushPromises();
    expect(executeQuery).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-test="message"]').text()).toBe("fresh");
  });

  const partialAnswer =
    (rows: unknown[], reason: string) =>
    async (...args: unknown[]) => {
      const opts = args[4] as { rejectIncomplete?: boolean; onIncomplete?: (r: string[]) => void };
      if (opts?.rejectIncomplete) throw new Error("incomplete");
      opts?.onIncomplete?.([reason]);
      return rows;
    };
  const warning = (w: Awaited<ReturnType<typeof mountTable>>) =>
    w.findComponent({ name: "LLMPanelCard" }).props("partialReasons");

  it("shows a partial answer with its reason, asks again on return, then caches the complete one", async () => {
    executeQuery.mockImplementationOnce(
      partialAnswer([{ message: "a", traces: 1, last_seen: 1 }], "clamped to 24h"),
    );
    const first = await mountTable();
    expect(first.findAll('[data-test^="row-"]')).toHaveLength(1);
    expect(warning(first)).toEqual(["clamped to 24h"]);
    first.unmount();

    executeQuery.mockResolvedValueOnce([
      { message: "a", traces: 1, last_seen: 1 },
      { message: "b", traces: 1, last_seen: 1 },
    ]);
    const second = await mountTable();
    expect(executeQuery).toHaveBeenCalledTimes(2);
    expect(second.findAll('[data-test^="row-"]')).toHaveLength(2);
    expect(warning(second)).toBeNull();
    second.unmount();

    const third = await mountTable();
    expect(executeQuery).toHaveBeenCalledTimes(2);
    expect(third.findAll('[data-test^="row-"]')).toHaveLength(2);
  });

  it("ignores a partial answer that lands after a newer window's", async () => {
    let landOld: () => void = () => {};
    executeQuery.mockImplementationOnce(
      (...args: any[]) =>
        new Promise((resolve) => {
          landOld = () => {
            args[4]?.onIncomplete?.(["old window"]);
            resolve([
              { message: "a", traces: 1, last_seen: 1 },
              { message: "b", traces: 1, last_seen: 1 },
            ]);
          };
        }),
    );
    const wrapper = await mountTable();
    executeQuery.mockResolvedValueOnce([{ message: "b", traces: 1, last_seen: 1 }]);
    await wrapper.setProps({ endTime: 120_000 });
    await flushPromises();
    landOld();
    await flushPromises();
    expect(wrapper.findAll('[data-test^="row-"]')).toHaveLength(1);
    expect(warning(wrapper)).toBeNull();
  });
});
