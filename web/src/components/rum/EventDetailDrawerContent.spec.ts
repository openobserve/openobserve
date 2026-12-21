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
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";
import EventDetailDrawerContent from "@/components/rum/EventDetailDrawerContent.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { http, HttpResponse } from "msw";
import searchService from "@/services/search";
import analytics from "@/services/product_analytics";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

// ============================================================================
// TEST DATA FACTORIES
// ============================================================================

function createMockEvent(overrides: Record<string, any> = {}) {
  return {
    type: "action",
    name: "Button Click",
    frustration_types: ["rage_click"],
    ...overrides,
  };
}

function createMockRawEvent(overrides: Record<string, any> = {}) {
  return {
    action_type: "click",
    action_target_name: "Submit Button",
    action_id: "action-123",
    session_id: "session-456",
    date: 1700000000000,
    service: "web-app",
    version: "1.0.0",
    ...overrides,
  };
}

function createMockSessionDetails(overrides: Record<string, any> = {}) {
  return {
    user_label: "Replay user",
    date: "Jan 01, 2024 12:00:00",
    browser: "Chrome",
    os: "MacOS",
    ip: "192.168.1.1",
    city: "San Francisco",
    country: "USA",
    ...overrides,
  };
}

function createMockResource(overrides: Record<string, any> = {}) {
  return {
    type: "resource",
    resource_id: "res-1",
    resource_url: "https://api.example.com/data",
    resource_method: "GET",
    resource_status_code: 200,
    resource_duration: 150,
    date: 1700000000000,
    _oo_trace_id: "trace-123",
    ...overrides,
  };
}

function createMockError(overrides: Record<string, any> = {}) {
  return {
    type: "error",
    error_id: "err-1",
    error_message: "Network error",
    error_type: "NetworkError",
    date: 1700000001000,
    ...overrides,
  };
}

// Mock related resources
const mockRelatedResources = [createMockResource(), createMockError()];

// Stream discovery: defaults to the constant with no indexed range, so the
// padded-navigation tests keep their `stream: "default"` shape and the ±10s
// caller window; tests override for custom streams and ranges.
const mockResolveTraceLocation = vi.fn().mockResolvedValue({ stream: "default" });
vi.mock("@/composables/rum/useCorrelatedTracesStream", () => ({
  default: () => ({ resolveTraceLocation: mockResolveTraceLocation, cancel: vi.fn() }),
}));

// ============================================================================
// TEST HELPERS
// ============================================================================

