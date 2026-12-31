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

// @vitest-environment jsdom
//
// Render tests for MonitorRuns.vue — the runs dashboard for a single monitor.
// All child components are stubbed — we test only the top-level shell.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";

const $t = (key: string) => key;

const { mockFetchAll, mockFetchSteps, mockRun, mockSyntheticsServiceGetLocations, results } =
  vi.hoisted(() => ({
    // The refs of the last mounted component, so a test can move them.
    results: { refs: null as any },
    mockFetchAll: vi.fn().mockResolvedValue(undefined),
    mockFetchSteps: vi.fn().mockResolvedValue(undefined),
    mockRun: vi.fn().mockResolvedValue({}),
    mockSyntheticsServiceGetLocations: vi.fn().mockResolvedValue({ data: { locations: [] } }),
  }));

// ── Mock useSyntheticResults composable with full shape ─────────────────
vi.mock("@/composables/useSyntheticResults", () => {
  const { ref } = require("vue");
  return {
    default: () =>
      (results.refs = {
        kpi: ref({
          uptimePct: 99.65,
          p95Ms: 2940,
          passedRuns: 285,
          warningRuns: 2,
          failedRuns: 1,
          errorRuns: 0,
          totalRuns: 288,
          retriedRuns: 2,
          lastRunStatus: "passed",
          lastRunAt: Date.now() - 120_000,
        }),
        bucketsByEnv: ref(new Map()),
        buckets: ref([
          {
            tsMs: 1_700_000_000_000,
            avgMs: 1500,
            p95Ms: 2000,
            uptimePct: 100,
            warningRuns: 0,
            failedRuns: 0,
            errorRuns: 0,
          },
          {
            tsMs: 1_700_003_600_000,
            avgMs: 1600,
            p95Ms: 2100,
            uptimePct: 99,
            warningRuns: 0,
            failedRuns: 1,
            errorRuns: 0,
          },
        ]),
        runs: ref([
          {
            runId: "run-001",
            executionId: "exec-001",
            timestamp: 1_700_000_000_000_000,
            scheduledTs: 1_700_000_000_000,
            status: "passed",
            durationMs: 1240,
            location: "us-east-1",
            device: "laptop_large",
            browserEngine: "chromium",
            triggerType: "schedule",
            error: "",
          },
          {
            runId: "run-002",
            executionId: "exec-002",
            timestamp: 1_700_000_036_000_000,
            scheduledTs: 1_700_003_600_000,
            status: "failed",
            durationMs: 29340,
            location: "eu-west-1",
            device: "laptop_large",
            browserEngine: "chromium",
            triggerType: "schedule",
            error: "TimeoutError: page.waitForSelector timed out after 30000ms",
          },
        ]),
        runDetail: ref(null),
        protocolRunDetail: ref(null),
        loading: ref(false),
        error: ref(null),
        hasLoadedOnce: ref(true),

        // Per-query loading signals
        kpiLoading: ref(false),
        histogramLoading: ref(false),
        runsLoading: ref(false),
        kpiHasLoadedOnce: ref(true),
        histogramHasLoadedOnce: ref(true),
        runsHasLoadedOnce: ref(true),
        kpiError: ref(null),
        histogramError: ref(null),
        runsError: ref(null),
        streamMissing: ref(false),
        effectiveP95Ms: ref(2940),

        // Steps composable data
        stepsLoading: ref(false),
        stepsHasLoadedOnce: ref(true),
        stepsError: ref(null),
        stepStats: ref({
          stepFailures: [],
          stepDurations: [],
          stepGroups: [],
          flakySteps: [],
          failureInstances: [],
          trendBuckets: [],
        }),

        fetchAll: mockFetchAll,
        fetchSteps: mockFetchSteps,
        cancelAll: vi.fn(),
      }),
  };
});

vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({ t: $t })),
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
import analytics from "@/services/product_analytics";

vi.mock("@/services/synthetics", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      run: mockRun,
      getLocations: mockSyntheticsServiceGetLocations,
    },
  });
});

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: vi.fn(() => vi.fn()),
}));

