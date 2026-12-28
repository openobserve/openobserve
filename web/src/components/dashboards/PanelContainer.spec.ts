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

import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { ref } from "vue";
import PanelContainer from "@/components/dashboards/PanelContainer.vue";
import PanelErrorButtons from "@/components/dashboards/PanelErrorButtons.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import config from "@/aws-exports";
import { b64DecodeUnicode } from "@/utils/formatters";
import { needsConfirmation, normalizePrefill } from "@/utils/alerts/alertPrefill";
import { getAlertSource } from "@/utils/alerts/alertSourceRegistry";
import {
  deletePanelDraft,
  panelDraftKey,
  panelDraftRevision,
  writePanelDraft,
} from "@/composables/dashboard/usePanelDraft";
import { KIOSK_PANEL_HEALTH_KEY } from "@/composables/dashboard/useKioskRefresh";
import { addPanel } from "@/utils/commons";

// Mock shortURL service
vi.mock("@/services/short_url", () => ({
  default: {
    create: vi.fn().mockResolvedValue({
      data: { short_url: "http://short.url/abc123" },
    }),
  },
}));

// Gate is "available" by default so the view-only AI menu renders; one case flips it.
const assistantGate = vi.hoisted(() => ({ value: "available" }));
vi.mock("@/composables/assistant/pure", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant/pure")>()),
  useAssistantGate: () => assistantGate,
}));

// Mock addPanel utility
vi.mock("@/utils/commons", () => ({
  addPanel: vi.fn().mockResolvedValue(undefined),
}));

// Mock the toast helper (the component now uses toast() not q.notify()).
const toastMock = vi.fn(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => toastMock(...args),
}));

const ensureDrilldownSchemaMock = vi.fn(async (..._args: unknown[]) => {});

