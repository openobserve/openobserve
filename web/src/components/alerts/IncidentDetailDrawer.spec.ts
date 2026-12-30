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

// Mock config to enable enterprise routes - must be first before any imports
// The Logs tab of a finding looks its incident up in the AutoObserve list.
vi.mock("@/services/autoobserve", async (importOriginal) => {
  const mod = await importOriginal<{ default: Record<string, unknown> }>();
  return { ...mod, default: { ...mod.default, incidents: vi.fn() } };
});

vi.mock("@/aws-exports", () => ({
  default: {
    isEnterprise: "true",
    isCloud: "false",
  },
}));

// Mock toast
const mockToast = vi.fn();
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockToast(...args),
}));

// acknowledgeIncident (and the severity reanalysis prompt) await a confirm
// dialog that only resolves via user interaction with a rendered provider —
// unmocked, that promise never settles and every caller hangs until timeout.
const mockConfirm = vi.fn().mockResolvedValue(true);
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({
    currentDialog: { value: null },
    confirm: mockConfirm,
    handleConfirm: vi.fn(),
    handleCancel: vi.fn(),
    handleUpdateOpen: vi.fn(),
  }),
}));

const mockPromptForConsent = vi.hoisted(() => vi.fn());
vi.mock("@/composables/usePaidOverageConsent", () => ({
  isPaidOverageConsentError: (status: number, body: unknown) =>
    status === 412 &&
    typeof body === "object" &&
    body !== null &&
    "error_type" in body &&
    body.error_type === "paid_overage_consent_required",
  usePaidOverageConsent: () => ({ promptForConsent: mockPromptForConsent }),
}));

// The server clock every "x min ago" reads; a skew proves no surface reads the browser's.
const serverSkew = vi.hoisted(() => ({ ms: 0 }));
vi.mock("@/composables/useAnnouncementBanners", async (importOriginal) => {
  const actual = await importOriginal<typeof BannersModule>();
  return { ...actual, serverNowMs: () => Date.now() + serverSkew.ms };
});

const mockGetAiUsage = vi.hoisted(() => vi.fn());
vi.mock("@/services/billings", async (importOriginal) => {
  const actual = await importOriginal<typeof BillingsModule>();
  return { ...actual, default: { ...actual.default, get_ai_usage: mockGetAiUsage } };
});

vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: {} });
});

vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { getIncident: vi.fn() } });
});

vi.mock("@/services/ai_toolsets", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { list: vi.fn() } });
});

// Mock incidents service
vi.mock("@/services/incidents", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get: vi.fn(),
      updateStatus: vi.fn(),
      acknowledge: vi.fn(),
      unacknowledge: vi.fn(),
      triggerRca: vi.fn(),
      resumeRca: vi.fn(),
      cancelRca: vi.fn(),
      getRcaRun: vi.fn(),
      openRcaLiveStream: vi.fn(),
      getCorrelatedStreams: vi.fn(),
      getEvents: vi.fn(),
      updateIncident: vi.fn(),
    },
  });
});

// The panel is absent unless on-call answers, which is also the OSS and
// feature-off case — so the default here is a rejection, and only the tests
// about the panel resolve it.
vi.mock("@/composables/downtimes/useDowntimeLookup", () => ({
  useDowntimeLookup: () => ({
    downtimeOf: () => ({ name: "Deploy", current_window: { end: 1700003600000000 } }),
    nameOf: () => "Deploy",
  }),
}));

vi.mock("@/services/oncall", () => ({
  default: {
    listResponsesForIncident: vi.fn(),
    listTeams: vi.fn(),
  },
}));

// Mock service streams API
vi.mock("@/services/service_streams", () => ({
  default: {
    getSemanticGroups: vi.fn(),
  },
  buildChipDimensionsFromFilters: vi.fn(() => ({})),
  chipDimensionGroups: vi.fn(() => ({})),
}));

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import IncidentDetailDrawer from "./IncidentDetailDrawer.vue";
import type * as BillingsModule from "@/services/billings";
import type * as BannersModule from "@/composables/useAnnouncementBanners";
import incidentsService, {
  Incident,
  IncidentWithAlerts,
  IncidentAlert,
  type IncidentCorrelatedStreams,
} from "@/services/incidents";
import serviceStreamsApi, { buildChipDimensionsFromFilters } from "@/services/service_streams";
import oncallService from "@/services/oncall";
import autoobserveService from "@/services/autoobserve";
import { nextTick } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { labelRows } from "@/components/shared/ServiceNameLabel.fixtures";
import { queryClient } from "@/composables/query/queryClient";
import {
  rcaRunSummaryLive,
  rcaSteering,
  rcaSummary,
  rcaRun,
  rcaRunItem,
  rcaV1RunItem,
  rcaV1Summary,
} from "@/test/unit/fixtures/rcaThread";
import type { RcaLiveEvent } from "@/services/incidents";
import awsConfig from "@/aws-exports";
import { formatToReadable } from "@/utils/date";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import alertsService from "@/services/alerts";
import autoresolveService from "@/services/autoresolve";
import aiToolsetsService from "@/services/ai_toolsets";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { autoresolveSummary } from "@/test/unit/helpers/alertAutoResolve";
import { firingAlertsQuery } from "@/services/alerts.queries";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import IncidentResolveDialog from "./incidentDetail/header/IncidentResolveDialog.vue";
import { DEFAULT_INCIDENT_TABS } from "./incidentDetail/incidentTabs";
import { DateTime } from "luxon";
import { incidentAge, unfoldDuration } from "@/utils/incidents/incidentUnfold";
import { overviewLanes, overviewPeak } from "@/utils/incidents/incidentOverview";

// Test data factory
const createIncident = (overrides: Partial<Incident> = {}): Incident => ({
  id: overrides.id || "incident-1",
  org_id: overrides.org_id || "org-1",
  key_type: overrides.key_type || "key-1",
  status: overrides.status || "open",
  severity: overrides.severity || "P1",
  title: overrides.title || "Test Incident",
  group_values: overrides.group_values || { service: "test-service" },
  alert_count: overrides.alert_count !== undefined ? overrides.alert_count : 5,
  first_alert_at: overrides.first_alert_at || 1700000000000000,
  last_alert_at: overrides.last_alert_at || 1700000000000000,
  resolved_at: overrides.resolved_at,
  created_at: overrides.created_at || 1700000000000000,
  updated_at: overrides.updated_at || 1700000000000000,
  topology_context: overrides.topology_context,
  muted_by_downtime_id: overrides.muted_by_downtime_id,
  rca: overrides.rca ?? null,
});

const createIncidentWithAlerts = (
  overrides: Partial<IncidentWithAlerts> = {},
): IncidentWithAlerts => ({
  ...createIncident(overrides),
  alerts: overrides.alerts || [],
  triggers: overrides.triggers || [],
});

const createAlert = (overrides: Partial<IncidentAlert> = {}): IncidentAlert => ({
  incident_id: overrides.incident_id || "incident-1",
  alert_id: overrides.alert_id || "alert-1",
  alert_name: overrides.alert_name || "Test Alert",
  alert_fired_at: overrides.alert_fired_at || 1700000000000000,
  correlation_reason: overrides.correlation_reason || "service_discovery",
  created_at: overrides.created_at || 1700000000000000,
});

/** One live stream the drawer opened; the test drives it. */
interface Connection {
  runId: string | null;
  emit: (event: RcaLiveEvent) => void;
}

const connections: Connection[] = [];

/** What the service answers when nothing correlates. */
const noStreams: IncidentCorrelatedStreams = {
  serviceName: "unknown",
  matchedDimensions: {},
  additionalDimensions: {},
  logStreams: [],
  metricStreams: [],
  traceStreams: [],
  correlationData: null,
};

/** Menus drawn open, so a test can pick an item. */
const menuStubs = {
  ODropdown: { template: "<div><slot name='trigger' /><slot /></div>" },
  ODropdownItem: {
    emits: ["select"],
    template: "<button v-bind='$attrs' @click=\"$emit('select')\"><slot /></button>",
  },
};

