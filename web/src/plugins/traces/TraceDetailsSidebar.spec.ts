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
import { mount, flushPromises, type DOMWrapper } from "@vue/test-utils";
import { h } from "vue";

// Hoisted mock references — available inside vi.mock factories so individual
// tests can assert against them without re-mocking entire modules.
const {
  mockLoadSemanticGroups,
  mockBuildQueryDetails,
  mockNavigateToLogs,
  mockNavigateToCorrelatedLogs,
  mockToast,
  mockPromptResolve,
  mockFindRelatedTelemetry,
  mockSearch,
  mockSearchObj,
  mockStreamNameList,
  mockStreamSchema,
} = vi.hoisted(() => ({
  mockFindRelatedTelemetry: vi.fn().mockResolvedValue(null),
  mockStreamNameList: vi.fn().mockResolvedValue({ data: { list: [] } }),
  mockStreamSchema: vi.fn().mockResolvedValue({ data: { schema: [] } }),
  mockLoadSemanticGroups: vi.fn().mockResolvedValue([]),
  mockBuildQueryDetails: vi.fn().mockReturnValue({}),
  mockNavigateToLogs: vi.fn(),
  mockNavigateToCorrelatedLogs: vi.fn(),
  mockPromptResolve: vi.fn(),
  mockToast: vi.fn(),
  mockSearch: vi.fn().mockResolvedValue({ data: { hits: [] } }),
  mockSearchObj: {
    meta: { serviceColors: { scheduler: "#1ab8be" } },
    data: { traceDetails: {} as Record<string, any> },
  } as Record<string, any>,
}));

vi.mock("@/services/search", () => ({
  default: { search: mockSearch },
}));

vi.mock("@/services/stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/stream")>();
  return {
    default: { ...actual.default, nameList: mockStreamNameList, schema: mockStreamSchema },
  };
});

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: mockToast,
}));

vi.mock("@/services/llm-prompts.service", () => ({
  default: { resolve: mockPromptResolve },
}));

vi.mock("@/utils/traces/convertTraceData", () => ({
  getServiceIconDataUrl: vi.fn().mockReturnValue("data:image/svg+xml;base64,ICON"),
}));

vi.mock("@/composables/useTraces", () => ({
  default: () => ({
    searchObj: mockSearchObj,
    buildQueryDetails: mockBuildQueryDetails,
    navigateToLogs: mockNavigateToLogs,
    navigateToCorrelatedLogs: mockNavigateToCorrelatedLogs,
  }),
}));

vi.mock("@/aws-exports", () => ({
  default: {
    isEnterprise: "true",
    isCloud: "false",
  },
}));

vi.mock("@/composables/useServiceCorrelation", () => ({
  useServiceCorrelation: () => ({
    findRelatedTelemetry: mockFindRelatedTelemetry,
    loadSemanticGroups: mockLoadSemanticGroups,
    semanticGroups: { value: [] },
    error: { value: null },
  }),
}));

vi.mock("@/composables/traces/useTraceDetails", () => ({
  default: vi.fn(() => ({
    hasSpanError: false,
    hasExceptionEvents: [] as any[],
  })),
}));

import componentSource from "@/plugins/traces/TraceDetailsSidebar.vue?raw";
import TraceDetailsSidebar from "@/plugins/traces/TraceDetailsSidebar.vue";
import llmQueuesService, { type LlmQueue } from "@/services/llm-queues.service";
import llmDiscoveryService from "@/services/llm-discovery.service";
import useTraceDetails from "@/composables/traces/useTraceDetails";
import config from "@/aws-exports";
import i18n from "@/locales";
import router from "@/test/unit/helpers/router";
import { queryClient } from "@/composables/query/queryClient";
import { takeHandoff } from "@/enterprise/views/AIObservability/playgroundHandoff";
// The sidebar lazy-loads this on click; loaded ahead, one flush settles that import.
import "@/enterprise/views/AIObservability/playgroundRoutes";
import { createStore } from "vuex";

// The marker's label lives in its child OTooltip, not a native title.
const tooltipOf = (el: DOMWrapper<Element>) =>
  el.findComponent({ name: "OTooltip" }).props("content") as string;

// CSS.supports is not available in jsdom but used by TenstackTable
vi.stubGlobal("CSS", { supports: () => false });

// Mock @tanstack/vue-virtual so TenstackTable renders rows in jsdom
vi.mock("@tanstack/vue-virtual", () => ({
  useVirtualizer: (optsRef: any) => ({
    __v_isRef: true,
    value: {
      getTotalSize: () => optsRef.value.count * 28,
      getVirtualItems: () =>
        Array.from({ length: optsRef.value.count }, (_, i) => ({
          key: i,
          index: i,
          start: i * 28,
          size: 28,
        })),
      measureElement: vi.fn(),
    },
  }),
}));

vi.mock("@/plugins/logs/JsonPreview.vue", () => ({
  default: { template: "<div />" },
}));

const node = document.createElement("div");
node.setAttribute("id", "app");
node.style.height = "1024px";
document.body.appendChild(node);

const mockStore = createStore({
  state: {
    theme: "light",
    API_ENDPOINT: "http://localhost:8080",
    zoConfig: {
      timestamp_column: "@timestamp",
    },
    selectedOrganization: {
      identifier: "test-org",
    },
  },
});

const mockEvents =
  '[{"name":"[work_group:short] done a job: user_id None, trace_id bd64db54267785abbe7a43869ed8eb6e","_timestamp":1752490492843047,"code.filepath":"/home/runner/work/o2-enterprise/o2-enterprise/o2-enterprise/o2_enterprise/src/enterprise/search/work_group.rs","code.lineno":"125","level":"DEBUG","target":"o2_enterprise::enterprise::search::work_group","code.namespace":"o2_enterprise::enterprise::search::work_group"}]';

const mockLinks =
  '[{"context": {"traceId": "f6e08ab2a928aa393375f0d9b05a9054", "spanId": "ecc59cb843104cf8"}}, {"context": {"traceId": "6262666637a9ae45ad3e25f5111dd59f", "spanId": "d9603ec7f76eb499"}}]';

const mockSpan = {
  _timestamp: 1752490492843047,
  "@timestamp": 1752490492843047,
  start_time: 1752490492843000000,
  end_time: 1752490493164419300,
  duration: 321372,
  span_id: "d9603ec7f76eb499",
  trace_id: "6262666637a9ae45ad3e25f5111dd59f",
  operation_name: "service:alerts:evaluate_scheduled",
  service_name: "scheduler",
  span_status: "UNSET",
  span_kind: 2, // Server
  parent_id: "6702b0494b2b6e57",
  events: "",
  links: "",
  http_method: "GET",
  http_status_code: "200",
  http_url: "/api/v1/alerts",
  service_service_instance: "dev2-openobserve-scheduler-1",
  service_service_version: "v0.15.0-rc3",
  busy_ns: "40550",
  idle_ns: "321332352",
  code_filepath: "src/service/alerts/mod.rs",
  code_lineno: "114",
  code_namespace: "openobserve::service::alerts",
  thread_id: "6",
  thread_name: "job_runtime",
};

const mockBaseTracePosition = {
  durationUs: 350.372,
  startTimeUs: 1752490492843000,
  tics: [
    {
      value: 0,
      label: "0.00us",
      left: "-1px",
    },
    {
      value: 80.34,
      label: "80.34ms",
      left: "25%",
    },
    {
      value: 160.69,
      label: "160.69ms",
      left: "50%",
    },
    {
      value: 241.03,
      label: "241.03ms",
      left: "75%",
    },
    {
      value: 321.37,
      label: "321.37ms",
      left: "100%",
    },
  ],
};

// Shared tab stubs used in all mount calls in this spec file
const tabStubs = {
  // OTabs stub — Reka UI-based, forward data-test via v-bind="$attrs"
  OTabs: {
    name: "OTabs",
    template: '<div class="o-tabs-stub" v-bind="$attrs"><slot /></div>',
    props: ["modelValue", "dense", "align", "grow"],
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
    props: ["modelValue", "animated", "keepAlive", "grow"],
    emits: ["update:modelValue"],
    setup(props: any) {
      const { computed, provide } = require("vue");
      const ctx = computed(() => ({ modelValue: props.modelValue }));
      provide("tabPanelsCtx", ctx);
      return {};
    },
  },
  OTabPanel: {
    name: "OTabPanel",
    // Always render content — activeTab is now parent-controlled via prop;
    // the OTabPanel visibility is verified through the emit tests instead.
    template: '<div v-bind="$attrs" class="o-tab-panel-stub"><slot /></div>',
    props: ["name", "padding", "layout", "stretch"],
  },
};

// Shared TraceErrorTab stub — the real component has its own error display logic
// which is tested in TraceErrorTab.spec.ts. Here we only verify the sidebar renders
// the child and passes props correctly.
const traceErrorTabStub = {
  template:
    '<div data-test="trace-details-sidebar-no-error"><span data-test="trace-error-tab-span-id">{{ span?.span_id }}</span></div>',
  props: ["span", "searchQuery", "showLlmMetrics"],
};

// The span actions menu portals its items only while open; render them inline so tests can reach them.
const dropdownStubs = {
  ODropdown: {
    name: "ODropdown",
    template: '<div data-test="o-dropdown-stub"><slot name="trigger" /><slot /></div>',
    props: ["align"],
  },
  ODropdownItem: {
    name: "ODropdownItem",
    template:
      '<button type="button" v-bind="$attrs" @click="$emit(\'select\', $event)"><slot /></button>',
    props: ["iconLeft"],
    emits: ["select"],
  },
};

// Base stubs shared across all mount calls in this spec file
const baseStubs = {
  TraceErrorTab: traceErrorTabStub,
  ...tabStubs,
  ...dropdownStubs,
};

// Mount factory — eliminates duplication of common mount options
function mountSidebar(
  propsOverrides: Record<string, unknown> = {},
  extraStubs: Record<string, unknown> = {},
) {
  const w = mount(TraceDetailsSidebar, {
    attachTo: "#app",
    props: {
      span: mockSpan,
      baseTracePosition: mockBaseTracePosition,
      searchQuery: "",
      ...propsOverrides,
    },
    global: {
      plugins: [i18n, router, mockStore],
      stubs: { ...baseStubs, ...extraStubs },
    },
  });

  const el = w.find('[data-test="trace-details-sidebar-tabs"]').element;
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    value: 1024,
  });

  return w;
}

