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

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import { VueQueryPlugin } from "@tanstack/vue-query";
import { nextTick, reactive } from "vue";
import store from "@/test/unit/helpers/store";
import config from "@/aws-exports";

// Stable spy references — must be declared before vi.mock() factories reference them.
// vi.mock is hoisted so these plain vi.fn() declarations are fine here.
// BUT when vi.mock references them, they must be in hoisted scope too.
const {
  notifyMock,
  toastMock,
  routerPushMock,
  routerReplaceMock,
  deploysQueryMock,
  routeQuery,
  panelVersions,
  panelDeploys,
} = vi.hoisted(() => ({
  notifyMock: vi.fn(),
  toastMock: vi.fn(),
  routerPushMock: vi.fn(),
  routerReplaceMock: vi.fn(),
  deploysQueryMock: vi.fn(),
  routeQuery: {} as Record<string, string>,
  panelVersions: [] as unknown[],
  panelDeploys: [] as unknown[],
}));

// vi.mock calls are hoisted — must come before component import
vi.mock("@/services/service_versions.queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/service_versions.queries")>();
  return {
    ...actual,
    deploysQuery: (...args: Parameters<typeof actual.deploysQuery>) => {
      deploysQueryMock(...args);
      return { ...actual.deploysQuery(...args), queryFn: async () => ({ deploys: panelDeploys }) };
    },
    versionsQuery: (...args: Parameters<typeof actual.versionsQuery>) => ({
      ...actual.versionsQuery(...args),
      queryFn: async () => ({ versions: panelVersions, total: panelVersions.length }),
    }),
  };
});
// Identity colours let marker tests read which badge colour each chart picked.
vi.mock("@/utils/chartTheme", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/chartTheme")>()),
  chartColor: (token: string) => token,
}));
vi.mock("@/plugins/correlation/correlationStream", () => ({
  streamTraceRows: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/services/service_streams", () => ({
  default: {
    getServicesList: vi.fn().mockResolvedValue({ data: [] }),
    getIdentityConfig: vi.fn().mockResolvedValue({ data: { sets: [], tracked_alias_ids: [] } }),
  },
  correlate: vi.fn().mockResolvedValue({
    data: {
      service_name: "frontend",
      matched_dimensions: {},
      additional_dimensions: {},
      related_streams: { logs: [], metrics: [], traces: [], profiles: [] },
    },
  }),
  getSemanticGroups: vi.fn().mockResolvedValue({ data: [] }),
  getDimensionAnalytics: vi.fn().mockResolvedValue({ data: { available_groups: [] } }),
  buildChipDimensionsFromFilters: vi.fn().mockReturnValue({}),
  chipDimensionGroups: vi.fn().mockReturnValue({}),
}));

// resolveStreamSchema calls useStreams(t).getStream() to fetch and cache the
// stream schema. Mock it so those calls complete instantly instead of making
// real HTTP requests that hang in tests.
const { getStreamMock } = vi.hoisted(() => ({
  getStreamMock: vi.fn().mockResolvedValue({ schema: [] }),
}));

vi.mock("@/composables/useStreams", () => ({
  default: vi.fn(() => ({
    getStream: getStreamMock,
    getStreams: vi.fn().mockResolvedValue([]),
  })),
}));

vi.mock("@/utils/dashboard/convertDashboardSchemaVersion", () => ({
  convertDashboardSchemaVersion: vi.fn((d: any) => d),
}));

vi.mock("vue-i18n", async () => {
  // Resolve keys against the real English locale so migrated t("...") calls
  // render the actual translated text (badges, caller column, "No operations
  // found", etc.), instead of the raw key paths the old identity mock returned.
  const enLocaleFull = (await import("@/locales/languages/en-US.json")).default;
  // A few tests assert on the raw i18n key (locale-independent), matching the
  // original identity-mock behavior. Keep those keys mapping to themselves so
  // those assertions still hold.
  const identityKeys = new Set<string>(["traces.noLogsAvailableForService"]);
  const resolve = (key: string): string => {
    if (identityKeys.has(key)) return key;
    const val = key
      .split(".")
      .reduce<any>((acc, part) => (acc == null ? undefined : acc[part]), enLocaleFull);
    return typeof val === "string" ? val : key;
  };
  return {
    useI18n: vi.fn(() => ({
      t: (key: string, params?: Record<string, unknown>, plural?: number) => {
        let text = resolve(key);
        if (typeof plural === "number" && text.includes(" | ")) {
          const forms = text.split(" | ");
          text =
            forms[Math.min(forms.length === 2 ? Number(plural !== 1) : plural, forms.length - 1)];
        }
        if (!params || typeof params !== "object") return text;
        return text.replace(/\{(\w+)\}/g, (match, name) =>
          name in params ? String(params[name]) : match,
        );
      },
    })),
  };
});

vi.mock("vue-router", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  const { reactive: toReactive } = await import("vue");
  const route = toReactive({ path: "/", query: routeQuery, params: {} });
  return {
    ...actual,
    useRouter: () => ({
      push: routerPushMock,
      replace: routerReplaceMock,
      currentRoute: { value: { path: "/", query: {} } },
    }),
    useRoute: () => route,
  };
});

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: toastMock,
}));

import ServiceGraphNodeSidePanel from "./ServiceGraphNodeSidePanel.vue";
import { b64DecodeUnicode } from "@/utils/zincutils";
import { relatedLogsNote } from "@/plugins/correlation/correlationHeader";
import { queryClient } from "@/composables/query/queryClient";
import genAiAgentMappingService from "@/services/gen-ai-agent-mapping.service";
import { streamNameListQuery } from "@/services/stream.queries";
import { streamTraceRows } from "@/plugins/correlation/correlationStream";
import { NO_ENV } from "@/services/service_versions.envs";
import {
  correlate as correlateStreams,
  getDimensionAnalytics,
  getSemanticGroups,
} from "@/services/service_streams";

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const NOW = 1_700_000_000_000_000; // microseconds

const baseNode = {
  id: "frontend",
  name: "frontend",
  label: "frontend",
  value: 1200,
  errors: 60,
  error_rate: 5,
};

const healthyNode = { ...baseNode, error_rate: 0, errors: 0 };
const warningNode = { ...baseNode, error_rate: 8 };
const criticalNode = { ...baseNode, error_rate: 15 };

const baseGraphData = {
  nodes: [baseNode],
  edges: [
    {
      from: "gateway",
      to: "frontend",
      total_requests: 1200,
      p50_latency_ns: 5_000_000,
      p95_latency_ns: 120_000_000,
      p99_latency_ns: 250_000_000,
    },
  ],
};

const baseTimeRange = {
  startTime: NOW - 3_600_000_000,
  endTime: NOW,
};

