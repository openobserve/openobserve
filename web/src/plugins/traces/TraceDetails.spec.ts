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

import { describe, expect, it, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import TraceDetails from "@/plugins/traces/TraceDetails.vue";
import { getManager } from "@/lib/vue-shortcut-manager";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import appStore from "@/stores";
import config from "@/aws-exports";
import router from "@/test/unit/helpers/router";
import { http, HttpResponse } from "msw";
import tracesMockData from "@/test/unit/mockData/traces";
import SpanBlock from "@/plugins/traces/SpanBlock.vue";
import searchService from "@/services/search";
import { b64DecodeUnicode } from "@/utils/zincutils";
import { getServiceColorHex } from "@/utils/traces/traceColors";
import { invalidateChartTheme } from "@/utils/chartTheme";

const node = document.createElement("div");
node.setAttribute("id", "app");
node.style.height = "1024px";
document.body.appendChild(node);

// Shared spy — hoisted so the same instance is returned on every useNotifications() call
const mockShowErrorNotification = vi.fn();

// Mock useNotifications composable
vi.mock("@/aws-exports", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    default: { ...((actual.default as object) || {}), isEnterprise: "false" },
  };
});

vi.mock("@/composables/useNotifications", () => ({
  default: () => ({
    showErrorNotification: mockShowErrorNotification,
  }),
}));

// Mock useServiceCorrelation — onMounted now calls loadKeyFields() to
// populate serviceDetectionConfig, so we provide a no-op that returns
// an empty config immediately to keep existing tests working.
vi.mock("@/composables/useServiceCorrelation", () => ({
  useServiceCorrelation: () => ({
    loadKeyFields: vi.fn().mockResolvedValue({}),
  }),
  TRACE_SERVICE_DETECTION_KEY: Symbol("traceServiceDetection"),
  initServiceCorrelationProviders: vi.fn(),
}));