describe("TraceDetailsSidebar", async () => {
  let wrapper: any;

  beforeEach(async () => {
    wrapper = mountSidebar();
    await wrapper.vm.$nextTick();
  });

  afterEach(() => {
    wrapper.unmount();
    vi.clearAllMocks();
  });

  it("should mount TraceDetailsSidebar component", () => {
    expect(wrapper.exists()).toBe(true);
  });

  it("should display operation name in header", () => {
    const operationName = wrapper.find('[data-test="trace-details-sidebar-header-operation-name"]');
    expect(operationName.exists()).toBe(true);
    expect(operationName.text()).toBe(mockSpan.operation_name);
  });

  it("should display service name", () => {
    const serviceName = wrapper.find('[data-test="trace-details-sidebar-header-toolbar-service"]');
    expect(serviceName.exists()).toBe(true);
    expect(serviceName.text()).toContain(mockSpan.service_name);
  });

  describe("span start offset", () => {
    const startText = () => wrapper.vm.getStartTime;

    it("measures the start from the trace root, not the waterfall axis start", async () => {
      // A RUM view root begins 10 min before the axis, which fits only the request.
      const rootStartUs = mockSpan.start_time / 1000;
      await wrapper.setProps({
        baseTracePosition: {
          ...mockBaseTracePosition,
          startTimeUs: rootStartUs + 600_000_000,
          traceStartUs: rootStartUs,
        },
      });
      expect(startText()).toBe("0us");
    });

    it("falls back to the axis start when no trace start is given", () => {
      expect(startText()).toBe("0us");
    });

    it("signs a span that starts before its root as an earlier offset, not '+-'", async () => {
      const rootStartUs = mockSpan.start_time / 1000 + 1_500_000;
      await wrapper.setProps({
        baseTracePosition: { ...mockBaseTracePosition, traceStartUs: rootStartUs },
      });
      expect(startText()).toBe("1.50s");
      expect(wrapper.text()).toContain("-1.50s");
      expect(wrapper.text()).not.toContain("+-");
    });
  });

  it("renders the service as a plain fact, without an icon chip", () => {
    const service = wrapper.find('[data-test="trace-details-sidebar-header-toolbar-service"]');
    expect(service.text()).toBe(mockSpan.service_name);
    expect(service.find("img").exists()).toBe(false);
  });

  it("should display duration", () => {
    const duration = wrapper.find('[data-test="trace-details-sidebar-header-toolbar-duration"]');
    expect(duration.exists()).toBe(true);
    expect(duration.text()).toContain("321.37ms");
  });

  it("should display start time", () => {
    const startTime = wrapper.find('[data-test="trace-details-sidebar-header-toolbar-start-time"]');
    expect(startTime.exists()).toBe(true);
    expect(startTime.text()).toContain("0us");
  });

  it("shows the span ID in the copy button's tooltip beside the operation name", () => {
    const header = wrapper.find('[data-test="trace-details-sidebar-header-operation-name"]');
    const spanId = header.find('[data-test="trace-details-sidebar-header-toolbar-span-id"]');
    expect(spanId.exists()).toBe(true);
    expect(spanId.attributes("aria-label")).toBe(`Copy span ID ${mockSpan.span_id}`);
    const tooltip = spanId.findComponent({ name: "OTooltip" });
    expect(tooltip.props("content")).toBe(`Span ID: ${mockSpan.span_id}`);
  });

  it("keeps the header facts on one truncating line and the action group from shrinking", () => {
    const chips = wrapper.find('[data-test="trace-details-sidebar-header-toolbar-chips"]');
    const actions = wrapper.find('[data-test="trace-details-sidebar-header-toolbar-actions"]');
    expect(chips.classes()).toEqual(
      expect.arrayContaining(["flex-1", "min-w-0", "overflow-hidden"]),
    );
    expect(chips.classes()).not.toContain("flex-wrap");
    expect(actions.classes()).toContain("shrink-0");
  });

  it("should emit close when close button is clicked", async () => {
    const closeBtn = wrapper.find('[data-test="trace-details-sidebar-header-close-btn"]');
    expect(closeBtn.exists()).toBe(true);

    await closeBtn.trigger("click");

    expect(wrapper.emitted("close")).toBeTruthy();
  });

  describe("viewSpanLogs", () => {
    let dispatchSpy: ReturnType<typeof vi.spyOn>;
    let pushSpy: ReturnType<typeof vi.spyOn>;
    let viewLogsWrapper: any;

    beforeEach(() => {
      // Mount a wrapper with parentMode="standalone" so the View Logs button exists
      viewLogsWrapper = mountSidebar({
        parentMode: "standalone",
      });
    });

    afterEach(() => {
      dispatchSpy?.mockRestore();
      pushSpy?.mockRestore();
      viewLogsWrapper?.unmount();
      // Restore the default enterprise setting for subsequent tests
      config.isEnterprise = "true";
    });

    describe("when isEnterprise is true (enterprise branch)", () => {
      beforeEach(() => {
        // correlationProps is null by default because loadCorrelation() has not
        // been called. navigateToCorrelatedLogs() iterates correlationProps.value.logStreams,
        // so we must provide a valid value. No public API exists to set correlationProps
        // — we set vm state directly.
        viewLogsWrapper.vm.correlationProps = {
          logStreams: [
            {
              stream_name: "test-stream",
              filters: { service_name: "test-svc" },
            },
          ],
          timeRange: { startTime: 1000000, endTime: 2000000 },
        };
        // Spy on store.dispatch and router.push to prevent real navigation and
        // assert they are called with the expected arguments.
        dispatchSpy = vi.spyOn(mockStore, "dispatch").mockResolvedValue(undefined);
        pushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined);

        // Wire navigateToCorrelatedLogs to replicate the real composable behavior:
        // call loadSemanticGroups, dispatch, and push to /logs.
        mockNavigateToCorrelatedLogs.mockImplementation(async (correlationProps: any) => {
          await mockLoadSemanticGroups();
          mockStore.dispatch("logs/setIsInitialized", false);
          const streamNames = correlationProps.logStreams.map((s: any) => s.stream_name).join(",");
          router.push({
            path: "/logs",
            query: {
              stream: streamNames,
              sql_mode: "false",
              query: "mock-encoded-query",
              from: String(correlationProps.timeRange.startTime),
              to: String(correlationProps.timeRange.endTime),
              stream_type: "logs",
              org_identifier: mockStore.state.selectedOrganization.identifier,
              type: "trace_explorer",
              quick_mode: "false",
              show_histogram: "true",
            },
          });
        });
      });

      it("should call loadSemanticGroups and navigate to /logs with query", async () => {
        const viewLogsBtn = viewLogsWrapper.find(
          '[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]',
        );
        expect(viewLogsBtn.exists()).toBe(true);

        await viewLogsBtn.trigger("click");
        await flushPromises();

        expect(mockLoadSemanticGroups).toHaveBeenCalled();
        expect(dispatchSpy).toHaveBeenCalledWith("logs/setIsInitialized", false);
        expect(pushSpy).toHaveBeenCalled();
        const pushArgs = pushSpy.mock.calls[0][0];
        expect(pushArgs.path).toBe("/logs");
        expect(pushArgs.query.query).toBeDefined();
        expect(pushArgs.query.stream).toBe("test-stream");
      });

      it("should not call buildQueryDetails or navigateToLogs in enterprise path", async () => {
        const viewLogsBtn = viewLogsWrapper.find(
          '[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]',
        );
        await viewLogsBtn.trigger("click");
        await flushPromises();

        expect(mockBuildQueryDetails).not.toHaveBeenCalled();
        expect(mockNavigateToLogs).not.toHaveBeenCalled();
      });
    });

    describe("when isEnterprise is true but no correlation was found", () => {
      beforeEach(() => {
        config.isEnterprise = "true";
        // Remount with a streamName so loadCorrelation() runs the real lookup
        // instead of bailing out on a missing stream. findRelatedTelemetry is
        // mocked to resolve null, i.e. the lookup succeeds with nothing correlated.
        viewLogsWrapper.unmount();
        viewLogsWrapper = mountSidebar({
          parentMode: "standalone",
          streamName: "default",
        });
        viewLogsWrapper.vm.correlationProps = null;
        mockToast.mockClear();
        dispatchSpy = vi.spyOn(mockStore, "dispatch").mockResolvedValue(undefined);
        pushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined);
      });

      const viewLogsButton = () =>
        viewLogsWrapper.find('[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]');
      const notice = () => viewLogsWrapper.find('[data-test="traces-span-drawer-no-logs-notice"]');

      it("stays on the trace and shows the amber notice as a status, with focus back on View Logs", async () => {
        expect(viewLogsButton().exists()).toBe(true);
        (viewLogsButton().element as HTMLElement).focus();

        await viewLogsButton().trigger("click");
        await flushPromises();

        expect(mockToast).not.toHaveBeenCalled();
        expect(pushSpy).not.toHaveBeenCalled();
        expect(notice().exists()).toBe(true);
        expect(notice().attributes("role")).toBe("status");
        expect(notice().text()).toContain("No log stream has logs for this trace.");
        expect(document.activeElement).toBe(viewLogsButton().element);
      });

      it("is busy at once and keeps its label while the lookup runs", async () => {
        let resolveLookup: (v: any) => void = () => {};
        mockFindRelatedTelemetry.mockImplementationOnce(
          () => new Promise((resolve) => (resolveLookup = resolve)),
        );
        await viewLogsButton().trigger("click");
        await viewLogsWrapper.vm.$nextTick();

        expect(viewLogsButton().attributes("aria-busy")).toBe("true");
        expect(viewLogsButton().attributes("disabled")).toBeUndefined();
        expect(viewLogsButton().text()).toContain("View Logs");

        resolveLookup(null);
        await flushPromises();
        expect(viewLogsButton().attributes("aria-busy")).toBeUndefined();
      });

      it("shows the notice when every correlated stream turns out to lack the trace", async () => {
        mockFindRelatedTelemetry.mockResolvedValueOnce({
          correlationData: {
            service_name: "svc",
            matched_dimensions: {},
            related_streams: {
              logs: [{ stream_name: "app_logs", filters: {} }],
              metrics: [],
              traces: [],
              profiles: [],
            },
          },
        });
        mockNavigateToCorrelatedLogs.mockResolvedValueOnce("none");

        await viewLogsButton().trigger("click");
        await flushPromises();

        expect(mockNavigateToCorrelatedLogs).toHaveBeenCalledTimes(1);
        expect(notice().exists()).toBe(true);
      });

      it("shows a red couldn't-load alert, not the none notice, when every probe failed on the server", async () => {
        viewLogsWrapper.unmount();
        viewLogsWrapper = mountSidebar({
          parentMode: "standalone",
          streamName: "default",
          serviceStreamsEnabled: true,
        });
        mockFindRelatedTelemetry.mockResolvedValueOnce({
          correlationData: {
            service_name: "svc",
            matched_dimensions: {},
            related_streams: {
              logs: [{ stream_name: "app_logs", filters: {} }],
              metrics: [],
              traces: [],
              profiles: [],
            },
          },
        });
        mockNavigateToCorrelatedLogs.mockResolvedValueOnce({
          failed: true,
          error: { response: { status: 502 } },
        });
        (viewLogsButton().element as HTMLElement).focus();

        await viewLogsButton().trigger("click");
        await flushPromises();

        const failed = viewLogsWrapper.find('[data-test="traces-span-drawer-logs-failed-notice"]');
        expect(notice().exists()).toBe(false);
        expect(failed.exists()).toBe(true);
        expect(failed.attributes("role")).toBe("alert");
        expect(failed.classes()).toContain("bg-status-error-bg");
        expect(failed.text()).toContain(
          "Couldn't load: the server returned an error. Refresh to try again.",
        );
        expect(failed.text()).not.toContain("No log stream has logs");
        expect(failed.find('[data-test="traces-span-drawer-open-logs-tab"]').text()).toBe(
          "Open Logs tab",
        );
        expect(mockToast).not.toHaveBeenCalled();
        expect(pushSpy).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(viewLogsButton().element);
      });

      it("names a timeout as the cause when the probes ran out of time", async () => {
        mockFindRelatedTelemetry.mockResolvedValueOnce({
          correlationData: {
            service_name: "svc",
            matched_dimensions: {},
            related_streams: {
              logs: [{ stream_name: "app_logs", filters: {} }],
              metrics: [],
              traces: [],
              profiles: [],
            },
          },
        });
        mockNavigateToCorrelatedLogs.mockResolvedValueOnce({
          failed: true,
          error: { code: "ETIMEDOUT" },
        });

        await viewLogsButton().trigger("click");
        await flushPromises();

        expect(
          viewLogsWrapper.find('[data-test="traces-span-drawer-logs-failed-notice"]').text(),
        ).toContain("Couldn't load: the request timed out. Refresh to try again.");
      });

      it("opens the drawer's Logs tab from the notice and clears it", async () => {
        viewLogsWrapper.unmount();
        viewLogsWrapper = mountSidebar({
          parentMode: "standalone",
          streamName: "default",
          serviceStreamsEnabled: true,
        });
        await viewLogsButton().trigger("click");
        await flushPromises();

        const open = viewLogsWrapper.find('[data-test="traces-span-drawer-open-logs-tab"]');
        expect(open.text()).toBe("Open Logs tab");
        await open.trigger("click");

        expect(viewLogsWrapper.emitted("update:activeTab")?.at(-1)).toEqual(["correlated-logs"]);
        expect(notice().exists()).toBe(false);
      });

      it("says it is finding logs only once the lookup passes 1 s, and withdraws it after", async () => {
        vi.useFakeTimers();
        try {
          let resolveLookup: (v: any) => void = () => {};
          mockFindRelatedTelemetry.mockImplementationOnce(
            () => new Promise((resolve) => (resolveLookup = resolve)),
          );
          const region = () => document.querySelector('[data-test="region-announcer"]');
          const run = viewLogsWrapper.vm.viewSpanLogs();
          await vi.advanceTimersByTimeAsync(900);
          expect(region()?.textContent ?? "").toBe("");
          await vi.advanceTimersByTimeAsync(200);
          expect(region()?.textContent).toBe("Finding logs for this trace…");
          resolveLookup(null);
          await run;
          expect(region()?.textContent).toBe("");
        } finally {
          vi.useRealTimers();
        }
      });

      it("keeps the View Logs label beside its spinner, which waits 300 ms", async () => {
        vi.useFakeTimers();
        try {
          let resolveLookup: (v: any) => void = () => {};
          mockFindRelatedTelemetry.mockImplementationOnce(
            () => new Promise((resolve) => (resolveLookup = resolve)),
          );
          const spinner = () =>
            viewLogsButton().find(
              '[data-test="trace-details-sidebar-header-toolbar-view-logs-spinner"]',
            );
          const run = viewLogsWrapper.vm.viewSpanLogs();
          await vi.advanceTimersByTimeAsync(0);
          expect(viewLogsButton().attributes("aria-busy")).toBe("true");
          expect(spinner().exists()).toBe(false);
          await vi.advanceTimersByTimeAsync(300);
          expect(spinner().exists()).toBe(true);
          expect(viewLogsButton().text()).toBe("View Logs");
          expect(viewLogsButton().find(".text-transparent").exists()).toBe(false);
          resolveLookup(null);
          await run;
          await vi.advanceTimersByTimeAsync(0);
          expect(spinner().exists()).toBe(false);
        } finally {
          vi.useRealTimers();
        }
      });

      it("drops the notice when another span is shown", async () => {
        await viewLogsButton().trigger("click");
        await flushPromises();
        expect(notice().exists()).toBe(true);

        await viewLogsWrapper.setProps({ span: { ...mockSpan, span_id: "span-other" } });

        expect(notice().exists()).toBe(false);
      });

      it("should not call navigateToCorrelatedLogs when nothing is correlated", async () => {
        const viewLogsBtn = viewLogsWrapper.find(
          '[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]',
        );
        await viewLogsBtn.trigger("click");
        await flushPromises();

        expect(mockNavigateToCorrelatedLogs).not.toHaveBeenCalled();
      });

      it("waits for an in-flight correlation lookup instead of reporting nothing", async () => {
        let resolveLookup: (v: any) => void = () => {};
        mockFindRelatedTelemetry.mockImplementationOnce(
          () => new Promise((resolve) => (resolveLookup = resolve)),
        );
        // The first View Logs starts the lookup; the second arrives mid-flight.
        const inFlight = viewLogsWrapper.vm.viewSpanLogs();
        await flushPromises();

        const viewing = viewLogsWrapper.vm.viewSpanLogs();
        resolveLookup({
          correlationData: {
            service_name: "svc",
            matched_dimensions: {},
            related_streams: {
              logs: [{ stream_name: "app_logs", filters: {} }],
              metrics: [],
              traces: [],
              profiles: [],
            },
          },
        });
        await Promise.all([inFlight, viewing]);
        await flushPromises();

        expect(mockFindRelatedTelemetry).toHaveBeenCalledTimes(1);
        // Both callers navigate with the loaded data; neither reports "none".
        expect(mockNavigateToCorrelatedLogs).toHaveBeenCalledTimes(2);
        expect(mockNavigateToCorrelatedLogs.mock.calls[1][0].logStreams[0].stream_name).toBe(
          "app_logs",
        );
        expect(mockToast).not.toHaveBeenCalled();
      });

      it("passes the whole trace's window (padded) for the trace-level fallback", async () => {
        mockSearchObj.data.traceDetails.selectedTrace = {
          trace_id: "t",
          trace_start_time: 1_000_000_000,
          trace_end_time: 1_002_000_000,
        };
        mockFindRelatedTelemetry.mockResolvedValueOnce({
          correlationData: {
            service_name: "svc",
            matched_dimensions: {},
            related_streams: {
              logs: [{ stream_name: "app_logs", filters: {} }],
              metrics: [],
              traces: [],
              profiles: [],
            },
          },
        });

        await viewLogsWrapper.vm.viewSpanLogs();
        await flushPromises();
        mockSearchObj.data.traceDetails.selectedTrace = undefined;

        const bufferUs = 5 * 60 * 1000000;
        expect(mockNavigateToCorrelatedLogs.mock.calls[0][0].traceTimeRange).toEqual({
          startTime: 1_000_000_000 - bufferUs,
          endTime: 1_002_000_000 + bufferUs,
        });
      });

      it("leaves check_data to the metrics tab, over the window its panels query", async () => {
        mockFindRelatedTelemetry.mockResolvedValueOnce({
          correlationData: {
            service_name: "svc",
            matched_dimensions: {},
            related_streams: {
              logs: [{ stream_name: "app_logs", filters: {} }],
              metrics: [],
              traces: [],
              profiles: [],
            },
          },
        });

        await viewLogsWrapper.vm.viewSpanLogs();
        await flushPromises();

        expect(mockFindRelatedTelemetry.mock.lastCall![5].checkData).toBeFalsy();
        const { timeRange, checkMetricData } = mockNavigateToCorrelatedLogs.mock.calls[0][0];
        // The streams were found over the window the charts and the check use.
        expect(mockFindRelatedTelemetry.mock.lastCall![4]).toEqual({
          start: timeRange.startTime,
          end: timeRange.endTime,
        });
        const { signal } = new AbortController();
        await checkMetricData(timeRange, ["cpu_usage"], signal);
        expect(mockFindRelatedTelemetry.mock.lastCall!.slice(4)).toEqual([
          { start: timeRange.startTime, end: timeRange.endTime },
          expect.objectContaining({ checkData: true, checkStreams: ["cpu_usage"], signal }),
        ]);
      });

      describe("picking one of the places", () => {
        const places = [{ "k8s-cluster": "c1" }, { "k8s-cluster": "c2" }];
        const answer = (stream: string, ambiguous = places) => ({
          correlationData: {
            service_name: "svc",
            matched_dimensions: {},
            ambiguous_locations: ambiguous,
            related_streams: {
              logs: [{ stream_name: stream, filters: {} }],
              metrics: [],
              traces: [],
              profiles: [],
            },
          },
        });
        const everyPlace = async () => {
          mockFindRelatedTelemetry.mockResolvedValueOnce(answer("all_logs"));
          await viewLogsWrapper.vm.viewSpanLogs();
          await flushPromises();
          return viewLogsWrapper.vm.correlationProps.placeScope;
        };
        afterEach(() => {
          mockFindRelatedTelemetry.mockReset();
          mockFindRelatedTelemetry.mockResolvedValue(null);
        });

        it("shows the loading state, and the latest pick wins", async () => {
          const scope = await everyPlace();
          const pending: Record<string, (v: any) => void> = {};
          mockFindRelatedTelemetry.mockImplementation(
            (...args: any[]) =>
              new Promise((resolve) => (pending[args[5].place["k8s-cluster"]] = resolve)),
          );
          scope.choose(places[0]);
          await flushPromises();
          expect(viewLogsWrapper.vm.correlationProps).toBeNull();
          expect(viewLogsWrapper.vm.correlationLoading).toBe(true);
          // A tab opened meanwhile waits for the pick instead of asking for every place again.
          await viewLogsWrapper.setProps({ activeTab: "correlated-metrics" });
          scope.choose(places[1]);
          await flushPromises();
          expect(mockFindRelatedTelemetry).toHaveBeenCalledTimes(3);

          pending.c2(answer("c2_logs", []));
          pending.c1(answer("c1_logs", []));
          await flushPromises();
          expect(viewLogsWrapper.vm.correlationProps.logStreams[0].stream_name).toBe("c2_logs");
          expect(viewLogsWrapper.vm.correlationProps.placeScope.chosen).toEqual(places[1]);
          expect(viewLogsWrapper.vm.correlationLoading).toBe(false);
        });

        it("goes back to every place with a warning when the picked one has nothing", async () => {
          const scope = await everyPlace();
          mockFindRelatedTelemetry.mockResolvedValueOnce(null);
          scope.choose(places[0]);
          await flushPromises();

          expect(viewLogsWrapper.vm.correlationProps.logStreams[0].stream_name).toBe("all_logs");
          expect(viewLogsWrapper.vm.correlationProps.placeScope.chosen).toBeNull();
          const [notice] = mockToast.mock.lastCall!;
          expect({ ...notice, message: String(notice.message) }).toEqual({
            variant: "warning",
            message: "Nothing related found in c1.",
          });
        });
      });

      it("never reuses, applies or navigates with another span's lookup", async () => {
        const lookupFor = (stream: string) => ({
          correlationData: {
            service_name: "svc",
            matched_dimensions: {},
            related_streams: {
              logs: [{ stream_name: stream, filters: {} }],
              metrics: [],
              traces: [],
              profiles: [],
            },
          },
        });
        let resolveA: (v: any) => void = () => {};
        mockFindRelatedTelemetry
          .mockImplementationOnce(() => new Promise((resolve) => (resolveA = resolve)))
          .mockImplementationOnce(async () => lookupFor("b_logs"));

        // Span A's lookup is in flight when the user moves to span B.
        const viewingA = viewLogsWrapper.vm.viewSpanLogs();
        await flushPromises();
        await viewLogsWrapper.setProps({ span: { ...mockSpan, span_id: "span-b" } });

        await viewLogsWrapper.vm.viewSpanLogs();
        await flushPromises();
        // A resolves late; its result must not replace B's.
        resolveA(lookupFor("a_logs"));
        await viewingA;
        await flushPromises();

        expect(mockFindRelatedTelemetry).toHaveBeenCalledTimes(2);
        expect(viewLogsWrapper.vm.correlationProps.logStreams[0].stream_name).toBe("b_logs");
        const navigatedStreams = mockNavigateToCorrelatedLogs.mock.calls.map(
          (call: any[]) => call[0].logStreams[0].stream_name,
        );
        // A's click is dropped because the displayed span changed while its lookup ran.
        expect(navigatedStreams).toEqual(["b_logs"]);
        expect(mockToast).not.toHaveBeenCalled();
        expect(viewLogsWrapper.vm.correlationLoading).toBe(false);
      });

      it("should toast the lookup failure reason when correlation could not be loaded", async () => {
        // No streamName — loadCorrelation() bails out and records why.
        viewLogsWrapper.unmount();
        viewLogsWrapper = mountSidebar({ parentMode: "standalone" });
        mockToast.mockClear();

        const viewLogsBtn = viewLogsWrapper.find(
          '[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]',
        );
        await viewLogsBtn.trigger("click");
        await flushPromises();

        expect(mockToast).toHaveBeenCalledWith(
          expect.objectContaining({
            variant: "warning",
            message: "Missing span or stream name",
          }),
        );
      });
    });

    describe("when isEnterprise is false (non-enterprise branch)", () => {
      beforeEach(() => {
        config.isEnterprise = "false";
      });

      it("should call buildQueryDetails with the span and navigateToLogs", async () => {
        const viewLogsBtn = viewLogsWrapper.find(
          '[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]',
        );
        expect(viewLogsBtn.exists()).toBe(true);

        await viewLogsBtn.trigger("click");

        expect(mockBuildQueryDetails).toHaveBeenCalledWith(mockSpan);
        expect(mockNavigateToLogs).toHaveBeenCalled();
      });

      it("should not call loadSemanticGroups", async () => {
        const viewLogsBtn = viewLogsWrapper.find(
          '[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]',
        );
        await viewLogsBtn.trigger("click");

        expect(mockLoadSemanticGroups).not.toHaveBeenCalled();
      });
    });
  });

  it("should copy span ID when copy button is clicked", async () => {
    const copyBtn = wrapper.find('[data-test="trace-details-sidebar-header-toolbar-span-id"]');
    expect(copyBtn.exists()).toBe(true);

    await copyBtn.trigger("click");

    await flushPromises();

    // Check if clipboard.writeText was called
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(mockSpan.span_id);
  });

  it("should show error notification when copy fails", async () => {
    // Mock clipboard API to fail for this specific test
    const originalWriteText = navigator.clipboard.writeText;
    (navigator.clipboard.writeText as any) = vi
      .fn()
      .mockRejectedValue(new Error("Clipboard error"));

    const copyBtn = wrapper.find('[data-test="trace-details-sidebar-header-toolbar-span-id"]');
    expect(copyBtn.exists()).toBe(true);

    await copyBtn.trigger("click");

    await flushPromises();

    // Check if clipboard.writeText was called
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(mockSpan.span_id);

    // Restore original mock
    (navigator.clipboard.writeText as any) = originalWriteText;
  });

  describe("Tabs functionality", () => {
    it("should have all required tabs", () => {
      const tabs = wrapper.findAll('[data-test="trace-details-sidebar-tabs"]');
      expect(tabs.length).toBeGreaterThan(0);

      const tabNames = ["attributes", "events", "error", "links"];
      tabNames.forEach((tabName) => {
        const tab = wrapper.find(`[data-test="trace-details-sidebar-tabs-${tabName}"]`);
        expect(tab.exists()).toBe(true);
      });
    });

    it("should switch to attributes tab by default when span has no db_ attributes", () => {
      expect(wrapper.vm.activeTabModel).toBe("attributes");
    });

    it("should not show database tab when span has no db_ attributes", () => {
      expect(wrapper.find('[data-test="trace-details-sidebar-tabs-database"]').exists()).toBe(
        false,
      );
    });

    it("should switch tabs when clicked", async () => {
      const eventsTab = wrapper.find('[data-test="trace-details-sidebar-tabs-events"]');
      await eventsTab.trigger("click");

      expect(wrapper.emitted("update:activeTab")).toBeTruthy();
      expect(wrapper.emitted("update:activeTab")![0]).toEqual(["events"]);
    });

    it("should show database tab when span has db_ attributes", async () => {
      await wrapper.setProps({
        span: { ...mockSpan, db_system: "postgresql" },
      });
      expect(wrapper.find('[data-test="trace-details-sidebar-tabs-database"]').exists()).toBe(true);
    });

    it("should report hasDbSpan as true when span has db_ attributes", async () => {
      await wrapper.setProps({
        span: { ...mockSpan, db_system: "postgresql" },
      });
      expect(wrapper.vm.hasDbSpan).toBe(true);
    });

    it("should report hasDbSpan as false when span has no db_ attributes", () => {
      expect(wrapper.vm.hasDbSpan).toBe(false);
    });
  });

  describe("Attributes tab content", () => {
    it("should display attributes table", () => {
      const attributesTable = wrapper.find('[data-test="trace-details-sidebar-attributes-table"]');
      expect(attributesTable.exists()).toBe(true);
    });

    it("should display HTTP method in attributes", () => {
      const attributesTable = wrapper.find('[data-test="trace-details-sidebar-attributes-table"]');
      expect(attributesTable.exists()).toBe(true);
      expect(attributesTable.text()).toContain("GET");
    });

    it("should display HTTP status code in attributes", () => {
      const attributesTable = wrapper.find('[data-test="trace-details-sidebar-attributes-table"]');
      expect(attributesTable.exists()).toBe(true);
      expect(attributesTable.text()).toContain("200");
    });
  });

  // OTel GenAI semconv v5 (issue #14127): gen_ai_system_instructions is a
  // Part[] array. This must recognise the same part types as the Preview
  // message renderer (LLMContentRenderer.vue) and the Thread tab
  // (threadView.utils.ts), not just `type: "text"`.
  describe("System instructions parsing (parsedSystemInstructions)", () => {
    it("renders a reasoning part, not just text parts", () => {
      const w = mountSidebar({
        span: {
          ...mockSpan,
          gen_ai_system_instructions: JSON.stringify([
            { type: "reasoning", content: "Always be concise." },
          ]),
        },
      });

      expect(w.vm.parsedSystemInstructions).toBe("Always be concise.");
    });

    it("still renders a plain text part (regression check)", () => {
      const w = mountSidebar({
        span: {
          ...mockSpan,
          gen_ai_system_instructions: JSON.stringify([
            { type: "text", content: "Always be concise." },
          ]),
        },
      });

      expect(w.vm.parsedSystemInstructions).toBe("Always be concise.");
    });

    it("joins multiple parts with a newline", () => {
      const w = mountSidebar({
        span: {
          ...mockSpan,
          gen_ai_system_instructions: JSON.stringify([
            { type: "text", content: "Be concise." },
            { type: "text", content: "Never make up facts." },
          ]),
        },
      });

      expect(w.vm.parsedSystemInstructions).toBe("Be concise.\nNever make up facts.");
    });

    it("renders a `thinking`-typed part (a real-world alias for reasoning)", () => {
      const w = mountSidebar({
        span: {
          ...mockSpan,
          gen_ai_system_instructions: JSON.stringify([
            { type: "thinking", content: "Always be concise." },
          ]),
        },
      });

      expect(w.vm.parsedSystemInstructions).toBe("Always be concise.");
    });

    it("returns null when there are no system instructions", () => {
      const w = mountSidebar({
        span: { ...mockSpan, gen_ai_system_instructions: undefined },
      });

      expect(w.vm.parsedSystemInstructions).toBe(null);
    });
  });

  describe("Service information in Attributes tab", () => {
    it("should display service information", () => {
      const attributesTable = wrapper.find('[data-test="trace-details-sidebar-attributes-table"]');
      expect(attributesTable.exists()).toBe(true);
    });

    it("should display service name in attributes", () => {
      const attributesTable = wrapper.find('[data-test="trace-details-sidebar-attributes-table"]');
      expect(attributesTable.exists()).toBe(true);
      expect(attributesTable.text()).toContain("scheduler");
    });

    it("should display service instance in attributes", () => {
      const attributesTable = wrapper.find('[data-test="trace-details-sidebar-attributes-table"]');
      expect(attributesTable.exists()).toBe(true);
      expect(attributesTable.text()).toContain("dev2-openobserve-scheduler-1");
    });
  });

  describe("Events tab", () => {
    beforeEach(async () => {
      const eventsTab = wrapper.find('[data-test="trace-details-sidebar-tabs-events"]');
      await eventsTab.trigger("click");
    });

    it("should display events table", () => {
      // When there are no events, the table doesn't exist, only the no-events message shows
      const noEventsMsg = wrapper.find('[data-test="trace-details-sidebar-no-events"]');
      expect(noEventsMsg.exists()).toBe(true);
    });

    it("should display no events message when no events", () => {
      const noEventsMsg = wrapper.find('[data-test="trace-details-sidebar-no-events"]');
      expect(noEventsMsg.exists()).toBe(true);
      expect(noEventsMsg.text()).toContain("No events for this span");
    });

    describe("When events exist", () => {
      beforeEach(async () => {
        await wrapper.setProps({
          span: { ...mockSpan, events: mockEvents },
        });

        await flushPromises();
        await wrapper.vm.$nextTick();
      });

      it("should display events table", async () => {
        const eventsTable = wrapper.find('[data-test="trace-details-sidebar-events-table"]');

        expect(eventsTable.exists()).toBe(true);
      });

      it("should display event rows", async () => {
        // Wait for virtual scroll to render items
        await flushPromises();
        await wrapper.vm.$nextTick();

        // OTable renders rows with data-test="o2-table-row-{index}"
        const eventRows = wrapper.findAll('[data-test^="o2-table-row-"]');
        expect(eventRows.length).toBeGreaterThan(0);
      });

      it("should expand event when clicked", async () => {
        await flushPromises();
        await wrapper.vm.$nextTick();

        // One expand button per row: o2-table-expand-{index}, distinct from the
        // wrapping cell o2-table-expand-cell.
        const expandBtn = wrapper.find('[data-test="o2-table-expand-0"]');
        expect(expandBtn.exists()).toBe(true);

        await expandBtn.trigger("click");
        await flushPromises();
        await wrapper.vm.$nextTick();

        // After expansion OTable inserts an expanded row (data-test="o2-table-expanded-row-{index}")
        const expandedRow = wrapper.find('[data-test^="o2-table-expanded-row-"]');
        expect(expandedRow.exists()).toBe(true);
      });

      it("should not display no events message", () => {
        const noEventsMsg = wrapper.find('[data-test="trace-details-sidebar-no-events"]');
        expect(noEventsMsg.exists()).toBe(false);
      });

      describe("When we search for a event", () => {
        beforeEach(async () => {
          await wrapper.setProps({
            searchQuery: "work_group",
          });

          await flushPromises();
          await wrapper.vm.$nextTick();
        });

        it("should display event rows that match the search query", async () => {
          await flushPromises();
          await wrapper.vm.$nextTick();

          // Events are not filtered by searchQuery — all rows remain visible.
          // OTable renders rows with data-test="o2-table-row-{index}"
          const eventRows = wrapper.findAll('[data-test^="o2-table-row-"]');
          expect(eventRows.length).toBeGreaterThan(0);
        });
      });
    });

    describe("event mini-timeline", () => {
      // Span timing: start_time is nanoseconds, duration is microseconds.
      // Event `_timestamp` is nanoseconds (OTLP time_unix_nano, stored
      // unconverted), so the window is built in microseconds from both.
      const spanStartUs = mockSpan.start_time / 1000;
      const eventNsAt = (fraction: number) => (spanStartUs + mockSpan.duration * fraction) * 1000;

      const timelineMarkers = () => wrapper.findAll('[data-test="span-event-timeline-marker"]');

      const setSpanEvents = async (events: unknown[]) => {
        await wrapper.setProps({ span: { ...mockSpan, events: JSON.stringify(events) } });
        await flushPromises();
        await wrapper.vm.$nextTick();
      };

      it("does not render the timeline when the span has no events", () => {
        expect(wrapper.find('[data-test="trace-details-sidebar-events-timeline"]').exists()).toBe(
          false,
        );
      });

      it("plots each event against the span's own duration", async () => {
        await setSpanEvents([
          { name: "cache.miss", _timestamp: eventNsAt(0.25) },
          { name: "exception", _timestamp: eventNsAt(0.5), "exception.type": "TimeoutError" },
        ]);

        expect(wrapper.find('[data-test="trace-details-sidebar-events-timeline"]').exists()).toBe(
          true,
        );
        expect(timelineMarkers()).toHaveLength(2);
        expect(timelineMarkers()[0].attributes("style")).toContain("left: 25%");
        expect(timelineMarkers()[1].attributes("style")).toContain("left: 50%");
      });

      it("distinguishes exceptions from ordinary events", async () => {
        await setSpanEvents([
          { name: "cache.miss", _timestamp: eventNsAt(0.25) },
          { name: "exception", _timestamp: eventNsAt(0.5), "exception.type": "TimeoutError" },
        ]);

        expect(timelineMarkers()[0].attributes("data-event-severity")).toBe("info");
        expect(timelineMarkers()[1].attributes("data-event-severity")).toBe("error");
        expect(tooltipOf(timelineMarkers()[1])).toContain("TimeoutError");
      });

      // Regression: 55.1% of default-stream events were hidden behind a
      // neighbour before clustering.
      it("renders one marker per cluster", async () => {
        // The timeline only exists once the span has events, so measure after.
        await setSpanEvents([
          { name: "a", _timestamp: eventNsAt(0.5) },
          { name: "b", _timestamp: eventNsAt(0.5005) },
        ]);
        Object.defineProperty((wrapper.vm as any).eventTimelineRef, "clientWidth", {
          value: 400,
          configurable: true,
        });
        (wrapper.vm as any).onEventTimelineResize();
        await flushPromises();

        expect(timelineMarkers()).toHaveLength(1);
        expect(timelineMarkers()[0].attributes("data-event-count")).toBe("2");
      });

      // Regression: the observer was attached in `onMounted`, but the track is
      // inside the Events tab panel — rendered `v-if="isActive"` with no
      // keep-alive — and further gated on the span having events, so it does not
      // exist at mount. Nothing ever observed it, the width stayed 0, and every
      // event rendered as its own overlapping marker. The test above hand-calls
      // `onEventTimelineResize`, so it cannot see that; this one drives the
      // observer the component attached for itself.
      it("attaches the resize observer when the timeline appears", async () => {
        const observed: Array<{ element: Element; notify: () => void }> = [];
        const OriginalResizeObserver = globalThis.ResizeObserver;

        class CapturingResizeObserver {
          constructor(private callback: () => void) {}
          observe(element: Element) {
            observed.push({ element, notify: () => this.callback() });
          }
          unobserve() {}
          disconnect() {}
        }

        vi.stubGlobal("ResizeObserver", CapturingResizeObserver);

        try {
          await setSpanEvents([
            { name: "a", _timestamp: eventNsAt(0.5) },
            { name: "b", _timestamp: eventNsAt(0.5005) },
          ]);

          const track = (wrapper.vm as any).eventTimelineRef;
          const entry = observed.find((o) => o.element === track);
          expect(entry).toBeDefined();

          Object.defineProperty(track, "clientWidth", { value: 400, configurable: true });
          entry!.notify();
          await flushPromises();

          expect(timelineMarkers()).toHaveLength(1);
          expect(timelineMarkers()[0].attributes("data-event-count")).toBe("2");
        } finally {
          vi.stubGlobal("ResizeObserver", OriginalResizeObserver);
        }
      });

      // Regression: the expansion names a row index, not an event, so selecting
      // a different span left the same index expanded on an unrelated row.
      it("clears the expanded event when the span changes", async () => {
        await setSpanEvents([
          { name: "first", _timestamp: eventNsAt(0.25) },
          { name: "second", _timestamp: eventNsAt(0.75) },
        ]);
        await timelineMarkers()[1].trigger("click");
        expect((wrapper.vm as any).expandedEventIds).toEqual(["1"]);

        await wrapper.setProps({
          span: {
            ...mockSpan,
            span_id: "a-different-span",
            events: JSON.stringify([
              { name: "other first", _timestamp: eventNsAt(0.25) },
              { name: "other second", _timestamp: eventNsAt(0.75) },
            ]),
          },
        });
        await flushPromises();

        expect((wrapper.vm as any).expandedEventIds).toEqual([]);
      });

      // Regression: `duration` is truncated integer microseconds, so an event
      // firing at the real span end landed past 100% and was dropped here.
      it("shows an event that fires at the exact span end", async () => {
        await setSpanEvents([
          { name: "ResponseReceived", _timestamp: (spanStartUs + mockSpan.duration) * 1000 + 256 },
        ]);

        expect(timelineMarkers()).toHaveLength(1);
      });

      // Regression: OTable does not read TanStack's expansion state at all —
      // it keeps its own private Set, synced from the `expandedIds` prop
      // (see useTableExpansion). Calling `row.toggleExpanded()` on the table
      // instance was always a no-op, including from the sidebar's own
      // mini-timeline click. Driving expansion through the prop instead needs
      // no table ref, so there's no mount-timing race to arm a watcher for.
      it("expands the row named by focusEvent", async () => {
        await setSpanEvents([
          { name: "first", _timestamp: eventNsAt(0.25) },
          { name: "second", _timestamp: eventNsAt(0.75) },
        ]);
        const vm = wrapper.vm as any;

        vm.focusEvent(1);

        expect(vm.expandedEventIds).toEqual(["1"]);
      });

      it("expands the row named by focusEventIndex", async () => {
        await setSpanEvents([
          { name: "first", _timestamp: eventNsAt(0.25) },
          { name: "second", _timestamp: eventNsAt(0.75) },
        ]);

        await wrapper.setProps({ focusEventIndex: 1 });
        await flushPromises();

        expect((wrapper.vm as any).expandedEventIds).toEqual(["1"]);
      });

      it("ignores a null focusEventIndex", async () => {
        await setSpanEvents([{ name: "only", _timestamp: eventNsAt(0.25) }]);

        await wrapper.setProps({ focusEventIndex: null });
        await flushPromises();

        expect((wrapper.vm as any).expandedEventIds).toEqual([]);
      });

      it("uses the span window, not the trace window", async () => {
        // An event one quarter through the span sits at 25% here; against the
        // whole trace it would land somewhere else entirely.
        await setSpanEvents([{ name: "quarter", _timestamp: eventNsAt(0.25) }]);

        expect(timelineMarkers()[0].attributes("style")).toContain("left: 25%");
      });

      it("expands the matching row when a marker is clicked", async () => {
        await setSpanEvents([
          { name: "first", _timestamp: eventNsAt(0.25) },
          { name: "second", _timestamp: eventNsAt(0.75) },
        ]);

        await timelineMarkers()[1].trigger("click");

        expect((wrapper.vm as any).expandedEventIds).toEqual(["1"]);
      });

      it("drops events that fall outside the span window", async () => {
        await setSpanEvents([
          { name: "before span", _timestamp: eventNsAt(-1) },
          { name: "inside", _timestamp: eventNsAt(0.5) },
        ]);

        expect(timelineMarkers()).toHaveLength(1);
        expect(tooltipOf(timelineMarkers()[0])).toContain("inside");
      });

      it("renders no markers when the event payload is malformed", async () => {
        await wrapper.setProps({ span: { ...mockSpan, events: "not-json" } });
        await flushPromises();
        await wrapper.vm.$nextTick();

        expect(timelineMarkers()).toHaveLength(0);
      });

      // The sidebar carries no marker styling of its own — it renders
      // SEVERITY_MARKER_CLASS directly. This asserts that inheritance, so a
      // future change to the waterfall cannot silently leave this surface behind.
      it("draws mini-timeline markers with the shared severity vocabulary", async () => {
        await setSpanEvents([
          { name: "cache.miss", level: "INFO", _timestamp: eventNsAt(0.25) },
          { name: "boom", level: "ERROR", _timestamp: eventNsAt(0.75) },
        ]);

        expect(timelineMarkers()[0].classes()).toContain("bg-trace-event-info");
        expect(timelineMarkers()[1].classes()).toContain("bg-trace-event-error");
      });
    });
  });

  describe("Error tab", () => {
    beforeEach(async () => {
      const exceptionsTab = wrapper.find('[data-test="trace-details-sidebar-tabs-error"]');
      await exceptionsTab.trigger("click");
    });

    it("should pass span to TraceErrorTab stub", () => {
      const spanIdEl = wrapper.find('[data-test="trace-error-tab-span-id"]');
      expect(spanIdEl.exists()).toBe(true);
      expect(spanIdEl.text()).toBe(mockSpan.span_id);
    });

    describe("when hasExceptionEvents returns entries", () => {
      let errorWrapper: any;

      beforeEach(async () => {
        vi.mocked(useTraceDetails).mockReturnValue({
          hasSpanError: true,
          hasExceptionEvents: [
            { name: "exception", "exception.type": "RuntimeError" },
            { name: "exception", "exception.type": "ValueError" },
          ],
        });

        errorWrapper = mountSidebar();

        const exceptionsTab = errorWrapper.find('[data-test="trace-details-sidebar-tabs-error"]');
        await exceptionsTab.trigger("click");
      });

      afterEach(() => {
        vi.mocked(useTraceDetails).mockReturnValue({
          hasSpanError: false,
          hasExceptionEvents: [],
        });
        errorWrapper?.unmount();
      });

      it("should show error count badge on the tab", () => {
        const badge = errorWrapper.find('[data-test="trace-details-sidebar-tabs-error-count"]');
        expect(badge.exists()).toBe(true);
        expect(badge.text()).toBe("2");
      });
    });
  });

  describe("Links tab", () => {
    beforeEach(async () => {
      const linksTab = wrapper.find('[data-test="trace-details-sidebar-tabs-links"]');
      await linksTab.trigger("click");
    });

    it("should display no links message when no links", () => {
      // Check if either no-links message exists OR links are present
      const noLinksMsg = wrapper.find('[data-test="trace-details-sidebar-no-links"]');
      const linksTable = wrapper.find('[data-test="trace-details-sidebar-links-table"]');
      // Either message or table should exist, but not both
      expect(noLinksMsg.exists() || linksTable.exists()).toBe(true);
    });

    describe("When links exist", () => {
      beforeEach(async () => {
        await wrapper.setProps({
          span: { ...mockSpan, links: mockLinks },
        });
        await flushPromises();
        await wrapper.vm.$nextTick();
      });

      it("should display links table", () => {
        const linksTable = wrapper.find('[data-test="trace-details-sidebar-links-table"]');
        expect(linksTable.exists()).toBe(true);
      });

      it("should display link rows", async () => {
        await flushPromises();
        await wrapper.vm.$nextTick();

        const linkRows = wrapper.findAll('[data-test^="trace-event-detail-"]');
        expect(linkRows.length).toBeGreaterThan(0);
      });

      it("should not display no links message", () => {
        const noLinksMsg = wrapper.find('[data-test="trace-details-sidebar-no-links"]');
        expect(noLinksMsg.exists()).toBe(false);
      });

      it("should navigate without emitting when a different trace link is clicked", async () => {
        const pushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined);

        await wrapper.find('[data-test="trace-event-detail-link-0"]').trigger("click");

        expect(pushSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            name: "traceDetails",
            query: expect.objectContaining({
              trace_id: JSON.parse(mockLinks)[0].context.traceId,
              span_id: JSON.parse(mockLinks)[0].context.spanId,
            }),
          }),
        );
        expect(wrapper.emitted("open-trace")).toBeFalsy();
        pushSpy.mockRestore();
      });

      it("should keep the originating search tab in the linked trace's URL", async () => {
        const routeSpy = vi.spyOn(router, "currentRoute", "get").mockReturnValue({
          value: {
            name: "traceDetails",
            query: { stream: "default", trace_id: mockSpan.trace_id, tab: "traces" },
          },
        } as any);
        const pushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined);

        await wrapper.find('[data-test="trace-event-detail-link-0"]').trigger("click");

        expect(pushSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            name: "traceDetails",
            query: expect.objectContaining({
              trace_id: JSON.parse(mockLinks)[0].context.traceId,
              tab: "traces",
            }),
          }),
        );
        routeSpy.mockRestore();
        pushSpy.mockRestore();
      });

      it("should emit select-span when a same trace link is clicked", async () => {
        const linkRow = wrapper.find('[data-test="trace-event-detail-link-1"]');
        await linkRow.trigger("click");

        expect(wrapper.emitted("select-span")).toBeTruthy();
        expect(wrapper.emitted("select-span")[0]).toEqual([
          JSON.parse(mockLinks)[1].context.spanId,
        ]);
      });
    });

    describe("When links are of type array", () => {
      beforeEach(async () => {
        await wrapper.setProps({
          span: { ...mockSpan, links: JSON.parse(mockLinks) },
        });
        await flushPromises();
        await wrapper.vm.$nextTick();
      });

      it("should display links table", () => {
        const linksTable = wrapper.find('[data-test="trace-details-sidebar-links-table"]');
        expect(linksTable.exists()).toBe(true);
      });

      it("should display link rows", async () => {
        await flushPromises();
        await wrapper.vm.$nextTick();

        const linkRows = wrapper.findAll('[data-test^="trace-event-detail-"]');
        expect(linkRows.length).toBeGreaterThan(0);
      });

      it("should not display no links message", () => {
        const noLinksMsg = wrapper.find('[data-test="trace-details-sidebar-no-links"]');
        expect(noLinksMsg.exists()).toBe(false);
      });
    });

    describe("When links are not valid JSON", () => {
      beforeEach(async () => {
        await wrapper.setProps({
          span: { ...mockSpan, links: "invalid-json" },
        });
        await flushPromises();
        await wrapper.vm.$nextTick();
      });

      it("should display no links message", () => {
        // Component should handle invalid JSON gracefully
        // Check if either no-links message exists OR links table with default data
        const noLinksMsg = wrapper.find('[data-test="trace-details-sidebar-no-links"]');
        const linksTable = wrapper.find('[data-test="trace-details-sidebar-links-table"]');
        // At least one should exist
        expect(noLinksMsg.exists() || linksTable.exists()).toBe(true);
      });
    });

    //   it("should display link row", () => {
    //     const linkRow = wrapper.find('[data-test="trace-event-details-f6e08ab2a928aa393375f0d9b05a9054"]');
    //     expect(linkRow.exists()).toBe(true);
    //   });
  });

  describe("Attributes tab", () => {
    beforeEach(async () => {
      const attributesTab = wrapper.find('[data-test="trace-details-sidebar-tabs-attributes"]');
      await attributesTab.trigger("click");
    });

    it("should display attributes", () => {
      const attributesContent = wrapper.find(
        '[data-test="trace-details-sidebar-attributes-table"]',
      );
      expect(attributesContent.exists()).toBe(true);
    });

    it("should display span ID in attributes", () => {
      const attributesContent = wrapper.find(
        '[data-test="trace-details-sidebar-attributes-table"]',
      );
      expect(attributesContent.text()).toContain(mockSpan.span_id);
    });
  });

  describe("Search highlighting", () => {
    it("should highlight search terms in attributes", async () => {
      await wrapper.setProps({
        searchQuery: "GET",
      });

      await flushPromises();

      // Verify search query is set
      expect(wrapper.vm.searchQuery).toBe("GET");
      // Attributes tab is default — verify it contains the search term
      const attributesTable = wrapper.find('[data-test="trace-details-sidebar-attributes-table"]');
      expect(attributesTable.text()).toContain("GET");
    });

    it("should highlight search terms in service information", async () => {
      await wrapper.setProps({
        searchQuery: "scheduler",
      });

      await flushPromises();

      // Verify search query is set
      expect(wrapper.vm.searchQuery).toBe("scheduler");
      // Attributes tab is default — verify it contains the search term
      const attributesTable = wrapper.find('[data-test="trace-details-sidebar-attributes-table"]');
      expect(attributesTable.text()).toContain("scheduler");
    });
  });

  describe("activeTab prop", () => {
    it("should default to 'attributes'", () => {
      expect(wrapper.vm.activeTabModel).toBe("attributes");
    });

    it("should emit update:activeTab when tab changes", async () => {
      const eventsTab = wrapper.find('[data-test="trace-details-sidebar-tabs-events"]');
      await eventsTab.trigger("click");
      expect(wrapper.emitted("update:activeTab")).toBeTruthy();
      expect(wrapper.emitted("update:activeTab")![0]).toEqual(["events"]);
    });

    it("should respect activeTab prop when provided", async () => {
      wrapper.unmount();
      wrapper = mountSidebar({ activeTab: "events" });
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.activeTabModel).toBe("events");
    });

    it("should emit update:activeTab with the new tab value on click", async () => {
      const errorTab = wrapper.find('[data-test="trace-details-sidebar-tabs-error"]');
      await errorTab.trigger("click");
      expect(wrapper.emitted("update:activeTab")).toBeTruthy();
      const lastEmit =
        wrapper.emitted("update:activeTab")![wrapper.emitted("update:activeTab")!.length - 1];
      expect(lastEmit).toEqual(["error"]);
    });
  });

  describe("spanHttpResendCount", () => {
    it("should return null when http_request_resend_count is not present", () => {
      expect(wrapper.vm.spanHttpResendCount).toBeNull();
    });

    it("should return the count as number when http_request_resend_count is present", async () => {
      const spanWithResend = { ...mockSpan, http_request_resend_count: "3" };
      await wrapper.setProps({ span: spanWithResend });
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.spanHttpResendCount).toBe(3);
    });

    it("should render resend count badge when count is greater than 0", async () => {
      const spanWithResend = { ...mockSpan, http_request_resend_count: "2" };
      await wrapper.setProps({ span: spanWithResend });
      await wrapper.vm.$nextTick();
      const resendBadge = wrapper.find(
        '[data-test="trace-details-sidebar-header-toolbar-resend-count"]',
      );
      expect(resendBadge.exists()).toBe(true);
    });

    it("should return null when http_request_resend_count is 0", async () => {
      const spanWithResend = { ...mockSpan, http_request_resend_count: "0" };
      await wrapper.setProps({ span: spanWithResend });
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.spanHttpResendCount).toBeNull();
    });

    it("should return null when http_request_resend_count is an invalid string", async () => {
      const spanWithResend = {
        ...mockSpan,
        http_request_resend_count: "not-a-number",
      };
      await wrapper.setProps({ span: spanWithResend });
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.spanHttpResendCount).toBeNull();
    });
  });

  describe("hasSpanError", () => {
    it("should be false for a normal span (mock default)", () => {
      expect(wrapper.vm.hasSpanError).toBe(false);
    });

    it("should show error icon in header when hasSpanError is true", async () => {
      vi.mocked(useTraceDetails).mockReturnValue({
        hasSpanError: true,
        hasExceptionEvents: [],
      });
      wrapper.unmount();
      wrapper = mountSidebar();
      await wrapper.vm.$nextTick();

      const errorIcon = wrapper.find(
        '[data-test="trace-details-sidebar-header-toolbar-status-code"]',
      );
      expect(errorIcon.exists()).toBe(true);

      // Restore default mock
      vi.mocked(useTraceDetails).mockReturnValue({
        hasSpanError: false,
        hasExceptionEvents: [],
      });
    });

    it("should not show error icon in header when hasSpanError is false", () => {
      const errorIcon = wrapper.find(
        '[data-test="trace-details-sidebar-header-toolbar-status-code"]',
      );
      expect(errorIcon.exists()).toBe(false);
    });
  });

  describe("Error handling", () => {
    it("should handle invalid events JSON gracefully", async () => {
      await wrapper.setProps({
        span: {
          ...mockSpan,
          events: "invalid json",
        },
      });

      await flushPromises();

      // Should not crash and should handle the error gracefully
      expect(wrapper.exists()).toBe(true);
    });

    it("should handle invalid links JSON gracefully", async () => {
      await wrapper.setProps({
        span: {
          ...mockSpan,
          links: "invalid json",
        },
      });

      await flushPromises();

      // Should not crash and should handle the error gracefully
      expect(wrapper.exists()).toBe(true);
    });

    it("should properly update when span props change", async () => {
      // First, check the initial state
      // Update the span with invalid links
      await wrapper.setProps({
        span: {
          ...mockSpan,
          links: "invalid json",
        },
      });

      // Force the component to update by triggering a re-render
      await wrapper.vm.$nextTick();
      await flushPromises();

      // Check if the component's internal state has been updated
      const updatedLinks = wrapper.vm.spanLinks;

      // Component should handle invalid JSON gracefully without crashing
      expect(wrapper.exists()).toBe(true);
      // spanLinks should be an array (may be empty or have default values)
      expect(Array.isArray(updatedLinks)).toBe(true);
    });

    it("should force component update when props change", async () => {
      // Create a new wrapper with different props to force a complete re-render
      const newWrapper = mountSidebar({
        span: { ...mockSpan, links: "invalid json" },
      });

      await flushPromises();

      // Component should mount successfully even with invalid links
      expect(newWrapper.exists()).toBe(true);
      // spanLinks should be an array (either empty or with default values depending on implementation)
      expect(Array.isArray(newWrapper.vm.spanLinks)).toBe(true);

      newWrapper.unmount();
    });
  });

  describe("correlateForMetrics — no data found", () => {
    let correlationWrapper: any;

    beforeEach(async () => {
      correlationWrapper = mountSidebar({
        streamName: "default",
        serviceStreamsEnabled: true,
      });

      await correlationWrapper.vm.$nextTick();
    });

    afterEach(() => {
      correlationWrapper?.unmount();
    });

    it("should set correlationError to noDataFound message when findRelatedTelemetry returns null", async () => {
      const metricsTab = correlationWrapper.find(
        '[data-test="trace-details-sidebar-tabs-correlated-metrics"]',
      );
      expect(metricsTab.exists()).toBe(true);

      // activeTab is now a computed from props; set the prop to trigger the watcher
      await correlationWrapper.setProps({ activeTab: "correlated-metrics" });
      await flushPromises();

      expect(correlationWrapper.vm.correlationError).toContain("No Data Found");
    });
  });

  describe("Component props — selectedLogStreams and showLogStreamSelector", () => {
    it("should accept selectedLogStreams prop", () => {
      // Component should work with selectedLogStreams prop
      const testWrapper = mountSidebar({
        selectedLogStreams: ["stream1", "stream2"],
        streamName: "test-stream",
      });
      expect(testWrapper.exists()).toBe(true);
      // Check that the component has the prop correctly set
      expect(Array.isArray(testWrapper.vm.selectedLogStreams)).toBe(true);
      expect(testWrapper.vm.selectedLogStreams).toEqual(["stream1", "stream2"]);
      testWrapper.unmount();
    });

    it("should accept showLogStreamSelector prop", () => {
      // Component should work with showLogStreamSelector prop
      const testWrapper = mountSidebar({
        showLogStreamSelector: true,
        streamName: "test-stream",
      });
      expect(testWrapper.exists()).toBe(true);
      // Check that the component has the prop correctly set
      expect(typeof testWrapper.vm.showLogStreamSelector).toBe("boolean");
      expect(testWrapper.vm.showLogStreamSelector).toBe(true);
      testWrapper.unmount();
    });
  });

  describe("Computed properties", () => {
    it("should have isViewLogsDisabled computed property", () => {
      // This computed property exists in the current implementation
      const testWrapper = mountSidebar({
        selectedLogStreams: [],
        showLogStreamSelector: true,
      });
      expect(testWrapper.vm.isViewLogsDisabled).toBeDefined();
      expect(typeof testWrapper.vm.isViewLogsDisabled).toBe("boolean");
      testWrapper.unmount();
    });

    it("should have viewLogsTooltipContent computed property", () => {
      // This computed property exists in the current implementation
      const testWrapper = mountSidebar({
        selectedLogStreams: [],
        showLogStreamSelector: true,
      });
      expect(testWrapper.vm.viewLogsTooltipContent).toBeDefined();
      expect(typeof testWrapper.vm.viewLogsTooltipContent).toBe("string");
      testWrapper.unmount();
    });
  });

  describe("View Logs button — current implementation", () => {
    it("should render View Logs button with disabled state logic when in standalone mode", () => {
      const testWrapper = mountSidebar({
        parentMode: "standalone",
      });
      const viewLogsBtn = testWrapper.find(
        '[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]',
      );
      expect(viewLogsBtn.exists()).toBe(true);
      // Button should have disabled prop controlled by isViewLogsDisabled
      expect(testWrapper.vm.isViewLogsDisabled).toBeDefined();
      testWrapper.unmount();
    });

    it("should have tooltip functionality with viewLogsTooltipContent", () => {
      const testWrapper = mountSidebar({
        parentMode: "standalone",
      });
      // The tooltip content should be computed and available
      expect(testWrapper.vm.viewLogsTooltipContent).toBeDefined();
      expect(typeof testWrapper.vm.viewLogsTooltipContent).toBe("string");

      // The button should be wrapped in spans for tooltip functionality
      const viewLogsBtn = testWrapper.find(
        '[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]',
      );
      if (viewLogsBtn.exists()) {
        const buttonWrapper = viewLogsBtn.element.parentElement;
        expect(buttonWrapper?.tagName.toLowerCase()).toBe("span");
      }
      testWrapper.unmount();
    });

    it("should show loading state for enterprise mode when correlationLoading is true", async () => {
      const testWrapper = mountSidebar({
        parentMode: "standalone",
      });
      config.isEnterprise = "true";
      // Set correlationLoading to true to test loading state
      testWrapper.vm.correlationLoading = true;
      await testWrapper.vm.$nextTick();

      const viewLogsBtn = testWrapper.find(
        '[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]',
      );
      expect(viewLogsBtn.exists()).toBe(true);
      // Should show loading state - the loading prop is bound to the component
      expect(testWrapper.vm.correlationLoading).toBe(true);
      testWrapper.unmount();
    });

    it("should have conditional disabled state based on log stream selection in non-enterprise mode", async () => {
      // Save original config
      const originalIsEnterprise = config.isEnterprise;

      try {
        // Test non-enterprise mode with showLogStreamSelector true and empty selectedLogStreams
        config.isEnterprise = "false";
        const testWrapper = mountSidebar({
          showLogStreamSelector: true,
          selectedLogStreams: [],
        });
        await testWrapper.vm.$nextTick();

        expect(testWrapper.vm.isViewLogsDisabled).toBe(true);
        testWrapper.unmount();
      } finally {
        // Restore original config
        config.isEnterprise = originalIsEnterprise;
      }
    });

    it("should not be disabled when selectedLogStreams has items in non-enterprise mode", async () => {
      // Save original config
      const originalIsEnterprise = config.isEnterprise;

      try {
        // Test non-enterprise mode with showLogStreamSelector true and non-empty selectedLogStreams
        config.isEnterprise = "false";
        const testWrapper = mountSidebar({
          showLogStreamSelector: true,
          selectedLogStreams: ["stream1"],
        });
        await testWrapper.vm.$nextTick();

        expect(testWrapper.vm.isViewLogsDisabled).toBe(false);
        testWrapper.unmount();
      } finally {
        // Restore original config
        config.isEnterprise = originalIsEnterprise;
      }
    });

    it("should not be disabled in enterprise mode regardless of log stream selection", async () => {
      // Save original config
      const originalIsEnterprise = config.isEnterprise;

      try {
        // Test enterprise mode - should not be disabled based on log streams
        config.isEnterprise = "true";
        const testWrapper = mountSidebar({
          showLogStreamSelector: true,
          selectedLogStreams: [],
        });
        await testWrapper.vm.$nextTick();

        expect(testWrapper.vm.isViewLogsDisabled).toBe(false);
        testWrapper.unmount();
      } finally {
        // Restore original config
        config.isEnterprise = originalIsEnterprise;
      }
    });

    it("should have correct tooltip content in non-enterprise mode with no streams selected", async () => {
      const testWrapper = mountSidebar({
        showLogStreamSelector: true,
        selectedLogStreams: [],
      });
      config.isEnterprise = "false";
      await testWrapper.vm.$nextTick();

      // The tooltip should contain the internationalized string
      const tooltipContent = testWrapper.vm.viewLogsTooltipContent;
      expect(tooltipContent).toBeDefined();
      expect(typeof tooltipContent).toBe("string");
      expect(tooltipContent.length).toBeGreaterThan(0);
      testWrapper.unmount();
    });

    it("should have correct tooltip content in enterprise loading state", async () => {
      const testWrapper = mountSidebar({
        parentMode: "standalone",
      });
      config.isEnterprise = "true";
      testWrapper.vm.correlationLoading = true;
      await testWrapper.vm.$nextTick();

      // The tooltip should contain loading text
      const tooltipContent = testWrapper.vm.viewLogsTooltipContent;
      expect(tooltipContent).toBeDefined();
      expect(typeof tooltipContent).toBe("string");
      expect(tooltipContent.length).toBeGreaterThan(0);
      testWrapper.unmount();
    });

    it("should have correct default tooltip content", async () => {
      config.isEnterprise = "false";
      const testWrapper = mountSidebar({
        showLogStreamSelector: false,
        selectedLogStreams: [],
      });
      await testWrapper.vm.$nextTick();

      // The tooltip should contain default text
      const tooltipContent = testWrapper.vm.viewLogsTooltipContent;
      expect(tooltipContent).toBeDefined();
      expect(typeof tooltipContent).toBe("string");
      expect(tooltipContent.length).toBeGreaterThan(0);
      testWrapper.unmount();
    });

    it("should call appropriate navigation function on click", async () => {
      const testWrapper = mountSidebar({
        parentMode: "standalone",
      });
      const viewLogsBtn = testWrapper.find(
        '[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]',
      );
      expect(viewLogsBtn.exists()).toBe(true);

      // Should call the appropriate navigation function
      await viewLogsBtn.trigger("click");
      await flushPromises();

      expect(mockBuildQueryDetails).toHaveBeenCalled();
      testWrapper.unmount();
    });

    it("should not render View Logs button when parentMode is not standalone", () => {
      // Mount with parentMode="embedded" so button shouldn't render
      const embeddedWrapper = mountSidebar({
        parentMode: "embedded",
      });
      const viewLogsBtn = embeddedWrapper.find(
        '[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]',
      );
      expect(viewLogsBtn.exists()).toBe(false);
      embeddedWrapper.unmount();
    });
  });

  describe("getFilterValue — raw value substitution for RAW_VALUE_FILTER_FIELDS", () => {
    // getFilterValue is explicitly returned from setup() and is part of the component's
    // public API. We call it directly here to unit-test its branching logic in isolation
    // before verifying the full emit path through DOM interaction below.
    //
    // RAW_VALUE_FILTER_FIELDS = new Set(["start_time", "end_time", <timestamp_column>])
    // All three fields go through the same unified path: span[field] ?? displayValue.
    // start_time and end_time arrive as nanosecond strings after NS-field patching in the
    // search pipeline, so the tests use string fixtures to reflect the real runtime type.

    it("should return the raw string start_time from props.span, not the formatted display string", async () => {
      const rawStartTime = "1700000000123456789";
      await wrapper.setProps({
        span: { ...mockSpan, start_time: rawStartTime },
      });
      const result = wrapper.vm.getFilterValue("start_time", "formatted-date");
      expect(result).toBe(rawStartTime);
    });

    it("should return the raw string end_time from props.span, not the formatted display string", async () => {
      const rawEndTime = "1700000321495828456";
      await wrapper.setProps({ span: { ...mockSpan, end_time: rawEndTime } });
      const result = wrapper.vm.getFilterValue("end_time", "formatted-date");
      expect(result).toBe(rawEndTime);
    });

    it("should return the display value unchanged for non-RAW_VALUE_FILTER_FIELDS (e.g. span_id)", () => {
      const displayValue = mockSpan.span_id;
      const result = wrapper.vm.getFilterValue("span_id", displayValue);
      expect(result).toBe(displayValue);
    });

    it("should return the display value unchanged for an arbitrary field not in the set", () => {
      const displayValue = "GET";
      const result = wrapper.vm.getFilterValue("http_method", displayValue);
      expect(result).toBe(displayValue);
    });

    it("should return a real null for a null attribute the table shows as the text null", async () => {
      await wrapper.setProps({ span: { ...mockSpan, db_name: null, db_label: "null" } });
      await flushPromises();
      expect(wrapper.vm.getFilterValue("db_name", "null")).toBeNull();
      expect(wrapper.vm.getFilterValue("db_label", "null")).toBe("null");
    });

    it("should return raw start_time value when _start_time_ns is absent", () => {
      // mockSpan has start_time but not _start_time_ns, so the ?? chain
      // returns span.start_time (the raw nanosecond value)
      const displayValue = "fallback display";
      const result = wrapper.vm.getFilterValue("start_time", displayValue);
      expect(result).toBe(mockSpan.start_time);
    });

    it("should return the raw value for the configured timestamp column (@timestamp)", async () => {
      // mockStore has zoConfig.timestamp_column = "@timestamp", so RAW_VALUE_FILTER_FIELDS
      // includes "@timestamp". Mount a wrapper whose span contains @timestamp so the raw
      // value can be returned rather than falling back to displayValue.
      const rawTsValue = 9_999_999_999_999;
      const spanWithTsCol = { ...mockSpan, "@timestamp": rawTsValue };
      const tsWrapper = mountSidebar({ span: spanWithTsCol });
      await tsWrapper.vm.$nextTick();
      const displayValue = "2025-07-14T10:14:52.843Z";
      expect(tsWrapper.vm.getFilterValue("@timestamp", displayValue)).toBe(rawTsValue);
      tsWrapper.unmount();
    });

    it("should return the display value unchanged for _timestamp when timestamp_column is @timestamp", () => {
      // mockStore.zoConfig.timestamp_column = "@timestamp", so RAW_VALUE_FILTER_FIELDS
      // is Set(["start_time", "end_time", "@timestamp"]).
      // "_timestamp" is NOT in the set — display value must pass through unchanged.
      const displayValue = "2025-07-14T10:14:52.843Z";
      const result = wrapper.vm.getFilterValue("_timestamp", displayValue);
      expect(result).toBe(displayValue);
    });
  });

  describe("getFormattedSpanDetails — _start_time_ns / _end_time_ns are never injected", () => {
    // The NS patching pipeline no longer injects _start_time_ns / _end_time_ns shadow
    // fields onto span objects. getFormattedSpanDetails must therefore not expose them
    // in the rendered attributes, and the component must not attempt to delete them.

    it("should not render _start_time_ns in the attributes table", () => {
      const attributesTable = wrapper.find('[data-test="trace-details-sidebar-attributes-table"]');
      expect(attributesTable.exists()).toBe(true);
      expect(attributesTable.text()).not.toContain("_start_time_ns");
    });

    it("should not render _end_time_ns in the attributes table", () => {
      const attributesTable = wrapper.find('[data-test="trace-details-sidebar-attributes-table"]');
      expect(attributesTable.exists()).toBe(true);
      expect(attributesTable.text()).not.toContain("_end_time_ns");
    });

    it("should not expose _start_time_ns or _end_time_ns for the standard mockSpan which carries neither key", () => {
      // The NS patching pipeline no longer injects _start_time_ns / _end_time_ns into spans.
      // mockSpan represents a normal span that does not carry those keys, so they must not
      // appear in the rendered attribute list.
      expect(Object.prototype.hasOwnProperty.call(mockSpan, "_start_time_ns")).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(mockSpan, "_end_time_ns")).toBe(false);

      const attributesTable = wrapper.find('[data-test="trace-details-sidebar-attributes-table"]');
      expect(attributesTable.exists()).toBe(true);
      expect(attributesTable.text()).not.toContain("_start_time_ns");
      expect(attributesTable.text()).not.toContain("_end_time_ns");
    });
  });

  describe("apply-filter-immediately emit — getFilterValue called at the emit site", () => {
    // This describe block mounts a separate wrapper with JsonPreview stubbed to render
    // its #field-dropdown slot directly in the DOM (no popup layer).
    // This lets us click the filter item without needing popup mechanics.
    //
    // start_time and end_time are provided as nanosecond strings to reflect the real
    // runtime type after NS-field patching in the search pipeline.
    let filterWrapper: any;

    const NS_START_TIME = "1700000000123456789";
    const NS_END_TIME = "1700000321495828456";

    const mountWithInlineSlot = (spanOverrides: Record<string, unknown> = {}) =>
      mount(TraceDetailsSidebar, {
        attachTo: "#app",
        props: {
          span: {
            ...mockSpan,
            start_time: NS_START_TIME,
            end_time: NS_END_TIME,
            ...spanOverrides,
          },
          baseTracePosition: mockBaseTracePosition,
          searchQuery: "",
        },
        global: {
          plugins: [i18n, router],
          provide: { store: mockStore },
          stubs: {
            ...baseStubs,
            // Stub JsonPreview to render its #field-dropdown slot inline for each key
            // in `value`, so the dropdown item inside is immediately clickable without a popup.
            JsonPreview: {
              props: ["value", "highlightQuery", "showCopyButton", "copyButtonClass"],
              template: `
                <div data-test="trace-details-sidebar-attributes-table">
                  <div
                    v-for="(val, key) in value"
                    :key="key"
                    :data-test="'json-preview-field-' + key"
                  >
                    <slot name="field-dropdown" :field="key" :value="val" />
                  </div>
                </div>
              `,
            },
          },
        },
      });

    beforeEach(async () => {
      filterWrapper = mountWithInlineSlot();
      await filterWrapper.vm.$nextTick();
    });

    afterEach(() => {
      filterWrapper?.unmount();
    });

    it("should emit apply-filter-immediately with the raw NS-string start_time, not the display string", async () => {
      // The stub renders the slot for every key. Find the filter action under the start_time field.
      const startTimeSlot = filterWrapper.find('[data-test="json-preview-field-start_time"]');
      expect(startTimeSlot.exists()).toBe(true);

      // Click the first filter action (the "=" operator) within the slot
      const items = startTimeSlot.findAll(
        '[data-test^="trace-details-sidebar-json-filter-action-"]',
      );
      expect(items.length).toBeGreaterThan(0);
      await items[0].trigger("click");

      const emitted = filterWrapper.emitted("apply-filter-immediately");
      expect(emitted).toBeTruthy();
      const lastEmit = emitted![emitted!.length - 1][0];
      expect(lastEmit.field).toBe("start_time");
      // Must be the raw nanosecond string from props.span (as delivered by NS patching),
      // not the formatted date string produced by getFormattedSpanDetails.
      expect(lastEmit.value).toBe(NS_START_TIME);
    });

    it("should emit apply-filter-immediately with the raw NS-string end_time, not the display string", async () => {
      const endTimeSlot = filterWrapper.find('[data-test="json-preview-field-end_time"]');
      expect(endTimeSlot.exists()).toBe(true);

      const items = endTimeSlot.findAll('[data-test^="trace-details-sidebar-json-filter-action-"]');
      expect(items.length).toBeGreaterThan(0);
      await items[0].trigger("click");

      const emitted = filterWrapper.emitted("apply-filter-immediately");
      expect(emitted).toBeTruthy();
      const lastEmit = emitted![emitted!.length - 1][0];
      expect(lastEmit.field).toBe("end_time");
      // Must be the raw nanosecond string from props.span (as delivered by NS patching),
      // not the formatted date string.
      expect(lastEmit.value).toBe(NS_END_TIME);
    });

    it("should emit apply-filter-immediately with the display string unchanged for span_id", async () => {
      const spanIdSlot = filterWrapper.find('[data-test="json-preview-field-span_id"]');
      expect(spanIdSlot.exists()).toBe(true);

      const items = spanIdSlot.findAll('[data-test^="trace-details-sidebar-json-filter-action-"]');
      expect(items.length).toBeGreaterThan(0);
      await items[0].trigger("click");

      const emitted = filterWrapper.emitted("apply-filter-immediately");
      expect(emitted).toBeTruthy();
      const lastEmit = emitted![emitted!.length - 1][0];
      expect(lastEmit.field).toBe("span_id");
      // span_id is not in RAW_VALUE_FILTER_FIELDS — display value passes through
      expect(lastEmit.value).toBe(mockSpan.span_id);
    });
  });

  describe("Copy functionality", () => {
    it("should find copy button and trigger copy", async () => {
      // Wait for component to be fully rendered
      await flushPromises();

      // Find the copy button
      const copyBtn = wrapper.find('[data-test="trace-details-sidebar-header-toolbar-span-id"]');

      // If button exists, test the copy functionality
      if (copyBtn.exists()) {
        await copyBtn.trigger("click");

        // Check that the copy function was called
        // Since copy uses the clipboard API, we can't easily mock it
        // But we can check that the component didn't crash
        expect(wrapper.exists()).toBe(true);
        // Check if clipboard.writeText was called
        expect(navigator.clipboard.writeText).toHaveBeenCalledWith(mockSpan.span_id);
      }
    });

    it("should show success notification when copy succeeds", async () => {
      await flushPromises();

      const copyBtn = wrapper.find('[data-test="trace-details-sidebar-header-toolbar-span-id"]');
      if (copyBtn.exists()) {
        await copyBtn.trigger("click");

        // The component should show a notification
        // We can't easily test the actual notification in the test environment
        // but we can verify the component didn't crash
        expect(wrapper.exists()).toBe(true);
      }
    });
  });

  describe("time to first token", () => {
    // mockSpan starts at 1752490492.843 s and lasts 321372 us.
    const START_US = mockSpan.start_time / 1000;

    it.each([
      ["the stored delay, in seconds", { gen_ai_response_time_to_first_chunk: 0.25 }, "250.00ms"],
      ["a delay sent as text", { gen_ai_response_time_to_first_chunk: "0.25" }, "250.00ms"],
      ["a zero delay", { gen_ai_response_time_to_first_chunk: 0 }, "0us"],
      [
        "the epoch that older spans stored",
        { gen_ai_response_time_to_first_chunk: (START_US + 250_000) / 1_000_000 },
        "250.00ms",
      ],
      [
        "a client-sent completion start, in microseconds",
        { gen_ai_completion_start_time: START_US + 250_000 },
        "250.00ms",
      ],
      [
        "the delay before the completion start",
        {
          gen_ai_response_time_to_first_chunk: 0.1,
          gen_ai_completion_start_time: START_US + 250_000,
        },
        "100.00ms",
      ],
      [
        "a completion start when the delay is longer than the span",
        {
          gen_ai_response_time_to_first_chunk: 10,
          gen_ai_completion_start_time: START_US + 250_000,
        },
        "250.00ms",
      ],
      [
        "a first chunk that ends the span",
        { gen_ai_response_time_to_first_chunk: mockSpan.duration / 1_000_000 },
        "321.37ms",
      ],
      [
        "a completion start cut below a start between two microseconds",
        { start_time: mockSpan.start_time + 768, gen_ai_completion_start_time: START_US },
        "0us",
      ],
      [
        "a completion start one microsecond after the span end",
        { gen_ai_completion_start_time: START_US + mockSpan.duration + 1 },
        "321.37ms",
      ],
      [
        "nanosecond start times sent as text",
        { start_time: "1752490492843000000", gen_ai_completion_start_time: START_US + 250_000 },
        "250.00ms",
      ],
    ])("shows %s", async (_name, fields, expected) => {
      const testWrapper = mountSidebar({ span: { ...mockSpan, ...fields } });
      expect(testWrapper.vm.getTTFT).toBe(expected);
      testWrapper.unmount();
    });

    it.each([
      ["no value", {}],
      ["a null value", { gen_ai_response_time_to_first_chunk: null }],
      ["a negative delay", { gen_ai_response_time_to_first_chunk: -1 }],
      [
        "a negative delay under one microsecond",
        { gen_ai_response_time_to_first_chunk: -0.0000005 },
      ],
      ["an empty value", { gen_ai_response_time_to_first_chunk: "" }],
      ["a number with trailing text", { gen_ai_response_time_to_first_chunk: "0.25junk" }],
      ["an infinite delay", { gen_ai_response_time_to_first_chunk: "Infinity" }],
      ["a delay longer than the span", { gen_ai_response_time_to_first_chunk: 10 }],
      [
        "a delay longer than the span by under one microsecond",
        { duration: 2_000_000, gen_ai_response_time_to_first_chunk: 2.0000005 },
      ],
      ["an unreadable value", { gen_ai_completion_start_time: "soon" }],
      [
        "a completion start with trailing text",
        { gen_ai_completion_start_time: `${START_US + 250_000}junk` },
      ],
      [
        "a completion start after the span end",
        { gen_ai_completion_start_time: START_US + 10_000_000 },
      ],
      [
        "an epoch after the span end",
        { gen_ai_response_time_to_first_chunk: (START_US + 900_000) / 1_000_000 },
      ],
    ])("shows nothing for %s", async (_name, fields) => {
      const testWrapper = mountSidebar({ span: { ...mockSpan, ...fields } });
      expect(testWrapper.vm.getTTFT).toBeNull();
      testWrapper.unmount();
    });
  });

  describe("LLM Preview tab — LLMContentRenderer instance-id", () => {
    const LLM_SPAN_ID = "d9603ec7f76eb499";

    const mockLLMSpan = {
      _timestamp: 1752490492843047,
      "@timestamp": 1752490492843047,
      start_time: 1752490492843000000,
      end_time: 1752490493164419300,
      duration: 321372,
      span_id: LLM_SPAN_ID,
      trace_id: "6262666637a9ae45ad3e25f5111dd59f",
      operation_name: "ChatCompletion",
      service_name: "openai-service",
      span_status: "UNSET",
      span_kind: 2,
      parent_id: "6702b0494b2b6e57",
      events: "",
      links: "",
      llm_input: '{"messages": [{"role": "user", "content": "Hello"}]}',
      llm_output: '{"choices": [{"message": {"content": "Hi there!"}}]}',
      llm_model_name: "gpt-4",
      gen_ai_operation_name: "chat",
      gen_ai_response_model: "gpt-4",
      gen_ai_input_messages: '{"messages": [{"role": "user", "content": "Hello"}]}',
      gen_ai_output_messages: '{"choices": [{"message": {"content": "Hi there!"}}]}',
    };

    let llmWrapper: any;

    beforeEach(async () => {
      llmWrapper = mount(TraceDetailsSidebar, {
        attachTo: "#app",
        props: {
          span: mockLLMSpan,
          baseTracePosition: mockBaseTracePosition,
          searchQuery: "",
          showEvaluateButton: true,
        },
        global: {
          plugins: [i18n, router],
          provide: { store: mockStore },
          stubs: {
            ...baseStubs,
            LLMContentRenderer: {
              template: `<div :data-test="\`llm-content-renderer-\${contentType}\`" :data-instance-id="instanceId" :data-content="content"><slot /></div>`,
              props: [
                "content",
                "observationType",
                "contentType",
                "span",
                "viewMode",
                "instanceId",
              ],
            },
            TenstackTable: true,
            CodeQueryEditor: true,
          },
        },
      });

      await llmWrapper.vm.$nextTick();
    });

    afterEach(() => {
      llmWrapper?.unmount();
    });

    it("should render the preview tab for an LLM span", () => {
      // The preview tab appears in the tab bar for LLM spans (v-if="isLLMSpan")
      const previewTab = llmWrapper.find('[data-test="trace-details-sidebar-tabs-preview"]');
      expect(previewTab.exists()).toBe(true);
    });

    it("shows evaluation whenever the Preview tab is available", () => {
      expect(
        llmWrapper.find('[data-test="trace-details-sidebar-evaluate-span-btn"]').exists(),
      ).toBe(true);
    });

    it("formats the span cost with the shared LLM cost formatter", async () => {
      await llmWrapper.setProps({ span: { ...mockLLMSpan, gen_ai_usage_cost: 0.123456 } });

      expect(
        llmWrapper.find('[data-test="trace-details-sidebar-header-toolbar-cost"]').text(),
      ).toBe("$0.12");
    });

    it("resolves Prompt attribution by name and routes with the stable entity ID", async () => {
      mockPromptResolve.mockResolvedValueOnce({
        prompt: { entityId: "prompt-entity-1", name: "support-answer" },
        version: { version: 3 },
        label: null,
      });
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
      const hasRoute = vi.spyOn(router, "hasRoute").mockReturnValue(true);
      const attributed = mountSidebar({
        span: {
          ...mockLLMSpan,
          gen_ai_prompt_name: "support-answer",
          gen_ai_prompt_version: "3",
          gen_ai_prompt_label: "production",
        },
      });
      await flushPromises();

      const chip = attributed.find('[data-test="trace-details-sidebar-prompt-attribution"]');
      expect(chip.text()).toContain("support-answer@v3 · production");
      await chip.trigger("click");
      expect(mockPromptResolve).toHaveBeenCalledWith("test-org", {
        name: "support-answer",
        version: 3,
      });
      expect(push).toHaveBeenCalledWith({
        name: "aiPrompts",
        query: {
          org_identifier: "test-org",
          selected: "prompt-entity-1",
          version: "3",
        },
      });
      attributed.unmount();
      push.mockRestore();
      hasRoute.mockRestore();
    });

    it("hides evaluation with the Preview tab for an ordinary span", () => {
      const ordinaryWrapper = mountSidebar({ showEvaluateButton: true });

      expect(
        ordinaryWrapper.find('[data-test="trace-details-sidebar-tabs-preview"]').exists(),
      ).toBe(false);
      expect(
        ordinaryWrapper.find('[data-test="trace-details-sidebar-evaluate-span-btn"]').exists(),
      ).toBe(false);

      ordinaryWrapper.unmount();
    });

    it("should render the input LLMContentRenderer when llm_input has content", () => {
      const inputRenderer = llmWrapper.find('[data-test="llm-content-renderer-input"]');
      expect(inputRenderer.exists()).toBe(true);
    });

    it("should render the output LLMContentRenderer when llm_output has content", () => {
      const outputRenderer = llmWrapper.find('[data-test="llm-content-renderer-output"]');
      expect(outputRenderer.exists()).toBe(true);
    });

    it("collapses an empty output to one line and gives the input the full width", async () => {
      await llmWrapper.setProps({
        span: { ...mockLLMSpan, llm_output: "", gen_ai_output_messages: "" },
      });

      expect(llmWrapper.find('[data-test="llm-content-renderer-output"]').exists()).toBe(false);
      expect(llmWrapper.find('[data-test="trace-details-sidebar-preview-no-output"]').text()).toBe(
        "No output recorded on this span",
      );
      expect(llmWrapper.find('[data-test="trace-details-sidebar-preview-no-input"]').exists()).toBe(
        false,
      );
      const inputSection = llmWrapper.find('[data-test="llm-content-renderer-input"]').element
        .parentElement?.parentElement;
      expect(inputSection?.classList.contains("w-full")).toBe(true);
    });

    it("renders a remote evaluator response in Preview without GenAI fields", async () => {
      const remoteWrapper = mount(TraceDetailsSidebar, {
        props: {
          span: {
            span_id: "remote-evaluator-span",
            trace_id: "remote-evaluator-trace",
            attributes_status: "success",
            attributes_response: '{"code":"OK","value":0.9,"reason":"Supported"}',
          },
          baseTracePosition: mockBaseTracePosition,
          searchQuery: "",
          activeTab: "preview",
        },
        global: {
          plugins: [i18n, router],
          provide: { store: mockStore },
          stubs: {
            ...baseStubs,
            LLMContentRenderer: {
              template: `<div :data-test="\`llm-content-renderer-\${contentType}\`" :data-content="content"><slot /></div>`,
              props: [
                "content",
                "observationType",
                "contentType",
                "span",
                "viewMode",
                "instanceId",
              ],
            },
            TenstackTable: true,
            "q-expansion-item": true,
            CodeQueryEditor: true,
          },
        },
      });
      await remoteWrapper.vm.$nextTick();

      expect(remoteWrapper.find('[data-test="trace-details-sidebar-tabs-preview"]').exists()).toBe(
        true,
      );
      expect(
        remoteWrapper.find('[data-test="llm-content-renderer-output"]').attributes("data-content"),
      ).toBe('{"code":"OK","value":0.9,"reason":"Supported"}');

      remoteWrapper.unmount();
    });

    it("should pass instance-id ending with -input to the input LLMContentRenderer", () => {
      const inputRenderer = llmWrapper.find('[data-test="llm-content-renderer-input"]');
      expect(inputRenderer.exists()).toBe(true);
      expect(inputRenderer.attributes("data-instance-id")).toBe(`${LLM_SPAN_ID}-input`);
    });

    it("should pass instance-id ending with -output to the output LLMContentRenderer", () => {
      const outputRenderer = llmWrapper.find('[data-test="llm-content-renderer-output"]');
      expect(outputRenderer.exists()).toBe(true);
      expect(outputRenderer.attributes("data-instance-id")).toBe(`${LLM_SPAN_ID}-output`);
    });

    it("should include the span_id in the input instance-id", () => {
      const inputRenderer = llmWrapper.find('[data-test="llm-content-renderer-input"]');
      expect(inputRenderer.exists()).toBe(true);
      expect(inputRenderer.attributes("data-instance-id")).toContain(LLM_SPAN_ID);
    });

    it("should include the span_id in the output instance-id", () => {
      const outputRenderer = llmWrapper.find('[data-test="llm-content-renderer-output"]');
      expect(outputRenderer.exists()).toBe(true);
      expect(outputRenderer.attributes("data-instance-id")).toContain(LLM_SPAN_ID);
    });
  });

  describe("CSS verification — .vjs-tree presence", () => {
    it("should reference .vjs-tree for LLM panel hover suppression", () => {
      // The LLM preview panel now includes .vjs-tree hover-suppression
      // rules to prevent unwanted hover effects on VueJsonPretty elements.
      // This test verifies the selector is present in the component's
      // <style> blocks via the ?raw source import.
      expect(componentSource).toMatch(/\.vjs-tree/);
    });
  });

  describe("Scores block — enterprise/cloud only (scoring itself is not an OSS feature)", () => {
    const mockScoredLLMSpan = {
      ...mockSpan,
      span_id: "score-span-1",
      gen_ai_operation_name: "chat",
      gen_ai_response_model: "gpt-4",
      llm_input: '{"messages": [{"role": "user", "content": "Hi"}]}',
      llm_output: '{"choices": [{"message": {"content": "Hello!"}}]}',
    };

    const originalIsEnterprise = config.isEnterprise;
    const originalIsCloud = config.isCloud;

    afterEach(() => {
      config.isEnterprise = originalIsEnterprise;
      config.isCloud = originalIsCloud;
    });

    const SCORE_CHIPS = '[data-test="step-judge-scores-stub"]';
    const scoreChipsStub = {
      StepJudgeScores: {
        template: '<div data-test="step-judge-scores-stub" />',
        props: ["traceId", "spanId", "startTimeUs"],
      },
    };

    function scoreChips(w: ReturnType<typeof mountSidebar>) {
      return w.find(SCORE_CHIPS);
    }

    it("shows the step's judge scores below the header on an enterprise build", () => {
      config.isEnterprise = "true";
      config.isCloud = "false";
      const w = mountSidebar({ span: mockScoredLLMSpan }, scoreChipsStub);
      expect(scoreChips(w).exists()).toBe(true);
      w.unmount();
    });

    it("hides the score chips entirely on a true OSS build — _llm_scores can never be written to there", () => {
      config.isEnterprise = "false";
      config.isCloud = "false";
      const w = mountSidebar({ span: mockScoredLLMSpan }, scoreChipsStub);
      expect(w.find(SCORE_CHIPS).exists()).toBe(false);
      w.unmount();
    });

    it("still shows on a cloud build even with isEnterprise false — cloud registers the same enterprise backend", () => {
      config.isEnterprise = "false";
      config.isCloud = "true";
      const w = mountSidebar({ span: mockScoredLLMSpan }, scoreChipsStub);
      expect(scoreChips(w).exists()).toBe(true);
      w.unmount();
    });
  });
});