vi.mock("@/composables/synthetics/syntheticResultsSchema", () => {
  const deviceIconName = vi.fn((v: string) => {
    const map: Record<string, string> = {
      Desktop: "computer",
      Tablet: "tablet",
      Mobile: "phone_iphone",
    };
    return map[v] || "devices";
  });
  const deviceLabelKey = vi.fn((v: string) => {
    const map: Record<string, string> = {
      desktop: "synthetics.browserDevices.desktop",
      tablet: "synthetics.browserDevices.tablet",
      mobile: "synthetics.browserDevices.mobile",
    };
    return map[v];
  });
  return {
    deviceIconName,
    deviceLabelKey,
  };
});

// Partial: the overlaid synthetics service loads `@/stores`, which needs the real
// `createStore` — a wholesale vuex mock leaves it undefined at import time.
vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => ({
    state: {
      selectedOrganization: { identifier: "test-org" },
    },
  }),
}));

vi.mock("vue-router", () => ({
  useRoute: () => ({
    query: {},
  }),
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
  }),
}));

import MonitorRuns from "./MonitorRuns.vue";
import { resetListViewState, useListViewState } from "@/composables/useListViewState";

// ── Stubs for every child component ─────────────────────────────────────
const baseStubs = {
  OTabs: {
    name: "OTabs",
    template: '<div data-test="monitor-runs-tabs"><slot /></div>',
    props: ["modelValue", "class"],
  },
  OTab: {
    template: "<button :data-test=\"$attrs['data-test']\"><slot /></button>",
    props: ["name"],
    inheritAttrs: true,
  },
  OTabPanels: {
    template: "<div><slot /></div>",
    props: ["modelValue", "grow", "scroll", "class"],
  },
  OTabPanel: {
    template:
      "<div v-if=\"$attrs['data-test'] === 'monitor-runs-tabpanel-overview' || true\"><slot /></div>",
    props: ["name"],
    inheritAttrs: true,
  },
  OCard: {
    template: "<div><slot /></div>",
    props: ["class", "key"],
  },
  OCardSection: {
    template: "<div><slot /></div>",
    props: [],
  },
  OSeparator: {
    template: "<hr />",
    props: ["orientation", "class"],
  },
  OIcon: {
    template: "<span />",
    props: ["name", "size", "class"],
  },
  OTimeCell: {
    template: "<span />",
    props: ["value", "unit", "mode", "emptyLabel"],
  },
  OTooltip: {
    template: "<span><slot /></span>",
    props: ["content", "class"],
  },
  OBadge: {
    template: "<span :data-test=\"$attrs['data-test']\"><slot /></span>",
    props: ["variant", "size", "dot", "class"],
    inheritAttrs: true,
  },
  OEmptyState: {
    template: '<div :data-test="$attrs[\'data-test\']"><slot name="actions" /></div>',
    props: ["size", "illustration", "title", "description", "preset"],
    inheritAttrs: true,
  },
  EmptyStateActionCard: {
    template: "<div :data-test=\"$attrs['data-test']\"><slot /></div>",
    props: ["icon", "label", "sublabel"],
    inheritAttrs: true,
  },
  OTable: {
    name: "OTable",
    template:
      '<div data-test="monitor-runs-runs-table"><slot v-if="!data.length" name="empty" /></div>',
    props: [
      "columns",
      "data",
      "loading",
      "pagination",
      "pageSize",
      "pageSizeOptions",
      "currentPage",
      "sorting",
      "sortBy",
      "sortOrder",
      "rowKey",
      "showGlobalFilter",
      "enableColumnResize",
      "enableColumnReorder",
    ],
  },
  OToggleGroup: {
    template: "<div><slot /></div>",
    props: ["modelValue", "variant"],
  },
  OToggleGroupItem: {
    template: '<button><slot name="icon-left" /><slot /></button>',
    props: ["value", "size"],
  },
  OSelect: {
    template: "<select :data-test=\"$attrs['data-test']\" />",
    props: ["modelValue", "options", "iconKey", "size", "class"],
    inheritAttrs: true,
  },
  OInput: {
    template: "<input :data-test=\"$attrs['data-test']\" />",
    props: ["modelValue", "size", "placeholder", "class"],
    inheritAttrs: true,
  },
  OButton: {
    template: "<button :data-test=\"$attrs['data-test']\"><slot /></button>",
    props: ["variant", "size", "class", "loading"],
    inheritAttrs: true,
  },
  MonitorStatusTimeline: {
    name: "MonitorStatusTimeline",
    template: '<div data-test="monitor-status-timeline" />',
    props: [
      "segments",
      "failCount",
      "passCount",
      "mixedCount",
      "startLabel",
      "endLabel",
      "isBrowser",
    ],
  },
  ChartRenderer: {
    template: '<div data-test="chart-renderer" />',
    props: ["data", "height"],
  },
  SkeletonBox: {
    template: "<div />",
    props: ["width", "height", "rounded", "customRadius"],
  },
  QueryErrorState: {
    template: '<div data-test="query-error-state">{{ errorMsg }}<slot name="actions" /></div>',
    props: ["errorMsg", "title", "size"],
  },
  Teleport: {
    template: "<div><slot /></div>",
  },
};