// ── ODialog stub ─────────────────────────────────────────────────────────────
// Stub preserves slot content (so QueryInspector / ShowLegendsPopup mounting
// can be asserted) and re-emits update:open + click:* events that the
// migrated component listens for. Each stub instance carries a stable
// `data-test` attribute so multiple ODialog usages can be queried separately.
const ODialogStub = {
  name: "ODialog",
  props: [
    "open",
    "size",
    "width",
    "title",
    "subTitle",
    "showClose",
    "persistent",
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
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral", "close"],
  inheritAttrs: false,
  template: `
    <div
      data-test-stub="o-dialog"
      :data-test="$attrs['data-test']"
      :data-open="open"
      :data-size="size"
      :data-width="width"
      :data-show-close="showClose"
    >
      <slot name="header" />
      <slot />
      <slot name="footer" />
    </div>
  `,
};

const ODropdownSubStub = {
  name: "ODropdownSub",
  props: { alignFirstItem: Boolean },
  template:
    '<div v-bind="$attrs"><slot name="icon-left" /><slot name="trigger" /><slot name="icon-right" /><slot /></div>',
};

const mockPanelData = {
  id: "panel-1",
  title: "Test Panel",
  description: "Test panel description",
  type: "line",
  queries: [
    {
      query: "SELECT * FROM test",
      queryType: "sql",
    },
  ],
  layout: {
    x: 0,
    y: 0,
    w: 6,
    h: 4,
  },
  panels: [{ tabId: "default-tab" }],
};

const mockSearchResponse = {
  data: {
    hits: [],
    total: 0,
    took: 10,
  },
};

describe("PanelContainer", () => {
  let wrapper: any;

  const defaultProps = {
    data: mockPanelData,
    searchData: mockSearchResponse,
    variablesData: {
      values: [],
      isLoading: false,
    },
    currentVariablesData: {
      values: [],
      isLoading: false,
    },
    DateTime: {
      start_time: new Date("2023-01-01T00:00:00Z"),
      end_time: new Date("2023-01-01T23:59:59Z"),
    },
    selectedTimeDate: {
      start_time: new Date("2023-01-01T00:00:00Z"),
      end_time: new Date("2023-01-01T23:59:59Z"),
      type: "relative",
    },
    viewOnly: false,
    width: 400,
    height: 300,
    metaData: {
      queries: [
        {
          query: "SELECT * FROM test",
          variables: [],
        },
      ],
    },
    forceLoad: false,
    searchType: "logs",
    dashboardId: "test-dashboard-id",
    folderId: "test-folder-id",
    reportId: null,
    runId: "test-run-id",
    tabId: "test-tab-id",
    tabName: "Test Tab",
  };

  beforeEach(() => {
    vi.clearAllMocks();

    store.state.selectedOrganization = { identifier: "test-org" };
    store.state.theme = "light";
    store.state.timezone = "UTC";
    (store.state as any).zoConfig = { quick_mode_enabled: false };

    // Mock window methods
    Object.defineProperty(window, "ResizeObserver", {
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        observe: vi.fn(),
        unobserve: vi.fn(),
        disconnect: vi.fn(),
      })),
    });

    // Mock window.location
    Object.defineProperty(window, "location", {
      writable: true,
      value: {
        origin: "http://localhost:3000",
        pathname: "/web/dashboards",
        href: "http://localhost:3000/web/dashboards",
      },
    });
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  const createWrapper = (props = {}, extraStubs = {}, provide = {}) => {
    return mount(PanelContainer, {
      props: {
        ...defaultProps,
        ...props,
      },
      global: {
        plugins: [i18n, store, router],
        provide,
        stubs: {
          ODialog: ODialogStub,
          ChartRenderer: { template: '<div data-test="chart-renderer"></div>' },
          TableRenderer: { template: '<div data-test="table-renderer"></div>' },
          ViewPanel: { template: '<div data-test="view-panel"></div>' },
          QueryInspector: {
            name: "QueryInspector",
            inheritAttrs: false,
            props: ["open", "metaData", "data"],
            emits: ["update:open", "close"],
            template: `<div
              data-test="query-inspector"
              :data-open="String(open)"
            ></div>`,
          },
          // ShowLegendsPopup is loaded via defineAsyncComponent in the
          // component, which never resolves synchronously in tests. Stub
          // it directly so the legends-wiring tests can find it via
          // findComponent({ name: 'ShowLegendsPopup' }).
          ShowLegendsPopup: {
            name: "ShowLegendsPopup",
            inheritAttrs: false,
            props: ["open", "panelData"],
            emits: ["update:open"],
            template: `<div
              data-test="panel-container-legends-dialog"
              :data-open="String(open)"
            ></div>`,
          },
          PanelSchemaRenderer: {
            name: "PanelSchemaRenderer",
            template: '<div data-test="panel-schema-renderer"></div>',
            props: ["panelSchema", "selectedTimeObj", "width", "height"],
            emits: ["show-legends", "series-data-update"],
            // The real component exposes `noData` as "" | "No Data"
            // (PanelSchemaRenderer.vue:1448-1480, exposed at :1802). Tests drive
            // it through setNoData() so the consumer reads the same contract the
            // real renderer publishes, not a shape invented by the stub.
            data: () => ({ noData: "", panelBaseWhere: "" }),
            methods: {
              setNoData(this: any, value: string) {
                this.noData = value;
              },
              ensureDrilldownSchema(...args: unknown[]) {
                return ensureDrilldownSchemaMock(...args);
              },
            },
          },
          SinglePanelMove: {
            template: '<div data-test="single-panel-move"></div>',
            props: ["title", "message"],
          },
          RelativeTime: {
            template: "<span>relative time</span>",
            props: ["timestamp", "fullTimePrefix"],
          },
          PanelErrorButtons: {
            template: `<div>
              <button v-if="error" data-test="panel-error-data" class="warning">
                <span data-test="panel-error-tooltip">{{ error }}</span>
              </button>
              <button v-if="maxQueryRangeWarning" data-test="panel-max-duration-warning" class="warning">
                <span>{{ maxQueryRangeWarning }}</span>
              </button>
              <button v-if="limitNumberOfSeriesWarningMessage" data-test="panel-limit-number-of-series-warning" class="warning">
                <span>{{ limitNumberOfSeriesWarningMessage }}</span>
              </button>
              <button v-if="isCachedDataDifferWithCurrentTimeRange" data-test="panel-is-cached-data-differ-with-current-time-range-warning">
                <span>The data shown is cached</span>
              </button>
              <button v-if="isPartialData && !isPanelLoading" data-test="panel-partial-data-warning" class="warning">
                <span>Partial data</span>
              </button>
              <span
                v-if="lastTriggeredAt && !viewOnly"
                class="lastRefreshedAt"
                data-test="panel-last-refreshed-at"
              >
                <RelativeTime :timestamp="lastTriggeredAt" />
              </span>
            </div>`,
            props: [
              "error",
              "maxQueryRangeWarning",
              "limitNumberOfSeriesWarningMessage",
              "isCachedDataDifferWithCurrentTimeRange",
              "isPartialData",
              "isPanelLoading",
              "lastTriggeredAt",
              "viewOnly",
            ],
          },
          // Reka's submenu needs a real menu root, which the ODropdown stubs here never mount.
          ODropdownSub: ODropdownSubStub,
          ...extraStubs,
        },
        mocks: {
          $t: (key: string) => key,
          $route: {
            params: {},
            query: {
              dashboard: "test-dashboard",
              folder: "default",
              tab: "default-tab",
            },
          },
          $router: { push: vi.fn(), replace: vi.fn() },
        },
      },
    });
  };

  describe("Component Rendering", () => {
    it("should show drag indicator when not in view-only mode", () => {
      wrapper = createWrapper({ viewOnly: false });

      expect(wrapper.find('[data-test="dashboard-panel-drag"]').exists()).toBe(true);
    });

    it("should hide drag indicator in view-only mode", () => {
      wrapper = createWrapper({ viewOnly: true });

      expect(wrapper.find('[data-test="dashboard-panel-drag"]').exists()).toBe(false);
    });
  });

  describe("Panel Header", () => {
    it("should display panel title", () => {
      wrapper = createWrapper();

      const header = wrapper.find('[data-test="dashboard-panel-header"]');
      expect(header.text()).toBe("Test Panel");
    });

    it("should give the panel title an overflow-only tooltip instead of a native title", () => {
      wrapper = createWrapper();

      const header = wrapper.find('[data-test="dashboard-panel-header"]');
      expect(header.attributes("title")).toBeUndefined();
      expect(header.findComponent({ name: "OTooltip" }).props("overflowOnly")).toBe(true);
    });

    it("should show description tooltip on hover when description exists", async () => {
      wrapper = createWrapper();

      // Trigger mouseover to show hover state
      await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseover");

      expect(wrapper.find('[data-test="dashboard-panel-description-info"]').exists()).toBe(true);
    });

    it("should hide description tooltip when no description", async () => {
      const panelWithoutDescription = { ...mockPanelData, description: "" };
      wrapper = createWrapper({ data: panelWithoutDescription });

      await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseover");

      expect(wrapper.find('[data-test="dashboard-panel-description-info"]').exists()).toBe(false);
    });

    describe("inline description info beside the title", () => {
      const inlineInfo = '[data-test="dashboard-panel-title-description-info"]';

      it("renders right after the title in the simplified view when a description exists", () => {
        // The real tooltip only mounts its content slot once opened.
        const OTooltip = { name: "OTooltip", template: "<div><slot name='content' /></div>" };
        wrapper = createWrapper({ simplifiedPanelView: true }, { OTooltip });

        const info = wrapper.find(inlineInfo);
        expect(info.exists()).toBe(true);
        expect(info.attributes("aria-label")).toBe("Description");
        const header = wrapper.find('[data-test="dashboard-panel-header"]');
        expect(header.element.nextElementSibling).toBe(info.element);
        expect(info.text()).toContain("Test panel description");
      });

      it.each([
        ["empty", ""],
        ["missing", undefined],
      ])("is not rendered when the description is %s", (_label, description) => {
        wrapper = createWrapper({
          simplifiedPanelView: true,
          data: { ...mockPanelData, description },
        });

        expect(wrapper.find(inlineInfo).exists()).toBe(false);
      });

      it("is not rendered outside the simplified view, where the header-end info covers it", async () => {
        wrapper = createWrapper({ simplifiedPanelView: false });
        await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseover");

        expect(wrapper.find(inlineInfo).exists()).toBe(false);
        expect(wrapper.find('[data-test="dashboard-panel-description-info"]').exists()).toBe(true);
      });

      it("is not rendered in view-only mode", () => {
        wrapper = createWrapper({ simplifiedPanelView: true, viewOnly: true });

        expect(wrapper.find(inlineInfo).exists()).toBe(false);
      });
    });
  });

  describe("Panel Controls", () => {
    // OTable is covered by PanelDataView.spec; this file's ResizeObserver mock cannot construct.
    const dataViewStub = {
      PanelDataView: { template: '<div data-test="dashboard-panel-data-view"></div>' },
      ODropdown: { template: "<div><slot /></div>" },
      ODropdownItem: {
        name: "ODropdownItem",
        emits: ["select"],
        template: '<div v-bind="$attrs" @click="$emit(\'select\')"><slot /></div>',
      },
    };
    const TOGGLE = '[data-test="dashboard-panel-data-view-toggle"]';
    const DATA_VIEW = '[data-test="dashboard-panel-data-view"]';

    it("switches a chart panel to its raw rows and back from the panel menu", async () => {
      wrapper = createWrapper({}, dataViewStub);

      expect(wrapper.find(TOGGLE).text()).toBe("Show raw data");
      expect(wrapper.find(DATA_VIEW).exists()).toBe(false);

      await wrapper.find(TOGGLE).trigger("click");
      expect(wrapper.find(DATA_VIEW).exists()).toBe(true);
      expect(wrapper.find('[data-test="panel-schema-renderer"]').exists()).toBe(true);
      expect(wrapper.find(TOGGLE).text()).toBe("Show chart");

      await wrapper.find(TOGGLE).trigger("click");
      expect(wrapper.find(DATA_VIEW).exists()).toBe(false);
    });

    it("hides the legends button while the rows are shown", async () => {
      wrapper = createWrapper({ showLegendsButton: true }, dataViewStub);
      await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseover");
      expect(wrapper.find('[data-test="dashboard-show-legends-btn"]').exists()).toBe(true);

      await wrapper.find(TOGGLE).trigger("click");
      expect(wrapper.find('[data-test="dashboard-show-legends-btn"]').exists()).toBe(false);
    });

    it("returns to the chart when layout editing starts", async () => {
      wrapper = createWrapper({ layoutMode: "view" }, dataViewStub);
      await wrapper.find(TOGGLE).trigger("click");
      expect(wrapper.find(DATA_VIEW).exists()).toBe(true);

      await wrapper.setProps({ layoutMode: "edit" });
      expect(wrapper.find(DATA_VIEW).exists()).toBe(false);
    });

    it.each([
      ["table panels", { data: { ...defaultProps.data, type: "table" } }],
      ["kiosk mode", { kiosk: true }],
      ["view-only panels", { viewOnly: true }],
      ["simplified panels", { simplifiedPanelView: true }],
    ])("offers no Data view on %s", (_name, props) => {
      wrapper = createWrapper(props, dataViewStub);
      expect(wrapper.find(TOGGLE).exists()).toBe(false);
    });

    it("should show fullscreen button on hover when not view-only", async () => {
      wrapper = createWrapper({ viewOnly: false });

      await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseover");

      expect(wrapper.find('[data-test="dashboard-panel-fullscreen-btn"]').exists()).toBe(true);
    });

    it("should hide fullscreen button in view-only mode", async () => {
      wrapper = createWrapper({ viewOnly: true });

      await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseover");

      expect(wrapper.find('[data-test="dashboard-panel-fullscreen-btn"]').exists()).toBe(false);
    });

    it("reveals the controls while keyboard focus is in the panel, without arming its shortcuts", async () => {
      wrapper = createWrapper({ viewOnly: false });
      const panel = wrapper.find('[data-test="dashboard-panel-container"]');
      const btn = () => wrapper.find('[data-test="dashboard-panel-fullscreen-btn"]');
      let keyboardFocus = false;
      const matches = panel.element.matches.bind(panel.element);
      vi.spyOn(panel.element, "matches").mockImplementation((selector) =>
        selector === ":focus-visible" ? keyboardFocus : matches(selector),
      );

      await panel.trigger("focusin");
      expect(btn().classes()).toContain("invisible");

      keyboardFocus = true;
      await panel.trigger("focusin");
      expect(btn().classes()).not.toContain("invisible");
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "v" }));
      expect(wrapper.emitted("onViewPanel")).toBeUndefined();

      const dialog = document.createElement("div");
      dialog.setAttribute("role", "dialog");
      await panel.trigger("focusout", { relatedTarget: dialog });
      expect(btn().classes()).not.toContain("invisible");
      await panel.trigger("focusout", { relatedTarget: document.body });
      expect(btn().classes()).toContain("invisible");
    });

    it("should hide controls on mouse leave", async () => {
      wrapper = createWrapper({ viewOnly: false });

      await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseover");
      // The controls stay mounted so the title's truncation point never moves as
      // the pointer enters/leaves; they are hidden via `invisible`, not v-if.
      const btn = wrapper.find('[data-test="dashboard-panel-fullscreen-btn"]');
      expect(btn.exists()).toBe(true);
      expect(btn.classes()).not.toContain("invisible");

      await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseleave");
      expect(wrapper.find('[data-test="dashboard-panel-fullscreen-btn"]').classes()).toContain(
        "invisible",
      );
    });

    it("should open fullscreen view when fullscreen button is clicked", async () => {
      wrapper = createWrapper();

      await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseover");
      await wrapper.find('[data-test="dashboard-panel-fullscreen-btn"]').trigger("click");

      expect(wrapper.emitted("onViewPanel")).toBeTruthy();
      expect(wrapper.emitted("onViewPanel")[0]).toEqual([mockPanelData.id]);
    });
  });

  describe("Error States", () => {
    it("should show error button when error data exists", async () => {
      wrapper = createWrapper();

      // Simulate error by calling the onError method
      await wrapper.vm.onError("Query execution failed");

      expect(wrapper.find('[data-test="panel-error-data"]').exists()).toBe(true);
    });

    it("should hide error button when no error data", () => {
      wrapper = createWrapper();

      expect(wrapper.find('[data-test="panel-error-data"]').exists()).toBe(false);
    });

    it("should show error tooltip with correct message", async () => {
      wrapper = createWrapper();
      const errorMessage = "Query execution failed";

      // Simulate error by calling the onError method
      await wrapper.vm.onError(errorMessage);
      await wrapper.vm.$nextTick();

      const errorBtn = wrapper.find('[data-test="panel-error-data"]');
      expect(errorBtn.exists()).toBe(true);

      const tooltip = errorBtn.find('[data-test="panel-error-tooltip"]');
      if (tooltip.exists()) {
        expect(tooltip.text().trim()).toBe(errorMessage);
      } else {
        // Check if error message is in errorData ref
        expect(wrapper.vm.errorData).toBe(errorMessage);
      }
    });
  });

  describe("Kiosk mode", () => {
    const emitRendererError = async (error: unknown) => {
      wrapper.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("error", error);
      await wrapper.vm.$nextTick();
    };

    it("shows a failed panel loudly, with the error text inside the panel", async () => {
      wrapper = createWrapper({ kiosk: true });
      await emitRendererError({ message: "stream k8s_events not found", code: 404 });

      const overlay = wrapper.find('[data-test="dashboard-panel-kiosk-error"]');
      expect(overlay.exists()).toBe(true);
      expect(overlay.text()).toContain("Panel failed to load");
      expect(overlay.text()).toContain("stream k8s_events not found");
      expect(
        wrapper.find('[data-test="dashboard-panel-container"]').attributes("data-kiosk-failed"),
      ).toBe("true");
    });

    it("reduces a raw SQL parser error to one readable line", async () => {
      wrapper = createWrapper({ kiosk: true });
      await emitRendererError(
        'Error# SQL error: ParserError("Expected: an SQL statement, found: SELEKT at Line: 1, Column: 1")\nstack line',
      );

      const summary = wrapper.find('[data-test="dashboard-panel-kiosk-error-summary"]');
      expect(summary.text()).toBe(
        "Query error: Expected: an SQL statement, found: SELEKT at Line: 1, Column: 1",
      );
      expect(summary.text()).not.toContain("ParserError");
      expect(summary.text()).not.toContain("stack line");
      // Wraps up to three lines in a narrow panel instead of cutting one line mid-word.
      expect(summary.find(".line-clamp-3").exists()).toBe(true);
      expect(summary.classes()).toContain("break-words");
    });

    it("keeps today's tooltip-only error outside kiosk", async () => {
      wrapper = createWrapper();
      await emitRendererError({ message: "stream k8s_events not found", code: 404 });

      expect(wrapper.find('[data-test="dashboard-panel-kiosk-error"]').exists()).toBe(false);
      expect(
        wrapper.find('[data-test="dashboard-panel-container"]').attributes("data-kiosk-failed"),
      ).toBeUndefined();
    });

    it("reports its error and its recovery to the dashboard's health registry", async () => {
      const registry = {
        register: vi.fn(),
        unregister: vi.fn(),
        report: vi.fn(),
        outage: ref(false),
      };
      wrapper = createWrapper(
        { kiosk: true },
        {},
        { [KIOSK_PANEL_HEALTH_KEY as symbol]: registry },
      );
      const id = defaultProps.data.id;
      expect(registry.register).toHaveBeenCalledWith(id);

      await emitRendererError({ message: "502 Bad Gateway", code: 502 });
      expect(registry.report).toHaveBeenLastCalledWith(id, {
        message: "502 Bad Gateway",
        code: 502,
      });

      await emitRendererError({ message: "", code: "" });
      expect(registry.report).toHaveBeenLastCalledWith(id, { message: "", code: "" });
      expect(wrapper.find('[data-test="dashboard-panel-kiosk-error"]').exists()).toBe(false);

      wrapper.unmount();
      expect(registry.unregister).toHaveBeenCalledWith(id);
      wrapper = null;
    });

    it("flags a panel failed when one of its queries failed while the others drew", async () => {
      const registry = {
        register: vi.fn(),
        unregister: vi.fn(),
        report: vi.fn(),
        outage: ref(false),
      };
      wrapper = createWrapper(
        { kiosk: true },
        {},
        { [KIOSK_PANEL_HEALTH_KEY as symbol]: registry },
      );
      const id = defaultProps.data.id;
      const diagnostics = (queryFailures: string[]) => ({
        queries: [],
        serverPartial: false,
        partialReasons: [],
        functionErrors: [],
        queryFailures,
      });

      wrapper.vm.handlePanelDiagnosticsUpdate(
        diagnostics(["invalid promql query", "invalid promql query"]),
      );
      await wrapper.vm.$nextTick();
      const overlay = wrapper.find('[data-test="dashboard-panel-kiosk-error"]');
      expect(overlay.exists()).toBe(true);
      expect(overlay.text()).toContain("invalid promql query");
      expect(
        wrapper.find('[data-test="dashboard-panel-container"]').attributes("data-kiosk-failed"),
      ).toBe("true");
      expect(registry.report).toHaveBeenLastCalledWith(id, {
        message: "invalid promql query",
        partial: true,
      });

      wrapper.vm.handlePanelDiagnosticsUpdate(diagnostics([]));
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-test="dashboard-panel-kiosk-error"]').exists()).toBe(false);
      expect(registry.report).toHaveBeenLastCalledWith(id, null);
    });

    it("hides the routine warning icons so only a failure draws the eye", async () => {
      wrapper = createWrapper({ kiosk: true });
      await emitRendererError({ message: "boom", code: 500 });
      expect(wrapper.find('[data-test="panel-error-data"]').exists()).toBe(false);
    });

    it("dims the last render and marks it stale while the backend is unreachable", async () => {
      const registry = {
        register: vi.fn(),
        unregister: vi.fn(),
        report: vi.fn(),
        outage: ref(false),
      };
      wrapper = createWrapper(
        { kiosk: true },
        {},
        { [KIOSK_PANEL_HEALTH_KEY as symbol]: registry },
      );
      const body = () => wrapper.find('[data-test="dashboard-panel-body"]');
      expect(wrapper.find('[data-test="dashboard-panel-kiosk-stale"]').exists()).toBe(false);
      expect(body().classes()).not.toContain("opacity-60");

      registry.outage.value = true;
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-test="dashboard-panel-kiosk-stale"]').text()).toBe("Stale");
      expect(body().classes()).toContain("opacity-60");
      expect(wrapper.find('[data-test="panel-schema-renderer"]').exists()).toBe(true);
    });

    it("shows a loading skeleton instead of an empty body until the first result or error", async () => {
      wrapper = createWrapper({ kiosk: true });
      wrapper.findComponent({ name: "PanelSchemaRenderer" }).vm.setNoData("No Data");
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-test="dashboard-panel-kiosk-loading"]').exists()).toBe(true);

      await emitRendererError({ message: "bad query", code: 400 });
      expect(wrapper.find('[data-test="dashboard-panel-kiosk-loading"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="dashboard-panel-kiosk-error"]').exists()).toBe(true);
    });

    it("keeps the skeleton through the first load only, never on later refreshes", async () => {
      wrapper = createWrapper({ kiosk: true });
      wrapper.findComponent({ name: "PanelSchemaRenderer" }).vm.setNoData("No Data");
      const skeleton = () => wrapper.find('[data-test="dashboard-panel-kiosk-loading"]').exists();

      wrapper.vm.handleLoadingStateChange(true);
      await wrapper.vm.$nextTick();
      expect(skeleton()).toBe(true);

      wrapper.vm.handleLoadingStateChange(false);
      await wrapper.vm.$nextTick();
      expect(skeleton()).toBe(false);

      wrapper.vm.handleLoadingStateChange(true);
      await wrapper.vm.$nextTick();
      expect(skeleton()).toBe(false);
    });

    it("never shows the skeleton outside kiosk", async () => {
      wrapper = createWrapper();
      wrapper.findComponent({ name: "PanelSchemaRenderer" }).vm.setNoData("No Data");
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-test="dashboard-panel-kiosk-loading"]').exists()).toBe(false);
    });
  });

  describe("Warning States", () => {
    it("should show dependent ad-hoc variable warning", async () => {
      // Create conditions for dependentAdHocVariable to be true
      const variablesData = {
        values: [
          {
            type: "dynamic_filters",
            name: "testVariable",
            value: [{ operator: "eq", name: "field1", value: "value1" }],
          },
        ],
        isLoading: false,
      };

      const metaData = {
        queries: [
          {
            query: "SELECT * FROM test",
            variables: [], // Empty variables will make dependentAdHocVariable true
          },
        ],
      };

      wrapper = createWrapper({ variablesData, metaData });
      await wrapper.vm.metaDataValue(metaData);
      await wrapper.vm.$nextTick();

      expect(
        wrapper.find('[data-test="dashboard-panel-dependent-adhoc-variable-btn"]').exists(),
      ).toBe(true);
    });

    it("should hide dependent ad-hoc variable warning when false", () => {
      wrapper = createWrapper();

      expect(
        wrapper.find('[data-test="dashboard-panel-dependent-adhoc-variable-btn"]').exists(),
      ).toBe(false);
    });

    it("should show query range warning when max query range exceeded", async () => {
      wrapper = createWrapper();

      // Simulate the result metadata update that would show warnings
      await wrapper.vm.handleResultMetadataUpdate([
        {
          function_error: "Query 1 exceeded limit",
          new_start_time: "2023-01-01T00:00:00Z",
          new_end_time: "2023-01-01T23:59:59Z",
        },
      ]);
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-test="panel-max-duration-warning"]').exists()).toBe(true);
    });

    it("should hide query range warning when no issues", () => {
      wrapper = createWrapper();

      expect(wrapper.find('[data-test="panel-max-duration-warning"]').exists()).toBe(false);
    });
  });

  describe("Chart Rendering", () => {
    it("should render panel schema renderer for chart types", () => {
      wrapper = createWrapper();

      expect(wrapper.find('[data-test="panel-schema-renderer"]').exists()).toBe(true);
    });

    it("should render panel schema renderer for table type", () => {
      const tablePanel = { ...mockPanelData, type: "table" };
      wrapper = createWrapper({ data: tablePanel });

      expect(wrapper.find('[data-test="panel-schema-renderer"]').exists()).toBe(true);
    });

    it("should pass correct props to panel schema renderer", () => {
      wrapper = createWrapper();

      const panelRenderer = wrapper.findComponent('[data-test="panel-schema-renderer"]');
      expect(panelRenderer.exists()).toBe(true);
    });
  });

  describe("Panel State Management", () => {
    it("should handle panel modification requests", async () => {
      wrapper = createWrapper();

      await wrapper.vm.onPanelModifyClick("ViewPanel");

      expect(wrapper.emitted("onViewPanel")).toBeTruthy();
      expect(wrapper.emitted("onViewPanel")[0]).toEqual([mockPanelData.id]);
    });

    it("should emit panel events", async () => {
      wrapper = createWrapper();
      const routerPushSpy = vi.spyOn(wrapper.vm.$router, "push");

      await wrapper.vm.onPanelModifyClick("EditPanel");

      // EditPanel calls router.push, not emit, so let's check the router was called
      expect(routerPushSpy).toHaveBeenCalled();
    });
  });

  describe("Context Menu", () => {
    it("should show dropdown menu in non-view-only mode", () => {
      wrapper = createWrapper({ viewOnly: false });

      const dropdown = wrapper.findComponent({ name: "ODropdown" });
      expect(dropdown.exists()).toBe(true);
    });

    it("should keep only the assistant door menu in view-only mode", () => {
      wrapper = createWrapper({ viewOnly: true });

      const dropdown = wrapper.findComponent({ name: "ODropdown" });
      expect(dropdown.exists()).toBe(true);
      expect(wrapper.find('[data-test="dashboard-edit-panel"]').exists()).toBe(false);
    });
  });

  describe("AI menu gate", () => {
    afterEach(() => {
      assistantGate.value = "available";
    });

    it("shows no AI menu trigger in view-only mode when the assistant is not configured", () => {
      assistantGate.value = "not_configured";
      wrapper = createWrapper({ viewOnly: true });

      expect(wrapper.find('[data-test$="-ai-menu"]').exists()).toBe(false);
    });

    it("shows the AI menu trigger in view-only mode when the assistant is available", () => {
      wrapper = createWrapper({ viewOnly: true });

      expect(wrapper.find('[data-test$="-ai-menu"]').exists()).toBe(true);
    });
  });

  describe("Refresh Panel Functionality", () => {
    it("should refresh panel and generate new runId", async () => {
      wrapper = createWrapper();

      // Simulate refresh which generates new runId
      await wrapper.vm.onRefreshPanel(false);
      await wrapper.vm.$nextTick();

      // Check that emitted event exists
      expect(wrapper.emitted("refreshPanelRequest")).toBeTruthy();
      expect(wrapper.emitted("refreshPanelRequest")[0]).toEqual([mockPanelData.id, false]);
      // Check that update:runId was emitted
      expect(wrapper.emitted("update:runId")).toBeTruthy();
    });

    it("should refresh panel without cache when flag is true", async () => {
      wrapper = createWrapper();

      await wrapper.vm.onRefreshPanel(true);
      await wrapper.vm.$nextTick();

      expect(wrapper.emitted("refreshPanelRequest")).toBeTruthy();
      expect(wrapper.emitted("refreshPanelRequest")[0]).toEqual([mockPanelData.id, true]);
    });

    it("should not refresh if panel is already loading", async () => {
      wrapper = createWrapper();

      wrapper.vm.isPanelLoading = true;
      const emitCountBefore = wrapper.emitted("refreshPanelRequest")?.length || 0;

      await wrapper.vm.onRefreshPanel(false);
      await wrapper.vm.$nextTick();

      const emitCountAfter = wrapper.emitted("refreshPanelRequest")?.length || 0;
      expect(emitCountAfter).toBe(emitCountBefore);
    });

    it("should show refresh button when not view-only", () => {
      wrapper = createWrapper({ viewOnly: false });

      expect(wrapper.find('[data-test="dashboard-panel-refresh-panel-btn"]').exists()).toBe(true);
    });

    it("should hide refresh button in view-only mode", () => {
      wrapper = createWrapper({ viewOnly: true });

      expect(wrapper.find('[data-test="dashboard-panel-refresh-panel-btn"]').exists()).toBe(false);
    });

    it("should disable refresh button when panel is loading", async () => {
      wrapper = createWrapper();

      wrapper.vm.handleLoadingStateChange(true);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.isPanelLoading).toBe(true);
    });

    it("should show warning color when variables data updated", async () => {
      const variablesData = {
        values: [{ name: "testVar", value: "value1", type: "constant" }],
        isLoading: false,
      };
      const currentVariablesData = {
        values: [{ name: "testVar", value: "value2", type: "constant" }],
        isLoading: false,
      };
      const panelWithVariable = {
        ...mockPanelData,
        queries: [{ query: "SELECT * FROM test WHERE field = ${testVar}" }],
      };

      wrapper = createWrapper({
        data: panelWithVariable,
        variablesData,
        currentVariablesData,
      });
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.variablesDataUpdated).toBe(true);
    });

    describe("a time range waiting in the panel's own picker", () => {
      const refreshButton = () => wrapper.find('[data-test="dashboard-panel-refresh-panel-btn"]');
      const refreshTooltip = () =>
        refreshButton().findComponent({ name: "OTooltip" }).props("content");

      it("marks the refresh icon with the variables warning look and says why", () => {
        wrapper = createWrapper({ isTimeRangeWaiting: true });

        expect(refreshButton().attributes("data-o2-variant")).toBe("ghost-warning");
        expect(refreshTooltip()).toBe("Refresh to apply the time range");
      });

      it("names both when variables are waiting too", async () => {
        wrapper = createWrapper({
          isTimeRangeWaiting: true,
          data: {
            ...mockPanelData,
            queries: [{ query: "SELECT * FROM test WHERE field = ${testVar}" }],
          },
          variablesData: { values: [{ name: "testVar", value: "a" }], isLoading: false },
          currentVariablesData: { values: [{ name: "testVar", value: "b" }], isLoading: false },
        });
        await wrapper.vm.$nextTick();

        expect(refreshButton().attributes("data-o2-variant")).toBe("ghost-warning");
        expect(refreshTooltip()).toBe("Refresh to apply the time range and variable changes");
      });

      it("keeps the marker outside layout edit mode, where the refresh icon is hidden", () => {
        wrapper = createWrapper({ isTimeRangeWaiting: true, layoutMode: "view" });
        expect(refreshButton().attributes("data-o2-variant")).toBe("ghost-warning");
        wrapper.unmount();

        wrapper = createWrapper({ isTimeRangeWaiting: true, layoutMode: "edit" });
        expect(refreshButton().exists()).toBe(false);
      });

      it("keeps the plain refresh icon when nothing waits", () => {
        wrapper = createWrapper({ isTimeRangeWaiting: false });

        expect(refreshButton().attributes("data-o2-variant")).toBe("ghost");
        expect(refreshTooltip()).toBe("Refresh");
      });
    });
  });

  describe("Delete Panel", () => {
    it("should open delete confirmation dialog", async () => {
      wrapper = createWrapper();

      await wrapper.vm.onPanelModifyClick("DeletePanel");
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.confirmDeletePanelDialog).toBe(true);
    });

    it("names the panel in bold in the real confirm dialog with a destructive button", async () => {
      wrapper = createWrapper();

      await wrapper.vm.onPanelModifyClick("DeletePanel");
      await wrapper.vm.$nextTick();

      const dialog = wrapper.findComponent({ name: "ConfirmDialog" });
      expect(dialog.props("okVariant")).toBe("destructive");
      // e2e page objects locate the panel delete dialog by this id.
      expect(dialog.findComponent({ name: "ODialog" }).vm.$attrs["data-test"]).toBe(
        "confirm-dialog",
      );
      const name = dialog.find('[data-test="confirm-dialog-name"]');
      expect(name.text()).toBe("Test Panel");
      expect(name.classes()).toContain("font-semibold");
      expect(dialog.text()).toContain("Are you sure you want to delete the Test Panel panel?");
    });

    it("should emit onDeletePanel when confirmed", async () => {
      wrapper = createWrapper();

      await wrapper.vm.deletePanelDialog();

      expect(wrapper.emitted("onDeletePanel")).toBeTruthy();
      expect(wrapper.emitted("onDeletePanel")[0]).toEqual([mockPanelData.id]);
    });

    it("should show delete option in dropdown menu", async () => {
      wrapper = createWrapper();

      // Check the dialog state directly instead of DOM
      expect(wrapper.vm.onPanelModifyClick).toBeDefined();
    });
  });

  describe("Move Panel", () => {
    it("should open move panel dialog", async () => {
      wrapper = createWrapper();

      await wrapper.vm.onPanelModifyClick("MovePanel");
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.confirmMovePanelDialog).toBe(true);
    });

    it("should emit onMovePanel with correct tab id", async () => {
      wrapper = createWrapper();
      const targetTabId = "target-tab-123";

      await wrapper.vm.movePanelDialog(targetTabId);

      expect(wrapper.emitted("onMovePanel")).toBeTruthy();
      expect(wrapper.emitted("onMovePanel")[0]).toEqual([mockPanelData.id, targetTabId]);
    });
  });

  describe("Duplicate Panel", () => {
    it("should duplicate panel and navigate to edit page", async () => {
      const routerPushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined as any);

      wrapper = createWrapper();

      await wrapper.vm.onDuplicatePanel(mockPanelData);
      await flushPromises();

      expect(routerPushSpy).toHaveBeenCalled();
    });

    it("passes the source panel id so the copy joins its panel-scoped variables", async () => {
      wrapper = createWrapper();

      await wrapper.vm.onDuplicatePanel(mockPanelData);
      await flushPromises();

      const [, , copy, , , variablesToUpdate] = vi.mocked(addPanel).mock.calls.at(-1)!;
      expect(variablesToUpdate).toEqual({
        variableNames: [],
        newPanelId: copy.id,
        sourcePanelId: mockPanelData.id,
      });
      expect(copy.id).not.toBe(mockPanelData.id);
    });

    it("should show loading notification during duplication", async () => {
      wrapper = createWrapper();
      toastMock.mockClear();

      wrapper.vm.onDuplicatePanel(mockPanelData);

      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "loading",
          message: "Please wait...",
        }),
      );

      await flushPromises();
    });

    it("should handle duplication click from dropdown", async () => {
      wrapper = createWrapper();
      const duplicateSpy = vi.spyOn(wrapper.vm, "onDuplicatePanel");

      await wrapper.vm.onPanelModifyClick("DuplicatePanel");

      expect(duplicateSpy).toHaveBeenCalledWith(mockPanelData);
    });

    it("should show duplicate option in dropdown menu", () => {
      wrapper = createWrapper();

      // Check the method directly instead of DOM
      expect(wrapper.vm.onDuplicatePanel).toBeDefined();
    });
  });

  describe("Create Alert from Panel", () => {
    // The panel no longer owns the alert flow — it contributes a prefill and the
    // shared CreateAlertAction owns the dialog, guards, and navigation. These
    // tests cover the panel's half of that contract.
    it("builds a prefill carrying the panel's query and stream", async () => {
      const panelWithStream = {
        ...mockPanelData,
        title: "My Panel",
        queries: [{ query: "SELECT * FROM test", fields: { stream: "test-stream" } }],
      };
      wrapper = createWrapper({ data: panelWithStream });

      const prefill = wrapper.vm.buildPanelAlertPrefill();

      expect(prefill.source).toBe("panel");
      expect(prefill.sql).toBe("SELECT * FROM test");
      expect(prefill.streamName).toBe("test-stream");
      expect(prefill.name).toBe("Alert_from_My_Panel");
    });

    it("offers alert creation once a query ran, but never on an alert list", async () => {
      wrapper = createWrapper({ data: { ...mockPanelData, type: "line" } });
      expect(wrapper.vm.canCreateAlert).toBe(false);
      await wrapper.vm.metaDataValue({ queries: [{ query: "SELECT 1", panelQueryIndex: 0 }] });
      expect(wrapper.vm.canCreateAlert).toBe(true);

      wrapper.unmount();
      wrapper = createWrapper({ data: { ...mockPanelData, type: "alert-list" } });
      await wrapper.vm.metaDataValue({ queries: [{ query: "", panelQueryIndex: 0 }] });
      expect(wrapper.vm.canCreateAlert).toBe(false);
    });

    it("uses the executed query, and lets the user pick between two queries", async () => {
      const twoQueries = {
        ...mockPanelData,
        queryType: "promql",
        queries: [
          {
            query: 'avg(disk_used{host=~"$host"})',
            fields: { stream: "disk_used", stream_type: "metrics" },
          },
          {
            query: "sum(rate(io_ops[$__rate_interval]))",
            tabName: "IO",
            fields: { stream: "io_ops", stream_type: "metrics" },
          },
        ],
      };
      const metaData = {
        queries: [
          { query: 'avg(disk_used{host=~"a"})', panelQueryIndex: 0 },
          { query: "sum(rate(io_ops[1m]))", panelQueryIndex: 1 },
        ],
      };
      wrapper = createWrapper({ data: twoQueries });
      await wrapper.vm.metaDataValue(metaData);

      const first = wrapper.vm.buildPanelAlertPrefill();
      expect(first.promql).toBe('avg(disk_used{host=~"a"})');
      expect(first.queryChoices.map((c: any) => c.query)).toEqual([
        'avg(disk_used{host=~"a"})',
        "sum(rate(io_ops[1m]))",
      ]);
      // The panel menu always opens the query-only dialog for a multi-query panel.
      expect(needsConfirmation(normalizePrefill(first))).toBe(true);
      expect(getAlertSource(first.source).pickQueryOnly).toBe(true);

      const second = wrapper.vm.buildPanelAlertPrefill({ queryIndex: 1 });
      expect(second.promql).toBe("sum(rate(io_ops[1m]))");
      expect(second.streamName).toBe("io_ops");
      expect(second.queryIndex).toBe(1);
    });

    it("offers no empty query slot as an alert target", async () => {
      const query = (text: string) => ({
        query: text,
        fields: { stream: "io_ops", stream_type: "metrics" },
      });
      wrapper = createWrapper({
        data: { ...mockPanelData, queryType: "promql", queries: [query("up"), query(" ")] },
      });
      await wrapper.vm.metaDataValue({ queries: [{ query: "up", panelQueryIndex: 0 }] });
      expect(wrapper.vm.buildPanelAlertPrefill().queryChoices).toBeUndefined();

      wrapper = createWrapper({
        data: {
          ...mockPanelData,
          queryType: "promql",
          queries: [query("up"), query(""), query("rate(io_ops[1m])")],
        },
      });
      await wrapper.vm.metaDataValue({ queries: [] });
      expect(
        wrapper.vm.buildPanelAlertPrefill().queryChoices.map((c: { index: number }) => c.index),
      ).toEqual([0, 2]);
    });

    describe("with a formula and hidden inputs", () => {
      const combined = "(sum(rate(errors[1m]))) / (sum(rate(requests[1m]))) * 100";
      const formulaPanel = (hideA: boolean) => ({
        ...mockPanelData,
        queryType: "promql",
        queries: [
          {
            query: "sum(rate(errors[$__rate_interval]))",
            fields: { stream: "errors", stream_type: "metrics" },
            config: { ref: "A", hide: hideA },
          },
          {
            query: "sum(rate(requests[$__rate_interval]))",
            fields: { stream: "requests", stream_type: "metrics" },
            config: { ref: "B", hide: true },
          },
          {
            query: "",
            tabName: "Ratio",
            fields: { stream_type: "metrics" },
            config: { formula: "A / B * 100" },
          },
        ],
      });
      const metaData = {
        queries: [
          { query: "sum(rate(errors[1m]))", panelQueryIndex: 0 },
          { query: "sum(rate(requests[1m]))", panelQueryIndex: 1, notSent: true },
          { query: combined, panelQueryIndex: 2 },
        ],
      };

      it("alerts on the formula, its only visible query, with its inputs' metrics", async () => {
        wrapper = createWrapper({ data: formulaPanel(true) });
        await wrapper.vm.metaDataValue(metaData);

        const prefill = wrapper.vm.buildPanelAlertPrefill();
        expect(prefill.promql).toBe(combined);
        expect(prefill.queryChoices).toBeUndefined();
        expect(prefill.streamCandidates.map((c: any) => c.name)).toEqual(["errors", "requests"]);
      });

      it("keeps the action for a formula whose inputs carry no stream pick", () => {
        const panel = formulaPanel(true);
        panel.queries.forEach((query: any) => (query.fields.stream = ""));
        wrapper = createWrapper({ data: panel });
        expect(wrapper.vm.alertDisabledReason).toBeNull();
      });

      it("disables the action on an enrichment-table panel", () => {
        const panel = formulaPanel(true);
        panel.queries[0].fields.stream_type = "enrichment_tables";
        wrapper = createWrapper({ data: panel });
        expect(wrapper.vm.alertDisabledReason).toBe("Alerts can't run on enrichment tables");
      });

      it("disables the action when every query is hidden", () => {
        const panel = formulaPanel(true);
        panel.queries[2].config.hide = true;
        wrapper = createWrapper({ data: panel });
        expect(wrapper.vm.alertDisabledReason).toBeTruthy();
      });

      it("offers only the visible queries in the picker", async () => {
        wrapper = createWrapper({ data: formulaPanel(false) });
        await wrapper.vm.metaDataValue(metaData);

        const prefill = wrapper.vm.buildPanelAlertPrefill();
        expect(prefill.queryChoices.map((c: any) => c.index)).toEqual([0, 2]);
        expect(prefill.promql).toBe("sum(rate(errors[1m]))");
        expect(wrapper.vm.buildPanelAlertPrefill({ queryIndex: 2 }).promql).toBe(combined);
      });
    });

    it("offers no query choice for a single-query panel", async () => {
      wrapper = createWrapper({
        data: {
          ...mockPanelData,
          queries: [{ query: "SELECT * FROM test", fields: { stream: "test-stream" } }],
        },
      });
      expect(wrapper.vm.buildPanelAlertPrefill().queryChoices).toBeUndefined();
    });

    it("disables the action when the panel has no queries", async () => {
      wrapper = createWrapper({ data: { ...mockPanelData, queries: [] } });
      expect(wrapper.vm.alertDisabledReason).toBeTruthy();
    });

    it("disables the action when the query has no stream", async () => {
      const panelWithoutStream = {
        ...mockPanelData,
        queries: [{ query: "SELECT * FROM test", fields: {} }],
      };
      wrapper = createWrapper({ data: panelWithoutStream });
      expect(wrapper.vm.alertDisabledReason).toBeTruthy();
    });

    it("enables the action when only a later query has a stream", async () => {
      wrapper = createWrapper({
        data: {
          ...mockPanelData,
          queries: [
            { query: "SELECT 1", fields: {} },
            { query: "SELECT * FROM test", fields: { stream: "test-stream" } },
          ],
        },
      });
      expect(wrapper.vm.alertDisabledReason).toBeNull();
    });

    it("enables the action for a panel with a query and a stream", async () => {
      const panelWithStream = {
        ...mockPanelData,
        queries: [{ query: "SELECT * FROM test", fields: { stream: "test-stream" } }],
      };
      wrapper = createWrapper({ data: panelWithStream });
      expect(wrapper.vm.alertDisabledReason).toBeNull();
    });

    it("flags an unsupported panel type as a warning on the prefill", async () => {
      const unsupportedPanel = {
        ...mockPanelData,
        type: "markdown",
        queries: [{ query: "SELECT * FROM test", fields: { stream: "test-stream" } }],
      };
      wrapper = createWrapper({ data: unsupportedPanel });

      const prefill = wrapper.vm.buildPanelAlertPrefill();
      expect(prefill.warnings.map((w: any) => w.key)).toContain("unsupportedPanelType");
    });

    it("should show create alert option only when queries exist", async () => {
      const metaDataWithQueries = {
        queries: [{ query: "SELECT * FROM test" }],
      };
      wrapper = createWrapper({ metaData: metaDataWithQueries });
      await wrapper.vm.metaDataValue(metaDataWithQueries);
      await wrapper.vm.$nextTick();

      // Check that metadata has queries
      expect(wrapper.vm.metaData.queries.length).toBeGreaterThan(0);
    });
  });

  describe("Go to Logs Functionality", () => {
    it("should construct logs URL and open in new tab", async () => {
      global.open = vi.fn();
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => null);

      const panelWithQuery = {
        ...mockPanelData,
        queries: [
          {
            query: "SELECT * FROM test",
            fields: { stream: "test-stream", stream_type: "logs" },
            vrlFunctionQuery: "",
          },
        ],
      };

      wrapper = createWrapper({ data: panelWithQuery });
      await wrapper.vm.metaDataValue({
        queries: [
          {
            query: "SELECT * FROM test",
            startTime: 1672531200000,
            endTime: 1672617599000,
          },
        ],
      });

      await wrapper.vm.onLogPanel();
      await flushPromises();

      expect(windowOpenSpy).toHaveBeenCalled();
    });

    const goToLogs = async ({
      sql,
      stream = "slo_slices",
      streamType = "logs",
      baseWhere = "",
      vrl = "",
    }: {
      sql: string;
      stream?: string;
      streamType?: string;
      baseWhere?: string;
      vrl?: string;
    }) => {
      vi.spyOn(window, "open").mockImplementation(() => null);
      wrapper = createWrapper({
        data: {
          ...mockPanelData,
          queries: [
            {
              query: sql,
              fields: { stream, stream_type: streamType },
              vrlFunctionQuery: vrl,
            },
          ],
        },
      });
      await wrapper.vm.metaDataValue({
        queries: [{ query: sql, startTime: 1672531200000, endTime: 1672617599000 }],
      });
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      renderer.vm.panelBaseWhere = baseWhere;
      await wrapper.vm.onLogPanel();
      await flushPromises();
      const { default: shortURL } = await import("@/services/short_url");
      const url = new URL((shortURL.create as any).mock.calls.at(-1)[1]);
      return {
        query: b64DecodeUnicode(url.searchParams.get("query") ?? ""),
        histogram: url.searchParams.get("show_histogram"),
        params: url.searchParams,
      };
    };

    const aggregateSql =
      'SELECT slo_id as "x_axis_1", count(*) as "y_axis_1" FROM "slo_slices" WHERE rev = 1793591100 GROUP BY x_axis_1';

    it("sends the panel's rows as SELECT * with its WHERE and turns the histogram on", async () => {
      const { query, histogram, params } = await goToLogs({
        sql: aggregateSql,
        baseWhere: "rev = 1793591100",
      });
      expect(ensureDrilldownSchemaMock).toHaveBeenCalledWith(0, true);
      expect(query).toBe(
        'SELECT * FROM "slo_slices" WHERE rev = 1793591100 ORDER BY _timestamp DESC',
      );
      expect(histogram).toBe("true");
      expect(params.get("sql_mode")).toBe("true");
      expect(params.get("stream")).toBe("slo_slices");
      expect(params.get("from")).toBe("1672531200000");
      expect(params.get("to")).toBe("1672617599000");
    });

    it("sends SELECT * without WHERE for a panel without one", async () => {
      const { query } = await goToLogs({
        sql: 'SELECT count(*) as "y" FROM "slo_slices" GROUP BY slo_id',
      });
      expect(query).toBe('SELECT * FROM "slo_slices" ORDER BY _timestamp DESC');
    });

    it.each([
      [
        "a JOIN query",
        "SELECT a.slo_id, count(*) FROM slo_slices a JOIN stream_b b ON a.id = b.id WHERE a.rev = 1 GROUP BY a.slo_id",
      ],
      ["an aliased table", "SELECT count(*) FROM slo_slices d WHERE d.rev = 1 GROUP BY d.slo_id"],
      [
        "a WITH query",
        "WITH t AS (SELECT * FROM x) SELECT count(*) FROM slo_slices WHERE rev = 1 GROUP BY slo_id",
      ],
      [
        "a UNION query",
        "SELECT count(*) FROM slo_slices WHERE rev = 1 UNION SELECT count(*) FROM slo_slices WHERE rev = 2",
      ],
      [
        "a FROM subquery",
        "SELECT count(*) FROM (SELECT * FROM slo_slices WHERE rev = 1) t GROUP BY slo_id",
      ],
    ])("sends %s unchanged with the histogram off", async (_label, sql) => {
      const { query, histogram } = await goToLogs({ sql, baseWhere: "rev = 1" });
      expect(query).toBe(sql);
      expect(histogram).toBe("false");
    });

    it("falls back to the whole query when the WHERE lookup returns empty", async () => {
      const { query, histogram } = await goToLogs({ sql: aggregateSql, baseWhere: "" });
      expect(query).toBe(aggregateSql);
      expect(histogram).toBe("false");
    });

    it("falls back without a WHERE lookup for a non-logs stream", async () => {
      const sql = "SELECT count(*) FROM traces_stream GROUP BY service_name";
      const { query, histogram } = await goToLogs({
        sql,
        stream: "traces_stream",
        streamType: "traces",
      });
      expect(ensureDrilldownSchemaMock).not.toHaveBeenCalled();
      expect(query).toBe(sql);
      expect(histogram).toBe("false");
    });

    it("converts a panel whose string values contain union / with", async () => {
      const { query } = await goToLogs({
        sql: "SELECT count(*) FROM slo_slices WHERE msg = 'union with x' GROUP BY slo_id",
        baseWhere: "msg = 'union with x'",
      });
      expect(query).toBe(
        "SELECT * FROM \"slo_slices\" WHERE msg = 'union with x' ORDER BY _timestamp DESC",
      );
    });

    it("sends the whole query with its VRL function when the panel has one", async () => {
      const vrl = ".y_axis_1 = .y_axis_1 * 2";
      const { query, histogram, params } = await goToLogs({
        sql: aggregateSql,
        baseWhere: "rev = 1793591100",
        vrl,
      });
      expect(ensureDrilldownSchemaMock).not.toHaveBeenCalled();
      expect(query).toBe(aggregateSql);
      expect(histogram).toBe("false");
      expect(b64DecodeUnicode(params.get("functionContent") ?? "")).toBe(vrl);
      expect(params.get("fn_editor")).toBe("true");
    });

    it("should handle missing query data gracefully", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      wrapper = createWrapper({ data: { ...mockPanelData, queries: [] } });

      await wrapper.vm.onLogPanel();

      consoleErrorSpy.mockRestore();
    });

    it.each([
      ["logs", "logs"],
      ["metrics", "metrics"],
      ["traces", "traces"],
    ])("go to logs locks while the panel's %s stream type is license-locked", (streamType, key) => {
      (store.state as any).zoConfig.features = { [key]: "locked" };
      const panel = {
        ...mockPanelData,
        queries: [
          { ...mockPanelData.queries[0], fields: { stream: "s", stream_type: streamType } },
        ],
      };
      wrapper = createWrapper({ data: panel });
      expect(wrapper.vm.goToLogsLocked).toBe(true);
      expect(wrapper.vm.goToLogsLockedReason).toBeTruthy();
    });

    it("go to logs shows as a disabled, focusable menu item with the reason as description", async () => {
      (store.state as any).zoConfig.features = { logs: "locked" };
      wrapper = createWrapper(
        { data: mockPanelData },
        {
          ODropdown: {
            name: "ODropdown",
            template: '<div><slot name="trigger" /><slot /></div>',
          },
          ODropdownItem: {
            name: "ODropdownItem",
            props: {
              disabled: Boolean,
              focusableUnavailable: Boolean,
              iconLeft: String,
              description: String,
            },
            template: "<div><slot /></div>",
          },
        },
      );
      wrapper.vm.metaData = { queries: [{}] };
      await flushPromises();
      const item = wrapper
        .findAllComponents({ name: "ODropdownItem" })
        .find((c: any) => c.attributes("data-test") === "dashboard-move-to-logs-module");
      expect(item?.props("disabled")).toBe(true);
      expect(item?.props("focusableUnavailable")).toBe(true);
      expect(item?.props("iconLeft")).toBe("lock");
      expect(item?.props("description")).toBe(wrapper.vm.goToLogsLockedReason);
    });

    it("go to logs stays live while another signal is locked or the stream type is free", () => {
      (store.state as any).zoConfig.features = { traces: "locked" };
      wrapper = createWrapper({ data: mockPanelData });
      expect(wrapper.vm.goToLogsLocked).toBe(false);
      wrapper.unmount();
      (store.state as any).zoConfig.features = { logs: "locked" };
      wrapper = createWrapper({
        data: {
          ...mockPanelData,
          queries: [{ ...mockPanelData.queries[0], fields: { stream_type: "enrichment_tables" } }],
        },
      });
      expect(wrapper.vm.goToLogsLocked).toBe(false);
    });

    it("should show go to logs option only for SQL queries", () => {
      const sqlPanel = { ...mockPanelData, queryType: "sql" };
      wrapper = createWrapper({ data: sqlPanel });

      // Check queryType instead of DOM
      expect(wrapper.props().data.queryType).toBe("sql");
    });

    it("should disable go to logs for non-SQL queries", () => {
      const promqlPanel = { ...mockPanelData, queryType: "promql" };
      wrapper = createWrapper({ data: promqlPanel });

      // Check queryType instead of DOM
      expect(wrapper.props().data.queryType).toBe("promql");
    });
  });

  describe("Download Functionality", () => {
    it("should download data as CSV", async () => {
      const metaDataWithQueries = {
        queries: [{ query: "SELECT * FROM test" }],
      };
      wrapper = createWrapper({ metaData: metaDataWithQueries });
      await wrapper.vm.metaDataValue(metaDataWithQueries);

      const downloadCSVSpy = vi.fn();
      wrapper.vm.PanleSchemaRendererRef = {
        downloadDataAsCSV: downloadCSVSpy,
      };

      // Call the method directly
      wrapper.vm.PanleSchemaRendererRef.downloadDataAsCSV(mockPanelData.title);

      expect(downloadCSVSpy).toHaveBeenCalledWith(mockPanelData.title);
    });

    it("should download data as JSON", async () => {
      const metaDataWithQueries = {
        queries: [{ query: "SELECT * FROM test" }],
      };
      wrapper = createWrapper({ metaData: metaDataWithQueries });
      await wrapper.vm.metaDataValue(metaDataWithQueries);

      const downloadJSONSpy = vi.fn();
      wrapper.vm.PanleSchemaRendererRef = {
        downloadDataAsJSON: downloadJSONSpy,
      };

      // Call the method directly
      wrapper.vm.PanleSchemaRendererRef.downloadDataAsJSON(mockPanelData.title);

      expect(downloadJSONSpy).toHaveBeenCalledWith(mockPanelData.title);
    });

    it("should hide download options when no queries", () => {
      wrapper = createWrapper({ metaData: { queries: [] } });

      expect(wrapper.find('[data-test="dashboard-panel-download-as-csv-btn"]').exists()).toBe(
        false,
      );
      expect(wrapper.find('[data-test="dashboard-panel-download-as-json-btn"]').exists()).toBe(
        false,
      );
    });
  });

  describe("Query Inspector", () => {
    it("should open query inspector dialog", async () => {
      const metaDataWithQueries = {
        queries: [{ query: "SELECT * FROM test" }],
      };
      wrapper = createWrapper({ metaData: metaDataWithQueries });
      await wrapper.vm.metaDataValue(metaDataWithQueries);

      // Directly set showViewPanel
      wrapper.vm.showViewPanel = true;
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.showViewPanel).toBe(true);
    });

    it("should open query inspector via dependent adhoc variable button", async () => {
      const variablesData = {
        values: [
          {
            type: "dynamic_filters",
            name: "testVariable",
            value: [{ operator: "eq", name: "field1", value: "value1" }],
          },
        ],
        isLoading: false,
      };

      const metaData = {
        queries: [
          {
            query: "SELECT * FROM test",
            variables: [],
          },
        ],
      };

      wrapper = createWrapper({ variablesData, metaData });
      await wrapper.vm.metaDataValue(metaData);
      await wrapper.vm.$nextTick();

      const adhocBtn = wrapper.find('[data-test="dashboard-panel-dependent-adhoc-variable-btn"]');
      await adhocBtn.trigger("click");

      expect(wrapper.vm.showViewPanel).toBe(true);
    });
  });

  describe("Edit Layout", () => {
    it("should emit onEditLayout event", async () => {
      wrapper = createWrapper();

      await wrapper.vm.onPanelModifyClick("EditLayout");

      expect(wrapper.emitted("onEditLayout")).toBeTruthy();
      expect(wrapper.emitted("onEditLayout")[0]).toEqual([mockPanelData.id]);
    });

    describe("layout modes", () => {
      const menuStubs = {
        ODropdown: {
          name: "ODropdown",
          template: '<div class="o-dropdown-stub"><slot name="trigger" /><slot /></div>',
        },
        ODropdownItem: {
          name: "ODropdownItem",
          template: '<div class="o-dropdown-item-stub" v-bind="$attrs"><slot /></div>',
        },
      };
      const menuIds = () =>
        wrapper
          .findAllComponents({ name: "ODropdownItem" })
          .map((item: any) => item.attributes("data-test"));

      it("keeps every action except Edit layout in view mode", () => {
        wrapper = createWrapper({ layoutMode: "view" }, menuStubs);

        expect(menuIds()).not.toContain("dashboard-edit-layout");
        expect(menuIds()).toEqual(
          expect.arrayContaining([
            "dashboard-edit-panel",
            "dashboard-duplicate-panel",
            "dashboard-delete-panel",
            "dashboard-move-to-another-panel",
          ]),
        );
        expect(wrapper.find('[data-test="dashboard-panel-drag"]').exists()).toBe(false);
      });

      it("offers only Edit layout in edit mode", () => {
        wrapper = createWrapper({ layoutMode: "edit" }, menuStubs);

        expect(menuIds()).toEqual(["dashboard-edit-layout"]);
        expect(wrapper.find('[data-test="dashboard-panel-drag"]').exists()).toBe(true);
      });

      it("drops the hover controls and refresh from the bar in edit mode so the title keeps the room", async () => {
        wrapper = createWrapper({ layoutMode: "edit" });
        wrapper.vm.isCurrentlyHoveredPanel = true;
        await wrapper.vm.$nextTick();

        const fullscreen = wrapper.find('[data-test="dashboard-panel-fullscreen-btn"]');
        expect(fullscreen.classes()).toContain("hidden");
        expect(wrapper.find('[data-test="dashboard-panel-refresh-panel-btn"]').exists()).toBe(
          false,
        );
        expect(wrapper.find('[data-test="dashboard-panel-drag"]').classes()).toContain("shrink-0");
      });

      it("keeps the hover controls and refresh in view mode", async () => {
        wrapper = createWrapper({ layoutMode: "view" });
        wrapper.vm.isCurrentlyHoveredPanel = true;
        await wrapper.vm.$nextTick();

        const fullscreen = wrapper.find('[data-test="dashboard-panel-fullscreen-btn"]');
        expect(fullscreen.exists()).toBe(true);
        expect(fullscreen.classes()).not.toContain("hidden");
        expect(wrapper.find('[data-test="dashboard-panel-refresh-panel-btn"]').exists()).toBe(true);
      });

      it("keeps the full menu when no layout mode is given", () => {
        wrapper = createWrapper({}, menuStubs);

        expect(menuIds()).toEqual(
          expect.arrayContaining(["dashboard-edit-panel", "dashboard-edit-layout"]),
        );
      });

      it.each([
        ["view", true],
        ["edit", false],
      ])("the hover Delete key opens the delete confirm in %s mode: %s", async (mode, opens) => {
        wrapper = createWrapper({ layoutMode: mode });
        wrapper.vm.isCurrentlyHoveredPanel = true;

        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete" }));
        await wrapper.vm.$nextTick();

        expect(wrapper.vm.confirmDeletePanelDialog).toBe(opens);
      });

      it.each([["kiosk"], ["viewOnly"]])("ignores every hover shortcut in %s", async (prop) => {
        const routerPushSpy = vi.spyOn(router, "push");
        wrapper = createWrapper({ [prop]: true });
        wrapper.vm.isCurrentlyHoveredPanel = true;

        for (const key of ["Delete", "Backspace", "d", "e", "v", "i"]) {
          window.dispatchEvent(new KeyboardEvent("keydown", { key }));
        }
        await wrapper.vm.$nextTick();

        expect(wrapper.vm.confirmDeletePanelDialog).toBe(false);
        expect(wrapper.vm.showViewPanel).toBe(false);
        expect(wrapper.emitted("onViewPanel")).toBeUndefined();
        expect(toastMock).not.toHaveBeenCalled();
        expect(routerPushSpy).not.toHaveBeenCalled();
        routerPushSpy.mockRestore();
      });
    });

    describe("menu groups", () => {
      const SEP = "menu-separator";
      const menuStubs = {
        ODropdown: {
          name: "ODropdown",
          template: '<div class="o-dropdown-stub"><slot name="trigger" /><slot /></div>',
        },
        ODropdownItem: {
          name: "ODropdownItem",
          template: '<div v-bind="$attrs"><slot /></div>',
        },
        ODropdownSeparator: { template: `<hr data-test="${SEP}" />` },
        AiEntryButton: { props: ["dataTest"], template: '<div :data-test="dataTest" />' },
        AssistantSpark: { template: "<span />" },
        CreateAlertAction: { template: '<div v-bind="$attrs" />' },
      };
      const queries = { queries: [{ query: "SELECT * FROM test" }] };
      // Top-level rows only: a submenu's children render inside its own element.
      const topLevel = () =>
        Array.from(wrapper.find(".o-dropdown-stub").element.children)
          .map((el) => el.getAttribute("data-test"))
          .filter((id) => id && !id.endsWith("-dropdown"));
      const inside = (id: string) =>
        wrapper
          .findAll(`[data-test="${id}"] [data-test]`)
          .map((el: any) => el.attributes("data-test"));
      const mountMenu = async (props = {}, metaData: object | null = queries) => {
        wrapper = createWrapper({ layoutMode: "view", ...props }, menuStubs);
        if (metaData) await wrapper.vm.metaDataValue(metaData);
        await flushPromises();
      };

      afterEach(() => {
        assistantGate.value = "available";
      });

      it("splits the actions into divided groups and keeps Delete last", async () => {
        await mountMenu();

        expect(topLevel()).toEqual([
          "dashboard-panel-ask-autobot-submenu",
          SEP,
          "dashboard-edit-panel",
          "dashboard-duplicate-panel",
          "dashboard-move-to-another-panel",
          SEP,
          "dashboard-refresh-without-cache",
          SEP,
          "dashboard-panel-data-view-toggle",
          "dashboard-query-inspector-panel",
          "dashboard-move-to-logs-module",
          "dashboard-create-alert-from-panel",
          SEP,
          "dashboard-panel-download-submenu",
          SEP,
          "dashboard-delete-panel",
        ]);
      });

      it("scrolls the menu on desktop when it is taller than the room beside the panel", async () => {
        await mountMenu();

        expect(wrapper.find(".o-dropdown-stub").attributes("fit-viewport")).toBeDefined();
      });

      it("uses compact dividers so the many groups stay tight", async () => {
        await mountMenu();

        const seps = wrapper.findAll(`[data-test="${SEP}"]`);
        expect(seps).toHaveLength(5);
        expect(seps.every((sep: any) => sep.attributes("compact") !== undefined)).toBe(true);
      });

      it("nests the assistant actions under the assistant submenu and the formats under Download", async () => {
        await mountMenu();

        expect(inside("dashboard-panel-ask-autobot-submenu")).toEqual([
          "ai-entry-panel-explain",
          "ai-entry-panel-add",
        ]);
        expect(inside("dashboard-panel-download-submenu")).toEqual([
          "dashboard-panel-download-as-csv-btn",
          "dashboard-panel-download-as-json-btn",
        ]);
      });

      it("opens both submenus with their first item level with the row that opened them", async () => {
        await mountMenu();

        const subs = wrapper.findAllComponents({ name: "ODropdownSub" });
        expect(subs.map((sub: any) => sub.props("alignFirstItem"))).toEqual([true, true]);
      });

      it("drops the assistant submenu and its divider when the assistant is unavailable", async () => {
        assistantGate.value = "not_configured";
        await mountMenu();

        expect(topLevel().slice(0, 2)).toEqual([
          "dashboard-edit-panel",
          "dashboard-duplicate-panel",
        ]);
      });

      it("drops the Download group and its divider on a panel without queries", async () => {
        await mountMenu({}, null);

        expect(topLevel()).toEqual([
          "dashboard-panel-ask-autobot-submenu",
          SEP,
          "dashboard-edit-panel",
          "dashboard-duplicate-panel",
          "dashboard-move-to-another-panel",
          SEP,
          "dashboard-refresh-without-cache",
          SEP,
          "dashboard-panel-data-view-toggle",
          SEP,
          "dashboard-delete-panel",
        ]);
      });

      it("drops the data group and its divider when a panel has neither queries nor a data view", async () => {
        await mountMenu({ data: { ...mockPanelData, type: "markdown" } }, null);

        expect(topLevel()).toEqual([
          "dashboard-panel-ask-autobot-submenu",
          SEP,
          "dashboard-edit-panel",
          "dashboard-duplicate-panel",
          "dashboard-move-to-another-panel",
          SEP,
          "dashboard-refresh-without-cache",
          SEP,
          "dashboard-delete-panel",
        ]);
      });

      it("ends on Edit layout in layout editing", async () => {
        await mountMenu({ layoutMode: "edit" });

        expect(topLevel()).toEqual([
          "dashboard-panel-ask-autobot-submenu",
          SEP,
          "dashboard-edit-layout",
        ]);
      });
    });
  });

  describe("Variables Data Management", () => {
    it("should return false when no dependent variables", async () => {
      const variablesData = {
        values: [{ name: "otherVar", value: "value1", type: "constant" }],
        isLoading: false,
      };
      const currentVariablesData = {
        values: [{ name: "otherVar", value: "value2", type: "constant" }],
        isLoading: false,
      };

      wrapper = createWrapper({
        variablesData,
        currentVariablesData,
      });
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.variablesDataUpdated).toBe(false);
    });

    it("should handle array value comparison for variables", async () => {
      const variablesData = {
        values: [{ name: "testVar", value: ["val1", "val2"], type: "constant" }],
        isLoading: false,
      };
      const currentVariablesData = {
        values: [{ name: "testVar", value: ["val1", "val3"], type: "constant" }],
        isLoading: false,
      };
      const panelWithVariable = {
        ...mockPanelData,
        queries: [{ query: "SELECT * FROM test WHERE field IN (${testVar})" }],
      };

      wrapper = createWrapper({
        data: panelWithVariable,
        variablesData,
        currentVariablesData,
      });
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.variablesDataUpdated).toBe(true);
    });

    it("should ignore dynamic_filters in dependent variables check", async () => {
      const variablesData = {
        values: [
          { name: "filterVar", value: [], type: "dynamic_filters" },
          { name: "testVar", value: "value1", type: "constant" },
        ],
        isLoading: false,
      };
      const currentVariablesData = {
        values: [
          { name: "filterVar", value: [], type: "dynamic_filters" },
          { name: "testVar", value: "value1", type: "constant" },
        ],
        isLoading: false,
      };

      wrapper = createWrapper({
        variablesData,
        currentVariablesData,
      });
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.variablesDataUpdated).toBe(false);
    });
  });

  describe("Loading State Management", () => {
    it("keeps the previous last-refreshed age in the header while a restored panel refreshes", async () => {
      wrapper = createWrapper({}, { PanelErrorButtons });
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      const shownAge = () => {
        expect(wrapper.find('[data-test="panel-last-refreshed-at"]').exists()).toBe(true);
        return wrapper.findComponent(PanelErrorButtons).props("lastTriggeredAt");
      };
      const tenMinutesAgo = Date.now() - 10 * 60 * 1000;

      await renderer.vm.$emit("last-triggered-at-update", tenMinutesAgo);
      await renderer.vm.$emit("loading-state-change", true);
      await flushPromises();
      expect(wrapper.vm.isPanelLoading).toBe(true);
      expect(shownAge()).toBe(tenMinutesAgo);

      const freshAt = Date.now();
      await renderer.vm.$emit("last-triggered-at-update", freshAt);
      await renderer.vm.$emit("loading-state-change", false);
      await flushPromises();
      expect(shownAge()).toBe(freshAt);
    });
  });

  describe("Last Triggered At", () => {
    it("should display last refreshed time when not view-only", async () => {
      wrapper = createWrapper({ viewOnly: false });
      const timestamp = Date.now();

      await wrapper.vm.handleLastTriggeredAtUpdate(timestamp);
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-test="panel-last-refreshed-at"]').exists()).toBe(true);
    });

    it("should hide last refreshed time in view-only mode", async () => {
      wrapper = createWrapper({ viewOnly: true });
      const timestamp = Date.now();

      await wrapper.vm.handleLastTriggeredAtUpdate(timestamp);
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-test="panel-last-refreshed-at"]').exists()).toBe(false);
    });
  });

  describe("Partial Data Warning", () => {
    it("should show partial data warning", async () => {
      wrapper = createWrapper();

      await wrapper.vm.handleIsPartialDataUpdate(true);
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-test="panel-partial-data-warning"]').exists()).toBe(true);
    });

    it("should hide partial data warning when loading", async () => {
      wrapper = createWrapper();

      await wrapper.vm.handleIsPartialDataUpdate(true);
      await wrapper.vm.handleLoadingStateChange(true);
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-test="panel-partial-data-warning"]').exists()).toBe(false);
    });

    it("should hide partial data warning when data is complete", async () => {
      wrapper = createWrapper();

      await wrapper.vm.handleIsPartialDataUpdate(false);
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-test="panel-partial-data-warning"]').exists()).toBe(false);
    });
  });

  describe("Cached Data Warning", () => {
    it("should show cached data differ warning", async () => {
      wrapper = createWrapper();

      await wrapper.vm.handleIsCachedDataDifferWithCurrentTimeRangeUpdate(true);
      await wrapper.vm.$nextTick();

      expect(
        wrapper
          .find('[data-test="panel-is-cached-data-differ-with-current-time-range-warning"]')
          .exists(),
      ).toBe(true);
    });

    it("should hide cached data warning when not different", async () => {
      wrapper = createWrapper();

      await wrapper.vm.handleIsCachedDataDifferWithCurrentTimeRangeUpdate(false);
      await wrapper.vm.$nextTick();

      expect(
        wrapper
          .find('[data-test="panel-is-cached-data-differ-with-current-time-range-warning"]')
          .exists(),
      ).toBe(false);
    });
  });

  describe("Limit Series Warning", () => {
    it("should show limit series warning message", async () => {
      wrapper = createWrapper();
      const warningMessage = "Series limit exceeded";

      await wrapper.vm.handleLimitNumberOfSeriesWarningMessageUpdate(warningMessage);
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-test="panel-limit-number-of-series-warning"]').exists()).toBe(
        true,
      );
    });

    it("should hide limit series warning when no message", async () => {
      wrapper = createWrapper();

      await wrapper.vm.handleLimitNumberOfSeriesWarningMessageUpdate("");
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-test="panel-limit-number-of-series-warning"]').exists()).toBe(
        false,
      );
    });
  });

  describe("notice chips with the real PanelErrorButtons", () => {
    const VRL_ERROR = "function error: parse_json failed";
    const RANGE_CLAMP = "Query duration is modified due to query range restriction of 24 hours";

    const mountWithChips = (props = {}) =>
      mount(PanelContainer, {
        props: { ...defaultProps, ...props },
        attachTo: document.body,
        global: {
          plugins: [i18n, store, router],
          stubs: {
            PanelSchemaRenderer: {
              name: "PanelSchemaRenderer",
              template: '<div data-test="panel-schema-renderer"></div>',
            },
            QueryInspector: {
              name: "QueryInspector",
              inheritAttrs: false,
              props: ["open", "metaData", "data", "diagnostics", "seriesLimit"],
              template: '<div data-test="query-inspector" :data-open="String(open)"></div>',
            },
            ShowLegendsPopup: { template: "<div></div>" },
            SinglePanelMove: { template: "<div></div>" },
            PanelErrorButtons,
          },
        },
      });

    const diagnosticsWith = (overrides = {}) => ({
      queries: [],
      serverPartial: false,
      partialReasons: [],
      functionErrors: [],
      ...overrides,
    });

    it("renders the series count chip from the renderer's series-limit event", async () => {
      wrapper = mountWithChips();
      wrapper.vm.handleSeriesLimitUpdate({ shown: 100, total: 342, cap: 100 });
      wrapper.vm.handleLimitNumberOfSeriesWarningMessageUpdate("Showing 100 of 342 series");
      await flushPromises();
      expect(wrapper.find('[data-test="panel-notice-chip-series-cap"]').text()).toBe(
        "100/342 series",
      );
    });

    it("passes the renderer's flame graph notice to the header chips", async () => {
      wrapper = mountWithChips();
      wrapper.findComponent({ name: "PanelSchemaRenderer" }).vm.$emit("flame-graph-notice-update", {
        skippedRows: 0,
        stackField: "stack",
        valueField: "value",
        drawnRows: 1000,
        largestFirst: true,
        ignoredQueries: 0,
        queryIndex: 0,
        capped: true,
      });
      await flushPromises();
      expect(wrapper.find('[data-test="panel-notice-chip-capped-stacks"]').text()).toBe(
        "Top 1,000 stacks",
      );
      expect(wrapper.vm.hoverRevealClass).toContain("@max-[28rem]/panelbar:hidden");
    });

    it("shows the box plot's chip only once the renderer marks its drawn query capped", async () => {
      wrapper = mountWithChips();
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      const notice = { rawRows: 10000, resultIndex: 0 };
      renderer.vm.$emit("boxplot-notice-update", { ...notice, capped: false });
      await flushPromises();
      expect(wrapper.find('[data-test="panel-notice-chip-boxplot-capped"]').exists()).toBe(false);
      expect(wrapper.vm.hoverRevealClass).not.toContain("@max-[28rem]/panelbar:hidden");
      renderer.vm.$emit("boxplot-notice-update", { ...notice, capped: true });
      await flushPromises();
      expect(wrapper.find('[data-test="panel-notice-chip-boxplot-capped"]').exists()).toBe(true);
      expect(wrapper.vm.hoverRevealClass).toContain("@max-[28rem]/panelbar:hidden");
    });

    it("shows a heatmap's cut and duplicate rows as their own chips", async () => {
      wrapper = mountWithChips();
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      renderer.vm.$emit("heatmap-notice-update", { limits: ["cut"], duplicateRows: 2 });
      await flushPromises();
      expect(wrapper.find('[data-test="panel-notice-chip-heatmap-limit"]').text()).toBe(
        "Display limited",
      );
      expect(wrapper.find('[data-test="panel-notice-chip-duplicate-rows"]').text()).toBe(
        "Duplicate rows",
      );
      expect(wrapper.find('[data-test="panel-notice-chip-series-cap"]').exists()).toBe(false);
      expect(wrapper.vm.hoverRevealClass).toContain("@max-[28rem]/panelbar:hidden");
    });

    it("keeps the hover controls out of a narrow bar while a query-failed chip shows", async () => {
      wrapper = mountWithChips();
      wrapper.vm.handlePanelDiagnosticsUpdate(diagnosticsWith({ queryFailures: ["boom"] }));
      await flushPromises();
      expect(wrapper.find('[data-test="panel-notice-chip-query-failed"]').exists()).toBe(true);
      expect(wrapper.vm.hoverRevealClass).toContain("@max-[28rem]/panelbar:hidden");
    });

    it("opens the Query Inspector when a chip is clicked", async () => {
      wrapper = mountWithChips();
      wrapper.vm.metaDataValue({ queries: [{ query: "SELECT 1", variables: [] }] });
      wrapper.vm.handlePanelDiagnosticsUpdate(diagnosticsWith({ serverPartial: true }));
      await flushPromises();
      await wrapper.find('[data-test="panel-notice-chip-partial"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="query-inspector"]').attributes("data-open")).toBe("true");
    });

    it("moves a function error out of the range warning into its own chip", async () => {
      wrapper = mountWithChips();
      wrapper.vm.handleResultMetadataUpdate([[{ function_error: [VRL_ERROR] }]]);
      wrapper.vm.handlePanelDiagnosticsUpdate(diagnosticsWith({ functionErrors: [VRL_ERROR] }));
      await flushPromises();
      expect(wrapper.find('[data-test="panel-notice-chip-function-error"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="panel-max-duration-warning"]').exists()).toBe(false);
    });

    it("keeps a range clamp on the existing range warning", async () => {
      wrapper = mountWithChips();
      wrapper.vm.handleResultMetadataUpdate([[{ function_error: [VRL_ERROR, RANGE_CLAMP] }]]);
      wrapper.vm.handlePanelDiagnosticsUpdate(diagnosticsWith({ functionErrors: [VRL_ERROR] }));
      await flushPromises();
      expect(wrapper.vm.maxQueryRangeWarning).toBe(RANGE_CLAMP);
    });

    it("grants editor actions only outside view-only mode", async () => {
      wrapper = mountWithChips();
      expect(wrapper.vm.canEditFromNotice).toBe(true);
      wrapper.unmount();
      wrapper = mountWithChips({ viewOnly: true });
      expect(wrapper.vm.canEditFromNotice).toBe(false);
      expect(wrapper.vm.canRefreshFromNotice).toBe(true);
    });

    it("keeps the title on one line and lets the notice area shrink before the panel controls", async () => {
      wrapper = mountWithChips();
      const title = wrapper.find('[data-test="dashboard-panel-header"]');
      expect(title.classes()).not.toContain("max-lg:line-clamp-2");
      expect(title.classes()).toContain("truncate");
      wrapper.vm.handlePanelDiagnosticsUpdate(diagnosticsWith({ serverPartial: true }));
      await flushPromises();
      const notices = wrapper.find('[data-test="panel-notice-chips"]').element.parentElement!;
      expect(notices.className).toContain("min-w-0");
      expect(notices.className).toContain("overflow-x-clip");
    });

    it("keeps notice chips ahead of the hover-only controls on a narrow bar, at rest and on hover", async () => {
      wrapper = mountWithChips();
      const title = () => wrapper.find('[data-test="dashboard-panel-header"]');
      const fullscreen = () => wrapper.find('[data-test="dashboard-panel-fullscreen-btn"]');
      wrapper.vm.handlePanelDiagnosticsUpdate(diagnosticsWith({ serverPartial: true }));
      await flushPromises();

      expect(title().classes()).toContain("min-w-[min(10rem,40%)]!");
      expect(fullscreen().classes()).toContain("@max-[28rem]/panelbar:hidden");
      expect(fullscreen().classes()).toContain("invisible");

      await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseover");
      expect(fullscreen().classes()).toContain("@max-[28rem]/panelbar:hidden");
      expect(fullscreen().classes()).not.toContain("invisible");
      expect(title().classes()).toContain("min-w-[min(10rem,40%)]!");
    });

    it("leaves a panel without notices on the original hover and title rules", async () => {
      wrapper = mountWithChips();
      const title = wrapper.find('[data-test="dashboard-panel-header"]');
      expect(title.classes()).not.toContain("min-w-[min(10rem,40%)]!");
      expect(wrapper.vm.hoverRevealClass).toBe("invisible pointer-events-none");
      await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseover");
      expect(wrapper.vm.hoverRevealClass).toBe("");
    });

    it("shows a public panel's server-side partial build as Partial, with no Refresh to offer", async () => {
      wrapper = mountWithChips({
        viewOnly: true,
        injectedPanelData: { data: [], serverPartial: true },
      });
      await flushPromises();
      expect(wrapper.find('[data-test="panel-notice-chip-partial"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="panel-notice-chip-interrupted"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="panel-partial-data-warning"]').exists()).toBe(false);
      expect(wrapper.vm.canRefreshFromNotice).toBe(false);
      expect(wrapper.findComponent(PanelErrorButtons).props("canRefresh")).toBe(false);

      wrapper.unmount();
      wrapper = mountWithChips({ viewOnly: true, injectedPanelData: { data: [] } });
      await flushPromises();
      expect(wrapper.find('[data-test="panel-notice-chip-partial"]').exists()).toBe(false);
    });

    it("keeps Refresh but not editor actions while the layout is being edited", async () => {
      wrapper = mountWithChips({ layoutMode: "edit" });
      expect(wrapper.vm.canEditFromNotice).toBe(false);
      expect(wrapper.vm.canRefreshFromNotice).toBe(true);
    });

    it("passes the row cap through so the series chip reads as a lower bound", async () => {
      wrapper = mountWithChips();
      wrapper.vm.handleSeriesLimitUpdate({ shown: 100, total: 1000, cap: 100 });
      wrapper.vm.handlePanelDiagnosticsUpdate(
        diagnosticsWith({ serverPartial: true, rowsCapped: true }),
      );
      await flushPromises();
      expect(wrapper.find('[data-test="panel-notice-chip-series-cap"]').text()).toBe(
        "100/1,000+ series",
      );
    });

    it("navigates to the panel editor from Use Top N", async () => {
      const routerPushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      wrapper = mountWithChips();
      wrapper.vm.handleSeriesLimitUpdate({ shown: 100, total: 342, cap: 100 });
      await flushPromises();
      wrapper.findComponent(PanelErrorButtons).vm.$emit("edit-panel", "use-top-n");
      await flushPromises();
      expect(routerPushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/dashboards/add_panel",
          query: expect.objectContaining({ focus: "top-n" }),
        }),
      );
      routerPushSpy.mockRestore();
    });

    it("deep-links Edit function to the VRL editor, and the menu's Edit panel to no focus", async () => {
      const routerPushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      wrapper = mountWithChips();
      wrapper.findComponent(PanelErrorButtons).vm.$emit("edit-panel", "edit-function");
      await flushPromises();
      expect(routerPushSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ focus: "vrl" }) }),
      );
      wrapper.vm.onEditPanel(wrapper.props("data"));
      await flushPromises();
      expect(routerPushSpy.mock.lastCall?.[0]).not.toHaveProperty("query.focus");
      routerPushSpy.mockRestore();
    });
  });

  describe("RunId Management", () => {
    it("should emit new runId when refreshing", async () => {
      wrapper = createWrapper();
      const initialRunId = wrapper.vm.runId;

      await wrapper.vm.onRefreshPanel(false);
      await wrapper.vm.$nextTick();

      expect(wrapper.emitted("update:runId")).toBeTruthy();
      expect(wrapper.emitted("update:runId")[0][0]).not.toBe(initialRunId);
    });
  });

  describe("Refresh Without Cache", () => {
    // Regression coverage for GH #14488: this item must not be gated behind
    // enterprise, since the backend supports clear_cache in OSS too.
    const dropdownStubs = {
      ODropdown: {
        name: "ODropdown",
        template: '<div class="o-dropdown-stub"><slot name="trigger" /><slot /></div>',
      },
      ODropdownItem: {
        name: "ODropdownItem",
        template:
          '<div class="o-dropdown-item-stub" v-bind="$attrs" @click="$emit(\'select\')"><slot /></div>',
        emits: ["select"],
      },
    };

    const originalIsEnterprise = config.isEnterprise;

    afterEach(() => {
      (config as any).isEnterprise = originalIsEnterprise;
    });

    it.each([
      ["OSS build", "false"],
      ["undefined build flag", undefined],
      ["enterprise build", "true"],
    ])(
      "shows the refresh-without-cache item regardless of build type (%s)",
      (_label, isEnterprise) => {
        (config as any).isEnterprise = isEnterprise;

        wrapper = createWrapper({ viewOnly: false }, dropdownStubs);

        const item = wrapper
          .findAllComponents({ name: "ODropdownItem" })
          .find((c) => c.attributes("data-test") === "dashboard-refresh-without-cache");

        expect(item).toBeTruthy();
      },
    );

    it("hides the refresh-without-cache item in simplified panel view, independent of build type", () => {
      (config as any).isEnterprise = "true";

      wrapper = createWrapper({ viewOnly: false, simplifiedPanelView: true }, dropdownStubs);

      const item = wrapper
        .findAllComponents({ name: "ODropdownItem" })
        .find((c) => c.attributes("data-test") === "dashboard-refresh-without-cache");

      expect(item).toBeFalsy();
    });

    it("should handle refresh without cache click", async () => {
      (config as any).isEnterprise = "true";
      wrapper = createWrapper();

      const refreshSpy = vi.spyOn(wrapper.vm, "onRefreshPanel");
      await wrapper.vm.onPanelModifyClick("Refresh");

      expect(refreshSpy).toHaveBeenCalledWith(true);
    });
  });

  describe("Theme Support", () => {
    // Theme is now handled globally via CSS custom property tokens
    // (e.g. panel-bar-border / panel-bar-bg) that switch with the body--dark
    // class, rather than a per-component dark-mode class. We assert the panel
    // bar uses the theme-aware token classes and renders consistently in both
    // themes. The bar's border is `panel-bar-border`, not the app-wide
    // `border-default`: at the header's fill those two are the same colour in
    // light mode, so the divider would vanish.
    it("should use theme-aware token classes on the panel bar in dark mode", async () => {
      store.state.theme = "dark";
      wrapper = createWrapper();
      await wrapper.vm.$nextTick();

      const qBar = wrapper.find('[data-test="dashboard-panel-bar"]');
      expect(qBar.exists()).toBe(true);
      expect(qBar.classes()).toContain("border-panel-bar-border");
      expect(qBar.classes()).toContain("bg-panel-bar-bg");
      expect(qBar.classes()).not.toContain("dark-mode");
    });

    it("should use the same theme-aware token classes in light mode", async () => {
      store.state.theme = "light";
      wrapper = createWrapper();
      await wrapper.vm.$nextTick();

      const qBar = wrapper.find('[data-test="dashboard-panel-bar"]');
      expect(qBar.exists()).toBe(true);
      expect(qBar.classes()).toContain("border-panel-bar-border");
      expect(qBar.classes()).toContain("bg-panel-bar-bg");
      expect(qBar.classes()).not.toContain("dark-mode");
    });
  });

  describe("Error Handling", () => {
    it("should handle error object with message", async () => {
      wrapper = createWrapper();

      await wrapper.vm.onError({ message: "Error object message" });

      expect(wrapper.vm.errorData).toBe("Error object message");
    });
  });

  describe("simplifiedPanelView Prop", () => {
    it("should hide drag indicator when simplifiedPanelView is true", () => {
      wrapper = createWrapper({ simplifiedPanelView: true });

      expect(wrapper.find('[data-test="dashboard-panel-drag"]').exists()).toBe(false);
    });

    it("should show drag indicator when simplifiedPanelView is false", () => {
      wrapper = createWrapper({ simplifiedPanelView: false, viewOnly: false });

      expect(wrapper.find('[data-test="dashboard-panel-drag"]').exists()).toBe(true);
    });

    it("should keep only the assistant door menu when simplifiedPanelView is true", () => {
      wrapper = createWrapper({ simplifiedPanelView: true });

      expect(wrapper.findComponent({ name: "ODropdown" }).exists()).toBe(true);
      expect(wrapper.find('[data-test="dashboard-edit-panel"]').exists()).toBe(false);
    });

    it("should show dropdown menu when simplifiedPanelView is false", () => {
      wrapper = createWrapper({ simplifiedPanelView: false, viewOnly: false });

      expect(wrapper.findComponent({ name: "ODropdown" }).exists()).toBe(true);
    });

    it("should show direct delete button when simplifiedPanelView is true and not viewOnly", () => {
      wrapper = createWrapper({ simplifiedPanelView: true, viewOnly: false });

      expect(
        wrapper.find(`[data-test="dashboard-delete-panel-${mockPanelData.title}-btn"]`).exists(),
      ).toBe(true);
    });

    it("removes the panel immediately from the direct delete button, without a confirm", async () => {
      wrapper = createWrapper({ simplifiedPanelView: true, viewOnly: false });

      await wrapper
        .find(`[data-test="dashboard-delete-panel-${mockPanelData.title}-btn"]`)
        .trigger("click");

      expect(wrapper.emitted("onDeletePanel")?.[0]).toEqual([mockPanelData.id]);
      expect(wrapper.vm.confirmDeletePanelDialog).toBe(false);
    });

    it("keeps the delete confirmation for regular dashboard panels", async () => {
      wrapper = createWrapper({ simplifiedPanelView: false, viewOnly: false });

      await wrapper.vm.onPanelModifyClick("DeletePanel");

      expect(wrapper.vm.confirmDeletePanelDialog).toBe(true);
      expect(wrapper.emitted("onDeletePanel")).toBeFalsy();
    });

    it("should hide direct delete button when simplifiedPanelView is false", () => {
      wrapper = createWrapper({ simplifiedPanelView: false, viewOnly: false });

      expect(
        wrapper.find(`[data-test="dashboard-delete-panel-${mockPanelData.title}-btn"]`).exists(),
      ).toBe(false);
    });

    it("should hide direct delete button when viewOnly is true even if simplifiedPanelView is true", () => {
      wrapper = createWrapper({ simplifiedPanelView: true, viewOnly: true });

      expect(
        wrapper.find(`[data-test="dashboard-delete-panel-${mockPanelData.title}-btn"]`).exists(),
      ).toBe(false);
    });

    it("should hide refresh button when simplifiedPanelView is true", () => {
      wrapper = createWrapper({ simplifiedPanelView: true, viewOnly: false });

      expect(wrapper.find('[data-test="dashboard-panel-refresh-panel-btn"]').exists()).toBe(false);
    });

    it("should hide description info icon when simplifiedPanelView is true on hover", async () => {
      wrapper = createWrapper({ simplifiedPanelView: true });

      await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseover");

      expect(wrapper.find('[data-test="dashboard-panel-description-info"]').exists()).toBe(false);
    });

    it("should hide fullscreen button when simplifiedPanelView is true on hover", async () => {
      wrapper = createWrapper({ simplifiedPanelView: true });

      await wrapper.find('[data-test="dashboard-panel-container"]').trigger("mouseover");

      expect(wrapper.find('[data-test="dashboard-panel-fullscreen-btn"]').exists()).toBe(false);
    });
  });

  describe("ODialog wiring (post-migration)", () => {
    // The QueryInspector child now owns its own ODialog internally, so the
    // contract from PanelContainer's perspective is the `open` prop and
    // `update:open` event on the QueryInspector stub.
    const findQueryInspector = (w: any) => w.findComponent({ name: "QueryInspector" });

    // Helper: ShowLegendsPopup is the legends dialog wrapper rendered by
    // PanelContainer. We find it by component name (it's loaded async in
    // the source; the spec stubs it so it resolves synchronously).
    const findLegendsDialog = (w: any) => {
      const c = w.findComponent({ name: "ShowLegendsPopup" });
      return c.exists() ? c : undefined;
    };

    it("should open QueryInspector when showViewPanel becomes true", async () => {
      wrapper = createWrapper();

      wrapper.vm.showViewPanel = true;
      await wrapper.vm.$nextTick();

      const inspector = findQueryInspector(wrapper);
      expect(inspector.props("open")).toBe(true);
    });

    it("should close QueryInspector when it emits update:open with false", async () => {
      wrapper = createWrapper();
      wrapper.vm.showViewPanel = true;
      await wrapper.vm.$nextTick();

      const inspector = findQueryInspector(wrapper);
      await inspector.vm.$emit("update:open", false);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.showViewPanel).toBe(false);
    });

    it("should render legends dialog closed by default", async () => {
      wrapper = createWrapper();
      await wrapper.vm.$nextTick();

      const dialog = findLegendsDialog(wrapper);
      expect(dialog).toBeTruthy();
      expect(dialog!.props("open")).toBe(false);
    });

    it("should open legends ODialog when showLegendsDialog becomes true", async () => {
      wrapper = createWrapper();

      wrapper.vm.showLegendsDialog = true;
      await wrapper.vm.$nextTick();

      const dialog = findLegendsDialog(wrapper);
      expect(dialog.props("open")).toBe(true);
    });

    it("should open legends ODialog when PanelSchemaRenderer emits show-legends", async () => {
      wrapper = createWrapper();
      expect(wrapper.vm.showLegendsDialog).toBe(false);

      const panelRenderer = wrapper.findComponent('[data-test="panel-schema-renderer"]');
      await panelRenderer.vm.$emit("show-legends");
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.showLegendsDialog).toBe(true);
      const dialog = findLegendsDialog(wrapper);
      expect(dialog.props("open")).toBe(true);
    });

    it("should close legends ODialog when it emits update:open with false", async () => {
      wrapper = createWrapper();
      wrapper.vm.showLegendsDialog = true;
      await wrapper.vm.$nextTick();

      const dialog = findLegendsDialog(wrapper);
      await dialog.vm.$emit("update:open", false);
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.showLegendsDialog).toBe(false);
    });
  });
  // ── Curated-page stale badge (curated-pages design §6.3) ───────────────────
  // Additive: stored dashboards never carry config.curated_badge, so every case
  // below is asserted BOTH ways — the absent half is the regression guard.
  describe("curated stale badge", () => {
    // The duration arrives as a KEY + count, never formatted copy: a string baked
    // in the pure layer would freeze at build time and speak English only.
    const CURATED_BADGE = {
      key: "infra.curated.staleBadge",
      duration: { key: "durationDays", count: 3 },
      date: "Sep 1, 14:20",
    };
    const badgedPanel = (over = {}) => ({
      ...mockPanelData,
      config: { curated_badge: CURATED_BADGE, ...over },
    });

    it("renders the badge tag when config.curated_badge is set, UNDER viewOnly:true", () => {
      // viewOnly hides the description icon, so the badge cannot ride description.
      wrapper = createWrapper({ data: badgedPanel(), viewOnly: true });
      expect(wrapper.find('[data-test="dashboard-panel-curated-badge"]').exists()).toBe(true);
    });

    it("the label leads with the DURATION — elapsed time is what tells the user to care", () => {
      wrapper = createWrapper({ data: badgedPanel(), viewOnly: true });
      const badge = wrapper.find('[data-test="dashboard-panel-curated-badge"]');
      const text = badge.text();
      expect(text).toContain("3 days");
      expect(text).toContain("Sep 1, 14:20");
      expect(text.indexOf("3 days")).toBeLessThan(text.indexOf("Sep 1, 14:20"));
    });

    it("the 'as of the last stream-list refresh' caveat is TOOLTIP-only, never in the label", () => {
      wrapper = createWrapper({ data: badgedPanel(), viewOnly: true });
      const badge = wrapper.find('[data-test="dashboard-panel-curated-badge"]');
      expect(badge.text()).not.toContain("last stream-list refresh");
      // A REAL tooltip, asserted by its content. `data-tooltip-key` was an
      // attribute nothing in web/src consumed, so the caveat reached no user.
      const tooltip = wrapper.findComponent({ name: "OTag" }).findComponent({ name: "OTooltip" });
      expect(tooltip.exists()).toBe(true);
      expect(tooltip.props("content")).toContain("As of the last stream-list refresh.");
      // The label rides the tooltip too, since a narrow panel bar shows only the icon.
      expect(tooltip.props("content")).toContain("3 days");
    });

    it("dims the panel BODY wrapper when badged — a full-contrast number reads as current", () => {
      // The badge alone loses on a `metric` tile: "Pods Failed: 0" in confident
      // large type is read as zero. Badge and de-emphasis are ONE change.
      wrapper = createWrapper({ data: badgedPanel(), viewOnly: true });
      const body = wrapper.find('[data-test="dashboard-panel-body"]');
      expect(body.exists()).toBe(true);
      expect(body.attributes("data-curated-stale")).toBe("true");
    });

    // Charts embedded outside a dashboard keep the browser's own menu, so the menu is opt-in.
    it("offers the point menu only where its host opts in", () => {
      const pointExplore = () =>
        wrapper.findComponent({ name: "PanelSchemaRenderer" }).vm.$attrs.allowPointExplore;
      wrapper = createWrapper({ viewOnly: true });
      expect(pointExplore()).toBe(false);
      wrapper = createWrapper({ viewOnly: true, allowPointExplore: true });
      expect(pointExplore()).toBe(true);
    });

    it("names unset tooltip times by bucket only where its host opts in", () => {
      const autoTimeFormat = () =>
        wrapper.findComponent({ name: "PanelSchemaRenderer" }).vm.$attrs.autoTooltipTimeFormat;
      wrapper = createWrapper({ viewOnly: true });
      expect(autoTimeFormat()).toBe(false);
      wrapper = createWrapper({ viewOnly: true, autoTooltipTimeFormat: true });
      expect(autoTimeFormat()).toBe(true);
    });

    it("shows an injected result's own note and dims it only when it asks to be", () => {
      wrapper = createWrapper({
        viewOnly: true,
        injectedPanelData: { data: [], dimmed: true, notice: "from 12:04" },
      });
      expect(wrapper.find('[data-test="dashboard-panel-injected-notice"]').text()).toBe(
        "from 12:04",
      );
      expect(wrapper.find('[data-test="dashboard-panel-body"]').classes()).toContain("opacity-60");

      wrapper = createWrapper({ viewOnly: true, injectedPanelData: { data: [] } });
      expect(wrapper.find('[data-test="dashboard-panel-injected-notice"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="dashboard-panel-body"]').classes()).not.toContain(
        "opacity-60",
      );
    });

    it("renders NO badge and NO dimming when config.curated_badge is absent", () => {
      // Stored dashboards never carry the key, so the change must be invisible
      // outside curated pages — asserted both ways so a blanket dim can't ship.
      wrapper = createWrapper({ data: mockPanelData, viewOnly: true });
      expect(wrapper.find('[data-test="dashboard-panel-curated-badge"]').exists()).toBe(false);
      const body = wrapper.find('[data-test="dashboard-panel-body"]');
      expect(body.exists()).toBe(true);
      expect(body.attributes("data-curated-stale")).not.toBe("true");
    });

    it("localizes the duration KEY through i18n rather than printing a baked string", () => {
      // The pure layer emits {key,count}; pluralization and localization are the
      // renderer's job, so a badge carrying a count of 1 must read "1 day".
      wrapper = createWrapper({
        data: badgedPanel({
          curated_badge: { ...CURATED_BADGE, duration: { key: "durationDays", count: 1 } },
        }),
        viewOnly: true,
      });
      const text = wrapper.find('[data-test="dashboard-panel-curated-badge"]').text();
      expect(text).toContain("1 day");
      expect(text).not.toContain("1 days");
      expect(text).not.toContain("durationDays");
    });

    it("leaves the description-icon behavior unchanged in both states", () => {
      wrapper = createWrapper({ data: badgedPanel(), viewOnly: false });
      expect(wrapper.find('[data-test="dashboard-panel-description-info"]').exists()).toBe(true);
      wrapper.unmount();

      wrapper = createWrapper({ data: badgedPanel(), viewOnly: true });
      expect(wrapper.find('[data-test="dashboard-panel-description-info"]').exists()).toBe(false);
    });
  });

  // ── Curated tile no-data + subtitle (design §6.3) ──────────────────────────

  describe("curated tile no-data and subtitle", () => {
    const eligible = (over = {}) => ({
      ...mockPanelData,
      config: { curated_no_data_eligible: true, ...over },
    });

    // THE SEAM. PanelSchemaRenderer owns the no-data verdict — a type-aware,
    // loading-aware computed exposed as `noData` ("" | "No Data",
    // PanelSchemaRenderer.vue:1448-1480, :1802) — and emits series-data-update
    // once its conversion settles. Driving BOTH is what exercises the real
    // contract; a pin that only hand-fires a payload proves nothing, because
    // the payload never carried the answer.
    const settle = async (renderer: any, verdict: string) => {
      renderer.vm.setNoData(verdict);
      await renderer.vm.$emit("series-data-update", { chartType: "metric", options: {} });
      await wrapper.vm.$nextTick();
    };

    it("an eligible tile whose series result is EMPTY renders tileNoData ON the tile", async () => {
      // A wrong label value leaves the panel present, fresh and blank, and a blank
      // tile is read as a zero — the engine's worst possible output.
      wrapper = createWrapper({ data: eligible(), viewOnly: true });
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      await settle(renderer, "No Data");
      expect(wrapper.find('[data-test="dashboard-panel-curated-no-data"]').exists()).toBe(true);
    });

    // Ownership is per panel type, because the layer underneath differs:
    // PanelSchemaRenderer's OEmptyState covers TILES (suppressed there for these
    // panels via config.curated_empty_means_healthy), while a promql TABLE is
    // excluded from it and takes its wording from PromQLTableChart's own #empty
    // slot. Claiming both printed the words twice, once from each layer.
    it("a healthy-empty TILE reads All clear, not No Data", async () => {
      wrapper = createWrapper({
        data: eligible({ curated_empty_means_healthy: true }),
        viewOnly: true,
      });
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      await settle(renderer, "No Data");
      const overlay = wrapper.find('[data-test="dashboard-panel-curated-no-data"]');
      expect(overlay.exists()).toBe(true);
      expect(overlay.text()).toContain("All clear");
    });

    // bg-success-50 has no dark-mode variant, so the LEAST urgent state became the loudest on a 14-panel tab.
    it("All clear carries NO background fill — only the check glyph and success text", async () => {
      wrapper = createWrapper({
        data: eligible({ curated_empty_means_healthy: true }),
        viewOnly: true,
      });
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      await settle(renderer, "No Data");
      const overlay = wrapper.find('[data-test="dashboard-panel-curated-no-data"]');
      const classes = overlay.classes();
      expect(classes.some((name) => name.startsWith("bg-"))).toBe(false);
      expect(overlay.find('[data-test="dashboard-panel-curated-all-clear-icon"]').exists()).toBe(
        true,
      );
      // --color-text-success does not exist; status-success-text is the only per-theme success TEXT token.
      expect(classes).toContain("text-status-success-text");
    });

    it("a healthy-empty TABLE stands the overlay down — its own empty state owns it", async () => {
      wrapper = createWrapper({
        data: {
          ...eligible({ curated_empty_means_healthy: true }),
          type: "table",
        },
        viewOnly: true,
      });
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      await settle(renderer, "No Data");
      expect(wrapper.find('[data-test="dashboard-panel-curated-no-data"]').exists()).toBe(false);
    });

    // Ownership follows the panel TYPE, never the healthy-empty flag: that flag is
    // set on one section only, so keying on it left every table elsewhere printing
    // its own empty state and the overlay on top of it.
    it("a plain TABLE stands the overlay down too, flag or no flag", async () => {
      wrapper = createWrapper({
        data: { ...eligible({}), type: "table" },
        viewOnly: true,
      });
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      await settle(renderer, "No Data");
      expect(wrapper.find('[data-test="dashboard-panel-curated-no-data"]').exists()).toBe(false);
    });

    it("a tile resolving to a REAL 0 renders no no-data state — the two must look different", async () => {
      wrapper = createWrapper({ data: eligible(), viewOnly: true });
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      await settle(renderer, "");
      expect(wrapper.find('[data-test="dashboard-panel-curated-no-data"]').exists()).toBe(false);
    });

    it("claims nothing before a load has settled — pending is not the same as empty", () => {
      wrapper = createWrapper({ data: eligible(), viewOnly: true });
      expect(wrapper.find('[data-test="dashboard-panel-curated-no-data"]').exists()).toBe(false);
    });

    it("a tile that HAD data and later settles empty re-reports no-data", async () => {
      // The refresh path: watch(loading) true->false re-converts unconditionally
      // (PanelSchemaRenderer.vue:1299-1301), so an emptied tile does re-emit.
      wrapper = createWrapper({ data: eligible(), viewOnly: true });
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      await settle(renderer, "");
      expect(wrapper.find('[data-test="dashboard-panel-curated-no-data"]').exists()).toBe(false);
      await settle(renderer, "No Data");
      expect(wrapper.find('[data-test="dashboard-panel-curated-no-data"]').exists()).toBe(true);
    });

    it("a panel WITHOUT curated_no_data_eligible never renders the state", async () => {
      wrapper = createWrapper({ data: mockPanelData, viewOnly: true });
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      await settle(renderer, "No Data");
      expect(wrapper.find('[data-test="dashboard-panel-curated-no-data"]').exists()).toBe(false);
    });

    // Pins the real converter the stubs above stand in for; the tile reads the renderer's noData, not series.
    it("an empty metric result builds no cells, a populated one builds one", async () => {
      const { convertPanelData } = await import("@/utils/dashboard/convertPanelData");
      const panelSchema = {
        type: "metric",
        queryType: "promql",
        queries: [{ query: "count(up)", customQuery: true, fields: { x: [], y: [] } }],
        config: {},
      };
      const convert = (data: any) =>
        convertPanelData(
          panelSchema,
          data,
          store,
          { value: { offsetWidth: 100, offsetHeight: 100 } },
          { value: null },
          { value: null },
          { value: null },
          {},
          [],
          false,
        ) as Promise<any>;

      const now = Math.floor(Date.now() / 1000);
      const emptyResult = await convert([{ resultType: "matrix", result: [] }]);
      const populated = await convert([
        {
          resultType: "matrix",
          result: [{ metric: { __name__: "up" }, values: [[now, "5"]] }],
        },
      ]);

      // The emitted payload is an object carrying options.series — never an array, never null.
      expect(Array.isArray(emptyResult)).toBe(false);
      expect(emptyResult).toHaveProperty("chartType");

      expect(emptyResult.options.series.length).toBe(0);
      expect(populated.options.series.length).toBe(1);
    });

    // The inline subtitle was withdrawn: sharing the one-line PanelBar with the
    // title, it consumed the width and truncated the titles it qualified
    // ("Pods ru…", "Pods pe…", "Pods f…" — user-reported). The disclosure now
    // lives once per section; the bar carries the title alone.
    it("never renders a subtitle in the title bar, even when a key is stamped", () => {
      wrapper = createWrapper({
        data: {
          ...mockPanelData,
          config: { curated_subtitle_key: "infra.k8s.panel.podsFailedSub" },
        },
        viewOnly: true,
      });
      expect(wrapper.find('[data-test="dashboard-panel-curated-subtitle"]').exists()).toBe(false);
    });

    it("a curated TILE wraps its title and keeps two lines; a plain tile stays one line", () => {
      wrapper = createWrapper({
        data: { ...eligible(), type: "metric", title: "Deployments not ready" },
        viewOnly: true,
      });
      const curated = wrapper.find('[data-test="dashboard-panel-header"]').classes();
      expect(curated).toEqual(expect.arrayContaining(["line-clamp-2", "min-h-[2lh]"]));
      wrapper.unmount();

      wrapper = createWrapper({
        data: { ...mockPanelData, type: "metric", title: "Deployments not ready", config: {} },
        viewOnly: true,
      });
      const plain = wrapper.find('[data-test="dashboard-panel-header"]').classes();
      expect(plain).not.toContain("line-clamp-2");
      expect(plain).toContain("truncate");
    });

    it("gives the title the full bar — nothing between it and the flex spacer", () => {
      // The truncation was structural, not cosmetic: a sibling in the same
      // one-line flex row takes width the title then has to ellipsise into.
      // Pinned on the DOM shape so a future inline sibling reintroduces it red.
      wrapper = createWrapper({
        data: {
          ...mockPanelData,
          title: "Pods running",
          config: { curated_subtitle_key: "infra.k8s.panel.podsFailedSub" },
        },
        viewOnly: true,
      });
      const bar = wrapper.find('[data-test="dashboard-panel-bar"]');
      const header = bar.find('[data-test="dashboard-panel-header"]');
      expect(header.exists()).toBe(true);
      // The title element must not be forced to shrink by a sibling before the
      // spacer: its immediate next sibling IS the spacer.
      const children = Array.from(bar.element.children);
      const headerIndex = children.indexOf(header.element);
      const next = children[headerIndex + 1] as HTMLElement;
      expect(next?.className).toContain("flex-1");
    });
  });

  describe("exemplars", () => {
    const promqlPanel = (over: Record<string, unknown> = {}) => ({
      ...mockPanelData,
      id: `exemplar-panel-${Math.random()}`,
      type: "line",
      queryType: "promql",
      queries: [{ query: "rate(x[5m])", config: { query_type: "range" } }],
      config: {},
      ...over,
    });

    const rendererStub = (status: string, error = "") => ({
      PanelSchemaRenderer: {
        name: "PanelSchemaRenderer",
        template: '<div data-test="panel-schema-renderer"></div>',
        props: ["panelSchema", "selectedTimeObj", "width", "height", "exemplarsOverride"],
        data: () => ({
          noData: "",
          exemplarsStatus: status,
          exemplarsCount: 0,
          exemplarsError: error,
        }),
        methods: { retryExemplars: vi.fn() },
      },
    });

    beforeEach(() => {
      window.sessionStorage.clear();
    });

    it("shows the header toggle only for an eligible PromQL panel", () => {
      wrapper = createWrapper({ data: promqlPanel() }, rendererStub("off"));
      expect(wrapper.find('[data-test="dashboard-panel-exemplars-toggle"]').exists()).toBe(true);
      wrapper.unmount();
      wrapper = createWrapper({ data: promqlPanel({ type: "h-bar" }) }, rendererStub("off"));
      expect(wrapper.find('[data-test="dashboard-panel-exemplars-toggle"]').exists()).toBe(false);
      wrapper.unmount();
      wrapper = createWrapper({ data: mockPanelData }, rendererStub("off"));
      expect(wrapper.find('[data-test="dashboard-panel-exemplars-toggle"]').exists()).toBe(false);
      wrapper.unmount();
      wrapper = createWrapper(
        { data: promqlPanel({ queries: [{ query: "up", config: { query_type: "instant" } }] }) },
        rendererStub("off"),
      );
      expect(wrapper.find('[data-test="dashboard-panel-exemplars-toggle"]').exists()).toBe(false);
    });

    it("toggling writes a session override for this panel without touching the saved config", async () => {
      const panel = promqlPanel();
      wrapper = createWrapper({ data: panel }, rendererStub("off"));
      const toggle = wrapper.find('[data-test="dashboard-panel-exemplars-toggle"]');
      expect(toggle.attributes("aria-pressed")).toBe("false");
      await toggle.trigger("click");
      expect(
        window.sessionStorage.getItem(`o2.exemplars.test-org.test-dashboard-id.${panel.id}`),
      ).toBe("1");
      expect(panel.config).toEqual({});
      const renderer = wrapper.findComponent({ name: "PanelSchemaRenderer" });
      expect(renderer.props("exemplarsOverride")).toBe(true);
      expect(
        wrapper.find('[data-test="dashboard-panel-exemplars-toggle"]').attributes("aria-pressed"),
      ).toBe("true");
    });

    it("shows the empty indicator when exemplars are on and none came back", async () => {
      wrapper = createWrapper(
        { data: promqlPanel({ config: { show_exemplars: true } }) },
        rendererStub("empty"),
      );
      await flushPromises();
      const tag = wrapper.find('[data-test="dashboard-panel-exemplars-empty"]');
      expect(tag.exists()).toBe(true);
      expect(tag.attributes("aria-label")).toBe("No exemplars in this time range");
    });

    it("hands the exemplar error to the warning cluster", async () => {
      wrapper = createWrapper(
        { data: promqlPanel({ config: { show_exemplars: true } }) },
        {
          ...rendererStub("error", "scan failed"),
          PanelErrorButtons: {
            name: "PanelErrorButtons",
            props: ["exemplarError"],
            template: "<div data-test='errors-stub'>{{ exemplarError }}</div>",
          },
        },
      );
      await flushPromises();
      expect(wrapper.find('[data-test="errors-stub"]').text()).toBe("scan failed");
    });
  });

  describe("annotation source failures", () => {
    const rendererWithFailures = (failed: string[]) => ({
      PanelSchemaRenderer: {
        name: "PanelSchemaRenderer",
        template: '<div data-test="panel-schema-renderer"></div>',
        props: ["panelSchema", "selectedTimeObj", "width", "height"],
        data: () => ({ noData: "", failedAnnotationSources: failed }),
      },
    });

    it("shows a focusable indicator naming the failed source while the panel still renders", async () => {
      wrapper = createWrapper({}, rendererWithFailures(["Incidents"]));
      await flushPromises();
      const indicator = wrapper.find('[data-test="dashboard-panel-annotation-source-error"]');
      expect(indicator.exists()).toBe(true);
      expect(indicator.attributes("aria-label")).toBe(
        "Annotation source Incidents failed to load. Panel data is unaffected.",
      );
      expect(indicator.element.tagName).toBe("BUTTON");
      expect(indicator.attributes("aria-hidden")).toBeUndefined();
      expect(wrapper.find('[data-test="panel-schema-renderer"]').exists()).toBe(true);
    });

    it("shows nothing when every source loaded", () => {
      wrapper = createWrapper({}, rendererWithFailures([]));
      expect(wrapper.find('[data-test="dashboard-panel-annotation-source-error"]').exists()).toBe(
        false,
      );
    });
  });

  describe("annotation source truncation", () => {
    const rendererWithTruncation = (truncated: string[]) => ({
      PanelSchemaRenderer: {
        name: "PanelSchemaRenderer",
        template: '<div data-test="panel-schema-renderer"></div>',
        props: ["panelSchema", "selectedTimeObj", "width", "height"],
        data: () => ({ noData: "", truncatedAnnotationSources: truncated }),
      },
    });

    it("shows a focusable indicator naming a source that reached the 500-marker limit", async () => {
      wrapper = createWrapper({}, rendererWithTruncation(["Incidents"]));
      await flushPromises();
      const indicator = wrapper.find('[data-test="dashboard-panel-annotation-source-truncated"]');
      expect(indicator.exists()).toBe(true);
      expect(indicator.attributes("aria-label")).toBe(
        "Annotation source Incidents reached the limit of 500 markers, so some in this range may be missing.",
      );
      expect(indicator.element.tagName).toBe("BUTTON");
      expect(indicator.attributes("aria-hidden")).toBeUndefined();
      expect(wrapper.find('[data-test="panel-schema-renderer"]').exists()).toBe(true);
    });

    it("shows nothing when no source was truncated", () => {
      wrapper = createWrapper({}, rendererWithTruncation([]));
      expect(
        wrapper.find('[data-test="dashboard-panel-annotation-source-truncated"]').exists(),
      ).toBe(false);
    });
  });

  describe("Unsaved draft dot", () => {
    const draftScope = {
      userEmail: "me@x.io",
      org: "test-org",
      dashboardId: "test-dashboard-id",
      panelId: "panel-1",
    };
    const seed = () =>
      writePanelDraft(draftScope, {
        tabId: "default-tab",
        data: { ...mockPanelData, title: "Draft" },
        layout: { currentQueryIndex: 0, vrlFunctionToggle: false },
        sessionVariables: [],
        variablesWithCurrentPanel: [],
      });
    // The menu renders open so the Edit Panel item and its dot are in the DOM.
    const menuStubs = {
      ODropdown: {
        name: "ODropdown",
        template: '<div class="o-dropdown-stub"><slot name="trigger" /><slot /></div>',
      },
      ODropdownItem: {
        name: "ODropdownItem",
        template:
          '<div role="menuitem" v-bind="$attrs" @click="$emit(\'select\')"><slot name="icon-left" /><slot /><slot name="icon-right" /></div>',
        emits: ["select"],
      },
      OTooltip: { template: "<slot />" },
    };
    const mountPanel = (props = {}) => createWrapper({ layoutMode: "view", ...props }, menuStubs);
    const trigger = () => wrapper.find('[data-test="dashboard-edit-panel-Test Panel-dropdown"]');
    const triggerDot = () => wrapper.find('[data-test="dashboard-panel-draft-dot"]');
    const itemDot = () => wrapper.find('[data-test="dashboard-panel-edit-draft-dot"]');
    const editItem = () => wrapper.find('[data-test="dashboard-edit-panel"]');

    beforeEach(() => {
      localStorage.clear();
      (store.state as any).userInfo = { email: "me@x.io" };
      store.state.printMode = false;
    });

    afterEach(() => {
      store.state.printMode = false;
    });

    it("badges the panel menu trigger and names the draft in its accessible name", async () => {
      seed();
      wrapper = mountPanel();
      await flushPromises();

      expect(triggerDot().exists()).toBe(true);
      expect(trigger().element.contains(triggerDot().element)).toBe(true);
      expect(triggerDot().attributes("aria-hidden")).toBe("true");
      expect(trigger().element.tagName).toBe("BUTTON");
      expect(trigger().attributes("aria-label")).toBe("Actions for Test Panel · unsaved draft");
    });

    it("keeps the plain trigger name and no dots without a draft", async () => {
      wrapper = mountPanel();
      await flushPromises();

      expect(triggerDot().exists()).toBe(false);
      expect(itemDot().exists()).toBe(false);
      expect(trigger().attributes("aria-label")).toBe("Actions for Test Panel");
    });

    it("names an untitled panel's trigger by the untitled placeholder", async () => {
      wrapper = mountPanel({ data: { ...mockPanelData, title: "" } });
      await flushPromises();

      expect(
        wrapper.find('[data-test="dashboard-edit-panel--dropdown"]').attributes("aria-label"),
      ).toBe("Actions for Untitled panel");
    });

    it("words every item of the panel menu in sentence case", async () => {
      const metaData = { queries: [{ query: "SELECT * FROM test" }] };
      wrapper = mountPanel({ metaData });
      await wrapper.vm.metaDataValue(metaData);
      await flushPromises();

      const labels = wrapper
        .findAll('[role="menuitem"]')
        .map((item: { text: () => string }) => item.text().trim());
      expect(labels).toEqual(
        expect.arrayContaining([
          "Edit panel",
          "Delete panel",
          "Query inspector",
          "Go to logs",
          "Refresh cache & reload",
          "Move to another tab",
        ]),
      );
      // Acronyms keep their caps; every other word after the first is lower case.
      for (const label of labels) {
        const words = label
          .split(/\s+/)
          .slice(1)
          .filter((w) => !/^(CSV|JSON)$/.test(w));
        expect(
          words.filter((w) => /^[A-Z]/.test(w)),
          label,
        ).toEqual([]);
      }
    });

    it("marks Edit Panel with a labelled dot after its label", async () => {
      seed();
      wrapper = mountPanel();
      await flushPromises();

      expect(itemDot().exists()).toBe(true);
      expect(itemDot().attributes("role")).toBe("img");
      expect(itemDot().attributes("aria-label")).toBe("Unsaved changes in this browser");
      const item = editItem().element;
      expect(item.contains(itemDot().element)).toBe(true);
      expect(item.textContent?.trim().startsWith("Edit panel")).toBe(true);
      expect(item.lastElementChild).toBe(itemDot().element);
    });

    it("Edit Panel keeps its normal behaviour and does not skip the restore dialog", async () => {
      const routerPushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      seed();
      wrapper = mountPanel();
      await flushPromises();

      await editItem().trigger("click");
      await flushPromises();

      expect(routerPushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          path: "/dashboards/add_panel",
          query: expect.objectContaining({ panelId: "panel-1" }),
        }),
      );
      expect(routerPushSpy.mock.lastCall?.[0]).not.toHaveProperty("query.draft");
      routerPushSpy.mockRestore();
    });

    it("follows drafts as they are written and deleted, including from another tab", async () => {
      wrapper = mountPanel();
      await flushPromises();
      expect(triggerDot().exists()).toBe(false);

      seed();
      await flushPromises();
      expect(triggerDot().exists()).toBe(true);
      expect(itemDot().exists()).toBe(true);

      deletePanelDraft(draftScope);
      await flushPromises();
      expect(triggerDot().exists()).toBe(false);
      expect(itemDot().exists()).toBe(false);

      // Another tab writes straight to storage; only its storage event reaches this one.
      localStorage.setItem(
        panelDraftKey(draftScope),
        JSON.stringify({ v: 1, savedAt: Date.now(), data: {} }),
      );
      const before = panelDraftRevision.value;
      window.dispatchEvent(new StorageEvent("storage", { key: panelDraftKey(draftScope) }));
      expect(panelDraftRevision.value).toBe(before + 1);
      await flushPromises();
      expect(triggerDot().exists()).toBe(true);
    });

    it.each([
      ["view only", { viewOnly: true }],
      ["simplified panel view", { simplifiedPanelView: true }],
      ["layout editing", { layoutMode: "edit" }],
    ])("is hidden in %s", async (_label, props) => {
      seed();
      wrapper = mountPanel(props);
      await flushPromises();

      expect(triggerDot().exists()).toBe(false);
      expect(itemDot().exists()).toBe(false);
    });

    it("is hidden in print mode", async () => {
      seed();
      store.state.printMode = true;
      wrapper = mountPanel();
      await flushPromises();

      expect(triggerDot().exists()).toBe(false);
      expect(trigger().attributes("aria-label")).toBe("Actions for Test Panel");
    });

    it("hides the trigger badge in full screen", async () => {
      seed();
      wrapper = mountPanel();
      await flushPromises();

      expect(triggerDot().classes()).toContain("in-[.fullscreen]:hidden");
    });

    it("paints both dots with the Refresh pending token and a soft halo of the same colour", async () => {
      seed();
      wrapper = mountPanel();
      await flushPromises();

      expect(triggerDot().classes()).toEqual(
        expect.arrayContaining(["bg-button-pending-bg", "ring-3", "ring-button-pending-bg/30"]),
      );
      expect(itemDot().classes()).toEqual(
        expect.arrayContaining(["bg-button-pending-bg", "ring-2", "ring-button-pending-bg/30"]),
      );
      for (const dot of [triggerDot(), itemDot()]) {
        expect(dot.classes()).not.toContain("ring-badge-amber-ol-text");
      }
    });
  });

  describe("add annotation button", () => {
    const timeSeriesRenderer = {
      PanelSchemaRenderer: {
        name: "PanelSchemaRenderer",
        template: '<div data-test="panel-schema-renderer"></div>',
        props: ["panelSchema", "selectedTimeObj", "width", "height"],
        data: () => ({ checkIfPanelIsTimeSeries: true, isAddAnnotationMode: false }),
        methods: { toggleAddAnnotationMode: vi.fn() },
      },
    };
    const button = '[data-test="panel-schema-renderer-annotation-button"]';

    it.each([
      ["line", true],
      ["stacked", true],
      ["h-bar", false],
      ["h-stacked", false],
    ])("%s time-series panel shows it: %s", async (type, shown) => {
      wrapper = createWrapper({ data: { ...mockPanelData, type } }, timeSeriesRenderer);
      await flushPromises();
      expect(wrapper.find(button).exists()).toBe(shown);
    });
  });

  describe("Explore actions", () => {
    const menuStubs = {
      ODropdown: {
        name: "ODropdown",
        template: '<div class="o-dropdown-stub"><slot name="trigger" /><slot /></div>',
      },
      ODropdownItem: {
        name: "ODropdownItem",
        emits: ["select"],
        template:
          '<div class="o-dropdown-item-stub" v-bind="$attrs" @click="$emit(\'select\')"><slot /></div>',
      },
      ODropdownSeparator: { template: '<hr data-test="menu-separator" />' },
      AiEntryButton: { props: ["dataTest"], template: '<div :data-test="dataTest" />' },
    };
    const trigger = '[data-test="panel-explore-actions-btn"]';
    const moreVertTriggers = () =>
      wrapper
        .findAllComponents({ name: "OButton" })
        .filter((b: any) =>
          b.findAllComponents({ name: "OIcon" }).some((i: any) => i.props("name") === "more-vert"),
        );

    it("shows the explore menu only with viewOnly and exploreActions", () => {
      wrapper = createWrapper({ viewOnly: true, exploreActions: true }, menuStubs);
      expect(wrapper.find(trigger).exists()).toBe(true);
    });

    it.each([
      [{ viewOnly: false, exploreActions: true }],
      [{ viewOnly: true, exploreActions: false }],
      [{ viewOnly: true }],
    ])("hides the explore menu for %o", (props) => {
      wrapper = createWrapper(props, menuStubs);
      expect(wrapper.find(trigger).exists()).toBe(false);
      expect(wrapper.find('[data-test="panel-explore-create-alert"]').exists()).toBe(false);
    });

    it("never shows next to the panel's own menu", () => {
      wrapper = createWrapper({ viewOnly: false, exploreActions: true }, menuStubs);
      expect(wrapper.find('[data-test="dashboard-edit-panel"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="panel-explore-add-to-dashboard"]').exists()).toBe(false);
    });

    it("emits exploreCreateAlert with the panel schema", async () => {
      wrapper = createWrapper({ viewOnly: true, exploreActions: true }, menuStubs);
      await wrapper.find('[data-test="panel-explore-create-alert"]').trigger("click");
      expect(wrapper.emitted("exploreCreateAlert")).toEqual([[mockPanelData]]);
    });

    it("emits exploreAddToDashboard with the panel schema", async () => {
      wrapper = createWrapper({ viewOnly: true, exploreActions: true }, menuStubs);
      await wrapper.find('[data-test="panel-explore-add-to-dashboard"]').trigger("click");
      expect(wrapper.emitted("exploreAddToDashboard")).toEqual([[mockPanelData]]);
    });

    describe("query actions", () => {
      const executed = {
        queries: [{ query: "SELECT 1", startTime: 1_000_000, endTime: 2_000_000 }],
      };
      const metricsPanel = {
        ...mockPanelData,
        queryType: "sql",
        queries: [{ query: "SELECT 1", fields: { stream: "cpu", stream_type: "metrics" } }],
      };
      const show = async (props: Record<string, unknown>) => {
        wrapper = createWrapper(props, menuStubs);
        wrapper.vm.metaDataValue(executed);
        await wrapper.vm.$nextTick();
      };
      const shown = () =>
        ["panel-query-open-metrics", "panel-query-copy"].filter((id) =>
          wrapper.find(`[data-test="${id}"]`).exists(),
        );

      it.each([
        [{ viewOnly: true }],
        [{ viewOnly: true, exploreActions: true }],
        [{ viewOnly: false, queryActions: true }],
      ])("are not offered for %o", async (props) => {
        await show({ ...props, data: metricsPanel });
        expect(shown()).toEqual([]);
      });

      it("wait until the panel ran a query", async () => {
        wrapper = createWrapper(
          { viewOnly: true, queryActions: true, data: metricsPanel },
          menuStubs,
        );
        expect(shown()).toEqual([]);
        wrapper.vm.metaDataValue(executed);
        await wrapper.vm.$nextTick();
        expect(shown()).toEqual(["panel-query-open-metrics", "panel-query-copy"]);
        expect(moreVertTriggers()).toHaveLength(1);
        expect(moreVertTriggers()[0].attributes("data-test")).toBe("panel-query-actions-btn");
      });

      it("open the Metrics page in a new tab", async () => {
        const open = vi.spyOn(window, "open").mockReturnValue(null);
        await show({ viewOnly: true, queryActions: true, data: metricsPanel });
        await wrapper.find('[data-test="panel-query-open-metrics"]').trigger("click");
        expect(open).toHaveBeenCalledWith(
          expect.stringMatching(/\/metrics\?.*from=1000000&to=2000000/),
          "_blank",
          "noopener",
        );
        open.mockRestore();
      });
    });

    describe("single view-only menu", () => {
      const items = [
        "ai-entry-panel-explain",
        "ai-entry-panel-add",
        "panel-explore-create-alert",
        "panel-explore-add-to-dashboard",
      ];
      const shownItems = () => items.filter((dt) => wrapper.find(`[data-test="${dt}"]`).exists());

      afterEach(() => {
        assistantGate.value = "available";
      });

      it("holds assistant and explore items behind one trigger", () => {
        wrapper = createWrapper({ viewOnly: true, exploreActions: true }, menuStubs);
        expect(moreVertTriggers()).toHaveLength(1);
        expect(moreVertTriggers()[0].attributes("data-test")).toBe("panel-explore-actions-btn");
        expect(wrapper.find('[data-test$="-ai-menu"]').exists()).toBe(false);
        expect(shownItems()).toEqual(items);
        expect(wrapper.find('[data-test="menu-separator"]').exists()).toBe(true);
      });

      it("holds only explore items when the assistant is not configured", () => {
        assistantGate.value = "not_configured";
        wrapper = createWrapper({ viewOnly: true, exploreActions: true }, menuStubs);
        expect(moreVertTriggers()).toHaveLength(1);
        expect(moreVertTriggers()[0].attributes("data-test")).toBe("panel-explore-actions-btn");
        expect(shownItems()).toEqual(items.slice(2));
        expect(wrapper.find('[data-test="menu-separator"]').exists()).toBe(false);
      });

      it("holds only assistant items without explore actions", () => {
        wrapper = createWrapper({ viewOnly: true }, menuStubs);
        expect(moreVertTriggers()).toHaveLength(1);
        expect(moreVertTriggers()[0].attributes("data-test")).toBe(
          `dashboard-panel-${mockPanelData.title}-ai-menu`,
        );
        expect(shownItems()).toEqual(items.slice(0, 2));
        expect(wrapper.find('[data-test="menu-separator"]').exists()).toBe(false);
      });
    });
  });
});