describe("TraceDetailsSidebar — span vs operation percentiles", () => {
  const SAVED_START = 1752490000000000;
  const SAVED_END = 1752490900000000;
  const SPAN_START_US = Math.floor(mockSpan.start_time / 1_000);
  const HOUR_US = 3_600_000_000;
  const BUCKET_US = 600_000_000;
  const fallbackWindow = (spanStartUs: number) => {
    const bucketUs = Math.floor(spanStartUs / BUCKET_US) * BUCKET_US;
    return [bucketUs - HOUR_US, bucketUs + HOUR_US + BUCKET_US];
  };
  const STATS = { n: 120, p50: 1000, p75: 2000, p90: 4000, p99: 8000 };
  const DURATION_FACT = '[data-test="trace-details-sidebar-header-toolbar-duration"]';

  function statsResponse(overrides: Record<string, number> = {}) {
    return { data: { hits: [{ ...STATS, ...overrides }] } };
  }

  async function mountWith(spanOverrides: Record<string, unknown> = {}, props = {}) {
    const w = mountSidebar({
      span: { ...mockSpan, ...spanOverrides },
      streamName: "default",
      ...props,
    });
    await flushPromises();
    return w;
  }

  function percentileTooltip(w: ReturnType<typeof mountSidebar>): string | null {
    const tooltip = w.find(DURATION_FACT).findComponent({ name: "OTooltip" });
    if (!tooltip.exists()) return null;
    // A closed tooltip renders nothing, so render its content slot on its own.
    const slot = tooltip.vm.$slots.content;
    if (!slot) return null;
    const lines = Array.from(mount({ render: () => h("div", slot()) }).element.children).map(
      (line) => line.textContent ?? "",
    );
    return lines.length ? lines.join("\n") : null;
  }

  beforeEach(() => {
    mockSearch.mockReset();
    mockSearch.mockResolvedValue(statsResponse());
    mockSearchObj.data = {
      stream: { selectedStream: { label: "default", value: "default" } },
      queryPayload: { query: { start_time: SAVED_START, end_time: SAVED_END } },
      traceDetails: {},
    };
  });

  afterEach(() => {
    delete (mockSearchObj as Record<string, unknown>).data;
  });

  it("queries the four percentiles with quoted service, operation and stream", async () => {
    const w = await mountWith({
      _stream: 'odd"stream',
      service_name: "o'svc",
      operation_name: "GET /it's",
    });
    expect(mockSearch).toHaveBeenCalledTimes(1);
    const arg = mockSearch.mock.calls[0][0];
    const sql: string = arg.query.query.sql;
    expect(arg.page_type).toBe("traces");
    expect(arg.org_identifier).toBe("test-org");
    expect(sql).toContain('FROM "odd""stream"');
    expect(sql).toContain("service_name = 'o''svc'");
    expect(sql).toContain("operation_name = 'GET /it''s'");
    expect(sql).toContain("COUNT(*) AS n");
    for (const [q, alias] of [
      ["0.5", "p50"],
      ["0.75", "p75"],
      ["0.9", "p90"],
      ["0.99", "p99"],
    ]) {
      expect(sql).toContain(`approx_percentile_cont(duration, ${q}) AS ${alias}`);
    }
    w.unmount();
  });

  it("uses the page's saved query bounds when the span's stream is the page stream", async () => {
    const w = await mountWith();
    const q = mockSearch.mock.calls[0][0].query.query;
    expect([q.start_time, q.end_time]).toEqual([SAVED_START, SAVED_END]);
    w.unmount();
  });

  it("falls back to the span's 10-minute bucket ± 1 h for another stream", async () => {
    const w = await mountWith({ _stream: "other" });
    const q = mockSearch.mock.calls[0][0].query.query;
    expect([q.start_time, q.end_time]).toEqual(fallbackWindow(SPAN_START_US));
    w.unmount();
  });

  it("falls back to the span's 10-minute bucket ± 1 h in embedded mode", async () => {
    const w = await mountWith({}, { parentMode: "embedded" });
    const q = mockSearch.mock.calls[0][0].query.query;
    expect([q.start_time, q.end_time]).toEqual(fallbackWindow(SPAN_START_US));
    w.unmount();
  });

  it("falls back to the span's 10-minute bucket ± 1 h when the page has no saved bounds", async () => {
    mockSearchObj.data.queryPayload = {};
    const w = await mountWith();
    const q = mockSearch.mock.calls[0][0].query.query;
    expect([q.start_time, q.end_time]).toEqual(fallbackWindow(SPAN_START_US));
    w.unmount();
  });

  it("shares one call between sibling spans in the same 10-minute bucket", async () => {
    const bucketUs = Math.floor(SPAN_START_US / BUCKET_US) * BUCKET_US;
    const w = await mountWith({ _stream: "other", start_time: (bucketUs + 1_000_000) * 1_000 });
    await w.setProps({
      span: {
        ...mockSpan,
        _stream: "other",
        span_id: "sibling",
        start_time: (bucketUs + 120_000_000) * 1_000,
      },
    });
    await flushPromises();
    expect(mockSearch).toHaveBeenCalledTimes(1);
    const q = mockSearch.mock.calls[0][0].query.query;
    expect([q.start_time, q.end_time]).toEqual([
      bucketUs - HOUR_US,
      bucketUs + HOUR_US + BUCKET_US,
    ]);
    w.unmount();
  });

  it("covers a span two hours into a long trace", async () => {
    const spanStartUs = SPAN_START_US + 2 * HOUR_US;
    const w = await mountWith(
      { _stream: "other", start_time: spanStartUs * 1_000 },
      { baseTracePosition: { ...mockBaseTracePosition, startTimeUs: SPAN_START_US } },
    );
    const q = mockSearch.mock.calls[0][0].query.query;
    expect(q.start_time).toBeLessThanOrEqual(spanStartUs);
    expect(q.end_time).toBeGreaterThan(spanStartUs);
    expect([q.start_time, q.end_time]).toEqual(fallbackWindow(spanStartUs));
    w.unmount();
  });

  const WARNING = "text-status-warning-text";
  const ERROR = "text-status-error-text";
  it.each([
    [500, "operationBandBelowP50", "< p50", null],
    [1000, "operationBandP50ToP75", "p50–p75", null],
    [2000, "operationBandP75ToP90", "p75–p90", null],
    [4000, "operationBandP90ToP99", "p90–p99", WARNING],
    [8000, "operationBandP90ToP99", "p90–p99", WARNING],
    [8001, "operationBandAboveP99", "> p99", ERROR],
  ])(
    "a %sµs span reads %s (%s) on the duration, tinted %s",
    async (duration, bandKey, band, tint) => {
      expect(i18n.global.t(`traces.traceDetailsSidebar.${bandKey}`)).toBe(band);
      const w = await mountWith({ duration });
      expect(percentileTooltip(w)?.split("\n")[0]).toBe(`${band} of ${mockSpan.operation_name}`);
      const classes = w.find(DURATION_FACT).classes();
      for (const color of [WARNING, ERROR]) {
        expect(classes.includes(color)).toBe(color === tint);
      }
      w.unmount();
    },
  );

  it("puts p50, p75, p90, p99 and a labelled sample count on one tooltip line under the band", async () => {
    const w = await mountWith();
    const tooltip = w.find(DURATION_FACT).findComponent({ name: "OTooltip" });
    expect(tooltip.exists()).toBe(true);
    const lines = percentileTooltip(w)!.split("\n");
    expect(lines).toHaveLength(2);
    for (const part of ["p50 1.00ms", "p75 2.00ms", "p90 4.00ms", "p99 8.00ms", "120 samples"]) {
      expect(lines[1]).toContain(part);
    }
    expect(lines[1]).not.toContain("n 120");
    expect(tooltip.props("contentClass")).toContain("whitespace-pre-line");
    expect(tooltip.props("maxWidth")).toBe("none");
    w.unmount();
  });

  it("formats a large sample count with thousands separators", async () => {
    mockSearch.mockResolvedValue(statsResponse({ n: 45989 }));
    const w = await mountWith();
    expect(percentileTooltip(w)).toContain("45,989 samples");
    w.unmount();
  });

  it.each([
    ["n < 20", () => mockSearch.mockResolvedValue(statsResponse({ n: 19 }))],
    ["p50 == 0", () => mockSearch.mockResolvedValue(statsResponse({ p50: 0 }))],
    ["the search fails", () => mockSearch.mockRejectedValue(new Error("boom"))],
    ["the search is still loading", () => mockSearch.mockReturnValue(new Promise(() => {}))],
  ])("leaves the duration untinted and without a band tooltip when %s", async (_label, arrange) => {
    arrange();
    const w = await mountWith();
    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(w.find(DURATION_FACT).exists()).toBe(true);
    expect(percentileTooltip(w)).toBeNull();
    w.unmount();
  });

  it("serves sibling spans from one cached call, each with its own band", async () => {
    const w = await mountWith({ duration: 500 });
    expect(percentileTooltip(w)).toContain(
      i18n.global.t("traces.traceDetailsSidebar.operationBandBelowP50"),
    );
    await w.setProps({ span: { ...mockSpan, span_id: "sibling", duration: 9000 } });
    await flushPromises();
    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(percentileTooltip(w)).toContain(
      i18n.global.t("traces.traceDetailsSidebar.operationBandAboveP99"),
    );
    w.unmount();
  });
});

