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

vi.mock("./composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery, cancelAll: vi.fn() }),
}));

const { cancelHandlers } = vi.hoisted(() => ({ cancelHandlers: [] as Array<() => void> }));
vi.mock("@/enterprise/composables/useAiCancelView", () => ({
  useAiOnCancel: (handler: () => void) => cancelHandlers.push(handler),
}));

vi.mock("vuex", () => ({ useStore: () => ({ state: { timezone: "UTC" } }) }));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params ? `${key} ${JSON.stringify(params)}` : key,
  }),
}));

const getStream = vi.fn();
vi.mock("@/composables/useStreams", () => ({ default: () => ({ getStream }) }));

vi.mock("./LLMPanelCard.vue", () => ({
  default: { name: "LLMPanelCard", template: "<div><slot /></div>" },
}));

vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: ["data", "emptyMessage", "columns"],
    emits: ["row-click"],
    template: `<div><div v-for="(row, i) in data" :key="i" :data-test="'row-' + i"
      @click="$emit('row-click', row)">
      <span data-test="message"><slot name="cell-message" :row="row" :value="row.message" /></span>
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
import { errorMessageSql, LLM_INSIGHTS_PANELS } from "./config/llmInsightsPanels";

const panel = LLM_INSIGHTS_PANELS.find((p) => p.id === "top-errors")!;

async function mountTable(agentFilter = "") {
  const wrapper = mount(LLMTopErrorsTable, {
    props: { panel, streamName: "llm", startTime: 1, endTime: 2, agentFilter },
  });
  await flushPromises();
  return wrapper;
}

const schema = (fields: Array<[string, string]>) => ({
  schema: fields.map(([name, type]) => ({ name, type })),
});

beforeEach(() => {
  vi.clearAllMocks();
  getStream.mockResolvedValue(schema([]));
});

describe("LLMTopErrorsTable", () => {
  it("shows each message with where it came from and opens its traces on click", async () => {
    getStream.mockResolvedValue(schema([["status_message", "Utf8"]]));
    executeQuery.mockResolvedValue([
      {
        message: "429 from the provider",
        described: 1,
        operation: "chat gpt-4o",
        operations: 3,
        traces: 31,
      },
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
      {
        panel,
        series: "429 from the provider",
        atMicros: null,
        seriesSql: errorMessageSql(new Set(["status_message"])).message,
        seriesLabel: "429 from the provider",
      },
    ]);
  });

  it("does not start the query when unmounted while the schema loads", async () => {
    const { promise, resolve: schemaLoaded } = Promise.withResolvers<unknown>();
    getStream.mockReturnValue(promise);
    const wrapper = mount(LLMTopErrorsTable, {
      props: { panel, streamName: "llm", startTime: 1, endTime: 2, agentFilter: "" },
    });
    wrapper.unmount();
    schemaLoaded(schema([["status_message", "Utf8"]]));
    await flushPromises();
    expect(executeQuery).not.toHaveBeenCalled();
  });

  // Error text lives in different columns per framework; naming one the stream lacks fails the query.
  it("groups by the error text columns the stream has, and only its text ones", async () => {
    getStream.mockResolvedValue(
      schema([
        ["events", "Utf8"],
        ["error_type", "Int64"],
        ["span_id", "Utf8"],
      ]),
    );
    executeQuery.mockResolvedValue([]);
    await mountTable();
    expect(getStream).toHaveBeenCalledWith("llm", "traces", true);
    const sql = executeQuery.mock.calls[0][0] as string;
    expect(sql).toContain(`${errorMessageSql(new Set(["events"])).message} as message`);
    expect(sql).not.toMatch(/status_message|error_type/);
  });

  // Grouping by span name alone would merge distinct errors under "no error text".
  it("says it could not load when the schema cannot be read", async () => {
    getStream.mockRejectedValue(new Error("schema"));
    const wrapper = await mountTable();
    expect(executeQuery).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("aiObservability.panels.topErrors.loadFailed");
  });

  it("names the span that failed when it carries no error text", async () => {
    executeQuery.mockResolvedValue([
      {
        message: "execute_tool grep",
        described: 0,
        operation: "execute_tool grep",
        operations: 1,
        traces: 2,
      },
    ]);
    const wrapper = await mountTable();
    const label = 'aiObservability.panels.topErrors.failedSpan {"span":"execute_tool grep"}';
    expect(wrapper.find('[data-test="message"]').text()).toBe(label);
    await wrapper.find('[data-test="row-0"]').trigger("click");
    expect(wrapper.emitted("drill")?.[0]?.[0]).toMatchObject({
      series: "execute_tool grep",
      seriesLabel: label,
    });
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
      { message: "boom", described: 1, traces: 1, last_seen: 1_765_000_000_000_000 },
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

  it("keeps the rows already shown when Cancel stops a later load", async () => {
    executeQuery.mockResolvedValueOnce([{ message: "boom", traces: 1, last_seen: 1 }]);
    const wrapper = await mountTable();
    executeQuery.mockReturnValueOnce(new Promise(() => {}));
    await wrapper.setProps({ endTime: 3 });
    await flushPromises();
    cancelHandlers.at(-1)?.();
    await flushPromises();
    expect(wrapper.findAll('[data-test^="row-"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="empty"]').text()).toBe(
      "aiObservability.panels.topErrors.empty",
    );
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
});