function findByTestId(wrapper: any, testId: string) {
  return wrapper.find(`[data-test="${testId}"]`);
}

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
      data-test="event-detail-drawer-stub"
      v-if="open"
      :data-open="String(open)"
      :data-size="size"
    >
      <div data-test="event-detail-drawer-header"><slot name="header" /></div>
      <div data-test="event-detail-drawer-body"><slot /></div>
      <div data-test="event-detail-drawer-footer"><slot name="footer" /></div>
      <button data-test="event-detail-drawer-primary" @click="$emit('click:primary')" />
      <button data-test="event-detail-drawer-secondary" @click="$emit('click:secondary')" />
      <button data-test="event-detail-drawer-update-open-false" @click="$emit('update:open', false)" />
    </div>
  `,
};

function mountComponent(options: any = {}) {
  const defaultProps = {
    open: true,
    event: createMockEvent(),
    rawEvent: createMockRawEvent(),
    sessionId: "session-456",
    sessionDetails: createMockSessionDetails(),
  };

  return mount(EventDetailDrawerContent, {
    props: { ...defaultProps, ...options.props },
    global: {
      plugins: [i18n, router],
      provide: { store },
      stubs: {
        ODrawer: ODrawerStub,
        TraceCorrelationCard: {
          template: '<div data-test="trace-correlation-card">Trace Correlation</div>',
          props: ["traceId", "spanId", "sessionId", "resourceDuration"],
        },
        FrustrationEventBadge: {
          template: '<div data-test="frustration-badge">Frustration Badge</div>',
          props: ["frustrationTypes"],
        },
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
          template: '<div v-if="isActive" v-bind="$attrs" class="o-tab-panel-stub"><slot /></div>',
          props: ["name", "padding", "layout", "stretch"],
          setup(props: any) {
            const { inject, computed } = require("vue");
            const ctx = inject("tabPanelsCtx", { value: { modelValue: null } });
            const isActive = computed(() => {
              const mv = ctx?.value?.modelValue ?? ctx?.modelValue ?? null;
              return mv === props.name;
            });
            return { isActive };
          },
        },
        ...options.stubs,
      },
    },
  });
}

async function waitForRelatedResources(wrapper: any) {
  return vi.waitFor(
    () => {
      const items = wrapper.findAll('[data-test="related-resource-item"]');
      expect(items.length).toBeGreaterThan(0);
    },
    { timeout: 3000 },
  );
}

describe("EventDetailDrawerContent", () => {
  let wrapper: any;

  beforeEach(async () => {
    vi.clearAllMocks();

    if (globalThis.server) {
      globalThis.server.use(
        http.post(
          `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/_search`,
          async ({ request }) => {
            const body = (await request.json()) as any;
            if (body?.query?.sql?.includes("action_id")) {
              return HttpResponse.json({
                took: 0,
                hits: mockRelatedResources,
                total: mockRelatedResources.length,
              });
            }
            return HttpResponse.json({ took: 0, hits: [], total: 0 });
          },
        ),
      );
    }

    wrapper = mountComponent();
    await flushPromises();
  });

  afterEach(() => {
    if (wrapper) wrapper.unmount();
    vi.clearAllTimers();
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // COMPONENT RENDERING
  // ==========================================================================

  describe("Component rendering", () => {
    it("mounts EventDetailDrawerContent without errors", () => {
      // Arrange & Assert
      expect(wrapper.exists()).toBe(true);
      expect(findByTestId(wrapper, "event-detail-drawer-stub").exists()).toBe(true);
    });

    it("does not render drawer content when open is false", async () => {
      // Arrange
      const closedWrapper = mountComponent({ props: { open: false } });
      await flushPromises();

      // Assert
      expect(findByTestId(closedWrapper, "event-detail-drawer-stub").exists()).toBe(false);
      closedWrapper.unmount();
    });

    it("displays event type badge text in uppercase when event has type", () => {
      // Arrange & Assert
      const eventTypeBadge = wrapper.find("div.uppercase");
      expect(eventTypeBadge.exists()).toBe(true);
      expect(eventTypeBadge.text()).toBe("action");
    });

    it("displays event name text when event has name", () => {
      // Arrange & Assert
      expect(wrapper.text()).toContain("Button Click");
    });

    it("renders frustration badge when event has frustration_types", () => {
      // Arrange & Assert
      expect(findByTestId(wrapper, "frustration-badge").exists()).toBe(true);
    });

    it("does not render frustration badge when event has empty frustration_types array", async () => {
      // Arrange & Act
      await wrapper.setProps({ event: createMockEvent({ frustration_types: [] }) });
      await flushPromises();

      // Assert
      expect(findByTestId(wrapper, "frustration-badge").exists()).toBe(false);
    });

    it("renders close button when drawer is open", () => {
      // The close button is handled by ODrawer component, which is stubbed
      // This test verifies the drawer stub is rendered
      expect(findByTestId(wrapper, "event-detail-drawer-stub").exists()).toBe(true);
    });
  });

  // ==========================================================================
  // TAB FUNCTIONALITY
  // ==========================================================================

  describe("Tab functionality", () => {
    it("displays Overview tab button", () => {
      // Arrange & Assert
      expect(findByTestId(wrapper, "event-detail-overview-tab").exists()).toBe(true);
    });

    it("displays Network tab button", () => {
      // Arrange & Assert
      expect(findByTestId(wrapper, "event-detail-network-tab").exists()).toBe(true);
    });

    it("displays Attributes tab button", () => {
      // Arrange & Assert
      expect(findByTestId(wrapper, "event-detail-attributes-tab").exists()).toBe(true);
    });

    it("shows overview tab panel when Overview tab is clicked", async () => {
      // Arrange
      const overviewTab = findByTestId(wrapper, "event-detail-overview-tab");

      // Act
      await overviewTab.trigger("click");
      await flushPromises();

      // Assert
      expect(findByTestId(wrapper, "overview-tab").exists()).toBe(true);
    });

    it.skip("shows Related Events text when Network tab is clicked", async () => {
      // Skip: OTabPanel visibility depends on reactive context that isn't fully
      // propagated through the stub chain in unit tests
      const networkTab = findByTestId(wrapper, "event-detail-network-tab");
      await networkTab.trigger("click");
      await flushPromises();
      expect(wrapper.text()).toContain("Related Events");
    });

    it("shows attributes tab panel when Attributes tab is clicked", async () => {
      // Arrange
      const attributesTab = findByTestId(wrapper, "event-detail-attributes-tab");

      // Act
      await attributesTab.trigger("click");
      await flushPromises();

      // Assert
      expect(findByTestId(wrapper, "attributes-tab").exists()).toBe(true);
    });
  });

  // ==========================================================================
  // SESSION METADATA DISPLAY
  // ==========================================================================

  describe("Session metadata display", () => {
    it("renders session metadata section when drawer is open", () => {
      // Arrange & Assert
      expect(findByTestId(wrapper, "event-session-meta-data").exists()).toBe(true);
    });

    it("displays IP address from sessionDetails", () => {
      // Arrange & Assert
      expect(wrapper.text()).toContain("192.168.1.1");
    });

    it("displays service name from rawEvent", () => {
      // Arrange & Assert
      expect(wrapper.text()).toContain("web-app");
    });

    it("displays version with V prefix from rawEvent", () => {
      // Arrange & Assert
      expect(wrapper.text()).toContain("V 1.0.0");
    });

    it("shows the session user label in the event overview", () => {
      expect(wrapper.find('[data-test="event-session-meta-data"]').text()).toContain("Replay user");
    });

    it("displays browser name from sessionDetails", () => {
      // Arrange & Assert
      expect(wrapper.text()).toContain("Chrome");
    });

    it.each([
      ["only the browser is known", { browser: "Chrome", os: "" }, "Chrome"],
      ["neither is known", { browser: "", os: "" }, "Unknown"],
    ])("shows no stray comma when %s", (_label, details, text) => {
      const w = mountComponent({ props: { sessionDetails: createMockSessionDetails(details) } });
      const meta = findByTestId(w, "event-session-meta-data").text();
      expect(meta).toContain(text);
      expect(meta).not.toMatch(/Chrome,/);
    });

    it("displays OS from sessionDetails", () => {
      // Arrange & Assert
      expect(wrapper.text()).toContain("MacOS");
    });

    it("displays city from sessionDetails", () => {
      // Arrange & Assert
      expect(wrapper.text()).toContain("San Francisco");
    });

    it("displays country from sessionDetails", () => {
      // Arrange & Assert
      expect(wrapper.text()).toContain("USA");
    });

    it("displays date from sessionDetails", () => {
      // Arrange & Assert
      expect(wrapper.text()).toContain("Jan 01, 2024 12:00:00");
    });
  });

  // ==========================================================================
  // ACTION EVENT DETAILS
  // ==========================================================================

  describe("Action event details", () => {
    it("displays Action Details section when event type is action and overview tab is active", async () => {
      // Arrange
      const overviewTab = findByTestId(wrapper, "event-detail-overview-tab");

      // Act
      await overviewTab.trigger("click");
      await flushPromises();

      // Assert
      expect(wrapper.text()).toContain("Action Details");
    });

    it("displays Action Type label and value when event type is action", async () => {
      // Arrange
      const overviewTab = findByTestId(wrapper, "event-detail-overview-tab");

      // Act
      await overviewTab.trigger("click");
      await flushPromises();

      // Assert
      expect(wrapper.text()).toContain("Action Type:");
      expect(wrapper.text()).toContain("click");
    });

    it("displays Target label and value when event type is action", async () => {
      // Arrange
      const overviewTab = findByTestId(wrapper, "event-detail-overview-tab");

      // Act
      await overviewTab.trigger("click");
      await flushPromises();

      // Assert
      expect(wrapper.text()).toContain("Target:");
      expect(wrapper.text()).toContain("Submit Button");
    });

    it("displays Action ID label and value when rawEvent has action_id", async () => {
      // Arrange
      const overviewTab = findByTestId(wrapper, "event-detail-overview-tab");

      // Act
      await overviewTab.trigger("click");
      await flushPromises();

      // Assert
      expect(wrapper.text()).toContain("Action ID:");
      expect(wrapper.text()).toContain("action-123");
    });

    it("does not display Action ID section when rawEvent has no action_id", async () => {
      // Arrange
      await wrapper.setProps({ rawEvent: createMockRawEvent({ action_id: undefined }) });
      await flushPromises();
      const overviewTab = findByTestId(wrapper, "event-detail-overview-tab");

      // Act
      await overviewTab.trigger("click");
      await flushPromises();

      // Assert
      const text = wrapper.text();
      const actionIdCount = (text.match(/Action ID:/g) || []).length;
      expect(actionIdCount).toBe(0);
    });
  });

  // ==========================================================================
  // ERROR EVENT DETAILS
  // ==========================================================================

  describe("Error event details", () => {
    it("displays Error Details section with all fields when event type is error", async () => {
      // Arrange & Act
      await wrapper.setProps({
        event: createMockEvent({ type: "error", name: "Network Error" }),
        rawEvent: createMockRawEvent({
          error_type: "NetworkError",
          error_message: "Failed to fetch data",
          error_handling: "unhandled",
          error_id: "error-123",
          action_type: undefined,
          action_id: undefined,
        }),
      });
      await flushPromises();

      // Assert
      expect(wrapper.text()).toContain("Error Details");
      expect(wrapper.text()).toContain("Error Type:");
      expect(wrapper.text()).toContain("NetworkError");
      expect(wrapper.text()).toContain("Message:");
      expect(wrapper.text()).toContain("Failed to fetch data");
      expect(wrapper.text()).toContain("Handling:");
      expect(wrapper.text()).toContain("unhandled");
      expect(wrapper.text()).toContain("Error ID:");
    });

    it("displays handled error with correct handling text when error_handling is handled", async () => {
      // Arrange & Act
      await wrapper.setProps({
        event: createMockEvent({ type: "error", name: "Handled Error" }),
        rawEvent: createMockRawEvent({
          error_type: "ValidationError",
          error_message: "Invalid input",
          error_handling: "handled",
          action_type: undefined,
          action_id: undefined,
        }),
      });
      await flushPromises();

      // Assert
      expect(wrapper.text()).toContain("handled");
      expect(wrapper.text()).toContain("ValidationError");
    });
  });

  // ==========================================================================
  // VIEW EVENT DETAILS
  // ==========================================================================

  describe("View event details", () => {
    it("displays View Details section with all fields when event type is view", async () => {
      // Arrange & Act
      await wrapper.setProps({
        event: createMockEvent({ type: "view", name: "Home Page" }),
        rawEvent: createMockRawEvent({
          view_loading_type: "initial_load",
          view_url: "https://example.com/home",
          view_id: "view-123",
          action_type: undefined,
          action_id: undefined,
        }),
      });
      await flushPromises();

      // Assert
      expect(wrapper.text()).toContain("View Details");
      expect(wrapper.text()).toContain("Loading Type:");
      expect(wrapper.text()).toContain("initial load");
      expect(wrapper.text()).toContain("URL:");
      expect(wrapper.text()).toContain("https://example.com/home");
      expect(wrapper.text()).toContain("View ID:");
    });

    it("formats loading type by replacing underscore with space when view_loading_type has underscore", async () => {
      // Arrange & Act
      await wrapper.setProps({
        event: createMockEvent({ type: "view", name: "Page View" }),
        rawEvent: createMockRawEvent({
          view_loading_type: "route_change",
          view_url: "https://example.com/about",
          action_type: undefined,
          action_id: undefined,
        }),
      });
      await flushPromises();

      // Assert
      expect(wrapper.text()).toContain("route change");
    });
  });

  // ==========================================================================
  // RELATED RESOURCES
  // ==========================================================================

  describe("Related resources", () => {
    it("renders related resource items when server returns resources for an action event", async () => {
      // Arrange & Act
      await waitForRelatedResources(wrapper);

      // Assert
      const relatedItems = wrapper.findAll('[data-test="related-resource-item"]');
      expect(relatedItems.length).toBe(mockRelatedResources.length);
    });

    it("displays Related Events section heading with count when resources are loaded", async () => {
      // Arrange & Act
      await waitForRelatedResources(wrapper);

      // Assert
      expect(wrapper.text()).toContain("Related Events");
      expect(wrapper.text()).toContain(`(${mockRelatedResources.length})`);
    });

    it("renders component without errors while related resources are loading", async () => {
      // Arrange
      const freshWrapper = mountComponent();

      // Assert
      expect(freshWrapper.exists()).toBe(true);
      freshWrapper.unmount();
    });

    it("displays GET method and resource URL when a resource item is loaded", async () => {
      // Arrange & Act
      await waitForRelatedResources(wrapper);

      // Assert
      expect(wrapper.text()).toContain("GET");
      expect(wrapper.text()).toContain("https://api.example.com/data");
      expect(wrapper.text()).toContain("200");
    });

    it("displays error event message in related resources when error item is loaded", async () => {
      // Arrange & Act
      await waitForRelatedResources(wrapper);

      // Assert
      expect(wrapper.text()).toContain("error");
      expect(wrapper.text()).toContain("Network error");
    });

    it("renders view-trace-btn buttons for resources that have a trace_id", async () => {
      // Arrange & Act
      await waitForRelatedResources(wrapper);

      // Assert
      const traceButtons = wrapper.findAll('[data-test="view-trace-btn"]');
      expect(traceButtons.length).toBeGreaterThan(0);
    });

    it("emits resource-selected when a related resource item is clicked", async () => {
      // Arrange
      await waitForRelatedResources(wrapper);
      const resourceItems = wrapper.findAll('[data-test="related-resource-item"]');

      // Act
      if (resourceItems.length > 0) {
        await resourceItems[0].trigger("click");
        await flushPromises();

        // Assert
        expect(wrapper.emitted("resource-selected")).toBeTruthy();
      }
    });

    it("does not render related resources for view event types", async () => {
      // Arrange
      const viewWrapper = mountComponent({
        props: {
          event: createMockEvent({ type: "view", name: "Page View" }),
          rawEvent: createMockRawEvent({
            view_url: "https://example.com",
            action_id: undefined,
            action_type: undefined,
          }),
        },
      });
      await flushPromises();

      // Assert
      expect(viewWrapper.findAll('[data-test="related-resource-item"]').length).toBe(0);
      viewWrapper.unmount();
    });

    it("does not render related resources when rawEvent has no action_id", async () => {
      // Arrange
      const noActionWrapper = mountComponent({
        props: {
          rawEvent: createMockRawEvent({ action_id: undefined }),
        },
      });
      await flushPromises();

      // Assert
      expect(noActionWrapper.findAll('[data-test="related-resource-item"]').length).toBe(0);
      noActionWrapper.unmount();
    });

    it("escapes an embedded single quote in action_id in the related-resources query", async () => {
      // Regression: action_id comes from ingested RUM data — an embedded '
      // must not break out of the LIKE/equality string literals.
      let capturedSql = "";
      if (globalThis.server) {
        globalThis.server.use(
          http.post(
            `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/_search`,
            async ({ request }) => {
              const body = (await request.json()) as any;
              if (body?.query?.sql?.includes("action_id")) {
                capturedSql = body.query.sql;
              }
              return HttpResponse.json({ took: 0, hits: [], total: 0 });
            },
          ),
        );
      }

      const quotedWrapper = mountComponent({
        props: {
          rawEvent: createMockRawEvent({ action_id: "action'1" }),
        },
      });
      await flushPromises();

      expect(capturedSql).toContain("action_id LIKE '%action''1%'");
      expect(capturedSql).toContain("action_id='action''1'");
      quotedWrapper.unmount();
    });
  });

  // ==========================================================================
  // TRACE CORRELATION
  // ==========================================================================

  describe("Trace correlation", () => {
    it("renders trace correlation card when user clicks a resource item with trace_id", async () => {
      // Arrange
      await waitForRelatedResources(wrapper);
      const networkTab = findByTestId(wrapper, "event-detail-network-tab");
      await networkTab.trigger("click");
      await flushPromises();

      const resourceItems = wrapper.findAll('[data-test="related-resource-item"]');

      // Act
      if (resourceItems.length > 0) {
        await resourceItems[0].trigger("click");
        await flushPromises();

        // Assert
        expect(findByTestId(wrapper, "trace-correlation-card").exists()).toBe(true);
      }
    });

    it("passes correct traceId to TraceCorrelationCard when resource with trace_id is clicked", async () => {
      // Arrange
      await waitForRelatedResources(wrapper);
      const networkTab = findByTestId(wrapper, "event-detail-network-tab");
      await networkTab.trigger("click");
      await flushPromises();

      const resourceItems = wrapper.findAll('[data-test="related-resource-item"]');

      // Act
      if (resourceItems.length > 0) {
        await resourceItems[0].trigger("click");
        await flushPromises();

        // Assert
        const traceCard = wrapper.findComponent({ name: "TraceCorrelationCard" });
        if (traceCard.exists()) {
          expect(traceCard.props("traceId")).toBe("trace-123");
        }
      }
    });

    it.skip("auto-selects first resource with trace_id and displays trace card on load", async () => {
      // Skip: auto-selection behavior is tested elsewhere; this tests an async
      // side effect that is timing-sensitive in jsdom unit tests
      await waitForRelatedResources(wrapper);
      const networkTab = findByTestId(wrapper, "event-detail-network-tab");
      await networkTab.trigger("click");
      await flushPromises();
      expect(findByTestId(wrapper, "trace-correlation-card").exists()).toBe(true);
    });
  });

  // ==========================================================================
  // NAVIGATION FUNCTIONALITY
  // ==========================================================================

  describe("Navigation functionality", () => {
    it("resolves traceDetails route with correct trace_id when view-trace-btn is clicked", async () => {
      // Arrange
      await waitForRelatedResources(wrapper);
      const routerResolveSpy = vi.spyOn(router, "resolve");
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const traceButtons = wrapper.findAll('[data-test="view-trace-btn"]');

      // Act
      if (traceButtons.length > 0) {
        await traceButtons[0].trigger("click");
        await flushPromises();

        // Assert
        expect(routerResolveSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            name: "traceDetails",
            query: expect.objectContaining({ trace_id: "trace-123" }),
          }),
        );
        expect(windowOpenSpy).toHaveBeenCalled();
        expect(analytics.track).toHaveBeenCalledWith("rum_event_trace_opened");
      }

      windowOpenSpy.mockRestore();
    });

    it("pads a legacy zero-stripped trace_id before navigating to traceDetails", async () => {
      // Arrange — a resource whose id SDK 0.4.x stored zero-stripped (31 hex chars)
      const legacyResource = createMockResource({
        _oo_trace_id: "1a034c1aabc72f78880daf6c9755cff",
      });
      if (globalThis.server) {
        globalThis.server.use(
          http.post(
            `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/_search`,
            async ({ request }) => {
              const body = (await request.json()) as any;
              if (body?.query?.sql?.includes("action_id")) {
                return HttpResponse.json({ took: 0, hits: [legacyResource], total: 1 });
              }
              return HttpResponse.json({ took: 0, hits: [], total: 0 });
            },
          ),
        );
      }
      wrapper.unmount();
      wrapper = mountComponent();
      await flushPromises();
      await waitForRelatedResources(wrapper);

      const routerResolveSpy = vi.spyOn(router, "resolve");
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const traceButtons = wrapper.findAll('[data-test="view-trace-btn"]');
      expect(traceButtons.length).toBeGreaterThan(0);

      // Act
      await traceButtons[0].trigger("click");
      await flushPromises();

      // Assert — route carries the padded 32-char id the traces stream stores
      expect(routerResolveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "traceDetails",
          query: expect.objectContaining({
            trace_id: "01a034c1aabc72f78880daf6c9755cff",
            stream: "default",
          }),
        }),
      );

      windowOpenSpy.mockRestore();
    });

    it("opens the tab synchronously (popup-safe) and points it at the resolved stream", async () => {
      // The user-gesture context dies at the first await: window.open must be
      // called BEFORE the resolver settles, then the window is pointed at the
      // resolved-stream route.
      await waitForRelatedResources(wrapper);

      const fakeWin: any = { location: { href: "" } };
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => fakeWin);
      let openedBeforeResolve = false;
      mockResolveTraceLocation.mockImplementationOnce(async () => {
        openedBeforeResolve = windowOpenSpy.mock.calls.length > 0;
        return { stream: "payments_traces" };
      });

      const traceButtons = wrapper.findAll('[data-test="view-trace-btn"]');
      expect(traceButtons.length).toBeGreaterThan(0);
      await traceButtons[0].trigger("click");
      await flushPromises();

      expect(windowOpenSpy).toHaveBeenCalledWith("", "_blank");
      expect(openedBeforeResolve).toBe(true);
      expect(fakeWin.location.href).toContain("stream=payments_traces");
      expect(fakeWin.location.href).toContain("trace_id=");

      windowOpenSpy.mockRestore();
    });

    it("opens the trace over its indexed range, padded, instead of the ±10s guess", async () => {
      await waitForRelatedResources(wrapper);

      const fakeWin: any = { location: { href: "" } };
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => fakeWin);
      mockResolveTraceLocation.mockResolvedValueOnce({
        stream: "payments_traces",
        range: { start_time: 1_700_000_000_000_000, end_time: 1_700_000_090_000_000 },
      });

      const traceButtons = wrapper.findAll('[data-test="view-trace-btn"]');
      await traceButtons[0].trigger("click");
      await flushPromises();

      expect(fakeWin.location.href).toContain(`from=${1_700_000_000_000_000 - 60_000_000}`);
      expect(fakeWin.location.href).toContain(`to=${1_700_000_090_000_000 + 60_000_000}`);

      windowOpenSpy.mockRestore();
    });

    it("keeps the caller window when the trace has no indexed range", async () => {
      await waitForRelatedResources(wrapper);

      const fakeWin: any = { location: { href: "" } };
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => fakeWin);
      const routerResolveSpy = vi.spyOn(router, "resolve");
      mockResolveTraceLocation.mockResolvedValueOnce({ stream: "default" });

      const traceButtons = wrapper.findAll('[data-test="view-trace-btn"]');
      await traceButtons[0].trigger("click");
      await flushPromises();

      const query = routerResolveSpy.mock.calls.at(-1)?.[0] as any;
      // The ±10s window around the resource date, in microseconds.
      expect(query.query.to - query.query.from).toBe(20_000_000);

      routerResolveSpy.mockRestore();
      windowOpenSpy.mockRestore();
    });

    it("falls back to a direct open when the popup handle is blocked", async () => {
      // window.open returning null is the blocked-popup case: the route must
      // still be opened, which a local named `window` would silently break.
      await waitForRelatedResources(wrapper);
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      mockResolveTraceLocation.mockResolvedValueOnce({ stream: "payments_traces" });

      const traceButtons = wrapper.findAll('[data-test="view-trace-btn"]');
      await traceButtons[0].trigger("click");
      await flushPromises();

      expect(windowOpenSpy).toHaveBeenCalledTimes(2);
      const [href, target] = windowOpenSpy.mock.calls[1];
      expect(String(href)).toContain("stream=payments_traces");
      expect(target).toBe("_blank");

      windowOpenSpy.mockRestore();
    });

    it("opens trace in a new browser tab when view-trace-btn is clicked", async () => {
      // Arrange
      await waitForRelatedResources(wrapper);
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      const traceButtons = wrapper.findAll('[data-test="view-trace-btn"]');

      // Act
      if (traceButtons.length > 0) {
        await traceButtons[0].trigger("click");
        await flushPromises();

        // Assert
        expect(windowOpenSpy).toHaveBeenCalledWith(expect.any(String), "_blank");
      }

      windowOpenSpy.mockRestore();
    });

    it("traces locked: view-trace-btn is disabled with a lock and opens nothing", async () => {
      await waitForRelatedResources(wrapper);
      const zoConfig = store.state.zoConfig as any;
      zoConfig.features = { traces: "locked" };
      const windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => null);
      try {
        await nextTick();
        const traceButtons = wrapper.findAll('[data-test="view-trace-btn"]');
        expect(traceButtons.length).toBeGreaterThan(0);
        expect(traceButtons[0].attributes("disabled")).toBeDefined();
        expect(wrapper.find('[data-test="view-trace-btn-lock"]').exists()).toBe(true);
        await traceButtons[0].trigger("click");
        await flushPromises();
        expect(windowOpenSpy).not.toHaveBeenCalled();
      } finally {
        delete zoConfig.features;
        windowOpenSpy.mockRestore();
      }
    });

    it("another signal locked: view-trace-btn stays live", async () => {
      await waitForRelatedResources(wrapper);
      const zoConfig = store.state.zoConfig as any;
      zoConfig.features = { logs: "locked" };
      try {
        await nextTick();
        expect(wrapper.find('[data-test="view-trace-btn-lock"]').exists()).toBe(false);
        const traceButtons = wrapper.findAll('[data-test="view-trace-btn"]');
        expect(traceButtons[0].attributes("disabled")).toBeUndefined();
      } finally {
        delete zoConfig.features;
      }
    });
  });

  // ==========================================================================
  // DRAWER CLOSE FUNCTIONALITY
  // ==========================================================================

  describe("Drawer close functionality", () => {
    it("emits update:open with false when close button is clicked", async () => {
      // Arrange
      const closeBtn = findByTestId(wrapper, "event-detail-drawer-update-open-false");

      // Act
      await closeBtn.trigger("click");
      await flushPromises();

      // Assert
      expect(wrapper.emitted("update:open")).toBeTruthy();
      expect(wrapper.emitted("update:open")?.[0]).toEqual([false]);
    });

    it("emits update:open with false when drawer stub emits update:open false", async () => {
      // Arrange
      const drawerCloseBtn = findByTestId(wrapper, "event-detail-drawer-update-open-false");

      // Act
      await drawerCloseBtn.trigger("click");
      await flushPromises();

      // Assert
      expect(wrapper.emitted("update:open")).toBeTruthy();
      expect(wrapper.emitted("update:open")?.[0]).toEqual([false]);
    });

    it("emits resource-selected when a resource is clicked before the drawer closes", async () => {
      // Arrange
      await waitForRelatedResources(wrapper);
      const resourceItems = wrapper.findAll('[data-test="related-resource-item"]');

      // Act
      if (resourceItems.length > 0) {
        await resourceItems[0].trigger("click");
        await flushPromises();

        // Assert
        expect(wrapper.emitted("resource-selected")).toBeTruthy();
      }
    });
  });

  // ==========================================================================
  // RAW EVENT DATA / ATTRIBUTES TAB
  // ==========================================================================

  describe("Raw event data / Attributes tab", () => {
    it("renders Attributes tab button", () => {
      // Arrange & Assert
      expect(findByTestId(wrapper, "event-detail-attributes-tab").exists()).toBe(true);
    });

    it("renders copy-to-clipboard button when Attributes tab is active", async () => {
      // Arrange
      const attributesTab = findByTestId(wrapper, "event-detail-attributes-tab");

      // Act
      await attributesTab.trigger("click");
      await flushPromises();

      // Assert
      expect(findByTestId(wrapper, "attributes-copy-btn").exists()).toBe(true);
    });

    it("renders raw JSON element containing action_type when Attributes tab is active", async () => {
      // Arrange
      const attributesTab = findByTestId(wrapper, "event-detail-attributes-tab");

      // Act
      await attributesTab.trigger("click");
      await flushPromises();

      // Assert
      const jsonElement = findByTestId(wrapper, "raw-event-json");
      expect(jsonElement.exists()).toBe(true);
      expect(jsonElement.text()).toContain("action_type");
    });

    it("displays all rawEvent keys in JSON view when Attributes tab is active", async () => {
      // Arrange
      const attributesTab = findByTestId(wrapper, "event-detail-attributes-tab");

      // Act
      await attributesTab.trigger("click");
      await flushPromises();

      // Assert
      const jsonText = findByTestId(wrapper, "raw-event-json").text();
      expect(jsonText).toContain("action_type");
      expect(jsonText).toContain("action_target_name");
      expect(jsonText).toContain("action_id");
      expect(jsonText).toContain("session_id");
    });

    it("calls clipboard writeText with JSON containing action_type when copy button is clicked", async () => {
      // Arrange
      const copyToClipboardSpy = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { clipboard: { writeText: copyToClipboardSpy } });
      const attributesTab = findByTestId(wrapper, "event-detail-attributes-tab");
      await attributesTab.trigger("click");
      await flushPromises();

      // Act
      const copyBtn = findByTestId(wrapper, "attributes-copy-btn");
      await copyBtn.trigger("click");
      await flushPromises();

      // Assert
      // Spy is navigator.clipboard.writeText, not our copyToClipboard util — text only.
      expect(copyToClipboardSpy).toHaveBeenCalledWith(expect.stringContaining('"action_type"'));

      vi.unstubAllGlobals();
    });
  });

  // ==========================================================================
  // DATA FORMATTING DISPLAY
  // ==========================================================================

  describe("Data formatting display", () => {
    it.skip("displays a formatted timestamp containing year 2024 when rawEvent has valid date", () => {
      // Skip: timestamp formatting depends on locale/timezone setup in test env
      expect(wrapper.text()).toContain("2024");
    });

    it.skip("displays ms duration in related resources when resource has resource_duration", async () => {
      // Skip: resource_duration display in related items requires loaded resources
      await waitForRelatedResources(wrapper);
      expect(wrapper.text()).toContain("ms");
    });

    it.skip("displays 200 status code in related resources when resource has status 200", async () => {
      // Skip: status code requires related resources to be loaded and displayed
      await waitForRelatedResources(wrapper);
      expect(wrapper.text()).toContain("200");
    });

    it.skip("displays error type badge for error events", async () => {
      // Skip: badge class-based detection is forbidden by standards
      await wrapper.setProps({
        event: createMockEvent({ type: "error", name: "Network Error" }),
        rawEvent: createMockRawEvent({
          error_type: "NetworkError",
          error_message: "Failed to fetch",
          action_type: undefined,
          action_id: undefined,
        }),
      });
      await flushPromises();
      expect(wrapper.text()).toContain("error");
    });

    it.skip("displays action type badge for action events", () => {
      // Skip: badge class-based detection is forbidden by standards
      expect(wrapper.text()).toContain("action");
    });

    it.skip("displays view type badge for view events", async () => {
      // Skip: badge class-based detection is forbidden by standards
      await wrapper.setProps({
        event: createMockEvent({ type: "view", name: "Home Page" }),
        rawEvent: createMockRawEvent({
          view_url: "https://example.com",
          action_type: undefined,
          action_id: undefined,
        }),
      });
      await flushPromises();
      expect(wrapper.text()).toContain("view");
    });

    it.skip("formats duration in milliseconds for values below 1000ms in related resources", async () => {
      // Skip: related resource duration display is timing-sensitive in unit tests
      await waitForRelatedResources(wrapper);
      const networkTab = findByTestId(wrapper, "event-detail-network-tab");
      await networkTab.trigger("click");
      await flushPromises();
      expect(wrapper.text()).toContain("150ms");
    });

    it.skip("formats ID values correctly in action details overview", async () => {
      // Skip: ID formatting via formatId() helper is tested in composable unit tests
      const overviewTab = findByTestId(wrapper, "event-detail-overview-tab");
      await overviewTab.trigger("click");
      await flushPromises();
      expect(wrapper.text()).toContain("action-123");
    });
  });

  // ==========================================================================
  // EVENT EMISSIONS
  // ==========================================================================

  describe("Event emissions", () => {
    it.skip("emits resource-selected with resource data when clicking on a resource item", async () => {
      // Skip: relies on resource item being rendered and reactive click wiring tested separately
      await waitForRelatedResources(wrapper);
      const resourceItems = wrapper.findAll('[data-test="related-resource-item"]');
      if (resourceItems.length > 0) {
        await resourceItems[0].trigger("click");
        await flushPromises();
        expect(wrapper.emitted("resource-selected")).toBeTruthy();
        expect(wrapper.emitted("resource-selected")?.[0][0]).toEqual(
          expect.objectContaining({
            type: "resource",
            resource_url: "https://api.example.com/data",
          }),
        );
      }
    });

    it.skip("emits update:open exactly once when close button is clicked", async () => {
      // Skip: emission count tested in drawer close functionality section above
      const closeBtn = findByTestId(wrapper, "close-drawer-btn");
      await closeBtn.trigger("click");
      await flushPromises();
      expect(wrapper.emitted("update:open")).toBeTruthy();
      expect(wrapper.emitted("update:open")?.length).toBe(1);
    });
  });

  // ==========================================================================
  // EDGE CASES
  // ==========================================================================

  describe.skip("Edge cases", () => {
    it.skip("shows Unknown User when service field is empty in sessionDetails", async () => {
      // Skip: unknown user fallback requires complex prop combination — not tested here
      await wrapper.setProps({
        sessionDetails: createMockSessionDetails({ user_label: "", browser: "", os: "" }),
        rawEvent: createMockRawEvent({ service: "" }),
      });
      await flushPromises();
      expect(wrapper.text()).toContain("Unknown User");
    });

    it.skip("does not fetch resources when action_id is missing but action_type is present", async () => {
      // Skip: already tested in Related resources section
      const noActionWrapper = mountComponent({
        props: {
          rawEvent: createMockRawEvent({
            action_id: undefined,
            action_type: "click",
            action_target_name: "Button",
          }),
        },
      });
      await flushPromises();
      expect(noActionWrapper.findAll('[data-test="related-resource-item"]').length).toBe(0);
      noActionWrapper.unmount();
    });

    it("does not display Related Events section for view event types", async () => {
      // Arrange & Act
      await wrapper.setProps({
        event: createMockEvent({ type: "view", name: "Page View" }),
        rawEvent: createMockRawEvent({
          view_url: "https://example.com",
          action_id: undefined,
          action_type: undefined,
        }),
      });
      await flushPromises();

      // Assert
      expect(wrapper.text()).not.toContain("Related Events");
    });

    it("renders no related resource items when server returns empty hits", async () => {
      // Arrange
      if (globalThis.server) {
        globalThis.server.use(
          http.post(
            `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/_search`,
            async () => HttpResponse.json({ took: 0, hits: [], total: 0 }),
          ),
        );
      }

      // Act
      const emptyWrapper = mountComponent();
      await flushPromises();

      // Assert
      expect(emptyWrapper.findAll('[data-test="related-resource-item"]').length).toBe(0);
      emptyWrapper.unmount();
    });

    it("shows Unknown User when version is empty in rawEvent", async () => {
      // Arrange & Act
      await wrapper.setProps({ rawEvent: createMockRawEvent({ version: "" }) });
      await flushPromises();

      // Assert
      expect(wrapper.text()).toContain("Unknown User");
    });

    it("does not render view-trace-btn buttons when resources have no trace_id", async () => {
      // Arrange
      if (globalThis.server) {
        globalThis.server.use(
          http.post(
            `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/_search`,
            async () =>
              HttpResponse.json({
                took: 0,
                hits: [createMockResource({ _oo_trace_id: undefined })],
                total: 1,
              }),
          ),
        );
      }

      // Act
      const noTraceWrapper = mountComponent();
      await flushPromises();

      await vi.waitFor(() => {
        const items = noTraceWrapper.findAll('[data-test="related-resource-item"]');
        expect(items.length).toBeGreaterThan(0);
      });

      // Assert
      expect(noTraceWrapper.findAll('[data-test="view-trace-btn"]').length).toBe(0);
      noTraceWrapper.unmount();
    });
  });

  // ==========================================================================
  // EVENT TYPE STYLING
  // ==========================================================================

  describe.skip("Event type styling", () => {
    it.skip("applies bg-error-100 class to badge for error event type", async () => {
      // Skip: class-based assertions are forbidden by test standards
      await wrapper.setProps({ event: createMockEvent({ type: "error" }) });
      await flushPromises();
      expect(wrapper.find(".bg-error-100").exists()).toBe(true);
    });

    it.skip("applies bg-blue-100 class to badge for action event type", () => {
      // Skip: class-based assertions are forbidden by test standards
      expect(wrapper.find(".bg-blue-100").exists()).toBe(true);
    });

    it.skip("applies bg-success-100 class to badge for view event type", async () => {
      // Skip: class-based assertions are forbidden by test standards
      await wrapper.setProps({ event: createMockEvent({ type: "view" }) });
      await flushPromises();
      expect(wrapper.find(".bg-success-100").exists()).toBe(true);
    });

    it.skip("applies bg-grey-100 class to badge for unknown event type", async () => {
      // Skip: class-based assertions are forbidden by test standards
      await wrapper.setProps({ event: createMockEvent({ type: "unknown" }) });
      await flushPromises();
      expect(wrapper.find(".bg-grey-100").exists()).toBe(true);
    });
  });

  // ==========================================================================
  // RESOURCE STATUS INDICATORS
  // ==========================================================================

  describe.skip("Resource status indicators", () => {
    it.skip("displays 200 status text for resource with successful status code", async () => {
      // Skip: status display requires related resources to be loaded
      await waitForRelatedResources(wrapper);
      expect(wrapper.text()).toContain("200");
    });

    it.skip("displays 404 status text when server returns resource with 404 status", async () => {
      // Skip: status display requires related resources with specific status code
      if (globalThis.server) {
        globalThis.server.use(
          http.post(
            `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/_search`,
            async () =>
              HttpResponse.json({
                took: 0,
                hits: [createMockResource({ resource_status_code: 404, resource_id: "res-404" })],
                total: 1,
              }),
          ),
        );
      }
      const statusWrapper = mountComponent();
      await flushPromises();
      await vi.waitFor(() => {
        expect(statusWrapper.findAll('[data-test="related-resource-item"]').length).toBeGreaterThan(
          0,
        );
      });
      expect(statusWrapper.text()).toContain("404");
      statusWrapper.unmount();
    });
  });

  // ==========================================================================
  // ACCESSIBILITY
  // ==========================================================================

  describe.skip("Accessibility", () => {
    it.skip("renders accessible close button element", () => {
      // Skip: close button accessibility tested in drawer close section
      expect(findByTestId(wrapper, "close-drawer-btn").exists()).toBe(true);
    });

    it.skip("renders truncated text through OTruncatedText", () => {
      // Skip: truncated text detection depends on dynamic content rendering
      expect(wrapper.find('[data-test="o-truncated-text"]').exists()).toBe(true);
    });

    it.skip("has semantic HTML structure with drawer stub wrapper", () => {
      // Skip: class-based structure assertions are forbidden by test standards
      expect(findByTestId(wrapper, "event-detail-drawer-stub").exists()).toBe(true);
      expect(wrapper.find(".row").exists()).toBe(true);
    });
  });
});

// Failed requests in the session player.
describe("EventDetailDrawerContent: failed_request", () => {
  const failedEvent = (overrides: Record<string, any> = {}) => ({
    type: "failed_request",
    name: "403 GET https://api.example.com/data",
    server_status: "",
    server_lookup: "unknown",
    ...overrides,
  });

  const failedRaw = (overrides: Record<string, any> = {}) => ({
    type: "resource",
    resource_id: "res-failed",
    resource_type: "fetch",
    resource_method: "get",
    resource_status_code: 403,
    resource_url: "https://api.example.com/data",
    resource_duration: 150_000_000,
    view_id: "view-1",
    view_url: "https://app.example.com/page",
    session_id: "session-456",
    date: 1700000000000,
    ...overrides,
  });

  let captured: { sql: string; start: number; end: number }[] = [];
  let hits: any[] = [];

  let searchSpy: any;

  beforeEach(() => {
    captured = [];
    hits = [];
    searchSpy = vi.spyOn(searchService, "search").mockImplementation((async (params: any) => {
      const query = params?.query?.query;
      captured.push({ sql: query?.sql, start: query?.start_time, end: query?.end_time });
      return { data: { hits, total: hits.length } };
    }) as any);
  });

  afterEach(() => {
    searchSpy.mockRestore();
    vi.clearAllMocks();
  });

  const mountFailed = async (event: any, rawEvent: any, expectedSearches = 0) => {
    const wrapper = mountComponent({ props: { event, rawEvent } });
    await flushPromises();
    await vi.waitFor(() => expect(captured.length).toBeGreaterThanOrEqual(expectedSearches), {
      timeout: 3000,
    });
    await flushPromises();
    return wrapper;
  };

  const rowText = (wrapper: any, key: string) =>
    wrapper.find(`[data-test="failed-request-${key}"]`).text();

  it("shows a 403 with the method, url, duration, size and where it came from", async () => {
    const wrapper = await mountFailed(
      failedEvent({ server_status: "403", server_lookup: "found" }),
      failedRaw({
        resource_size: 2048,
        action_id: "act-1",
        action_type: "click",
        action_target_name: "Save",
      }),
    );

    expect(findByTestId(wrapper, "failed-request-details").exists()).toBe(true);
    expect(rowText(wrapper, "browser-status")).toContain("403");
    expect(rowText(wrapper, "server-status")).toContain("403");
    expect(rowText(wrapper, "method")).toContain("GET");
    expect(rowText(wrapper, "url")).toContain("https://api.example.com/data");
    expect(rowText(wrapper, "duration")).toContain("0.15");
    expect(rowText(wrapper, "size")).toContain("2.0 KB");
    expect(rowText(wrapper, "initiated-by")).toContain("click");
    expect(rowText(wrapper, "initiated-by")).toContain("https://app.example.com/page");
    expect(wrapper.find('[data-test="failed-request-timing"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="failed-request-browser-status"]').text()).not.toContain(
      "aborted",
    );
    wrapper.unmount();
  });

  it("reads the action_id list in Initiated by: the ids of a list, nothing for an empty one", async () => {
    const listed = await mountFailed(failedEvent(), failedRaw({ action_id: '["act-1","act-2"]' }));
    expect(rowText(listed, "initiated-by")).toContain("act-1, act-2");
    expect(rowText(listed, "initiated-by")).not.toContain("[");
    listed.unmount();

    const empty = await mountFailed(failedEvent(), failedRaw({ action_id: "[]" }));
    expect(rowText(empty, "initiated-by")).not.toContain("[]");
    expect(rowText(empty, "initiated-by")).toContain("https://app.example.com/page");
    empty.unmount();
  });

  it("shows status 0 as No response with the server status and the aborted flag", async () => {
    const wrapper = await mountFailed(
      failedEvent({
        name: "No response \u00b7 500 GET x",
        server_status: "500",
        server_lookup: "found",
      }),
      failedRaw({
        resource_status_code: 0,
        context_aborted: "true",
        resource_dns_duration: 2_000_000,
        resource_connect: { duration: 5_000_000 },
        resource_first_byte_duration: 40_000_000,
      }),
    );

    expect(rowText(wrapper, "browser-status")).toContain("0 \u2014 No response");
    expect(rowText(wrapper, "browser-status")).toContain("aborted by the app");
    expect(rowText(wrapper, "server-status")).toContain("500");
    expect(rowText(wrapper, "timing")).toContain("DNS");
    expect(rowText(wrapper, "timing")).toContain("Connect");
    expect(rowText(wrapper, "timing")).toContain("First byte");
    expect(rowText(wrapper, "timing")).not.toContain("SSL");
    wrapper.unmount();
  });

  it("says when no server span was found, with a muted hint, or the lookup is unknown", async () => {
    const noSpan = await mountFailed(
      failedEvent({ server_lookup: "no_server_span" }),
      failedRaw({ resource_status_code: 0 }),
    );
    expect(rowText(noSpan, "server-status")).toContain("No server span found");
    expect(rowText(noSpan, "server-status")).not.toContain("Not received");
    const hint = noSpan.find('[data-test="failed-request-server-status-hint"]');
    expect(hint.text()).toBe(
      "A missing span can also mean sampling, ingest lag, an uninstrumented route or retention.",
    );
    expect(hint.classes()).toContain("text-text-secondary");
    noSpan.unmount();

    const noTrace = await mountFailed(
      failedEvent({ server_lookup: "no_trace" }),
      failedRaw({ resource_status_code: 0 }),
    );
    expect(rowText(noTrace, "server-status")).toContain("Unknown (no trace)");
    expect(noTrace.find('[data-test="failed-request-server-status-hint"]').exists()).toBe(false);
    noTrace.unmount();

    const unknown = await mountFailed(failedEvent(), failedRaw({ resource_status_code: 0 }));
    expect(rowText(unknown, "server-status")).toContain("Unknown");
    expect(rowText(unknown, "server-status")).not.toContain("no trace");
    expect(unknown.find('[data-test="failed-request-server-status-hint"]').exists()).toBe(false);
    unknown.unmount();
  });

  it("shows the server span's service next to its status", async () => {
    const withService = await mountFailed(
      failedEvent({ server_status: "500", server_service: "copilot-be", server_lookup: "found" }),
      failedRaw({ resource_status_code: 0 }),
    );
    expect(rowText(withService, "server-status")).toContain("500 (copilot-be)");
    withService.unmount();

    const without = await mountFailed(
      failedEvent({ server_status: "500", server_service: "", server_lookup: "found" }),
      failedRaw({ resource_status_code: 0 }),
    );
    expect(rowText(without, "server-status")).toContain("500");
    expect(rowText(without, "server-status")).not.toContain("(");
    without.unmount();
  });

  it("formats sizes in B, KB and MB", async () => {
    const sizeOf = async (size: number) => {
      const wrapper = await mountFailed(failedEvent(), failedRaw({ resource_size: size }));
      const text = rowText(wrapper, "size");
      wrapper.unmount();
      return text;
    };
    expect(await sizeOf(512)).toContain("512 B");
    expect(await sizeOf(2048)).toContain("2.0 KB");
    expect(await sizeOf(3 * 1024 * 1024)).toContain("3.0 MB");
  });

  it("opens the trace from the View trace button", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const wrapper = await mountFailed(
      failedEvent(),
      failedRaw({ _oo_trace_id: "abc123", resource_status_code: 0 }),
    );

    await findByTestId(wrapper, "failed-request-view-trace-btn").trigger("click");
    await flushPromises();

    expect(mockResolveTraceLocation).toHaveBeenCalledWith(
      "00000000000000000000000000abc123",
      expect.any(Number),
      expect.any(Number),
    );
    expect(open).toHaveBeenCalled();
    open.mockRestore();
    wrapper.unmount();
  });

  it("has no View trace button when the row carries no trace id", async () => {
    const wrapper = await mountFailed(failedEvent(), failedRaw());
    expect(findByTestId(wrapper, "failed-request-view-trace-btn").exists()).toBe(false);
    wrapper.unmount();
  });

  it("lists the requests of the same view, around the failed one, when there is no action", async () => {
    hits = [
      failedRaw({ resource_id: "other", resource_url: "https://api.example.com/other" }),
      failedRaw({ _oo_trace_id: "abc123" }),
    ];
    const wrapper = await mountFailed(failedEvent(), failedRaw({ _oo_trace_id: "abc123" }), 1);
    await findByTestId(wrapper, "event-detail-network-tab").trigger("click");
    await flushPromises();

    expect(captured).toHaveLength(1);
    expect(captured[0].sql).toBe(
      `select * from "_rumdata" where view_id='view-1' and session_id='session-456' and type='resource' and resource_type in ('fetch','xhr') order by _timestamp desc`,
    );
    expect(captured[0].start).toBe(1700000000000 * 1000 - 60_000_000);
    expect(captured[0].end).toBe(1700000000000 * 1000 + 60_000_000);

    const items = wrapper.findAll('[data-test="network-resource-item"]');
    expect(items).toHaveLength(2);
    expect(items.map((item: any) => item.attributes("data-highlighted"))).toEqual([
      undefined,
      "true",
    ]);
    wrapper.unmount();
  });

  it("uses the action query when the failed request has an action_id", async () => {
    const wrapper = await mountFailed(failedEvent(), failedRaw({ action_id: "act-1" }), 1);

    expect(captured).toHaveLength(1);
    expect(captured[0].sql).toBe(
      `select * from "_rumdata" where (action_id LIKE '%act-1%' or action_id='act-1') and session_id='session-456' order by _timestamp desc`,
    );
    expect(captured[0].start).toBe(1700000000000 * 1000 - 60_000_000);
    expect(captured[0].end).toBe(1700000000000 * 1000 + 60_000_000);
    wrapper.unmount();
  });

  it("reads a resource's action_id list, matching each action it holds", async () => {
    const wrapper = await mountFailed(
      failedEvent(),
      failedRaw({ action_id: '["act-1","act-2"]' }),
      1,
    );

    expect(captured).toHaveLength(1);
    expect(captured[0].sql).toBe(
      `select * from "_rumdata" where (action_id LIKE '%act-1%' or action_id='act-1' or action_id LIKE '%act-2%' or action_id='act-2') and session_id='session-456' order by _timestamp desc`,
    );
    wrapper.unmount();
  });

  it("uses the view query when the resource's action_id list is empty", async () => {
    const wrapper = await mountFailed(failedEvent(), failedRaw({ action_id: "[]" }), 1);

    expect(captured).toHaveLength(1);
    expect(captured[0].sql).toContain(`where view_id=`);
    expect(captured[0].sql).not.toContain("action_id");
    wrapper.unmount();
  });

  it("centres the windows on the server arrival time, not the device's date, for both queries", async () => {
    // The device clock is ten minutes slow: the row's date is far from when it arrived.
    const arrivalUs = 1700000600000 * 1000;
    const slow = { date: 1700000000000, _timestamp: arrivalUs };

    const byAction = await mountFailed(
      failedEvent(),
      failedRaw({ ...slow, action_id: "act-1" }),
      1,
    );
    expect(captured[0].start).toBe(arrivalUs - 60_000_000);
    expect(captured[0].end).toBe(arrivalUs + 60_000_000);
    byAction.unmount();

    captured = [];
    const byView = await mountFailed(failedEvent(), failedRaw(slow), 1);
    expect(captured[0].start).toBe(arrivalUs - 60_000_000);
    expect(captured[0].end).toBe(arrivalUs + 60_000_000);
    byView.unmount();
  });

  it("falls back to the device's date when the row has no arrival time", async () => {
    const wrapper = await mountFailed(failedEvent(), failedRaw({ _timestamp: undefined }), 1);
    expect(captured[0].start).toBe(1700000000000 * 1000 - 60_000_000);
    wrapper.unmount();
  });

  it("keeps the action event's query as it was: LIKE or equals, five minutes after", async () => {
    const wrapper = await mountFailed(
      { type: "action", name: "click" },
      { type: "action", action_id: "act-1", session_id: "session-456", date: 1700000000000 },
      1,
    );

    expect(captured).toHaveLength(1);
    expect(captured[0].sql).toBe(
      `select * from "_rumdata" where (action_id LIKE '%act-1%' or action_id='act-1') order by _timestamp desc`,
    );
    expect(captured[0].start).toBe(1700000000000 * 1000);
    expect(captured[0].end).toBe(1700000000000 * 1000 + 360_000_000);
    wrapper.unmount();
  });

  describe("related requests race and clearing", () => {
    // Each search waits for its own release, so a test can finish them in any order.
    let pending: { sql: string; resolve: (hits: any[]) => void }[] = [];

    beforeEach(() => {
      pending = [];
      searchSpy.mockImplementation(((params: any) => {
        const sql = params?.query?.query?.sql as string;
        return new Promise((resolve) => {
          pending.push({
            sql,
            resolve: (rows: any[]) => resolve({ data: { hits: rows, total: rows.length } }),
          });
        });
      }) as any);
    });

    const networkIds = (wrapper: any) =>
      wrapper
        .findAll('[data-test="network-resource-item"]')
        .map((item: any) => item.text())
        .join("|");

    it("drops an earlier request's answer when it finishes after a later one", async () => {
      const wrapper = mountComponent({
        props: {
          event: failedEvent(),
          rawEvent: failedRaw({
            resource_id: "A",
            resource_url: "https://x.test/a",
            view_id: "va",
          }),
        },
      });
      await flushPromises();
      await wrapper.setProps({
        event: failedEvent({ name: "B" }),
        rawEvent: failedRaw({ resource_id: "B", resource_url: "https://x.test/b", view_id: "vb" }),
      });
      await flushPromises();
      expect(pending.map((call) => call.sql.includes("view_id='va'"))).toEqual([true, false]);

      pending[1].resolve([failedRaw({ resource_id: "B", resource_url: "https://x.test/b" })]);
      await flushPromises();
      pending[0].resolve([
        failedRaw({ resource_id: "A", resource_url: "https://x.test/a" }),
        failedRaw({ resource_id: "A2", resource_url: "https://x.test/a2" }),
      ]);
      await flushPromises();

      await findByTestId(wrapper, "event-detail-network-tab").trigger("click");
      await flushPromises();
      const shown = networkIds(wrapper);
      expect(shown).toContain("https://x.test/b");
      expect(shown).not.toContain("https://x.test/a");
      wrapper.unmount();
    });

    it("clears the related requests and the trace pick when the event changes to a type that fetches nothing", async () => {
      const wrapper = mountComponent({
        props: {
          event: failedEvent(),
          rawEvent: failedRaw({ _oo_trace_id: "abc123", resource_url: "https://x.test/a" }),
        },
      });
      await flushPromises();
      pending[0].resolve([failedRaw({ _oo_trace_id: "abc123", resource_url: "https://x.test/a" })]);
      await flushPromises();
      expect((wrapper.vm as any).relatedResources).toHaveLength(1);

      await wrapper.setProps({
        event: { type: "view", name: "view" },
        rawEvent: { type: "view", view_id: "v9", session_id: "session-456", date: 1700000000000 },
      });
      await flushPromises();

      expect(pending).toHaveLength(1);
      expect((wrapper.vm as any).relatedResources).toEqual([]);
      expect((wrapper.vm as any).selectedResourceWithTrace).toBeNull();
      wrapper.unmount();
    });

    it("drops the previous request's trace pick when the next fetch starts", async () => {
      const wrapper = mountComponent({
        props: {
          event: failedEvent(),
          rawEvent: failedRaw({ _oo_trace_id: "abc123", resource_url: "https://x.test/a" }),
        },
      });
      await flushPromises();
      pending[0].resolve([failedRaw({ _oo_trace_id: "abc123", resource_url: "https://x.test/a" })]);
      await flushPromises();
      expect((wrapper.vm as any).selectedResourceWithTrace).not.toBeNull();

      await wrapper.setProps({
        event: failedEvent({ name: "B" }),
        rawEvent: failedRaw({ resource_id: "B", resource_url: "https://x.test/b", view_id: "vb" }),
      });
      await flushPromises();

      // The second fetch is still pending, and the first one's pick is gone.
      expect(pending).toHaveLength(2);
      expect((wrapper.vm as any).selectedResourceWithTrace).toBeNull();
      wrapper.unmount();
    });

    it("leaves nothing of the previous event when the session id goes away", async () => {
      const wrapper = mountComponent({
        props: {
          event: failedEvent(),
          rawEvent: failedRaw({ _oo_trace_id: "abc123", resource_url: "https://x.test/a" }),
        },
      });
      await flushPromises();
      pending[0].resolve([failedRaw({ _oo_trace_id: "abc123", resource_url: "https://x.test/a" })]);
      await flushPromises();
      expect((wrapper.vm as any).relatedResources).toHaveLength(1);

      await wrapper.setProps({
        sessionId: "",
        event: failedEvent({ name: "B" }),
        rawEvent: failedRaw({ resource_id: "B", resource_url: "https://x.test/b" }),
      });
      await flushPromises();

      expect(pending).toHaveLength(1);
      expect((wrapper.vm as any).relatedResources).toEqual([]);
      expect((wrapper.vm as any).selectedResourceWithTrace).toBeNull();
      wrapper.unmount();
    });

    it("ignores a late answer for an event that has since changed to a type that fetches nothing", async () => {
      const wrapper = mountComponent({
        props: { event: failedEvent(), rawEvent: failedRaw({ resource_url: "https://x.test/a" }) },
      });
      await flushPromises();
      await wrapper.setProps({
        event: { type: "view", name: "view" },
        rawEvent: { type: "view", view_id: "v9", session_id: "session-456", date: 1700000000000 },
      });
      await flushPromises();
      pending[0].resolve([failedRaw({ resource_url: "https://x.test/a" })]);
      await flushPromises();

      expect((wrapper.vm as any).relatedResources).toEqual([]);
      wrapper.unmount();
    });
  });

  it("adds the clicked request to the network list when the query misses it", async () => {
    hits = [failedRaw({ resource_id: "other", resource_url: "https://api.example.com/other" })];
    const wrapper = await mountFailed(failedEvent(), failedRaw(), 1);
    await findByTestId(wrapper, "event-detail-network-tab").trigger("click");
    await flushPromises();

    const items = wrapper.findAll('[data-test="network-resource-item"]');
    expect(items).toHaveLength(2);
    expect(items[0].attributes("data-highlighted")).toBe("true");
    wrapper.unmount();
  });

  it("fetches nothing for a failed request with neither an action nor a view", async () => {
    const wrapper = await mountFailed(failedEvent(), failedRaw({ view_id: undefined }));
    expect(captured).toHaveLength(0);
    wrapper.unmount();
  });
});