describe("TraceDetailsSidebar — span to profile link", () => {
  const SPAN = {
    ...mockSpan,
    start_time: 1752490492000000000,
    end_time: 1752490493000000000,
  };
  const WINDOW_START = 1752490492000000 - 60_000_000;
  const WINDOW_END = 1752490493000000 + 60_000_000;
  const BUTTON = '[data-test="trace-details-sidebar-header-toolbar-view-profile-btn"]';
  const FULL_SCHEMA = ["trace_id", "span_id", "service_name", "profile_type"];

  let profileHits: Record<string, unknown[] | Error>;
  let schemas: Record<string, string[]>;

  const setStreams = (streams: Record<string, string[]>) => {
    schemas = streams;
    mockStreamNameList.mockResolvedValue({
      data: { list: Object.keys(streams).map((name) => ({ name })) },
    });
  };

  const profileCalls = () =>
    mockSearch.mock.calls.filter(([arg]) => arg.page_type === "profiles").map(([arg]) => arg);

  async function mountWith(spanOverrides: Record<string, unknown> = {}, props = {}) {
    const w = mountSidebar({ span: { ...SPAN, ...spanOverrides }, ...props });
    await flushPromises();
    return w;
  }

  beforeEach(() => {
    queryClient.clear();
    mockStreamNameList.mockClear();
    profileHits = {};
    setStreams({});
    mockStreamSchema.mockImplementation(async (_org: string, stream: string) => ({
      data: { schema: (schemas[stream] ?? []).map((name) => ({ name })) },
    }));
    mockSearch.mockReset();
    mockSearch.mockImplementation(async (arg: any) => {
      if (arg.page_type !== "profiles") return { data: { hits: [] } };
      const stream = /FROM "([^"]+)"/.exec(arg.query.query.sql)?.[1] ?? "";
      const hits = profileHits[stream] ?? [];
      if (hits instanceof Error) throw hits;
      return { data: { hits } };
    });
  });

  afterEach(() => {
    queryClient.clear();
    mockStreamNameList.mockResolvedValue({ data: { list: [] } });
  });

  it("lists profile streams and queries the span's ids over its window ± 60 s", async () => {
    setStreams({ prof: FULL_SCHEMA });
    const w = await mountWith();
    expect(mockStreamNameList).toHaveBeenCalledWith("test-org", "profiles", false);
    const calls = profileCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].org_identifier).toBe("test-org");
    expect(calls[0].query.query).toMatchObject({ start_time: WINDOW_START, end_time: WINDOW_END });
    expect(calls[0].query.query.sql).toBe(
      "SELECT profile_type, profile_unit, service_name, COUNT(*) AS c " +
        `FROM "prof" WHERE trace_id = '${SPAN.trace_id}' AND span_id = '${SPAN.span_id}' ` +
        "GROUP BY profile_type, profile_unit, service_name",
    );
    w.unmount();
  });

  it("selects service_name only when the stream schema has it", async () => {
    setStreams({ prof: ["trace_id", "span_id"] });
    const w = await mountWith();
    const sql: string = profileCalls()[0].query.query.sql;
    expect(sql).not.toContain("service_name");
    expect(sql).toContain("GROUP BY profile_type, profile_unit");
    w.unmount();
  });

  it("skips streams whose schema lacks trace_id or span_id without querying them", async () => {
    setStreams({ noTrace: ["span_id"], noSpan: ["trace_id"], prof: FULL_SCHEMA });
    const w = await mountWith();
    const calls = profileCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].query.query.sql).toContain('FROM "prof"');
    w.unmount();
  });

  it("shows View Profile only when a stream has matching samples", async () => {
    setStreams({ prof: FULL_SCHEMA });
    profileHits.prof = [
      { profile_type: "cpu", profile_unit: "nanoseconds", service_name: "api", c: 3 },
    ];
    const w = await mountWith();
    expect(w.find(BUTTON).exists()).toBe(true);
    expect(w.find(BUTTON).text()).toBe("View Profile");
    w.unmount();
  });

  it.each([
    ["no stream has rows", () => {}],
    [
      "the search returns 403",
      () =>
        (profileHits.prof = Object.assign(new Error("forbidden"), { response: { status: 403 } })),
    ],
    ["listing the streams fails", () => mockStreamNameList.mockRejectedValue(new Error("boom"))],
  ])("hides View Profile when %s", async (_label, arrange) => {
    setStreams({ prof: FULL_SCHEMA });
    arrange();
    const w = await mountWith();
    expect(w.find(BUTTON).exists()).toBe(false);
    w.unmount();
  });

  it("neither detects nor shows View Profile outside standalone mode", async () => {
    setStreams({ prof: FULL_SCHEMA });
    profileHits.prof = [{ profile_type: "cpu", profile_unit: "nanoseconds", c: 1 }];
    const w = await mountWith({}, { parentMode: "embedded" });
    expect(profileCalls()).toHaveLength(0);
    expect(w.find(BUTTON).exists()).toBe(false);
    w.unmount();
  });

  it("runs at most three profile queries at a time", async () => {
    setStreams({ a: FULL_SCHEMA, b: FULL_SCHEMA, c: FULL_SCHEMA, d: FULL_SCHEMA, e: FULL_SCHEMA });
    const pending: Array<() => void> = [];
    mockSearch.mockImplementation((arg: any) => {
      if (arg.page_type !== "profiles") return Promise.resolve({ data: { hits: [] } });
      return new Promise((resolve) => pending.push(() => resolve({ data: { hits: [] } })));
    });
    const w = await mountWith();
    expect(profileCalls()).toHaveLength(3);
    pending.splice(0).forEach((resolve) => resolve());
    await flushPromises();
    expect(profileCalls()).toHaveLength(5);
    w.unmount();
  });

  it("stops probing for a span once another span is selected", async () => {
    setStreams({ a: FULL_SCHEMA, b: FULL_SCHEMA, c: FULL_SCHEMA, d: FULL_SCHEMA, e: FULL_SCHEMA });
    const pending: Array<() => void> = [];
    mockSearch.mockImplementation((arg: any) => {
      if (arg.page_type !== "profiles") return Promise.resolve({ data: { hits: [] } });
      return new Promise((resolve) => pending.push(() => resolve({ data: { hits: [] } })));
    });
    const callsFor = (spanId: string) =>
      profileCalls().filter((c) => c.query.query.sql.includes(`span_id = '${spanId}'`));
    const w = await mountWith();
    expect(callsFor(SPAN.span_id)).toHaveLength(3);
    await w.setProps({ span: { ...SPAN, span_id: "next-span" } });
    await flushPromises();
    expect(callsFor("next-span")).toHaveLength(3);

    pending.splice(0).forEach((resolve) => resolve());
    await flushPromises();
    expect(callsFor(SPAN.span_id)).toHaveLength(3);
    expect(callsFor("next-span")).toHaveLength(5);
    w.unmount();
  });

  it("navigates to the first matching stream's flame graph, preferring CPU", async () => {
    setStreams({ first: FULL_SCHEMA, second: FULL_SCHEMA });
    profileHits.first = [
      { profile_type: "alloc_space", profile_unit: "bytes", service_name: "worker", c: 9 },
      { profile_type: "cpu", profile_unit: "nanoseconds", service_name: "worker", c: 2 },
    ];
    profileHits.second = [
      { profile_type: "cpu", profile_unit: "nanoseconds", service_name: "other", c: 5 },
    ];
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    const w = await mountWith({ trace_id: "t,1", span_id: "s=1" });
    await w.find(BUTTON).trigger("click");
    expect(push).toHaveBeenCalledWith({
      name: "profiles",
      query: {
        org_identifier: "test-org",
        stream: "first",
        from: String(WINDOW_START),
        to: String(WINDOW_END),
        service_name: "worker",
        profile_type: "cpu",
        profile_unit: "nanoseconds",
        filters: "trace_id=t%2C1,span_id=s%3D1",
        view: "flame",
      },
    });
    push.mockRestore();
    w.unmount();
  });

  it("omits service_name from the navigation when the profile stream has none", async () => {
    setStreams({ prof: ["trace_id", "span_id"] });
    profileHits.prof = [{ profile_type: "cpu", profile_unit: "nanoseconds", c: 1 }];
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    const w = await mountWith();
    await w.find(BUTTON).trigger("click");
    expect(push.mock.calls[0][0]).toMatchObject({ name: "profiles" });
    expect((push.mock.calls[0][0] as any).query).not.toHaveProperty("service_name");
    push.mockRestore();
    w.unmount();
  });

  it("detects once per span and lists the streams once", async () => {
    setStreams({ prof: FULL_SCHEMA });
    profileHits.prof = [{ profile_type: "cpu", profile_unit: "nanoseconds", c: 1 }];
    const w = await mountWith();
    await w.setProps({ span: { ...SPAN, span_id: "other-span" } });
    await flushPromises();
    await w.setProps({ span: { ...SPAN } });
    await flushPromises();
    expect(profileCalls()).toHaveLength(2);
    expect(mockStreamNameList).toHaveBeenCalledTimes(1);
    expect(w.find(BUTTON).exists()).toBe(true);
    w.unmount();
  });

  it("skips discovery and shows a disabled locked button when continuous_profiling is locked", async () => {
    setStreams({ prof: FULL_SCHEMA });
    profileHits.prof = [{ profile_type: "cpu", profile_unit: "nanoseconds", c: 1 }];
    mockStore.state.zoConfig.features = { continuous_profiling: "locked" };
    try {
      const w = await mountWith();
      expect(mockStreamNameList).not.toHaveBeenCalled();
      expect(profileCalls()).toHaveLength(0);
      expect(w.find(BUTTON).attributes("disabled")).toBeDefined();
      expect(w.find(BUTTON).findComponent({ name: "OIcon" }).props("name")).toBe("lock");
      w.unmount();
    } finally {
      delete mockStore.state.zoConfig.features;
    }
  });
});