describe("IncidentDetailDrawer.vue", () => {
  let wrapper: VueWrapper<any>;

  const createWrapper = async (
    props = {},
    storeOverrides = {},
    incidentId?: string | null,
    stubs: Record<string, unknown> = {},
  ) => {
    // Update store state with overrides
    if (storeOverrides && Object.keys(storeOverrides).length > 0) {
      Object.assign(store.state, storeOverrides);
    }

    // Set incident ID in router params if provided (changed from query to params)
    if (incidentId) {
      // Set route params directly to avoid async router.push hanging
      router.currentRoute.value = {
        ...router.currentRoute.value,
        params: { id: incidentId },
        name: "incidentDetail",
      } as any;
    }

    return mount(IncidentDetailDrawer, {
      props: {
        ...props,
      },
      global: {
        plugins: [i18n, store, router],
        stubs: {
          SREChat: true,
          // Use custom stubs that accept props so we can test them
          TelemetryCorrelationDashboard: {
            name: "TelemetryCorrelationDashboard",
            template: '<div class="telemetry-stub"></div>',
            props: [
              "mode",
              "externalActiveTab",
              "serviceName",
              "displayServiceName",
              "serviceDisplay",
              "matchedDimensions",
              "additionalDimensions",
              "matchedSetId",
              "chipDimensions",
              "logStreams",
              "metricStreams",
              "traceStreams",
              "timeRange",
              "hideDimensionFilters",
            ],
          },
          CorrelatedLogsTable: {
            name: "CorrelatedLogsTable",
            template: '<div class="logs-stub"></div>',
            props: [
              "serviceName",
              "sourceStream",
              "sourceType",
              "hideViewRelatedButton",
              "hideDimensionFilters",
              "matchedDimensions",
              "availableDimensions",
              "additionalDimensions",
              "logStreams",
              "ftsFields",
              "timeRange",
              "hideSearchTermActions",
            ],
            emits: ["sendToAiChat"],
          },
          ...stubs,
        },
      },
    });
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    store.state.zoConfig.incidents_rca_enabled = true;

    // Reset store state
    store.state.selectedOrganization = {
      label: "default Organization",
      id: 159,
      identifier: "default",
      user_email: "example@gmail.com",
      subscription_type: "",
    };
    store.state.theme = "light";

    // Default mock implementation
    (incidentsService.get as any).mockResolvedValue({
      data: createIncidentWithAlerts({
        id: "1",
        status: "open",
        severity: "P1",
        triggers: [
          createAlert({ alert_id: "alert-1", alert_name: "High CPU" }),
          createAlert({ alert_id: "alert-2", alert_name: "Memory Alert" }),
        ],
      }),
    });

    (incidentsService.updateStatus as any).mockResolvedValue({
      data: { status: "acknowledged" },
    });
    (incidentsService.acknowledge as any).mockResolvedValue({
      data: { status: "acknowledged" },
    });
    (incidentsService.unacknowledge as any).mockResolvedValue({ data: { status: "open" } });

    (incidentsService.triggerRca as any).mockResolvedValue({
      data: { message: "started", run_id: "run-1" },
    });

    vi.mocked(incidentsService.getRcaRun).mockImplementation((_org, _id, runId) =>
      Promise.resolve({
        data: { run_id: runId, report: `## Root Cause Analysis\n\nReport of ${runId}` },
      } as never),
    );

    // The stream stays open until the test unmounts; tests push events into it.
    connections.length = 0;
    vi.mocked(incidentsService.openRcaLiveStream).mockImplementation(
      (_org, _id, runId, { onEvent }) => {
        connections.push({ runId, emit: onEvent });
        return new Promise<{ ended: boolean }>(() => {});
      },
    );
    vi.mocked(incidentsService.cancelRca).mockResolvedValue({
      data: { run_id: "run-2", cancelled: true },
    } as never);

    (incidentsService.getEvents as any).mockResolvedValue({
      data: { events: [] },
    });

    (incidentsService.updateIncident as any).mockResolvedValue({
      data: { severity: "P2" },
    });

    (oncallService.listResponsesForIncident as any).mockRejectedValue(new Error("off"));
    (oncallService.listTeams as any).mockRejectedValue(new Error("off"));

    // Mock service streams API
    (serviceStreamsApi.getSemanticGroups as any).mockResolvedValue({
      data: [],
    });
  });

  afterEach(() => {
    serverSkew.ms = 0;
    delete store.state.zoConfig.autoobserve_context_enabled;
    delete store.state.zoConfig.autoobserve_next_step_enabled;
    if (wrapper) {
      wrapper.unmount();
    }
  });

  describe("Incident Details Loading", () => {
    it("should load incident details successfully", async () => {
      const mockIncident = createIncidentWithAlerts({
        id: "test-123",
        title: "Test Incident",
        status: "open",
        severity: "P1",
      });

      (incidentsService.get as any).mockResolvedValue({
        data: mockIncident,
      });

      wrapper = await createWrapper({}, {}, "test-123");

      await nextTick();
      await flushPromises();

      expect(wrapper.vm.incidentDetails).toBeTruthy();
      expect(wrapper.vm.incidentDetails.id).toBe("test-123");
      expect(wrapper.vm.incidentDetails.title).toBe("Test Incident");
    });

    it("shows the license empty state when the load is license-denied", async () => {
      (incidentsService.get as any).mockRejectedValue({
        response: { status: 403, data: { code: 40001, error_detail: "incidents" } },
      });
      wrapper = await createWrapper({}, {}, "test-123");
      await flushPromises();
      expect(wrapper.find('[data-test="incident-detail-license-denied"]').text()).toContain(
        "incidents",
      );
    });

    it("shows no Alert Triggers count until the incident has loaded", async () => {
      let resolveIncident: (value: any) => void = () => {};
      (incidentsService.get as any).mockReturnValue(
        new Promise((resolve) => {
          resolveIncident = resolve;
        }),
      );
      wrapper = await createWrapper({}, {}, "test-123");
      await nextTick();
      const count = () => wrapper.find('[data-test="incident-alert-triggers-count"]');

      expect(count().exists()).toBe(false);

      resolveIncident({
        data: createIncidentWithAlerts({
          id: "test-123",
          triggers: [createAlert({ alert_id: "a1" }), createAlert({ alert_id: "a2" })],
        }),
      });
      await flushPromises();
      await flushPromises();
      await nextTick();

      expect(count().text()).toBe("2");
    });

    it("should handle API error during load", async () => {
      (incidentsService.get as any).mockRejectedValue(new Error("API Error"));

      wrapper = await createWrapper({}, {}, "test-123");

      await nextTick();
      await flushPromises();

      // The error is handled internally, incident details remain null
      expect(wrapper.vm.incidentDetails).toBeNull();
    });

    it.each([
      [404, "incident-detail-not-found"],
      [403, "incident-detail-no-access"],
      [500, "incident-detail-load-error"],
    ])("says why the page has no incident: %s", async (status, dataTest) => {
      vi.mocked(incidentsService.get).mockRejectedValue({ response: { status, data: {} } });
      wrapper = await createWrapper({}, {}, "test-123");
      await flushPromises();

      expect(wrapper.find(`[data-test="${dataTest}"]`).exists()).toBe(true);
    });
  });

  describe("header live state and the Analysis tab's inputs", () => {
    const MIN = 60_000_000;
    const t0 = 1700000000000000;
    const listAlerts = vi.fn();
    const original = alertsService.listByFolderId;
    beforeEach(() => {
      listAlerts.mockReset().mockResolvedValue({ data: { list: [] } });
      Object.assign(alertsService, { listByFolderId: listAlerts });
    });
    afterEach(() => Object.assign(alertsService, { listByFolderId: original }));

    // An alert-list row whose last firing was `ago` minutes before `now`.
    const alertRow = (alert_id: string, ago: number, now: number, enabled = true) => ({
      alert_id,
      name: alert_id,
      enabled,
      last_satisfied_at: now - ago * MIN,
      trigger_condition: { frequency: 5, silence: 30 },
    });
    const mountWith = async (
      triggers: IncidentAlert[],
      over: Partial<IncidentWithAlerts> = {},
      stubs: Record<string, unknown> = {},
    ) => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "test-123", triggers, ...over }),
      });
      wrapper = await createWrapper({}, {}, "test-123", stubs);
      await flushPromises();
      await flushPromises();
      await nextTick();
    };
    const openTab = async (tab: string, view = "analysis") => {
      wrapper.vm.activeTab = tab;
      wrapper.vm.analysisView = view;
      await flushPromises();
      await nextTick();
    };
    const analysis = () => wrapper.findComponent({ name: "IncidentRCAAnalysis" });
    const tooltips = () =>
      wrapper.findAllComponents(OTooltip).map((c) => String(c.props("content")));
    const twoAlerts = [
      createAlert({ alert_id: "a1", alert_fired_at: t0 }),
      createAlert({ alert_id: "a1", alert_fired_at: t0 }),
      createAlert({ alert_id: "a1", alert_fired_at: t0 + 5 * MIN }),
      createAlert({ alert_id: "a2", alert_fired_at: t0 + MIN }),
    ];

    const manyFirings = Array.from({ length: 1234 }, (_, i) =>
      createAlert({ alert_fired_at: t0 + i }),
    );
    it.each([
      ["repeated rows", twoAlerts, "3 firings · 2 alerts", "2"],
      ["one firing", [twoAlerts[0]], "1 firing · 1 alert", "1"],
      ["many rows", manyFirings, "1,234 firings · 1 alert", "1"],
    ])(
      "counts distinct firings and alerts, the tab badge the alerts: %s",
      async (_c, rows, chip, badge) => {
        await mountWith(rows);
        expect(wrapper.get('[data-test="incident-detail-firings-chip"]').text()).toBe(chip);
        expect(wrapper.get('[data-test="incident-alert-triggers-count"]').text()).toBe(badge);
      },
    );

    it.each([
      ["one of two firing", { a1: 12, a2: 180 }, [], "1 of 2 alerts firing now"],
      ["none firing", { a1: 0, a2: 600 }, ["a1"], "Quiet now"],
      ["one not in the alert list", { a1: 0 }, ["a1"], "1 of 2 alerts quiet now"],
    ])(
      "says how many alerts fire now, with the last firing's age: %s",
      async (_c, ages, disabled, chip) => {
        const now = Date.now() * 1000;
        const rows = Object.entries(ages).map(([id, ago]) =>
          alertRow(id, ago, now, !disabled.includes(id)),
        );
        listAlerts.mockResolvedValue({ data: { list: rows } });
        await mountWith(twoAlerts);
        expect(wrapper.get('[data-test="incident-detail-live-chip"]').text()).toBe(chip);
        expect(tooltips().some((c) => c.startsWith("Last firing in this incident"))).toBe(true);
      },
    );

    it("shows no live chip on a resolved incident", async () => {
      await mountWith(twoAlerts, { status: "resolved" });
      expect(wrapper.find('[data-test="incident-detail-live-chip"]').exists()).toBe(false);
    });

    it("hands the Analysis tab the firings, its alerts' state now and the incident's events, fetched once", async () => {
      const now = Date.now() * 1000;
      const events = [{ timestamp: now - MIN, type: "Acknowledged", data: { user_id: "sam" } }];
      (incidentsService.getEvents as any).mockResolvedValue({ data: { events } });
      listAlerts.mockResolvedValue({ data: { list: [alertRow("a1", 2, now)] } });
      const triggers = [
        createAlert({ alert_id: "a1", alert_fired_at: now - 20 * MIN }),
        createAlert({ alert_id: "a2", alert_fired_at: now - 10 * MIN }),
      ];
      await mountWith(triggers, {});
      await openTab("incidentAnalysis");

      expect(analysis().props("firings")).toEqual(triggers);
      expect(analysis().props("alertsNow")).toEqual({
        firing: 1,
        quiet: 0,
        unknown: 1,
        total: 2,
        lastFiring: now - 10 * MIN,
      });
      expect(analysis().props("incidentEvents")).toEqual(events);
      expect(incidentsService.getEvents).toHaveBeenCalledTimes(1);
    });

    it("preserves the header and Analysis live state when a cached refresh fails", async () => {
      const now = Date.now() * 1000;
      listAlerts.mockResolvedValue({ data: { list: [alertRow("a1", 2, now)] } });
      await mountWith([createAlert({ alert_id: "a1", alert_fired_at: now - MIN })]);
      await openTab("incidentAnalysis");
      const facts = analysis().props("alertsNow");
      const chip = () => wrapper.get('[data-test="incident-detail-live-chip"]').text();
      const previous = chip();
      listAlerts.mockRejectedValue(new Error("refresh unavailable"));
      await queryClient.refetchQueries({ queryKey: firingAlertsQuery("default").queryKey });
      await flushPromises();
      expect(analysis().props("alertsNow")).toEqual(facts);
      expect(chip()).toBe(previous);
    });

    it("refreshes live alert state on Analysis and Report until resolved or unmounted", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      try {
        listAlerts.mockResolvedValue({ data: { list: [alertRow("a1", 0, Date.now() * 1000)] } });
        await mountWith([createAlert({ alert_id: "a1" })]);
        for (const view of ["analysis", "report"]) {
          await openTab("incidentAnalysis", view);
          const calls = listAlerts.mock.calls.length;
          listAlerts.mockResolvedValue({ data: { list: [] } });
          await vi.advanceTimersByTimeAsync(30_000);
          await flushPromises();
          expect(listAlerts.mock.calls.length).toBe(calls + 1);
          expect(analysis().props("alertsNow")).toMatchObject({ firing: 0 });
        }
        visibility.mockReturnValue("hidden");
        const calls = listAlerts.mock.calls.length;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(listAlerts).toHaveBeenCalledTimes(calls);
        visibility.mockReturnValue("visible");
        wrapper.vm.incidentDetails.status = "resolved";
        await nextTick();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(listAlerts).toHaveBeenCalledTimes(calls);
        wrapper.unmount();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(listAlerts).toHaveBeenCalledTimes(calls);
      } finally {
        visibility.mockRestore();
        vi.useRealTimers();
      }
    });

    it("leaves the alerts' state unknown while the alert list loads or fails", async () => {
      listAlerts.mockRejectedValue(new Error("down"));
      await mountWith([createAlert({ alert_id: "a1" })]);
      await openTab("incidentAnalysis");
      expect(analysis().props("alertsNow")).toBeNull();
    });

    it("gives the header the age on the server clock", async () => {
      serverSkew.ms = -6 * 60 * 60_000;
      const serverNow = (Date.now() + serverSkew.ms) * 1000;
      listAlerts.mockResolvedValue({ data: { list: [alertRow("a1", 3, serverNow)] } });
      const drawerStub = {
        props: ["open"],
        template: "<div v-if='open'><slot name='header' /><slot /><slot name='footer' /></div>",
      };
      await mountWith(
        [
          createAlert({ alert_id: "a1", alert_fired_at: serverNow - 20 * MIN }),
          createAlert({ alert_id: "a1", alert_fired_at: serverNow - 3 * MIN }),
        ],
        {},
        { ODrawer: drawerStub },
      );
      expect(tooltips()).toContain("Last firing in this incident 3 min ago");
      expect(wrapper.get('[data-test="incident-detail-live-chip"]').text()).toBe(
        "1 of 1 alert firing now",
      );
    });
  });

  describe("Status Update Actions", () => {
    const click = async (id: string) => {
      await wrapper.get(`[data-test="${id}"]`).trigger("click");
      await flushPromises();
    };
    const resolveDialog = () => wrapper.findComponent(IncidentResolveDialog);

    beforeEach(async () => {
      wrapper = await createWrapper({}, {}, "1");

      await nextTick();
      await flushPromises();
    });

    it("should acknowledge incident through the one-ack route", async () => {
      await wrapper.vm.acknowledgeIncident();

      expect(incidentsService.acknowledge).toHaveBeenCalledWith("default", "1");
    });

    it("clears the acknowledged-by header after Unacknowledge", async () => {
      wrapper.vm.incidentDetails.status = "acknowledged";
      wrapper.vm.incidentDetails.acknowledged_by = "ana@acme.io";
      (incidentsService.unacknowledge as any).mockResolvedValue({
        data: { status: "open", acknowledged_by: null, acknowledged_at: null },
        ack: { changed: true },
      });
      await wrapper.vm.reopenIncident();
      await flushPromises();
      expect(wrapper.vm.incidentDetails.acknowledged_by).toBeNull();
      expect(mockToast.mock.calls.at(-1)?.[0]).toMatchObject({ variant: "success" });
    });

    it("keeps a successful acknowledge when the incident could not be read back", async () => {
      (incidentsService.acknowledge as any).mockResolvedValue({
        ack: { changed: true, acks: [], other_groups_unacked: 0 },
      });
      mockToast.mockClear();
      await wrapper.vm.acknowledgeIncident();
      await flushPromises();
      expect(mockToast.mock.calls.at(-1)?.[0]).toMatchObject({ variant: "success" });
    });

    it("reloads the incident when the write's read-back failed", async () => {
      (incidentsService.acknowledge as any).mockResolvedValue({
        ack: { changed: true, acks: [], other_groups_unacked: 0 },
      });
      vi.mocked(incidentsService.get).mockClear();
      await wrapper.vm.acknowledgeIncident();
      await flushPromises();
      expect(incidentsService.get).toHaveBeenCalledWith("default", "1");
    });

    it("toasts who was faster when the acknowledge changed nothing", async () => {
      (incidentsService.acknowledge as any).mockResolvedValue({
        data: { status: "acknowledged", acknowledged_by: "ana@acme.io" },
        ack: {
          changed: false,
          acks: [
            {
              group_key: "",
              firing_started_at: 1,
              acked_by: "ana@acme.io",
              acked_at: 1,
              ack_source: "incident",
            },
          ],
          other_groups_unacked: 0,
        },
      });
      mockToast.mockClear();
      await wrapper.vm.acknowledgeIncident();
      await flushPromises();
      expect(mockToast.mock.calls.at(-1)?.[0]).toEqual({
        variant: "info",
        message: "Already acknowledged by ana@acme.io",
      });
    });

    it("offers Unacknowledge in the More menu of an acknowledged incident", async () => {
      wrapper.unmount();
      wrapper = await createWrapper({}, {}, "1", menuStubs);
      await flushPromises();
      expect(wrapper.find('[data-test="incident-more-unacknowledge"]').exists()).toBe(false);

      wrapper.vm.incidentDetails.status = "acknowledged";
      await nextTick();
      const item = wrapper.get('[data-test="incident-more-unacknowledge"]');
      expect(item.text()).toContain("Unacknowledge");
      await item.trigger("click");
      await flushPromises();
      expect(incidentsService.unacknowledge).toHaveBeenCalledWith("default", "1");
      expect(incidentsService.updateStatus).not.toHaveBeenCalled();
    });

    it("should resolve incident", async () => {
      vi.mocked(incidentsService.resolve).mockResolvedValue({
        data: { status: "resolved" },
      } as never);
      await click("incident-detail-resolve");
      resolveDialog().vm.$emit("resolve", {
        cause: "config_change_or_deploy",
        note: "rolled back",
      });
      await flushPromises();

      expect(incidentsService.resolve).toHaveBeenCalledTimes(1);
      expect(incidentsService.resolve).toHaveBeenCalledWith("default", "1", {
        cause: "config_change_or_deploy",
        note: "rolled back",
      });
      expect(wrapper.vm.incidentDetails.status).toBe("resolved");
    });

    it("should reopen incident", async () => {
      // Change status to resolved first
      wrapper.vm.incidentDetails.status = "resolved";

      await wrapper.vm.reopenIncident();

      expect(incidentsService.updateStatus).toHaveBeenCalledWith("default", "1", "open");
    });

    it("Resolve asks first and changes nothing when cancelled", async () => {
      await click("incident-detail-resolve");
      expect(resolveDialog().props("open")).toBe(true);
      expect(resolveDialog().findComponent({ name: "ODialog" }).props("title")).toBe(
        "Resolve incident?",
      );

      resolveDialog().vm.$emit("update:open", false);
      await flushPromises();
      expect(resolveDialog().props("open")).toBe(false);
      expect(incidentsService.resolve).not.toHaveBeenCalled();
      expect(incidentsService.updateStatus).not.toHaveBeenCalled();
    });

    it("Reopen asks first and changes nothing when cancelled", async () => {
      mockConfirm.mockResolvedValueOnce(false);
      wrapper.vm.incidentDetails.status = "resolved";
      await nextTick();
      await click("incident-detail-reopen");

      expect(mockConfirm).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Reopen incident?" }),
      );
      expect(incidentsService.updateStatus).not.toHaveBeenCalled();
    });

    it("a reopen drops the cleared resolve and acknowledgement", async () => {
      wrapper.vm.incidentDetails.status = "resolved";
      wrapper.vm.incidentDetails.resolved_at = 1700000000000000;
      wrapper.vm.incidentDetails.acknowledged_by = "ana@example.com";
      vi.mocked(incidentsService.updateStatus).mockResolvedValueOnce({
        data: { status: "open", resolved_at: null, acknowledged_by: null, acknowledged_at: null },
      } as never);

      await wrapper.vm.reopenIncident();

      expect(incidentsService.updateStatus).toHaveBeenCalledWith("default", "1", "open");
      expect(wrapper.vm.incidentDetails.status).toBe("open");
      expect(wrapper.vm.incidentDetails.resolved_at).toBeUndefined();
      expect(wrapper.vm.incidentDetails.acknowledged_by).toBeNull();
    });

    it("should show success notification on status update", async () => {
      mockToast.mockClear();

      await wrapper.vm.acknowledgeIncident();

      expect(mockToast).toHaveBeenCalled();
      const call = mockToast.mock.calls[0][0];
      expect(call.variant).toBe("success");
    });

    it("should handle status update error", async () => {
      mockToast.mockClear();
      (incidentsService.acknowledge as any).mockRejectedValue(new Error("Update failed"));

      await wrapper.vm.acknowledgeIncident();

      expect(mockToast).toHaveBeenCalled();
      const call = mockToast.mock.calls[0][0];
      expect(call.variant).toBe("error");
    });

    it("should update local incident state on success", async () => {
      (incidentsService.updateStatus as any).mockResolvedValue({
        data: { status: "acknowledged", updated_at: 1700000001000000 },
      });

      await wrapper.vm.acknowledgeIncident();

      expect(wrapper.vm.incidentDetails.status).toBe("acknowledged");
    });

    it("should not update status when no incident loaded", async () => {
      wrapper.vm.incidentDetails = null;

      await wrapper.vm.acknowledgeIncident();

      expect(incidentsService.updateStatus).not.toHaveBeenCalled();
    });
  });

  describe("RCA Functionality", () => {
    beforeEach(async () => {
      wrapper = await createWrapper({}, {}, "1");

      await nextTick();
      await flushPromises();
    });

    it("should trigger RCA analysis on the spawned path", async () => {
      await wrapper.vm.analysis.rca.trigger();

      expect(incidentsService.triggerRca).toHaveBeenCalledWith(
        "default",
        "1",
        { build_on_previous: false },
        expect.objectContaining({ signal: expect.anything() }),
      );
    });

    it("should reload incident details after RCA starts", async () => {
      vi.mocked(incidentsService.get).mockClear();

      await wrapper.vm.analysis.rca.trigger();

      expect(incidentsService.get).toHaveBeenCalledWith("default", "1");
    });

    it("should handle RCA error", async () => {
      mockToast.mockClear();
      (incidentsService.triggerRca as any).mockRejectedValue(new Error("RCA failed"));

      await wrapper.vm.analysis.rca.trigger();

      const errCall = mockToast.mock.calls.find((c: any[]) => c[0].variant === "error");
      expect(errCall).toBeTruthy();
    });

    // Cloud consent prompting and the single retry are covered in useRcaTrigger.spec.ts;
    // this suite runs as a non-Cloud build, where a 412 never prompts.
    it("non-Cloud 412 shows the server message and never prompts", async () => {
      mockToast.mockClear();
      vi.mocked(incidentsService.triggerRca).mockRejectedValueOnce({
        isAxiosError: true,
        response: {
          status: 412,
          data: {
            error_type: "paid_overage_consent_required",
            message: "Investigation is not configured for this organization",
          },
        },
      });

      await wrapper.vm.analysis.rca.trigger();

      expect(incidentsService.triggerRca).toHaveBeenCalledTimes(1);
      expect(mockPromptForConsent).not.toHaveBeenCalled();
      expect(mockToast).toHaveBeenCalledWith({
        variant: "error",
        message: "Investigation is not configured for this organization",
      });
      expect(wrapper.vm.analysis.rca.triggering).toBe(false);
    });
  });

  describe("SRE Chat Integration", () => {
    beforeEach(async () => {
      wrapper = await createWrapper({}, {}, "1");

      await nextTick();
      await flushPromises();
    });

    it("reads the text of the report on display after a reload", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({
          id: "1",
          rca: {
            run_id: "run-7",
            state: "completed",
            stale: false,
            started_at: 1700000000000000,
            updated_at: 1700000000000000,
            outcome: null,
            confidence: null,
            report_format: "v2",
            summary: {
              stage: null,
              stage_index: null,
              stage_count: 0,
              steps: 0,
              tool_calls: 0,
              steered_by: [],
              unblocked_by: null,
              detail: null,
              deadline_at: null,
              previous: null,
            },
            report_run: {
              run_id: "run-7",
              subject_type: "incident",
              trigger: "manual",
              mode: "fresh",
              started_by: "a.rao@acme.io",
              state: "completed",
              started_at: 1700000000000000,
              ended_at: 1700000060000000,
              outcome: null,
              confidence: null,
              cancelled_by: null,
              error_reason: null,
              report_format: "v2",
              has_record: true,
            },
            history: [],
          },
        }),
      });
      await wrapper.vm.analysis.rca.reload();
      await flushPromises();

      expect(incidentsService.getRcaRun).toHaveBeenCalledWith("default", "1", "run-7");
      expect(wrapper.vm.analysis.rca.reportText).toContain("Report of run-7");
    });
  });

  describe("Utility Functions - Status Labels", () => {
    beforeEach(async () => {
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
    });

    it("should return status as-is for unknown status", async () => {
      wrapper.vm.incidentDetails.status = "custom-status";
      await nextTick();
      expect(wrapper.get('[data-test="incident-detail-status-chip"]').text()).toBe("custom-status");
    });
  });

  describe("Alert Details - threshold and silence", () => {
    const mountWithTriggerCondition = async (triggerCondition: Record<string, unknown>) => {
      (incidentsService.get as any).mockResolvedValue({
        data: {
          ...createIncidentWithAlerts({
            id: "test-123",
            triggers: [createAlert({ alert_id: "a1" })],
          }),
          alerts: [{ id: "a1", name: "cpu_high", trigger_condition: triggerCondition }],
        },
      });
      wrapper = await createWrapper({}, {}, "test-123");
      await flushPromises();
      wrapper.vm.activeTab = "alertTriggers";
      await flushPromises();
    };

    const detailValue = (field: "threshold" | "silence") =>
      wrapper.get(`[data-test="incident-alert-${field}"]`).text().replace(/\s+/g, " ").trim();

    it("renders a silence of 0 as 0 min and a threshold of 0 as 0", async () => {
      await mountWithTriggerCondition({ operator: ">=", threshold: 0, period: 5, silence: 0 });

      expect(detailValue("silence")).toBe("0 min");
      expect(detailValue("threshold")).toBe(">= 0");
    });

    it("renders a missing silence as N/A with no unit", async () => {
      await mountWithTriggerCondition({ operator: ">=", threshold: 3, period: 5 });

      expect(detailValue("silence")).toBe("N/A");
      expect(detailValue("threshold")).toBe(">= 3");
    });

    it("renders a missing threshold as N/A", async () => {
      await mountWithTriggerCondition({ operator: ">=", period: 5, silence: 30 });

      expect(detailValue("threshold")).toBe(">= N/A");
      expect(detailValue("silence")).toBe("30 min");
    });
  });

  describe("Edge Cases", () => {
    it("should handle missing topology context", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "test-123", topology_context: undefined }),
      });

      wrapper = await createWrapper({}, {}, "test-123");

      await nextTick();
      await flushPromises();

      expect(wrapper.vm.incidentDetails.topology_context).toBeUndefined();
      expect(wrapper.vm.analysis.rca.summary).toBeNull();
    });
  });

  describe("Close Functionality", () => {
    it("should navigate back to incident list on close", async () => {
      wrapper = await createWrapper();
      const pushSpy = vi.spyOn(router, "push");

      wrapper.vm.close();
      await nextTick();

      // Verify navigation to incident list
      expect(pushSpy).toHaveBeenCalledWith({
        name: "incidentList",
        query: { org_identifier: "default" },
      });
    });

    it("preserves the existing route query (e.g. page) when closing back to the list", async () => {
      wrapper = await createWrapper();
      router.currentRoute.value.query = { page: "3" } as any;
      const pushSpy = vi.spyOn(router, "push");

      wrapper.vm.close();
      await nextTick();

      expect(pushSpy).toHaveBeenCalledWith({
        name: "incidentList",
        query: { page: "3", org_identifier: "default" },
      });
      router.currentRoute.value.query = {};
    });
  });

  describe("Organization Context", () => {
    it("should use correct organization from store", async () => {
      wrapper = await createWrapper(
        {},
        { selectedOrganization: { identifier: "custom-org" } },
        "test-123",
      );

      await nextTick();
      await flushPromises();

      expect(incidentsService.get).toHaveBeenCalledWith("custom-org", "test-123");
    });

    it("writes status updates and RCA triggers to the custom organization", async () => {
      wrapper = await createWrapper(
        {},
        { selectedOrganization: { identifier: "custom-org" } },
        "test-123",
      );
      await flushPromises();

      await wrapper.vm.acknowledgeIncident();
      expect(incidentsService.acknowledge).toHaveBeenCalledWith("custom-org", expect.any(String));

      await wrapper.vm.analysis.rca.trigger();
      expect(incidentsService.triggerRca).toHaveBeenCalledWith(
        "custom-org",
        "1",
        { build_on_previous: false },
        expect.objectContaining({ signal: expect.anything() }),
      );
    });
  });

  describe("Overview: one clock, each fact once", () => {
    const MIN = 60_000_000;
    const t0 = 1700000000000000;
    const node = (alert_id: string, service_name: string) => ({
      alert_id,
      alert_name: alert_id,
      service_name,
      alert_count: 1,
      first_fired_at: t0,
      last_fired_at: t0,
    });
    const firings = (alert_id: string, count: number, from = t0) =>
      Array.from({ length: count }, (_, i) =>
        createAlert({ alert_id, alert_name: alert_id, alert_fired_at: from + i * MIN }),
      );
    const openOverview = async (
      data: Partial<IncidentWithAlerts>,
      stubs: Record<string, unknown> = {},
      storeOverrides: Record<string, unknown> = {},
    ) => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1", ...data }),
      });
      wrapper = await createWrapper({}, storeOverrides, "1", stubs);
      await flushPromises();
      wrapper.vm.activeTab = "overview";
      await flushPromises();
    };
    const overview = () => wrapper.get('[data-test="incident-overview"]');
    afterEach(() => {
      store.state.timezone = "UTC";
    });

    it.each([
      ["UTC", "Nov 14, 2023, 22:13", "Nov 14, 2023, 22:00", "UTC", "Nov 14, 2023, 23:13"],
      [
        "America/New_York",
        "Nov 14, 2023, 17:13",
        "Nov 14, 2023, 17:00",
        "EST",
        "Nov 14, 2023, 18:13",
      ],
    ])(
      "writes every time in the picked zone, %s, on Overview, Activity and Alert Triggers",
      async (zone, firstFiring, firstBucket, zoneName, mutedUntil) => {
        const clock = firstFiring.slice(-5);
        const [hour] = clock.split(":");
        vi.mocked(incidentsService.getEvents).mockResolvedValue({
          data: { events: [{ timestamp: t0, type: "Acknowledged", data: { user_id: "sam" } }] },
        } as never);
        await openOverview(
          {
            status: "resolved",
            first_alert_at: t0,
            last_alert_at: t0 + 4 * MIN,
            updated_at: t0 + 4 * MIN,
            muted_by_downtime_id: "d1",
            triggers: [...firings("a1", 2), ...firings("a2", 1, t0 + 20 * MIN)],
          },
          {},
          { timezone: zone },
        );
        expect(wrapper.get('[data-test="incident-overview-step-first"]').text()).toContain(
          firstFiring,
        );
        const peak = wrapper.get('[data-test="incident-overview-step-peak"]').text();
        expect(peak).toContain(firstFiring);
        expect(peak).not.toContain(firstBucket);
        expect(peak).toContain(String(unfoldDuration(i18n.global.t, 15 * MIN)));
        expect(peak).toContain(incidentAge(t0, Date.now() * 1000));
        expect(wrapper.get('[data-test="incident-detail-muted-banner"]').text()).toContain(
          `${mutedUntil} · `,
        );
        const axis = wrapper.get('[data-test="incident-firing-timeline-axis"]').text();
        expect(axis).toContain(`${hour}:15`);
        expect(wrapper.get('[data-test="incident-overview-alerts"]').text()).toContain(zoneName);
        wrapper.vm.activeTab = "activity";
        await flushPromises();
        const acknowledged = wrapper
          .findAll('[data-test="incident-activity-row"]')
          .find((row) => row.text().includes("sam"));
        expect(acknowledged?.get("time").text()).toBe(clock);
        wrapper.vm.activeTab = "alertTriggers";
        await flushPromises();
        const cells = wrapper.findAllComponents(OTimeCell);
        expect(cells.length).toBeGreaterThan(0);
        expect(cells.every((cell) => cell.props("timezone") === zone)).toBe(true);
      },
    );

    it("shows each fact once: no tiles, Manage box, Details card or Show Full Activity, one Timeline card", async () => {
      await openOverview({
        title: "Checkout errors",
        status: "resolved",
        first_alert_at: t0,
        last_alert_at: t0 + 32 * MIN,
        created_at: t0 + 41,
        updated_at: t0 + 32 * MIN + 52,
        triggers: [...firings("a1", 1), ...firings("a2", 3, t0 + 30 * MIN)],
      });
      const text = overview().text();
      const tr = i18n.global.t;
      for (const gone of [
        "alerts.incidents.totalAlerts",
        "alerts.incidents.uniqueAlerts",
        "alerts.incidents.incidentName",
        "alerts.incidents.manage",
        "alerts.incidents.showFullActivity",
      ]) {
        expect(text).not.toContain(tr(gone));
      }
      expect(text).not.toContain("Checkout errors");
      // Key moments tells the same firing as a story, so the facts are the tile and the Details card.
      const facts = ["step-first", "timeline"].map((key) =>
        overview().get(`[data-test="incident-overview-${key}"]`).text(),
      );
      expect(facts.join(" ").split("Nov 14, 2023, 22:13").length - 1).toBe(1);
      expect(overview().findAll('[data-test="incident-overview-timeline"]')).toHaveLength(1);
      for (const key of ["step-first", "step-peak", "step-latest", "fact-active", "fact-updated"]) {
        expect(overview().findAll(`[data-test="incident-overview-${key}"]`)).toHaveLength(1);
      }
      expect(wrapper.get('[data-test="incident-overview-step-peak"]').text()).toContain(
        "Nov 14, 2023, 22:30",
      );
      const copy = wrapper.get('[data-test="incident-overview-copy-id"]');
      expect(copy.element.tagName).toBe("BUTTON");
      expect(copy.attributes("aria-label")).toBeTruthy();
    });

    it.each([
      ["open: until now, and it grows as time passes", "open", undefined, "11 h", "12 h"],
      ["resolved: until it resolved", "resolved", 2 * 60 * MIN, "2 h", "2 h"],
    ])(
      "counts Active for from the first firing, %s",
      async (_c, status, resolvedAfter, at, later) => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
        try {
          vi.setSystemTime((t0 + 11 * 60 * MIN) / 1000);
          await openOverview({
            status: status as IncidentWithAlerts["status"],
            first_alert_at: t0,
            last_alert_at: t0,
            resolved_at: resolvedAfter === undefined ? undefined : t0 + resolvedAfter,
            triggers: firings("a1", 1),
          });
          const active = () => wrapper.get('[data-test="incident-overview-fact-active"]').text();
          expect(active()).toBe(at);
          // Jump the clock an hour and let one tick of the shared clock read it.
          vi.setSystemTime(Date.now() + 59 * 60_000);
          await vi.advanceTimersByTimeAsync(60_000);
          expect(active()).toBe(later);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it.each([
      ["spring forward", "2026-03-01T12:00", "2026-03-09T00:30", "2026-03-11T12:00", 8],
      ["fall back", "2026-10-25T12:00", "2026-11-01T23:30", "2026-11-04T12:00", 7],
    ])("buckets days at New York midnight across %s", (_c, first, probe, last, day) => {
      const us = (iso: string) =>
        DateTime.fromISO(iso, { zone: "America/New_York" }).toMillis() * 1000;
      const triggers = [first, probe, last].map((iso) =>
        createAlert({ alert_id: "a1", alert_fired_at: us(iso) }),
      );
      const model = overviewLanes(triggers, "America/New_York", us(last), false)!;
      expect(model.lanes[0].counts[day]).toBe(1);
      expect(model.lanes[0].counts[day - 1]).toBe(0);
    });

    it.each([
      [
        "the tallest bar summed across alerts, not the busiest five minutes",
        "a1:0 a1:1 a1:2 a1:60 a2:62 a1:70 a2:72",
        [60, 4],
      ],
      ["the earliest bar on a tie", "a1:0 a1:1 a2:30 a2:31", [0, 2]],
      ["no peak with one bar", "a1:0 a1:1 a1:2", null],
      ["no peak when no bar holds two firings", "a1:0 a2:30", null],
    ])("picks the Timeline's peak as %s", (_c, firings, expected) => {
      const h0 = t0 + 2800 * 1_000_000;
      const triggers = firings.split(" ").map((f) => {
        const [alert_id, minute] = f.split(":");
        return createAlert({ alert_id, alert_fired_at: h0 + Number(minute) * MIN });
      });
      const peak = overviewPeak(overviewLanes(triggers, "UTC", h0, false));
      expect(peak && [(peak.at - h0) / MIN, peak.count]).toEqual(expected);
    });

    it.each([
      ["no alert", [], [], false],
      ["one alert", firings("a1", 2), ["a1"], false],
      [
        "a few, most firings first",
        [...firings("b", 1), ...firings("a", 3), ...firings("c", 2)],
        ["a", "c", "b"],
        false,
      ],
      [
        "many, folded after five",
        ["a", "b", "c", "d", "e", "f", "g"].flatMap((id, i) => firings(id, 7 - i)),
        ["a", "b", "c", "d", "e"],
        true,
      ],
    ])("leads with one lane per alert: %s", async (_c, triggers, names, folded) => {
      await openOverview({ status: "resolved", triggers });
      const lanes = () =>
        wrapper.findAll('[data-test="incident-overview-lane-name"]').map((n) => n.text());
      expect(lanes()).toEqual(names);
      expect(wrapper.find('[data-test="incident-overview-alerts-empty"]').exists()).toBe(
        !names.length,
      );
      const more = wrapper.find('[data-test="incident-overview-lanes-more"]');
      expect(more.exists()).toBe(folded);
      if (folded) {
        await more.trigger("click");
        expect(lanes()).toHaveLength(7);
      }
    });

    it.each([
      [
        "one service, folded from its dimension",
        { service: "checkout", k8s_cluster: "prod", k8s_namespace: "shop" },
        [node("a1", "checkout"), node("a2", "checkout")],
        "1",
        2,
        "k8s:prod/shop",
        ["checkout"],
        "open",
      ],
      [
        "distinct services of the alerts",
        {},
        [node("a1", "api"), node("a2", "db"), node("a3", "unknown")],
        "2",
        0,
        null,
        ["api", "db"],
        "open",
      ],
      [
        "more than three, the rest behind and N more",
        {},
        ["api", "db", "cache", "queue"].map((svc, i) => node(`a${i}`, svc)),
        "4",
        0,
        null,
        ["api", "db", "cache", "queue"],
        "open",
      ],
      [
        "resolved after one firing, window padded like the telemetry tabs",
        { service: "checkout" },
        [node("a1", "checkout")],
        "1",
        0,
        null,
        ["checkout"],
        "resolved",
      ],
      ["no service known", { k8s_cluster: "prod" }, [], null, 1, null, [], "open"],
    ])(
      "counts services affected: %s",
      async (_c, group_values, nodes, count, dimensionRows, where, linked, status) => {
        await openOverview(
          {
            status,
            group_values,
            topology_context: { nodes, edges: [], related_incident_ids: [] },
          },
          { OPopover: { template: "<div><slot name='trigger' /><slot /></div>" } },
        );
        const linkedTo = wrapper
          .findAll('[data-test="incident-overview-service-link"]')
          .map((link) => new URLSearchParams(link.attributes("href")!.split("?")[1]));
        expect(linkedTo.map((query) => query.get("panelSvc"))).toEqual(linked);
        expect(linkedTo.every((query) => query.get("tab") === "services-catalog")).toBe(true);
        for (const query of linkedTo) {
          expect(query.get("from")).toBe(String(wrapper.vm.correlation.timeRange.startTime));
          if (status === "resolved")
            expect(query.get("to")).toBe(String(wrapper.vm.correlation.timeRange.endTime));
          expect(Number(query.get("to"))).toBeGreaterThan(Number(query.get("from")));
        }
        const services = wrapper.find('[data-test="incident-overview-services"]');
        expect(services.exists()).toBe(count !== null);
        if (count !== null) expect(services.text().startsWith(count)).toBe(true);
        expect(wrapper.findAll('[data-test="incident-dimension-row"]')).toHaveLength(dimensionRows);
        if (where) {
          const href = wrapper
            .get('[data-test="incident-overview-service-link"]')
            .attributes("href");
          const query = new URLSearchParams(href!.split("?")[1]);
          expect([query.get("tab"), query.get("panelSvc"), query.get("panelWhere")]).toEqual([
            "services-catalog",
            "checkout",
            where,
          ]);
        }
      },
    );

    it("the header's severity menu changes it through the incident API, and the status is no menu", async () => {
      await openOverview({ status: "open", severity: "P1" }, menuStubs);
      expect(wrapper.find('[data-test^="incident-manage-"]').exists()).toBe(false);
      expect(wrapper.find('[data-test^="incident-status-menu-"]').exists()).toBe(false);
      await wrapper.get('[data-test="incident-severity-menu-P3"]').trigger("click");
      await flushPromises();
      expect(incidentsService.updateIncident).toHaveBeenCalledWith("default", "1", {
        severity: "P3",
      });
    });
  });

  describe("subject tabs (View by) — matchedSetId / chipDimensions", () => {
    // Regression: the embedded TelemetryCorrelationDashboard never received
    // matchedSetId/chipDimensions, so its "View by" subject toggle never rendered.
    const correlatedStreamsWithSet = () => ({
      serviceName: "checkout",
      matchedDimensions: { "k8s-pod-name": "pod-abc" },
      additionalDimensions: {},
      logStreams: [],
      metricStreams: [
        {
          stream_name: "k8s_metrics",
          stream_type: "Metrics",
          filters: { k8s_pod_name: "pod-abc" },
        },
      ],
      traceStreams: [],
      correlationData: {
        service_name: "checkout",
        matched_dimensions: { "k8s-pod-name": "pod-abc" },
        additional_dimensions: {},
        related_streams: {
          logs: [],
          metrics: [
            {
              stream_name: "k8s_metrics",
              stream_type: "Metrics",
              filters: { k8s_pod_name: "pod-abc" },
            },
          ],
          traces: [],
          profiles: [],
        },
        matched_set_id: "kubernetes",
      },
    });

    beforeEach(async () => {
      (buildChipDimensionsFromFilters as any).mockReturnValue({ k8s_pod_name: "pod-abc" });
      wrapper = await createWrapper({}, {}, "1");
      await nextTick();
      await flushPromises();
    });

    it("should build chipDimensions from the correlation response and semantic groups", async () => {
      (incidentsService.getCorrelatedStreams as any).mockResolvedValue(correlatedStreamsWithSet());

      await wrapper.vm.correlation.refresh();
      await flushPromises();

      // Access the (lazy) computed first so it evaluates and invokes the helper.
      expect(wrapper.vm.correlation.chipDimensions).toEqual({ k8s_pod_name: "pod-abc" });

      const resp = correlatedStreamsWithSet().correlationData;
      expect(buildChipDimensionsFromFilters).toHaveBeenCalledWith(
        expect.objectContaining({ matched_set_id: resp.matched_set_id }),
        expect.any(Array),
      );
    });

    it("carries a trace alert's equalities as fields and keeps a blocked-only log alert's reason", async () => {
      const alert = (query: string) => [{ id: "a1", name: "A", query_type: "sql", query }];
      (incidentsService.getCorrelatedStreams as any).mockResolvedValue({
        ...correlatedStreamsWithSet(),
        metricStreams: [],
        logStreams: [
          {
            stream_name: "app_logs",
            stream_type: "logs",
            filters: {},
            alerts: alert("SELECT host, count(*) FROM app_logs GROUP BY host HAVING count(*) > 10"),
          },
        ],
        traceStreams: [
          {
            stream_name: "default",
            stream_type: "traces",
            filters: { service_name: "checkout" },
            alerts: alert("SELECT count(*) FROM default WHERE status_code = 'ERROR'"),
          },
        ],
      });

      await wrapper.vm.correlation.refresh();
      await flushPromises();

      expect(wrapper.vm.correlation.data.logStreams).toEqual([]);
      expect(wrapper.vm.correlation.data.traceStreams[0].filters).toEqual({
        service_name: "checkout",
        status_code: "ERROR",
      });
      expect(wrapper.vm.correlation.hasAnyStreams).toBe(true);
    });

    it("should pass matchedSetId/chipDimensions to the metrics TelemetryCorrelationDashboard", async () => {
      (incidentsService.getCorrelatedStreams as any).mockResolvedValue(correlatedStreamsWithSet());

      await wrapper.vm.correlation.refresh();
      // activeTab is the tabs v-model; set it directly since reaching the
      // metrics panel via DOM tab clicks depends on brittle conditional markup.
      wrapper.vm.activeTab = "metrics";
      await nextTick();
      await flushPromises();

      const dashboard = wrapper
        .findAllComponents({ name: "TelemetryCorrelationDashboard" })
        .find((c) => c.props("externalActiveTab") === "metrics");
      expect(dashboard?.exists()).toBe(true);
      expect(dashboard?.props("matchedSetId")).toBe("kubernetes");
      expect(dashboard?.props("chipDimensions")).toEqual({ k8s_pod_name: "pod-abc" });
    });
  });

  describe("correlation license lock", () => {
    afterEach(() => {
      delete store.state.zoConfig.features;
    });

    it("locks the telemetry tabs and never calls the correlation API", async () => {
      store.state.zoConfig.features = { correlation: "locked" };
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      (incidentsService.getCorrelatedStreams as any).mockClear();

      wrapper.vm.activeTab = "logs";
      await flushPromises();
      await wrapper.vm.correlation.refresh();

      expect(wrapper.find('[data-test="incident-correlation-license-denied"]').exists()).toBe(true);
      expect(wrapper.findComponent({ name: "CorrelatedLogsTable" }).exists()).toBe(false);
      expect(incidentsService.getCorrelatedStreams).not.toHaveBeenCalled();
      const logsTab = wrapper
        .findAllComponents({ name: "OTab" })
        .find((tab) => tab.props("name") === "logs");
      expect(logsTab?.props("suffixIcon")).toBe("lock");
    });

    it("loads correlated streams when correlation is enabled", async () => {
      store.state.zoConfig.features = { correlation: "enabled" };
      vi.mocked(incidentsService.getCorrelatedStreams).mockResolvedValue(noStreams);
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();

      wrapper.vm.activeTab = "logs";
      await flushPromises();

      expect(wrapper.find('[data-test="incident-correlation-license-denied"]').exists()).toBe(
        false,
      );
      expect(incidentsService.getCorrelatedStreams).toHaveBeenCalled();
    });
  });

  describe("an incident with nothing to correlate by", () => {
    it("shows one neutral message with no Retry on the logs, metrics and traces tabs", async () => {
      const triggers = [createAlert({ alert_id: "alert-1" })];
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1", group_values: {}, triggers }),
      });
      (incidentsService.getCorrelatedStreams as any).mockResolvedValue({
        serviceName: "unknown",
        matchedDimensions: {},
        additionalDimensions: {},
        logStreams: [],
        metricStreams: [],
        traceStreams: [],
        correlationData: null,
        emptyReason: "no_service_dimensions",
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();

      const tr = i18n.global.t;
      for (const tab of ["logs", "metrics", "traces"]) {
        wrapper.vm.activeTab = tab;
        await flushPromises();
        expect(wrapper.text()).toContain(tr("alerts.incidents.noServiceDimensions"));
        expect(wrapper.text()).not.toContain(tr("common.retry"));
      }
      expect(incidentsService.getCorrelatedStreams).toHaveBeenCalledTimes(1);
      expect(incidentsService.getCorrelatedStreams).toHaveBeenCalledWith(
        "default",
        expect.objectContaining({ id: "1" }),
        expect.any(Function),
        { triggers, window: wrapper.vm.correlation.timeRange },
      );
    });
  });

  describe("Service display name", () => {
    const row = labelRows.differs;
    let fetchSpy: ReturnType<typeof vi.spyOn> | undefined;
    // A failed assertion must not leave fetchQuery stubbed for the on-call panel tests below.
    afterEach(() => {
      fetchSpy?.mockRestore();
      fetchSpy = undefined;
    });
    const incidentWithDisplay = (display?: Record<string, string>) => ({
      ...createIncidentWithAlerts({
        id: "1",
        group_values: { service: row.service_name },
        alerts: [
          {
            ...createAlert({ alert_id: "alert-1" }),
            stream_type: "logs",
            stream_name: "default",
          } as any,
        ],
      }),
      ...(display ? { group_values_display: display } : {}),
    });

    it("renders the Dimensions service row with the display name", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: incidentWithDisplay({ service: row.display_name }),
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.activeTab = "overview";
      await flushPromises();

      const cell = wrapper.find('[data-test="incident-detail-dimension-service"]');
      expect(cell.exists()).toBe(true);
      expect(cell.text()).toContain(row.display_name);
      expect(cell.find('[data-test="svcver-service-name-detected"]').text()).toContain(
        row.service_name,
      );
    });

    it("passes the display to the correlation dashboard while serviceName stays the key", async () => {
      (incidentsService.get as any).mockResolvedValue({ data: incidentWithDisplay() });
      (incidentsService.getCorrelatedStreams as any).mockResolvedValue({
        serviceName: row.service_name,
        displayServiceName: row.display_name,
        serviceDisplay: { display_source: "trace" },
        matchedDimensions: {},
        additionalDimensions: {},
        logStreams: [],
        metricStreams: [{ stream_name: "k8s_metrics", stream_type: "Metrics", filters: {} }],
        traceStreams: [],
        correlationData: {
          service_name: row.service_name,
          matched_dimensions: {},
          additional_dimensions: {},
          related_streams: { logs: [], metrics: [], traces: [], profiles: [] },
        },
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      await wrapper.vm.correlation.refresh();
      wrapper.vm.activeTab = "metrics";
      await nextTick();
      await flushPromises();

      const dashboard = wrapper
        .findAllComponents({ name: "TelemetryCorrelationDashboard" })
        .find((c) => c.props("externalActiveTab") === "metrics");
      expect(dashboard?.props("serviceName")).toBe(row.service_name);
      expect(dashboard?.props("displayServiceName")).toBe(row.display_name);
      expect(dashboard?.props("serviceDisplay")).toEqual({ display_source: "trace" });
    });

    it("keeps the synthetic dimension-match id internal and titles the fallback with the display", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: incidentWithDisplay({ service: row.display_name }),
      });
      vi.mocked(incidentsService.getCorrelatedStreams).mockResolvedValue(noStreams);
      fetchSpy = vi
        .spyOn(queryClient, "fetchQuery")
        .mockResolvedValue({ schema: [{ name: "service_name" }] } as never);
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      await wrapper.vm.correlation.refresh();
      await flushPromises();

      expect(wrapper.vm.correlation.data.serviceName).toBe(`dimension-match-${row.service_name}`);
      expect(wrapper.vm.correlation.data.displayServiceName).toBe(row.display_name);
      expect(wrapper.vm.correlation.data.logStreams[0].filters).toEqual({
        service_name: row.service_name,
      });
    });

    it("filters the fallback stream on every field of a dimension's group its schema holds", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({
          id: "1",
          group_values: { "k8s-namespace": "kube-system" },
          alerts: [
            {
              ...createAlert({ alert_id: "alert-1" }),
              stream_type: "logs",
              stream_name: "default",
            } as any,
          ],
        }),
      });
      vi.mocked(incidentsService.getCorrelatedStreams).mockResolvedValue(noStreams);
      (serviceStreamsApi.getSemanticGroups as any).mockResolvedValue({
        data: [{ id: "k8s-namespace", fields: ["namespace", "k8s_ns", "k8s_namespace_name"] }],
      });
      fetchSpy = vi.spyOn(queryClient, "fetchQuery").mockResolvedValue({
        schema: [{ name: "k8s_namespace_name" }, { name: "namespace" }],
      } as never);
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      await wrapper.vm.correlation.refresh();
      await flushPromises();

      const [stream] = wrapper.vm.correlation.data.logStreams;
      expect(stream.filters).toEqual({ namespace: "kube-system" });
      expect(stream.filter_aliases).toEqual({ namespace: ["k8s_namespace_name"] });
    });
  });

  // Note: Loading State Centering tests removed
  // Testing loading state UI presentation is better handled through visual regression tests
  // Component logic tests should focus on loading state management, not CSS/layout

  describe("RR-35: run state live stream", () => {
    const summaryFor = (state: "running" | "completed", reportRunId: string | null) => ({
      run_id: "run-2",
      state,
      stale: false,
      started_at: 1700000000000000,
      updated_at: 1700000000000000,
      outcome: null,
      confidence: null,
      report_format: "v2" as const,
      summary: {
        stage: null,
        stage_index: null,
        stage_count: 0,
        steps: 0,
        tool_calls: 0,
        steered_by: [],
        unblocked_by: null,
        detail: null,
        deadline_at: null,
        previous: null,
      },
      report_run: reportRunId
        ? {
            run_id: reportRunId,
            subject_type: "incident" as const,
            trigger: "auto_new_incident" as const,
            mode: "fresh" as const,
            started_by: "system",
            state: "completed" as const,
            started_at: 1700000000000000,
            ended_at: 1700000060000000,
            outcome: null,
            confidence: null,
            cancelled_by: null,
            error_reason: null,
            report_format: "v2" as const,
            has_record: true,
          }
        : null,
      history: [],
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("E5 / TH32: the Analysis tab shows the analysis and thread columns and streams the live run", async () => {
      vi.mocked(incidentsService.get).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1", rca: summaryFor("running", "run-1") }),
      } as never);
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();

      wrapper.vm.activeTab = "incidentAnalysis";
      await flushPromises();
      const stream = connections.at(-1)!;
      expect(stream.runId).toBe("run-2");
      stream.emit({
        event: "thread",
        data: {
          run_id: "run-2",
          state_version: "1.1.1",
          not_modified: false,
          active: true,
          transcript: "available",
          started: { at: 1700000000000000, prompt: "Analyze incident 1" },
          steps: [],
          user_messages: [],
          questions: [],
          report_submitted: false,
          stats: { steps: 0, tool_calls: 0, duration_ms: 0 },
        },
      } as never);
      // The summary of the same run, carried by the same stream.
      stream.emit({ event: "summary", data: rcaRunSummaryLive({ run_id: "run-2" }) });
      stream.emit({ event: "steering", data: rcaSteering() });
      await flushPromises();

      const panel = wrapper.find('[data-test="rca-analysis-container"]');
      expect(panel.find('[data-test="rca-analysis-bar"]').exists()).toBe(true);
      expect(panel.find('[data-test="rca-verdict-card"]').exists()).toBe(true);
      expect(wrapper.findAll('[data-test="rca-thread-column"]')).toHaveLength(1);
      expect(wrapper.find('[data-test="rca-thread-live-pill"]').exists()).toBe(true);
      expect(panel.findAll('[role="tab"]')).toHaveLength(0);
      expect(incidentsService.get).toHaveBeenCalledTimes(1);
      expect(panel.find('[data-test="rca-verdict-headline"]').text()).toBe(
        "Leading: Deploy 4f2c1e exhausted the orders-db pool",
      );
      expect(panel.find('[data-test="rca-hypotheses"]').exists()).toBe(true);
    });

    it("K: with no run the Analysis tab offers Analyze and streams no run", async () => {
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();

      wrapper.vm.activeTab = "incidentAnalysis";
      await flushPromises();

      expect(wrapper.find('[data-test="trigger-rca-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="rca-thread-column"]').exists()).toBe(false);
      expect(connections.every((c) => c.runId === null)).toBe(true);
    });

    it("v1: an incident with only a pre-upgrade report shows its report and reads no run record", async () => {
      vi.mocked(incidentsService.get).mockResolvedValue({
        data: createIncidentWithAlerts({
          id: "1",
          rca: rcaV1Summary([rcaV1RunItem(), rcaV1RunItem({ run_id: "v1-1" })]),
        }),
      } as never);
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();

      wrapper.vm.activeTab = "incidentAnalysis";
      await flushPromises();

      expect(incidentsService.getRcaRun).toHaveBeenCalledWith("default", "1", "v1-0");
      expect(wrapper.find('[data-test="rca-verdict-state"]').text()).toBe("Analyzed");
      expect(wrapper.find('[data-test="rca-existing-container"]').text()).toContain(
        "Report of v1-0",
      );
      expect(connections.every((c) => c.runId === null)).toBe(true);
    });

    it("v1: picking a pre-upgrade report shows it and streams no thread or summary for it", async () => {
      const latest = rcaRunItem({ run_id: "run-2" });
      vi.mocked(incidentsService.get).mockResolvedValue({
        data: createIncidentWithAlerts({
          id: "1",
          rca: rcaSummary({
            state: "completed",
            current_run: rcaRun({ state: "completed" }),
            report_run: latest,
            history: [latest, rcaV1RunItem()],
          }),
        }),
      } as never);
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.activeTab = "incidentAnalysis";
      await flushPromises();

      wrapper.findComponent({ name: "IncidentRCAAnalysis" }).vm.$emit("view-run", "v1-0");
      await flushPromises();

      expect(incidentsService.getRcaRun).toHaveBeenCalledWith("default", "1", "v1-0");
      expect(wrapper.find('[data-test="rca-existing-container"]').text()).toContain(
        "Report of v1-0",
      );
      expect(connections.map((c) => c.runId)).not.toContain("v1-0");
      expect(connections.at(-1)!.runId).toBeNull();
    });
  });

  describe("Phase 5: Ask hand-off and Resume", () => {
    const reportRun = {
      run_id: "run-2",
      run_number: 1,
      subject_type: "incident" as const,
      trigger: "manual" as const,
      mode: "fresh" as const,
      started_by: "a.rao@acme.io",
      state: "completed" as const,
      started_at: 1700000000000000,
      ended_at: 1700000060000000,
      outcome: null,
      confidence: null,
      cancelled_by: null,
      error_reason: null,
      report_format: "v2" as const,
      has_record: true,
    };
    const completed = {
      run_id: "run-2",
      state: "completed" as const,
      stale: false,
      started_at: 1700000000000000,
      updated_at: 1700000060000000,
      outcome: null,
      confidence: null,
      report_format: "v2" as const,
      summary: {
        stage: null,
        stage_index: null,
        stage_count: 0,
        steps: 4,
        tool_calls: 0,
        steered_by: [],
        unblocked_by: null,
        detail: null,
        deadline_at: null,
        previous: null,
      },
      report_run: reportRun,
      history: [reportRun],
    };
    const original = { isEnterprise: awsConfig.isEnterprise, ai: store.state.zoConfig.ai_enabled };

    beforeEach(() => {
      awsConfig.isEnterprise = "true";
      store.state.zoConfig.ai_enabled = true;
      vi.mocked(incidentsService.get).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1", title: "checkout 5xx", rca: completed }),
      } as never);
    });

    afterEach(() => {
      awsConfig.isEnterprise = original.isEnterprise;
      store.state.zoConfig.ai_enabled = original.ai;
    });

    const openAnalysis = async () => {
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.activeTab = "incidentAnalysis";
      await flushPromises();
    };

    it("J5: Ask emits sendToAiChat with a new, unsent Investigator chat on the incident, without run keys", async () => {
      await openAnalysis();

      await wrapper.find('[data-test="rca-ask-btn"]').trigger("click");

      const events = wrapper.emitted<[Record<string, unknown>]>("sendToAiChat") ?? [];
      expect(events).toHaveLength(1);
      const [payload] = events[0];
      expect(payload).toMatchObject({ newChat: true, autoSend: false, agent: "sre" });
      expect(payload.chipName).toMatch(/^Analysis · Run 1 · /);
      expect(payload.context).toEqual({
        currentPage: "incidents",
        org_id: "default",
        incident_id: "1",
      });
      expect(String(payload.query)).toContain("checkout 5xx");
      expect(String(payload.query)).toContain("Report of run-2");
    });

    it("J9: Resume from the panel POSTs the resume for that run and re-reads the incident", async () => {
      vi.mocked(incidentsService.resumeRca).mockResolvedValue({
        data: {
          message: "resumed",
          run_id: "run-3",
          resumed_from: "run-2",
          reused_steps: 2,
          from_step: { index: 3, stage: "metrics", title: "Check metrics" },
        },
      } as never);
      await openAnalysis();
      const reads = vi.mocked(incidentsService.get).mock.calls.length;

      wrapper.findComponent({ name: "IncidentRCAAnalysis" }).vm.$emit("resume-rca", "run-2");
      await flushPromises();

      expect(vi.mocked(incidentsService.resumeRca).mock.calls[0]?.slice(0, 3)).toEqual([
        "default",
        "1",
        "run-2",
      ]);
      expect(vi.mocked(incidentsService.get).mock.calls.length).toBeGreaterThan(reads);
    });
  });

  describe("RR-48: Esc", () => {
    const pressEscape = (target: EventTarget = document.body) => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    };
    let extra: HTMLElement[] = [];
    const addToBody = (html: string) => {
      const host = document.createElement("div");
      host.innerHTML = html;
      document.body.appendChild(host);
      extra.push(host);
      return host.firstElementChild as HTMLElement;
    };

    beforeEach(async () => {
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      vi.mocked(incidentsService.cancelRca).mockClear();
    });

    afterEach(() => {
      extra.forEach((el) => el.remove());
      extra = [];
      (document.activeElement as HTMLElement | null)?.blur?.();
    });

    it("inside the comment box (a focused text field) does not navigate", () => {
      const pushSpy = vi.spyOn(router, "push");
      const textarea = addToBody("<textarea data-test='comment'></textarea>");
      textarea.focus();

      pressEscape(textarea);

      expect(pushSpy).not.toHaveBeenCalled();
    });

    it("inside an open menu does not navigate", () => {
      const pushSpy = vi.spyOn(router, "push");
      const menu = addToBody("<div role='menu'><button>item</button></div>");

      pressEscape(menu.querySelector("button")!);

      expect(pushSpy).not.toHaveBeenCalled();
    });

    it("inside a dialog that closes itself on Esc does not navigate", () => {
      const pushSpy = vi.spyOn(router, "push");
      const dialog = addToBody("<div role='dialog'><button>ok</button></div>");
      // The dialog's own handler removes it before the page's bubble handler runs.
      const closeDialog = (event: KeyboardEvent) => {
        if (event.key === "Escape") dialog.remove();
      };
      document.addEventListener("keydown", closeDialog);

      pressEscape(dialog.querySelector("button")!);
      document.removeEventListener("keydown", closeDialog);

      expect(pushSpy).not.toHaveBeenCalled();
    });

    it("with nothing focused navigates to the list and does not cancel the run", async () => {
      const pushSpy = vi.spyOn(router, "push");

      pressEscape();
      await flushPromises();

      expect(pushSpy).toHaveBeenCalledWith(expect.objectContaining({ name: "incidentList" }));
      expect(incidentsService.cancelRca).not.toHaveBeenCalled();
    });
  });

  describe("A finding's incident", () => {
    const FINDING = {
      autoobserve_finding: "stream_silence",
      stream_type: "logs",
      stream_name: "checkout",
    };
    const findingTrigger = (at: number): IncidentAlert => ({
      ...createAlert({
        alert_id: "autoobserve:f1",
        alert_name: "checkout (logs) stopped sending data",
        alert_fired_at: at,
        correlation_reason: "alert_id",
        created_at: at,
      }),
      alert_kind: "autoobserve",
    });
    const openOn = async (tab: string, data: Partial<IncidentWithAlerts>) => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "inc-1", ...data }),
      });
      wrapper = await createWrapper({}, {}, "inc-1");
      await flushPromises();
      wrapper.vm.activeTab = tab;
      await flushPromises();
    };
    const byTest = (id: string) => wrapper.find(`[data-test="${id}"]`);
    const RAW = /autoobserve_finding|stream_name|stream_type|stream_silence/;

    it("the Dimensions panel reads a finding in words", async () => {
      // The key order a live server sends, which is not the display order.
      const SERVER_ORDER = {
        stream_name: "checkout",
        stream_type: "logs",
        autoobserve_finding: "stream_silence",
      };
      await openOn("overview", { group_values: SERVER_ORDER, triggers: [findingTrigger(5)] });
      const values = wrapper.findAll('[data-test="incident-dimension-value"]');
      const rows = wrapper
        .findAll('[data-test="incident-dimension-row"]')
        .map((row, i) => `${row.text()}: ${values[i].text()}`.replace(/\s+/g, " "));
      expect(rows).toEqual([
        "Finding: Stopped sending data",
        "Stream name: checkout",
        "Stream type: Logs",
      ]);
      expect(rows.join(" ")).not.toMatch(RAW);
      // No alert rule correlated a finding's incident, so the overview names the finding.
      expect(byTest("incident-overview-fact-correlated").text()).toBe("AutoObserve finding");
    });

    it("a finding's side panel shows the finding", async () => {
      const at = 1762300000000000;
      // A finding that fired twice started at its first firing.
      await openOn("alertTriggers", {
        group_values: FINDING,
        alerts: [],
        triggers: [findingTrigger(at + 600_000_000), findingTrigger(at)],
      });
      expect(byTest("incident-trigger-details-header").text()).toBe("Finding details");
      const panel = byTest("incident-finding-details");
      expect(panel.find('[data-test="incident-finding-what"]').text()).toBe("Stopped sending data");
      const streamType = panel.findComponent(OTag);
      expect(streamType.props("type")).toBe("streamType");
      expect(streamType.props("value")).toBe("logs");
      expect(streamType.text()).toBe("Logs");
      expect(panel.find('[data-test="incident-finding-stream-name"]').text()).toBe("checkout");
      expect(panel.find('[data-test="incident-finding-started"]').text()).toBe(
        formatToReadable(at),
      );
      const note = panel.find('[data-test="incident-finding-note"]');
      expect(note.text()).toBe(
        "AutoObserve opened this incident from a finding, so there is no alert rule to show.",
      );
      expect(note.classes()).not.toContain("italic");
      expect(note.classes().some((c) => c.startsWith("text-status-error"))).toBe(false);
      expect(byTest("incident-trigger-details-body").text()).not.toContain(
        "No alert details available",
      );
      expect(panel.html()).not.toMatch(RAW);
    });

    it("unreadable facts show one neutral line", async () => {
      await openOn("alertTriggers", {
        group_values: {},
        alerts: [],
        triggers: [findingTrigger(5)],
      });
      const body = byTest("incident-trigger-details-body");
      expect(body.classes()).toEqual(["flex-auto", "shrink-0", "overflow-x-auto", "p-3"]);
      expect(body.text()).toBe(
        "AutoObserve opened this incident from a finding. Its details are not available.",
      );
      const note = body.find('[data-test="incident-finding-note"]');
      expect(note.classes()).not.toContain("italic");
      expect(note.classes().some((c) => c.startsWith("text-status-error"))).toBe(false);
      expect(body.find('[data-test="incident-finding-what"]').exists()).toBe(false);
    });

    it("an alert incident's side panel is unchanged", async () => {
      await openOn("alertTriggers", {
        group_values: { service: "api" },
        alerts: [],
        triggers: [createAlert({ alert_id: "a1", alert_name: "ops_quiet" })],
      });
      expect(byTest("incident-trigger-details-header").text()).toBe("Alert Details");
      expect(byTest("incident-trigger-details-body").text()).toBe(
        "The rule of this alert can't be shown. The alert was deleted, or you don't have access to it.",
      );
      expect(byTest("incident-finding-details").exists()).toBe(false);
      wrapper.unmount();

      await openOn("alertTriggers", {
        group_values: { service: "api" },
        alerts: [{ id: "a1", name: "ops_quiet" }] as never,
        triggers: [createAlert({ alert_id: "a1", alert_name: "ops_quiet" })],
      });
      // The first firing is selected, so its rule shows without a click.
      expect(byTest("incident-firing-name").text()).toBe("ops_quiet");
      expect(byTest("incident-alert-no-rule").exists()).toBe(false);
      expect(byTest("incident-alert-threshold").exists()).toBe(true);
    });

    it("an AutoObserve trigger lists the finding as its labels", async () => {
      await openOn("alertTriggers", {
        group_values: FINDING,
        alerts: [],
        triggers: [
          findingTrigger(5),
          {
            ...createAlert({ alert_id: "ext-1", alert_name: "payments latency", created_at: 6 }),
            alert_kind: "external",
            detected_source: "webhook",
            labels: { env: "prod" },
          },
        ],
      });
      const labelsOf = async (alert: string) => {
        const row = wrapper.findAll("tbody tr").find((each) => each.text().includes(alert))!;
        await row.trigger("click");
        await flushPromises();
        return byTest("incident-firing-details")
          .findAllComponents(ODimensionChip)
          .map((chip) => {
            const { dimKey, value } = chip.props();
            expect(chip.text()).toBe(`${dimKey}${value}`);
            return `${dimKey}: ${value}`;
          });
      };
      expect(await labelsOf("payments latency")).toEqual(["env: prod"]);
      expect(await labelsOf("stopped sending data")).toEqual([
        "Finding: Stopped sending data",
        "Stream name: checkout",
        "Stream type: Logs",
      ]);
    });

    const aoList = (items: unknown[]) => {
      queryClient.clear();
      (autoobserveService.incidents as any).mockResolvedValue({
        data: { items, total: items.length },
      });
    };

    it("drops the empty Metrics and Traces tabs and opens the stream in Logs instead", async () => {
      aoList([]);
      (incidentsService.getCorrelatedStreams as any).mockClear();
      await openOn("logs", { group_values: FINDING, triggers: [findingTrigger(5)] });
      expect(wrapper.vm.shownTabs).not.toContain("metrics");
      expect(wrapper.vm.shownTabs).not.toContain("traces");
      expect(wrapper.vm.shownTabs).toContain("logs");
      expect(byTest("autoobserve-issue-logs").text()).toContain("checkout");
      expect(incidentsService.getCorrelatedStreams).not.toHaveBeenCalled();
    });

    it("words the Logs link as its AutoObserve drawer does, ending an hour after a resolved incident", async () => {
      const at = 1_794_309_300_000_000;
      const member = (name: string, back: number) => ({
        id: `f-${name}`,
        title: name,
        stream_type: "logs",
        stream_name: name,
        first_seen_at: at,
        recovered_at: at + back,
      });
      aoList([
        {
          finding: {
            id: "f1",
            kind: "stream_silence",
            stream_type: "logs",
            stream_name: "checkout",
            first_seen_at: at,
          },
          incident: { id: "inc-1", status: "resolved", severity: "P2", title: "t", created_at: at },
          investigation: {
            run_id: null,
            state: null,
            outcome: null,
            summary: null,
            not_run_reason: null,
          },
          members: [
            member("checkout", 600_000_000),
            member("cart", 900_000_000),
            member("pay", 300_000_000),
          ],
        },
      ]);
      await openOn("logs", {
        group_values: FINDING,
        triggers: [findingTrigger(5)],
        status: "resolved",
        resolved_at: at + 900_000_000,
      } as never);
      const logs = byTest("autoobserve-issue-logs");
      expect(logs.text()).toContain("See checkout and 2 more streams in Logs");
      expect(logs.text()).toContain("an hour after it ended");
    });

    it("an incident with alerts keeps every tab and its correlated Logs", async () => {
      await openOn("overview", { group_values: { service: "api" } });
      expect(wrapper.vm.shownTabs).toEqual([...DEFAULT_INCIDENT_TABS]);
      expect(wrapper.vm.shownTabs).toEqual(expect.arrayContaining(["logs", "metrics", "traces"]));
      expect(byTest("autoobserve-issue-logs").exists()).toBe(false);
    });
  });

  describe("Deep link", () => {
    const succeeded = () =>
      rcaSummary({
        state: "completed",
        current_run: rcaRun({ state: "completed" }),
        report_run: rcaRunItem({ run_id: "run-2" }),
        history: [rcaRunItem({ run_id: "run-2" })],
      });
    it.each([
      ["?tab=incidentAnalysis", "incidentAnalysis", null, "incidentAnalysis", "analysis"],
      ["?tab=report", "report", null, "incidentAnalysis", "report"],
      ["no tab query and an analysis succeeded", undefined, succeeded, "overview", "analysis"],
      ["no tab query and no analysis", undefined, null, "overview", "analysis"],
      ["another incident after the Report view", "report", null, "overview", "analysis", "2"],
    ])(
      "opens the tab the link asks for, else the first tab: %s",
      async (_c, tab, rca, expected, view, next?: string) => {
        router.currentRoute.value = {
          ...router.currentRoute.value,
          query: tab ? { tab } : {},
        } as any;
        (incidentsService.get as any).mockResolvedValue({
          data: createIncidentWithAlerts({ id: "1", rca: rca?.() ?? null }),
        });
        wrapper = await createWrapper({}, {}, "1");
        await flushPromises();
        if (next) {
          (incidentsService.get as any).mockResolvedValue({
            data: createIncidentWithAlerts({ id: next, rca: null }),
          });
          const route = router.currentRoute.value;
          router.currentRoute.value = { ...route, params: { id: next }, query: {} } as any;
          await flushPromises();
          expect(wrapper.vm.incidentDetails.id).toBe(next);
        }

        expect(wrapper.vm.activeTab).toBe(expected);
        expect(wrapper.vm.analysisView).toBe(view);
        router.currentRoute.value = { ...router.currentRoute.value, query: {} } as any;
      },
    );

    it("keeps the open tab in the address, and follows a link to another tab", async () => {
      const route = () => router.currentRoute.value;
      const go = (query: Record<string, string>) =>
        (router.currentRoute.value = { ...route(), query } as any);
      const replace = vi.spyOn(router, "replace").mockImplementation((async (to: any) => {
        go(to.query);
      }) as any);
      go({ page: "3" });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      expect(route().query).toEqual({ page: "3" });

      wrapper.vm.onTabSelected("activity");
      await flushPromises();
      expect(route().query).toEqual({ page: "3", tab: "activity" });
      wrapper.vm.openTab("incidentAnalysis", "report");
      await flushPromises();
      expect(route().query.tab).toBe("report");
      wrapper.vm.onTabSelected("overview");
      await flushPromises();
      expect(route().query).toEqual({ page: "3" });

      go({ tab: "alertTriggers" });
      await flushPromises();
      expect(wrapper.vm.activeTab).toBe("alertTriggers");
      go({});
      replace.mockRestore();
    });

    it("keeps the Activity filters while the reader looks at another tab", async () => {
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.onTabSelected("activity");
      await flushPromises();
      const filters = () => wrapper.findComponent({ name: "IncidentActivityFilters" });
      filters().vm.$emit("update:newestFirst", false);
      wrapper.vm.onTabSelected("overview");
      await flushPromises();
      wrapper.vm.onTabSelected("activity");
      await flushPromises();
      expect(filters().props("newestFirst")).toBe(false);
    });

    it("?tab=logs fetches the correlated streams once the incident loads after mount", async () => {
      router.currentRoute.value = { ...router.currentRoute.value, query: { tab: "logs" } } as any;
      let resolveIncident!: (value: unknown) => void;
      (incidentsService.get as any).mockReturnValue(
        new Promise((resolve) => (resolveIncident = resolve)),
      );
      (incidentsService.getCorrelatedStreams as any).mockResolvedValue({
        serviceName: "unknown",
        matchedDimensions: {},
        additionalDimensions: {},
        logStreams: [],
        metricStreams: [],
        traceStreams: [],
        correlationData: null,
        emptyReason: "no_service_dimensions",
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      const triggers = [createAlert({ alert_id: "alert-1" })];
      resolveIncident({ data: createIncidentWithAlerts({ id: "1", group_values: {}, triggers }) });
      await flushPromises();

      expect(wrapper.vm.activeTab).toBe("logs");
      expect(incidentsService.getCorrelatedStreams).toHaveBeenCalledTimes(1);
      expect(incidentsService.getCorrelatedStreams).toHaveBeenCalledWith(
        "default",
        expect.objectContaining({ id: "1" }),
        expect.any(Function),
        expect.objectContaining({ triggers }),
      );
      expect(wrapper.text()).toContain(i18n.global.t("alerts.incidents.noServiceDimensions"));
      router.currentRoute.value = { ...router.currentRoute.value, query: {} } as any;
    });
  });

  describe("what the tabs get from the page", () => {
    const openRun = async () => {
      vi.mocked(incidentsService.get).mockResolvedValue({
        data: createIncidentWithAlerts({
          id: "1",
          rca: rcaSummary({ current_run: rcaRun({ run_id: "run-2" }) }),
        }),
      } as never);
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
    };
    const tab = async (name: string) => {
      wrapper.vm.activeTab = name;
      await flushPromises();
    };
    const toggle = () => wrapper.get('[data-test="incident-thread-toggle"]');
    afterEach(() => localStorage.removeItem("o2-incident-thread-closed"));

    it("streams the run while the thread shows beside any tab, and stops once it is closed", async () => {
      await openRun();
      expect(wrapper.find('[data-test="rca-thread-column"]').exists()).toBe(true);
      const runStream = () => {
        const { calls } = vi.mocked(incidentsService.openRcaLiveStream).mock;
        return calls.filter(([, , runId]) => runId === "run-2").at(-1)![3].signal!;
      };
      expect(connections.at(-1)?.runId).toBe("run-2");
      const first = runStream();

      await tab("alertTriggers");
      expect(runStream()).toBe(first);
      expect(first.aborted).toBe(false);

      await toggle().trigger("click");
      await flushPromises();
      expect(first.aborted).toBe(true);
      expect(runStream()).toBe(first);

      await tab("incidentAnalysis");
      expect(runStream()).not.toBe(first);
      expect(runStream().aborted).toBe(false);
    });

    it("gives the focus back to the thread button after the column closed itself", async () => {
      await openRun();
      const attached = document.body.appendChild(wrapper.element);
      wrapper.findComponent({ name: "RcaThreadColumn" }).vm.$emit("close");
      await flushPromises();
      expect(wrapper.find('[data-test="rca-thread-column"]').exists()).toBe(false);
      expect(document.activeElement).toBe(toggle().element);
      attached.remove();
    });

    it("Overview's analyze again asks for guidance first", async () => {
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.findComponent({ name: "IncidentOverviewTab" }).vm.$emit("reanalyze");
      await nextTick();
      expect(wrapper.findComponent({ name: "RcaGuidanceDialog" }).props("open")).toBe(true);
      expect(incidentsService.triggerRca).not.toHaveBeenCalled();
    });

    it.each([
      ["overview", "IncidentOverviewTab", "correlation", "correlation"],
      ["alertTriggers", "IncidentAlertsTab", "onCall", "onCall"],
      ["activity", "IncidentActivityTab", "onCall", "onCall"],
      ["metrics", "IncidentMetricsTab", "analysis", "analysis"],
    ])("%s has the page's %s %s", async (name, component, prop, source) => {
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      await tab(name);
      expect(wrapper.findComponent({ name: component }).props(prop)).toEqual(wrapper.vm[source]);
    });

    it("leads from Overview to the cluster events in Logs, each time it is asked", async () => {
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      for (let visit = 0; visit < 2; visit++) {
        await tab("overview");
        wrapper
          .findComponent({ name: "IncidentOverviewTab" })
          .vm.$emit("open-tab", "logs", "cluster-events");
        await flushPromises();
        const logs = wrapper.findComponent({ name: "IncidentLogsTab" });
        expect(logs.props("anchor")).toBe("cluster-events");
      }
    });
  });

  describe("Analysis and Report views", () => {
    it("the Report view shows the analysis panel's report, and each view opens the other", async () => {
      // Without a run there is no report to show, and the analysis view offers to start one.
      vi.mocked(incidentsService.get).mockResolvedValue({
        data: createIncidentWithAlerts({
          id: "1",
          rca: rcaSummary({
            state: "completed",
            current_run: rcaRun({ state: "completed" }),
            report_run: rcaRunItem({ run_id: "run-2" }),
          }),
        }),
      } as never);
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.openTab("incidentAnalysis", "report");
      await flushPromises();

      const panel = wrapper.findComponent({ name: "IncidentRCAAnalysis" });
      expect(panel.props("view")).toBe("report");
      panel.vm.$emit("open-analysis");
      await flushPromises();
      expect(panel.props("view")).toBe("analysis");

      wrapper.findComponent({ name: "IncidentRCAAnalysis" }).vm.$emit("open-report");
      await flushPromises();
      expect(panel.props("view")).toBe("report");
      expect(wrapper.vm.activeTab).toBe("incidentAnalysis");
    });
  });

  describe("Tab order", () => {
    afterEach(() => localStorage.removeItem("o2_incident_detail_tab_order"));

    it.each([
      [
        "drops unknown names and slots missing tabs after their default neighbour",
        ["logs", "gone", "overview"],
        ["logs", "metrics", "traces", "overview", "incidentAnalysis", "alertTriggers", "activity"],
      ],
      [
        "drops the Report tab, now a view, from an order saved with it",
        ["overview", "activity", "incidentAnalysis", "report", "serviceGraph"],
        ["overview", "activity", "incidentAnalysis", "alertTriggers", "serviceGraph"],
      ],
      [
        "keeps the Service map where an order saved with it put it",
        ["logs", "metrics", "traces", "serviceGraph", "overview", "activity", "incidentAnalysis"],
        ["logs", "metrics", "traces", "serviceGraph", "overview", "activity", "incidentAnalysis"],
      ],
      [
        "slots the Service map after Activity in an order saved without it",
        ["incidentAnalysis", "report", "overview", "activity", "alertTriggers", "logs"],
        ["incidentAnalysis", "overview", "activity", "serviceGraph", "alertTriggers", "logs"],
      ],
    ])("migrates a saved tab order: %s", async (_case, saved, expected) => {
      localStorage.setItem("o2_incident_detail_tab_order", JSON.stringify(saved));
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();

      expect(wrapper.vm.shownTabs.slice(0, expected.length)).toEqual(expected);
    });

    it("applies and saves a drag reorder", async () => {
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();

      wrapper.vm.onTabReorder({ from: "traces", to: "overview", before: false });

      expect(wrapper.vm.shownTabs.slice(0, 4).join()).toBe(
        "overview,traces,incidentAnalysis,alertTriggers",
      );
      expect(JSON.parse(localStorage.getItem("o2_incident_detail_tab_order")!)).toEqual(
        wrapper.vm.shownTabs,
      );
    });
  });

  describe("updateSeverity - reanalysis prompt", () => {
    beforeEach(async () => {
      wrapper = await createWrapper({}, {}, "1");
      await nextTick();
      await flushPromises();
    });

    it("updates local severity after successful save", async () => {
      (incidentsService.updateIncident as any).mockResolvedValue({ data: { severity: "P3" } });
      await wrapper.vm.updateSeverity("P3");
      await flushPromises();
      expect(wrapper.vm.incidentDetails.severity).toBe("P3");
    });

    it("shows info notification when analysis_in_flight=true in response", async () => {
      mockToast.mockClear();
      (incidentsService.updateIncident as any).mockResolvedValue({
        data: { severity: "P2", analysis_in_flight: true },
      });
      await wrapper.vm.updateSeverity("P2");
      await flushPromises();
      const infoCall = mockToast.mock.calls.find((c: any[]) => c[0].variant === "info");
      expect(infoCall).toBeTruthy();
      expect(infoCall[0].message).toContain("already running");
    });

    it("on confirm starts one spawned reanalysis and re-reads the run state", async () => {
      vi.mocked(incidentsService.updateIncident).mockResolvedValueOnce({
        data: { severity: "P2", analysis_in_flight: false },
      } as never);
      vi.mocked(incidentsService.get).mockClear();

      await wrapper.vm.updateSeverity("P2");
      await flushPromises();

      expect(mockConfirm).toHaveBeenCalled();
      expect(incidentsService.triggerRca).toHaveBeenCalledTimes(1);
      expect(incidentsService.get).toHaveBeenCalledWith("default", "1");
    });

    it("skips the re-run prompt when no new run can start", async () => {
      store.state.zoConfig.incidents_rca_enabled = false;
      vi.mocked(incidentsService.updateIncident).mockResolvedValueOnce({
        data: { severity: "P2", analysis_in_flight: false },
      } as never);

      await wrapper.vm.updateSeverity("P2");
      await flushPromises();

      expect(wrapper.vm.incidentDetails.severity).toBe("P2");
      expect(mockConfirm).not.toHaveBeenCalled();
      expect(incidentsService.triggerRca).not.toHaveBeenCalled();
    });

    it("does not call updateIncident when no incidentDetails", async () => {
      wrapper.vm.incidentDetails = null;
      await wrapper.vm.updateSeverity("P3");
      expect(incidentsService.updateIncident).not.toHaveBeenCalled();
    });
  });
  /// The panel fetched a whole record and rendered two of its fields, so an
  /// incident never said which team it woke, at what priority, or whether the
  /// page had been answered — while the payload behind it said all three.
  describe("on-call panel", () => {
    // The panel is on Overview, which a saved tab order opens first.
    beforeEach(() =>
      localStorage.setItem("o2_incident_detail_tab_order", '["overview", "incidentAnalysis"]'),
    );
    afterEach(() => localStorage.removeItem("o2_incident_detail_tab_order"));

    const record = (overrides: Record<string, unknown> = {}) => ({
      id: "resp-1",
      org_id: "default",
      subject: { subject_type: "alert", source_id: "alert-1", firing: 1 },
      team_id: "team_1",
      priority: 2,
      state: "triggered",
      opened_at: 1700000000000000,
      responder_role: "owner",
      ...overrides,
    });

    beforeEach(() => {
      store.state.zoConfig.oncall_enabled = true;
    });

    afterEach(() => {
      delete store.state.zoConfig.oncall_enabled;
    });

    const withRecords = async (records: unknown[]) => {
      (oncallService.listResponsesForIncident as any).mockResolvedValue({ data: records });
      (oncallService.listTeams as any).mockResolvedValue({
        data: [
          { id: "team_1", name: "Payments" },
          { id: "team_2", name: "Checkout" },
        ],
      });
      const w = await createWrapper({}, {}, "1");
      await flushPromises();
      return w;
    };

    /// The drawer is opened and closed over the same incident all day, and the
    /// team catalogue behind it is read by nine other screens.
    it("serves a reopened drawer's on-call panel from the cache", async () => {
      wrapper = await withRecords([record()]);
      expect(oncallService.listResponsesForIncident).toHaveBeenCalledTimes(1);
      expect(oncallService.listTeams).toHaveBeenCalledTimes(1);
      wrapper.unmount();

      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();

      expect(oncallService.listResponsesForIncident).toHaveBeenCalledTimes(1);
      expect(oncallService.listTeams).toHaveBeenCalledTimes(1);
      expect(wrapper.find('[data-test="incident-oncall-panel"]').text()).toContain("Payments");
    });

    // The one ack stops (or restarts) the incident's pages, so the panel reads them again.
    it("re-reads the on-call panel after an acknowledge", async () => {
      wrapper = await withRecords([record()]);
      expect(oncallService.listResponsesForIncident).toHaveBeenCalledTimes(1);
      await wrapper.vm.acknowledgeIncident();
      await flushPromises();
      expect(oncallService.listResponsesForIncident).toHaveBeenCalledTimes(2);
    });

    /// An unanswered page is still climbing the ladder — the fact worth a
    /// colour, and the one an empty dash used to hide.
    it("says a page is unanswered instead of printing a dash", async () => {
      wrapper = await withRecords([record()]);
      expect(wrapper.find('[data-test="incident-oncall-panel"]').text()).toContain(
        "Not acknowledged",
      );
    });

    /// A snoozed page looks exactly like a quiet one, which is how an incident
    /// gets forgotten.
    it("surfaces a snooze", async () => {
      wrapper = await withRecords([record({ snoozed_until: 1700003600000000 })]);
      expect(wrapper.find('[data-test="incident-oncall-snoozed"]').exists()).toBe(true);
    });

    /// An impacted team gets its own record. Taking `[0]` and discarding the
    /// rest hid every liaison the incident had woken.
    it("lists the teams paged alongside the owner", async () => {
      wrapper = await withRecords([
        record({
          id: "resp-2",
          team_id: "team_2",
          responder_role: "impacted",
          state: "acknowledged",
        }),
        record(),
      ]);
      const panel = wrapper.find('[data-test="incident-oncall-panel"]');
      // The owner's record is the headline whatever order the server sent.
      expect(panel.text()).toContain("Payments");
      expect(wrapper.find('[data-test="incident-oncall-liaisons"]').text()).toContain("Checkout");
    });

    /// OSS, feature-off and nothing-routed are the same calm fact: no panel.
    /// Cloud answers the unregistered on-call route with a 401, and a 401 logs the user out.
    it("does not ask for on-call records when on-call is off", async () => {
      store.state.zoConfig.oncall_enabled = false;
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      expect(oncallService.listResponsesForIncident).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="incident-oncall-panel"]').exists()).toBe(false);
    });
  });

  describe("AI credits", () => {
    const COSTS = { chat: 1, incident: 50, incident_reanalysis: 20 };
    const exhausted = (remedy: string) => ({
      isAxiosError: true,
      response: { status: 402, data: { error_type: "ai_credits_exhausted", remedy } },
    });

    const openAnalysis = async (isCloud = "false") => {
      awsConfig.isCloud = isCloud;
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.activeTab = "incidentAnalysis";
      await flushPromises();
    };

    afterEach(() => {
      awsConfig.isCloud = "false";
    });

    it("a 402 on Analyze shows the blocked banner with Plans and Retry, not a raw error", async () => {
      vi.mocked(incidentsService.triggerRca).mockRejectedValueOnce(exhausted("subscribe"));
      await openAnalysis();
      mockToast.mockClear();

      await wrapper.vm.analysis.rca.trigger();
      await flushPromises();

      expect(wrapper.find('[data-test="rca-blocked-banner"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="rca-plans-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="rca-blocked-retry-btn"]').exists()).toBe(true);
      expect(mockToast.mock.calls.some(([call]) => call.variant === "error")).toBe(false);
    });

    it("a contract org's 402 offers Contact sales", async () => {
      vi.mocked(incidentsService.triggerRca).mockRejectedValueOnce(
        exhausted("contact_account_manager"),
      );
      await openAnalysis();

      await wrapper.vm.analysis.rca.trigger();
      await flushPromises();

      expect(wrapper.find('[data-test="rca-contact-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="rca-plans-btn"]').exists()).toBe(false);
    });

    it("declining paid usage shows the blocked banner with Plans", async () => {
      vi.mocked(incidentsService.triggerRca).mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 412, data: { error_type: "paid_overage_consent_required" } },
      });
      mockPromptForConsent.mockResolvedValue(false);
      mockGetAiUsage.mockRejectedValue(new Error("off"));
      await openAnalysis("true");

      await wrapper.vm.analysis.rca.trigger();
      await flushPromises();

      expect(incidentsService.triggerRca).toHaveBeenCalledTimes(1);
      expect(wrapper.find('[data-test="rca-blocked-reason"]').text()).toBe(
        "Paid AI usage is off, so this request wasn't sent.",
      );
      expect(wrapper.find('[data-test="rca-plans-btn"]').exists()).toBe(true);
    });

    it("a run refused from another tab closes its dialog and shows why", async () => {
      vi.mocked(incidentsService.triggerRca).mockRejectedValueOnce(exhausted("subscribe"));
      await openAnalysis();
      wrapper.vm.openTab("overview");
      wrapper.vm.openGuidance("look at the pool");
      await flushPromises();
      expect(wrapper.find('[data-test="rca-blocked-banner"]').exists()).toBe(false);

      await wrapper.vm.analysis.rca.trigger({ guidance: "look at the pool" });
      await flushPromises();

      expect(wrapper.vm.guidanceOpen).toBe(false);
      expect(wrapper.vm.activeTab).toBe("incidentAnalysis");
      expect(wrapper.find('[data-test="rca-blocked-banner"]').exists()).toBe(true);
      expect(wrapper.vm.analysis.rca.refusal.retry.guidance).toBe("look at the pool");
    });

    it("the blocked banner clears once a run starts", async () => {
      vi.mocked(incidentsService.triggerRca).mockRejectedValueOnce(exhausted("subscribe"));
      await openAnalysis();
      await wrapper.vm.analysis.rca.trigger();
      await flushPromises();
      expect(wrapper.vm.analysis.rca.refusal).not.toBeNull();

      wrapper.vm.incidentDetails.rca = rcaSummary({ run_id: "run-9", state: "running" });
      await flushPromises();

      expect(wrapper.vm.analysis.rca.refusal).toBeNull();
      expect(wrapper.find('[data-test="rca-blocked-banner"]').exists()).toBe(false);
    });

    it("the blocked banner does not carry over to another incident", async () => {
      vi.mocked(incidentsService.triggerRca).mockRejectedValueOnce(exhausted("subscribe"));
      await openAnalysis();
      await wrapper.vm.analysis.rca.trigger();
      await flushPromises();
      expect(wrapper.vm.analysis.rca.refusal).not.toBeNull();

      vi.mocked(incidentsService.get).mockResolvedValueOnce({
        data: createIncidentWithAlerts({ id: "2" }),
      } as never);
      router.currentRoute.value = {
        ...router.currentRoute.value,
        params: { id: "2" },
      } as never;
      await flushPromises();

      expect(wrapper.vm.incidentDetails.id).toBe("2");
      expect(wrapper.vm.analysis.rca.refusal).toBeNull();
    });

    it("Cloud shows the Analyze cost from the org's AI usage", async () => {
      mockGetAiUsage.mockResolvedValue({ data: { costs: COSTS } });
      await openAnalysis("true");

      expect(mockGetAiUsage).toHaveBeenCalledWith("default");
      expect(wrapper.find('[data-test="rca-credit-cost"]').text()).toBe("Uses 50 AI credits");
    });

    it("shows no cost outside Cloud, or when the usage read fails", async () => {
      await openAnalysis();
      expect(mockGetAiUsage).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="rca-credit-cost"]').exists()).toBe(false);
      wrapper.unmount();

      mockGetAiUsage.mockRejectedValue(new Error("off"));
      await openAnalysis("true");
      expect(wrapper.find('[data-test="rca-credit-cost"]').exists()).toBe(false);
    });

    it("the severity re-run prompt names the re-analysis cost when it is known", async () => {
      mockGetAiUsage.mockResolvedValue({ data: { costs: COSTS } });
      await openAnalysis("true");
      vi.mocked(incidentsService.updateIncident).mockResolvedValueOnce({
        data: { severity: "P2", analysis_in_flight: false },
      } as never);

      await wrapper.vm.updateSeverity("P2");
      await flushPromises();

      expect(mockConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message:
            "Severity has changed. Would you like AI to re-analyze this incident? It uses 20 AI credits.",
        }),
      );
    });

    it("the severity re-run prompt has no cost when it is unknown", async () => {
      await openAnalysis();
      vi.mocked(incidentsService.updateIncident).mockResolvedValueOnce({
        data: { severity: "P2", analysis_in_flight: false },
      } as never);

      await wrapper.vm.updateSeverity("P2");
      await flushPromises();

      expect(mockConfirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Severity has changed. Would you like AI to re-analyze this incident?",
        }),
      );
    });
  });

  describe("Incident Map", () => {
    const original = {
      isEnterprise: awsConfig.isEnterprise,
      features: store.state.zoConfig.features,
    };
    const T = 1700000000000000;
    const other = (id: string, service: string, title: string) => ({
      id,
      title,
      service,
      status: "open" as const,
      severity: "P2" as const,
      first_alert_at: T,
      last_alert_at: T,
    });
    const link = (from: string, to: string, kind: "likely_cause" | "possibly_related") => ({
      from,
      to,
      kind,
      updated_at: T,
      path: [
        {
          client: "checkout",
          server: "payments",
          trace_stream: "default",
          evidence: [{ type: "errors" as const, failed: 5, total: 10, ratio: 0.5, since: T }],
        },
      ],
    });
    const links = [
      {
        incident: other("pay", "payments", "High 5xx rate"),
        relation: "caused_by" as const,
        link: link("pay", "1", "likely_cause"),
      },
      {
        incident: other("ref", "refunds", "Error rate"),
        relation: "causing" as const,
        link: link("1", "ref", "likely_cause"),
      },
      {
        incident: other("led", "ledger", "Pod restarts"),
        relation: "related" as const,
        link: link("1", "led", "possibly_related"),
      },
    ];
    const mountIncident = async (over: Partial<IncidentWithAlerts> = {}) => {
      vi.mocked(incidentsService.get).mockResolvedValue({
        data: { ...createIncidentWithAlerts({ id: "1" }), ...over },
      } as never);
      wrapper = await createWrapper({}, {}, "1", {
        IncidentServiceMapTab: {
          name: "IncidentServiceMapTab",
          props: ["incident"],
          template: "<div data-test='map-tab-stub' />",
        },
      });
      wrapper.vm.activeTab = "overview";
      await flushPromises();
    };
    const tabNames = () => wrapper.vm.shownTabs as string[];

    beforeEach(() => {
      awsConfig.isEnterprise = "true";
      store.state.zoConfig.features = {};
    });

    afterEach(() => {
      awsConfig.isEnterprise = original.isEnterprise;
      store.state.zoConfig.features = original.features;
      localStorage.removeItem("o2_incident_detail_tab_order");
    });

    it("shows the incidents linked to this one, grouped, each with its evidence", async () => {
      await mountIncident({ links } as never);

      const strip = wrapper.get('[data-test="incident-links-strip"]');
      const groups = ["caused_by", "causing", "related"].map((relation) =>
        strip.get(`[data-test="incident-link-list-${relation}"]`).text(),
      );
      expect(groups[0]).toContain("Likely caused by");
      expect(groups[0]).toContain("payments · High 5xx rate");
      expect(groups[0]).toContain("Calls from checkout to payments failing since");
      expect(groups[1]).toContain("Likely causing");
      expect(groups[1]).toContain("refunds · Error rate");
      expect(groups[2]).toContain("Possibly related");
      expect(groups[2]).toContain("ledger · Pod restarts");
    });

    it("opens a linked incident, and the map for this one", async () => {
      await mountIncident({ links } as never);
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined);

      await wrapper.get('[data-test="incident-link-list-item-pay"]').trigger("click");
      expect(push).toHaveBeenLastCalledWith({
        name: "incidentDetail",
        params: { id: "pay" },
        query: { org_identifier: "default" },
      });

      await wrapper.get('[data-test="incident-links-strip-open-map"]').trigger("click");
      expect(push).toHaveBeenLastCalledWith({
        name: "incidentMap",
        query: {
          org_identifier: "default",
          incident: "1",
          from: expect.any(String),
          to: expect.any(String),
        },
      });
    });

    it("shows no strip without links, or for a viewer the response sent none to", async () => {
      await mountIncident();
      expect(wrapper.find('[data-test="incident-links-strip"]').exists()).toBe(false);
      wrapper.unmount();

      await mountIncident({ links: [] } as never);
      expect(wrapper.find('[data-test="incident-links-strip"]').exists()).toBe(false);
    });

    it("points the Service graph button at the map, centred on this incident", async () => {
      await mountIncident();
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined);

      await wrapper.get('[data-test="incident-overview-service-graph"]').trigger("click");

      expect(push).toHaveBeenLastCalledWith({
        name: "incidentMap",
        query: {
          org_identifier: "default",
          incident: "1",
          from: expect.any(String),
          to: expect.any(String),
        },
      });
    });

    it("opens the map from the Service graph button without the Traces licence", async () => {
      store.state.zoConfig.features = { traces: "locked" };
      await mountIncident();
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
      const button = wrapper.get('[data-test="incident-overview-service-graph"]');

      expect(wrapper.find('[data-test="incident-overview-service-link"]').exists()).toBe(false);
      expect(button.attributes("aria-disabled")).toBeUndefined();
      expect(button.find('[data-test="o-icon"]').exists()).toBe(false);
      await button.trigger("click");

      expect(push).toHaveBeenLastCalledWith(expect.objectContaining({ name: "incidentMap" }));
    });

    it("puts the Service map tab after Activity and opens the map on it", async () => {
      await mountIncident();

      const names = tabNames();
      expect(names[names.indexOf("activity") + 1]).toBe("serviceGraph");
      const tab = wrapper.get('[data-test="incident-service-map-tab"]');
      expect(tab.text()).toBe("Service map");

      wrapper.vm.activeTab = "serviceGraph";
      await flushPromises();
      const stub = wrapper.findComponent({ name: "IncidentServiceMapTab" });
      expect(stub.props("incident")).toMatchObject({ id: "1" });
    });

    it("keeps the Service map where a saved order put it", async () => {
      localStorage.setItem(
        "o2_incident_detail_tab_order",
        JSON.stringify(["serviceGraph", "incidentAnalysis", "report", "overview", "activity"]),
      );
      await mountIncident();

      expect(tabNames()[0]).toBe("serviceGraph");
    });

    it("hides the Service map outside Enterprise, and keeps it when Traces is license-locked", async () => {
      awsConfig.isEnterprise = "false";
      await mountIncident({ links } as never);
      expect(tabNames()).not.toContain("serviceGraph");
      expect(wrapper.find('[data-test="incident-service-map-tab"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="incident-overview-service-graph"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="incident-links-strip-open-map"]').exists()).toBe(false);
      wrapper.unmount();

      awsConfig.isEnterprise = "true";
      store.state.zoConfig.features = { traces: "locked" };
      await mountIncident();
      expect(tabNames()).toContain("serviceGraph");
    });
  });

  describe("Triage with AutoResolve", () => {
    const BUTTON = '[data-test="incident-autoresolve-triage"]';
    const COMPOSER = '[data-test="incident-autoresolve-composer"]';
    const zoConfig = store.state.zoConfig as Record<string, unknown>;
    const autoresolve = vi.mocked(autoresolveService);
    const answer = (run: Record<string, unknown> | null = null) =>
      axiosReply({
        incident_id: "1",
        run,
        related: [],
        suggested_goal: "Roll back checkout",
        prior_analysis: true,
      });

    // The flag is set in the same tick as the mount, so each read answers with the case's mock.
    const openIncident = async (enabled = true, query: Record<string, string> = {}) => {
      zoConfig.autoresolve_enabled = enabled;
      router.currentRoute.value.query = query;
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      await flushPromises();
    };

    beforeEach(() => {
      queryClient.clear();
      autoresolve.getIncident.mockResolvedValue(answer());
      autoresolve.listRuns.mockResolvedValue(axiosReply({ runs: [], total: 0 }));
      autoresolve.getSummary.mockResolvedValue(axiosReply(autoresolveSummary()));
      vi.mocked(aiToolsetsService.list).mockResolvedValue(
        axiosReply({ toolsets: [{ id: "c1", name: "Cluster" }] }),
      );
    });
    afterEach(() => {
      delete zoConfig.autoresolve_enabled;
      router.currentRoute.value.query = {};
      queryClient.clear();
    });

    it("is not drawn when AutoResolve is off", async () => {
      await openIncident(false);

      expect(autoresolve.getIncident).not.toHaveBeenCalled();
      expect(wrapper.find(BUTTON).exists()).toBe(false);
    });

    it("is not drawn for someone AutoResolve refuses", async () => {
      autoresolve.getIncident.mockRejectedValue(
        Object.assign(new Error("refused"), { response: { status: 403 } }),
      );
      await openIncident();

      expect(wrapper.find(BUTTON).exists()).toBe(false);
    });

    it("opens the Analysis tab on the new-run box, from one read of the incident's AutoResolve", async () => {
      await openIncident();
      wrapper.vm.activeTab = "overview";
      await flushPromises();
      expect(wrapper.find(BUTTON).text()).toBe("Triage with AutoResolve");
      expect(wrapper.find(COMPOSER).exists()).toBe(false);

      await wrapper.find(BUTTON).trigger("click");
      await flushPromises();
      await flushPromises();

      expect(wrapper.vm.activeTab).toBe("incidentAnalysis");
      expect(wrapper.find(COMPOSER).exists()).toBe(true);
      const goal = wrapper.find('[data-test="autoresolve-goal-box-input"] textarea');
      expect((goal.element as HTMLTextAreaElement).value).toBe("Roll back checkout");
      expect(autoresolve.getIncident.mock.calls).toEqual([["default", "1"]]);
    });

    it("says View AutoResolve run while the incident's run is live, and opens that run", async () => {
      autoresolve.getIncident.mockResolvedValue(
        answer({
          run_id: "run-7",
          state: "investigating",
          live: true,
          autoresolve_id: null,
          name: null,
          goal: "Find why checkout fails",
          trigger: { kind: "person", label: "Started by ana@example.com" },
          created_at_us: 1,
          ended_at_us: null,
        }),
      );
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
      await openIncident();
      wrapper.vm.activeTab = "overview";
      await flushPromises();

      expect(wrapper.find(BUTTON).text()).toBe("View AutoResolve run");
      await wrapper.find(BUTTON).trigger("click");
      await flushPromises();

      expect(push).toHaveBeenCalledWith({
        name: "autoresolveRun",
        params: { id: "run-7" },
        query: { org_identifier: "default" },
      });
      expect(wrapper.vm.activeTab).toBe("overview");
      push.mockRestore();
    });

    it("?autoresolve=new opens the new-run box once and leaves the URL", async () => {
      const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined);
      await openIncident(true, { tab: "incidentAnalysis", autoresolve: "new", page: "3" });

      expect(replace.mock.calls).toEqual([[{ query: { page: "3", tab: "incidentAnalysis" } }]]);
      expect(wrapper.vm.activeTab).toBe("incidentAnalysis");
      expect(wrapper.find(COMPOSER).exists()).toBe(true);

      // Leaving the tab and coming back does not ask again.
      wrapper.vm.activeTab = "overview";
      await flushPromises();
      wrapper.vm.activeTab = "incidentAnalysis";
      await flushPromises();
      expect(wrapper.find('[data-test="incident-autoresolve"]').exists()).toBe(true);
      expect(wrapper.find(COMPOSER).exists()).toBe(false);
      replace.mockRestore();
    });
  });
});
