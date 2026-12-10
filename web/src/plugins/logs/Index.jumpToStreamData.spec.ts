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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

import Index from "@/plugins/logs/Index.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { resetLogsAutoRunForTests } from "@/composables/useLogs/logsAutoRun";

vi.mock("@/stores", async () => ({ default: (await import("@/test/unit/helpers/store")).default }));

const { sent } = vi.hoisted(() => ({ sent: [] as { payload: any; handlers: any }[] }));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (payload: any, handlers: any) => {
      sent.push({ payload, handlers });
      return Promise.resolve();
    },
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

vi.mock("@/composables/useLogs/usePatterns", () => ({
  default: () => ({
    extractPatterns: vi.fn().mockResolvedValue(undefined),
    patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
  }),
  patternsState: { value: { patterns: null, loading: false, error: null, lastQuery: null } },
}));

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

const nowUs = Date.now() * 1000;
const TEN_DAYS_US = 10 * 24 * 3600 * 1_000_000;
const appStream = {
  name: "app",
  stream_type: "logs",
  schema: [
    { name: "_timestamp", type: "Int64" },
    { name: "level", type: "Utf8" },
  ],
  settings: {},
  stats: {
    doc_time_min: nowUs - TEN_DAYS_US - 3_600_000_000,
    doc_time_max: nowUs - TEN_DAYS_US,
  },
};

describe(
  "Logs Index: jump to latest data keeps the picker in step (#17739)",
  { timeout: 30000 },
  () => {
    let wrapper: any;

    const searchHits = () => sent.filter((s) => s.payload.type === "search");
    const picker = () => wrapper.vm.searchBarRef.dateTimeRef;
    const deliverNothing = async () => {
      const { payload, handlers } = searchHits()[searchHits().length - 1];
      handlers.data(payload, {
        type: "search_response_metadata",
        content: { results: { total: 0, hits: [] } },
      });
      handlers.data(payload, { type: "search_response_hits", content: { results: { hits: [] } } });
      handlers.complete(payload, {});
      await flushPromises();
    };

    beforeEach(async () => {
      resetLogsAutoRunForTests();
      (store.state as any).logs = { isInitialized: true, logs: {} };
      vi.spyOn(store, "dispatch").mockResolvedValue(undefined as any);
      wrapper = mount(Index, {
        attachTo: "#app",
        global: { provide: { store }, plugins: [i18n, router] },
      });
      await flushPromises();
      sent.length = 0;
      const { searchObj } = wrapper.vm;
      searchObj.data.streamResults = { list: [appStream] };
      searchObj.data.stream.streamLists = [{ label: "app", value: "app" }];
      searchObj.data.stream.selectedStream = ["app"];
      searchObj.data.stream.selectedStreamFields = appStream.schema.map((f) => ({
        name: f.name,
        streams: ["app"],
      }));
      searchObj.meta.sqlMode = false;
      searchObj.meta.showHistogram = false;
      searchObj.meta.logsVisualizeToggle = "logs";
      searchObj.meta.refreshInterval = 0;
      searchObj.meta.jobId = "";
      searchObj.data.datetime.type = "relative";
      searchObj.data.datetime.relativeTimePeriod = "15m";
      await flushPromises();
      picker().setRelativeTime("15m");
      picker().saveDate("relative", "host");
      await flushPromises();
    });

    afterEach(() => {
      wrapper?.unmount();
      vi.restoreAllMocks();
    });

    const jumpFromEmptyRelativeRun = async () => {
      if (searchHits().length === 0) {
        await wrapper.find('[data-test="logs-search-bar-refresh-btn"]').trigger("click");
      }
      await vi.waitFor(() => expect(searchHits().length).toBeGreaterThan(0));
      await deliverNothing();
      const card = await vi.waitFor(() => {
        const found = wrapper.find('[data-test="logs-no-events-jump-to-data-card"]');
        expect(found.exists()).toBe(true);
        return found;
      });
      const before = searchHits().length;
      await card.trigger("click");
      await flushPromises();
      return searchHits().length - before;
    };

    it("runs one search for the jump, not a second one from the picker's own change", async () => {
      const jumpSearches = await jumpFromEmptyRelativeRun();
      // Past the 2.5s time-typed debounce, where a second scheduled run would land.
      await new Promise((resolve) => setTimeout(resolve, 2700));

      expect(jumpSearches).toBe(1);
      expect(searchHits()).toHaveLength(2);
    });

    it("applies the same relative range again when it is picked after the jump", async () => {
      await jumpFromEmptyRelativeRun();
      const before = searchHits().length;

      picker().onMenuOpenChange(true);
      picker().menuOpen = true;
      picker().pickRelativeChip("m", 15);
      await flushPromises();

      const { datetime } = wrapper.vm.searchObj.data;
      expect(datetime.type).toBe("relative");
      expect(datetime.relativeTimePeriod).toBe("15m");
      await vi.waitFor(() => expect(searchHits().length).toBeGreaterThan(before));
    });

    it("keeps the absolute window when the Relative tab is opened and closed without a pick", async () => {
      await jumpFromEmptyRelativeRun();

      picker().onMenuOpenChange(true);
      picker().menuOpen = true;
      picker().selectTab("relative");
      await flushPromises();
      picker().menuOpen = false;
      picker().onMenuOpenChange(false);
      await flushPromises();

      expect(picker().selectedType).toBe("absolute");
      expect(wrapper.vm.searchObj.data.datetime.type).toBe("absolute");
    });
  },
);