// We need to add a computed stub for the `data-test` on OTabPanel
// The above stub shows all panels — we can use a keyed approach.
// But the simplest way is to just show all content.

function mountRuns(
  props: {
    monitorId: string;
    monitorName: string;
    monitorStatus?: string;
    checkType?: string;
    environments?: string[];
    environmentScope?: string;
    lastTriggeredAt?: number;
  } = {
    monitorId: "mon-1",
    monitorName: "Test Monitor",
  },
) {
  return mount(MonitorRuns, {
    props,
    global: {
      stubs: baseStubs,
    },
  });
}

describe("MonitorRuns", () => {
  let wrapper: VueWrapper;

  beforeEach(() => {
    vi.clearAllMocks();
    resetListViewState();
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  describe("list view state", () => {
    const runsTable = (w: VueWrapper) =>
      w.findAllComponents({ name: "OTable" }).find((t) => t.props("pagination") === "client")!;

    it("restores page, page size and sort saved for this monitor", () => {
      Object.assign(useListViewState("synthetic-runs:mon-1", {}), {
        currentPage: 3,
        pageSize: 20,
        sortBy: "duration",
        sortOrder: "asc",
      });
      wrapper = mountRuns();
      const table = runsTable(wrapper);
      expect(table.props("currentPage")).toBe(3);
      expect(table.props("pageSize")).toBe(20);
      expect(table.props("sortBy")).toBe("duration");
      expect(table.props("sortOrder")).toBe("asc");
    });

    it("does not apply another monitor's saved view", () => {
      Object.assign(useListViewState("synthetic-runs:mon-2", {}), { currentPage: 5 });
      wrapper = mountRuns();
      expect(runsTable(wrapper).props("currentPage")).toBe(1);
    });

    it("saves table changes back to the view state", async () => {
      wrapper = mountRuns();
      const table = runsTable(wrapper);
      table.vm.$emit("update:currentPage", 2);
      table.vm.$emit("update:sortBy", "status");
      table.vm.$emit("update:sortOrder", "asc");
      await flushPromises();
      const saved = useListViewState("synthetic-runs:mon-1", {}) as Record<string, unknown>;
      expect(saved.currentPage).toBe(2);
      expect(saved.sortBy).toBe("status");
      expect(saved.sortOrder).toBe("asc");
    });
  });

  describe("failed, missing and empty results", () => {
    const find = (name: string) => wrapper.find(`[data-test="${name}"]`);
    const mountAt = async (lastTriggeredAt: number, state: Record<string, unknown>) => {
      wrapper = mountRuns({ monitorId: "mon-1", monitorName: "Test Monitor", lastTriggeredAt });
      const { kpi } = results.refs;
      kpi.value = { ...kpi.value, totalRuns: 0, lastRunAt: null };
      for (const [name, value] of Object.entries(state)) results.refs[name].value = value;
      await flushPromises();
    };
    const allFailed = { kpiError: "boom", histogramError: "boom", runsError: "boom", runs: [] };

    it("shows a full-page error with Retry when nothing could load", async () => {
      await mountAt(5, allFailed);
      expect(find("monitor-runs-page-empty").exists()).toBe(false);
      expect(find("monitor-runs-tabs").exists()).toBe(false);
      expect(find("query-error-state").text()).toContain("boom");

      await find("monitor-runs-page-error-retry").trigger("click");
      expect(wrapper.emitted("refresh")).toHaveLength(1);
    });

    it("keeps the tabs and shows an inline error with Retry when only the KPI failed", async () => {
      await mountAt(5, { kpiError: "boom" });
      expect(find("monitor-runs-page-empty").exists()).toBe(false);
      expect(find("query-error-state").exists()).toBe(false);
      expect(find("monitor-runs-tabs").exists()).toBe(true);
      expect(find("monitor-runs-kpi-error").text()).toContain("boom");

      await find("monitor-runs-kpi-retry-btn").trigger("click");
      expect(wrapper.emitted("refresh")).toHaveLength(1);
    });

    it("keeps the counts beside the error when the histogram loaded", async () => {
      await mountAt(5, { kpiError: "boom" });
      expect(find("monitor-runs-kpi-failed-runs").exists()).toBe(false);
      results.refs.kpi.value = { ...results.refs.kpi.value, totalRuns: 288, failedRuns: 4 };
      await flushPromises();
      expect(find("monitor-runs-kpi-error").exists()).toBe(true);
      expect(find("monitor-runs-kpi-failed-runs").text()).toContain("4");
    });

    it("leaves the runs table without an empty message until the KPI answers", async () => {
      await mountAt(0, { runs: [], kpiLoading: true });
      expect(find("monitor-runs-runs-table").exists()).toBe(true);
      expect(find("monitor-runs-empty").exists()).toBe(false);
    });

    it("blames the filter, not the time range, when a filter hides every loaded run", async () => {
      await mountAt(5, { kpiError: "boom" });
      (wrapper.vm as any).locationFilter = "nowhere";
      await flushPromises();
      const empty = wrapper.findComponent('[data-test="monitor-runs-empty"]') as any;
      expect(empty.props("title")).toBe("emptyState.filtered.title");
      expect(find("monitor-runs-empty-clear-filters").exists()).toBe(true);
    });

    it("shows neither the error nor the empty page while a retry loads", async () => {
      await mountAt(5, {
        kpiLoading: true,
        histogramLoading: true,
        runsLoading: true,
      });
      expect(find("monitor-runs-page-empty").exists()).toBe(false);
      expect(find("query-error-state").exists()).toBe(false);
      expect(find("monitor-runs-tabs").exists()).toBe(true);
    });

    it.each([0, 5])("says no results yet for a missing stream (triggered at %i)", async (at) => {
      await mountAt(at, { streamMissing: true });
      const empty = wrapper.findComponent('[data-test="monitor-runs-page-empty"]') as any;
      expect(empty.props("title")).toBe("synthetics.results.noResultsYet");
      expect(empty.props("description")).toBe("synthetics.results.noResultsYetDesc");
      expect(find("monitor-runs-empty-jump-latest").exists()).toBe(false);
      expect(find("monitor-runs-empty-trigger-run").exists()).toBe(true);
    });

    it.each([
      [0, "synthetics.results.noRunsYet"],
      [5, "synthetics.results.noRunsInWindow"],
    ])("keeps the empty page for a loaded window (triggered at %i)", async (at, title) => {
      await mountAt(at, {});
      const empty = wrapper.findComponent('[data-test="monitor-runs-page-empty"]') as any;
      expect(empty.props("title")).toBe(title);
    });

    it("does not call the runs table empty when its query failed", async () => {
      wrapper = mountRuns();
      results.refs.runsError.value = "boom";
      results.refs.runs.value = [];
      await flushPromises();
      expect(find("monitor-runs-empty").exists()).toBe(false);
      expect(find("query-error-state").text()).toContain("boom");
      await find("monitor-runs-table-retry-btn").trigger("click");
      expect(wrapper.emitted("refresh")).toHaveLength(1);
    });
  });

  describe("initial render", () => {
    it("should render the runs dashboard shell", () => {
      wrapper = mountRuns();
      expect(wrapper.exists()).toBe(true);
      expect(wrapper.find('[data-test="synthetics-monitor-runs"]').exists()).toBe(true);
    });

    it("should render the tab switcher with Overview and Steps tabs", () => {
      wrapper = mountRuns();
      expect(wrapper.find('[data-test="monitor-runs-tab-overview"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="monitor-runs-tab-steps"]').exists()).toBe(true);
    });

    it("should render filter controls for browser, device, and location", () => {
      wrapper = mountRuns();
      expect(wrapper.find('[data-test="monitor-runs-filter-browser"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="monitor-runs-filter-device"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="monitor-runs-filter-location"]').exists()).toBe(true);
    });

    it("should render the runs table", () => {
      wrapper = mountRuns();
      expect(wrapper.find('[data-test="monitor-runs-runs-table"]').exists()).toBe(true);
    });
  });

  describe("environment awareness", () => {
    it("should render the env breakdown card only from two environments up", () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        environments: ["cloud", "ap1"],
      });
      expect(wrapper.find('[data-test="monitor-runs-env-breakdown"]').exists()).toBe(true);
      wrapper.unmount();
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        environments: ["ap1"],
      });
      expect(wrapper.find('[data-test="monitor-runs-env-breakdown"]').exists()).toBe(false);
    });

    it("should add the environment column only for a multi-env check", () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        environments: ["cloud", "ap1"],
      });
      const withEnv = (wrapper.vm as any).runColumns.map((c: { id: string }) => c.id);
      expect(withEnv).toContain("environment");
      expect(withEnv[1]).toBe("environment");
      wrapper.unmount();
      wrapper = mountRuns();
      const without = (wrapper.vm as any).runColumns.map((c: { id: string }) => c.id);
      expect(without).not.toContain("environment");
    });

    it("should thread the scope into every query the page issues", async () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        environments: ["cloud", "ap1"],
        environmentScope: "ap1",
      });
      await flushPromises();
      const vm = wrapper.vm as any;
      await vm.refresh(1_700_000_000_000_000, 1_700_003_600_000_000);
      await flushPromises();
      expect(mockFetchAll).toHaveBeenCalledWith(
        "mon-1",
        1_700_000_000_000_000,
        1_700_003_600_000_000,
        "ap1",
        // Scoped: the split is meaningless with one env selected.
        false,
      );
      await wrapper.findComponent({ name: "OTabs" }).vm.$emit("update:modelValue", "steps");
      await flushPromises();
      expect(mockFetchSteps).toHaveBeenCalledWith(
        "mon-1",
        1_700_000_000_000_000,
        1_700_003_600_000_000,
        "ap1",
      );
    });
  });

  describe("synthetic_test_run_triggered analytics", () => {
    it("tracks a run once it is accepted", async () => {
      wrapper = mountRuns();
      await flushPromises();

      await (wrapper.vm as any).triggerRun();

      expect(analytics.track).toHaveBeenCalledWith("synthetic_test_run_triggered", { count: 1 });
    });

    it("does not track a rejected run", async () => {
      mockRun.mockRejectedValueOnce(new Error("boom"));
      wrapper = mountRuns();
      await flushPromises();

      await (wrapper.vm as any).triggerRun();

      expect(mockRun).toHaveBeenCalled();
      expect(analytics.track).not.toHaveBeenCalled();
    });
  });

  describe("exposed refresh method", () => {
    it("should call fetchAll when refresh is invoked", async () => {
      wrapper = mountRuns();
      await flushPromises();

      const vm = wrapper.vm as any;
      await vm.refresh(1_700_000_000_000_000, 1_700_003_600_000_000);
      await flushPromises();

      expect(mockFetchAll).toHaveBeenCalledWith(
        "mon-1",
        1_700_000_000_000_000,
        1_700_003_600_000_000,
        // No environment scope, and no split — a single-env page has one series.
        undefined,
        false,
      );
    });

    it("should not call fetchAll when startTime or endTime is missing", async () => {
      wrapper = mountRuns();
      await flushPromises();

      const vm = wrapper.vm as any;
      await vm.refresh(undefined, undefined);
      await flushPromises();

      expect(mockFetchAll).not.toHaveBeenCalled();
    });
  });

  // The step aggregation is the most expensive request this page can issue and
  // the Steps tab is the least-visited one, so it is not part of the Overview
  // load. Exactly two things may trigger it: opening the tab, and a new time
  // window while the tab is open.
  describe("steps query is lazy", () => {
    /** Switch tabs the way OTabs does — through its v-model. */
    async function switchTab(w: VueWrapper, tab: string) {
      await w.findComponent({ name: "OTabs" }).vm.$emit("update:modelValue", tab);
      await flushPromises();
    }

    it("should not query steps while the Overview tab is the open one", async () => {
      wrapper = mountRuns();
      await flushPromises();

      const vm = wrapper.vm as any;
      await vm.refresh(1_700_000_000_000_000, 1_700_003_600_000_000);
      await flushPromises();

      expect(mockFetchAll).toHaveBeenCalledTimes(1);
      expect(mockFetchSteps).not.toHaveBeenCalled();
    });

    it("should query steps when the user moves to the Steps tab", async () => {
      wrapper = mountRuns();
      await flushPromises();

      const vm = wrapper.vm as any;
      await vm.refresh(1_700_000_000_000_000, 1_700_003_600_000_000);
      await flushPromises();
      await switchTab(wrapper, "steps");

      expect(mockFetchSteps).toHaveBeenCalledWith(
        "mon-1",
        1_700_000_000_000_000,
        1_700_003_600_000_000,
        undefined,
      );
    });

    it("should not re-query steps when the tab is left and re-opened in the same window", async () => {
      wrapper = mountRuns();
      await flushPromises();

      const vm = wrapper.vm as any;
      await vm.refresh(1_700_000_000_000_000, 1_700_003_600_000_000);
      await flushPromises();

      await switchTab(wrapper, "steps");
      await switchTab(wrapper, "overview");
      await switchTab(wrapper, "steps");

      expect(mockFetchSteps).toHaveBeenCalledTimes(1);
    });

    it("should re-query steps immediately when the window changes while the tab is open", async () => {
      wrapper = mountRuns();
      await flushPromises();

      const vm = wrapper.vm as any;
      await vm.refresh(1_700_000_000_000_000, 1_700_003_600_000_000);
      await flushPromises();
      await switchTab(wrapper, "steps");
      expect(mockFetchSteps).toHaveBeenCalledTimes(1);

      await vm.refresh(1_700_010_000_000_000, 1_700_013_600_000_000);
      await flushPromises();

      expect(mockFetchSteps).toHaveBeenCalledTimes(2);
      expect(mockFetchSteps).toHaveBeenLastCalledWith(
        "mon-1",
        1_700_010_000_000_000,
        1_700_013_600_000_000,
        undefined,
      );
    });

    it("should defer the re-query to the next visit when the window changes with the tab closed", async () => {
      wrapper = mountRuns();
      await flushPromises();

      const vm = wrapper.vm as any;
      await vm.refresh(1_700_000_000_000_000, 1_700_003_600_000_000);
      await flushPromises();
      await switchTab(wrapper, "steps");
      await switchTab(wrapper, "overview");

      // New window, Steps tab closed — nothing fires yet.
      await vm.refresh(1_700_010_000_000_000, 1_700_013_600_000_000);
      await flushPromises();
      expect(mockFetchSteps).toHaveBeenCalledTimes(1);

      // …and the stale aggregation is replaced on the next visit, not reused.
      await switchTab(wrapper, "steps");
      expect(mockFetchSteps).toHaveBeenCalledTimes(2);
      expect(mockFetchSteps).toHaveBeenLastCalledWith(
        "mon-1",
        1_700_010_000_000_000,
        1_700_013_600_000_000,
        undefined,
      );
    });
  });

  describe("KPI tiles", () => {
    it("should render seven tiles including Error Runs, and neither Degraded nor Unstable Slices", () => {
      wrapper = mountRuns();

      expect(wrapper.findAll('[data-test^="monitor-runs-kpi-"]')).toHaveLength(7);
      expect(wrapper.find('[data-test="monitor-runs-kpi-error-runs"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="monitor-runs-kpi-degraded-runs"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="monitor-runs-kpi-unstable-partitions"]').exists()).toBe(
        false,
      );
      expect(wrapper.text()).not.toContain("synthetics.runs.degradedRuns");
      expect(wrapper.text()).not.toContain("synthetics.runs.unstableSlices");
    });
  });

  describe("emits", () => {
    it("should emit edit event", () => {
      wrapper = mountRuns();
      wrapper.vm.$emit("edit");
      expect(wrapper.emitted("edit")).toBeTruthy();
    });

    it("should emit refresh event", () => {
      wrapper = mountRuns();
      wrapper.vm.$emit("refresh");
      expect(wrapper.emitted("refresh")).toBeTruthy();
    });
  });

  describe("breakdown cards visibility", () => {
    it("should render device breakdown card when checkType is browser", () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "browser",
      });
      expect(wrapper.text()).toContain("synthetics.runs.passRateByDevice");
    });

    it("should not render device breakdown card when checkType is not browser", () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "http",
      });
      expect(wrapper.text()).not.toContain("synthetics.runs.passRateByDevice");
    });

    it("should render protocol duration by location card when checkType is not browser", () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "http",
      });
      expect(wrapper.text()).toContain("synthetics.runs.durationByLocation");
    });

    it("should not render protocol duration by location card when checkType is browser", () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "browser",
      });
      expect(wrapper.text()).not.toContain("synthetics.runs.durationByLocation");
    });

    it("should render browser and device filters when checkType is browser", () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "browser",
      });
      expect(wrapper.find('[data-test="monitor-runs-filter-browser"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="monitor-runs-filter-device"]').exists()).toBe(true);
    });

    it("should not render browser and device filters when checkType is not browser", () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "http",
      });
      expect(wrapper.find('[data-test="monitor-runs-filter-browser"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="monitor-runs-filter-device"]').exists()).toBe(false);
    });
  });

  describe("steps tab visibility", () => {
    it("should render steps tab when checkType is browser", () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "browser",
      });
      expect(wrapper.find('[data-test="monitor-runs-tab-steps"]').exists()).toBe(true);
    });

    it("should not render steps tab when checkType is not browser", () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "http",
      });
      expect(wrapper.find('[data-test="monitor-runs-tab-steps"]').exists()).toBe(false);
    });
  });

  describe("runs table sorting", () => {
    // The runs table is the only OTable mounted with client pagination — the
    // steps table below it uses pagination="none".
    function runsTable(w: VueWrapper) {
      const table = w
        .findAllComponents({ name: "OTable" })
        .find((t) => t.props("pagination") === "client");
      expect(table).toBeTruthy();
      return table!;
    }

    it("should open sorted by last run, newest first", async () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "browser",
      });
      await flushPromises();

      const table = runsTable(wrapper);
      expect(table.props("sorting")).toBe("client");
      expect(table.props("sortBy")).toBe("last_run_at");
      expect(table.props("sortOrder")).toBe("desc");
    });

    it("should mark every runs column sortable", async () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "browser",
      });
      await flushPromises();

      const columns = runsTable(wrapper).props("columns") as any[];
      expect(columns.map((c) => c.id)).toEqual([
        "status",
        "last_run_at",
        "duration",
        "location",
        "browser",
        "device",
        "trigger_type",
        "scheduled_at",
      ]);
      for (const col of columns) {
        expect(col.sortable, `column "${col.id}" should be sortable`).toBe(true);
      }
    });

    it("should sort on raw values rather than the formatted ones the cells render", async () => {
      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "browser",
      });
      await flushPromises();

      const columns = runsTable(wrapper).props("columns") as any[];
      const accessorFor = (id: string) => columns.find((c) => c.id === id)?.accessorKey;

      // Sorting "duration" on the fmtDur() string would order 900ms after 1.2s;
      // sorting "status" on the translated label would depend on the locale.
      expect(accessorFor("duration")).toBe("durationMs");
      expect(accessorFor("status")).toBe("statusRank");
      expect(accessorFor("location")).toBe("locationName");
      expect(accessorFor("device")).toBe("deviceName");
    });

    it("should expose the raw sort fields on every row", async () => {
      mockSyntheticsServiceGetLocations.mockResolvedValue({
        data: {
          locations: [
            { id: "us-east-1", label: "US East", region: "N. Virginia" },
            { id: "eu-west-1", label: "EU West", region: "Ireland" },
          ],
        },
      });

      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "browser",
      });
      await flushPromises();

      const rows = runsTable(wrapper).props("data") as any[];
      expect(rows).toHaveLength(2);

      // run-001 passed in 1240ms, run-002 failed in 29340ms.
      expect(rows[0].durationMs).toBe(1240);
      expect(rows[1].durationMs).toBe(29340);
      // Failures rank ahead of passes so an ascending sort surfaces them first.
      expect(rows[0].statusRank).toBeGreaterThan(rows[1].statusRank);

      expect(rows[0].locationName).toBe("US East (N. Virginia)");
      expect(rows[1].locationName).toBe("EU West (Ireland)");
    });
  });

  describe("location label resolution", () => {
    it("should resolve location labels in locationDurationBreakdown when locations are loaded", async () => {
      mockSyntheticsServiceGetLocations.mockResolvedValue({
        data: {
          locations: [
            { id: "us-east-1", label: "US East", region: "N. Virginia" },
            { id: "eu-west-1", label: "EU West", region: "Ireland" },
            { id: "ap-south-1", label: "AP South", region: "Mumbai" },
          ],
        },
      });

      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "http",
      });
      await flushPromises();

      // locationDisplayLabel produces "Name (region)" — check that the DOM
      // contains resolved labels rather than raw IDs like "us-east-1"
      // Mock data has runs only from us-east-1 and eu-west-1
      const text = wrapper.text();
      expect(text).toContain("US East (N. Virginia)");
      expect(text).toContain("EU West (Ireland)");
    });

    it("should resolve location labels in pass rate by location breakdown", async () => {
      mockSyntheticsServiceGetLocations.mockResolvedValue({
        data: {
          locations: [
            { id: "us-east-1", label: "US East", region: "N. Virginia" },
            { id: "eu-west-1", label: "EU West", region: "Ireland" },
          ],
        },
      });

      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "browser",
      });
      await flushPromises();

      const text = wrapper.text();
      expect(text).toContain("US East (N. Virginia)");
      expect(text).toContain("EU West (Ireland)");
    });

    it("should resolve location labels in timeline segments when locations are loaded", async () => {
      mockSyntheticsServiceGetLocations.mockResolvedValue({
        data: {
          locations: [
            { id: "us-east-1", label: "US East", region: "N. Virginia" },
            { id: "eu-west-1", label: "EU West", region: "Ireland" },
          ],
        },
      });

      wrapper = mountRuns({
        monitorId: "mon-1",
        monitorName: "Test Monitor",
        checkType: "browser",
      });
      await flushPromises();

      const timeline = wrapper.findComponent({ name: "MonitorStatusTimeline" });
      expect(timeline.exists()).toBe(true);

      const segments = timeline.props("segments") as any[];
      expect(segments.length).toBeGreaterThan(0);

      // Collect all execution locations from timeline segments
      const allLocations = new Set<string>();
      for (const seg of segments) {
        for (const exec of seg.executions) {
          allLocations.add(exec.location as string);
        }
      }

      // Should contain only resolved display labels, not raw IDs
      expect(allLocations.has("US East (N. Virginia)")).toBe(true);
      expect(allLocations.has("EU West (Ireland)")).toBe(true);

      // Should NOT contain raw IDs (locationLabel resolves them)
      expect(allLocations.has("us-east-1")).toBe(false);
      expect(allLocations.has("eu-west-1")).toBe(false);
    });
  });
});