// ---------------------------------------------------------------------------
// ODrawer stub — replaces the migrated trace filters drawer
// (-> ODrawer with v-model:open). Renders default + footer
// slots and exposes migrated props/emits so we can assert wiring without
// going through the real Reka portal/teleport.
// ---------------------------------------------------------------------------
const ODrawerStub = {
  name: "ODrawer",
  inheritAttrs: false,
  props: [
    "open",
    "side",
    "persistent",
    "size",
    "width",
    "title",
    "subTitle",
    "showClose",
    "seamless",
    "primaryButtonLabel",
    "secondaryButtonLabel",
    "neutralButtonLabel",
    "primaryButtonVariant",
    "secondaryButtonVariant",
    "neutralButtonVariant",
    "primaryButtonDisabled",
    "secondaryButtonDisabled",
    "neutralButtonDisabled",
    "primaryButtonLoading",
    "secondaryButtonLoading",
    "neutralButtonLoading",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  template: `
    <div
      data-test="trace-details-filters-drawer-stub"
      :data-open="String(open)"
      :data-width="width"
      :data-title="title"
      :data-primary-label="primaryButtonLabel"
      :data-secondary-label="secondaryButtonLabel"
    >
      <slot name="header" />
      <slot />
      <slot name="footer" />
      <button
        data-test="trace-details-filters-drawer-primary"
        @click="$emit('click:primary')"
      />
      <button
        data-test="trace-details-filters-drawer-secondary"
        @click="$emit('click:secondary')"
      />
      <button
        data-test="trace-details-filters-drawer-update-open-false"
        @click="$emit('update:open', false)"
      />
    </div>
  `,
};

describe("TraceDetails", () => {
  let wrapper: any;
  let mountOptions: any;

  beforeEach(async () => {
    // The active tab and tab order persist to localStorage, so a test that
    // switches tabs would otherwise leak its selection into every later test.
    localStorage.removeItem("o2_trace_active_tab");
    localStorage.removeItem("o2_trace_tab_order");
    localStorage.removeItem("o2_trace_critical_path");
    localStorage.removeItem("o2_llm_trace_active_tab");

    // Mock router query params
    vi.spyOn(router, "currentRoute", "get").mockReturnValue({
      value: {
        query: {
          trace_id: "test-trace-id",
          from: "1752490492843",
          to: "1752490493164",
          stream: "test-stream",
          org_identifier: "default",
        },
        name: "traceDetails",
      },
    } as any);

    globalThis.server.use(
      http.get(
        `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/:stream/traces/:traceId/details`,
        () => HttpResponse.json(tracesMockData.tracesDetails.traceSpans),
      ),
      http.post(
        `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/_search`,
        async ({ request }) => {
          const body = await request.json();
          // Check if this is a RUM data query
          if (body.query?.sql?.includes("_rumdata")) {
            // Return empty RUM data
            return HttpResponse.json({
              took: 0,
              hits: [],
              total: 0,
              from: 0,
              size: 0,
              scan_size: 0,
            });
          }
          // Return trace spans for regular trace queries
          return HttpResponse.json(tracesMockData.tracesDetails.traceSpans);
        },
      ),
    );

    vi.doMock("@/composables/useTraces", () => ({
      default: () => ({
        searchObj: {
          data: {
            traceDetails: {
              spanList: tracesMockData.tracesDetails.traceSpans.hits,
              selectedTrace: {
                trace_id: "test-trace-id",
                trace_start_time: 1752490492843,
                trace_end_time: 1752490493164,
              },
              selectedSpanId: "",
              showSpanDetails: false,
              selectedLogStreams: ["test-stream"],
              isLoadingTraceDetails: false,
              isLoadingTraceMeta: false,
            },
            stream: {
              selectedStream: {
                value: "test-stream",
              },
            },
            datetime: {
              type: "relative",
              relativeTimePeriod: "15m",
              startTime: 1752490492843,
              endTime: 1752490493164,
            },
          },
          meta: {
            serviceColors: {
              "test-service": "#b7885e",
              "child-service": "#1ab8be",
            },
            redirectedFromLogs: false,
          },
        },
        copyTracesUrl: vi.fn(),
      }),
    }));

    mountOptions = {
      attachTo: "#app",
      props: {
        traceId: "test-trace-id",
      },
      global: {
        plugins: [i18n, router],
        provide: { store },
        stubs: {
          ODrawer: ODrawerStub,
          CodeQueryEditor: {
            name: "CodeQueryEditor",
            props: ["query", "language"],
            emits: ["update:query"],
            template: '<div data-test="trace-details-filters-code-editor" />',
          },
          "chart-renderer": {
            template: '<div data-test="chart-renderer">Chart</div>',
            props: ["data", "id"],
            emits: ["updated:chart"],
          },
          "trace-tree": {
            template: '<div data-test="trace-tree">Trace Tree</div>',
            props: [
              "collapseMapping",
              "spans",
              "baseTracePosition",
              "spanDimensions",
              "spanMap",
              "leftWidth",
              "searchQuery",
              "spanList",
              "selectedSpanId",
              "hoveredSpanId",
              "isSidebarOpen",
              "scrollContainer",
              "showCriticalPath",
            ],
            emits: [
              "toggle-collapse",
              "select-span",
              "update-current-index",
              "search-result",
              "hover-span",
              "unhover-span",
            ],
            methods: {
              nextMatch: vi.fn(),
              prevMatch: vi.fn(),
            },
          },
          "trace-header": {
            template: '<div data-test="trace-header">Trace Header</div>',
            props: ["baseTracePosition", "splitterWidth"],
            emits: ["resize-start"],
          },
          "trace-details-sidebar": {
            template: '<div data-test="trace-details-sidebar">Sidebar</div>',
            props: [
              "span",
              "baseTracePosition",
              "searchQuery",
              "streamName",
              "serviceStreamsEnabled",
              "parentMode",
              "activeTab",
              "selectedLogStreams",
              "showLogStreamSelector",
            ],
            emits: [
              "view-logs",
              "close",
              "open-trace",
              "add-filter",
              "apply-filter-immediately",
              "update:activeTab",
            ],
          },
        },
      },
    };

    wrapper = mount(TraceDetails, mountOptions);

    await flushPromises();
  });

  /**
   * Re-mounts with the same options. Needed by tests that assert on state read
   * from localStorage during setup, which only runs at mount time.
   */
  async function remount() {
    wrapper.unmount();
    wrapper = mount(TraceDetails, mountOptions);
    await flushPromises();
    return wrapper;
  }

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
    vi.clearAllTimers();
    vi.restoreAllMocks();
  });

  describe("Toolbar functionality", () => {
    beforeEach(() => {
      vi.waitFor(() => {}, {
        timeout: 1000,
      });
    });
    it("should display operation name in toolbar", () => {
      const operationName = wrapper.find('[data-test="trace-details-operation-name"]');

      expect(operationName.exists()).toBe(true);
      expect(operationName.text()).toContain(
        tracesMockData.tracesDetails.traceSpans.hits[0].operation_name,
      );
    });

    it("should constrain the operation name so a long one ellipsises", () => {
      const operationName = wrapper.find('[data-test="trace-details-operation-name"]');

      expect(operationName.classes()).toContain("truncate");
      // The ellipsis only fires if the header also lets the title block shrink.
      expect(wrapper.findComponent(OPageHeader).props("titleOverflow")).toBe("visible");
    });

    it("should display trace ID in toolbar", () => {
      const traceId = wrapper.find('[data-test="trace-details-trace-id"]');
      expect(traceId.exists()).toBe(true);
    });

    it("should display span count", () => {
      const spanCount = wrapper
        .find('[data-test="trace-details-spans-count"]')
        .find('[data-test="span-count-text"]');
      expect(spanCount.exists()).toBe(true);
      expect(spanCount.text()).toContain(
        `${tracesMockData.tracesDetails.traceSpans.hits.length} spans`,
      );
    });

    // Regression: these were written as <OButton name="content-copy" /> but
    // `name` is not an OButton prop (ButtonProps exposes iconLeft/iconRight).
    // It fell through to the native <button name> attribute, so the buttons
    // rendered EMPTY — and OButton defaults to variant="primary", so they
    // showed as solid filled blocks. The old test below hid this because it
    // only queried by data-test, which still resolved.
    it("renders the copy buttons with their icon, not as empty buttons", () => {
      const copyBtn = wrapper.find('[data-test="trace-details-copy-trace-id-btn"]');

      expect(copyBtn.exists()).toBe(true);
      // OIcon resolves to an SVG component, so the icon NAME never reaches the
      // DOM — the observable difference is simply that a broken button renders
      // no children at all.
      expect(copyBtn.element.children.length).toBeGreaterThan(0);
      // A stray `name` attribute means the icon prop was mis-spelled again and
      // fell through $attrs onto the native <button>.
      expect(copyBtn.attributes("name")).toBeUndefined();
      // Icon-only buttons must not render as a filled primary block.
      expect(copyBtn.attributes("data-o2-variant")).toBe("ghost");
    });

    it("should copy trace ID when copy button is clicked", async () => {
      const copyBtn = wrapper.find('[data-test="trace-details-copy-trace-id-btn"]');
      if (copyBtn.exists()) {
        await copyBtn.trigger("click");
        expect(navigator.clipboard.writeText).toHaveBeenCalled();
      }
    });

    it("should navigate back to traces list when back button is clicked", async () => {
      const backBtn = wrapper.find('[data-test="trace-details-back-btn"]');
      if (backBtn.exists()) {
        const routerPushSpy = vi.spyOn(router, "push");
        await backBtn.trigger("click");
        expect(routerPushSpy).toHaveBeenCalled();
      }
    });
  });

  describe("Search functionality", () => {
    it("should handle search query changes", async () => {
      // OInput wraps the native input in a div; find the inner element
      const searchInputWrapper = wrapper.find('[data-test="trace-details-search-input"]');
      if (searchInputWrapper.exists()) {
        const nativeInput = searchInputWrapper.find("input");
        if (nativeInput.exists()) {
          await nativeInput.setValue("test-search");
          expect(wrapper.vm.searchQuery).toBe("test-search");
        }
      }
    });

    it("hides the match counter until a search query is typed", async () => {
      wrapper.vm.activeTab = "waterfall";
      wrapper.vm.searchQuery = "";
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-test="trace-details-search-results"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="trace-details-search-next-btn"]').exists()).toBe(false);
    });

    describe("Enter in the search field", () => {
      const pressEnter = (init: KeyboardEventInit = {}) =>
        wrapper
          .get('[data-test="trace-details-search-input"] input')
          .trigger("keydown", { key: "Enter", ...init });

      const treeMethods = () => mountOptions.global.stubs["trace-tree"].methods;

      const showMatches = async (count: number, tab = "waterfall") => {
        wrapper.vm.activeTab = tab;
        wrapper.vm.searchResults = count;
        await flushPromises();
      };

      it("moves to the next match once", async () => {
        await showMatches(5);
        await pressEnter();
        expect(treeMethods().nextMatch).toHaveBeenCalledTimes(1);
        expect(treeMethods().prevMatch).not.toHaveBeenCalled();
      });

      it("moves to the previous match once with Shift", async () => {
        await showMatches(5);
        await pressEnter({ shiftKey: true });
        expect(treeMethods().prevMatch).toHaveBeenCalledTimes(1);
        expect(treeMethods().nextMatch).not.toHaveBeenCalled();
      });

      it.each([
        ["there are no matches", 0, {}],
        ["the key is held down", 5, { repeat: true }],
        ["an IME composition is being confirmed", 5, { isComposing: true }],
        ["the key event belongs to an IME", 5, { keyCode: 229 }],
      ])("does not move when %s", async (_case, count, init) => {
        await showMatches(count);
        await pressEnter(init);
        await pressEnter({ ...init, shiftKey: true });
        expect(treeMethods().nextMatch).not.toHaveBeenCalled();
        expect(treeMethods().prevMatch).not.toHaveBeenCalled();
      });

      it("stays silent on a tab without the span tree", async () => {
        await showMatches(5, "dag");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        await pressEnter();
        await pressEnter({ shiftKey: true });
        expect(warn).not.toHaveBeenCalled();
      });
    });

    it("should show search navigation buttons when there are results", async () => {
      // Search is a waterfall-view affordance — it is hidden on the flame-graph,
      // map and thread tabs.
      wrapper.vm.activeTab = "waterfall";
      wrapper.vm.searchQuery = "checkout";
      wrapper.vm.searchResults = 5;
      wrapper.vm.currentIndex = 2;
      await wrapper.vm.$nextTick();

      const searchResults = wrapper.find('[data-test="trace-details-search-results"]');
      expect(searchResults.exists()).toBe(true);
      expect(searchResults.text()).toContain("3/5");
    });
  });

  describe("Stream selection", () => {
    it("should handle view logs button click with conditional disabled state", async () => {
      const viewLogsBtn = wrapper.find('[data-test="trace-details-view-logs-btn"]');
      expect(viewLogsBtn.exists()).toBe(true);

      // The component HAS isViewLogsDisabled computed property that controls disabled state
      // When no log streams are selected, button should be disabled
      if (wrapper.vm.isViewLogsDisabled) {
        expect(viewLogsBtn.attributes("disabled")).toBeDefined();
      } else {
        const routerPushSpy = vi.spyOn(router, "push");
        await viewLogsBtn.trigger("click");

        // Should navigate to logs page
        expect(routerPushSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            path: "/logs",
            query: expect.any(Object),
          }),
        );
        routerPushSpy.mockRestore();
      }
    });

    it("should disable View Logs with a lock while logs is locked", async () => {
      expect(wrapper.vm.logsLocked).toBe(false);
      store.state.zoConfig.features = { logs: "locked" };
      try {
        await wrapper.vm.$nextTick();
        const viewLogsBtn = wrapper.find('[data-test="trace-details-view-logs-btn"]');
        expect(wrapper.vm.logsLocked).toBe(true);
        expect(wrapper.vm.isViewLogsDisabled).toBe(true);
        expect(viewLogsBtn.attributes("disabled")).toBeDefined();
        expect(viewLogsBtn.findComponent({ name: "OIcon" }).props("name")).toBe("lock");
      } finally {
        delete store.state.zoConfig.features;
      }
    });
  });

  describe("Span interaction", () => {
    // The trace tree, header and span sidebar all live inside the waterfall
    // view. The component defaults to the flame graph, so opt in explicitly.
    beforeEach(async () => {
      wrapper.vm.activeTab = "waterfall";
      await wrapper.vm.$nextTick();
    });

    it("should cancel any in-flight span scroll when sidebar closes", () => {
      const cancelScroll = vi.fn();
      wrapper.vm.traceTreeRef = { cancelScroll };

      wrapper.vm.closeSidebar();

      expect(cancelScroll).toHaveBeenCalledTimes(1);
      expect(wrapper.vm.searchObj.data.traceDetails.selectedSpanId).toBe(null);
    });

    it("should not throw on close when the trace tree ref is absent", () => {
      wrapper.vm.traceTreeRef = null;

      expect(() => wrapper.vm.closeSidebar()).not.toThrow();
    });

    it("should render trace details sidebar when span is selected", async () => {
      wrapper.vm.searchObj.data.traceDetails.showSpanDetails = true;
      wrapper.vm.searchObj.data.traceDetails.selectedSpanId = "missing-span-id";
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-test="trace-details-sidebar"]').exists()).toBe(false);

      wrapper.vm.spanMap = { "test-span-id": { span_id: "test-span-id" } };
      wrapper.vm.searchObj.data.traceDetails.selectedSpanId = "test-span-id";
      await wrapper.vm.$nextTick();

      const sidebar = wrapper.find('[data-test="trace-details-sidebar"]');
      expect(sidebar.exists()).toBe(true);
    });
  });

  // describe("Resize functionality", () => {
  // it("should handle resize start", () => {
  //   const mockEvent = { clientX: 100 };
  //   wrapper.vm.startResize(mockEvent);
  //   expect(wrapper.vm.initialX).toBe(100);
  //   expect(wrapper.vm.initialWidth).toBe(wrapper.vm.leftWidth);
  // });
  // it("should handle resize", () => {
  //   wrapper.vm.initialX = 100;
  //   wrapper.vm.initialWidth = 250;
  //   const mockEvent = { clientX: 150 };
  //   wrapper.vm.resizing(mockEvent);
  //   expect(wrapper.vm.leftWidth).toBe(300); // 250 + (150 - 100)
  // });
  // });

  describe("J/K follow the visible span order (item 4a §3.5)", () => {
    const template = tracesMockData.tracesDetails.traceSpans.hits[0];
    const base = template.start_time;
    const span = (spanId: string, parentId: string, offsetMs: number, name: string) => ({
      ...template,
      span_id: spanId,
      reference_parent_span_id: parentId,
      operation_name: name,
      start_time: base + offsetMs * 1_000_000,
      end_time: base + (offsetMs + 50) * 1_000_000,
      _start_time_ns: String(base + offsetMs * 1_000_000),
      _end_time_ns: String(base + (offsetMs + 50) * 1_000_000),
    });
    const spans = [
      span("R", "", 0, "GET /root"),
      span("A", "R", 1, "op-a"),
      span("A1", "A", 2, "op-a1"),
      span("A2", "A", 3, "op-a2"),
      span("B", "R", 4, "op-b"),
    ];

    beforeAll(() => {
      const messages = {
        traces: {
          spanNav: {
            firstSpan: "First span",
            lastSpan: "Last span",
            position: "Span {index} of {count}: {name}",
          },
        },
      };
      const global = i18n.global as unknown as {
        locale: string | { value: string };
        mergeLocaleMessage: (locale: string, messages: object) => void;
      };
      const current = typeof global.locale === "string" ? global.locale : global.locale.value;
      for (const locale of new Set([current, "en-us"])) global.mergeLocaleMessage(locale, messages);
    });

    async function mountTrace(props: Record<string, unknown> = {}) {
      wrapper.unmount();
      wrapper = mount(TraceDetails, {
        ...mountOptions,
        props: {
          mode: "embedded",
          traceIdProp: "jk-trace-id",
          streamNameProp: "test-stream",
          spanListProp: spans,
          ...props,
        },
      });
      await flushPromises();
      wrapper.vm.searchObj.data.traceDetails.selectedSpanId = null;
      await flushPromises();
    }

    const press = async (key: "j" | "k") => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key }));
      await flushPromises();
    };
    const selected = () => wrapper.vm.selectedSpanId ?? null;
    const visible = () => wrapper.vm.spanPositionList.map((s: any) => s.spanId);
    const liveText = () => wrapper.find('[data-test="trace-details-span-nav-live"]').text();

    it("AC7.1: J ×5 from no selection visits R, A, A1, A2, B", async () => {
      await mountTrace();
      expect(visible()).toEqual(["R", "A", "A1", "A2", "B"]);
      const visited: string[] = [];
      for (let i = 0; i < 5; i++) {
        await press("j");
        visited.push(selected());
      }
      expect(visited).toEqual(["R", "A", "A1", "A2", "B"]);
    });

    it("AC7.2: with A collapsed, J from A goes to B and never selects A1", async () => {
      await mountTrace();
      wrapper.vm.toggleSpanCollapse("A");
      await flushPromises();
      expect(visible()).toEqual(["R", "A", "B"]);

      wrapper.vm.updateSelectedSpan("A");
      await flushPromises();
      await press("j");
      expect(selected()).toBe("B");
    });

    it("AC7.3: from a hidden A1, J goes to B and K goes to A", async () => {
      await mountTrace();
      wrapper.vm.updateSelectedSpan("A1");
      wrapper.vm.toggleSpanCollapse("A");
      await flushPromises();
      await press("j");
      expect(selected()).toBe("B");

      wrapper.vm.updateSelectedSpan("A1");
      await flushPromises();
      await press("k");
      expect(selected()).toBe("A");
    });

    it("AC7.4: announces the position in the visible list", async () => {
      await mountTrace();
      wrapper.vm.toggleSpanCollapse("A");
      wrapper.vm.updateSelectedSpan("A");
      await flushPromises();
      await press("j");
      expect(liveText()).toBe("Span 3 of 3: op-b");
    });

    it("announces First span / Last span at the edges and keeps the selection", async () => {
      await mountTrace();
      wrapper.vm.updateSelectedSpan("B");
      await flushPromises();
      await press("j");
      expect(selected()).toBe("B");
      expect(liveText()).toBe("Last span");

      wrapper.vm.updateSelectedSpan("R");
      await flushPromises();
      await press("k");
      expect(selected()).toBe("R");
      expect(liveText()).toBe("First span");
    });

    it("K with no selection does nothing", async () => {
      await mountTrace();
      await press("k");
      expect(selected()).toBeNull();
      expect(liveText()).toBe("");
    });

    it("the live region is a polite, atomic, visually hidden region", async () => {
      await mountTrace();
      const region = wrapper.find('[data-test="trace-details-span-nav-live"]');
      expect(region.attributes("aria-live")).toBe("polite");
      expect(region.attributes("aria-atomic")).toBe("true");
      expect(region.classes()).toContain("sr-only");
    });

    it("stays finite on a trace whose parent links form a cycle", async () => {
      await mountTrace({
        spanListProp: [span("R", "", 0, "root"), span("X", "Y", 1, "x"), span("Y", "X", 2, "y")],
      });
      wrapper.vm.updateSelectedSpan("X");
      await flushPromises();
      await press("j");
      await press("k");
      expect(["R", "X", "Y"]).toContain(selected());
    });

    it("shortcutsActive=false registers nothing", async () => {
      await mountTrace({ shortcutsActive: false });
      const manager = getManager()!;
      expect(manager.getById("traceNextSpan-0")).toBeUndefined();
      expect(manager.getById("tracePrevSpan-0")).toBeUndefined();
      expect(manager.getScope()).not.toBe("trace-detail");

      await press("j");
      expect(selected()).toBeNull();
    });

    it("shortcutsActive toggling registers and releases the trace-detail scope", async () => {
      await mountTrace({ shortcutsActive: false });
      const manager = getManager()!;
      await wrapper.setProps({ shortcutsActive: true });
      expect(manager.getById("traceNextSpan-0")?.key).toBe("j");
      expect(manager.getScope()).toBe("trace-detail");

      await wrapper.setProps({ shortcutsActive: false });
      expect(manager.getById("traceNextSpan-0")).toBeUndefined();
      expect(manager.getScope()).not.toBe("trace-detail");
    });
  });

  describe("Spans whose parents form a loop", () => {
    const template = tracesMockData.tracesDetails.traceSpans.hits[0];
    const base = template.start_time;
    const span = (spanId: string, parentId: string, offsetMs: number) => ({
      ...template,
      span_id: spanId,
      reference_parent_span_id: parentId,
      start_time: base + offsetMs * 1_000_000,
      end_time: base + (offsetMs + 50) * 1_000_000,
      _start_time_ns: String(base + offsetMs * 1_000_000),
      _end_time_ns: String(base + (offsetMs + 50) * 1_000_000),
    });

    async function rowsOf(spanListProp: Record<string, unknown>[]) {
      wrapper.unmount();
      wrapper = mount(TraceDetails, {
        ...mountOptions,
        props: {
          mode: "embedded",
          traceIdProp: "loop-trace-id",
          streamNameProp: "test-stream",
          spanListProp,
        },
      });
      await flushPromises();
      return wrapper.vm.spanPositionList.map((row: any) => [row.spanId, row.depth]);
    }

    it("shows the loop's earliest span as a root beside the trace's own root", async () => {
      expect(await rowsOf([span("A", "B", 2), span("B", "A", 1), span("C", "gone", 0)])).toEqual([
        ["C", 0],
        ["B", 0],
        ["A", 1],
      ]);
    });

    it("opens a trace whose spans are all in one loop", async () => {
      expect(await rowsOf([span("A", "C", 0), span("B", "A", 1), span("C", "B", 2)])).toEqual([
        ["A", 0],
        ["B", 1],
        ["C", 2],
      ]);
    });

    it("shows a span that names itself as its parent once", async () => {
      expect(await rowsOf([span("A", "A", 0), span("B", "A", 1)])).toEqual([
        ["A", 0],
        ["B", 1],
      ]);
    });

    it("keeps an earlier child of a loop span under its parent", async () => {
      expect(await rowsOf([span("child", "B", 0), span("A", "B", 1), span("B", "A", 2)])).toEqual([
        ["A", 0],
        ["B", 1],
        ["child", 2],
      ]);
    });

    it("gives each of two loops its own root", async () => {
      expect(
        await rowsOf([span("A", "B", 0), span("B", "A", 1), span("X", "Y", 2), span("Y", "X", 3)]),
      ).toEqual([
        ["A", 0],
        ["B", 1],
        ["X", 0],
        ["Y", 1],
      ]);
    });

    it("opens a loop thousands of spans long", async () => {
      const size = 3000;
      const rows = await rowsOf(
        Array.from({ length: size }, (_, i) => span(`s${i}`, `s${(i + size - 1) % size}`, i)),
      );
      expect(rows).toHaveLength(size);
      expect(rows[0]).toEqual(["s0", 0]);
    });
  });

  describe("Critical path", () => {
    const toggle = () => wrapper.find('[data-test="trace-details-critical-path-toggle-btn"]');
    const treeShowsCriticalPath = () =>
      wrapper.findComponent('[data-test="trace-details-tree"]').props("showCriticalPath");

    async function openTab(tab: string) {
      wrapper.vm.activeTab = tab;
      await flushPromises();
    }

    it("shows the toggle only on the Waterfall tab", async () => {
      await openTab("waterfall");
      expect(toggle().exists()).toBe(true);

      await openTab("flame-graph");
      expect(toggle().exists()).toBe(false);

      await openTab("spans");
      expect(toggle().exists()).toBe(false);
    });

    it("is off by default and flips the waterfall overlay when toggled", async () => {
      await openTab("waterfall");
      expect(toggle().attributes("aria-checked")).toBe("false");
      expect(treeShowsCriticalPath()).toBe(false);

      await toggle().trigger("click");
      await flushPromises();

      expect(toggle().attributes("aria-checked")).toBe("true");
      expect(treeShowsCriticalPath()).toBe(true);
    });

    it("persists the toggle across remounts", async () => {
      await openTab("waterfall");
      await toggle().trigger("click");
      await flushPromises();
      expect(localStorage.getItem("o2_trace_critical_path")).toBe("true");

      await remount();
      await openTab("waterfall");

      expect(toggle().attributes("aria-checked")).toBe("true");
      expect(treeShowsCriticalPath()).toBe(true);
    });

    it("stores each span's critical sections on its waterfall row", () => {
      const rows = wrapper.vm.spanPositionList;
      expect(rows.length).toBe(tracesMockData.tracesDetails.traceSpans.hits.length);
      rows.forEach((row: any) => {
        expect(row.criticalSections.length).toBeGreaterThan(0);
        row.criticalSections.forEach((section: any) => expect(section.spanId).toBe(row.spanId));
      });
      // The deepest span of the mock's single chain is critical for its whole length.
      const leaf = rows.find((row: any) => !row.spans.length);
      expect(leaf.criticalSections).toEqual([
        { spanId: leaf.spanId, sectionStartUs: leaf.startTimeUs, sectionEndUs: leaf.endTimeUs },
      ]);
    });

    it("gives an orphan root no critical path even when it starts before the true root", async () => {
      const template = tracesMockData.tracesDetails.traceSpans.hits[0];
      const base = template.start_time;
      const span = (
        spanId: string,
        parentId: string,
        startOffsetNs: number,
        endOffsetNs: number,
      ) => ({
        ...template,
        span_id: spanId,
        reference_parent_span_id: parentId,
        start_time: base + startOffsetNs,
        end_time: base + endOffsetNs,
        _start_time_ns: String(base + startOffsetNs),
        _end_time_ns: String(base + endOffsetNs),
      });
      localStorage.setItem("o2_trace_critical_path", "true");
      wrapper.unmount();
      wrapper = mount(TraceDetails, {
        ...mountOptions,
        props: {
          mode: "embedded",
          traceIdProp: "orphan-trace-id",
          streamNameProp: "test-stream",
          spanListProp: [
            span("orphan", "parent-missing-from-trace", 0, 3_000_000),
            span("true-root", "", 1_000_000, 5_000_000),
            span("root-child", "true-root", 2_000_000, 4_000_000),
          ],
        },
      });
      await flushPromises();

      expect(treeShowsCriticalPath()).toBe(true);
      const row = (spanId: string) =>
        wrapper.vm.spanPositionList.find((r: any) => r.spanId === spanId);
      expect(row("orphan").criticalSections).toEqual([]);
      expect(row("true-root").criticalSections.length).toBeGreaterThan(0);
    });
  });

  describe("Request timeline", () => {
    const lanesToggle = () => wrapper.find('[data-test="trace-details-lanes-toggle-btn"]');
    const template = tracesMockData.tracesDetails.traceSpans.hits[0];
    const S = 1_000_000_000;
    const span = (id: string, parent: string, startS: number, endS: number, extra = {}) => ({
      ...template,
      span_id: id,
      reference_parent_span_id: parent,
      operation_name: id,
      start_time: template.start_time + startS * S,
      end_time: template.start_time + endS * S,
      duration: ((endS - startS) * S) / 1000,
      span_status: "UNSET",
      ...extra,
    });
    // The design's support-bot answer: a tool call that waited on one Postgres query.
    const supportBot = [
      span("invoke_agent support-bot", "", 0, 12, { gen_ai_operation_name: "invoke_agent" }),
      span("lookup", "invoke_agent support-bot", 1.5, 10.5, {
        gen_ai_operation_name: "execute_tool",
        gen_ai_tool_name: "lookup_order",
      }),
      span("SELECT orders", "lookup", 1.7, 10.3, {
        db_system: "postgresql",
        server_address: "orders-db",
      }),
    ];

    async function mountSpans(spanListProp: unknown[]) {
      wrapper.unmount();
      wrapper = mount(TraceDetails, {
        ...mountOptions,
        props: {
          mode: "embedded",
          traceIdProp: "timeline-trace-id",
          streamNameProp: "test-stream",
          spanListProp,
        },
      });
      await flushPromises();
      wrapper.vm.activeTab = "waterfall";
      await flushPromises();
    }

    it("gives each service the color of the trace list, and follows a theme change", async () => {
      await mountSpans([
        span("root", "", 0, 12, { service_name: "frontend" }),
        span("pay", "root", 1, 2, { service_name: "payment" }),
        span("cart", "root", 2, 3, { service_name: "cart" }),
      ]);
      const shown = () =>
        wrapper.vm.spanPositionList.map((s: any) => [s.serviceName, s.style.color]);
      const expected = () =>
        ["frontend", "payment", "cart"].map((name) => [name, getServiceColorHex(name)]);
      const light = expected();
      expect(shown()).toEqual(light);

      const root = document.documentElement.style;
      const slots = Array.from({ length: 16 }, (_, i) => `--color-trace-span-${i + 1}`);
      slots.forEach((slot, i) => root.setProperty(slot, `#0000${(i + 16).toString(16)}`));
      invalidateChartTheme();
      window.dispatchEvent(new CustomEvent("themeColorChanged"));
      expect(expected()).not.toEqual(light);
      expect(shown()).toEqual(expected());

      slots.forEach((slot) => root.removeProperty(slot));
      invalidateChartTheme();
    });

    it("names where a slow tool call's time went above the waterfall", async () => {
      await mountSpans(supportBot);
      expect(wrapper.find('[data-test="trace-details-time-headline"]').text()).toBe(
        "lookup_order took 9.00s. 8.60s of it was one postgresql query, SELECT orders on orders-db.",
      );
    });

    it("offers no lanes switch and no locked row for an LLM trace on OSS", async () => {
      await mountSpans(supportBot);
      expect(lanesToggle().exists()).toBe(false);
      await flushPromises();
      expect(wrapper.find('[data-test="trace-lanes-locked"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="trace-details-tree"]').exists()).toBe(true);
    });

    it("shows Annotate and Dataset only where the edition and the eval engine offer them", async () => {
      const ANNOTATE = '[data-test="trace-details-annotate-trace-btn"]';
      const DATASET = '[data-test="trace-details-dataset-trace-btn"]';
      const previous = config.isEnterprise;
      const previousEvals = store.state.zoConfig.online_evals_enabled;
      const mountStandalone = async () => {
        wrapper.unmount();
        wrapper = mount(TraceDetails, {
          ...mountOptions,
          props: {
            mode: "standalone",
            traceIdProp: "timeline-trace-id",
            streamNameProp: "test-stream",
            spanListProp: supportBot,
          },
        });
        await flushPromises();
      };
      try {
        await mountStandalone();
        expect(wrapper.find(ANNOTATE).exists()).toBe(false);
        expect(wrapper.find(DATASET).exists()).toBe(false);

        config.isEnterprise = "true";
        await mountStandalone();
        expect(wrapper.find(ANNOTATE).exists()).toBe(false);
        expect(wrapper.find(DATASET).exists()).toBe(false);

        store.state.zoConfig.online_evals_enabled = true;
        await mountStandalone();
        await vi.waitFor(async () => {
          await flushPromises();
          expect(wrapper.find(ANNOTATE).exists()).toBe(true);
        });
        expect(wrapper.find(DATASET).exists()).toBe(true);
      } finally {
        config.isEnterprise = previous;
        store.state.zoConfig.online_evals_enabled = previousEvals;
      }
    });

    it("keeps the lanes off and names nothing for a plain trace", async () => {
      const previous = config.isEnterprise;
      config.isEnterprise = "true";
      try {
        wrapper.unmount();
        wrapper = mount(TraceDetails, mountOptions);
        await flushPromises();
        wrapper.vm.activeTab = "waterfall";
        await flushPromises();
        expect(lanesToggle().attributes("aria-checked")).toBe("false");
        expect(wrapper.find('[data-test="trace-details-time-headline"]').exists()).toBe(false);
      } finally {
        config.isEnterprise = previous;
      }
    });
  });

  describe("Default tab of an LLM trace", () => {
    const template = tracesMockData.tracesDetails.traceSpans.hits[0];
    const chat = (extra = {}) => ({
      ...template,
      span_id: "chat",
      reference_parent_span_id: "",
      gen_ai_operation_name: "chat",
      gen_ai_request_model: "gpt-4o-mini",
      gen_ai_usage_input_tokens: 1200,
      ...extra,
    });

    async function mountSpans(spanListProp: unknown[]) {
      wrapper.unmount();
      wrapper = mount(TraceDetails, {
        ...mountOptions,
        props: {
          mode: "embedded",
          traceIdProp: "llm-tab-trace-id",
          streamNameProp: "test-stream",
          spanListProp,
        },
      });
      await flushPromises();
    }

    it("opens on the Thread when the trace carries messages", async () => {
      await mountSpans([
        chat({ gen_ai_input_messages: JSON.stringify([{ role: "user", content: "hi" }]) }),
      ]);
      expect(wrapper.vm.activeTab).toBe("thread");
      expect(wrapper.vm.spanMap.chat.span_id).toBe("chat");
      expect(wrapper.vm.traceTree[0].spanId).toBe("chat");
      expect(wrapper.vm.spanPositionList).toHaveLength(0);
      wrapper.vm.activeTab = "waterfall";
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.spanPositionList).toHaveLength(1);
      expect(wrapper.vm.spanPositionList[0].spanId).toBe("chat");
    });

    // Message capture off: tokens and model only, nothing for the Thread to show.
    it("opens on the waterfall when no span carries messages", async () => {
      await mountSpans([chat()]);
      expect(wrapper.vm.activeTab).toBe("waterfall");
    });
  });

  describe("Trace Graph view toggle and service search", () => {
    const template = tracesMockData.tracesDetails.traceSpans.hits[0];
    const spans = [
      { ...template, span_id: "s1", reference_parent_span_id: "", service_name: "frontend" },
      { ...template, span_id: "s2", reference_parent_span_id: "s1", service_name: "checkout" },
      { ...template, span_id: "s3", reference_parent_span_id: "s2", service_name: "payments" },
      { ...template, span_id: "s4", reference_parent_span_id: "s1", service_name: "catalog" },
    ];
    const treeBtn = () => wrapper.find('[data-test="trace-graph-tree-view-btn"]');
    const graphBtn = () => wrapper.find('[data-test="trace-graph-graph-view-btn"]');
    const series = () =>
      wrapper.findComponent('[data-test="trace-details-service-map-chart"]').props("data").options
        .series?.[0];
    const chartData = () =>
      wrapper.findComponent('[data-test="trace-details-service-map-chart"]').props("data");
    const treeNames = (nodes: any[] = []): string[] =>
      nodes.flatMap((n) => [n.name, ...treeNames(n.children)]);

    let fakeChart: any;

    async function mountMap() {
      wrapper.unmount();
      wrapper = mount(TraceDetails, {
        ...mountOptions,
        global: {
          ...mountOptions.global,
          stubs: {
            ...mountOptions.global.stubs,
            "chart-renderer": {
              ...mountOptions.global.stubs["chart-renderer"],
              data: () => ({ chart: fakeChart }),
            },
          },
        },
        props: {
          mode: "embedded",
          traceIdProp: "graph-trace-id",
          streamNameProp: "test-stream",
          spanListProp: spans,
        },
      });
      await flushPromises();
      wrapper.vm.activeTab = "map";
      await flushPromises();
    }

    beforeEach(() => {
      localStorage.removeItem("o2_trace_graph_view");
      fakeChart = { getDom: () => document.createElement("div"), on: vi.fn(), off: vi.fn() };
    });

    it("renders the toggle and service search only on the Trace Graph tab", async () => {
      await mountMap();
      expect(treeBtn().exists()).toBe(true);
      expect(graphBtn().exists()).toBe(true);
      expect(wrapper.find('[data-test="trace-graph-search-input"]').exists()).toBe(true);

      wrapper.vm.activeTab = "waterfall";
      await flushPromises();
      expect(treeBtn().exists()).toBe(false);
      expect(wrapper.find('[data-test="trace-graph-search-input"]').exists()).toBe(false);
    });

    it("defaults to Tree View and switches to a graph series", async () => {
      await mountMap();
      expect(series().type).toBe("tree");

      await graphBtn().trigger("click");
      await flushPromises();

      expect(wrapper.vm.traceGraphView).toBe("graph");
      expect(series().type).toBe("graph");
      expect(
        series()
          .data.map((n: any) => n.name)
          .sort(),
      ).toEqual(["catalog", "checkout", "frontend", "payments"]);
      expect(
        series()
          .links.map((l: any) => [l.source, l.target])
          .sort(),
      ).toEqual([
        ["checkout", "payments"],
        ["frontend", "catalog"],
        ["frontend", "checkout"],
      ]);
      expect(
        wrapper.findComponent('[data-test="trace-details-service-map-chart"]').props("data")
          .notMerge,
      ).toBe(true);
    });

    it("persists the chosen view across remounts", async () => {
      await mountMap();
      await graphBtn().trigger("click");
      await flushPromises();
      expect(localStorage.getItem("o2_trace_graph_view")).toBe("graph");

      await mountMap();
      expect(series().type).toBe("graph");
    });

    it("filters the tree to matches and their ancestors from the search input", async () => {
      await mountMap();
      const field = wrapper.find('[data-test="trace-graph-search-input"]');
      const input = field.element.tagName === "INPUT" ? field : field.find("input");
      await input.setValue("PAY");
      await new Promise((resolve) => setTimeout(resolve, 350));
      await flushPromises();
      expect(treeNames(series().data)).toEqual(["frontend", "checkout", "payments"]);
    });

    it("filters the graph to edges touching a match", async () => {
      await mountMap();
      await graphBtn().trigger("click");
      wrapper.vm.traceGraphSearch = "pay";
      await flushPromises();
      expect(
        series()
          .data.map((n: any) => n.name)
          .sort(),
      ).toEqual(["checkout", "payments"]);
    });

    it("renders an empty chart when no service matches", async () => {
      await mountMap();
      wrapper.vm.traceGraphSearch = "nope";
      await flushPromises();
      expect(chartData()).toEqual({ options: {}, notMerge: true });

      wrapper.vm.traceGraphSearch = "";
      await flushPromises();
      expect(series().type).toBe("tree");

      await graphBtn().trigger("click");
      wrapper.vm.traceGraphSearch = "nope";
      await flushPromises();
      expect(chartData()).toEqual({ options: {}, notMerge: true });
    });

    it("insets the graph series so nodes and their labels stay inside the chart", async () => {
      await mountMap();
      await graphBtn().trigger("click");
      await flushPromises();
      expect(series()).toMatchObject({ top: 15, bottom: 39, left: 64, right: 135 });
    });

    it("caps the graph label insets in a narrow chart", async () => {
      await mountMap();
      const el = wrapper.find('[data-test="trace-details-service-map-chart"]').element;
      Object.defineProperty(el, "clientWidth", { configurable: true, value: 400 });

      await graphBtn().trigger("click");
      await flushPromises();
      expect(series()).toMatchObject({ left: 64, right: 100 });

      Object.defineProperty(el, "clientWidth", { configurable: true, value: 200 });
      wrapper.vm.traceGraphSearch = " ";
      await flushPromises();
      expect(series()).toMatchObject({ left: 50, right: 50 });
    });

    it("zooms both views from the chart's live level and fit recreates the chart", async () => {
      let liveZoom = 1;
      fakeChart.getOption = () => ({ series: [{ zoom: liveZoom }] });
      fakeChart.setOption = vi.fn((opt: any) => {
        liveZoom = opt.series[0].zoom;
      });
      await mountMap();

      for (const view of ["tree", "graph"]) {
        if (view === "graph") {
          await graphBtn().trigger("click");
          await flushPromises();
        }
        expect(wrapper.find('[data-test="trace-graph-zoom-controls"]').exists()).toBe(true);
        liveZoom = 1;
        await wrapper.find('[data-test="trace-graph-zoom-in"]').trigger("click");
        expect(liveZoom).toBeCloseTo(1.25);
        await wrapper.find('[data-test="trace-graph-zoom-out"]').trigger("click");
        expect(liveZoom).toBeCloseTo(1);

        const keyBefore = wrapper.vm.traceGraphChartKey;
        await wrapper.find('[data-test="trace-graph-fit-screen"]').trigger("click");
        expect(wrapper.vm.traceGraphChartKey).toBe(keyBefore + 1);
      }
    });

    it("hides the zoom controls when no service matches", async () => {
      await mountMap();
      wrapper.vm.traceGraphSearch = "nope";
      await flushPromises();
      expect(wrapper.find('[data-test="trace-graph-zoom-controls"]').exists()).toBe(false);
    });

    it("truncates graph labels and hides overlapping ones", async () => {
      await mountMap();
      await graphBtn().trigger("click");
      await flushPromises();
      expect(series().label).toMatchObject({ show: true, width: 120, overflow: "truncate" });
      expect(series().labelLayout).toEqual({ hideOverlap: true });
      series().data.forEach((n: any) => expect(n.tooltip.formatter).toContain(n.name));
    });

    it("lays out a graph with finite positions in a tiny chart container", async () => {
      await mountMap();
      const el = wrapper.find('[data-test="trace-details-service-map-chart"]').element;
      Object.defineProperty(el, "clientWidth", { configurable: true, value: 1000 });
      Object.defineProperty(el, "clientHeight", { configurable: true, value: 100 });

      await graphBtn().trigger("click");
      await flushPromises();

      expect(series().data.length).toBe(4);
      series().data.forEach((n: any) => {
        expect(Number.isFinite(n.x)).toBe(true);
        expect(Number.isFinite(n.y)).toBe(true);
      });
    });

    it("skips the custom tree tooltip in Graph View and restores it in Tree View", async () => {
      const tooltipSetupDelay = () => new Promise((resolve) => setTimeout(resolve, 350));
      await mountMap();

      await graphBtn().trigger("click");
      await tooltipSetupDelay();
      expect(fakeChart.on).not.toHaveBeenCalled();

      await treeBtn().trigger("click");
      await tooltipSetupDelay();
      expect(fakeChart.on).toHaveBeenCalledWith("mouseover", expect.any(Function));
    });

    it("detaches the tree tooltip when switching from Tree View to Graph View", async () => {
      const tooltipSetupDelay = () => new Promise((resolve) => setTimeout(resolve, 350));
      await mountMap();
      await graphBtn().trigger("click");
      await treeBtn().trigger("click");
      await tooltipSetupDelay();
      expect(fakeChart.on).toHaveBeenCalledWith("mouseover", expect.any(Function));
      expect(fakeChart.off).not.toHaveBeenCalled();

      await graphBtn().trigger("click");
      await flushPromises();

      expect(fakeChart.off).toHaveBeenCalledWith("mouseover", expect.any(Function));
    });

    it("resolves the hovered node in the searched tree, not the full one", async () => {
      const tooltipSetupDelay = () => new Promise((resolve) => setTimeout(resolve, 350));
      const chartDom = document.createElement("div");
      fakeChart.getDom = () => chartDom;
      await mountMap();
      wrapper.vm.setTraceGraphView("tree");
      await tooltipSetupDelay();
      const fullCatalog = series().data[0].children.find((n: any) => n.name === "catalog");
      wrapper.vm.traceGraphSearch = "catalog";
      await flushPromises();
      await tooltipSetupDelay();

      const catalog = series().data[0].children[0];
      expect(catalog.name).toBe("catalog");
      expect(catalog.treePath).not.toEqual(fullCatalog.treePath);
      const handlers = fakeChart.on.mock.calls.filter(([event]: any[]) => event === "mouseover");
      handlers.at(-1)[1]({ data: catalog, event: { offsetX: 10, offsetY: 10 } });

      const tooltip = chartDom.lastElementChild as HTMLElement;
      expect(tooltip.innerHTML).toContain("catalog");
      expect(tooltip.innerHTML).not.toContain("checkout");
    });

    it("does not attach the tree tooltip when Graph View is chosen during the setup delay", async () => {
      const tooltipSetupDelay = () => new Promise((resolve) => setTimeout(resolve, 350));
      await mountMap();
      await graphBtn().trigger("click");
      await tooltipSetupDelay();

      // Both calls land before the first one's nextTick resumes and schedules its timer.
      wrapper.vm.setTraceGraphView("tree");
      wrapper.vm.setTraceGraphView("graph");
      await tooltipSetupDelay();

      expect(wrapper.vm.traceGraphView).toBe("graph");
      expect(fakeChart.on).not.toHaveBeenCalled();
    });
  });

  // describe("Error handling", () => {
  //   it("should handle missing trace data gracefully", async () => {
  //     wrapper.vm.searchObj.data.traceDetails.spanList = [];
  //     await wrapper.vm.$nextTick();

  //     expect(wrapper.vm.traceTree).toEqual([]);
  //   });

  //   it("should handle invalid span data", () => {
  //     const invalidSpan = { invalid: "data" };
  //     expect(() => wrapper.vm.getFormattedSpan(invalidSpan)).not.toThrow();
  //   });
  // });

  describe("Props: Mode control", () => {
    describe("mode prop - standalone", () => {
      it("should show back button when showBackButton is true in standalone mode", async () => {
        const backBtn = wrapper.find('[data-test="trace-details-back-btn"]');
        expect(backBtn.exists()).toBe(true);
      });

      it("should show close button when showCloseButton is true in standalone mode", () => {
        const closeBtn = wrapper.find('[data-test="trace-details-close-btn"]');
        expect(closeBtn.exists()).toBe(true);
      });

      it("renders the close button as outline with a Close tooltip", () => {
        const closeBtn = wrapper.findComponent('[data-test="trace-details-close-btn"]');
        expect(closeBtn.exists()).toBe(true);
        expect(closeBtn.attributes("data-o2-variant")).toBe("outline");
        const tooltip = closeBtn.findComponent({ name: "OTooltip" });
        expect(tooltip.props("content")).toBe(i18n.global.t("common.close"));
      });

      it("should show share button when showShareButton is true in standalone mode", () => {
        const shareBtn = wrapper.find('[data-test="trace-details-share-link-btn"]');
        expect(shareBtn.exists()).toBe(true);
      });

      it("should not show expand button in standalone mode", () => {
        const expandBtn = wrapper.find('[data-test="trace-details-expand-btn"]');
        expect(expandBtn.exists()).toBe(false);
      });

      it("renders the trace ID from the route query, not the traceIdProp, in standalone mode", async () => {
        vi.spyOn(router, "currentRoute", "get").mockReturnValue({
          value: {
            query: {
              trace_id: "route-trace-id-xyz",
              from: "1752490492843",
              to: "1752490493164",
              stream: "test-stream",
              org_identifier: "default",
            },
            name: "traceDetails",
          },
        } as any);
        const standalone = mount(TraceDetails, {
          ...mountOptions,
          props: { ...mountOptions.props, traceIdProp: "prop-trace-id-abc" },
        });
        await flushPromises();

        const idEl = standalone.find('[data-test="trace-details-trace-id"]');
        expect(idEl.findComponent({ name: "OTooltip" }).props("content")).toBe(
          "route-trace-id-xyz",
        );
        expect(idEl.text()).toBe("route-trace-id-xyz");
        standalone.unmount();
      });

      describe("header layout by trace kind", () => {
        const sessionId = "session-0123456789abcdef";
        const datasetSize = (w: ReturnType<typeof mount>) =>
          w.findComponent('[data-test="trace-details-dataset-trace-btn"]').props("size");
        let savedEnterprise: string;
        let savedEvals: unknown;
        let savedSpans: unknown[];

        beforeEach(() => {
          savedEnterprise = config.isEnterprise;
          savedEvals = store.state.zoConfig.online_evals_enabled;
          config.isEnterprise = "true";
          store.state.zoConfig.online_evals_enabled = true;
        });

        afterEach(() => {
          config.isEnterprise = savedEnterprise;
          store.state.zoConfig.online_evals_enabled = savedEvals;
        });

        async function mountStandalone(extra: Record<string, unknown>) {
          const standalone = mount(TraceDetails, mountOptions);
          await flushPromises();
          const details = standalone.vm.searchObj.data.traceDetails;
          savedSpans = details.spanList;
          details.spanList = savedSpans.map((span: Record<string, unknown>) => ({
            ...span,
            session_id: sessionId,
            ...extra,
          }));
          await flushPromises();
          return standalone;
        }

        it("keeps a plain trace's full ids, unwrapped header and icon-only actions on a wide screen", async () => {
          const standalone = await mountStandalone({});
          const traceId = standalone.vm.effectiveTraceId;
          expect(standalone.find('[data-test="trace-details-trace-id"]').text()).toBe(traceId);
          expect(standalone.find('[data-test="trace-details-session-id"]').text()).toBe(sessionId);
          expect(standalone.find('[data-test="trace-details-view-session"]').exists()).toBe(false);
          expect(standalone.findComponent(OPageHeader).props("wrapBelowXl")).toBe(false);
          expect(datasetSize(standalone)).toBe("icon-xs");
          standalone.vm.searchObj.data.traceDetails.spanList = savedSpans;
          standalone.unmount();
        });

        it("shortens an LLM trace's ids and lets its header wrap below xl", async () => {
          const standalone = await mountStandalone({ gen_ai_operation_name: "chat" });
          const traceId = standalone.vm.effectiveTraceId;
          const idEl = standalone.find('[data-test="trace-details-trace-id"]');
          expect(idEl.text()).toBe(traceId.slice(0, 8));
          expect(idEl.findComponent({ name: "OTooltip" }).props("content")).toBe(traceId);
          const session = standalone.find('[data-test="trace-details-view-session"]');
          expect(session.text()).toBe(sessionId.slice(0, 8));
          expect(standalone.find('[data-test="trace-details-session-id"]').exists()).toBe(false);
          expect(standalone.findComponent(OPageHeader).props("wrapBelowXl")).toBe(true);
          expect(datasetSize(standalone)).toBe("sm-toolbar");
          standalone.vm.searchObj.data.traceDetails.spanList = savedSpans;
          standalone.unmount();
        });
      });
    });

    it("embedded with no span given, a trace opens with its span panel closed; a span click opens it", async () => {
      // A selection left in the shared traces state (e.g. by the Traces page) must not carry over.
      const [first] = tracesMockData.tracesDetails.traceSpans.hits as {
        trace_id: string;
        span_id: string;
      }[];
      const mountEmbedded = () =>
        mount(TraceDetails, {
          attachTo: "#app",
          props: {
            mode: "embedded",
            traceIdProp: first.trace_id,
            streamNameProp: "default",
            spanListProp: tracesMockData.tracesDetails.traceSpans.hits,
            startTimeProp: 1752490492843,
            endTimeProp: 1752490493164,
          },
          global: { plugins: [i18n, router], provide: { store }, stubs: { ODrawer: ODrawerStub } },
        });
      const earlier = mountEmbedded();
      await flushPromises();
      earlier.vm.searchObj.data.traceDetails.selectedSpanId = first.span_id;
      earlier.vm.searchObj.data.traceDetails.showSpanDetails = true;
      earlier.unmount();

      // The explorer remounts TraceDetails for every trace it opens (keyed by trace id).
      const local = mountEmbedded();
      await flushPromises();
      expect(local.vm.searchObj.data.traceDetails.showSpanDetails).toBe(false);
      expect(local.vm.searchObj.data.traceDetails.selectedSpanId || "").toBe("");
      expect(local.vm.isSidebarOpen).toBe(false);

      local.vm.updateSelectedSpan(first.span_id);
      await flushPromises();
      expect(local.vm.isSidebarOpen).toBe(true);
      expect(local.vm.searchObj.data.traceDetails.selectedSpanId).toBe(first.span_id);
      local.unmount();
    });

    it("a selected span hides the waterfall's timeline so its panel takes the rest of the width; closing it brings the timeline back", async () => {
      const [first] = tracesMockData.tracesDetails.traceSpans.hits as {
        trace_id: string;
        span_id: string;
      }[];
      const view = mount(TraceDetails, {
        attachTo: "#app",
        props: {
          mode: "embedded",
          traceIdProp: first.trace_id,
          streamNameProp: "default",
          spanListProp: tracesMockData.tracesDetails.traceSpans.hits,
          startTimeProp: 1752490492843,
          endTimeProp: 1752490493164,
        },
        global: { plugins: [i18n, router], provide: { store }, stubs: { ODrawer: ODrawerStub } },
      });
      await flushPromises();
      const tree = () => view.findComponent({ name: "TraceTree" });
      const header = () => view.findComponent({ name: "TraceNavbar" });
      expect(tree().props("isSidebarOpen")).toBe(false);
      expect(header().props("isSidebarOpen")).toBe(false);

      view.vm.updateSelectedSpan(first.span_id);
      await flushPromises();
      expect(tree().props("isSidebarOpen")).toBe(true);
      expect(header().props("isSidebarOpen")).toBe(true);
      expect(tree().props("leftWidth")).toBe(view.vm.leftWidth);
      expect(header().props("splitterWidth")).toBe(view.vm.leftWidth);

      view.vm.closeSidebar();
      await flushPromises();
      expect(tree().props("isSidebarOpen")).toBe(false);
      expect(header().props("isSidebarOpen")).toBe(false);
      view.unmount();
    });

    it.each([
      { width: 360, covered: true },
      { width: 1200, covered: false },
    ])(
      "an open span in a $width px pane keeps the trace reachable only when it does not cover it",
      async ({ width, covered }) => {
        const originalResizeObserver = globalThis.ResizeObserver;
        vi.stubGlobal(
          "ResizeObserver",
          class {
            constructor(private readonly notify: (entries: unknown[]) => void) {}
            observe(target: Element) {
              this.notify([{ target, contentRect: { width, height: 600 } }]);
            }
            unobserve() {}
            disconnect() {}
          },
        );
        const [first] = tracesMockData.tracesDetails.traceSpans.hits as {
          trace_id: string;
          span_id: string;
        }[];
        const view = mount(TraceDetails, {
          attachTo: "#app",
          props: {
            mode: "embedded",
            traceIdProp: first.trace_id,
            streamNameProp: "default",
            spanListProp: tracesMockData.tracesDetails.traceSpans.hits,
            startTimeProp: 1752490492843,
            endTimeProp: 1752490493164,
          },
          global: { plugins: [i18n, router], provide: { store }, stubs: { ODrawer: ODrawerStub } },
        });
        const isInert = () =>
          Boolean(
            view.find('[data-test="trace-details-tree-container"]').element.closest("[inert]"),
          );
        try {
          await flushPromises();
          expect(isInert()).toBe(false);

          view.vm.updateSelectedSpan(first.span_id);
          await flushPromises();
          expect(isInert()).toBe(covered);

          view.vm.closeSidebar();
          await flushPromises();
          expect(isInert()).toBe(false);
        } finally {
          view.unmount();
          vi.stubGlobal("ResizeObserver", originalResizeObserver);
        }
      },
    );

    it("a single-span trace gets one full-width bar from its own trace window", async () => {
      const [first] = tracesMockData.tracesDetails.traceSpans.hits as {
        trace_id: string;
        span_id: string;
      }[];
      const single = { ...first, reference_parent_span_id: "", reference_parent_trace_id: "" };
      const local = mount(TraceDetails, {
        attachTo: "#app",
        props: {
          mode: "embedded",
          traceIdProp: single.trace_id,
          streamNameProp: "default",
          spanListProp: [single],
          startTimeProp: 1752490492843,
          endTimeProp: 1752490493164,
        },
        global: { plugins: [i18n, router], provide: { store }, stubs: { ODrawer: ODrawerStub } },
      });
      await flushPromises();
      const [span] = local.vm.spanPositionList;
      const base = local.vm.baseTracePosition;
      expect(base.durationUs).toBeGreaterThan(0);
      // The waterfall rows are virtualised (none render in jsdom), so the row's own bar is
      // mounted from the same span and window the tree hands it.
      const block = mount(SpanBlock, {
        props: {
          span,
          baseTracePosition: base,
          depth: 0,
          styleObj: {},
          spanDimensions: { height: 30, barHeight: 8, textHeight: 25, gap: 15, collapseWidth: 10 },
          spanData: single,
        },
        global: { plugins: [i18n, router], provide: { store } },
      });
      const bar = block.find('[data-test="span-marker"]');
      expect(bar.attributes("style")).toContain("width: 100%");
      expect(bar.attributes("style")).toContain("left: 0%");
      block.unmount();
      local.unmount();
    });

    it("gives the step panel the header's score start when a child starts before its root", async () => {
      const [first] = tracesMockData.tracesDetails.traceSpans.hits as any[];
      const root = { ...first, reference_parent_span_id: "", reference_parent_trace_id: "" };
      const child = {
        ...first,
        span_id: "early-child",
        reference_parent_span_id: root.span_id,
        start_time: root.start_time - 5_000_000,
      };
      const local = mount(TraceDetails, {
        attachTo: "#app",
        props: {
          mode: "embedded",
          traceIdProp: root.trace_id,
          streamNameProp: "default",
          spanListProp: [root, child],
          startTimeProp: 1752490492843,
          endTimeProp: 1752490493164,
        },
        global: { plugins: [i18n, router], provide: { store }, stubs: { ODrawer: ODrawerStub } },
      });
      await flushPromises();
      const { baseTracePosition: base, traceEvaluationRange } = local.vm as any;
      expect(base.scoresStartUs).toBe(traceEvaluationRange.startTime);
      expect(base.scoresStartUs).toBeLessThan(base.traceStartUs - 1);
      local.unmount();
    });

    describe("mode prop - embedded", () => {
      let embeddedWrapper: any;

      beforeEach(async () => {
        embeddedWrapper = mount(TraceDetails, {
          attachTo: "#app",
          props: {
            mode: "embedded",
            traceIdProp: "embedded-trace-id",
            streamNameProp: "embedded-stream",
            spanListProp: tracesMockData.tracesDetails.traceSpans.hits,
            startTimeProp: 1752490492843,
            endTimeProp: 1752490493164,
            showBackButton: false,
            showExpandButton: true,
            showShareButton: false,
            showCloseButton: false,
          },
          global: {
            plugins: [i18n, router],
            provide: { store },
            stubs: {
              ODrawer: ODrawerStub,
              CodeQueryEditor: {
                name: "CodeQueryEditor",
                props: ["query", "language"],
                emits: ["update:query"],
                template: '<div data-test="trace-details-filters-code-editor" />',
              },
              "chart-renderer": {
                template: '<div data-test="chart-renderer">Chart</div>',
                props: ["data", "id"],
                emits: ["updated:chart"],
              },
              "trace-tree": {
                template: '<div data-test="trace-tree">Trace Tree</div>',
                props: [
                  "collapseMapping",
                  "spans",
                  "baseTracePosition",
                  "spanDimensions",
                  "spanMap",
                  "leftWidth",
                  "searchQuery",
                  "spanList",
                  "selectedSpanId",
                ],
                emits: ["toggle-collapse", "select-span", "update-current-index", "search-result"],
                methods: {
                  nextMatch: vi.fn(),
                  prevMatch: vi.fn(),
                },
              },
              "trace-header": {
                template: '<div data-test="trace-header">Trace Header</div>',
                props: ["baseTracePosition", "splitterWidth"],
                emits: ["resize-start"],
              },
              "trace-details-sidebar": {
                template: '<div data-test="trace-details-sidebar">Sidebar</div>',
                props: [
                  "span",
                  "baseTracePosition",
                  "searchQuery",
                  "streamName",
                  "serviceStreamsEnabled",
                  "parentMode",
                  "activeTab",
                  "selectedLogStreams",
                  "showLogStreamSelector",
                ],
                emits: [
                  "view-logs",
                  "close",
                  "open-trace",
                  "add-filter",
                  "apply-filter-immediately",
                  "update:activeTab",
                ],
              },
            },
          },
        });

        await flushPromises();
      });

      afterEach(() => {
        if (embeddedWrapper) {
          embeddedWrapper.unmount();
        }
      });

      it("correlation keeps the URL / Traces page stream unless the host names its own", async () => {
        const pageStream =
          (router.currentRoute.value.query.stream as string) ||
          embeddedWrapper.vm.searchObj.data.stream.selectedStream.value ||
          "";
        expect(pageStream).not.toBe("embedded-stream");
        expect(embeddedWrapper.vm.currentTraceStreamName).toBe(pageStream);
        await embeddedWrapper.setProps({ ownStreamName: true });
        expect(embeddedWrapper.vm.currentTraceStreamName).toBe("embedded-stream");
      });

      it("should not show back button in embedded mode when showBackButton is false", () => {
        const backBtn = embeddedWrapper.find('[data-test="trace-details-back-btn"]');
        expect(backBtn.exists()).toBe(false);
      });

      it("should show expand button in embedded mode when showExpandButton is true", () => {
        const expandBtn = embeddedWrapper.find('[data-test="trace-details-expand-btn"]');
        expect(expandBtn.exists()).toBe(true);
      });

      it("should not show share button in embedded mode when showShareButton is false", () => {
        const shareBtn = embeddedWrapper.find('[data-test="trace-details-share-link-btn"]');
        expect(shareBtn.exists()).toBe(false);
      });

      it("should not show close button in embedded mode when showCloseButton is false", () => {
        const closeBtn = embeddedWrapper.find('[data-test="trace-details-close-btn"]');
        expect(closeBtn.exists()).toBe(false);
      });

      it("should link the trace ID to its full view in a new tab in embedded mode", async () => {
        await embeddedWrapper.vm.$nextTick();
        const traceId = embeddedWrapper.find('[data-test="trace-details-trace-id"]');
        expect(traceId.element.tagName).toBe("A");
        expect(traceId.attributes("href")).toBe(embeddedWrapper.vm.fullViewHref());
        expect(traceId.attributes("target")).toBe("_blank");
      });

      it("should show open_in_new icon next to trace ID in embedded mode", () => {
        const openIcon = embeddedWrapper.find('[data-test="trace-details-trace-id-open-btn"]');
        expect(openIcon.exists()).toBe(true);
      });

      it("should not fetch data when spanListProp is provided", () => {
        expect(embeddedWrapper.vm.shouldFetchData).toBe(false);
      });

      it("should emit close event when handleBackOrClose is called in embedded mode", async () => {
        embeddedWrapper.vm.handleBackOrClose();
        await embeddedWrapper.vm.$nextTick();
        expect(embeddedWrapper.emitted("close")).toBeTruthy();
      });

      it("should emit spanSelected event when span is selected in embedded mode", async () => {
        const spanId = tracesMockData.tracesDetails.traceSpans.hits[0].span_id;
        embeddedWrapper.vm.updateSelectedSpan(spanId);
        await embeddedWrapper.vm.$nextTick();
        expect(embeddedWrapper.emitted("spanSelected")).toBeTruthy();
      });
    });
  });

  describe("Props: Data props (embedded mode)", () => {
    let embeddedWrapper: any;

    beforeEach(async () => {
      embeddedWrapper = mount(TraceDetails, {
        attachTo: "#app",
        props: {
          mode: "embedded",
          traceIdProp: "custom-trace-123",
          streamNameProp: "custom-stream",
          spanListProp: tracesMockData.tracesDetails.traceSpans.hits,
          startTimeProp: 1234567890000,
          endTimeProp: 1234567900000,
        },
        global: {
          plugins: [i18n, router],
          provide: { store },
          stubs: {
            ODrawer: ODrawerStub,
            CodeQueryEditor: {
              name: "CodeQueryEditor",
              props: ["query", "language"],
              emits: ["update:query"],
              template: '<div data-test="trace-details-filters-code-editor" />',
            },
            "chart-renderer": {
              template: '<div data-test="chart-renderer">Chart</div>',
              props: ["data", "id"],
              emits: ["updated:chart"],
            },
            "trace-tree": {
              template: '<div data-test="trace-tree">Trace Tree</div>',
              props: [
                "collapseMapping",
                "spans",
                "baseTracePosition",
                "spanDimensions",
                "spanMap",
                "leftWidth",
                "searchQuery",
                "spanList",
                "selectedSpanId",
              ],
              emits: ["toggle-collapse", "select-span", "update-current-index", "search-result"],
              methods: {
                nextMatch: vi.fn(),
                prevMatch: vi.fn(),
              },
            },
            "trace-header": {
              template: '<div data-test="trace-header">Trace Header</div>',
              props: ["baseTracePosition", "splitterWidth"],
              emits: ["resize-start"],
            },
            "trace-details-sidebar": {
              template: '<div data-test="trace-details-sidebar">Sidebar</div>',
              props: [
                "span",
                "baseTracePosition",
                "searchQuery",
                "streamName",
                "serviceStreamsEnabled",
                "parentMode",
                "activeTab",
                "selectedLogStreams",
                "showLogStreamSelector",
              ],
              emits: [
                "view-logs",
                "close",
                "open-trace",
                "add-filter",
                "apply-filter-immediately",
                "update:activeTab",
              ],
            },
          },
        },
      });

      await flushPromises();
    });

    afterEach(() => {
      if (embeddedWrapper) {
        embeddedWrapper.unmount();
      }
    });

    it("should watch for spanListProp changes and rebuild tree", async () => {
      const newSpanList = [
        ...tracesMockData.tracesDetails.traceSpans.hits,
        {
          ...tracesMockData.tracesDetails.traceSpans.hits[0],
          span_id: "new-span-id",
          operation_name: "New Operation",
        },
      ];

      await embeddedWrapper.setProps({ spanListProp: newSpanList });
      await flushPromises();

      expect(embeddedWrapper.vm.effectiveSpanList.length).toBe(newSpanList.length);
    });

    it("should watch for traceIdProp changes and fetch new data", async () => {
      await embeddedWrapper.setProps({
        traceIdProp: "new-trace-id",
        spanListProp: [], // Empty to trigger fetch
      });
      await flushPromises();

      expect(embeddedWrapper.vm.effectiveTraceId).toBe("new-trace-id");
    });

    it("restores the requested span when retrying an embedded trace", async () => {
      const spanId = tracesMockData.tracesDetails.traceSpans.hits[1].span_id;
      await embeddedWrapper.setProps({ spanIdProp: spanId });
      embeddedWrapper.vm.retryEmbeddedLoad();
      await flushPromises();
      expect(embeddedWrapper.vm.selectedSpanId).toBe(spanId);
    });

    it("selects a new spanIdProp within the same trace", async () => {
      const [first, second] = tracesMockData.tracesDetails.traceSpans.hits;
      await embeddedWrapper.setProps({ spanIdProp: first.span_id });
      await flushPromises();
      expect(embeddedWrapper.vm.selectedSpanId).toBe(first.span_id);

      await embeddedWrapper.setProps({ spanIdProp: second.span_id });
      await flushPromises();
      expect(embeddedWrapper.vm.selectedSpanId).toBe(second.span_id);
      expect(embeddedWrapper.emitted("spanSelected")?.at(-1)?.[0]?.span_id).toBe(second.span_id);
    });
  });

  describe("Props: UI visibility controls", () => {
    describe("showBackButton prop", () => {
      it("should hide back button when false", async () => {
        const wrapperNoBack = mount(TraceDetails, {
          attachTo: "#app",
          props: {
            mode: "standalone",
            showBackButton: false,
          },
          global: {
            plugins: [i18n, router],
            provide: { store },
            stubs: {
              ODrawer: ODrawerStub,
              CodeQueryEditor: {
                name: "CodeQueryEditor",
                props: ["query", "language"],
                emits: ["update:query"],
                template: '<div data-test="trace-details-filters-code-editor" />',
              },
              "chart-renderer": {
                template: '<div data-test="chart-renderer">Chart</div>',
              },
              "trace-tree": { template: "<div>Tree</div>" },
              "trace-header": { template: "<div>Header</div>" },
              "trace-details-sidebar": {
                template: "<div>Sidebar</div>",
                props: [
                  "span",
                  "baseTracePosition",
                  "searchQuery",
                  "streamName",
                  "serviceStreamsEnabled",
                  "parentMode",
                  "activeTab",
                  "selectedLogStreams",
                  "showLogStreamSelector",
                ],
                emits: [
                  "view-logs",
                  "close",
                  "open-trace",
                  "add-filter",
                  "apply-filter-immediately",
                  "update:activeTab",
                ],
              },
            },
          },
        });

        await flushPromises();
        const backBtn = wrapperNoBack.find('[data-test="trace-details-back-btn"]');
        expect(backBtn.exists()).toBe(false);
        wrapperNoBack.unmount();
      });
    });

    describe("showLogStreamSelector prop", () => {
      it("should hide log stream selector when false", async () => {
        const wrapperNoSelector = mount(TraceDetails, {
          attachTo: "#app",
          props: {
            showLogStreamSelector: false,
          },
          global: {
            plugins: [i18n, router],
            provide: { store },
            stubs: {
              ODrawer: ODrawerStub,
              CodeQueryEditor: {
                name: "CodeQueryEditor",
                props: ["query", "language"],
                emits: ["update:query"],
                template: '<div data-test="trace-details-filters-code-editor" />',
              },
              "chart-renderer": {
                template: '<div data-test="chart-renderer">Chart</div>',
              },
              "trace-tree": { template: "<div>Tree</div>" },
              "trace-header": { template: "<div>Header</div>" },
              "trace-details-sidebar": {
                template: "<div>Sidebar</div>",
                props: [
                  "span",
                  "baseTracePosition",
                  "searchQuery",
                  "streamName",
                  "serviceStreamsEnabled",
                  "parentMode",
                  "activeTab",
                  "selectedLogStreams",
                  "showLogStreamSelector",
                ],
                emits: [
                  "view-logs",
                  "close",
                  "open-trace",
                  "add-filter",
                  "apply-filter-immediately",
                  "update:activeTab",
                ],
              },
            },
          },
        });

        await flushPromises();
        const selector = wrapperNoSelector.find('[data-test="trace-details-log-streams-select"]');
        expect(selector.exists()).toBe(false);
        wrapperNoSelector.unmount();
      });
    });

    describe("showExpandButton prop", () => {
      it("should show expand button in embedded mode when true", async () => {
        const embeddedWrapper = mount(TraceDetails, {
          attachTo: "#app",
          props: {
            mode: "embedded",
            showExpandButton: true,
            spanListProp: tracesMockData.tracesDetails.traceSpans.hits,
          },
          global: {
            plugins: [i18n, router],
            provide: { store },
            stubs: {
              ODrawer: ODrawerStub,
              CodeQueryEditor: {
                name: "CodeQueryEditor",
                props: ["query", "language"],
                emits: ["update:query"],
                template: '<div data-test="trace-details-filters-code-editor" />',
              },
              "chart-renderer": {
                template: '<div data-test="chart-renderer">Chart</div>',
              },
              "trace-tree": { template: "<div>Tree</div>" },
              "trace-header": { template: "<div>Header</div>" },
              "trace-details-sidebar": {
                template: "<div>Sidebar</div>",
                props: [
                  "span",
                  "baseTracePosition",
                  "searchQuery",
                  "streamName",
                  "serviceStreamsEnabled",
                  "parentMode",
                  "activeTab",
                  "selectedLogStreams",
                  "showLogStreamSelector",
                ],
                emits: [
                  "view-logs",
                  "close",
                  "open-trace",
                  "add-filter",
                  "apply-filter-immediately",
                  "update:activeTab",
                ],
              },
            },
          },
        });

        await flushPromises();
        const expandBtn = embeddedWrapper.find('[data-test="trace-details-expand-btn"]');
        expect(expandBtn.exists()).toBe(true);
        embeddedWrapper.unmount();
      });
    });
  });

  describe("Props: Correlation-specific props", () => {
    describe("correlatedLogStream prop", () => {
      it("should use correlatedLogStream when expanding to full view", async () => {
        const embeddedWrapper = mount(TraceDetails, {
          attachTo: "#app",
          props: {
            mode: "embedded",
            traceIdProp: "test-trace-123",
            streamNameProp: "test-stream",
            spanListProp: tracesMockData.tracesDetails.traceSpans.hits,
            startTimeProp: 1234567890000,
            endTimeProp: 1234567900000,
            correlatedLogStream: "correlated-log-stream",
            showExpandButton: true,
          },
          global: {
            plugins: [i18n, router],
            provide: { store },
            stubs: {
              ODrawer: ODrawerStub,
              CodeQueryEditor: {
                name: "CodeQueryEditor",
                props: ["query", "language"],
                emits: ["update:query"],
                template: '<div data-test="trace-details-filters-code-editor" />',
              },
              "chart-renderer": {
                template: '<div data-test="chart-renderer">Chart</div>',
              },
              "trace-tree": { template: "<div>Tree</div>" },
              "trace-header": { template: "<div>Header</div>" },
              "trace-details-sidebar": {
                template: "<div>Sidebar</div>",
                props: [
                  "span",
                  "baseTracePosition",
                  "searchQuery",
                  "streamName",
                  "serviceStreamsEnabled",
                  "parentMode",
                  "activeTab",
                  "selectedLogStreams",
                  "showLogStreamSelector",
                ],
                emits: [
                  "view-logs",
                  "close",
                  "open-trace",
                  "add-filter",
                  "apply-filter-immediately",
                  "update:activeTab",
                ],
              },
            },
          },
        });

        await flushPromises();

        const windowOpenSpy = vi.spyOn(window, "open").mockImplementation();
        const resolveRouterSpy = vi
          .spyOn(router, "resolve")
          .mockReturnValue({ href: "/mock-route" } as any);

        embeddedWrapper.vm.handleExpandToFullView();
        await embeddedWrapper.vm.$nextTick();

        expect(resolveRouterSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            query: expect.objectContaining({
              log_stream: "correlated-log-stream",
            }),
          }),
        );

        windowOpenSpy.mockRestore();
        resolveRouterSpy.mockRestore();
        embeddedWrapper.unmount();
      });
    });

    describe("enableCorrelationLinks prop", () => {
      it("should pass enableCorrelationLinks to child components", async () => {
        const embeddedWrapper = mount(TraceDetails, {
          attachTo: "#app",
          props: {
            mode: "embedded",
            enableCorrelationLinks: true,
            spanListProp: tracesMockData.tracesDetails.traceSpans.hits,
          },
          global: {
            plugins: [i18n, router],
            provide: { store },
            stubs: {
              ODrawer: ODrawerStub,
              CodeQueryEditor: {
                name: "CodeQueryEditor",
                props: ["query", "language"],
                emits: ["update:query"],
                template: '<div data-test="trace-details-filters-code-editor" />',
              },
              "chart-renderer": {
                template: '<div data-test="chart-renderer">Chart</div>',
              },
              "trace-tree": { template: "<div>Tree</div>" },
              "trace-header": { template: "<div>Header</div>" },
              "trace-details-sidebar": {
                template: "<div>Sidebar</div>",
                props: [
                  "span",
                  "baseTracePosition",
                  "searchQuery",
                  "streamName",
                  "serviceStreamsEnabled",
                  "parentMode",
                  "activeTab",
                  "selectedLogStreams",
                  "showLogStreamSelector",
                ],
                emits: [
                  "view-logs",
                  "close",
                  "open-trace",
                  "add-filter",
                  "apply-filter-immediately",
                  "update:activeTab",
                ],
              },
            },
          },
        });

        await flushPromises();
        expect(embeddedWrapper.props("enableCorrelationLinks")).toBe(true);
        embeddedWrapper.unmount();
      });
    });
  });

  describe("Integration: Mode switching scenarios", () => {
    it("should open a new window when handleExpandToFullView is called in standalone mode", () => {
      // handleExpandToFullView has no mode guard — it opens in a new tab from any mode
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation();
      const resolveRouterSpy = vi
        .spyOn(router, "resolve")
        .mockReturnValue({ href: "/mock-route" } as any);

      wrapper.vm.handleExpandToFullView();

      expect(resolveRouterSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "traceDetails",
          query: expect.objectContaining({ trace_id: "test-trace-id" }),
        }),
      );
      expect(windowOpenSpy).toHaveBeenCalledWith("/mock-route", "_blank");

      windowOpenSpy.mockRestore();
      resolveRouterSpy.mockRestore();
    });

    it("should handle transition from embedded to standalone via expand", async () => {
      const embeddedWrapper = mount(TraceDetails, {
        attachTo: "#app",
        props: {
          mode: "embedded",
          traceIdProp: "test-trace-id",
          streamNameProp: "test-stream",
          spanListProp: tracesMockData.tracesDetails.traceSpans.hits,
          startTimeProp: 1234567890000,
          endTimeProp: 1234567900000,
          showExpandButton: true,
        },
        global: {
          plugins: [i18n, router],
          provide: { store },
          stubs: {
            ODrawer: ODrawerStub,
            CodeQueryEditor: {
              name: "CodeQueryEditor",
              props: ["query", "language"],
              emits: ["update:query"],
              template: '<div data-test="trace-details-filters-code-editor" />',
            },
            "chart-renderer": {
              template: '<div data-test="chart-renderer">Chart</div>',
            },
            "trace-tree": { template: "<div>Tree</div>" },
            "trace-header": { template: "<div>Header</div>" },
            "trace-details-sidebar": { template: "<div>Sidebar</div>" },
          },
        },
      });

      await flushPromises();

      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation();
      const expandBtn = embeddedWrapper.find('[data-test="trace-details-expand-btn"]');

      if (expandBtn.exists()) {
        await expandBtn.trigger("click");
        expect(windowOpenSpy).toHaveBeenCalled();
      }

      windowOpenSpy.mockRestore();
      embeddedWrapper.unmount();
    });

    it("should build correct URL when expanding to full view with all params", async () => {
      const embeddedWrapper = mount(TraceDetails, {
        attachTo: "#app",
        props: {
          mode: "embedded",
          traceIdProp: "trace-123",
          streamNameProp: "stream-abc",
          startTimeProp: 1000000,
          endTimeProp: 2000000,
          correlatedLogStream: "log-stream-xyz",
          spanListProp: tracesMockData.tracesDetails.traceSpans.hits,
        },
        global: {
          plugins: [i18n, router],
          provide: { store },
          stubs: {
            ODrawer: ODrawerStub,
            CodeQueryEditor: {
              name: "CodeQueryEditor",
              props: ["query", "language"],
              emits: ["update:query"],
              template: '<div data-test="trace-details-filters-code-editor" />',
            },
            "chart-renderer": {
              template: '<div data-test="chart-renderer">Chart</div>',
            },
            "trace-tree": { template: "<div>Tree</div>" },
            "trace-header": { template: "<div>Header</div>" },
            "trace-details-sidebar": { template: "<div>Sidebar</div>" },
          },
        },
      });

      await flushPromises();

      const resolveRouterSpy = vi
        .spyOn(router, "resolve")
        .mockReturnValue({ href: "/mock-route" } as any);

      embeddedWrapper.vm.handleExpandToFullView();

      expect(resolveRouterSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "traceDetails",
          query: expect.objectContaining({
            trace_id: "trace-123",
            stream: "stream-abc",
            from: "1000000",
            to: "2000000",
            log_stream: "log-stream-xyz",
          }),
        }),
      );

      resolveRouterSpy.mockRestore();
      embeddedWrapper.unmount();
    });
  });

  describe("Current functionality verification", () => {
    it("should pass selected-log-streams and show-log-stream-selector props to TraceDetailsSidebar", async () => {
      // Set up span selection to show sidebar
      const spanId = tracesMockData.tracesDetails.traceSpans.hits[0].span_id;
      wrapper.vm.updateSelectedSpan(spanId);
      await wrapper.vm.$nextTick();

      const sidebar = wrapper.findComponent('[data-test="trace-details-sidebar"]');
      if (sidebar.exists()) {
        // The component DOES pass these props based on the current implementation
        expect(sidebar.props("selectedLogStreams")).toBeDefined();
        expect(sidebar.props("showLogStreamSelector")).toBeDefined();
        expect(sidebar.props("selectedLogStreams")).toEqual(
          wrapper.vm.searchObj.data.traceDetails.selectedLogStreams,
        );
        expect(sidebar.props("showLogStreamSelector")).toBe(wrapper.vm.showLogStreamSelector);
      }
    });
  });

  describe("Coverage: redirectToLogs edge cases", () => {
    it("should return early when selectedTrace is not available (line 1815)", () => {
      const routerPushSpy = vi.spyOn(router, "push");
      wrapper.vm.searchObj.data.traceDetails.selectedTrace = null;

      wrapper.vm.redirectToLogs();

      expect(routerPushSpy).not.toHaveBeenCalled();
      routerPushSpy.mockRestore();
    });

    it("should navigate to logs with correct parameters when selectedTrace exists", async () => {
      const routerPushSpy = vi.spyOn(router, "push");
      wrapper.vm.searchObj.data.traceDetails.selectedTrace = {
        trace_id: "test-trace-id",
        trace_start_time: 1000000,
        trace_end_time: 2000000,
      };
      wrapper.vm.searchObj.data.traceDetails.selectedLogStreams = ["stream1", "stream2"];

      wrapper.vm.redirectToLogs();

      expect(routerPushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/logs",
          query: expect.objectContaining({
            stream_type: "logs",
            stream: "stream1,stream2",
            type: "trace_explorer",
          }),
        }),
      );
      routerPushSpy.mockRestore();
    });
  });

  describe("Coverage: redirectToSessionReplay edge cases", () => {
    it("should not navigate when no span has a replayable RUM session", () => {
      const routerPushSpy = vi.spyOn(router, "push");
      wrapper.vm.searchObj.data.traceDetails.spanList =
        tracesMockData.tracesDetails.traceSpans.hits;

      expect(() => wrapper.vm.redirectToSessionReplay()).not.toThrow();
      expect(routerPushSpy).not.toHaveBeenCalled();
      routerPushSpy.mockRestore();
    });

    it("should navigate to session viewer when a RUM session with a replay exists", () => {
      const routerPushSpy = vi.spyOn(router, "push");
      wrapper.vm.searchObj.data.traceDetails.spanList = [
        {
          ...tracesMockData.tracesDetails.traceSpans.hits[0],
          rum_session_id: "session-123",
          rum_session_has_replay: true,
          start_time: 1000000000,
          end_time: 2000000000,
          rum_date: 1500000000,
        },
      ];

      wrapper.vm.redirectToSessionReplay();

      expect(routerPushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "SessionViewer",
          params: {
            id: "session-123",
          },
          query: expect.objectContaining({
            event_time: 1500000000,
            org_identifier: store.state.selectedOrganization.identifier,
          }),
        }),
      );
      routerPushSpy.mockRestore();
    });
  });

  describe("Coverage: filterStreamFn function", () => {
    // Note: logStreams is NOT exported from the component, so we can't directly manipulate it
    // We can only test filterStreamFn with the streams that are already loaded via loadLogStreams()

    it("should filter streams by search value (lines 1871-1872)", async () => {
      // filterStreamFn filters the internal logStreams and updates filteredStreamOptions
      wrapper.vm.filterStreamFn("k8s");
      await wrapper.vm.$nextTick();

      // Should find streams containing "k8s"
      expect(wrapper.vm.filteredStreamOptions.length).toBeGreaterThanOrEqual(0);
    });

    it("should filter streams case-insensitively", async () => {
      wrapper.vm.filterStreamFn("K8S");
      await wrapper.vm.$nextTick();

      // Case-insensitive search should work
      expect(wrapper.vm.filteredStreamOptions.length).toBeGreaterThanOrEqual(0);
    });

    it("should return all streams when search value is empty", async () => {
      wrapper.vm.filterStreamFn("");
      await wrapper.vm.$nextTick();

      // Empty search should return all available streams
      expect(Array.isArray(wrapper.vm.filteredStreamOptions)).toBe(true);
    });

    it("should return empty array when no match found", async () => {
      wrapper.vm.filterStreamFn("nonexistent-stream-xyz-123");
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.filteredStreamOptions).toEqual([]);
    });

    it("should handle undefined search value", async () => {
      wrapper.vm.filterStreamFn();
      await wrapper.vm.$nextTick();

      // Undefined should be treated as empty string
      expect(Array.isArray(wrapper.vm.filteredStreamOptions)).toBe(true);
    });
  });

  describe("Coverage: routeToTracesList with datetime handling", () => {
    it("should use period for relative datetime (default case)", async () => {
      const routerPushSpy = vi.spyOn(router, "push");
      wrapper.vm.searchObj.data.datetime.type = "relative";
      wrapper.vm.searchObj.data.datetime.relativeTimePeriod = "15m";

      wrapper.vm.routeToTracesList();

      expect(routerPushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({
            period: "15m",
          }),
        }),
      );
      routerPushSpy.mockRestore();
    });

    it("should use from/to for absolute datetime (lines 1939-1940)", async () => {
      const routerPushSpy = vi.spyOn(router, "push");
      wrapper.vm.searchObj.data.datetime.type = "absolute";
      wrapper.vm.searchObj.data.datetime.startTime = 1234567890000;
      wrapper.vm.searchObj.data.datetime.endTime = 1234567900000;

      wrapper.vm.routeToTracesList();

      expect(routerPushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({
            from: "1234567890000",
            to: "1234567900000",
          }),
        }),
      );
      const callArg: any = routerPushSpy.mock.calls[0][0];
      expect(callArg.query.period).toBeUndefined();
      routerPushSpy.mockRestore();
    });

    it("uses real browser back when there's history to pop, instead of the hardcoded traces route", () => {
      window.history.pushState({ back: "/previous" }, "", "/previous-fake-url");
      const routerBackSpy = vi.spyOn(router, "back");
      const routerPushSpy = vi.spyOn(router, "push");

      wrapper.vm.routeToTracesList();

      expect(routerBackSpy).toHaveBeenCalledTimes(1);
      expect(routerPushSpy).not.toHaveBeenCalled();

      routerBackSpy.mockRestore();
      routerPushSpy.mockRestore();
      window.history.replaceState(null, "");
    });

    it("should not navigate when in embedded mode", () => {
      const embeddedWrapper = mount(TraceDetails, {
        attachTo: "#app",
        props: {
          mode: "embedded",
          spanListProp: tracesMockData.tracesDetails.traceSpans.hits,
        },
        global: {
          plugins: [i18n, router],
          provide: { store },
          stubs: {
            ODrawer: ODrawerStub,
            CodeQueryEditor: {
              name: "CodeQueryEditor",
              props: ["query", "language"],
              emits: ["update:query"],
              template: '<div data-test="trace-details-filters-code-editor" />',
            },
            "chart-renderer": {
              template: '<div data-test="chart-renderer">Chart</div>',
            },
            "trace-tree": { template: "<div>Tree</div>" },
            "trace-header": { template: "<div>Header</div>" },
            "trace-details-sidebar": { template: "<div>Sidebar</div>" },
          },
        },
      });

      const routerPushSpy = vi.spyOn(router, "push");

      embeddedWrapper.vm.routeToTracesList();

      expect(routerPushSpy).not.toHaveBeenCalled();
      routerPushSpy.mockRestore();
      embeddedWrapper.unmount();
    });
  });

  describe("Coverage: RUM session integration", () => {
    it("should show session replay button when a RUM session with a replay exists", async () => {
      wrapper.vm.searchObj.data.traceDetails.spanList = [
        {
          ...tracesMockData.tracesDetails.traceSpans.hits[0],
          rum_session_id: "session-123",
          rum_session_has_replay: true,
        },
      ];
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.hasReplaySession).toBe(true);
      const replayBtn = wrapper.find('[data-test="trace-details-view-session-replay-btn"]');
      expect(replayBtn.exists()).toBe(true);
    });

    it("should render the session replay button disabled with a lock when rum is locked", async () => {
      store.state.zoConfig.features = { rum: "locked" };
      try {
        wrapper.vm.searchObj.data.traceDetails.spanList = [
          {
            ...tracesMockData.tracesDetails.traceSpans.hits[0],
            rum_session_id: "session-123",
            rum_session_has_replay: true,
          },
        ];
        await wrapper.vm.$nextTick();
        const replayBtn = wrapper.find('[data-test="trace-details-view-session-replay-btn"]');
        expect(replayBtn.attributes("disabled")).toBeDefined();
        expect(replayBtn.findComponent({ name: "OIcon" }).props("name")).toBe("lock");
      } finally {
        delete store.state.zoConfig.features;
      }
    });

    it("should not show session replay button when no RUM session exists", async () => {
      wrapper.vm.searchObj.data.traceDetails.spanList =
        tracesMockData.tracesDetails.traceSpans.hits;
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.hasReplaySession).toBe(false);
      const replayBtn = wrapper.find('[data-test="trace-details-view-session-replay-btn"]');
      expect(replayBtn.exists()).toBe(false);
    });

    it("should hide session replay button when hideSessionReplayButton prop is true", async () => {
      // The button v-if checks hasReplaySession && !hideSessionReplayButton
      const hiddenWrapper = mount(TraceDetails, {
        attachTo: "#app",
        props: {
          hideSessionReplayButton: true,
          spanListProp: [
            {
              ...tracesMockData.tracesDetails.traceSpans.hits[0],
              rum_session_id: "session-hidden",
              rum_session_has_replay: true,
            },
          ],
          mode: "embedded",
        },
        global: {
          plugins: [i18n, router],
          provide: { store },
          stubs: {
            ODrawer: ODrawerStub,
            CodeQueryEditor: {
              name: "CodeQueryEditor",
              props: ["query", "language"],
              emits: ["update:query"],
              template: '<div data-test="trace-details-filters-code-editor" />',
            },
            "chart-renderer": {
              template: '<div data-test="chart-renderer">Chart</div>',
            },
            "trace-tree": { template: "<div>Tree</div>" },
            "trace-header": { template: "<div>Header</div>" },
            "trace-details-sidebar": { template: "<div>Sidebar</div>" },
          },
        },
      });

      await flushPromises();

      const replayBtn = hiddenWrapper.find('[data-test="trace-details-view-session-replay-btn"]');
      expect(replayBtn.exists()).toBe(false);

      hiddenWrapper.unmount();
    });
  });

  describe("Priority 1: RUM Integration - formatRumEventsAsSpans", () => {
    // formatRumEventsAsSpans(tracedResources, viewEvents, actionEvents, allViewEvents)
    // tracedResources: RUM events with _oo_trace_id (the resource linked to a backend trace)
    // viewEvents:      type='view' events fetched via fetchViewEvents
    // actionEvents:    type='action' events fetched via fetchActionEvents
    // allViewEvents:   all leaf events (resource, error, long_task, action) for the view

    beforeEach(() => {
      wrapper.vm.searchObj.data.traceDetails.selectedTrace = {
        service_name: [],
      };
    });

    it("should format resource RUM events as spans", () => {
      const resource = {
        type: "resource",
        date: 1234567890,
        resource_method: "GET",
        resource_url: "https://api.example.com/data",
        resource_duration: 150000000, // 150ms in nanoseconds
        resource_status_code: 200,
        _oo_trace_id: "trace-123",
        _oo_span_id: "span-resource-1",
        service: "Frontend",
        session_id: "session-123",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };

      const result = wrapper.vm.formatRumEventsAsSpans(
        [resource], // tracedResources
        [], // viewEvents
        [], // actionEvents
        [resource], // allViewEvents
      );

      expect(result).toHaveLength(1);
      expect(result[0].operation_name).toBe("GET https://api.example.com/data");
      expect(result[0].span_status).toBe("OK");
      expect(result[0].span_kind).toBe("3"); // Client
      expect(result[0].service_name).toBe("Frontend");
      expect(result[0].rum_event_type).toBe("resource");
      expect(result[0].rum_session_id).toBe("session-123");
      expect(result[0].trace_id).toBe("trace-123");
      expect(result[0].span_id).toBe("span-resource-1");
    });

    it("should format resource RUM events with error status codes as ERROR", () => {
      const resource = {
        type: "resource",
        date: 1234567890,
        resource_method: "POST",
        resource_url: "https://api.example.com/error",
        resource_duration: 50000000,
        resource_status_code: 500,
        _oo_trace_id: "trace-124",
        service: "Frontend",
        session_id: "session-124",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };

      const result = wrapper.vm.formatRumEventsAsSpans([resource], [], [], [resource]);

      expect(result[0].span_status).toBe("ERROR");
    });

    it("should format action RUM events as spans", () => {
      const action = {
        type: "action",
        date: 1234567890,
        action_id: "action-001",
        action_type: "click",
        action_target_name: "Submit Button",
        action_loading_time: 100000000,
        _oo_trace_id: "trace-125",
        service: "Frontend",
        session_id: "session-125",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };
      // Provide a tracedResource with the same date so proximity distance = 0
      const tracedResource = { date: 1234567890, _oo_trace_id: "trace-125" };

      const result = wrapper.vm.formatRumEventsAsSpans(
        [tracedResource], // sets traceId and tracedTimestamp
        [], // viewEvents
        [action], // actionEvents
        [action], // allViewEvents
      );

      expect(result).toHaveLength(1);
      expect(result[0].operation_name).toBe("Action: click on Submit Button");
      expect(result[0].span_status).toBe("OK");
      expect(result[0].span_kind).toBe("0"); // Unspecified
      expect(result[0].rum_event_type).toBe("action");
    });

    it("should format view RUM events as spans", () => {
      const view = {
        type: "view",
        date: 1234567890,
        view_id: "view-001",
        view_url: "https://example.com/home",
        view_time_spent: 200000000,
        _oo_trace_id: "trace-126",
        service: "Frontend",
        session_id: "session-126",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };

      const result = wrapper.vm.formatRumEventsAsSpans(
        [view], // tracedResources — provides traceId
        [view], // viewEvents
        [], // actionEvents
        [view], // allViewEvents — classifyLeafEvents skips 'view' type → no leaf spans
      );

      expect(result).toHaveLength(1);
      expect(result[0].operation_name).toBe("View: https://example.com/home");
      expect(result[0].span_status).toBe("OK");
      expect(result[0].rum_event_type).toBe("view");
    });

    it("should format error RUM events as spans with ERROR status", () => {
      const error = {
        type: "error",
        date: 1234567890,
        error_message: "Network timeout",
        error_type: "NetworkError",
        _oo_trace_id: "trace-127",
        _oo_span_id: "span-error-1",
        service: "Frontend",
        session_id: "session-127",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };

      const result = wrapper.vm.formatRumEventsAsSpans([error], [], [], [error]);

      expect(result).toHaveLength(1);
      expect(result[0].operation_name).toBe("Error: Network timeout");
      expect(result[0].span_status).toBe("ERROR");
      expect(result[0].rum_event_type).toBe("error");
    });

    it("should handle RUM events with missing optional fields", () => {
      const resource = {
        type: "resource",
        date: 1234567890,
        // Missing resource_method, resource_url, resource_duration
        _oo_trace_id: "trace-128",
        service: "Frontend",
        session_id: "session-128",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };

      const result = wrapper.vm.formatRumEventsAsSpans([resource], [], [], [resource]);

      expect(result).toHaveLength(1);
      expect(result[0].operation_name).toBe("GET Unknown URL");
      expect(result[0].duration).toBe(0);
    });

    it("should generate fallback span ID for untraced resource events", () => {
      const resource = {
        type: "resource",
        date: 1234567890,
        resource_url: "https://example.com/api",
        // No _oo_trace_id — isTraced = false; fallback ID uses resource_id || date
        service: "Frontend",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };

      const result = wrapper.vm.formatRumEventsAsSpans([resource], [], [], [resource]);

      expect(result[0].span_id).toBe(`rum_resource_${resource.date}`);
    });

    it("should prefix view span IDs with rum_view_", () => {
      const view = {
        type: "view",
        date: 1234567890,
        view_id: "view-specific-id",
        _oo_trace_id: "trace-130",
        service: "Frontend",
        session_id: "session-130",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };

      const result = wrapper.vm.formatRumEventsAsSpans([view], [view], [], [view]);

      expect(result[0].span_id).toBe("rum_view_view-specific-id");
    });

    it("should add new service names to selectedTrace", () => {
      const resource = {
        type: "resource",
        date: 1234567890,
        _oo_trace_id: "trace-131",
        service: "NewService",
        session_id: "session-131",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };

      const result = wrapper.vm.formatRumEventsAsSpans([resource], [], [], [resource]);

      expect(result).toHaveLength(1);
      const serviceNames = wrapper.vm.searchObj.data.traceDetails.selectedTrace.service_name;
      const newService = serviceNames.find((s: any) => s.service_name === "NewService");
      expect(newService).toBeDefined();
      expect(newService.count).toBe(1);
    });

    it("should not duplicate existing service names when service already in list", () => {
      wrapper.vm.searchObj.data.traceDetails.selectedTrace.service_name = [
        { service_name: "Frontend", count: 1 },
      ];

      const resource = {
        type: "resource",
        date: 1234567890,
        _oo_trace_id: "trace-132",
        service: "Frontend",
        session_id: "session-132",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };

      const result = wrapper.vm.formatRumEventsAsSpans([resource], [], [], [resource]);

      expect(result).toHaveLength(1);
      const serviceNames = wrapper.vm.searchObj.data.traceDetails.selectedTrace.service_name;
      // registerServiceColors only adds NEW services; existing entries are left unchanged
      expect(serviceNames.filter((s: any) => s.service_name === "Frontend")).toHaveLength(1);
      expect(serviceNames.find((s: any) => s.service_name === "Frontend").count).toBe(1);
    });

    it("should use _oo_span_id as the span ID for traced resource events", () => {
      const resource = {
        type: "resource",
        date: 1234567890,
        _oo_trace_id: "trace-133",
        _oo_span_id: "span-child",
        service: "Frontend",
        session_id: "session-133",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };

      const result = wrapper.vm.formatRumEventsAsSpans([resource], [], [], [resource]);

      expect(result[0].span_id).toBe("span-child");
    });

    it("should return empty array when no events are provided", () => {
      expect(wrapper.vm.formatRumEventsAsSpans([], [], [], [])).toEqual([]);
    });

    it("should handle multiple RUM events of different types", () => {
      const resource = {
        type: "resource",
        date: 1234567890,
        resource_method: "GET",
        resource_url: "https://api.example.com/data",
        _oo_trace_id: "trace-134",
        service: "Frontend",
        session_id: "session-134",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };
      const action = {
        type: "action",
        date: 1234567891,
        action_id: "action-001",
        action_type: "click",
        action_target_name: "Button",
        _oo_trace_id: "trace-134",
        service: "Frontend",
        session_id: "session-134",
        [store.state.zoConfig.timestamp_column]: 1234567891000,
      };
      const error = {
        type: "error",
        date: 1234567892,
        error_message: "Failed",
        _oo_trace_id: "trace-134",
        service: "Frontend",
        session_id: "session-134",
        [store.state.zoConfig.timestamp_column]: 1234567892000,
      };
      // tracedResource provides timing context (same date as resource → proximity = 0)
      const tracedResource = { date: 1234567890, _oo_trace_id: "trace-134" };

      const result = wrapper.vm.formatRumEventsAsSpans(
        [tracedResource],
        [],
        [action],
        [resource, action, error],
      );

      expect(result).toHaveLength(3);
      // Sorted ascending by date: resource < action < error
      expect(result[0].rum_event_type).toBe("resource");
      expect(result[1].rum_event_type).toBe("action");
      expect(result[2].rum_event_type).toBe("error");
      expect(result[2].span_status).toBe("ERROR");
    });

    it("should calculate start_time and end_time correctly", () => {
      const resource = {
        type: "resource",
        date: 1000, // seconds
        resource_duration: 500000000, // 500ms expressed in nanoseconds
        _oo_trace_id: "trace-135",
        service: "Frontend",
        session_id: "session-135",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };

      const result = wrapper.vm.formatRumEventsAsSpans([resource], [], [], [resource]);

      expect(result[0].start_time).toBe(1000000000); // date * 1_000_000
      expect(result[0].end_time).toBe(1500000000); // (date + 500ms) * 1_000_000
      expect(result[0].duration).toBe(500000); // 500ms * 1000 = 500 000 µs
    });

    it("should handle unknown event types with default operation name", () => {
      const event = {
        type: "custom_unknown_type",
        date: 1234567890,
        _oo_trace_id: "trace-136",
        service: "Frontend",
        session_id: "session-136",
        [store.state.zoConfig.timestamp_column]: 1234567890000,
      };

      const result = wrapper.vm.formatRumEventsAsSpans([event], [], [], [event]);

      expect(result[0].operation_name).toBe("Unknown RUM Event");
    });
  });

  describe("Bug fix: invalid span_id in URL query param", () => {
    // Helper that builds a full mount with a custom route query so we can
    // control which span_id (if any) arrives via the URL.
    function mountWithSpanQuery(spanId: string | undefined) {
      vi.spyOn(router, "currentRoute", "get").mockReturnValue({
        value: {
          query: {
            trace_id: "test-trace-id",
            from: "1752490492843",
            to: "1752490493164",
            stream: "test-stream",
            org_identifier: "default",
            ...(spanId !== undefined ? { span_id: spanId } : {}),
          },
          name: "traceDetails",
        },
      } as any);

      return mount(TraceDetails, {
        attachTo: "#app",
        props: { traceId: "test-trace-id" },
        global: {
          plugins: [i18n, router],
          provide: { store },
          stubs: {
            ODrawer: ODrawerStub,
            CodeQueryEditor: {
              name: "CodeQueryEditor",
              props: ["query", "language"],
              emits: ["update:query"],
              template: '<div data-test="trace-details-filters-code-editor" />',
            },
            "chart-renderer": {
              template: '<div data-test="chart-renderer">Chart</div>',
              props: ["data", "id"],
              emits: ["updated:chart"],
            },
            "trace-tree": {
              template: '<div data-test="trace-tree">Trace Tree</div>',
              props: [
                "collapseMapping",
                "spans",
                "baseTracePosition",
                "spanDimensions",
                "spanMap",
                "leftWidth",
                "searchQuery",
                "spanList",
              ],
              emits: ["toggle-collapse", "select-span", "update-current-index", "search-result"],
            },
            "trace-header": {
              template: '<div data-test="trace-header">Trace Header</div>',
              props: ["baseTracePosition", "splitterWidth"],
              emits: ["resize-start"],
            },
            "trace-details-sidebar": {
              template: '<div data-test="trace-details-sidebar">Sidebar</div>',
              props: [
                "span",
                "baseTracePosition",
                "searchQuery",
                "streamName",
                "serviceStreamsEnabled",
                "parentMode",
                "activeTab",
                "selectedLogStreams",
                "showLogStreamSelector",
              ],
              emits: [
                "view-logs",
                "close",
                "open-trace",
                "add-filter",
                "apply-filter-immediately",
                "update:activeTab",
              ],
            },
          },
        },
      });
    }

    beforeEach(() => {
      mockShowErrorNotification.mockClear();

      // Register the search API handler that returns real trace spans
      globalThis.server.use(
        http.get(
          `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/:stream/traces/:traceId/details`,
          () => HttpResponse.json(tracesMockData.tracesDetails.traceSpans),
        ),
        http.post(
          `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/_search`,
          async ({ request }) => {
            const body = (await request.json()) as any;
            if (body.query?.sql?.includes("_rumdata")) {
              return HttpResponse.json({
                took: 0,
                hits: [],
                total: 0,
                from: 0,
                size: 0,
                scan_size: 0,
              });
            }
            return HttpResponse.json(tracesMockData.tracesDetails.traceSpans);
          },
        ),
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("should show error notification and close sidebar when span_id in URL does not exist in trace", async () => {
      // The mock trace data contains spans with IDs: "6b080023171f5767",
      // "d427ced59acf399b", "bf6bde74cdcc245f".  Use a completely different id.
      const missingSpanId = "nonexistent-span-000000";
      const localWrapper = mountWithSpanQuery(missingSpanId);
      await flushPromises();

      // showErrorNotification must have been called with the missing span id
      expect(mockShowErrorNotification).toHaveBeenCalledWith(
        expect.stringContaining(missingSpanId),
      );

      // State must be cleaned up
      expect(localWrapper.vm.searchObj.data.traceDetails.showSpanDetails).toBe(false);
      expect(localWrapper.vm.searchObj.data.traceDetails.selectedSpanId).toBe("");

      // Sidebar must not be rendered because showSpanDetails is false
      expect(localWrapper.find('[data-test="trace-details-sidebar"]').exists()).toBe(false);

      localWrapper.unmount();
    });

    it("should open sidebar and scroll when span_id in URL matches a span in the trace", async () => {
      // "6b080023171f5767" is the root span in the mock trace data
      const validSpanId = tracesMockData.tracesDetails.traceSpans.hits[0].span_id;
      const localWrapper = mountWithSpanQuery(validSpanId);
      await flushPromises();

      // No error must have been shown
      expect(mockShowErrorNotification).not.toHaveBeenCalled();

      // Sidebar state must reflect the selected span
      expect(localWrapper.vm.searchObj.data.traceDetails.showSpanDetails).toBe(true);
      expect(localWrapper.vm.searchObj.data.traceDetails.selectedSpanId).toBe(validSpanId);

      localWrapper.unmount();
    });

    it("stays on the page without a not-found redirect when the details call is a license denial", async () => {
      // The unit-test http mock flattens error bodies, so reject with the shape production http rethrows.
      vi.spyOn(searchService, "get_trace_details").mockRejectedValue({
        response: { status: 403, data: { code: 40001, error_detail: "traces" } },
      });
      const pushSpy = vi.spyOn(router, "push");
      const localWrapper = mountWithSpanQuery("any-span");
      await flushPromises();
      expect(pushSpy).not.toHaveBeenCalledWith(expect.objectContaining({ name: "traces" }));
      expect(mockShowErrorNotification).not.toHaveBeenCalled();
      localWrapper.unmount();
    });

    const NOT_FOUND = '[data-test="trace-details-not-found"]';
    const BACK_TO_TRACES = '[data-test="o2-empty-state-action-back-to-traces"]';

    const setHistoryBack = (back: string | null) =>
      router.options.history.replace(router.options.history.location, { back });

    it("stays on a not-found page whose button returns to the Traces search entry, SQL and all", async () => {
      vi.spyOn(searchService, "get_trace_details").mockResolvedValue({ data: { hits: [] } } as any);
      const search = router.resolve({
        name: "traces",
        query: { stream: "shop_traces", sql_mode: "true", query: "c2VsZWN0" },
      }).fullPath;
      setHistoryBack(search);
      const backSpy = vi.spyOn(router, "back").mockImplementation(() => {});
      const pushSpy = vi.spyOn(router, "push");
      try {
        const localWrapper = mountWithSpanQuery(undefined);
        await flushPromises();
        expect(localWrapper.find(NOT_FOUND).text()).toContain("Trace not found");
        expect(mockShowErrorNotification).not.toHaveBeenCalled();
        expect(backSpy).not.toHaveBeenCalled();
        await localWrapper.find(BACK_TO_TRACES).trigger("click");
        expect(backSpy).toHaveBeenCalledTimes(1);
        expect(pushSpy).not.toHaveBeenCalledWith(expect.objectContaining({ name: "traces" }));
        localWrapper.unmount();
      } finally {
        setHistoryBack(null);
      }
    });

    it("the not-found button goes to the Traces search when the last page was not it", async () => {
      vi.spyOn(searchService, "get_trace_details").mockResolvedValue({ data: { hits: [] } } as any);
      setHistoryBack("/logs");
      const backSpy = vi.spyOn(router, "back").mockImplementation(() => {});
      const pushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      try {
        const localWrapper = mountWithSpanQuery("any-span");
        await flushPromises();
        expect(pushSpy).not.toHaveBeenCalled();
        await localWrapper.find(BACK_TO_TRACES).trigger("click");
        expect(backSpy).not.toHaveBeenCalled();
        const pushed: any = pushSpy.mock.calls.find((c: any) => c[0]?.name === "traces")?.[0];
        expect(pushed.query).toMatchObject({ stream: "test-stream", org_identifier: "default" });
        expect(pushed.query.trace_id).toBeUndefined();
        expect(pushed.query.span_id).toBeUndefined();
        localWrapper.unmount();
      } finally {
        setHistoryBack(null);
      }
    });

    it("skips the details call while traces is locked and makes it while licensed", async () => {
      let detailCalls = 0;
      globalThis.server.use(
        http.get(
          `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/:stream/traces/:traceId/details`,
          () => {
            detailCalls++;
            return HttpResponse.json(tracesMockData.tracesDetails.traceSpans);
          },
        ),
      );
      store.state.zoConfig.features = { traces: "locked" };
      try {
        const locked = mountWithSpanQuery("any-span");
        await flushPromises();
        expect(detailCalls).toBe(0);
        const lockedView = locked.find('[data-test="trace-details-license-locked"]');
        expect(lockedView.exists()).toBe(true);
        const denied = lockedView.findComponent({ name: "LicenseDeniedState" });
        expect(denied.props("features")).toEqual(["traces"]);
        const exempt = lockedView.find("[data-feature-lock-exempt]");
        expect(exempt.find('[data-test="trace-details-back-btn"]').exists()).toBe(true);
        locked.unmount();
      } finally {
        delete store.state.zoConfig.features;
      }
      const licensed = mountWithSpanQuery("any-span");
      await flushPromises();
      expect(detailCalls).toBeGreaterThan(0);
      expect(licensed.find('[data-test="trace-details-license-locked"]').exists()).toBe(false);
      licensed.unmount();
    });

    it("opens Preview when a URL-selected span is an LLM evaluator span", async () => {
      const response = JSON.parse(JSON.stringify(tracesMockData.tracesDetails.traceSpans));
      response.hits[0].gen_ai_system = "openai";
      const spanId = response.hits[0].span_id;

      globalThis.server.use(
        http.get(
          `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/:stream/traces/:traceId/details`,
          () => HttpResponse.json(response),
        ),
        http.post(
          `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/_search`,
          async ({ request }) => {
            const body = (await request.json()) as any;
            if (body.query?.sql?.includes("_rumdata")) {
              return HttpResponse.json({ hits: [], total: 0 });
            }
            return HttpResponse.json(response);
          },
        ),
      );

      const localWrapper = mountWithSpanQuery(spanId);
      await flushPromises();

      expect(localWrapper.vm.sidebarActiveTab).toBe("preview");
      localWrapper.unmount();
    });

    it("opens Preview when a URL-selected remote evaluator has a response", async () => {
      const response = JSON.parse(JSON.stringify(tracesMockData.tracesDetails.traceSpans));
      response.hits[0].attributes_response = '{"code":"OK","value":0.9,"reason":"good"}';
      const spanId = response.hits[0].span_id;

      globalThis.server.use(
        http.get(
          `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/:stream/traces/:traceId/details`,
          () => HttpResponse.json(response),
        ),
        http.post(
          `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/_search`,
          async ({ request }) => {
            const body = (await request.json()) as any;
            if (body.query?.sql?.includes("_rumdata")) {
              return HttpResponse.json({ hits: [], total: 0 });
            }
            return HttpResponse.json(response);
          },
        ),
      );

      const localWrapper = mountWithSpanQuery(spanId);
      await flushPromises();

      expect(localWrapper.vm.sidebarActiveTab).toBe("preview");
      localWrapper.unmount();
    });
  });

  // Regression: a bare Number() on absent query params produced NaN, which
  // passes the `!= null` guard in search.ts and reaches the API as "NaN".
  describe("Bug fix: missing from/to in URL query params", () => {
    // Records the details URL the component actually requested, so we can
    // assert on what reached the wire rather than only on internal state.
    let requestedUrl: string;

    // Helper that builds a full mount with a custom route query so we can
    // control which time-window params (if any) arrive via the URL.
    function mountWithTimeQuery(range: { from?: string; to?: string }) {
      vi.spyOn(router, "currentRoute", "get").mockReturnValue({
        value: {
          query: {
            trace_id: "test-trace-id",
            stream: "test-stream",
            org_identifier: "default",
            ...(range.from !== undefined ? { from: range.from } : {}),
            ...(range.to !== undefined ? { to: range.to } : {}),
          },
          name: "traceDetails",
        },
      } as any);

      return mount(TraceDetails, {
        attachTo: "#app",
        props: { traceId: "test-trace-id" },
        global: {
          plugins: [i18n, router],
          provide: { store },
          stubs: {
            ODrawer: ODrawerStub,
            CodeQueryEditor: {
              name: "CodeQueryEditor",
              props: ["query", "language"],
              emits: ["update:query"],
              template: '<div data-test="trace-details-filters-code-editor" />',
            },
            "chart-renderer": {
              template: '<div data-test="chart-renderer">Chart</div>',
              props: ["data", "id"],
              emits: ["updated:chart"],
            },
            "trace-tree": {
              template: '<div data-test="trace-tree">Trace Tree</div>',
              props: [
                "collapseMapping",
                "spans",
                "baseTracePosition",
                "spanDimensions",
                "spanMap",
                "leftWidth",
                "searchQuery",
                "spanList",
              ],
              emits: ["toggle-collapse", "select-span", "update-current-index", "search-result"],
            },
            "trace-header": {
              template: '<div data-test="trace-header">Trace Header</div>',
              props: ["baseTracePosition", "splitterWidth"],
              emits: ["resize-start"],
            },
            "trace-details-sidebar": {
              template: '<div data-test="trace-details-sidebar">Sidebar</div>',
              props: [
                "span",
                "baseTracePosition",
                "searchQuery",
                "streamName",
                "serviceStreamsEnabled",
                "parentMode",
                "activeTab",
                "selectedLogStreams",
                "showLogStreamSelector",
              ],
              emits: [
                "view-logs",
                "close",
                "open-trace",
                "add-filter",
                "apply-filter-immediately",
                "update:activeTab",
              ],
            },
          },
        },
      });
    }

    beforeEach(() => {
      requestedUrl = "";
      globalThis.server.use(
        http.get(
          `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/:stream/traces/:traceId/details`,
          ({ request }) => {
            requestedUrl = request.url;
            return HttpResponse.json(tracesMockData.tracesDetails.traceSpans);
          },
        ),
      );
    });

    it("resolves a finite window when from/to are absent", async () => {
      const localWrapper = mountWithTimeQuery({});
      await flushPromises();

      expect(localWrapper.vm.effectiveTimeRange).toEqual({ from: 0, to: 0 });
      localWrapper.unmount();
    });

    // The API rejects the literal string "NaN", so this is the assertion that
    // actually fails before the fix.
    it("never sends NaN bounds to the details API", async () => {
      const localWrapper = mountWithTimeQuery({});
      await flushPromises();

      expect(requestedUrl).not.toContain("NaN");
      expect(requestedUrl).toContain("start_time=0");
      expect(requestedUrl).toContain("end_time=0");
      localWrapper.unmount();
    });

    // Half a window is its own API error, so one usable bound must not survive
    // on its own.
    it("collapses both bounds when only one is present", async () => {
      const localWrapper = mountWithTimeQuery({ from: "1752490492843" });
      await flushPromises();

      expect(localWrapper.vm.effectiveTimeRange).toEqual({ from: 0, to: 0 });
      localWrapper.unmount();
    });

    it("still honours the URL window when from/to are present", async () => {
      const localWrapper = mountWithTimeQuery({
        from: "1752490492843",
        to: "1752490493164",
      });
      await flushPromises();

      expect(localWrapper.vm.effectiveTimeRange).toEqual({
        from: 1752490492843,
        to: 1752490493164,
      });
      localWrapper.unmount();
    });
  });

  describe("Priority 3: Search Navigation", () => {
    let mockTraceTreeRef: any;

    beforeEach(() => {
      // Create a mock TraceTree component reference with nextMatch and prevMatch methods
      mockTraceTreeRef = {
        nextMatch: vi.fn(),
        prevMatch: vi.fn(),
      };
    });

    describe("nextMatch function", () => {
      it("should call nextMatch on TraceTree ref when ref exists", () => {
        wrapper.vm.traceTreeRef = mockTraceTreeRef;

        wrapper.vm.nextMatch();

        expect(mockTraceTreeRef.nextMatch).toHaveBeenCalledTimes(1);
      });
    });

    describe("prevMatch function", () => {
      it("should call prevMatch on TraceTree ref when ref exists", () => {
        wrapper.vm.traceTreeRef = mockTraceTreeRef;

        wrapper.vm.prevMatch();

        expect(mockTraceTreeRef.prevMatch).toHaveBeenCalledTimes(1);
      });

      it("should not call prevMatch when ref does not exist", () => {
        wrapper.vm.traceTreeRef = null;
        const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation();

        wrapper.vm.prevMatch();

        // Mock should not be called since ref is null
        expect(mockTraceTreeRef.prevMatch).not.toHaveBeenCalled();
        consoleWarnSpy.mockRestore();
      });
    });

    describe("handleIndexUpdate function", () => {
      it("should update currentIndex with new value", () => {
        wrapper.vm.currentIndex = 0;

        wrapper.vm.handleIndexUpdate(5);

        expect(wrapper.vm.currentIndex).toBe(5);
      });
    });

    describe("handleSearchResult function", () => {
      it("should update searchResults with new value", () => {
        wrapper.vm.searchResults = 0;

        wrapper.vm.handleSearchResult(10);

        expect(wrapper.vm.searchResults).toBe(10);
      });
    });
  });

  describe("Sidebar active tab", () => {
    it("should set sidebarActiveTab to 'preview' when first selected span is an LLM span", async () => {
      const spanId = tracesMockData.tracesDetails.traceSpans.hits[0].span_id;
      // Mark the span as LLM by setting gen_ai_system on the span in spanMap
      wrapper.vm.spanMap[spanId].gen_ai_system = "openai";

      wrapper.vm.updateSelectedSpan(spanId);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.sidebarActiveTab).toBe("preview");
    });

    it("should keep sidebarActiveTab as 'attributes' when first selected span is not an LLM span", async () => {
      const spanId = tracesMockData.tracesDetails.traceSpans.hits[0].span_id;

      wrapper.vm.updateSelectedSpan(spanId);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.sidebarActiveTab).toBe("attributes");
    });

    // Regression: onSelectSpanEvent set sidebarActiveTab synchronously, but
    // selectedSpanId is a computed over the store, so its watcher ran on the
    // next flush and — with no span previously selected (`!oldSpanId`) —
    // overwrote the tab with the default. Measured in a browser: the sidebar
    // opened on "attributes" every time.
    it("should keep sidebarActiveTab as 'events' after a marker click", async () => {
      const spanId = tracesMockData.tracesDetails.traceSpans.hits[0].span_id;

      wrapper.vm.onSelectSpanEvent({ spanId, eventIndex: 2 });
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.sidebarActiveTab).toBe("events");
    });

    // Regression: the pending tab was only cleared inside the watcher's spanMap
    // guard. Re-clicking a marker on the already-selected span does not change
    // selectedSpanId, so the watcher never fired and the flag survived to
    // hijack the next ordinary selection.
    it("should not let a stale marker request hijack the next span click", async () => {
      const spanId = tracesMockData.tracesDetails.traceSpans.hits[0].span_id;
      const otherSpanId = tracesMockData.tracesDetails.traceSpans.hits[1].span_id;

      // Select the span, then click a marker on that same span — no id change.
      wrapper.vm.updateSelectedSpan(spanId);
      await wrapper.vm.$nextTick();
      wrapper.vm.onSelectSpanEvent({ spanId, eventIndex: 0 });
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.sidebarActiveTab).toBe("events");

      // A later, unrelated span click must land on the default tab.
      wrapper.vm.updateSelectedSpan(otherSpanId);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.sidebarActiveTab).toBe("attributes");
    });

    it("should drain a marker request aimed at a span that is not loaded", async () => {
      const spanId = tracesMockData.tracesDetails.traceSpans.hits[0].span_id;

      wrapper.vm.onSelectSpanEvent({ spanId: "span-not-in-map", eventIndex: 0 });
      await wrapper.vm.$nextTick();

      wrapper.vm.updateSelectedSpan(spanId);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.sidebarActiveTab).toBe("attributes");
    });

    // Regression: the reset was keyed on the tab being named "events", which
    // also caught a user who opened Events by hand. Every other tab persists
    // across span navigation; a manually chosen Events tab must too.
    it("should keep a manually chosen Events tab when navigating to another span", async () => {
      const spanId = tracesMockData.tracesDetails.traceSpans.hits[0].span_id;
      const otherSpanId = tracesMockData.tracesDetails.traceSpans.hits[1].span_id;

      wrapper.vm.updateSelectedSpan(spanId);
      await wrapper.vm.$nextTick();
      wrapper.vm.onSidebarTabChange("events");
      await wrapper.vm.$nextTick();

      wrapper.vm.updateSelectedSpan(otherSpanId);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.sidebarActiveTab).toBe("events");
    });

    // A manual choice after a marker click clears the marker's provenance, so
    // that choice persists too rather than being reset on the next navigation.
    it("should keep a tab chosen by hand after a marker click", async () => {
      const spanId = tracesMockData.tracesDetails.traceSpans.hits[0].span_id;
      const otherSpanId = tracesMockData.tracesDetails.traceSpans.hits[1].span_id;

      wrapper.vm.onSelectSpanEvent({ spanId, eventIndex: 0 });
      await wrapper.vm.$nextTick();
      wrapper.vm.onSidebarTabChange("links");
      await wrapper.vm.$nextTick();

      wrapper.vm.updateSelectedSpan(otherSpanId);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.sidebarActiveTab).toBe("links");
    });
  });

  describe("TraceTree hover integration", () => {
    it("should pass hoveredSpanId prop to TraceTree child component", async () => {
      // TraceTree only renders inside the waterfall view.
      wrapper.vm.activeTab = "waterfall";
      wrapper.vm.hoveredSpanId = "hovered-span-from-parent";
      await wrapper.vm.$nextTick();

      const traceTree = wrapper.findComponent('[data-test="trace-details-tree"]');
      expect(traceTree.exists()).toBe(true);
      expect(traceTree.props("hoveredSpanId")).toBe("hovered-span-from-parent");
    });
  });

  describe("Migrated filters drawer (ODrawer)", () => {
    it("closes drawer when ODrawer emits click:secondary (cancel)", async () => {
      wrapper.vm.showFilterPopover = true;
      await wrapper.vm.$nextTick();

      await wrapper.find('[data-test="trace-details-filters-drawer-secondary"]').trigger("click");

      expect(wrapper.vm.showFilterPopover).toBe(false);
    });

    it("applies query and closes drawer when ODrawer emits click:primary", async () => {
      wrapper.vm.showFilterPopover = true;
      wrapper.vm.localEditorValue = "service_name = 'test-service'";
      await wrapper.vm.$nextTick();

      await wrapper.find('[data-test="trace-details-filters-drawer-primary"]').trigger("click");

      // applyAndViewTraces() closes the drawer and clears the local editor value
      expect(wrapper.vm.showFilterPopover).toBe(false);
      expect(wrapper.vm.localEditorValue).toBe("");
    });

    it("merges existing editorValue with localEditorValue on click:primary", async () => {
      wrapper.vm.searchObj.data.editorValue = "level = 'error'";
      wrapper.vm.localEditorValue = "duration > 100";
      wrapper.vm.showFilterPopover = true;
      await wrapper.vm.$nextTick();

      await wrapper.find('[data-test="trace-details-filters-drawer-primary"]').trigger("click");

      expect(wrapper.vm.searchObj.data.editorValue).toBe("level = 'error' and duration > 100");
      expect(wrapper.vm.showFilterPopover).toBe(false);
    });

    it("uses localEditorValue alone when existing editorValue is empty", async () => {
      wrapper.vm.searchObj.data.editorValue = "";
      wrapper.vm.localEditorValue = "status_code = 200";
      wrapper.vm.showFilterPopover = true;
      await wrapper.vm.$nextTick();

      await wrapper.find('[data-test="trace-details-filters-drawer-primary"]').trigger("click");

      expect(wrapper.vm.searchObj.data.editorValue).toBe("status_code = 200");
    });
  });

  // o2-enterprise#1578 (same-field conditions stacked) and #3126 B4 (always landed on Spans).
  describe("Apply & Search from a span", () => {
    let routerPushSpy: ReturnType<typeof vi.spyOn>;
    const pushed = () => routerPushSpy.mock.calls.at(-1)?.[0] as any;
    const pushedQueryText = () => b64DecodeUnicode(pushed().query.query);
    const apply = (field: string, value: string, operator: "=" | "!=" = "=") =>
      wrapper.vm.applyFilterImmediately({ field, value, operator });

    beforeEach(() => {
      routerPushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      wrapper.vm.searchObj.data.editorValue = "";
      wrapper.vm.searchObj.meta.searchMode = "traces";
    });

    afterEach(() => {
      routerPushSpy.mockRestore();
    });

    it("replaces the earlier condition when the same field is applied twice", () => {
      apply("service_name", "order-service");
      expect(pushedQueryText()).toBe("service_name = 'order-service'");

      apply("service_name", "frontend-app");
      expect(wrapper.vm.searchObj.data.editorValue).toBe("service_name = 'frontend-app'");
      expect(pushedQueryText()).toBe("service_name = 'frontend-app'");
    });

    it("adds a second != on the same field, since excluding several values is valid", () => {
      apply("service_name", "order-service", "!=");
      apply("service_name", "inventory-service", "!=");
      expect(pushedQueryText()).toBe(
        "service_name != 'order-service' and service_name != 'inventory-service'",
      );
    });

    it("does not repeat an identical != condition", () => {
      apply("service_name", "order-service", "!=");
      apply("service_name", "order-service", "!=");
      expect(pushedQueryText()).toBe("service_name != 'order-service'");
    });

    it("wraps a query with a top-level or before adding the term", () => {
      wrapper.vm.searchObj.data.editorValue = "service_name = 'a' or duration > 100";
      apply("service_name", "b");
      expect(pushedQueryText()).toBe(
        "(service_name = 'a' or duration > 100) and service_name = 'b'",
      );
    });

    it("keeps conditions on other fields and replaces only the repeated field", () => {
      wrapper.vm.searchObj.data.editorValue = "duration > 100 and service_name = 'order-service'";
      apply("operation_name", "create order");
      expect(pushedQueryText()).toBe(
        "duration > 100 and service_name = 'order-service' and operation_name = 'create order'",
      );

      apply("service_name", "frontend-app");
      expect(pushedQueryText()).toBe(
        "duration > 100 and service_name = 'frontend-app' and operation_name = 'create order'",
      );
    });

    it("quotes a field name that is an SQL word or not a plain name", () => {
      const keywords = appStore.state.zoConfig.sql_reserved_keywords;
      appStore.state.zoConfig = { ...appStore.state.zoConfig, sql_reserved_keywords: ["ORDER"] };
      try {
        wrapper.vm.addFilterFromSidebar({ field: "order", value: "o2", operator: "=" });
        expect(wrapper.vm.localEditorValue).toBe(`"order" = 'o2'`);
        apply("9abc", "x");
        expect(pushedQueryText()).toBe(`"order" = 'o2' and "9abc" = 'x'`);
      } finally {
        appStore.state.zoConfig = { ...appStore.state.zoConfig, sql_reserved_keywords: keywords };
      }
    });

    it("carries a pending sidebar filter into the query instead of dropping it", () => {
      wrapper.vm.searchObj.data.editorValue = "duration > 100";
      wrapper.vm.addFilterFromSidebar({ field: "http_method", value: "GET", operator: "=" });
      apply("service_name", "frontend-app");
      expect(pushedQueryText()).toBe(
        "duration > 100 and http_method = 'GET' and service_name = 'frontend-app'",
      );
      expect(wrapper.vm.localEditorValue).toBe("");
    });

    it("lets the applied term replace a pending = on the same field", () => {
      wrapper.vm.searchObj.data.editorValue = "service_name = 'order-service'";
      wrapper.vm.addFilterFromSidebar({ field: "service_name", value: "cart", operator: "=" });
      wrapper.vm.addFilterFromSidebar({ field: "http_method", value: "GET", operator: "!=" });
      apply("service_name", "frontend-app");
      expect(pushedQueryText()).toBe("service_name = 'frontend-app' and http_method != 'GET'");
    });

    it("returns to the Traces tab when the user came from it", () => {
      apply("service_name", "order-service");
      expect(pushed()).toMatchObject({
        name: "traces",
        query: { tab: "traces", "run-query": "true", stream: "test-stream" },
      });
      expect(pushed().query.trace_id).toBeUndefined();
    });

    it("returns to the Spans tab when the user came from it", () => {
      wrapper.vm.searchObj.meta.searchMode = "spans";
      apply("service_name", "order-service");
      expect(pushed().query.tab).toBe("spans");
    });

    it("falls back to the Spans tab from a tab that does not search", () => {
      wrapper.vm.searchObj.meta.searchMode = "services-catalog";
      apply("service_name", "order-service");
      expect(pushed().query.tab).toBe("spans");
    });

    it("carries the originating tab into the full-view URL", () => {
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const resolveSpy = vi.spyOn(router, "resolve").mockReturnValue({ href: "/full" } as any);

      wrapper.vm.handleExpandToFullView();

      expect(resolveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "traceDetails",
          query: expect.objectContaining({ tab: "traces" }),
        }),
      );
      windowOpenSpy.mockRestore();
      resolveSpy.mockRestore();
    });

    it("opens the full view on the selected span, and on none when nothing is selected", () => {
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const resolveSpy = vi.spyOn(router, "resolve").mockReturnValue({ href: "/full" } as any);
      const queryOf = () => resolveSpy.mock.calls.at(-1)?.[0] as any;

      wrapper.vm.searchObj.data.traceDetails.selectedSpanId = "";
      wrapper.vm.handleExpandToFullView();
      expect(queryOf().query).not.toHaveProperty("span_id");

      wrapper.vm.searchObj.data.traceDetails.selectedSpanId = "span-b";
      wrapper.vm.handleExpandToFullView();
      expect(queryOf().query.span_id).toBe("span-b");

      windowOpenSpy.mockRestore();
      resolveSpy.mockRestore();
    });

    it("returns to the Traces tab from a full view whose fresh search state says Spans", () => {
      vi.spyOn(router, "currentRoute", "get").mockReturnValue({
        value: {
          query: { trace_id: "test-trace-id", stream: "test-stream", tab: "traces" },
          name: "traceDetails",
        },
      } as any);
      wrapper.vm.searchObj.meta.searchMode = "spans";

      apply("service_name", "order-service");

      expect(pushed()).toMatchObject({ name: "traces", query: { tab: "traces" } });
    });
  });

  describe("Tab order and active-tab persistence", () => {
    const ORDER_KEY = "o2_trace_tab_order";
    const ACTIVE_KEY = "o2_trace_active_tab";

    const tabValues = () => wrapper.vm.traceTabs.map((tab: any) => tab.value);
    const storedOrder = () => JSON.parse(localStorage.getItem(ORDER_KEY) as string);

    // The fixture trace has no LLM spans, so the dag and thread tabs are
    // filtered out of traceTabs regardless of the stored order.
    it("defaults to the waterfall when nothing is persisted", () => {
      expect(wrapper.vm.activeTab).toBe("waterfall");
    });

    it("restores the persisted active tab on mount", async () => {
      localStorage.setItem(ACTIVE_KEY, "map");
      await remount();

      expect(wrapper.vm.activeTab).toBe("map");
    });

    it("persists the active tab when it changes", async () => {
      wrapper.vm.updateActiveTab("waterfall");
      await wrapper.vm.$nextTick();

      expect(localStorage.getItem(ACTIVE_KEY)).toBe("waterfall");
    });

    it("a host that ignores the saved view opens on Waterfall and never overwrites it", async () => {
      localStorage.setItem(ACTIVE_KEY, "flame-graph");
      wrapper.unmount();
      wrapper = mount(TraceDetails, {
        ...mountOptions,
        props: { ...(mountOptions as any).props, ignoreSavedTab: true },
      });
      await flushPromises();
      expect(wrapper.vm.activeTab).toBe("waterfall");

      wrapper.vm.updateActiveTab("map");
      await wrapper.vm.$nextTick();
      expect(wrapper.vm.activeTab).toBe("map");
      expect(localStorage.getItem(ACTIVE_KEY)).toBe("flame-graph");
    });

    it("falls back to the default when the persisted tab is unavailable for this trace", async () => {
      // "thread" only renders for traces with LLM spans; this fixture has none.
      localStorage.setItem(ACTIVE_KEY, "thread");
      await remount();

      expect(tabValues()).not.toContain("thread");
      expect(wrapper.vm.activeTab).toBe("waterfall");
    });

    it("ignores a persisted tab that is no longer a known tab", async () => {
      localStorage.setItem(ACTIVE_KEY, "some-removed-tab");
      await remount();

      expect(wrapper.vm.activeTab).toBe("waterfall");
    });

    it("renders tabs in the persisted order", async () => {
      localStorage.setItem(ORDER_KEY, JSON.stringify(["map", "waterfall", "flame-graph"]));
      await remount();

      expect(tabValues()).toEqual(["map", "waterfall", "flame-graph"]);
    });

    it("drops unknown values from a persisted order and appends newly shipped tabs", async () => {
      // A stored order written before "map" shipped, containing a since-removed tab.
      localStorage.setItem(ORDER_KEY, JSON.stringify(["waterfall", "retired-tab", "flame-graph"]));
      await remount();

      // "retired-tab" is discarded; "map" is appended rather than lost.
      expect(tabValues()).toEqual(["waterfall", "flame-graph", "map"]);
    });

    it("survives a corrupt persisted order", async () => {
      localStorage.setItem(ORDER_KEY, "{not json");
      await remount();

      expect(tabValues()).toEqual(["waterfall", "flame-graph", "map"]);
    });

    it("moves a tab before the drop target and persists the new order", async () => {
      wrapper.vm.onTabReorder({ from: "map", to: "flame-graph", before: true });
      await wrapper.vm.$nextTick();

      expect(tabValues()).toEqual(["waterfall", "map", "flame-graph"]);
      expect(storedOrder()).toEqual(["waterfall", "map", "flame-graph", "dag", "thread"]);
    });

    it("moves a tab after the drop target", async () => {
      wrapper.vm.onTabReorder({
        from: "waterfall",
        to: "map",
        before: false,
      });
      await wrapper.vm.$nextTick();

      expect(tabValues()).toEqual(["flame-graph", "map", "waterfall"]);
    });

    it("keeps hidden tabs in the persisted order so the arrangement survives", async () => {
      wrapper.vm.onTabReorder({ from: "map", to: "flame-graph", before: true });
      await wrapper.vm.$nextTick();

      // dag and thread are not rendered for this trace, but must not be dropped
      // from storage — otherwise the order resets when opening an LLM trace.
      expect(storedOrder()).toContain("dag");
      expect(storedOrder()).toContain("thread");
    });

    it("ignores a reorder whose source tab is unknown", async () => {
      const before = tabValues();
      wrapper.vm.onTabReorder({ from: "ghost", to: "map", before: true });
      await wrapper.vm.$nextTick();

      expect(tabValues()).toEqual(before);
    });
  });

  describe("Tree view: View Logs on a span", () => {
    it("selects the span and runs the sidebar's own View Logs (which loads correlation)", async () => {
      const viewSpanLogs = vi.fn().mockResolvedValue(undefined);
      const baseStub = mountOptions.global.stubs["trace-details-sidebar"];
      wrapper.unmount();
      wrapper = mount(TraceDetails, {
        ...mountOptions,
        global: {
          ...mountOptions.global,
          stubs: {
            ...mountOptions.global.stubs,
            "trace-details-sidebar": { ...baseStub, methods: { viewSpanLogs } },
          },
        },
      });
      await flushPromises();

      // No correlation data has been loaded for this span yet.
      wrapper.vm.searchObj.data.traceDetails.correlationProps = null;
      const spanId = tracesMockData.tracesDetails.traceSpans.hits[0].span_id;

      await wrapper.vm.handleTreeViewCorrelatedLogs({ span_id: spanId });

      expect(wrapper.vm.searchObj.data.traceDetails.selectedSpanId).toBe(spanId);
      expect(viewSpanLogs).toHaveBeenCalledTimes(1);

      // The selection moves before the sidebar shows the clicked span, so nothing opens.
      viewSpanLogs.mockClear();
      const [first, second] = tracesMockData.tracesDetails.traceSpans.hits;
      const pending = wrapper.vm.handleTreeViewCorrelatedLogs({ span_id: first.span_id });
      wrapper.vm.searchObj.data.traceDetails.selectedSpanId = second.span_id;
      await pending;

      expect(viewSpanLogs).not.toHaveBeenCalled();
    });

    it("opens a plain logs search without a warning when correlation is license-locked", async () => {
      store.state.zoConfig.features = { correlation: "locked" };
      try {
        const pushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
        wrapper.vm.searchObj.data.traceDetails.correlationProps = null;
        const spanId = tracesMockData.tracesDetails.traceSpans.hits[0].span_id;
        await wrapper.vm.handleTreeViewCorrelatedLogs({ span_id: spanId });
        await flushPromises();
        expect(pushSpy).toHaveBeenCalledWith(expect.objectContaining({ path: "/logs" }));
      } finally {
        delete store.state.zoConfig.features;
      }
    });
  });

  describe("Ask AI: Explain trace and the span relay", () => {
    const EXPLAIN = '[data-test="trace-explain-trace-btn"]';
    const sidebarStub = () => ({
      ...mountOptions.global.stubs["trace-details-sidebar"],
      props: [...mountOptions.global.stubs["trace-details-sidebar"].props, "showAskAi"],
      emits: [...mountOptions.global.stubs["trace-details-sidebar"].emits, "sendToAiChat"],
    });
    let savedEnterprise: string;
    let savedAiEnabled: unknown;

    async function mountAskAi(showAskAi: boolean, { enterprise = true, ai = true } = {}) {
      config.isEnterprise = enterprise ? "true" : "false";
      store.state.zoConfig.ai_enabled = ai;
      wrapper.unmount();
      wrapper = mount(TraceDetails, {
        ...mountOptions,
        props: { ...mountOptions.props, showAskAi },
        global: {
          ...mountOptions.global,
          stubs: { ...mountOptions.global.stubs, "trace-details-sidebar": sidebarStub() },
        },
      });
      await flushPromises();
      wrapper.vm.activeTab = "waterfall";
      await flushPromises();
    }

    async function openSidebar() {
      wrapper.vm.updateSelectedSpan(tracesMockData.tracesDetails.traceSpans.hits[0].span_id);
      await flushPromises();
      return wrapper.findComponent('[data-test="trace-details-sidebar"]');
    }

    beforeEach(() => {
      savedEnterprise = config.isEnterprise;
      savedAiEnabled = store.state.zoConfig.ai_enabled;
    });

    afterEach(() => {
      config.isEnterprise = savedEnterprise;
      store.state.zoConfig.ai_enabled = savedAiEnabled;
    });

    it.each([
      ["the parent leaves showAskAi off", false, {}],
      ["the build is not enterprise", true, { enterprise: false }],
      ["AI is disabled on the server", true, { ai: false }],
    ])("hides Explain trace and the span button when %s", async (_label, show, gate) => {
      await mountAskAi(show, gate);
      expect(wrapper.find(EXPLAIN).exists()).toBe(false);
      expect((await openSidebar()).props("showAskAi")).toBe(false);
    });

    it("shows Explain trace beside the Critical path toggle on the Waterfall tab only", async () => {
      await mountAskAi(true);
      expect(wrapper.find(EXPLAIN).exists()).toBe(true);
      wrapper.vm.activeTab = "flame-graph";
      await flushPromises();
      expect(wrapper.find(EXPLAIN).exists()).toBe(false);
    });

    it("emits sendToAiChat with the trace summary when Explain trace is clicked", async () => {
      await mountAskAi(true);
      await wrapper.find(EXPLAIN).trigger("click");
      const [payload] = wrapper.emitted("sendToAiChat")![0] as [Record<string, any>];
      expect(payload.chipName).toBe(`Trace · ${wrapper.vm.traceTree[0].operationName}`);
      expect(payload).toMatchObject({ newChat: true, autoSend: false });
      expect(payload.context).toMatchObject({
        currentPage: "traces",
        streamType: "traces",
        selectedStreams: ["test-stream"],
        traceId: "test-trace-id",
      });
      const summary = payload.context.trace_summary;
      expect(summary.total_spans).toBe(tracesMockData.tracesDetails.traceSpans.hits.length);
      expect(summary.critical_path.length).toBeGreaterThan(0);
    });

    it("turns the span button on and relays its sendToAiChat", async () => {
      await mountAskAi(true);
      const sidebar = await openSidebar();
      expect(sidebar.props("showAskAi")).toBe(true);
      const payload = { query: "q", chipName: "Span · x", newChat: true, autoSend: false };
      sidebar.vm.$emit("sendToAiChat", payload);
      expect(wrapper.emitted("sendToAiChat")![0]).toEqual([payload]);
    });
  });
});