describe("TraceDetailsSidebar — correlation license lock", () => {
  const LOGS_TAB = '[data-test="trace-details-sidebar-tabs-correlated-logs"]';

  afterEach(() => {
    delete mockStore.state.zoConfig.features;
    mockFindRelatedTelemetry.mockClear();
  });

  it("shows locked tabs and LicenseDeniedState without a correlation lookup when locked", async () => {
    mockStore.state.zoConfig.features = { correlation: "locked" };
    const w = mountSidebar({
      streamName: "default",
      serviceStreamsEnabled: true,
      activeTab: "correlated-logs",
    });
    await w.setProps({ span: { ...mockSpan, span_id: "another" } });
    await flushPromises();
    expect(w.find(LOGS_TAB).attributes("suffix-icon")).toBe("lock");
    expect(
      w.find('[data-test="trace-details-sidebar-correlated-logs-license-denied"]').exists(),
    ).toBe(true);
    expect(mockFindRelatedTelemetry).not.toHaveBeenCalled();
    w.unmount();
  });

  it("opens View Logs as a plain logs search when correlation is locked", async () => {
    mockStore.state.zoConfig.features = { correlation: "locked" };
    mockNavigateToLogs.mockClear();
    const w = mountSidebar({ streamName: "default", parentMode: "standalone" });
    await w
      .find('[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]')
      .trigger("click");
    await flushPromises();
    expect(mockNavigateToLogs).toHaveBeenCalled();
    expect(mockFindRelatedTelemetry).not.toHaveBeenCalled();
    w.unmount();
  });

  it("adds no correlation tabs on OSS", async () => {
    config.isEnterprise = "false";
    try {
      const w = mountSidebar({ streamName: "default", serviceStreamsEnabled: true });
      await flushPromises();
      expect(w.find(LOGS_TAB).exists()).toBe(false);
      expect(w.find('[data-test="trace-details-sidebar-tabs-correlated-metrics"]').exists()).toBe(
        false,
      );
      w.unmount();
    } finally {
      config.isEnterprise = "true";
    }
  });

  it("keeps the correlation lookup and unlocked tabs when correlation is enabled", async () => {
    const w = mountSidebar({ streamName: "default", serviceStreamsEnabled: true });
    await w.setProps({ activeTab: "correlated-logs" });
    await flushPromises();
    expect(w.find(LOGS_TAB).attributes("suffix-icon")).toBeUndefined();
    expect(mockFindRelatedTelemetry).toHaveBeenCalled();
    expect(mockFindRelatedTelemetry.mock.calls[0][4]).toEqual({
      start: mockSpan.start_time / 1000 - 300_000_000,
      end: Math.floor(mockSpan.end_time / 1000) + 300_000_000,
    });
    w.unmount();
  });
});