// ODrawer stub — renders slots inline so internal data-test selectors are
// queryable (real ODrawer teleports its content to <body> via DialogPortal,
// which puts it outside the test wrapper's element tree).
const ODrawerStub = {
  name: "ODrawer",
  inheritAttrs: false,
  props: [
    "open",
    "width",
    "seamless",
    "modal",
    "portalTarget",
    "title",
    "subTitle",
    "size",
    "showClose",
    "persistent",
    "primaryButtonLabel",
    "secondaryButtonLabel",
    "neutralButtonLabel",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  template: `
    <div
      v-if="open"
      :data-test="$attrs['data-test'] || 'o-drawer-stub'"
      :data-title="title"
    >
      <div class="o-drawer-stub-header">
        <slot name="header" />
        <slot name="header-left" />
        <slot name="header-right" />
        <button
          type="button"
          data-test="o-drawer-close-btn"
          @click="$emit('update:open', false)"
        >Close</button>
      </div>
      <div class="o-drawer-stub-body"><slot /></div>
      <div class="o-drawer-stub-footer"><slot name="footer" /></div>
    </div>
  `,
};

function mountPanel(props: Partial<InstanceType<typeof ServiceGraphNodeSidePanel>["$props"]> = {}) {
  return mount(ServiceGraphNodeSidePanel, {
    global: {
      plugins: [store, VueQueryPlugin],
      stubs: {
        RenderDashboardCharts: { template: '<div data-test="stub-charts" />' },
        OTable: { template: '<div data-test="stub-table" />' },
        TelemetryCorrelationDashboard: {
          name: "TelemetryCorrelationDashboard",
          props: {
            mode: String,
            placeScope: Object,
            ownFiltersOnly: Boolean,
            checkMetricData: Function,
          },
          template: '<div data-test="stub-telemetry" />',
        },
        ODrawer: ODrawerStub,
        // Render ODropdown content inline so data-test items are always queryable
        ODropdown: {
          name: "ODropdown",
          template:
            '<div class="o-dropdown-stub" v-bind="$attrs"><slot name="trigger" /><slot /></div>',
          emits: ["update:open"],
          props: ["open", "side", "align", "sideOffset"],
        },
        ODropdownItem: {
          name: "ODropdownItem",
          template:
            '<div class="o-dropdown-item-stub" v-bind="$attrs" @click="$emit(\'select\')"><slot name="icon-left" /><slot /></div>',
          emits: ["select"],
        },
        // OTabs stub — Reka UI-based, needs stub to avoid context errors
        OTabs: {
          name: "OTabs",
          template: '<div class="o-tabs-stub" v-bind="$attrs"><slot /></div>',
          props: ["modelValue", "dense", "align"],
          emits: ["update:modelValue"],
        },
        OTab: {
          name: "OTab",
          template:
            '<div class="o-tab-stub" v-bind="$attrs" @click="$parent.$emit(\'update:modelValue\', name)"><slot /></div>',
          props: ["name", "label", "style"],
        },
        // OTabPanels: provide reactive context via setup()
        OTabPanels: {
          name: "OTabPanels",
          template: '<div class="o-tab-panels-stub"><slot /></div>',
          props: ["modelValue", "animated", "keepAlive"],
          emits: ["update:modelValue"],
          setup(props) {
            const { computed, provide } = require("vue");
            const ctx = computed(() => ({ modelValue: props.modelValue }));
            provide("tabPanelsCtx", ctx);
            return {};
          },
        },
        OTabPanel: {
          name: "OTabPanel",
          // v-bind="$attrs" forwards data-test; renders only when active
          template: '<div v-if="isActive" v-bind="$attrs" class="o-tab-panel-stub"><slot /></div>',
          props: ["name", "padding", "layout", "stretch"],
          setup(props) {
            const { inject, computed } = require("vue");
            const ctx = inject("tabPanelsCtx", { value: { modelValue: null } });
            const isActive = computed(() => {
              const mv = ctx?.value?.modelValue ?? ctx?.modelValue ?? null;
              return mv === props.name;
            });
            return { isActive };
          },
        },
      },
    },
    props: {
      selectedNode: baseNode,
      graphData: baseGraphData,
      timeRange: baseTimeRange,
      visible: true,
      streamFilter: "default",
      ...props,
    },
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ServiceGraphNodeSidePanel", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // Initial render
  // -------------------------------------------------------------------------

  describe("initial render", () => {
    beforeEach(() => {
      wrapper = mountPanel();
    });

    it("should render the panel when visible is true", () => {
      expect(wrapper.find('[data-test="service-graph-side-panel"]').exists()).toBe(true);
    });

    it("should not render the panel when visible is false", () => {
      wrapper = mountPanel({ visible: false });
      expect(wrapper.find('[data-test="service-graph-side-panel"]').exists()).toBe(false);
    });

    it("should render the close button", () => {
      expect(wrapper.find('[data-test="o-drawer-close-btn"]').exists()).toBe(true);
    });
  });

  describe("drawer behaviour", () => {
    it("renders a non-modal drawer so the page behind stays interactive", () => {
      wrapper = mountPanel({ selectedNode: baseNode });
      const drawer = wrapper.findComponent(ODrawerStub);
      expect(drawer.props("modal")).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // Service name display
  // -------------------------------------------------------------------------

  describe("service name display", () => {
    it("should pass the node name to the drawer title when name is set", () => {
      wrapper = mountPanel({
        selectedNode: { ...baseNode, name: "checkout-service" },
      });
      const drawer = wrapper.findComponent(ODrawerStub);
      expect(drawer.props("title")).toBe("checkout-service");
    });

    it("should fall back to label when name is absent", () => {
      wrapper = mountPanel({
        selectedNode: {
          id: "payment",
          label: "payment-svc",
          value: 100,
          errors: 0,
          error_rate: 0,
        },
      });
      const drawer = wrapper.findComponent(ODrawerStub);
      expect(drawer.props("title")).toBe("payment-svc");
    });

    it("should fall back to id when name and label are absent", () => {
      wrapper = mountPanel({
        selectedNode: {
          id: "bare-id-service",
          value: 50,
          errors: 0,
          error_rate: 0,
        },
      });
      const drawer = wrapper.findComponent(ODrawerStub);
      expect(drawer.props("title")).toBe("bare-id-service");
    });
  });

  // -------------------------------------------------------------------------
  // Health badge
  // -------------------------------------------------------------------------

  describe("health badge", () => {
    it("shows no tier for a node with no traffic in the window, as its canvas ring does", () => {
      wrapper = mountPanel({
        selectedNode: { ...healthyNode, value: 0 },
        graphData: { nodes: [{ ...healthyNode, requests: 0, no_traffic: true }], edges: [] },
      });

      expect(wrapper.find('[data-test="service-health-badge"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="service-health-none"]').exists()).toBe(true);
    });

    it("still rates a node with no calls that carries no such mark", () => {
      wrapper = mountPanel({
        selectedNode: { ...healthyNode, value: 0 },
        graphData: { nodes: [{ ...healthyNode, requests: 0 }], edges: [] },
      });

      expect(wrapper.find('[data-test="service-health-badge"]').text()).toBe("Healthy");
    });

    it("hides the Traces actions when the host handles none", async () => {
      wrapper = mountPanel({ tracesNavigable: false });
      await flushPromises();

      expect(
        wrapper.find('[data-test="service-graph-side-panel-view-in-traces-btn"]').exists(),
      ).toBe(false);
      expect(
        wrapper.find('[data-test="service-graph-node-panel-view-related-traces-btn"]').exists(),
      ).toBe(false);
    });

    it("offers the Traces actions by default", async () => {
      wrapper = mountPanel();
      await flushPromises();

      expect(
        wrapper.find('[data-test="service-graph-node-panel-view-related-traces-btn"]').exists(),
      ).toBe(true);
    });

    it("should show Healthy badge when error_rate is 0", () => {
      wrapper = mountPanel({ selectedNode: healthyNode });
      const badge = wrapper.find('[data-test="service-health-badge"]');
      expect(badge.exists()).toBe(true);
      expect(badge.text()).toBe("Healthy");
    });

    it("should show Warning badge when error_rate is above 5", () => {
      wrapper = mountPanel({ selectedNode: warningNode });
      expect(wrapper.find('[data-test="service-health-badge"]').text()).toBe("Warning");
    });

    it("should show Critical badge when error_rate is above 10", () => {
      wrapper = mountPanel({ selectedNode: criticalNode });
      expect(wrapper.find('[data-test="service-health-badge"]').text()).toBe("Critical");
    });

    it("should show Degraded badge when error_rate is exactly 5", () => {
      wrapper = mountPanel({ selectedNode: { ...baseNode, error_rate: 5 } });
      expect(wrapper.find('[data-test="service-health-badge"]').text()).toBe("Degraded");
    });

    it("should show Warning badge when error_rate is exactly 10", () => {
      wrapper = mountPanel({ selectedNode: { ...baseNode, error_rate: 10 } });
      expect(wrapper.find('[data-test="service-health-badge"]').text()).toBe("Warning");
    });

    it("should show Degraded badge when error_rate is exactly 1, as the legend's 1 – 5% band says", () => {
      wrapper = mountPanel({ selectedNode: { ...baseNode, error_rate: 1 } });
      expect(wrapper.find('[data-test="service-health-badge"]').text()).toBe("Degraded");
    });

    it("control: should show Healthy badge when error_rate is just under 1", () => {
      wrapper = mountPanel({ selectedNode: { ...baseNode, error_rate: 0.99 } });
      expect(wrapper.find('[data-test="service-health-badge"]').text()).toBe("Healthy");
    });

    // o2-enterprise#3126: Graph View chart nodes carry errors and value but no error_rate.
    it("should derive Critical from errors over value when the node has no error_rate", () => {
      wrapper = mountPanel({
        selectedNode: { id: "database", name: "database", value: 2, errors: 1 },
      });
      expect(wrapper.find('[data-test="service-health-badge"]').text()).toBe("Critical");
    });

    it("should derive the badge from errors over requests when the node has no error_rate", () => {
      wrapper = mountPanel({
        selectedNode: { id: "db", name: "db", requests: 100, errors: 7 },
      });
      expect(wrapper.find('[data-test="service-health-badge"]').text()).toBe("Warning");
    });

    it("control: should prefer the node's error_rate over errors and requests", () => {
      wrapper = mountPanel({
        selectedNode: { ...baseNode, error_rate: 0, value: 10, errors: 9 },
      });
      expect(wrapper.find('[data-test="service-health-badge"]').text()).toBe("Healthy");
    });

    it("shows the catalog's muted mark, not a Health badge, when the catalog row withholds Health", () => {
      wrapper = mountPanel({
        selectedNode: {
          ...baseNode,
          error_rate: 0,
          health_status: "healthy",
          health_withheld: true,
        },
      });
      expect(wrapper.find('[data-test="service-health-badge"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="service-health-none"]').text()).toContain("—");
    });

    it("shows the catalog row's Health of the serving version over the range error rate", () => {
      wrapper = mountPanel({
        selectedNode: { ...baseNode, error_rate: 12.5, health_status: "healthy" },
      });
      expect(wrapper.find('[data-test="service-health-badge"]').text()).toBe("Healthy");
    });
  });

  // -------------------------------------------------------------------------
  // RED charts section (streamFilter !== 'all')
  // -------------------------------------------------------------------------

  describe("RED charts section", () => {
    it("should render the red-charts section when streamFilter is not 'all'", async () => {
      wrapper = mountPanel({ streamFilter: "default" });
      await flushPromises();
      expect(wrapper.find('[data-test="service-graph-side-panel-red-charts"]').exists()).toBe(true);
    });

    it("should NOT render the red-charts section when streamFilter is 'all'", async () => {
      wrapper = mountPanel({ streamFilter: "all" });
      await flushPromises();
      expect(wrapper.find('[data-test="service-graph-side-panel-red-charts"]').exists()).toBe(
        false,
      );
    });
  });

  // -------------------------------------------------------------------------
  // Tabs (operations / nodes / pods) — only visible when streamFilter !== 'all'
  // -------------------------------------------------------------------------

  describe("tabs section", () => {
    beforeEach(() => {
      wrapper = mountPanel({ streamFilter: "default" });
    });

    it("should render the tabs when streamFilter is not 'all'", async () => {
      await flushPromises();
      expect(wrapper.find('[data-test="service-graph-node-panel-tabs"]').exists()).toBe(true);
    });

    it("should NOT render the tabs when streamFilter is 'all'", async () => {
      wrapper = mountPanel({ streamFilter: "all" });
      await flushPromises();
      expect(wrapper.find('[data-test="service-graph-node-panel-tabs"]').exists()).toBe(false);
    });

    it("adds the Behavior tab for an agent node only where the edition offers it", async () => {
      const previous = config.isEnterprise;
      const agent = { ...baseNode, service_type: "agent" };
      try {
        config.isEnterprise = "false";
        wrapper = mountPanel({ selectedNode: agent, streamFilter: "default" });
        await flushPromises();
        expect(wrapper.find('[data-test="service-graph-node-panel-tab-behavior"]').exists()).toBe(
          false,
        );
        wrapper.unmount();

        config.isEnterprise = "true";
        wrapper = mountPanel({ selectedNode: agent, streamFilter: "default" });
        await flushPromises();
        expect(wrapper.find('[data-test="service-graph-node-panel-tab-behavior"]').exists()).toBe(
          true,
        );
      } finally {
        config.isEnterprise = previous;
      }
    });

    it("should default to the operations tab panel", async () => {
      await flushPromises();
      expect(
        wrapper.find('[data-test="service-graph-side-panel-recent-operations"]').exists(),
      ).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Close button
  // -------------------------------------------------------------------------

  describe("close button", () => {
    beforeEach(() => {
      wrapper = mountPanel();
    });

    it("should emit close when the close button is clicked", async () => {
      const closeBtn = wrapper.find('[data-test="o-drawer-close-btn"]');
      expect(closeBtn.exists()).toBe(true);
      await closeBtn.trigger("click");
      expect(wrapper.emitted("close")).toBeTruthy();
      expect(wrapper.emitted("close")).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // Metrics tab
  // -------------------------------------------------------------------------

  describe("metrics tab", () => {
    beforeEach(() => {
      wrapper = mountPanel({ streamFilter: "default" });
    });

    it("should render the metrics tab", async () => {
      await flushPromises();
      expect(wrapper.find('[data-test="service-graph-node-panel-tab-metrics"]').exists()).toBe(
        true,
      );
    });

    it("should show loading state when metricsCorrelationLoading is true", async () => {
      // Delay the correlate response so the loading state is visible
      vi.mocked(correlateStreams).mockImplementationOnce(() => new Promise(() => {}));

      // Activate the metrics tab to trigger fetchMetricsCorrelation
      const metricsTab = wrapper.find('[data-test="service-graph-node-panel-tab-metrics"]');
      expect(metricsTab.exists()).toBe(true);
      await metricsTab.trigger("click");
      await flushPromises();

      expect(wrapper.find('[data-test="service-graph-side-panel-metrics-loading"]').exists()).toBe(
        true,
      );
    });

    it("lists the metrics tab over the panel window and checks only the streams the dashboard names", async () => {
      await wrapper.find('[data-test="service-graph-node-panel-tab-metrics"]').trigger("click");
      await flushPromises();

      const window = { start_time: baseTimeRange.startTime, end_time: baseTimeRange.endTime };
      const listing = vi.mocked(correlateStreams).mock.calls.at(-1)?.[1];
      expect(listing).toMatchObject(window);
      expect(listing).not.toHaveProperty("check_data");

      const { signal } = new AbortController();
      await wrapper.vm.metricsCorrelationData.checkMetricData(baseTimeRange, ["cpu_usage"], signal);
      const [, checking, cancel] = vi.mocked(correlateStreams).mock.calls.at(-1) as any[];
      expect(checking).toMatchObject({ ...window, check_data: true, check_streams: ["cpu_usage"] });
      expect(cancel).toBe(signal);
    });

    describe("picking one of the places", () => {
      const places = [{ "k8s-cluster": "prod-eu" }, { "k8s-cluster": "prod-us" }];
      const answer = (metrics: string[], ambiguous: object[] = []) =>
        ({
          data: {
            service_name: "frontend",
            matched_dimensions: {},
            additional_dimensions: {},
            ambiguous_locations: ambiguous,
            related_streams: { logs: [], metrics, traces: [], profiles: [] },
          },
        }) as any;
      const everyPlace = async () => {
        vi.mocked(correlateStreams).mockResolvedValueOnce(answer(["all"], places));
        await wrapper.find('[data-test="service-graph-node-panel-tab-metrics"]').trigger("click");
        await flushPromises();
        return (wrapper.vm as any).metricsCorrelationData.placeScope;
      };
      const loading = () => wrapper.find('[data-test="service-graph-side-panel-metrics-loading"]');

      it("shows the loading state, and the latest pick wins", async () => {
        const scope = await everyPlace();
        const pending: Record<string, (v: any) => void> = {};
        const held = (_org: string, request: any) =>
          new Promise<any>(
            (resolve) => (pending[request.available_dimensions["k8s-cluster"]] = resolve),
          );
        vi.mocked(correlateStreams).mockImplementationOnce(held).mockImplementationOnce(held);
        scope.choose(places[0]);
        await flushPromises();
        expect(loading().exists()).toBe(true);
        scope.choose(places[1]);
        await flushPromises();

        pending["prod-us"](answer(["us"]));
        pending["prod-eu"](answer(["eu"]));
        await flushPromises();
        const shown = (wrapper.vm as any).metricsCorrelationData;
        expect(shown.metricStreams).toEqual(["us"]);
        expect(shown.placeScope.chosen).toEqual(places[1]);
        expect(loading().exists()).toBe(false);
      });

      it("keeps every place, with a warning, when the picked one has nothing", async () => {
        const scope = await everyPlace();
        vi.mocked(correlateStreams).mockResolvedValueOnce({ data: null } as any);
        scope.choose(places[0]);
        await flushPromises();

        const shown = (wrapper.vm as any).metricsCorrelationData;
        expect(shown.metricStreams).toEqual(["all"]);
        expect(shown.placeScope.chosen).toBeNull();
        const [notice] = toastMock.mock.lastCall!;
        expect(notice).toMatchObject({ variant: "warning" });
        expect(String(notice.message)).toBe("Nothing related found in prod-eu.");
      });
    });

    it("drops a Show Telemetry fetch that a window change replaced, without a toast", async () => {
      let answerOld = (_: unknown) => {};
      vi.mocked(correlateStreams).mockImplementationOnce(
        () => new Promise((resolve) => (answerOld = resolve)),
      );
      const shown = (wrapper.vm as any).handleShowTelemetry();
      await flushPromises();
      await wrapper.setProps({ timeRange: { startTime: NOW, endTime: NOW + 3_600_000_000 } });
      answerOld({ data: null });
      await shown;
      await flushPromises();

      expect(toastMock).not.toHaveBeenCalled();
      expect((wrapper.vm as any).metricsCorrelationLoading).toBe(false);
    });

    it("opens Show Telemetry on the Metrics tab's own answer, scoped and checked the same way", async () => {
      await (wrapper.vm as any).handleShowTelemetry();
      await flushPromises();
      const dialog = wrapper
        .findAllComponents({ name: "TelemetryCorrelationDashboard" })
        .find((c) => c.props("mode") === "dialog");
      const answer = (wrapper.vm as any).metricsCorrelationData;
      expect(dialog?.props()).toMatchObject({
        ownFiltersOnly: true,
        placeScope: answer.placeScope,
        checkMetricData: answer.checkMetricData,
      });
    });

    it("should show error state when metricsCorrelationError is set", async () => {
      vi.mocked(correlateStreams).mockRejectedValueOnce(new Error("Network failure"));

      const metricsTab = wrapper.find('[data-test="service-graph-node-panel-tab-metrics"]');
      expect(metricsTab.exists()).toBe(true);
      await metricsTab.trigger("click");
      await flushPromises();

      const errorEl = wrapper.find('[data-test="service-graph-side-panel-metrics-error"]');
      expect(errorEl.attributes("role")).toBe("alert");
      expect(errorEl.text()).toContain("Couldn't load this service's correlated metrics.");
    });

    it("should call fetchMetricsCorrelation with true when retry button is clicked", async () => {
      // First call fails to put the component into error state
      vi.mocked(correlateStreams).mockRejectedValueOnce(new Error("Server error"));

      const metricsTab = wrapper.find('[data-test="service-graph-node-panel-tab-metrics"]');
      expect(metricsTab.exists()).toBe(true);
      await metricsTab.trigger("click");
      await flushPromises();

      const retryBtn = wrapper.find('[data-test="service-graph-side-panel-metrics-retry-btn"]');
      expect(retryBtn.exists()).toBe(true);

      // Second call succeeds
      vi.mocked(correlateStreams).mockResolvedValueOnce({
        data: {
          service_name: "frontend",
          matched_dimensions: {},
          additional_dimensions: {},
          related_streams: { logs: [], metrics: ["prom-stream"], traces: [], profiles: [] },
        },
      } as any);

      await retryBtn.trigger("click");
      await flushPromises();

      // After retry succeeds the error state should be gone
      expect(wrapper.find('[data-test="service-graph-side-panel-metrics-error"]').exists()).toBe(
        false,
      );
    });
  });

  // -------------------------------------------------------------------------
  // Operations fetch — triggered on mount with visible=true + stream != 'all'
  // -------------------------------------------------------------------------

  describe("operations data fetch", () => {
    it("should call streamTraceRows for operations on mount", async () => {
      wrapper = mountPanel({ streamFilter: "traces-stream" });
      await flushPromises();
      expect(streamTraceRows).toHaveBeenCalledWith(expect.objectContaining({ org: "default" }));
    });

    it("weights operations and resource rows like the catalog row on a sampled stream", async () => {
      const weight = "COALESCE(o2_sampling_adjusted_count, 1)";
      getStreamMock.mockResolvedValueOnce({
        schema: [
          { name: "service_name", type: "keyword" },
          { name: "o2_sampling_adjusted_count", type: "float" },
        ],
      });
      vi.mocked(streamTraceRows).mockClear();
      wrapper = mountPanel({ streamFilter: "traces-stream" });
      await flushPromises();
      await flushPromises();
      const ops = vi.mocked(streamTraceRows).mock.calls.at(-1)![0].sql;
      expect(ops).toContain(`CAST(ROUND(SUM(${weight})) AS BIGINT) as request_count`);
      expect(ops).toContain(`SUM(${weight}) FILTER (WHERE span_status = 'ERROR')`);
      expect(ops).toContain(`approx_percentile_cont_with_weight(duration, ${weight}, 0.99)`);
      expect(ops).not.toContain("count(*)");

      const resource = { id: "host", label: "Host", groupField: "host_name", colId: "host" };
      await (wrapper.vm as any).fetchResourceData(resource);
      const rows = vi.mocked(streamTraceRows).mock.calls.at(-1)![0].sql;
      expect(rows).toContain(`CAST(ROUND(SUM(${weight})) AS BIGINT) as request_count`);
      expect(rows).toContain(`approx_percentile_cont_with_weight(duration, ${weight}, 0.5)`);
    });

    it("weights a tool node's spans through the child alias", async () => {
      getStreamMock.mockResolvedValueOnce({
        schema: [{ name: "o2_sampling_adjusted_count", type: "float" }],
      });
      vi.mocked(streamTraceRows).mockClear();
      wrapper = mountPanel({
        streamFilter: "sre_agent_v2",
        selectedNode: { ...baseNode, name: "load_skill", service_type: "tool" },
      });
      await flushPromises();
      await flushPromises();
      const sql = vi.mocked(streamTraceRows).mock.calls.at(-1)![0].sql;
      expect(sql).toContain("SUM(COALESCE(c.o2_sampling_adjusted_count, 1))");
      expect(sql).toContain("approx_percentile_cont_with_weight(c.duration,");
    });

    it("counts spans unweighted when the stream has no sampling adjusted count", async () => {
      vi.mocked(streamTraceRows).mockClear();
      wrapper = mountPanel({ streamFilter: "traces-stream" });
      await flushPromises();
      const sql = vi.mocked(streamTraceRows).mock.calls.at(-1)![0].sql;
      expect(sql).toContain("count(*) as request_count");
      expect(sql).toContain("approx_percentile_cont(duration, 0.99)");
      expect(sql).not.toContain("o2_sampling_adjusted_count");
    });

    it("should NOT call streamTraceRows when streamFilter is 'all'", async () => {
      vi.mocked(streamTraceRows).mockClear();
      wrapper = mountPanel({ streamFilter: "all" });
      await flushPromises();
      expect(streamTraceRows).not.toHaveBeenCalled();
    });

    it("should NOT call streamTraceRows when visible is false", async () => {
      vi.mocked(streamTraceRows).mockClear();
      wrapper = mountPanel({ visible: false });
      await flushPromises();
      expect(streamTraceRows).not.toHaveBeenCalled();
    });

    it("should show 'No operations found' when search returns empty hits", async () => {
      vi.mocked(streamTraceRows).mockResolvedValue([]);
      wrapper = mountPanel({ streamFilter: "default" });
      await flushPromises();
      const panel = wrapper.find('[data-test="service-graph-side-panel-recent-operations"]');
      expect(panel.exists()).toBe(true);
      expect(panel.text()).toContain("No operations found");
    });

    it("shows the operations a partial streamed answer returned instead of an empty table", async () => {
      // The real helper rejects a partial answer unless the caller keeps it.
      vi.mocked(streamTraceRows).mockImplementation(async (request) => {
        if (!request.keepPartial) throw new Error("Incomplete stream search");
        return [{ operation_name: "GET /cart", request_count: 3 }] as any;
      });
      wrapper = mountPanel({ streamFilter: "default" });
      await flushPromises();
      expect(wrapper.vm.recentOperations.map((op: any) => op.name)).toEqual(["GET /cart"]);
      vi.mocked(streamTraceRows).mockReset().mockResolvedValue([]);
    });

    // A tool node's caller is its OWNING AGENT, which sits on an ancestor span —
    // the operations query must climb the parent chain (COALESCE + chained LEFT
    // JOINs) exactly like the graph edge, so the panel and the graph agree. The
    // bug: it used raw service_name, showing the host app as the caller while the
    // graph correctly showed the agent.
    it("climbs the parent chain for a TOOL node's caller (matches the graph)", async () => {
      vi.mocked(streamTraceRows).mockClear();
      vi.mocked(streamTraceRows).mockResolvedValue([]);
      wrapper = mountPanel({
        streamFilter: "sre_agent_v2",
        selectedNode: { ...baseNode, name: "load_skill", service_type: "tool" },
      });
      await flushPromises();
      const sql = vi.mocked(streamTraceRows).mock.calls[0][0].sql;
      // Nearest-ancestor-agent caller, not raw service_name.
      expect(sql).toContain("COALESCE(c.gen_ai_agent_name, p1.gen_ai_agent_name");
      expect(sql).toContain("c.service_name)");
      // Chained ancestor joins, one per level, keyed on parent span + trace.
      expect(sql).toContain(
        'LEFT JOIN "sre_agent_v2" AS p1 ON c.reference_parent_span_id = p1.span_id',
      );
      expect(sql).toContain("p1.reference_parent_span_id = p2.span_id");
      expect((sql.match(/LEFT JOIN/g) || []).length).toBe(4);
      // Filters the tool's own spans (child-qualified identity field).
      expect(sql).toContain("c.gen_ai_tool_name = 'load_skill'");
      // NOT the old raw-service_name caller.
      expect(sql).not.toContain("service_name as caller_service");
    });

    it("keeps raw service_name as caller for an INFERRED dependency node", async () => {
      vi.mocked(streamTraceRows).mockClear();
      vi.mocked(streamTraceRows).mockResolvedValue([]);
      wrapper = mountPanel({
        streamFilter: "default",
        selectedNode: { ...baseNode, name: "postgres", service_type: "database" },
      });
      await flushPromises();
      const sql = vi.mocked(streamTraceRows).mock.calls[0][0].sql;
      // Inferred deps genuinely have the caller on service_name — no agent climb.
      expect(sql).toContain("service_name as caller_service");
      expect(sql).not.toContain("LEFT JOIN");
    });

    it("matches every spelling a folded catalog row carries, in its spans and in View traces", async () => {
      vi.mocked(streamTraceRows).mockClear();
      vi.mocked(streamTraceRows).mockResolvedValue([]);
      const service_names = ["Checkout", "checkout.service"];
      wrapper = mountPanel({
        selectedNode: { ...baseNode, name: "checkout.service", service_names },
      });
      await flushPromises();
      const sql = vi.mocked(streamTraceRows).mock.calls[0][0].sql;
      expect(sql).toContain("service_name IN ('Checkout','checkout.service')");
      await wrapper.vm.viewRelatedTraces();
      expect(wrapper.emitted("view-traces")?.[0]?.[0]).toMatchObject({
        serviceNames: service_names,
      });
    });

    it("filters catalog-origin inferred dependencies by type and system", async () => {
      vi.mocked(streamTraceRows).mockClear();
      vi.mocked(streamTraceRows).mockResolvedValue([]);
      wrapper = mountPanel({
        streamFilter: "default",
        selectedNode: {
          ...baseNode,
          id: '["sso","sso","database","mysql"]',
          name: "sso",
          service_type: "database",
          service_system: "mysql",
        },
      });
      await flushPromises();

      const sql = vi.mocked(streamTraceRows).mock.calls[0][0].sql;
      expect(sql).toContain("infer_service_name = 'sso'");
      expect(sql).toContain("infer_service_type = 'database'");
      expect(sql).toContain("infer_service_system = 'mysql'");
    });

    it("does not add a catalog system to graph-origin navigation", async () => {
      wrapper = mountPanel({
        selectedNode: { ...baseNode, name: "postgres", service_type: "database" },
      });

      await wrapper.vm.viewRelatedTraces();

      const payload = wrapper.emitted("view-traces")?.[0]?.[0] as Record<string, any>;
      expect(payload).not.toHaveProperty("serviceSystem");
    });

    it("adds the catalog system to catalog-origin navigation", async () => {
      wrapper = mountPanel({
        selectedNode: {
          ...baseNode,
          name: "sso",
          service_type: "database",
          service_system: "mysql",
        },
      });

      await wrapper.vm.viewRelatedTraces();

      expect(wrapper.emitted("view-traces")?.[0]?.[0]).toMatchObject({
        serviceName: "sso",
        serviceType: "database",
        serviceSystem: "mysql",
      });
    });

    it("sends the identity expression for agent and tool nodes", async () => {
      for (const [st, col] of Object.entries({
        agent: "gen_ai_agent_name",
        tool: "gen_ai_tool_name",
      })) {
        wrapper = mountPanel({ selectedNode: { ...baseNode, name: "n", service_type: st } });
        await wrapper.vm.viewRelatedTraces();
        expect(wrapper.emitted("view-traces")?.[0]?.[0]).toMatchObject({
          serviceType: st,
          identityExpr: col,
        });
        wrapper.unmount();
      }
    });

    it("sends the schema-resolved model expression for a model node", async () => {
      getStreamMock.mockResolvedValueOnce({
        schema: [
          { name: "gen_ai_request_model", type: "keyword" },
          { name: "gen_ai_response_model", type: "keyword" },
        ],
      });
      wrapper = mountPanel({
        selectedNode: { ...baseNode, name: "gpt-4o", service_type: "model" },
        streamFilter: "default",
      });
      await flushPromises();
      await flushPromises();
      await wrapper.vm.viewRelatedTraces();
      expect(wrapper.emitted("view-traces")?.[0]?.[0]).toMatchObject({
        identityExpr: "COALESCE(gen_ai_request_model, gen_ai_response_model)",
      });
    });

    it("sends no identity expression for instrumented and inferred dependency nodes", async () => {
      for (const st of [undefined, "database", "queue", "rpc", "external"]) {
        wrapper = mountPanel({ selectedNode: { ...baseNode, service_type: st } });
        await wrapper.vm.viewRelatedTraces();
        expect(wrapper.emitted("view-traces")?.[0]?.[0]).not.toHaveProperty("identityExpr");
        wrapper.unmount();
      }
    });

    it("sends the row caller only when it is a real service_name", async () => {
      const row = { operation: "op", caller: "caller-a" };
      vi.mocked(streamTraceRows).mockResolvedValue([
        { operation_name: "op", caller_service: "caller-a", request_count: 1 },
      ]);
      for (const [st, callerService] of [
        ["tool", undefined],
        ["model", undefined],
        ["agent", "caller-a"],
        ["database", "caller-a"],
        [undefined, undefined],
      ] as const) {
        wrapper = mountPanel({ selectedNode: { ...baseNode, service_type: st } });
        await flushPromises();
        wrapper
          .find('[data-test="service-graph-side-panel-operations-table"]')
          .findComponent('[data-test="stub-table"]')
          .vm.$emit("rowClick", row);
        const payload = wrapper.emitted("view-traces")?.[0]?.[0] as Record<string, any>;
        expect(payload.operationName).toBe("op");
        expect(payload.callerService).toBe(callerService);
        expect((wrapper.vm as any).operationRowCaller(row)).toBe(callerService);
        wrapper.unmount();
      }
      vi.mocked(streamTraceRows).mockResolvedValue([]);
    });

    it("sends no caller from an operation row's cell button on a tool node", async () => {
      vi.mocked(streamTraceRows).mockResolvedValue([
        { operation_name: "op", caller_service: "caller-a", request_count: 1 },
      ]);
      wrapper = mountPanel({ selectedNode: { ...baseNode, name: "n", service_type: "tool" } });
      await flushPromises();
      vi.mocked(streamTraceRows).mockResolvedValue([]);
      // The table is stubbed, so its cell slot is rendered here to reach the button's handler.
      const cell = wrapper
        .find('[data-test="service-graph-side-panel-operations-table"]')
        .findComponent('[data-test="stub-table"]')
        .vm.$slots["cell-hover-actions"]({
          row: { operation: "op", caller: "caller-a" },
          column: { id: "errors" },
          active: true,
        });
      const button = cell.find(
        (vnode: any) => vnode.props?.["data-test"] === "service-graph-side-panel-view-traces-btn",
      );
      button.props.onClick(new MouseEvent("click"));

      const payload = wrapper.emitted("view-traces")?.[0]?.[0] as Record<string, any>;
      expect(payload).toMatchObject({
        operationName: "op",
        errorsOnly: true,
        identityExpr: "gen_ai_tool_name",
      });
      expect(payload.callerService).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Edge-case: selectedNode changes reset tabs and correlation data
  // -------------------------------------------------------------------------

  describe("node change side-effects", () => {
    it("should re-fetch operations when selectedNode id changes", async () => {
      wrapper = mountPanel({ streamFilter: "default" });
      await flushPromises();

      const initialCallCount = vi.mocked(streamTraceRows).mock.calls.length;

      await wrapper.setProps({
        selectedNode: { ...baseNode, id: "new-service", name: "new-service" },
      });
      await flushPromises();

      expect(vi.mocked(streamTraceRows).mock.calls.length).toBeGreaterThan(initialCallCount);
    });
  });

  // -------------------------------------------------------------------------
  // "View Related Logs" navigation
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // metricGroupResources ref
  // -------------------------------------------------------------------------

  describe("metricGroupResources", () => {
    beforeEach(() => {
      wrapper = mountPanel();
    });

    it("should expose exactly 2 top-level metric group entries (Pods/Nodes)", () => {
      expect(wrapper.vm.metricGroupResources).toHaveLength(2);
    });

    it("should have top-level IDs in order: pods, nodes", () => {
      const ids = wrapper.vm.metricGroupResources.map((g: { id: string }) => g.id);
      expect(ids).toEqual(["pods", "nodes"]);
    });

    it("should have the expected id and label for each top-level group", () => {
      const groups = wrapper.vm.metricGroupResources;
      expect(groups[0]).toMatchObject({ id: "pods", labelKey: "metrics.groups.pods" });
      expect(groups[1]).toMatchObject({ id: "nodes", labelKey: "metrics.groups.nodes" });
    });

    it("should nest compute/memory/network/storage/others under each top-level group", () => {
      const groups = wrapper.vm.metricGroupResources;
      const childIds = (g: { children?: { id: string }[] }) => (g.children ?? []).map((c) => c.id);
      expect(childIds(groups[0])).toEqual(["compute", "memory", "network", "storage", "others"]);
      expect(childIds(groups[1])).toEqual(["compute", "memory", "network", "storage", "others"]);
    });
  });

  describe("viewRelatedLogs — correlation request", () => {
    const defaults = {
      correlate: vi.mocked(correlateStreams).getMockImplementation(),
      semanticGroups: vi.mocked(getSemanticGroups).getMockImplementation(),
      traceRows: vi.mocked(streamTraceRows).getMockImplementation(),
    };
    beforeEach(() => {
      queryClient.setQueryData(streamNameListQuery("default", "logs").queryKey, [
        { name: "otel_demo" },
      ]);
    });
    afterEach(() => {
      vi.mocked(correlateStreams).mockImplementation(defaults.correlate!);
      vi.mocked(getSemanticGroups).mockImplementation(defaults.semanticGroups!);
      vi.mocked(streamTraceRows).mockImplementation(defaults.traceRows!);
      queryClient.removeQueries({ queryKey: streamNameListQuery("default", "logs").queryKey });
    });
    const clickViewRelatedLogs = async (w: VueWrapper<any>) => {
      await w.find('[data-test="service-graph-node-panel-view-related-logs-btn"]').trigger("click");
      await flushPromises();
    };

    const ASKED = {
      source_stream: "otel_demo",
      source_type: "traces",
      available_dimensions: { service: "frontend" },
      source_dimensions: { service: "frontend" },
      resolve_from_source: true,
      start_time: baseTimeRange.startTime,
      end_time: baseTimeRange.endTime,
    };
    const answer = (logs: unknown[], more = {}) =>
      ({
        data: {
          service_name: "frontend",
          matched_dimensions: {},
          additional_dimensions: {},
          related_streams: { logs, metrics: [], traces: [], profiles: [] },
          ...more,
        },
      }) as any;

    it.each([
      ["an answer without log streams", async () => answer([])],
      ["no answer", async () => ({ data: null }) as any],
    ])("opens the logs by the service's name, with the note, after %s", async (_, lookup) => {
      vi.mocked(correlateStreams).mockImplementation(lookup);
      wrapper = mountPanel({ streamFilter: "otel_demo" });

      await clickViewRelatedLogs(wrapper);

      const { query } = routerPushMock.mock.lastCall![0];
      expect(b64DecodeUnicode(query.query)).toBe("service_name='frontend'");
      expect(relatedLogsNote.value?.scope).toMatchObject({ service: "frontend", places: [] });
    });

    it("stays on the node with a red error that says what failed when the lookup fails", async () => {
      relatedLogsNote.value = null;
      vi.mocked(correlateStreams).mockRejectedValue(new Error("Network failure"));
      wrapper = mountPanel({ streamFilter: "otel_demo" });

      await clickViewRelatedLogs(wrapper);

      expect(routerPushMock).not.toHaveBeenCalled();
      expect(relatedLogsNote.value).toBeNull();
      const [notice] = toastMock.mock.lastCall!;
      expect(notice).toMatchObject({ variant: "error" });
      expect(String(notice.message)).toBe(
        "Couldn't find this service's related logs. Network failure",
      );
    });

    it("asks for the whole service, then again for the place the user chooses", async () => {
      const places = [{ "k8s-cluster": "prod-eu" }, { "k8s-cluster": "prod-us" }];
      const logs = (filters = {}) => [
        { stream_name: "otel_demo", filters: { service_name: "frontend", ...filters } },
      ];
      vi.mocked(correlateStreams)
        .mockResolvedValueOnce(answer(logs(), { ambiguous_locations: places }))
        .mockResolvedValueOnce(answer(logs({ k8s_cluster: "prod-us" })));
      wrapper = mountPanel({ streamFilter: "otel_demo" });
      vi.mocked(correlateStreams).mockClear();

      await clickViewRelatedLogs(wrapper);
      expect(vi.mocked(correlateStreams).mock.lastCall![1]).toEqual(ASKED);
      expect(relatedLogsNote.value?.scope.places).toEqual(places);
      // The note belongs to the time range Logs opens with.
      expect(relatedLogsNote.value).toMatchObject({
        from: baseTimeRange.startTime,
        to: baseTimeRange.endTime,
      });

      relatedLogsNote.value!.scope.choose(places[1]);
      await flushPromises();
      expect(vi.mocked(correlateStreams).mock.lastCall![1]).toEqual({
        ...ASKED,
        available_dimensions: { service: "frontend", "k8s-cluster": "prod-us" },
      });
      expect(b64DecodeUnicode(routerPushMock.mock.lastCall![0].query.query)).toContain("prod-us");
      expect(relatedLogsNote.value).toBeNull();
    });

    it("opens Logs only for the latest place pick, whatever order the answers land in", async () => {
      const places = [{ "k8s-cluster": "prod-eu" }, { "k8s-cluster": "prod-us" }];
      const logs = (filters = {}) => [
        { stream_name: "otel_demo", filters: { service_name: "frontend", ...filters } },
      ];
      vi.mocked(correlateStreams).mockResolvedValueOnce(
        answer(logs(), { ambiguous_locations: places }),
      );
      wrapper = mountPanel({ streamFilter: "otel_demo" });
      await clickViewRelatedLogs(wrapper);
      const { scope } = relatedLogsNote.value!;
      routerPushMock.mockClear();

      let answerEu = (_: unknown) => {};
      vi.mocked(correlateStreams)
        .mockImplementationOnce(() => new Promise((resolve) => (answerEu = resolve)))
        .mockResolvedValueOnce(answer(logs({ k8s_cluster: "prod-us" })));
      scope.choose(places[0]);
      scope.choose(places[1]);
      await flushPromises();
      answerEu(answer(logs({ k8s_cluster: "prod-eu" })));
      await flushPromises();

      expect(routerPushMock).toHaveBeenCalledTimes(1);
      expect(b64DecodeUnicode(routerPushMock.mock.lastCall![0].query.query)).toContain("prod-us");
    });

    it("keeps the bare service name for an agent node, whose span is its caller's", async () => {
      vi.mocked(getSemanticGroups).mockResolvedValue({
        data: [{ id: "k8s-namespace", fields: ["service_k8s_namespace_name"] }],
      } as any);
      vi.mocked(streamTraceRows).mockResolvedValue([
        { service_name: "frontend", service_k8s_namespace_name: "shop" },
      ]);
      wrapper = mountPanel({
        streamFilter: "otel_demo",
        selectedNode: { ...baseNode, id: "planner", name: "planner", service_type: "agent" },
      });
      await flushPromises();
      vi.mocked(correlateStreams).mockClear();

      const places = [{ "k8s-cluster": "prod-eu" }, { "k8s-cluster": "prod-us" }];
      vi.mocked(correlateStreams).mockResolvedValueOnce(
        answer([{ stream_name: "otel_demo", filters: {} }], { ambiguous_locations: places }),
      );

      await clickViewRelatedLogs(wrapper);

      const asked = { source_stream: "otel_demo", source_type: "traces" };
      const service = { service: "planner" };
      expect(correlateStreams).toHaveBeenCalledWith(
        "default",
        { ...asked, available_dimensions: service },
        undefined,
      );
      relatedLogsNote.value!.scope.choose(places[1]);
      await flushPromises();
      expect(correlateStreams).toHaveBeenLastCalledWith(
        "default",
        {
          ...asked,
          available_dimensions: { ...service, ...places[1] },
          source_dimensions: service,
          resolve_from_source: true,
        },
        undefined,
      );
    });

    it("asks again for the Metrics tab when the time range changes", async () => {
      wrapper = mountPanel({ streamFilter: "otel_demo" });
      await flushPromises();
      (wrapper.vm as any).activeTab = "metrics";
      await flushPromises();
      vi.mocked(correlateStreams).mockClear();

      const later = { startTime: NOW, endTime: NOW + 3_600_000_000 };
      await wrapper.setProps({ timeRange: later });
      await flushPromises();

      expect(correlateStreams).toHaveBeenCalledWith(
        "default",
        expect.objectContaining({ start_time: later.startTime, end_time: later.endTime }),
        undefined,
      );
    });

    it("opens the log stream named like the source stream before other matches", async () => {
      vi.mocked(correlateStreams).mockResolvedValue({
        data: {
          service_name: "frontend",
          matched_dimensions: {},
          additional_dimensions: {},
          related_streams: {
            logs: [
              { stream_name: "traces_stream_transformed", filters: { service_name: "frontend" } },
              { stream_name: "otel_demo", filters: { service_name: "frontend" } },
            ],
            metrics: [],
            traces: [],
            profiles: [],
          },
        },
      } as any);
      wrapper = mountPanel({ streamFilter: "otel_demo" });

      await clickViewRelatedLogs(wrapper);

      expect(routerPushMock).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({ stream: "otel_demo" }),
        }),
      );
    });
  });

  describe("viewRelatedLogs — valid logs stream found", () => {
    beforeEach(() => {
      vi.mocked(correlateStreams).mockResolvedValue({
        data: {
          service_name: "frontend",
          matched_dimensions: {},
          additional_dimensions: {},
          related_streams: {
            logs: [
              {
                stream_name: "k8s-logs",
                filters: { service_name: "frontend" },
              },
            ],
            metrics: [],
            traces: [],
            profiles: [],
          },
        },
      } as any);
      wrapper = mountPanel({ streamFilter: "default" });
    });

    it("should navigate to /logs when a valid log stream is found", async () => {
      const viewRelatedLogsBtn = wrapper.find(
        '[data-test="service-graph-node-panel-view-related-logs-btn"]',
      );
      expect(viewRelatedLogsBtn.exists()).toBe(true);
      await viewRelatedLogsBtn.trigger("click");
      await flushPromises();

      expect(routerPushMock).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/logs",
          query: expect.objectContaining({
            stream_type: "logs",
            // `stream` (not `stream_value`) — restoreUrlQueryParams only reads `stream`,
            // and `type` routes the Logs page through its trace-explorer restore branch.
            stream: "k8s-logs",
            type: "trace_explorer",
          }),
        }),
      );
    });

    it("should clear the logs isInitialized flag so the URL params win over the previous session", async () => {
      const dispatchSpy = vi.spyOn(store, "dispatch");

      const viewRelatedLogsBtn = wrapper.find(
        '[data-test="service-graph-node-panel-view-related-logs-btn"]',
      );
      await viewRelatedLogsBtn.trigger("click");
      await flushPromises();

      // Without this the Logs page restores its stored session and silently drops
      // the stream, time range and filter carried in the pushed URL.
      expect(dispatchSpy).toHaveBeenCalledWith("logs/setIsInitialized", false);

      dispatchSpy.mockRestore();
    });

    it("should NOT show a warning notification when a valid log stream is found", async () => {
      const viewRelatedLogsBtn = wrapper.find(
        '[data-test="service-graph-node-panel-view-related-logs-btn"]',
      );
      expect(viewRelatedLogsBtn.exists()).toBe(true);
      await viewRelatedLogsBtn.trigger("click");
      await flushPromises();

      expect(notifyMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "warning" }));
    });
  });

  // -------------------------------------------------------------------------
  // isDurationColumn helper
  // -------------------------------------------------------------------------

  describe("isDurationColumn helper", () => {
    beforeEach(() => {
      wrapper = mountPanel();
    });

    it("should return true for p99", () => {
      expect(wrapper.vm.isDurationColumn("p99")).toBe(true);
    });

    it("should return true for p95", () => {
      expect(wrapper.vm.isDurationColumn("p95")).toBe(true);
    });

    it("should return true for p75", () => {
      expect(wrapper.vm.isDurationColumn("p75")).toBe(true);
    });

    it("should return false for p50", () => {
      expect(wrapper.vm.isDurationColumn("p50")).toBe(false);
    });

    it("should return false for requests", () => {
      expect(wrapper.vm.isDurationColumn("requests")).toBe(false);
    });

    it("should return false for operation", () => {
      expect(wrapper.vm.isDurationColumn("operation")).toBe(false);
    });

    it("should return false for empty string", () => {
      expect(wrapper.vm.isDurationColumn("")).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // sortBy / sortOrder initial state
  // -------------------------------------------------------------------------

  describe("sort state initial defaults", () => {
    beforeEach(() => {
      wrapper = mountPanel();
    });

    it("should default sortBy to empty string", () => {
      expect(wrapper.vm.sortBy).toBe("");
    });

    it("should default sortOrder to empty string", () => {
      expect(wrapper.vm.sortOrder).toBe("");
    });
  });

  // -------------------------------------------------------------------------
  // handleSortChange
  // -------------------------------------------------------------------------

  describe("handleSortChange", () => {
    beforeEach(() => {
      wrapper = mountPanel();
    });

    it("should set sortBy to the field and sortOrder to asc on first click", () => {
      wrapper.vm.handleSortChange("p99");
      expect(wrapper.vm.sortBy).toBe("p99");
      expect(wrapper.vm.sortOrder).toBe("asc");
    });

    it("should toggle sortOrder to desc when the same field is clicked twice", () => {
      wrapper.vm.handleSortChange("requests");
      expect(wrapper.vm.sortBy).toBe("requests");
      expect(wrapper.vm.sortOrder).toBe("asc");

      wrapper.vm.handleSortChange("requests");
      expect(wrapper.vm.sortBy).toBe("requests");
      expect(wrapper.vm.sortOrder).toBe("desc");
    });

    it("should clear sorting on the third click of the same field", () => {
      wrapper.vm.handleSortChange("operation");
      expect(wrapper.vm.sortOrder).toBe("asc");

      wrapper.vm.handleSortChange("operation");
      expect(wrapper.vm.sortOrder).toBe("desc");

      wrapper.vm.handleSortChange("operation");
      expect(wrapper.vm.sortBy).toBe("");
      expect(wrapper.vm.sortOrder).toBe("");
    });

    it("should reset sortOrder to asc when switching to a different field", () => {
      wrapper.vm.handleSortChange("operation");
      wrapper.vm.handleSortChange("operation");
      expect(wrapper.vm.sortBy).toBe("operation");
      expect(wrapper.vm.sortOrder).toBe("desc");

      wrapper.vm.handleSortChange("p95");
      expect(wrapper.vm.sortBy).toBe("p95");
      expect(wrapper.vm.sortOrder).toBe("asc");
    });
  });

  // -------------------------------------------------------------------------
  // sortedOperationsTableRows
  // -------------------------------------------------------------------------

  describe("sortedOperationsTableRows", () => {
    const mockOperationsHits = [
      {
        operation_name: "GET /api/users",
        request_count: 100,
        error_count: 5,
        p50_latency: 10000,
        p75_latency: 20000,
        p95_latency: 50000,
        p99_latency: 80000,
      },
      {
        operation_name: "POST /api/orders",
        request_count: 200,
        error_count: 10,
        p50_latency: 5000,
        p75_latency: 15000,
        p95_latency: 30000,
        p99_latency: 120000,
      },
      {
        operation_name: "GET /api/products",
        request_count: 50,
        error_count: 0,
        p50_latency: 20000,
        p75_latency: 40000,
        p95_latency: 80000,
        p99_latency: 150000,
      },
    ];

    describe("when operations are loaded", () => {
      beforeEach(async () => {
        vi.mocked(streamTraceRows).mockResolvedValue(mockOperationsHits);
        wrapper = mountPanel({ streamFilter: "default" });
        await flushPromises();
      });

      it("lists the busiest operations first until a sort is picked", () => {
        const rows = wrapper.vm.sortedOperationsTableRows;
        expect(rows.map((row: { operation: string }) => row.operation)).toEqual([
          "POST /api/orders",
          "GET /api/users",
          "GET /api/products",
        ]);
      });

      it("should sort by p99 ascending when sortBy is p99 and sortOrder is asc", () => {
        wrapper.vm.handleSortChange("p99");
        const rows = wrapper.vm.sortedOperationsTableRows;
        expect(rows[0].p99).toBe(80000);
        expect(rows[1].p99).toBe(120000);
        expect(rows[2].p99).toBe(150000);
      });

      it("should sort by p99 descending when sortBy is p99 and sortOrder is desc", () => {
        wrapper.vm.handleSortChange("p99"); // asc
        wrapper.vm.handleSortChange("p99"); // toggle to desc
        const rows = wrapper.vm.sortedOperationsTableRows;
        expect(rows[0].p99).toBe(150000);
        expect(rows[1].p99).toBe(120000);
        expect(rows[2].p99).toBe(80000);
      });

      it("should sort by operation alphabetically ascending", () => {
        wrapper.vm.handleSortChange("operation");
        const rows = wrapper.vm.sortedOperationsTableRows;
        expect(rows[0].operation).toBe("GET /api/products");
        expect(rows[1].operation).toBe("GET /api/users");
        expect(rows[2].operation).toBe("POST /api/orders");
      });

      it("should sort by requests numerically descending", () => {
        wrapper.vm.handleSortChange("requests"); // asc
        wrapper.vm.handleSortChange("requests"); // toggle to desc
        const rows = wrapper.vm.sortedOperationsTableRows;
        expect(rows[0].requests).toBe(200);
        expect(rows[1].requests).toBe(100);
        expect(rows[2].requests).toBe(50);
      });

      it("should sort by errors numerically ascending", () => {
        wrapper.vm.handleSortChange("errors");
        const rows = wrapper.vm.sortedOperationsTableRows;
        expect(rows[0].errors).toBe(0);
        expect(rows[1].errors).toBe(5);
        expect(rows[2].errors).toBe(10);
      });
    });

    describe("when operations are empty", () => {
      beforeEach(async () => {
        vi.mocked(streamTraceRows).mockResolvedValue([]);
        wrapper = mountPanel({ streamFilter: "default" });
        await flushPromises();
      });

      it("should return an empty array without error when sortBy is set", () => {
        wrapper.vm.handleSortChange("p99");
        const rows = wrapper.vm.sortedOperationsTableRows;
        expect(rows).toHaveLength(0);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // isInferred computed
  // ---------------------------------------------------------------------------

  describe("isInferred", () => {
    it("should return false when service_type is undefined", () => {
      wrapper = mountPanel({ selectedNode: baseNode });
      expect(wrapper.vm.isInferred).toBe(false);
    });

    it("should return false when service_type is null", () => {
      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: null },
      });
      expect(wrapper.vm.isInferred).toBe(false);
    });

    it("should return true when service_type is 'database'", () => {
      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "database" },
      });
      expect(wrapper.vm.isInferred).toBe(true);
    });

    it("should return true for all supported inferred service types", () => {
      for (const st of ["database", "queue", "rpc", "external"]) {
        wrapper = mountPanel({
          selectedNode: { ...baseNode, service_type: st },
        });
        expect(wrapper.vm.isInferred).toBe(true);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // serviceNameField — column the panel filters on, per node family
  // ---------------------------------------------------------------------------

  describe("serviceNameField", () => {
    it("uses service_name for an instrumented service (no service_type)", () => {
      wrapper = mountPanel({ selectedNode: baseNode });
      expect(wrapper.vm.serviceNameField).toBe("service_name");
    });

    it("uses infer_service_name for inferred dependency kinds", () => {
      for (const st of ["database", "queue", "rpc", "external"]) {
        wrapper = mountPanel({
          selectedNode: { ...baseNode, service_type: st },
        });
        expect(wrapper.vm.serviceNameField).toBe("infer_service_name");
      }
    });

    it("uses the gen_ai_* column for agent and tool kinds (not infer_service_name)", () => {
      for (const [st, col] of Object.entries({
        agent: "gen_ai_agent_name",
        tool: "gen_ai_tool_name",
      })) {
        wrapper = mountPanel({
          selectedNode: { ...baseNode, service_type: st },
        });
        // regression: previously returned "infer_service_name" → "field not found"
        expect(wrapper.vm.serviceNameField).toBe(col);
      }
    });

    it("model defaults to gen_ai_request_model before schema resolves", () => {
      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "model" },
      });
      // streamFieldSet is empty until the schema fetch settles
      expect(wrapper.vm.serviceNameField).toBe("gen_ai_request_model");
    });

    it("model COALESCEs request/response when the schema has both", async () => {
      getStreamMock.mockResolvedValueOnce({
        schema: [
          { name: "gen_ai_request_model", type: "keyword" },
          { name: "gen_ai_response_model", type: "keyword" },
        ],
      });
      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "model" },
        streamFilter: "default",
      });
      await flushPromises();
      await flushPromises();
      expect(wrapper.vm.serviceNameField).toBe(
        "COALESCE(gen_ai_request_model, gen_ai_response_model)",
      );
    });

    it("model falls back to response_model when the schema has only that (Langfuse/OpenInference)", async () => {
      getStreamMock.mockResolvedValueOnce({
        schema: [{ name: "gen_ai_response_model", type: "keyword" }],
      });
      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "model" },
        streamFilter: "default",
      });
      await flushPromises();
      await flushPromises();
      // regression: response-only vendors would otherwise hit "field not found"
      expect(wrapper.vm.serviceNameField).toBe("gen_ai_response_model");
    });
  });

  // ---------------------------------------------------------------------------
  // operationsTableColumns — Caller column for inferred services
  // ---------------------------------------------------------------------------

  describe("operationsTableColumns", () => {
    it("should NOT include a caller column when service_type is unset", () => {
      wrapper = mountPanel({ selectedNode: baseNode });
      const cols = wrapper.vm.operationsTableColumns;
      const callerCol = cols.find((c: any) => c.id === "caller");
      expect(callerCol).toBeUndefined();
    });

    it("should include a caller column as the first column when service_type is 'database'", () => {
      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "database" },
      });
      const cols = wrapper.vm.operationsTableColumns;
      expect(cols[0].id).toBe("caller");
      expect(cols[0].header).toBe("Caller");
      expect(cols[0].accessorKey).toBe("caller");
    });

    it("should include a caller column for all inferred service types", () => {
      for (const st of ["database", "queue", "rpc", "external"]) {
        wrapper = mountPanel({
          selectedNode: { ...baseNode, service_type: st },
        });
        const cols = wrapper.vm.operationsTableColumns;
        expect(cols[0].id).toBe("caller");
      }
    });
  });

  // ---------------------------------------------------------------------------
  // activeResourceTabConfigs for inferred services
  // ---------------------------------------------------------------------------

  describe("activeResourceTabConfigs for inferred services", () => {
    it("should return empty array when schema is not yet resolved", () => {
      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "database" },
      });
      // Schema hasn't resolved yet, so inferredTabConfigs should be empty
      // and activeResourceTabConfigs falls back through inferredTabConfigs
      const configs = wrapper.vm.activeResourceTabConfigs;
      expect(configs).toEqual([]);
    });

    it("should return inferred tabs when schema is resolved with matching fields", async () => {
      // Override schema mock to return database-related fields
      getStreamMock.mockResolvedValueOnce({
        schema: [
          { name: "server_address", type: "keyword" },
          { name: "net_peer_name", type: "keyword" },
          { name: "db_name", type: "keyword" },
          { name: "db_operation", type: "keyword" },
        ],
      });

      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "database" },
        streamFilter: "default",
      });
      await flushPromises();
      await flushPromises();

      const configs = wrapper.vm.activeResourceTabConfigs;
      expect(configs.length).toBeGreaterThanOrEqual(1);
    });

    it("should return empty when schema has none of the fallback fields", async () => {
      getStreamMock.mockResolvedValueOnce({
        schema: [{ name: "unrelated_field", type: "keyword" }],
      });

      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "database" },
        streamFilter: "default",
      });
      await flushPromises();
      await flushPromises();

      const configs = wrapper.vm.activeResourceTabConfigs;
      expect(configs).toEqual([]);
    });

    it("should return empty array when service_type is not set", () => {
      wrapper = mountPanel({ selectedNode: baseNode });
      // Without service_type, inferredTabConfigs returns []
      // and availableResourceTabConfigs (user-selected) defaults to []
      // because no workload fields are selected
      expect(wrapper.vm.isInferred).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // INFERRED_SERVICE_TABS registry (test through component)
  // ---------------------------------------------------------------------------

  describe("default resource groups", () => {
    const givenGroups = (namespaceField: string, versionField: string) => {
      getStreamMock.mockResolvedValueOnce({
        schema: [
          { name: namespaceField, type: "keyword" },
          { name: versionField, type: "keyword" },
        ],
      });
      vi.mocked(getDimensionAnalytics).mockResolvedValueOnce({
        data: {
          available_groups: [
            {
              group_id: "service-namespace",
              display: "Service Namespace",
              stream_types: ["traces"],
              aliases: { traces: namespaceField },
              recommended: true,
            },
            {
              group_id: "version",
              display: "Version",
              stream_types: ["traces"],
              aliases: { traces: versionField },
              recommended: true,
            },
          ],
        },
      } as never);
    };

    it("puts stamped service version first even when platform priority selects other fields", async () => {
      givenGroups("service_k8s_namespace_name", "o2_service_version");
      wrapper = mountPanel();
      await flushPromises();
      await flushPromises();
      expect(wrapper.vm.availableResourceTabConfigs[0].groupField).toBe("o2_service_version");
      expect(wrapper.vm.selectedWorkloadFields[0]).toBe("service-version");
    });

    it("keeps one tab per meaning: Version traffic replaces the generic version breakdown", async () => {
      givenGroups("service_service_version", "o2_service_version");
      wrapper = mountPanel();
      await flushPromises();
      await flushPromises();
      expect(wrapper.vm.availableResourceTabConfigs.map((c: { id: string }) => c.id)).toEqual([
        "service-version",
      ]);
    });

    it("reads the semantic groups and the dimension analytics together", async () => {
      vi.mocked(getDimensionAnalytics).mockClear();
      givenGroups("service_k8s_namespace_name", "o2_service_version");
      let answerGroups = (_: unknown) => {};
      vi.mocked(getSemanticGroups).mockImplementationOnce(
        () => new Promise((resolve) => (answerGroups = resolve)) as never,
      );
      wrapper = mountPanel();
      await flushPromises();

      expect(getDimensionAnalytics).toHaveBeenCalledTimes(1);
      answerGroups({ data: [] });
      await flushPromises();
      expect(wrapper.vm.availableResourceTabConfigs[0].groupField).toBe("o2_service_version");
    });

    it("names the version breakdown tab apart from the Versions tab", async () => {
      givenGroups("service_k8s_namespace_name", "o2_service_version");
      wrapper = mountPanel();
      await flushPromises();
      await flushPromises();
      const tab = wrapper.vm.availableResourceTabConfigs[0];
      expect(String(tab.label)).toBe("Version traffic");
      expect(String(tab.colLabel)).toBe("Version");
    });

    it("pre-selects the namespace and version groups stored as service_service_* fields", async () => {
      givenGroups("service_service_namespace", "service_service_version");

      wrapper = mountPanel();
      await flushPromises();
      await flushPromises();

      expect(wrapper.vm.availableResourceTabConfigs.map((c: { id: string }) => c.id)).toEqual([
        "service-namespace",
        "version",
      ]);
      expect(wrapper.vm.selectedWorkloadFields).toEqual(["service-namespace", "version"]);
    });
  });

  describe("INFERRED_SERVICE_TABS registry", () => {
    it("should generate hosts tab for database when server_address exists in schema", async () => {
      getStreamMock.mockResolvedValueOnce({
        schema: [{ name: "server_address", type: "keyword" }],
      });

      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "database" },
        streamFilter: "default",
      });
      await flushPromises();
      await flushPromises();

      const configs = wrapper.vm.activeResourceTabConfigs;
      const hostsTab = configs.find((c: any) => c.id === "hosts");
      expect(hostsTab).toBeDefined();
      expect(hostsTab.label).toBe("Hosts");
      expect(hostsTab.colLabel).toBe("Host");
      expect(hostsTab.groupField).toContain("COALESCE");
      expect(hostsTab.groupField).toContain("server_address");
    });

    it("should generate hosts tab with COALESCE when multiple host fields exist", async () => {
      getStreamMock.mockResolvedValueOnce({
        schema: [
          { name: "server_address", type: "keyword" },
          { name: "net_peer_name", type: "keyword" },
          { name: "net_peer_ip", type: "keyword" },
        ],
      });

      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "database" },
        streamFilter: "default",
      });
      await flushPromises();
      await flushPromises();

      const configs = wrapper.vm.activeResourceTabConfigs;
      const hostsTab = configs.find((c: any) => c.id === "hosts");
      expect(hostsTab).toBeDefined();
      // COALESCE should include all three fields
      expect(hostsTab.groupField).toContain("server_address");
      expect(hostsTab.groupField).toContain("net_peer_name");
      expect(hostsTab.groupField).toContain("net_peer_ip");
      // network_peer_address is not in schema, so it should NOT be in COALESCE
      expect(hostsTab.groupField).not.toContain("network_peer_address");
    });

    it("should NOT generate databases tab when db fields are absent from schema", async () => {
      getStreamMock.mockResolvedValueOnce({
        schema: [{ name: "server_address", type: "keyword" }],
      });

      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "database" },
        streamFilter: "default",
      });
      await flushPromises();
      await flushPromises();

      const configs = wrapper.vm.activeResourceTabConfigs;
      const databasesTab = configs.find((c: any) => c.id === "databases");
      expect(databasesTab).toBeUndefined();
    });

    it("should generate queries tab when db_operations exists in schema", async () => {
      getStreamMock.mockResolvedValueOnce({
        schema: [
          { name: "server_address", type: "keyword" },
          { name: "db_operations", type: "keyword" },
        ],
      });

      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "database" },
        streamFilter: "default",
      });
      await flushPromises();
      await flushPromises();

      const configs = wrapper.vm.activeResourceTabConfigs;
      const queriesTab = configs.find((c: any) => c.id === "queries");
      expect(queriesTab).toBeDefined();
      expect(queriesTab.colLabel).toBe("DB Operation");
      expect(queriesTab.groupField).toContain("db_operations");
    });
  });

  // ---------------------------------------------------------------------------
  // Template: Metrics tab hidden for inferred services
  // ---------------------------------------------------------------------------

  describe("metrics tab visibility for inferred services", () => {
    it("should render metrics tab for regular (non-inferred) services", async () => {
      wrapper = mountPanel({ selectedNode: baseNode });
      await flushPromises();
      const metricsTab = wrapper.find('[data-test="service-graph-node-panel-tab-metrics"]');
      expect(metricsTab.exists()).toBe(true);
    });

    it("should NOT render metrics tab for inferred services", async () => {
      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "database" },
      });
      await flushPromises();
      const metricsTab = wrapper.find('[data-test="service-graph-node-panel-tab-metrics"]');
      expect(metricsTab.exists()).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // Template: Resource dropdown hidden for inferred services
  // ---------------------------------------------------------------------------

  describe("resource dropdown visibility for inferred services", () => {
    it("should NOT render resource dropdown for inferred services", () => {
      wrapper = mountPanel({
        selectedNode: { ...baseNode, service_type: "database" },
      });
      const dropdownBtn = wrapper.find(
        '[data-test="service-graph-node-panel-workload-fields-btn"]',
      );
      expect(dropdownBtn.exists()).toBe(false);
    });
  });
  // ---------------------------------------------------------------------------
  // RED charts: per-second Rate on an explicit interval
  // ---------------------------------------------------------------------------

  describe("RED chart queries", () => {
    const panels = (w: VueWrapper) => (w.vm as any).dashboardData?.tabs?.[0]?.panels ?? [];
    const rate = (w: VueWrapper) => panels(w).find((p: any) => p.title === "Rate");
    // The traces datetime this panel receives is in microseconds, like the metrics dashboard's.
    const rangeOf = (seconds: number) => ({ startTime: NOW - seconds * 1_000_000, endTime: NOW });

    it("leaves no interval placeholder in any panel query", async () => {
      wrapper = mountPanel();
      await flushPromises();
      expect(panels(wrapper).length).toBeGreaterThan(0);
      for (const panel of panels(wrapper)) {
        expect(panel.queries[0].query).not.toContain("[INTERVAL");
      }
    });

    it("plots Rate as spans per second over a 30-minute range", async () => {
      wrapper = mountPanel({ timeRange: rangeOf(30 * 60) });
      await flushPromises();
      expect(rate(wrapper).queries[0].query).toContain("histogram(_timestamp, '15 second')");
      expect(rate(wrapper).queries[0].query).toContain("count(*) / 15.0");
    });

    it("plots Rate per second on hourly buckets over 6 hours", async () => {
      wrapper = mountPanel({ timeRange: rangeOf(6 * 3600) });
      await flushPromises();
      expect(rate(wrapper).queries[0].query).toContain("histogram(_timestamp, '1 hour')");
      expect(rate(wrapper).queries[0].query).toContain("count(*) / 3600.0");
    });

    it("labels Rate in spans/s", async () => {
      wrapper = mountPanel();
      await flushPromises();
      expect(rate(wrapper).config.unit).toBe("custom");
      expect(rate(wrapper).config.unit_custom).toBe("\u00a0spans/s");
    });

    it("counts Errors over every span, so a bucket with spans and no errors plots 0", async () => {
      wrapper = mountPanel();
      await flushPromises();
      const errors = panels(wrapper).find((p: any) => p.title === "Errors").queries[0].query;
      expect(errors).toContain("COUNT(*) FILTER (WHERE span_status = 'ERROR')");
      expect(errors).not.toContain("WHERE span_status = 'ERROR' AND");
    });

    it("weights Rate, Errors and Duration p95 on a sampled stream", async () => {
      const weight = "COALESCE(o2_sampling_adjusted_count, 1)";
      getStreamMock.mockResolvedValueOnce({
        schema: [{ name: "o2_sampling_adjusted_count", type: "float" }],
      });
      wrapper = mountPanel({ timeRange: rangeOf(30 * 60) });
      await flushPromises();
      await flushPromises();
      const query = (title: string) =>
        panels(wrapper).find((p: any) => p.title === title).queries[0].query;
      expect(query("Rate")).toContain(`CAST(ROUND(SUM(${weight})) AS BIGINT) / 15.0`);
      expect(query("Errors")).toContain(
        `CAST(ROUND(COALESCE(SUM(${weight}) FILTER (WHERE span_status = 'ERROR'), 0)) AS BIGINT)`,
      );
      expect(query("Duration p95")).toContain(
        `approx_percentile_cont_with_weight(duration, ${weight}, 0.95) / 1000.0 AS p95_duration`,
      );
      for (const title of ["Rate", "Errors", "Duration p95"]) {
        expect(query(title)).not.toContain("count(*)");
        expect(query(title)).not.toContain("approx_percentile_cont(duration");
      }
    });

    it("adds Duration p95 in ms from the same service-scoped trace search", async () => {
      wrapper = mountPanel({ timeRange: rangeOf(30 * 60) });
      await flushPromises();
      const p95 = panels(wrapper).find((p: any) => p.title === "Duration p95");
      const query = p95.queries[0].query;
      expect(query).toContain("approx_percentile_cont(duration, 0.95) / 1000.0 AS p95_duration");
      expect(query).toContain("histogram(_timestamp, '15 second')");
      expect(query).toContain(
        rate(wrapper).queries[0].query.split(" GROUP BY")[0].split("FROM")[1],
      );
      expect(query).not.toContain("span_status = 'ERROR'");
      expect(p95.type).toBe("line");
      expect(p95.config.unit).toBe("milliseconds");
      expect(p95.queries[0].fields.y.map((y: any) => y.alias)).toEqual(["p95_duration"]);
    });
  });

  describe("version deploy markers", () => {
    it("names each build of an image rebuild in the marker legend, as the chart labels do", async () => {
      const previous = config.isEnterprise;
      config.isEnterprise = "true";
      const deploy = (key: string, extra: Record<string, unknown>) => ({
        at: baseTimeRange.startTime + 1_000_000,
        deploy_key: key,
        where_key: "k8s:c1/web",
        provisional: false,
        ...extra,
      });
      panelDeploys.splice(
        0,
        panelDeploys.length,
        deploy("d1", {
          version: "2.4.0",
          image: "f167103",
          from_version: "2.4.0",
          from_image: "1f08369",
        }),
        deploy("d2", {
          version: "2.5.0",
          image: "aaaaaaa",
          from_version: "2.4.0",
          from_image: "f167103",
        }),
      );
      try {
        wrapper = mountPanel();
        await flushPromises();
        await flushPromises();
        // This spec's t returns the bare message, so the image short itself is covered in deployMarkers.spec.
        expect(wrapper.get('[data-test="svcver-marker-d1"]').text()).toMatch(/^2\.4\.0 · img /);
        expect(wrapper.get('[data-test="svcver-marker-d2"]').text()).toBe("2.5.0");
      } finally {
        config.isEnterprise = previous;
        panelDeploys.splice(0);
      }
    });

    it("requests markers with the panel's microsecond bounds", async () => {
      const previous = config.isEnterprise;
      config.isEnterprise = "true";
      try {
        wrapper = mountPanel();
        await flushPromises();
        expect(deploysQueryMock.mock.calls.at(-1)?.[2]).toMatchObject({
          start_time: baseTimeRange.startTime,
          end_time: baseTimeRange.endTime,
        });
      } finally {
        config.isEnterprise = previous;
      }
    });
  });

  describe("versions tab placement and identity header", () => {
    it.each([
      { scope: "route's", panel: "operations", where: "k8s:c1/web", spans: "k8s:c1/web" },
      {
        scope: "route's, linked in another spelling,",
        panel: "operations",
        where: "k8s:c1/web",
        spans: "k8s:c1/web",
        service: "Frontend.service",
      },
      { scope: "Versions tab's own", panel: "versions", where: "", spans: "" },
      // The count does not wait for the tab: it takes the place the tab will open on.
      { scope: "first", panel: "operations", where: "", spans: "", countOnly: true },
    ])(
      "orders Operations, then Metrics, then Versions last with its count, and shows the $scope place",
      async (c) => {
        const previous = config.isEnterprise;
        config.isEnterprise = "true";
        getStreamMock.mockResolvedValueOnce({
          schema: ["service_name", "o2_service_where"].map((name) => ({ name, type: "keyword" })),
        });
        // The place has spans, so its header keeps the version.
        vi.mocked(streamTraceRows).mockResolvedValue([
          { operation_name: "GET /", request_count: 1 },
        ]);
        Object.assign(routeQuery, {
          panel: c.panel,
          panelSvc: c.service ?? "frontend",
          panelWhere: c.where,
        });
        panelVersions.splice(
          0,
          panelVersions.length,
          ...[
            { version: "2.0", active: true, first_seen: 2 },
            { version: "1.0", active: false, first_seen: 1 },
            { version: "9.9", active: true, first_seen: 3, where_key: "k8s:c2/web" },
            // Spans with no version stamp register a row that is not a version.
            { version: "", active: true, first_seen: 4 },
          ].map((row) => ({
            version_key: row.version,
            where_key: "k8s:c1/web",
            where: { kind: "k8s", k8s_cluster: "c1", k8s_namespace: "web" },
            env: "prod",
            env_source: "attribute",
            signals: {},
            deploys: [],
            ...row,
          })),
        );
        try {
          wrapper = mountPanel();
          await flushPromises();
          await flushPromises();
          const tabs = wrapper
            .findAll('[data-test="service-graph-node-panel-tabs"] [data-test]')
            .map((tab) => tab.attributes("data-test"))
            .filter((id) => /tab-operations|svcver-versions-tab|tab-metrics/.test(id || ""));
          expect(tabs).toEqual([
            "service-graph-node-panel-tab-operations",
            "service-graph-node-panel-tab-metrics",
            "svcver-versions-tab",
          ]);
          expect(wrapper.find('[data-test="svcver-versions-count"]').text()).toBe("2");
          const identity = wrapper.find('[data-test="svcver-panel-identity"]').text();
          if (!c.countOnly) expect(identity).toContain("c1 · web");
          if (!c.countOnly) expect(identity).toContain("2.0");
          const ops = vi
            .mocked(streamTraceRows)
            .mock.calls.map((call: any) => call[0].sql)
            .find((sql: string) => sql.includes("GROUP BY operation_name"));
          if (c.spans) expect(ops).toContain(`o2_service_where = '${c.spans}'`);
          else expect(ops).not.toContain("o2_service_where");
        } finally {
          config.isEnterprise = previous;
          vi.mocked(streamTraceRows).mockResolvedValue([]);
          for (const key of Object.keys(routeQuery)) delete routeQuery[key];
          panelVersions.splice(0);
        }
      },
    );

    it("says the stream's spans report no version, and shows a picked place as a chip that undoes the pick", async () => {
      const previous = config.isEnterprise;
      config.isEnterprise = "true";
      panelVersions.splice(0, panelVersions.length, {
        version_key: "",
        version: "",
        active: true,
        first_seen: 1,
        where_key: "default",
        where: { kind: "default" },
        signals: {},
        deploys: [],
      });
      wrapper = mountPanel({ selectedNode: { ...baseNode, where_key: "default" } });
      const placeOnly = () => wrapper.get('[data-test="svcver-panel-identity"]');
      expect(placeOnly().find('[data-test="svcver-panel-identity-not-reported"]').exists()).toBe(
        false,
      );
      await flushPromises();
      expect(placeOnly().text()).toBe("This service's spans don't report env, where or version");
      wrapper.unmount();
      // Unversioned spans that name an env and place show those, not the nothing-reported sentence.
      panelVersions.splice(0, panelVersions.length, {
        version_key: "",
        version: "",
        active: true,
        first_seen: 1,
        where_key: "k8s:c1/web",
        where: { kind: "k8s", k8s_cluster: "c1", k8s_namespace: "web" },
        env: "prod",
        env_source: "attribute",
        signals: {},
        deploys: [],
      });
      wrapper = mountPanel({ selectedNode: { ...baseNode, where_key: "k8s:c1/web" } });
      await flushPromises();
      expect(placeOnly().text()).not.toContain("don't report");
      expect(placeOnly().text()).toContain("c1 · web");
      expect(placeOnly().text()).toContain("No version");
      wrapper.unmount();
      Object.assign(routeQuery, { panel: "operations", panelSvc: "frontend", panelWhere: "" });
      panelVersions.splice(0, panelVersions.length, {
        version_key: "2.0",
        version: "2.0",
        active: true,
        first_seen: 2,
        where_key: "k8s:c1/web",
        where: { kind: "k8s", k8s_cluster: "c1", k8s_namespace: "web" },
        env: "prod",
        env_source: "attribute",
        signals: {},
        deploys: [],
      });
      try {
        wrapper = mountPanel({ selectedNode: { ...baseNode, where_key: "" } });
        await flushPromises();
        const header = () => wrapper.get('[data-test="svcver-panel-identity"]');
        expect(header().text()).toBe("This service's spans don't report env, where or version");
        reactive(routeQuery).panelWhere = "k8s:c1/web";
        await flushPromises();
        await flushPromises();
        expect(header().text()).toContain("c1 · web");
        expect(header().text()).toContain("2.0");
        await header().get('[data-test="svcver-panel-place-clear"]').trigger("click");
        expect(routerReplaceMock).toHaveBeenLastCalledWith({
          query: expect.objectContaining({ panelWhere: "", panel: "operations" }),
        });
      } finally {
        config.isEnterprise = previous;
        for (const key of Object.keys(routeQuery)) delete routeQuery[key];
        panelVersions.splice(0);
      }
    });

    it("says once that a picked place has no spans here, and drops the env and version it can't show", async () => {
      const previous = config.isEnterprise;
      config.isEnterprise = "true";
      getStreamMock.mockResolvedValue({
        schema: ["service_name", "o2_service_where"].map((name) => ({ name, type: "keyword" })),
      });
      Object.assign(routeQuery, { panel: "operations", panelSvc: "frontend", panelWhere: "" });
      panelVersions.splice(0, panelVersions.length, {
        version_key: "2.0",
        version: "2.0",
        active: true,
        first_seen: 2,
        where_key: "default",
        where: { kind: "default" },
        env: "prod",
        env_source: "attribute",
        signals: {},
        deploys: [],
      });
      try {
        wrapper = mountPanel({ selectedNode: { ...baseNode, where_key: "" } });
        await flushPromises();
        reactive(routeQuery).panelWhere = "default";
        await flushPromises();
        await flushPromises();
        const header = wrapper.get('[data-test="svcver-panel-identity"]');
        expect(header.find('[data-test="svcver-panel-place"]').exists()).toBe(true);
        expect(header.text()).not.toContain("2.0");
        expect(wrapper.find('[data-test="svcver-place-no-spans"]').exists()).toBe(true);
        // The note speaks for one range, so a failed read of another range does not inherit it.
        vi.mocked(streamTraceRows).mockRejectedValue(new Error("range read failed"));
        await wrapper.setProps({ timeRange: { startTime: NOW - 86_400_000_000, endTime: NOW } });
        await flushPromises();
        expect(wrapper.find('[data-test="svcver-place-no-spans"]').exists()).toBe(false);
      } finally {
        vi.mocked(streamTraceRows).mockReset().mockResolvedValue([]);
        config.isEnterprise = previous;
        getStreamMock.mockResolvedValue({ schema: [] });
        for (const key of Object.keys(routeQuery)) delete routeQuery[key];
        panelVersions.splice(0);
      }
    });

    it.each([
      { catalogEnv: "staging", fields: ["o2_service_env"], chip: "staging" },
      { catalogEnv: NO_ENV, fields: ["o2_service_env"], chip: "No env" },
      { catalogEnv: "", fields: ["o2_service_env"], chip: "prod" },
      // Without the column the panel is not env-scoped, so the chip keeps the pinned env.
      { catalogEnv: "staging", fields: [], chip: "prod" },
    ])(
      "names $chip in the header chip when the catalog env is '$catalogEnv' and the stream has $fields",
      async ({ catalogEnv, fields, chip }) => {
        const previous = config.isEnterprise;
        config.isEnterprise = "true";
        getStreamMock.mockResolvedValue({
          schema: ["service_name", "o2_service_where", ...fields].map((name) => ({
            name,
            type: "keyword",
          })),
        });
        vi.mocked(streamTraceRows).mockResolvedValue([
          { operation_name: "GET /", request_count: 1 },
        ]);
        Object.assign(routeQuery, {
          panel: "operations",
          panelSvc: "frontend",
          panelWhere: "k8s:c1/web",
        });
        panelVersions.splice(0, panelVersions.length, {
          version_key: "2.0",
          version: "2.0",
          active: true,
          first_seen: 2,
          where_key: "k8s:c1/web",
          where: { kind: "k8s", k8s_cluster: "c1", k8s_namespace: "web" },
          env: "prod",
          envs: ["prod", "staging", "default"],
          env_source: "attribute",
          signals: {},
          deploys: [],
        });
        try {
          wrapper = mountPanel({
            selectedNode: { ...baseNode, where_key: "k8s:c1/web" },
            catalogEnv,
          });
          await flushPromises();
          await flushPromises();
          const chipText = wrapper
            .get('[data-test="svcver-panel-identity"] [data-test="svcver-env-chip"]')
            .text();
          expect(chipText).toContain(chip);
          for (const other of ["prod", "staging", "No env"].filter((env) => env !== chip))
            expect(chipText).not.toContain(other);
        } finally {
          vi.mocked(streamTraceRows).mockReset().mockResolvedValue([]);
          config.isEnterprise = previous;
          getStreamMock.mockResolvedValue({ schema: [] });
          for (const key of Object.keys(routeQuery)) delete routeQuery[key];
          panelVersions.splice(0);
        }
      },
    );

    it("makes no no-spans claim for a picked place while an env filter applies", async () => {
      const previous = config.isEnterprise;
      config.isEnterprise = "true";
      getStreamMock.mockResolvedValue({
        schema: ["service_name", "o2_service_where", "o2_service_env"].map((name) => ({
          name,
          type: "keyword",
        })),
      });
      Object.assign(routeQuery, { panel: "operations", panelSvc: "frontend", panelWhere: "" });
      panelVersions.splice(0, panelVersions.length, {
        version_key: "2.0",
        version: "2.0",
        active: true,
        first_seen: 2,
        where_key: "default",
        where: { kind: "default" },
        env: "prod",
        env_source: "attribute",
        signals: {},
        deploys: [],
      });
      try {
        wrapper = mountPanel({ selectedNode: { ...baseNode, where_key: "" }, catalogEnv: "prod" });
        await flushPromises();
        reactive(routeQuery).panelWhere = "default";
        await flushPromises();
        await flushPromises();
        expect(vi.mocked(streamTraceRows).mock.calls.at(-1)?.[0].sql).toContain(
          "o2_service_env = 'prod'",
        );
        expect(wrapper.find('[data-test="svcver-place-no-spans"]').exists()).toBe(false);
      } finally {
        config.isEnterprise = previous;
        getStreamMock.mockResolvedValue({ schema: [] });
        for (const key of Object.keys(routeQuery)) delete routeQuery[key];
        panelVersions.splice(0);
      }
    });

    it("lets a datastore panel own the route that names its kind", async () => {
      getStreamMock.mockResolvedValueOnce({
        schema: [{ name: "server_address", type: "keyword" }],
      });
      Object.assign(routeQuery, { panel: "hosts", panelSvc: "mysql", panelKind: "database" });
      try {
        wrapper = mountPanel({
          selectedNode: { id: "mysql", name: "mysql", label: "mysql", service_type: "database" },
        });
        await flushPromises();
        await flushPromises();
        expect((wrapper.vm as any).activeTab).toBe("hosts");
      } finally {
        for (const key of Object.keys(routeQuery)) delete routeQuery[key];
      }
    });

    it.each([
      { tab: "service-version", lands: "service-version" },
      { tab: "k8s-pod", lands: "k8s-pod" },
      { tab: "metrics", lands: "metrics" },
      { tab: "behavior", lands: "operations" },
      { tab: "stale-tab", lands: "operations" },
    ])(
      "opens the route's $tab tab on $lands and keeps it when the route moves there",
      async ({ tab, lands }) => {
        const previous = config.isEnterprise;
        config.isEnterprise = "true";
        getStreamMock.mockResolvedValueOnce({
          schema: ["service_name", "o2_service_version", "service_k8s_pod_name"].map((name) => ({
            name,
            type: "keyword",
          })),
        });
        vi.mocked(getDimensionAnalytics).mockResolvedValueOnce({
          data: {
            available_groups: [
              {
                group_id: "k8s-pod",
                display: "K8s Pod Name",
                stream_types: ["traces"],
                aliases: { traces: "service_k8s_pod_name" },
                recommended: true,
              },
            ],
          },
        } as never);
        Object.assign(routeQuery, { panel: tab, panelSvc: "frontend", panelWhere: "" });
        try {
          wrapper = mountPanel();
          await flushPromises();
          await flushPromises();
          expect((wrapper.vm as any).activeTab).toBe(lands);
          reactive(routeQuery).panel = "versions";
          await flushPromises();
          (wrapper.vm as any).onTabChange(tab);
          reactive(routeQuery).panel = tab;
          await flushPromises();
          expect((wrapper.vm as any).activeTab).toBe(lands);
        } finally {
          config.isEnterprise = previous;
          for (const key of Object.keys(routeQuery)) delete routeQuery[key];
        }
      },
    );

    const podGroups = (groups: string[]) => ({
      data: {
        available_groups: groups.map((group_id) => ({
          group_id,
          display: "K8s Pod Name",
          stream_types: ["traces"],
          aliases: { traces: "service_k8s_pod_name" },
          recommended: true,
        })),
      },
    });
    const podSchema = {
      schema: ["service_name", "o2_service_version", "service_k8s_pod_name"].map((name) => ({
        name,
        type: "keyword",
      })),
    };

    it.each([
      {
        discovery: "resolves",
        tabs: ["operations", "dependencies", "service-version", "k8s-pod", "metrics"],
      },
      { discovery: "fails", tabs: ["operations", "dependencies", "metrics"] },
    ])(
      "holds a tab skeleton until discovery $discovery, then shows every tab at once",
      async (c) => {
        getStreamMock.mockResolvedValueOnce(podSchema);
        let settle: (ok: boolean) => void = () => {};
        vi.mocked(getDimensionAnalytics).mockReturnValueOnce(
          new Promise((resolve, reject) => {
            settle = (ok) => (ok ? resolve(podGroups(["k8s-pod"])) : reject(new Error("down")));
          }) as never,
        );
        vi.spyOn(console, "error").mockImplementation(() => {});
        const shown = () =>
          wrapper
            .findAll('[data-test="service-graph-node-panel-tabs"] .o-tab-stub')
            .map((tab) => tab.attributes("data-test"));
        const skeleton = '[data-test="service-graph-node-panel-tabs-skeleton"]';
        wrapper = mountPanel();
        await flushPromises();
        expect(shown()).toEqual([]);
        expect(wrapper.find(skeleton).exists()).toBe(true);
        settle(c.discovery === "resolves");
        await flushPromises();
        expect(shown()).toEqual([
          ...c.tabs.map((id) => `service-graph-node-panel-tab-${id}`),
          "svcver-versions-tab",
        ]);
        expect(wrapper.find(skeleton).exists()).toBe(false);
        expect(
          wrapper.find('[data-test="service-graph-node-panel-workload-fields-btn"]').exists(),
        ).toBe(c.discovery === "resolves");
      },
    );

    it("lets the user hide the active resource tab and moves to Operations", async () => {
      getStreamMock.mockResolvedValueOnce(podSchema);
      Object.assign(routeQuery, { panel: "service-version", panelSvc: "frontend", panelWhere: "" });
      try {
        wrapper = mountPanel();
        await flushPromises();
        await flushPromises();
        expect((wrapper.vm as any).activeTab).toBe("service-version");
        await wrapper
          .get(
            '[data-test="service-graph-node-panel-workload-field-service-version"] [role="checkbox"]',
          )
          .trigger("click");
        await flushPromises();
        expect((wrapper.vm as any).selectedWorkloadFields).not.toContain("service-version");
        expect((wrapper.vm as any).activeTab).toBe("operations");
      } finally {
        for (const key of Object.keys(routeQuery)) delete routeQuery[key];
      }
    });

    it("ignores the previous org's late tab discovery after an org switch", async () => {
      const orgState = store.state.selectedOrganization as { identifier: string };
      const firstOrg = orgState.identifier;
      let settleFirst: (value: unknown) => void = () => {};
      getStreamMock.mockResolvedValue(podSchema);
      vi.mocked(getDimensionAnalytics).mockImplementation((() =>
        orgState.identifier === firstOrg
          ? new Promise((resolve) => (settleFirst = resolve))
          : Promise.resolve(podGroups(["k8s-pod"]))) as never);
      Object.assign(routeQuery, { panel: "k8s-pod", panelSvc: "frontend", panelWhere: "" });
      try {
        wrapper = mountPanel();
        await flushPromises();
        orgState.identifier = `${firstOrg}-other`;
        await flushPromises();
        await flushPromises();
        expect((wrapper.vm as any).activeTab).toBe("k8s-pod");
        settleFirst(podGroups([]));
        await flushPromises();
        await flushPromises();
        expect((wrapper.vm as any).activeTab).toBe("k8s-pod");
        expect((wrapper.vm as any).activeResourceTabConfigs.map((c: any) => c.id)).toContain(
          "k8s-pod",
        );
      } finally {
        orgState.identifier = firstOrg;
        for (const key of Object.keys(routeQuery)) delete routeQuery[key];
        getStreamMock.mockResolvedValue({ schema: [] });
        vi.mocked(getDimensionAnalytics).mockReset();
        vi.mocked(getDimensionAnalytics).mockResolvedValue({
          data: { available_groups: [] },
        } as never);
      }
    });

    it.each([
      { schema: "fails", stream: () => getStreamMock.mockRejectedValueOnce(new Error("schema")) },
      { schema: "is empty", stream: () => getStreamMock.mockResolvedValueOnce({ schema: [] }) },
    ])("loads a restored Metrics tab when the stream schema $schema", async ({ stream }) => {
      stream();
      Object.assign(routeQuery, { panel: "metrics", panelSvc: "frontend", panelWhere: "" });
      try {
        wrapper = mountPanel();
        await flushPromises();
        await flushPromises();
        expect((wrapper.vm as any).activeTab).toBe("metrics");
        expect((wrapper.vm as any).metricsCorrelationLoaded).toBe(true);
      } finally {
        for (const key of Object.keys(routeQuery)) delete routeQuery[key];
      }
    });

    it("keeps the tab the route names on its own service, and resets it off the route or on another node", async () => {
      const previous = config.isEnterprise;
      config.isEnterprise = "true";
      Object.assign(routeQuery, {
        panel: "versions",
        panelSvc: "frontend",
        panelWhere: "k8s:c1/web",
      });
      try {
        wrapper = mountPanel();
        await flushPromises();
        expect((wrapper.vm as any).activeTab).toBe("versions");
        await wrapper.setProps({ selectedNode: { ...baseNode, health_status: "healthy" } });
        await flushPromises();
        expect((wrapper.vm as any).activeTab).toBe("versions");
        await wrapper.setProps({ selectedNode: { ...baseNode, id: "frontend@k8s:c2/web" } });
        await flushPromises();
        expect((wrapper.vm as any).activeTab).toBe("versions");
        routerReplaceMock.mockClear();
        await wrapper.setProps({
          selectedNode: { id: "mysql", name: "mysql", label: "mysql", service_type: "database" },
        });
        await flushPromises();
        await flushPromises();
        expect((wrapper.vm as any).activeTab).toBe("operations");
        expect(routerReplaceMock).not.toHaveBeenCalled();
        for (const key of Object.keys(routeQuery)) delete reactive(routeQuery)[key];
        await wrapper.setProps({ selectedNode: { ...baseNode, id: "cart", name: "cart" } });
        await flushPromises();
        expect((wrapper.vm as any).activeTab).toBe("operations");
      } finally {
        config.isEnterprise = previous;
        for (const key of Object.keys(routeQuery)) delete routeQuery[key];
      }
    });
  });
  describe("selected where scopes the panel's source queries", () => {
    const WHERE_A = "k8s:c1/o'shop";
    const WHERE_B = "k8s:c2/shop";
    const sqls = () => vi.mocked(streamTraceRows).mock.calls.map((call: any) => call[0].sql);
    const redQueries = (w: VueWrapper) =>
      ((w.vm as any).dashboardData?.tabs?.[0]?.panels ?? []).map((p: any) => p.queries[0].query);
    const givenSchema = (fields: string[]) => {
      getStreamMock.mockResolvedValueOnce({
        schema: fields.map((name) => ({ name, type: "keyword" })),
      });
      vi.mocked(getDimensionAnalytics).mockResolvedValueOnce({
        data: {
          available_groups: [
            {
              group_id: "version",
              display: "Version",
              stream_types: ["traces"],
              aliases: { traces: "o2_service_version" },
              recommended: true,
            },
          ],
        },
      } as never);
    };
    let rowNode: Record<string, unknown> = baseNode;
    const rowAt = (where: string, node: Record<string, unknown> = baseNode) => ({
      ...node,
      id: JSON.stringify([where, node.name]),
      where_key: where,
    });
    const openAt = (where: string) => {
      rowNode = rowAt(where);
      Object.assign(reactive(routeQuery), {
        panel: "versions",
        panelSvc: "frontend",
        panelWhere: where,
      });
    };
    const mountAt = (props: Record<string, unknown> = {}) =>
      mountPanel({ selectedNode: rowNode, ...props });

    afterEach(() => {
      for (const key of Object.keys(routeQuery)) delete routeQuery[key];
    });

    it("filters RED charts, Operations and resource tables by the escaped where", async () => {
      givenSchema(["service_name", "o2_service_where", "o2_service_version"]);
      openAt(WHERE_A);
      wrapper = mountAt();
      await flushPromises();
      await flushPromises();
      const predicate = "o2_service_where = 'k8s:c1/o''shop'";

      expect(redQueries(wrapper).length).toBe(3);
      for (const query of redQueries(wrapper)) expect(query).toContain(predicate);
      expect(sqls().find((sql) => sql.includes("GROUP BY operation_name"))).toContain(predicate);

      const tabId = (wrapper.vm as any).activeResourceTabConfigs[0].id;
      (wrapper.vm as any).onTabChange(tabId);
      await flushPromises();
      expect(sqls().find((sql) => sql.includes("o2_service_version as"))).toContain(predicate);

      (wrapper.vm as any).onTabChange("metrics");
      await flushPromises();
      expect(vi.mocked(streamTraceRows).mock.calls.at(-1)?.[0].sql).toContain(predicate);
    });

    it("reloads every source query when the where picker moves to a second where", async () => {
      givenSchema(["service_name", "o2_service_where", "o2_service_version"]);
      openAt(WHERE_A);
      wrapper = mountAt();
      await flushPromises();
      await flushPromises();
      const tabId = (wrapper.vm as any).activeResourceTabConfigs[0].id;
      (wrapper.vm as any).onTabChange(tabId);
      reactive(routeQuery).panel = tabId;
      await flushPromises();
      expect((wrapper.vm as any).resourceTabData[tabId]).toEqual([]);
      vi.mocked(streamTraceRows).mockClear();

      givenSchema(["service_name", "o2_service_where", "o2_service_version"]);
      reactive(routeQuery).panelWhere = WHERE_B;
      await wrapper.setProps({ selectedNode: rowAt(WHERE_B) });
      await flushPromises();
      await flushPromises();

      const predicate = `o2_service_where = '${WHERE_B}'`;
      for (const query of redQueries(wrapper)) {
        expect(query).toContain(predicate);
        expect(query).not.toContain("k8s:c1/");
      }
      expect(sqls().find((sql) => sql.includes("GROUP BY operation_name"))).toContain(predicate);
      expect(sqls().find((sql) => sql.includes("o2_service_version as"))).toContain(predicate);
      expect(sqls().join("\n")).not.toContain("k8s:c1/");

      // A refresh that folds another spelling into the same row reads the open resource tab again.
      vi.mocked(streamTraceRows).mockClear();
      await wrapper.setProps({
        selectedNode: { ...rowAt(WHERE_B), service_names: ["frontend", "Frontend.service"] },
      });
      await flushPromises();
      expect(sqls().find((sql) => sql.includes("o2_service_version as"))).toContain(
        "Frontend.service",
      );
    });

    // An empty answer is kept; a failed read shows the red error and reads again when reopened.
    it.each([
      ["an empty version breakdown once", false, 1, []],
      ["a failed version breakdown again", true, 2, ["v2"]],
    ])("reads %s when its tab is opened again", async (_case, failed, reads, names) => {
      givenSchema(["service_name", "o2_service_where", "o2_service_version"]);
      openAt(WHERE_A);
      wrapper = mountAt();
      await flushPromises();
      await flushPromises();
      const { id: tabId, colId } = (wrapper.vm as any).activeResourceTabConfigs[0];
      let versionReads = 0;
      vi.mocked(streamTraceRows).mockImplementation(async (request) => {
        if (!request.sql.includes("o2_service_version as")) return [];
        versionReads += 1;
        if (versionReads > 1) return [{ [`${colId}_name`]: "v2", request_count: 42 }];
        if (failed) throw new Error("temporary 503");
        return [];
      });
      try {
        (wrapper.vm as any).onTabChange(tabId);
        await flushPromises();
        const error = wrapper.find(`[data-test="service-graph-side-panel-${tabId}-error"]`);
        expect(error.exists()).toBe(failed);
        for (const tab of ["operations", tabId]) {
          (wrapper.vm as any).onTabChange(tab);
          await flushPromises();
        }
        expect(versionReads).toBe(reads);
        expect((wrapper.vm as any).resourceTabData[tabId].map((row: any) => row.name)).toEqual(
          names,
        );
      } finally {
        vi.mocked(streamTraceRows).mockReset().mockResolvedValue([]);
      }
    });

    it("keeps the new stream's resource rows when the old stream's read fails late", async () => {
      const resource = {
        id: "host",
        label: "Host",
        groupField: "host_name",
        colId: "host",
        colLabel: "Host",
        environment: "runtime",
      };
      let failOld: (error: Error) => void = () => {};
      try {
        wrapper = mountPanel({ streamFilter: "stream-a" });
        await flushPromises();
        const vm = wrapper.vm as any;
        vi.mocked(streamTraceRows).mockImplementationOnce(
          () => new Promise((_resolve, reject) => (failOld = reject)),
        );
        const oldRead = vm.fetchResourceData(resource);
        await wrapper.setProps({ streamFilter: "stream-b" });
        await flushPromises();
        vi.mocked(streamTraceRows).mockResolvedValueOnce([
          { host_name: "new-host", request_count: 10 },
        ]);
        await vm.fetchResourceData(resource);
        failOld(new Error("stream-a unavailable"));
        await oldRead;
        await flushPromises();
        expect(vm.resourceTabError.host || "").toBe("");
        expect(vm.resourceTabData.host.map((row: any) => row.name)).toEqual(["new-host"]);
        expect(vm.resourceTabLoading.host).toBe(false);
      } finally {
        vi.mocked(streamTraceRows).mockReset().mockResolvedValue([]);
      }
    });

    it.each([
      { from: "catalog row without a place", route: "", node: rowAt(""), scoped: "" },
      {
        from: "catalog row",
        route: WHERE_B,
        node: rowAt(WHERE_B),
        scoped: `o2_service_where = '${WHERE_B}'`,
      },
      {
        from: "catalog row whose place was re-picked",
        route: "k8s:b/prod",
        node: rowAt("k8s:a/prod"),
        scoped: "o2_service_where = 'k8s:b/prod'",
      },
      {
        from: "graph node",
        route: "k8s:staging/web",
        node: baseNode,
        scoped: "o2_service_where = 'k8s:staging/web'",
      },
    ])("scopes span queries of a $from by the route's place", async (c) => {
      givenSchema(["service_name", "o2_service_where"]);
      openAt(c.route);
      wrapper = mountAt({ selectedNode: c.node });
      await flushPromises();
      await flushPromises();
      const ops = sqls().find((sql) => sql.includes("GROUP BY operation_name")) || "";
      expect(ops).toContain("service_name = 'frontend'");
      expect(ops).not.toContain("'default'");
      if (c.scoped) expect(ops).toContain(c.scoped);
      else expect(ops).not.toContain("o2_service_where");
      expect(redQueries(wrapper).length).toBe(3);
      for (const query of redQueries(wrapper)) expect(query).not.toContain("'default'");
    });

    it("drops a response that lands after the where changed", async () => {
      givenSchema(["service_name", "o2_service_where"]);
      openAt(WHERE_A);
      let release: (value: unknown) => void = () => {};
      vi.mocked(streamTraceRows).mockImplementation(((req: any) =>
        req.sql.includes("k8s:c1/")
          ? new Promise((resolve) => (release = resolve))
          : Promise.resolve([{ operation_name: "b-op", request_count: 2 }])) as never);
      try {
        wrapper = mountAt();
        await flushPromises();
        await flushPromises();
        reactive(routeQuery).panelWhere = WHERE_B;
        await wrapper.setProps({ selectedNode: rowAt(WHERE_B) });
        await flushPromises();
        expect(
          sqls().some((sql) => sql.includes("k8s:c1/") && sql.includes("GROUP BY operation_name")),
        ).toBe(true);
        release([{ operation_name: "a-op", request_count: 1 }]);
        await flushPromises();
        expect((wrapper.vm as any).recentOperations.map((op: any) => op.name)).toEqual(["b-op"]);
      } finally {
        vi.mocked(streamTraceRows).mockReset();
        vi.mocked(streamTraceRows).mockResolvedValue([]);
      }
    });

    it("sends the routed place when an operation row opens traces", async () => {
      givenSchema(["service_name", "o2_service_where"]);
      vi.mocked(streamTraceRows).mockResolvedValue([
        { operation_name: "op", caller_service: "caller-a", request_count: 1 },
      ]);
      openAt(WHERE_A);
      // A place picked in the panel lives only in the route, apart from the opened row's.
      Object.assign(reactive(routeQuery), { panel: "operations", panelWhere: WHERE_B });
      wrapper = mountAt();
      await flushPromises();
      await flushPromises();
      vi.mocked(streamTraceRows).mockResolvedValue([]);
      wrapper
        .find('[data-test="service-graph-side-panel-operations-table"]')
        .findComponent('[data-test="stub-table"]')
        .vm.$emit("rowClick", { operation: "op" });
      expect(wrapper.emitted("view-traces")?.[0]?.[0]).toMatchObject({
        operationName: "op",
        serviceWhere: WHERE_B,
      });
    });

    it("sends the opened row's place to View traces without a route", async () => {
      givenSchema(["service_name", "o2_service_where"]);
      rowNode = rowAt(WHERE_A);
      wrapper = mountAt();
      await flushPromises();
      await flushPromises();
      await wrapper.vm.viewRelatedTraces();
      expect(wrapper.emitted("view-traces")?.[0]?.[0]).toMatchObject({ serviceWhere: WHERE_A });
    });

    it.each([
      ["the stream lacks o2_service_where", WHERE_A, ["service_name"]],
      ["the row has no place", "", ["service_name", "o2_service_where"]],
    ])("sends no place to View traces when %s", async (_case, where, fields) => {
      givenSchema(fields);
      rowNode = rowAt(where);
      wrapper = mountAt();
      await flushPromises();
      await flushPromises();
      await wrapper.vm.viewRelatedTraces();
      expect(wrapper.emitted("view-traces")?.[0]?.[0]).not.toHaveProperty("serviceWhere");
    });

    it("holds the Traces menu item until the schema settles the place", async () => {
      let settle: (value: unknown) => void = () => {};
      getStreamMock.mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)));
      openAt(WHERE_B);
      wrapper = mountAt();
      await flushPromises();
      const item = () =>
        wrapper.get('[data-test="service-graph-node-panel-view-related-traces-btn"]');
      expect(item().attributes("disabled")).toBe("true");

      settle({ schema: [{ name: "o2_service_where", type: "keyword" }] });
      await flushPromises();
      await flushPromises();
      expect(item().attributes("disabled")).toBe("false");
    });

    it("scopes span queries and an operation row's traces to the catalog's env", async () => {
      givenSchema(["service_name", "o2_service_where", "o2_service_env"]);
      vi.mocked(streamTraceRows).mockResolvedValue([
        { operation_name: "op", caller_service: "caller-a", request_count: 1 },
      ]);
      openAt(WHERE_A);
      reactive(routeQuery).panel = "operations";
      wrapper = mountAt({ catalogEnv: "o'prod" });
      await flushPromises();
      await flushPromises();
      vi.mocked(streamTraceRows).mockResolvedValue([]);
      const predicate = "o2_service_env = 'o''prod'";
      expect(sqls().find((sql) => sql.includes("GROUP BY operation_name"))).toContain(predicate);
      expect(redQueries(wrapper).length).toBe(3);
      for (const query of redQueries(wrapper)) expect(query).toContain(predicate);
      wrapper
        .find('[data-test="service-graph-side-panel-operations-table"]')
        .findComponent('[data-test="stub-table"]')
        .vm.$emit("rowClick", { operation: "op" });
      expect(wrapper.emitted("view-traces")?.[0]?.[0]).toMatchObject({
        operationName: "op",
        serviceWhere: WHERE_A,
        serviceEnv: "o'prod",
      });
    });

    it.each([
      ["the stream lacks o2_service_env", "prod", {}, ["service_name", "o2_service_where"]],
      ["no env is picked", "", {}, ["service_name", "o2_service_where", "o2_service_env"]],
      [
        "the node is inferred",
        "prod",
        { service_type: "database" },
        ["service_name", "o2_service_where", "o2_service_env"],
      ],
    ])("leaves the env out when %s", async (_case, catalogEnv, extra, fields) => {
      givenSchema(fields);
      rowNode = { ...rowAt(WHERE_A), ...extra };
      wrapper = mountAt({ catalogEnv });
      await flushPromises();
      await flushPromises();
      expect(sqls().length).toBeGreaterThan(0);
      expect(sqls().join("\n")).not.toContain("o2_service_env");
      await wrapper.vm.viewRelatedTraces();
      expect(wrapper.emitted("view-traces")?.[0]?.[0]).not.toHaveProperty("serviceEnv");
    });

    it("holds queries and the Traces menu item until the schema settles the env", async () => {
      let settle: (value: unknown) => void = () => {};
      getStreamMock.mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)));
      rowNode = rowAt("");
      wrapper = mountAt({ catalogEnv: NO_ENV });
      await flushPromises();
      const item = () =>
        wrapper.get('[data-test="service-graph-node-panel-view-related-traces-btn"]');
      expect(item().attributes("disabled")).toBe("true");
      expect(sqls().filter((sql) => sql.includes("service_name = 'frontend'"))).toEqual([]);
      expect(redQueries(wrapper)).toEqual([]);

      settle({ schema: [{ name: "o2_service_env", type: "keyword" }] });
      await flushPromises();
      await flushPromises();
      expect(item().attributes("disabled")).toBe("false");
      expect(sqls().find((sql) => sql.includes("GROUP BY operation_name"))).toContain(
        "lower(trim(o2_service_env)) IN ('default','none','unknown')",
      );
    });

    it("re-reads operations with the new env clause when the catalog's env pick changes", async () => {
      givenSchema(["service_name", "o2_service_where", "o2_service_env"]);
      openAt(WHERE_A);
      wrapper = mountAt({ catalogEnv: "prod" });
      await flushPromises();
      await flushPromises();
      const opsSql = () =>
        sqls()
          .filter((sql) => sql.includes("GROUP BY operation_name"))
          .at(-1);
      expect(opsSql()).toContain("o2_service_env = 'prod'");
      vi.mocked(streamTraceRows).mockClear();
      await wrapper.setProps({ catalogEnv: "staging" });
      await flushPromises();
      expect(opsSql()).toContain("o2_service_env = 'staging'");
      expect(opsSql()).not.toContain("'prod'");
    });

    it.each(["", "all"])(
      "holds nothing on the stream '%s', which reads no schema",
      async (streamFilter) => {
        openAt(WHERE_A);
        wrapper = mountAt({ streamFilter, catalogEnv: "prod" });
        await flushPromises();
        const item = () =>
          wrapper.get('[data-test="service-graph-node-panel-view-related-traces-btn"]');
        expect(item().attributes("disabled")).toBe("false");
        await wrapper.vm.viewRelatedTraces();
        const payload = wrapper.emitted("view-traces")?.[0]?.[0];
        expect(payload).not.toHaveProperty("serviceWhere");
        expect(payload).not.toHaveProperty("serviceEnv");
      },
    );

    it("holds source queries until the schema settles, then filters", async () => {
      let settle: (value: unknown) => void = () => {};
      getStreamMock.mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)));
      openAt(WHERE_B);
      wrapper = mountAt();
      await flushPromises();
      expect(sqls().filter((sql) => sql.includes("service_name = 'frontend'"))).toEqual([]);
      expect(redQueries(wrapper)).toEqual([]);
      // Meanwhile charts and tables show their loading state, never an empty-state message.
      const chartsLoading = () =>
        wrapper.find('[data-test="service-graph-side-panel-red-charts-loading"]').exists();
      expect(chartsLoading()).toBe(true);
      expect((wrapper.vm as any).loadingOperations).toBe(true);

      settle({ schema: [{ name: "o2_service_where", type: "keyword" }] });
      await flushPromises();
      await flushPromises();
      expect(sqls().find((sql) => sql.includes("GROUP BY operation_name"))).toContain(
        `o2_service_where = '${WHERE_B}'`,
      );
      for (const query of redQueries(wrapper)) expect(query).toContain("o2_service_where");
      expect(chartsLoading()).toBe(false);
    });

    it("gives a link without a place the opened row's place, as a click would", async () => {
      rowNode = rowAt(WHERE_A);
      Object.assign(reactive(routeQuery), { panel: "versions", panelSvc: "frontend" });
      routerReplaceMock.mockClear();
      wrapper = mountAt();
      await flushPromises();
      expect(routerReplaceMock).toHaveBeenCalledWith({
        query: expect.objectContaining({ panel: "versions", panelWhere: WHERE_A }),
      });
    });

    it("skips the predicate on a stream without o2_service_where", async () => {
      givenSchema(["service_name"]);
      openAt(WHERE_B);
      wrapper = mountAt();
      await flushPromises();
      await flushPromises();
      const ops = sqls().find((sql) => sql.includes("GROUP BY operation_name"));
      expect(ops).toContain("service_name = 'frontend'");
      expect(ops).not.toContain("o2_service_where");
      expect(redQueries(wrapper).length).toBe(3);
    });

    it("drops the where on a failed schema read and says the view is not scoped", async () => {
      getStreamMock.mockRejectedValueOnce(new Error("schema down"));
      openAt(WHERE_B);
      wrapper = mountAt();
      await flushPromises();
      await flushPromises();
      const ops = sqls().find((sql) => sql.includes("GROUP BY operation_name"));
      expect(ops).toContain("service_name = 'frontend'");
      expect(sqls().join("\n")).not.toContain("o2_service_where");
      expect(redQueries(wrapper).length).toBe(3);
      for (const query of redQueries(wrapper)) expect(query).not.toContain("o2_service_where");
      const notice = wrapper.find('[data-test="svcver-panel-where-unscoped"]');
      expect(notice.exists()).toBe(true);
      expect(notice.text()).toContain("are not scoped to");
    });

    it("keeps loading scoped queries after switching to another node", async () => {
      getStreamMock.mockResolvedValue({ schema: [{ name: "o2_service_where", type: "keyword" }] });
      openAt(WHERE_B);
      try {
        wrapper = mountAt();
        await flushPromises();
        await flushPromises();
        vi.mocked(streamTraceRows).mockClear();
        await wrapper.setProps({
          selectedNode: rowAt(WHERE_B, { ...baseNode, name: "cart", label: "cart" }),
        });
        await flushPromises();
        await flushPromises();
        const ops = sqls().find((sql) => sql.includes("GROUP BY operation_name"));
        expect(ops).toContain("service_name = 'cart'");
        expect(ops).toContain(`o2_service_where = '${WHERE_B}'`);
        expect(redQueries(wrapper)[0]).toContain("service_name = 'cart'");
        expect(getStreamMock.mock.calls.length).toBeGreaterThan(1);
      } finally {
        getStreamMock.mockResolvedValue({ schema: [] });
      }
    });

    it("ignores a late schema read for the previous stream", async () => {
      let settleA: (value: unknown) => void = () => {};
      getStreamMock.mockImplementation((name: string) =>
        name === "stream_a"
          ? new Promise((resolve) => (settleA = resolve))
          : Promise.resolve({ schema: [{ name: "o2_service_where", type: "keyword" }] }),
      );
      openAt(WHERE_B);
      try {
        wrapper = mountAt({ streamFilter: "stream_a" });
        await flushPromises();
        await wrapper.setProps({ streamFilter: "stream_b" });
        await flushPromises();
        await flushPromises();
        for (const query of redQueries(wrapper)) expect(query).toContain(WHERE_B);
        vi.mocked(streamTraceRows).mockClear();

        settleA({ schema: [{ name: "service_name", type: "keyword" }] });
        await flushPromises();
        await flushPromises();
        expect((wrapper.vm as any).streamFieldSet.has("o2_service_where")).toBe(true);
        for (const sql of sqls().filter((sql) => sql.includes("service_name = 'frontend'")))
          expect(sql).toContain(`o2_service_where = '${WHERE_B}'`);
        expect(redQueries(wrapper).length).toBe(3);
        for (const query of redQueries(wrapper)) expect(query).toContain(WHERE_B);
      } finally {
        getStreamMock.mockReset();
        getStreamMock.mockResolvedValue({ schema: [] });
      }
    });

    it("ignores a late schema failure for the previous stream", async () => {
      let failA: (reason: unknown) => void = () => {};
      getStreamMock.mockImplementation((name: string) =>
        name === "stream_a"
          ? new Promise((_resolve, reject) => (failA = reject))
          : Promise.resolve({ schema: [{ name: "o2_service_where", type: "keyword" }] }),
      );
      openAt(WHERE_B);
      try {
        wrapper = mountAt({ streamFilter: "stream_a" });
        await flushPromises();
        await wrapper.setProps({ streamFilter: "stream_b" });
        await flushPromises();
        await flushPromises();
        failA(new Error("schema down"));
        await flushPromises();
        await flushPromises();
        expect(wrapper.find('[data-test="svcver-panel-where-unscoped"]').exists()).toBe(false);
        expect(redQueries(wrapper).length).toBe(3);
        for (const query of redQueries(wrapper)) expect(query).toContain(WHERE_B);
      } finally {
        getStreamMock.mockReset();
        getStreamMock.mockResolvedValue({ schema: [] });
      }
    });

    it("re-reads the schema on an org switch and ignores the old org's late read", async () => {
      const orgState = store.state.selectedOrganization as { identifier: string };
      const firstOrg = orgState.identifier;
      let settleFirst: (value: unknown) => void = () => {};
      getStreamMock.mockImplementation(() =>
        orgState.identifier === firstOrg
          ? new Promise((resolve) => (settleFirst = resolve))
          : Promise.resolve({ schema: [{ name: "o2_service_where", type: "keyword" }] }),
      );
      openAt(WHERE_B);
      try {
        wrapper = mountAt();
        await flushPromises();
        orgState.identifier = `${firstOrg}-other`;
        await flushPromises();
        await flushPromises();
        settleFirst({ schema: [{ name: "service_name", type: "keyword" }] });
        await flushPromises();
        await flushPromises();
        expect((wrapper.vm as any).streamFieldSet.has("o2_service_where")).toBe(true);
        for (const query of redQueries(wrapper)) expect(query).toContain(WHERE_B);
      } finally {
        orgState.identifier = firstOrg;
        getStreamMock.mockReset();
        getStreamMock.mockResolvedValue({ schema: [] });
      }
    });

    it("leaves inferred nodes unscoped", async () => {
      openAt(WHERE_B);
      wrapper = mountAt({
        selectedNode: rowAt(WHERE_B, {
          ...baseNode,
          service_type: "database",
          service_system: "mysql",
        }),
      });
      await flushPromises();
      await flushPromises();
      expect(sqls().join("\n")).not.toContain("o2_service_where");
    });
  });
});

