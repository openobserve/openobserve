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

import { describe, expect, it, afterEach, vi, Mock } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";

import { initializeLogsIndexDom } from "@/test/unit/helpers/logsIndex";
import Index from "@/plugins/logs/Index.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
vi.mock("@/stores", async () => {
  const { default: store } = await import("@/test/unit/helpers/store");
  return { default: store };
});
import { createRouter, createMemoryHistory } from "vue-router";
import { getFieldsFromQuery } from "@/utils/query/sqlUtils";

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: "/logs", name: "logs", component: { template: "<div />" } }],
});

initializeLogsIndexDom();

const streamList = vi.hoisted(() => ({
  answer: (): Promise<unknown> => Promise.resolve({ list: [] }),
  calls: 0,
}));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: vi.fn(() => {
      streamList.calls++;
      return streamList.answer();
    }),
    getStream: vi.fn(async () => ({ name: "", schema: [] })),
    prefetchStreamSchema: vi.fn(),
    isStreamExists: vi.fn(() => true),
    isStreamFetched: vi.fn(() => true),
    getMultiStreams: vi.fn(async () => []),
  }),
}));

vi.mock("@/composables/useLogs/usePatterns", () => ({
  default: () => ({
    extractPatterns: vi.fn().mockResolvedValue(undefined),
    patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
  }),
  patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
}));

// The search bar's query actions follow the org's stream list, which the page loads on landing.
describe("Logs Index — when the org counts as empty", { timeout: 30000 }, () => {
  let wrapper: any;
  const originalZoConfig = { ...store.state.zoConfig };
  const internalOnly = {
    list: [
      {
        name: "_o2_alert_calibration_digests",
        stream_type: "logs",
        is_internal: true,
        stats: { doc_time_max: 0 },
        schema: [],
      },
    ],
  };

  const land = async (answer: () => Promise<unknown>) => {
    streamList.answer = answer;
    streamList.calls = 0;
    store.state.zoConfig = { ...originalZoConfig, auto_query_enabled: false };
    (store.state as any).logs = { isInitialized: false, logs: {} };
    vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
    (getFieldsFromQuery as Mock).mockResolvedValue({ fields: [], filters: [], streamName: "" });
    await router.replace({
      name: "logs",
      query: { org_identifier: store.state.selectedOrganization.identifier },
    });
    wrapper = mount(Index, {
      attachTo: "#app",
      global: { provide: { store }, plugins: [i18n, router] },
    });
    await vi.waitFor(() => expect(streamList.calls).toBeGreaterThan(0), { timeout: 10000 });
    await flushPromises();
  };
  const noStreamsInOrg = () =>
    wrapper.findComponent({ name: "ComponentSearchSearchBar" }).props("noStreamsInOrg");

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    store.state.zoConfig = originalZoConfig;
    vi.restoreAllMocks();
  });

  it("keeps the query actions while the stream list is still loading", async () => {
    await land(() => new Promise(() => {}));

    expect(wrapper.vm.searchObj.loadingStream).toBe(false);
    expect(noStreamsInOrg()).toBe(false);
  });

  it("keeps the query actions when the stream list fails to load", async () => {
    await land(() => Promise.reject(new Error("stream list unavailable")));

    expect(wrapper.vm.searchObj.data.stream.streamLists).toEqual([]);
    expect(noStreamsInOrg()).toBe(false);
  });

  it("disables them once the list has loaded with internal streams only", async () => {
    await land(() => Promise.resolve(internalOnly));

    await vi.waitFor(() => expect(noStreamsInOrg()).toBe(true));
    expect(wrapper.vm.searchObj.data.stream.streamLists).toHaveLength(1);
  });

  // The page state outlives the page, so a list from an earlier visit must not answer for this one.
  it("keeps them on a later visit until that visit's list has loaded", async () => {
    await land(() => Promise.resolve(internalOnly));
    await vi.waitFor(() => expect(noStreamsInOrg()).toBe(true));
    wrapper.unmount();

    await land(() => new Promise(() => {}));

    expect(noStreamsInOrg()).toBe(false);
  });
});