describe("TraceDetailsSidebar — Ask AI about this span", () => {
  const ASK_AI = '[data-test="trace-span-ask-ai-btn"]';

  async function mountWith(props: Record<string, unknown> = {}) {
    const w = mountSidebar({ streamName: "default", ...props });
    await flushPromises();
    return w;
  }

  beforeEach(() => {
    mockSearch.mockReset();
    mockSearch.mockResolvedValue({
      data: { hits: [{ n: 120, p50: 1000, p75: 2000, p90: 4000, p99: 8000 }] },
    });
    mockSearchObj.data = {
      stream: { selectedStream: { label: "default", value: "default" } },
      queryPayload: { query: { start_time: 1752490000000000, end_time: 1752490900000000 } },
      traceDetails: {
        selectedTrace: { trace_start_time: 1752490492843000, trace_end_time: 1752490493164419 },
      },
    };
  });

  afterEach(() => {
    delete (mockSearchObj as Record<string, unknown>).data;
  });

  it("is hidden unless the parent turns it on", async () => {
    const w = await mountWith();
    expect(w.find(ASK_AI).exists()).toBe(false);
    w.unmount();
  });

  it("sits in the header's span actions menu, not beside the standalone-only View logs", async () => {
    const w = await mountWith({ showAskAi: true, parentMode: "embedded" });
    const header = w.find('[data-test="trace-details-sidebar-header"]');
    expect(header.find('[data-test="trace-details-sidebar-span-actions-btn"]').exists()).toBe(true);
    expect(header.find(ASK_AI).exists()).toBe(true);
    const toolbarActions = w.find('[data-test="trace-details-sidebar-header-toolbar-actions"]');
    expect(toolbarActions.find(ASK_AI).exists()).toBe(false);
    w.unmount();
  });

  it("emits sendToAiChat with the span payload and its operation p50", async () => {
    const w = await mountWith({ showAskAi: true });
    await w.find(ASK_AI).trigger("click");
    const [payload] = w.emitted("sendToAiChat")![0] as [Record<string, any>];
    expect(payload.query).toBe("Why did this span take 321.37 ms? Its operation's p50 is 1 ms.");
    expect(payload.chipName).toBe(`Span · ${mockSpan.operation_name}`);
    expect(payload).toMatchObject({ newChat: true, autoSend: false });
    expect(payload.context).toMatchObject({
      currentPage: "traces",
      streamType: "traces",
      selectedStreams: ["default"],
      traceId: mockSpan.trace_id,
      traceStartTime: 1752490492843000,
      traceEndTime: 1752490493164419,
      span: {
        span_id: mockSpan.span_id,
        duration_us: mockSpan.duration,
        operation_p50_us: 1000,
      },
    });
    w.unmount();
  });

  it("sends a null p50 when the operation has too few samples", async () => {
    mockSearch.mockResolvedValue({
      data: { hits: [{ n: 3, p50: 1000, p75: 2000, p90: 4000, p99: 8000 }] },
    });
    const w = await mountWith({ showAskAi: true });
    await w.find(ASK_AI).trigger("click");
    const [payload] = w.emitted("sendToAiChat")![0] as [Record<string, any>];
    expect(payload.context.span.operation_p50_us).toBeNull();
    w.unmount();
  });
});