describe("ServiceGraphNodeSidePanel — license locks", () => {
  let wrapper: VueWrapper;
  const LOGS_ITEM = '[data-test="service-graph-node-panel-view-related-logs-btn"]';
  const DB_ITEM = '[data-test="service-graph-node-panel-view-related-databases-btn"]';
  const TRACES_ITEM = '[data-test="service-graph-node-panel-view-related-traces-btn"]';
  const METRICS_TAB = '[data-test="service-graph-node-panel-tab-metrics"]';

  afterEach(() => {
    wrapper?.unmount();
    delete store.state.zoConfig.features;
    vi.clearAllMocks();
  });

  it("locks the metrics tab and related logs without any correlation call when correlation is locked", async () => {
    getStreamMock.mockResolvedValueOnce({ schema: [{ name: "service_name", type: "keyword" }] });
    store.state.zoConfig.features = { correlation: "locked" };
    wrapper = mountPanel({ streamFilter: "default" });
    await flushPromises();
    await wrapper.find(METRICS_TAB).trigger("click");
    await flushPromises();
    expect(wrapper.find(METRICS_TAB).attributes("suffix-icon")).toBe("lock");
    expect(
      wrapper.find('[data-test="service-graph-side-panel-metrics-license-denied"]').exists(),
    ).toBe(true);
    expect(wrapper.find(LOGS_ITEM).attributes("disabled")).toBeDefined();
    await wrapper.find(LOGS_ITEM).trigger("click");
    await flushPromises();
    expect(correlateStreams).not.toHaveBeenCalled();
    expect(getDimensionAnalytics).not.toHaveBeenCalled();
    expect(routerPushMock).not.toHaveBeenCalled();
  });

  it("keeps the correlation calls when correlation is enabled", async () => {
    wrapper = mountPanel({ streamFilter: "default" });
    await flushPromises();
    await wrapper.find(METRICS_TAB).trigger("click");
    await flushPromises();
    expect(wrapper.find(METRICS_TAB).attributes("suffix-icon")).toBeUndefined();
    expect(correlateStreams).toHaveBeenCalled();
  });

  it("shows the related-databases item locked and does not navigate when db_monitoring is locked", async () => {
    store.state.zoConfig.features = { db_monitoring: "locked" };
    wrapper = mountPanel({ streamFilter: "default" });
    await flushPromises();
    expect(wrapper.find(DB_ITEM).attributes("disabled")).toBeDefined();
    await wrapper.find(DB_ITEM).trigger("click");
    expect(routerPushMock).not.toHaveBeenCalled();
  });

  it("locks the related-logs item and does not navigate when logs is locked", async () => {
    store.state.zoConfig.features = { logs: "locked" };
    wrapper = mountPanel({ streamFilter: "default" });
    await flushPromises();
    expect(wrapper.find(LOGS_ITEM).attributes("disabled")).toBeDefined();
    await wrapper.find(LOGS_ITEM).trigger("click");
    await flushPromises();
    expect(routerPushMock).not.toHaveBeenCalled();
  });

  it("locks the related-traces item when traces is locked and leaves it live otherwise", async () => {
    wrapper = mountPanel({ streamFilter: "default" });
    await flushPromises();
    expect(wrapper.find(TRACES_ITEM).attributes("disabled")).toBe("false");
    wrapper.unmount();
    store.state.zoConfig.features = { traces: "locked" };
    wrapper = mountPanel({ streamFilter: "default" });
    await flushPromises();
    expect(wrapper.find(TRACES_ITEM).attributes("disabled")).toBe("true");
    await wrapper.find(TRACES_ITEM).trigger("click");
    await flushPromises();
    expect(wrapper.emitted("view-traces")).toBeUndefined();
  });

  it("emits view-traces from View traces and row clicks only while traces is licensed", async () => {
    wrapper = mountPanel({ streamFilter: "default" });
    await flushPromises();
    const vm = wrapper.vm as any;
    vm.viewInTraces();
    vm.navigateToTraces({ operationName: "GET /" });
    expect(wrapper.emitted("view-traces")).toHaveLength(2);
    wrapper.unmount();

    store.state.zoConfig.features = { traces: "locked" };
    wrapper = mountPanel({ streamFilter: "default" });
    await flushPromises();
    (wrapper.vm as any).viewInTraces();
    (wrapper.vm as any).navigateToTraces({ operationName: "GET /" });
    expect(wrapper.emitted("view-traces")).toBeUndefined();
  });
});

