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
import { mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

const LOG = { _timestamp: 1680246906650420, message: "GET /sku" };

vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push: vi.fn(), resolve: vi.fn() }),
}));

vi.mock("@/composables/useCorrelatedLogs", async () => {
  const { ref } = await import("vue");
  return {
    useCorrelatedLogs: () => ({
      loading: ref(false),
      error: ref(null),
      searchResults: ref([LOG]),
      pagedResults: ref([LOG]),
      totalHits: ref(1),
      took: ref(5),
      currentFilters: ref({}),
      currentPage: ref(1),
      currentTimeRange: ref({ startTime: 0, endTime: 0 }),
      primaryStream: undefined,
      logStreamsCount: ref(1),
      hasResults: ref(true),
      isLoading: ref(false),
      hasError: ref(false),
      isEmpty: ref(false),
      fetchCorrelatedLogs: vi.fn(),
      updateFilter: vi.fn(),
      updateFilters: vi.fn(),
      refresh: vi.fn(),
      isMatchedDimension: () => false,
      isAdditionalDimension: () => false,
    }),
  };
});

vi.mock("@/composables/useServiceCorrelation", () => ({
  useServiceCorrelation: () => ({ loadKeyFields: vi.fn().mockResolvedValue({}) }),
}));

// Starts collapsed; the button renders the `expansion` slot for the first row, as OTable does.
vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: ["data"],
    data: () => ({ expanded: false }),
    template: `<div>
      <button data-test="expand" @click="expanded = true" />
      <slot v-if="expanded" name="expansion" :row="data[0]" />
    </div>`,
  },
}));

describe("CorrelatedLogsTable row preview chunk", () => {
  let wrapper: VueWrapper | undefined;
  let CorrelatedLogsTable: typeof import("./CorrelatedLogsTable.vue").default;

  const mountTable = () => {
    wrapper = mount(CorrelatedLogsTable, {
      props: {
        serviceName: "api",
        matchedDimensions: { service: "api" },
        additionalDimensions: {},
        logStreams: [{ stream_name: "app", stream_type: "logs", filters: {} }],
        sourceStream: "logs",
        sourceType: "logs",
        timeRange: { startTime: 0, endTime: 1 },
      } as never,
      global: { plugins: [i18n, store], stubs: { DimensionFiltersBar: true, CellActions: true } },
    });
  };

  // A fresh table per test imports the preview again, so each test sets its own outcome.
  beforeEach(async () => {
    vi.resetModules();
    ({ default: CorrelatedLogsTable } = await import("./CorrelatedLogsTable.vue"));
    store.state.zoConfig = { timestamp_column: "_timestamp" };
  }, 60_000);

  afterEach(() => {
    wrapper?.unmount();
    vi.doUnmock("@/plugins/logs/JsonPreview.vue");
  });

  it("starts loading while every row is closed, then shows the opened row", async () => {
    const loaded = vi.fn();
    vi.doMock("@/plugins/logs/JsonPreview.vue", () => {
      loaded();
      return {
        default: { props: ["value"], template: `<p data-test="preview">{{ value.message }}</p>` },
      };
    });
    mountTable();
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledTimes(1));
    expect(wrapper!.find('[data-test="preview"]').exists()).toBe(false);
    await wrapper!.find('[data-test="expand"]').trigger("click");
    await vi.waitFor(() => expect(wrapper!.find('[data-test="preview"]').text()).toBe(LOG.message));
    expect(loaded).toHaveBeenCalledTimes(1);
  });

  it("shows a reload message when the chunk fails to load", async () => {
    vi.doMock("@/plugins/logs/JsonPreview.vue", () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    mountTable();
    await wrapper!.find('[data-test="expand"]').trigger("click");
    await vi.waitFor(() =>
      expect(wrapper!.find('[role="alert"]').text()).toContain(
        i18n.global.t("emptyState.loadError.reloadPage"),
      ),
    );
  });
});