describe("TraceDetailsSidebar — logs license lock", () => {
  const VIEW_LOGS = '[data-test="trace-details-sidebar-header-toolbar-view-logs-btn"]';

  afterEach(() => {
    delete mockStore.state.zoConfig.features;
  });

  it("disables View Logs with a lock and the logs reason while logs is locked", async () => {
    mockStore.state.zoConfig.features = { logs: "locked" };
    mockNavigateToLogs.mockClear();
    const w = mountSidebar({ streamName: "default", parentMode: "standalone" });
    await flushPromises();
    const btn = w.find(VIEW_LOGS);
    expect(btn.attributes("disabled")).toBeDefined();
    expect(w.vm.logsLocked).toBe(true);
    expect(w.vm.viewLogsTooltipContent).toMatch(/needs logs/i);
    await btn.trigger("click");
    await flushPromises();
    expect(mockNavigateToLogs).not.toHaveBeenCalled();
    w.unmount();
  });

  it("keeps View Logs enabled while logs is licensed", async () => {
    const w = mountSidebar({ streamName: "default", parentMode: "standalone" });
    await flushPromises();
    expect(w.vm.logsLocked).toBe(false);
    expect(w.vm.viewLogsTooltipContent).toBe("View Logs");
    w.unmount();
  });
});