describe("ServiceGraphNodeSidePanel dependencies", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  const cart = { id: "cart", name: "cart", label: "cart", value: 100, errors: 0, error_rate: 0 };
  const edge = (from: string, to: string, total: number, failed = 0, extra = {}) => ({
    from,
    to,
    total_requests: total,
    failed_requests: failed,
    p95_latency_ns: 22_000_000,
    ...extra,
  });
  const cartGraph = {
    nodes: [cart],
    edges: [
      edge("frontend", "cart", 3400, 14),
      edge("checkout", "cart", 1200),
      edge("load-generator", "cart", 3, 1),
      edge("cart", "flagd", 640, 13),
      edge("cart", "valkey-cart", 8900),
    ],
  };
  const chip = (id: string) =>
    wrapper.find(`[data-test="service-graph-node-panel-dependencies-${id}-chip"]`);

  it("summarises callers and callees as one-line chips instead of a list", async () => {
    wrapper = mountPanel({ selectedNode: cart, graphData: cartGraph });
    await flushPromises();
    expect(wrapper.find("ul[data-test]").exists()).toBe(false);
    expect(chip("callers").text()).toContain("← 3 callers");
    expect(chip("callers").attributes("aria-label")).toBe(
      "3 callers: frontend, checkout, load-generator",
    );
    expect(chip("callees").text()).toContain("2 callees →");
  });

  it("lets the facts row wrap at a narrower panel, so the identity chip keeps its own line", async () => {
    const facts = () => wrapper.get('[data-test="service-graph-node-panel-facts"]').classes();
    wrapper = mountPanel({ selectedNode: cart, graphData: cartGraph });
    await flushPromises();
    expect(facts()).toContain("flex-nowrap");
    expect(facts()).not.toContain("flex-wrap");

    await wrapper.setProps({ width: 36 });
    expect(facts()).toContain("flex-wrap");
    expect(facts()).not.toContain("flex-nowrap");
  });

  it("lets the dependency chips wrap at a narrower panel, so none is clipped", async () => {
    const group = () =>
      wrapper.get('[data-test="service-graph-node-panel-dependencies"]').classes();
    wrapper = mountPanel({ selectedNode: cart, graphData: cartGraph });
    await flushPromises();
    expect(group()).toContain("flex-nowrap");
    expect(group()).not.toContain("flex-wrap");

    await wrapper.setProps({ width: 36 });
    expect(group()).toContain("flex-wrap");
    expect(group()).not.toContain("flex-nowrap");
  });

  it("names the peer when a direction has exactly one edge, and drops an empty direction", async () => {
    wrapper = mountPanel({
      selectedNode: cart,
      graphData: { nodes: [cart], edges: [edge("cart", "flagd", 10)] },
    });
    await flushPromises();
    expect(chip("callees").text()).toContain("flagd →");
    expect(chip("callers").exists()).toBe(false);
  });

  it("lists five names, then how many more", async () => {
    const peers = ["a", "b", "c", "d", "e", "f", "g"];
    wrapper = mountPanel({
      selectedNode: cart,
      graphData: { nodes: [cart], edges: peers.map((p) => edge(p, "cart", 10)) },
    });
    await flushPromises();
    expect(chip("callers").attributes("aria-label")).toBe("7 callers: a, b, c, d, e, 2 more");
  });

  it("flags the edge with the most failed requests among edges with 20+ requests and 1%+ errors", async () => {
    wrapper = mountPanel({ selectedNode: cart, graphData: cartGraph });
    await flushPromises();
    // frontend has more failures but 0.4%; load-generator has 33% of only 3 requests.
    expect(chip("failure").text()).toContain("→ flagd · 13 of 640 failed");
    expect(chip("failure").attributes("aria-label")).toBe(
      "cart → flagd: 13 of 640 requests failed (2.0%) in this time range",
    );
  });

  it("computes the rate from the counts, not edge.error_rate", async () => {
    wrapper = mountPanel({
      selectedNode: cart,
      graphData: { nodes: [cart], edges: [edge("cart", "flagd", 640, 0, { error_rate: 50 })] },
    });
    await flushPromises();
    expect(chip("failure").exists()).toBe(false);
  });

  it("flags a failing edge even when edge.error_rate is missing or 0", async () => {
    wrapper = mountPanel({
      selectedNode: cart,
      graphData: { nodes: [cart], edges: [edge("cart", "flagd", 640, 13, { error_rate: 0 })] },
    });
    await flushPromises();
    expect(chip("failure").text()).toContain("13 of 640 failed");
  });

  it("cuts a long peer name in the failure chip and keeps it whole in the tooltip", async () => {
    wrapper = mountPanel({
      selectedNode: cart,
      graphData: { nodes: [cart], edges: [edge("cart", "recommendation-service", 100, 5)] },
    });
    await flushPromises();
    expect(chip("failure").text()).toContain("→ recommendatio… · 5 of 100 failed");
    expect(chip("failure").attributes("aria-label")).toContain("cart → recommendation-service");
  });

  it("opens the Dependencies tab from a chip, and the tab survives the tab-list check", async () => {
    wrapper = mountPanel({ selectedNode: cart, graphData: cartGraph });
    await flushPromises();
    await chip("failure").trigger("click");
    await flushPromises();
    await flushPromises();
    expect((wrapper.vm as any).resourceTabsSettled).toBe(true);
    expect((wrapper.vm as any).activeTab).toBe("dependencies");
    expect(wrapper.find('[data-test="service-graph-side-panel-dependencies-table"]').exists()).toBe(
      true,
    );
    expect(wrapper.find('[data-test="service-graph-node-panel-dependencies-count"]').text()).toBe(
      "5",
    );
  });

  it("keeps the chips static in all-streams mode, with a hint to pick a stream", async () => {
    wrapper = mountPanel({ selectedNode: cart, graphData: cartGraph, streamFilter: "all" });
    await flushPromises();
    expect(chip("callers").attributes("aria-disabled")).toBe("true");
    await chip("callers").trigger("click");
    expect((wrapper.vm as any).activeTab).toBe("operations");
    expect((wrapper.vm as any).dependencyChips[0].tooltip).toBe(
      "frontend, checkout, load-generator · Pick a stream to see the full list",
    );
    expect(chip("callers").attributes("aria-label")).toBe(
      "3 callers: frontend, checkout, load-generator · Pick a stream to see the full list",
    );
  });

  it("says when there are no dependencies and hides the tab count", async () => {
    wrapper = mountPanel({ selectedNode: cart, graphData: { nodes: [cart], edges: [] } });
    await flushPromises();
    expect(wrapper.find('[data-test="service-graph-node-panel-no-dependencies"]').text()).toBe(
      "No dependencies in this time range",
    );
    expect(wrapper.find('[data-test="service-graph-node-panel-dependencies-count"]').exists()).toBe(
      false,
    );
    await wrapper.find('[data-test="service-graph-node-panel-tab-dependencies"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="service-graph-side-panel-dependencies-empty"]').exists()).toBe(
      true,
    );
  });

  it("shows no dependency claims when opened with the catalog's empty graph", async () => {
    wrapper = mountPanel({ selectedNode: cart, graphData: { nodes: [], edges: [] } });
    await flushPromises();
    expect(wrapper.find('[data-test="service-graph-node-panel-dependencies"]').exists()).toBe(
      false,
    );
    expect(wrapper.find('[data-test="service-graph-node-panel-tab-dependencies"]').exists()).toBe(
      false,
    );
  });

  it("sorts by failed then requests by default, and cycles a column sort asc → desc → cleared", async () => {
    wrapper = mountPanel({ selectedNode: cart, graphData: cartGraph });
    await flushPromises();
    const vm = wrapper.vm as any;
    const peers = () => vm.sortedDependencyRows.map((r: any) => r.peer);
    expect(peers()).toEqual(["frontend", "flagd", "load-generator", "valkey-cart", "checkout"]);
    vm.handleDependencySortChange("p95");
    vm.handleDependencySortChange("requests");
    expect(peers()[0]).toBe("load-generator");
    vm.handleDependencySortChange("requests");
    expect(peers()[0]).toBe("valkey-cart");
    vm.handleDependencySortChange("requests");
    expect(vm.dependencySort).toBeNull();
    vm.handleDependencySortChange("p95");
    vm.handleDependencySortChange("");
    expect(vm.dependencySort).toBeNull();
    expect(peers()[0]).toBe("frontend");
  });
});

