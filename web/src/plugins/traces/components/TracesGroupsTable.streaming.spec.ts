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

import { describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { gt } from "@/types/i18n";
import { buildGroupsColumns } from "@/plugins/traces/composables/tracesGroupsColumns";
import QueryErrorState from "@/components/common/QueryErrorState.vue";
import TracesGroupsTable from "./TracesGroupsTable.vue";

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: mockFetch,
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

vi.mock("@/composables/useTraces", () => ({
  default: () => ({
    searchObj: { meta: { groupBy: "service_name" }, data: { stream: { addToFilter: "" } } },
  }),
}));

const meta = () => ({
  type: "search_response_metadata",
  content: { streaming_aggs: true, results: { hits: [] } },
});
const hits = (rows: Record<string, unknown>[]) => ({
  type: "search_response_hits",
  content: { results: { hits: rows } },
});
const group = (value: string, spans: number) => ({
  value,
  spans,
  errors: 0,
  p50: 1,
  p95: 2,
  p99: 3,
});

const OTableStub = {
  name: "OTable",
  props: ["data", "columns"],
  template: `<div><div v-for="(row, i) in data" :key="i" data-test="row">{{ row.value }}:{{ row.spans }}</div><slot v-if="!data.length" name="empty" /></div>`,
};

const failedAnswer = (...messages: string[]) => ({
  type: "search_response_metadata",
  content: { results: { is_partial: true, function_error: messages, hits: [] } },
});
const CAST_ERROR = "Failed to cast field operation_name";
const PARTIAL_NOTICE = "Please be aware that the response is based on partial data";
const RANGE_NOTICE = "Query duration is modified due to query range restriction of 1 hours";

const groupsRequest = (runId: number) => ({
  stream: "default",
  key: "service_name",
  filter: "",
  scope: "",
  startTime: 1,
  endTime: 2,
  runId,
});

const mountTable = () =>
  mount(TracesGroupsTable, {
    props: {
      request: groupsRequest(1),
      sort: { by: "errors", order: "desc" },
      columns: buildGroupsColumns("service_name", gt),
    },
    global: {
      plugins: [i18n, store],
      stubs: {
        OTable: OTableStub,
        OContextMenu: { template: "<div><slot name='trigger' /><slot /></div>" },
        OSparkline: true,
        QueryErrorState: true,
      },
    },
  });

// The groups query streams over time partitions; under streaming_aggs each partition's hits are the running answer.
describe("TracesGroupsTable over a multi-partition streaming aggregate", () => {
  it("shows the last running answer, not every partition's rows added up", async () => {
    mockFetch.mockClear();
    const wrapper = mountTable();
    await flushPromises();
    const [, handlers] = mockFetch.mock.calls[0];
    handlers.data({}, meta());
    handlers.data({}, hits([group("cart", 3)]));
    handlers.data({}, meta());
    handlers.data({}, hits([group("cart", 7), group("api", 2)]));
    handlers.data({}, meta());
    handlers.data({}, hits([]));
    handlers.complete({});
    await flushPromises();
    expect(wrapper.findAll('[data-test="row"]').map((row) => row.text())).toEqual([
      "cart:7",
      "api:2",
    ]);
    wrapper.unmount();
  });

  it("joins the hits chunks of one partition", async () => {
    mockFetch.mockClear();
    const wrapper = mountTable();
    await flushPromises();
    const [, handlers] = mockFetch.mock.calls[0];
    handlers.data({}, meta());
    handlers.data({}, hits([group("cart", 7)]));
    handlers.data({}, hits([group("api", 2)]));
    handlers.complete({});
    await flushPromises();
    expect(wrapper.findAll('[data-test="row"]').map((row) => row.text())).toEqual([
      "cart:7",
      "api:2",
    ]);
    wrapper.unmount();
  });
});

describe("TracesGroupsTable when the groups query answers with a function error", () => {
  const ERROR = '[data-test="traces-groups-error"]';
  const EMPTY = '[data-test="traces-groups-empty"]';
  const NOTICE = '[data-test="traces-groups-function-error"]';

  const start = async () => {
    mockFetch.mockClear();
    const wrapper = mountTable();
    await flushPromises();
    return wrapper;
  };
  const answer = async (call: number, ...events: unknown[]) => {
    const [, handlers] = mockFetch.mock.calls[call];
    for (const event of events) handlers.data({}, event);
    handlers.complete({});
    await flushPromises();
  };

  const expandNotice = async (wrapper: ReturnType<typeof mountTable>) => {
    await wrapper.find(`${NOTICE} button`).trigger("click");
    return wrapper.find(NOTICE).text();
  };

  it("shows the reason once, not an empty result, when every partition failed", async () => {
    const wrapper = await start();
    const failed = failedAnswer(CAST_ERROR, PARTIAL_NOTICE);
    await answer(0, failed, hits([]), failed, hits([]));
    expect(wrapper.findComponent(QueryErrorState).props("errorMsg")).toBe(
      `${CAST_ERROR}\n${PARTIAL_NOTICE}`,
    );
    expect(wrapper.find(EMPTY).exists()).toBe(false);
    expect(wrapper.emitted("update:count")!.at(-1)).toEqual([null]);
    wrapper.unmount();
  });

  it("keeps partial rows and shows the reason above them", async () => {
    const wrapper = await start();
    await answer(0, hits([group("cart", 7)]), failedAnswer(CAST_ERROR), hits([]));
    expect(wrapper.findAll('[data-test="row"]').map((row) => row.text())).toEqual(["cart:7"]);
    expect(wrapper.find(ERROR).exists()).toBe(false);
    expect(await expandNotice(wrapper)).toContain(CAST_ERROR);
    expect(wrapper.find(NOTICE).classes()).toEqual(expect.arrayContaining(["sticky", "start-0"]));
    wrapper.unmount();
  });

  it("reads a cut time range with no rows as an empty result with a notice, not a failure", async () => {
    const wrapper = await start();
    await answer(0, failedAnswer(RANGE_NOTICE), hits([]));
    expect(wrapper.find(ERROR).exists()).toBe(false);
    expect(wrapper.find(EMPTY).exists()).toBe(true);
    expect(await expandNotice(wrapper)).toContain(RANGE_NOTICE);
    wrapper.unmount();
  });

  it("shows no notice for a clean empty answer", async () => {
    const wrapper = await start();
    await answer(0, meta(), hits([]));
    expect(wrapper.find(EMPTY).exists()).toBe(true);
    expect(wrapper.find(NOTICE).exists()).toBe(false);
    wrapper.unmount();
  });

  it("ignores a failure that a superseded query reports late", async () => {
    const wrapper = await start();
    await wrapper.setProps({ request: groupsRequest(2) });
    await flushPromises();
    await answer(0, failedAnswer(CAST_ERROR), hits([]));
    await answer(1, meta(), hits([group("api", 2)]));
    expect(wrapper.findAll('[data-test="row"]').map((row) => row.text())).toEqual(["api:2"]);
    expect(wrapper.find(ERROR).exists()).toBe(false);
    expect(wrapper.find(NOTICE).exists()).toBe(false);
    wrapper.unmount();
  });

  it.each([
    ["error", [failedAnswer(CAST_ERROR), hits([])], ERROR],
    ["notice", [failedAnswer(CAST_ERROR), hits([group("cart", 7)])], NOTICE],
  ])("clears the last run's %s as soon as a new run starts", async (_name, events, selector) => {
    const wrapper = await start();
    await answer(0, ...events);
    expect(wrapper.find(selector).exists()).toBe(true);
    await wrapper.setProps({ request: groupsRequest(2) });
    await flushPromises();
    expect(wrapper.find(selector).exists()).toBe(false);
    wrapper.unmount();
  });
});