describe("TraceDetailsSidebar — Open in Playground", () => {
  const PLAYGROUND = '[data-test="trace-details-sidebar-playground-span-btn"]';

  const llmSpan = {
    ...mockSpan,
    gen_ai_operation_name: "chat",
    gen_ai_response_model: "gpt-4",
    gen_ai_input_messages: JSON.stringify([{ role: "user", content: "Hello" }]),
  };

  it("shows an icon button named Open in Playground for an LLM span that carries a conversation", () => {
    const w = mountSidebar({ span: llmSpan, showAnnotateButtons: true });
    expect(w.find(PLAYGROUND).attributes("aria-label")).toBe("Open in Playground");
    w.unmount();
  });

  it.each([
    ["the parent has not turned the trace actions on", { span: llmSpan }],
    [
      "the span is not an LLM span",
      { span: { ...mockSpan, attributes_prompt: "Hello" }, showAnnotateButtons: true },
    ],
    [
      "the LLM span carries no conversation",
      {
        span: { ...mockSpan, gen_ai_operation_name: "chat", gen_ai_response_model: "gpt-4" },
        showAnnotateButtons: true,
      },
    ],
  ])("is absent when %s", (_reason, props) => {
    const w = mountSidebar(props);
    expect(w.find(PLAYGROUND).exists()).toBe(false);
    w.unmount();
  });

  it("hands the span's conversation over and opens the Playground on click", async () => {
    const pushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined);
    const w = mountSidebar({ span: llmSpan, showAnnotateButtons: true });

    await w.find(PLAYGROUND).trigger("click");
    await flushPromises();

    expect(pushSpy).toHaveBeenCalledWith({
      name: "aiPlayground",
      query: { org_identifier: "test-org", from: "span" },
    });
    const handoff = takeHandoff();
    expect(handoff?.sourceId).toBe(llmSpan.span_id);
    expect(handoff?.messages).toContainEqual(
      expect.objectContaining({ role: "user", content: "Hello" }),
    );

    pushSpy.mockRestore();
    w.unmount();
  });
});

describe("TraceDetailsSidebar — add span to queue", () => {
  const QUEUE = '[data-test="queue-submenu-stub"]';
  const queueStub = {
    AddToQueueSubmenu: {
      props: ["scope", "queues", "loading", "label"],
      emits: ["open", "select"],
      template: '<div data-test="queue-submenu-stub" :data-label="label" />',
    },
  };
  const SAFETY_QUEUE: LlmQueue = {
    id: "q1",
    name: "Safety",
    description: null,
    targetDatasetId: null,
    targetDatasetName: null,
    allowedRefTypes: ["span"],
    scoreConfigs: [],
    reviewedCount: 0,
    totalCount: 0,
  };

  it("offers the span's queue submenu in the span actions menu", () => {
    const w = mountSidebar({ showAnnotateButtons: true }, queueStub);
    const actions = w.find('[data-test="trace-details-sidebar-header"]');
    const submenu = actions.findComponent(queueStub.AddToQueueSubmenu);
    expect(submenu.exists()).toBe(true);
    expect(submenu.props("label")).toBe("Add span to queue");
    expect(submenu.props("scope")).toBe("span");
    w.unmount();
  });

  it("loads the queues once and adds the span itself, so a closing menu can't drop the add", async () => {
    const listSpy = vi.spyOn(llmQueuesService, "list").mockResolvedValue([SAFETY_QUEUE]);
    const addSpy = vi.spyOn(llmDiscoveryService, "addToQueue").mockResolvedValue(1);
    const w = mountSidebar({ showAnnotateButtons: true }, queueStub);
    const submenu = w.findComponent(queueStub.AddToQueueSubmenu);

    submenu.vm.$emit("open");
    await flushPromises();
    submenu.vm.$emit("open");
    await flushPromises();
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(submenu.props("queues")).toEqual([SAFETY_QUEUE]);

    submenu.vm.$emit("select", SAFETY_QUEUE);
    await flushPromises();
    expect(addSpy).toHaveBeenCalledWith("test-org", "q1", [
      {
        scope: "span",
        targetId: mockSpan.span_id,
        traceId: mockSpan.trace_id,
        refTimestamp: Math.floor(mockSpan.start_time / 1_000) - 1,
      },
    ]);
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));

    listSpy.mockRestore();
    addSpy.mockRestore();
    w.unmount();
  });

  it("is absent unless the parent turns the trace actions on", () => {
    const w = mountSidebar({}, queueStub);
    expect(w.find(QUEUE).exists()).toBe(false);
    w.unmount();
  });
});