describe("ServiceGraphNodeSidePanel — View Related items", () => {
  let wrapper: VueWrapper;
  const LOGS_ITEM = '[data-test="service-graph-node-panel-view-related-logs-btn"]';
  const TRACES_ITEM = '[data-test="service-graph-node-panel-view-related-traces-btn"]';

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  it.each(["database", "queue", "external", "rpc"])(
    "offers only Traces for an inferred %s dependency",
    async (st) => {
      wrapper = mountPanel({ selectedNode: { ...baseNode, name: "dep", service_type: st } });
      await flushPromises();
      expect(wrapper.find(LOGS_ITEM).exists()).toBe(false);
      expect(wrapper.find(TRACES_ITEM).exists()).toBe(true);
    },
  );

  it("keeps Logs for an agent node", async () => {
    wrapper = mountPanel({
      selectedNode: { ...baseNode, id: "planner", name: "planner", service_type: "agent" },
    });
    await flushPromises();
    expect(wrapper.find(LOGS_ITEM).exists()).toBe(true);
  });
});

describe("ServiceGraphNodeSidePanel fit on a narrow graph", () => {
  let wrapper: ReturnType<typeof mountPanel>;

  afterEach(() => {
    wrapper?.unmount();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("widens past 60% so the header actions stay on the panel", async () => {
    let resize: ResizeObserverCallback = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          resize = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    const containerEl = document.createElement("div");
    wrapper = mountPanel({ selectedNode: baseNode, containerEl });
    const width = () => wrapper.findComponent(ODrawerStub).props("width");
    const resizeTo = async (px: number) => {
      resize([{ contentRect: { width: px } } as ResizeObserverEntry], {} as ResizeObserver);
      await nextTick();
    };

    expect(width()).toBe(60);
    await resizeTo(800);
    expect(width()).toBe(80);
    await resizeTo(500);
    expect(width()).toBe(100);
    await resizeTo(1400);
    expect(width()).toBe(60);
  });

  it("lists an agent's env and version with the panel facts, not in the header", async () => {
    vi.spyOn(genAiAgentMappingService, "listAgents").mockResolvedValue({
      agents: [{ name: "planner", source_stream: "agents_stream", env: "prod", version: "v2" }],
    } as unknown as Awaited<ReturnType<typeof genAiAgentMappingService.listAgents>>);
    queryClient.clear();
    wrapper = mountPanel({
      streamFilter: "agents_stream",
      selectedNode: { ...baseNode, id: "planner", name: "planner", service_type: "agent" },
    });
    await flushPromises();

    const badges = wrapper.find('[data-test="service-graph-node-agent-badges"]');
    expect(badges.exists()).toBe(true);
    expect(badges.text()).toContain("prod");
    expect(
      wrapper.find('[data-test="service-graph-node-panel-facts"]').element.contains(badges.element),
    ).toBe(true);
    expect(wrapper.find(".o-drawer-stub-header").element.contains(badges.element)).toBe(false);
  });
});
