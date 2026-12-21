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
import { contextRegistry } from "@/composables/contextProviders";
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
import OTag from "@/lib/core/Badge/OTag.vue";
import alertsService from "@/services/alerts";
import autoresolveService from "@/services/autoresolve";
import aiToolsetsService from "@/services/ai_toolsets";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { autoresolveSummary } from "@/test/unit/helpers/alertAutoResolve";
import { firingAlertsQuery } from "@/services/alerts.queries";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import IncidentTimeline from "./IncidentTimeline.vue";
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
    const openTab = async (tab: string) => {
      wrapper.vm.activeTab = tab;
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
      ["repeated rows", twoAlerts, "3 firings · 2 alerts", "4"],
      ["one firing", [twoAlerts[0]], "1 firing · 1 alert", "1"],
      ["many rows", manyFirings, "1,234 firings · 1 alert", "1,234"],
    ])(
      "counts distinct firings and alerts, the tab badge the rows: %s",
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
        for (const tab of ["incidentAnalysis", "report"]) {
          await openTab(tab);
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
      wrapper.vm.editableStatus = "acknowledged";
      (incidentsService.unacknowledge as any).mockResolvedValue({
        data: { status: "open", acknowledged_by: null, acknowledged_at: null },
        ack: { changed: true },
      });
      await wrapper.vm.handleStatusChange("open");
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

    it("offers Unacknowledge in the status menu of an acknowledged incident", async () => {
      wrapper.vm.incidentDetails.status = "acknowledged";
      wrapper.vm.editableStatus = "acknowledged";
      await nextTick();
      expect(wrapper.vm.statusOptions[0]).toMatchObject({ label: "Unacknowledge", value: "open" });
      await wrapper.vm.handleStatusChange("open");
      await flushPromises();
      expect(incidentsService.unacknowledge).toHaveBeenCalledWith("default", "1");
      expect(incidentsService.updateStatus).not.toHaveBeenCalled();
    });

    it("should resolve incident", async () => {
      await wrapper.vm.resolveIncident();

      expect(incidentsService.updateStatus).toHaveBeenCalledWith("default", "1", "resolved");
    });

    it("should reopen incident", async () => {
      // Change status to resolved first
      wrapper.vm.incidentDetails.status = "resolved";

      await wrapper.vm.reopenIncident();

      expect(incidentsService.updateStatus).toHaveBeenCalledWith("default", "1", "open");
    });

    it.each([
      ["resolveIncident", "Resolve incident?"],
      ["reopenIncident", "Reopen incident?"],
    ])("%s asks first and changes nothing when cancelled", async (action, title) => {
      mockConfirm.mockResolvedValueOnce(false);

      await wrapper.vm[action]();

      expect(mockConfirm).toHaveBeenLastCalledWith(expect.objectContaining({ title }));
      expect(incidentsService.updateStatus).not.toHaveBeenCalled();
    });

    it.each([
      ["resolved", "Resolve incident?"],
      ["open", "Reopen incident?"],
    ])(
      "the status menu's %s asks first and changes nothing when cancelled",
      async (status, title) => {
        mockConfirm.mockResolvedValueOnce(false);

        await wrapper.vm.handleStatusChange(status);

        expect(mockConfirm).toHaveBeenLastCalledWith(expect.objectContaining({ title }));
        expect(incidentsService.updateStatus).not.toHaveBeenCalled();
      },
    );

    it("a reopen from the status menu drops the cleared resolve and acknowledgement", async () => {
      wrapper.vm.incidentDetails.status = "resolved";
      wrapper.vm.incidentDetails.resolved_at = 1700000000000000;
      wrapper.vm.incidentDetails.acknowledged_by = "ana@example.com";
      vi.mocked(incidentsService.updateStatus).mockResolvedValueOnce({
        data: { status: "open", resolved_at: null, acknowledged_by: null, acknowledged_at: null },
      } as never);

      await wrapper.vm.handleStatusChange("open");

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
      await wrapper.vm.triggerRca();

      expect(incidentsService.triggerRca).toHaveBeenCalledWith(
        "default",
        "1",
        { build_on_previous: false },
        expect.objectContaining({ signal: expect.anything() }),
      );
    });

    it("should reload incident details after RCA starts", async () => {
      vi.mocked(incidentsService.get).mockClear();

      await wrapper.vm.triggerRca();

      expect(incidentsService.get).toHaveBeenCalledWith("default", "1");
    });

    it("should handle RCA error", async () => {
      mockToast.mockClear();
      (incidentsService.triggerRca as any).mockRejectedValue(new Error("RCA failed"));

      await wrapper.vm.triggerRca();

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

      await wrapper.vm.triggerRca();

      expect(incidentsService.triggerRca).toHaveBeenCalledTimes(1);
      expect(mockPromptForConsent).not.toHaveBeenCalled();
      expect(mockToast).toHaveBeenCalledWith({
        variant: "error",
        message: "Investigation is not configured for this organization",
      });
      expect(wrapper.vm.rcaTriggering).toBe(false);
    });
  });

  describe("SRE Chat Integration", () => {
    beforeEach(async () => {
      wrapper = await createWrapper({}, {}, "1");

      await nextTick();
      await flushPromises();
    });

    it("should include the displayed report in context data", async () => {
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
      await wrapper.vm.reloadRca();
      await flushPromises();

      expect(incidentsService.getRcaRun).toHaveBeenCalledWith("default", "1", "run-7");
      expect(wrapper.vm.incidentContextData.rca_analysis).toContain("Report of run-7");
    });
  });

  describe("Utility Functions - Status Labels", () => {
    beforeEach(async () => {
      wrapper = await createWrapper();
    });

    it("should return status as-is for unknown status", () => {
      expect(wrapper.vm.getStatusLabel("custom-status")).toBe("custom-status");
    });
  });

  describe("Utility Functions - Trigger Durations", () => {
    beforeEach(async () => {
      wrapper = await createWrapper();
    });

    it("reads the period as minutes", () => {
      expect(wrapper.vm.formatPeriod(10)).toBe("10 min");
      expect(wrapper.vm.formatPeriod(90)).toBe("90 min");
    });

    it("reads the frequency as seconds", () => {
      expect(wrapper.vm.formatFrequency({ frequency: 3600, frequency_type: "minutes" })).toBe(
        "60 min",
      );
      expect(wrapper.vm.formatFrequency({ frequency: 90, frequency_type: "minutes" })).toBe(
        "1 min 30 sec",
      );
      expect(wrapper.vm.formatFrequency({ frequency: 30, frequency_type: "minutes" })).toBe(
        "30 sec",
      );
    });

    it("shows the cron expression for a cron frequency", () => {
      expect(
        wrapper.vm.formatFrequency({ frequency: 0, frequency_type: "cron", cron: "0 */5 * * * *" }),
      ).toBe("0 */5 * * * *");
    });

    it("shows N/A when the value is missing", () => {
      expect(wrapper.vm.formatPeriod(undefined)).toBe("N/A");
      expect(wrapper.vm.formatFrequency(undefined)).toBe("N/A");
    });
  });

  describe("Alert Details - threshold and silence", () => {
    const mountWithTriggerCondition = async (triggerCondition: Record<string, unknown>) => {
      (incidentsService.get as any).mockResolvedValue({
        data: {
          ...createIncidentWithAlerts({ id: "test-123" }),
          alerts: [{ id: "a1", name: "cpu_high", trigger_condition: triggerCondition }],
        },
      });
      wrapper = await createWrapper({}, {}, "test-123");
      await flushPromises();
      wrapper.vm.activeTab = "alertTriggers";
      wrapper.vm.handleTriggerRowClick("a1", 1);
      await nextTick();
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
      expect(wrapper.vm.rcaSummary).toBeNull();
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

      await wrapper.vm.triggerRca();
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
      ["UTC", "2023-11-14 22:13", "2023-11-14 22:00", "UTC", "2023-11-14 23:13"],
      ["America/New_York", "2023-11-14 17:13", "2023-11-14 17:00", "EST", "2023-11-14 18:13"],
    ])(
      "writes every time in the picked zone, %s, on Overview, Activity and Alert Triggers",
      async (zone, firstFiring, firstBucket, zoneName, mutedUntil) => {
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
        expect(wrapper.get('[data-test="incident-overview-alerts-caption"]').text()).toContain(
          firstBucket,
        );
        wrapper.vm.activeTab = "activity";
        await flushPromises();
        const activityTime = wrapper.findComponent(IncidentTimeline).props("formatTime");
        expect(activityTime(t0)).toMatch(new RegExp(`^${firstFiring} · `));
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
      expect(text.split("2023-11-14 22:13").length - 1).toBe(1);
      expect(overview().findAll('[data-test="incident-overview-timeline"]')).toHaveLength(1);
      for (const key of ["step-first", "step-peak", "step-latest", "fact-active", "fact-updated"]) {
        expect(overview().findAll(`[data-test="incident-overview-${key}"]`)).toHaveLength(1);
      }
      expect(wrapper.get('[data-test="incident-overview-step-peak"]').text()).toContain(
        "2023-11-14 22:30",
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
          expect(query.get("from")).toBe(String(wrapper.vm.telemetryTimeRange.startTime));
          if (status === "resolved")
            expect(query.get("to")).toBe(String(wrapper.vm.telemetryTimeRange.endTime));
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

    const menuStubs = {
      ODropdown: { template: "<div><slot name='trigger' /><slot /></div>" },
      ODropdownItem: {
        emits: ["select"],
        template: "<button v-bind='$attrs' @click=\"$emit('select')\"><slot /></button>",
      },
    };
    it.each([
      [
        "status",
        "incident-status-menu-resolved",
        () =>
          expect(incidentsService.updateStatus).toHaveBeenCalledWith("default", "1", "resolved"),
      ],
      [
        "severity",
        "incident-severity-menu-P3",
        () =>
          expect(incidentsService.updateIncident).toHaveBeenCalledWith("default", "1", {
            severity: "P3",
          }),
      ],
    ])(
      "the header %s chip's menu changes it through the incident API",
      async (_c, item, called) => {
        await openOverview({ status: "open", severity: "P1" }, menuStubs);
        expect(wrapper.find('[data-test^="incident-manage-"]').exists()).toBe(false);
        await wrapper.get(`[data-test="${item}"]`).trigger("click");
        await flushPromises();
        called();
      },
    );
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

      await wrapper.vm.refreshCorrelation();
      await flushPromises();

      // Access the (lazy) computed first so it evaluates and invokes the helper.
      expect(wrapper.vm.correlationChipDimensions).toEqual({ k8s_pod_name: "pod-abc" });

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

      await wrapper.vm.refreshCorrelation();
      await flushPromises();

      expect(wrapper.vm.correlationData.logStreams).toEqual([]);
      expect(wrapper.vm.correlationData.traceStreams[0].filters).toEqual({
        service_name: "checkout",
        status_code: "ERROR",
      });
      expect(wrapper.vm.hasAnyStreams).toBe(true);
    });

    it("should pass matchedSetId/chipDimensions to the metrics TelemetryCorrelationDashboard", async () => {
      (incidentsService.getCorrelatedStreams as any).mockResolvedValue(correlatedStreamsWithSet());

      await wrapper.vm.refreshCorrelation();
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
      await wrapper.vm.refreshCorrelation();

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
      (incidentsService.getCorrelatedStreams as any).mockResolvedValue(null);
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
        { triggers, window: wrapper.vm.telemetryTimeRange },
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
      await wrapper.vm.refreshCorrelation();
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
      (incidentsService.getCorrelatedStreams as any).mockResolvedValue(null);
      fetchSpy = vi
        .spyOn(queryClient, "fetchQuery")
        .mockResolvedValue({ schema: [{ name: "service_name" }] } as never);
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      await wrapper.vm.refreshCorrelation();
      await flushPromises();

      expect(wrapper.vm.correlationData.serviceName).toBe(`dimension-match-${row.service_name}`);
      expect(wrapper.vm.correlationData.displayServiceName).toBe(row.display_name);
      expect(wrapper.vm.correlationData.logStreams[0].filters).toEqual({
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
      (incidentsService.getCorrelatedStreams as any).mockResolvedValue(null);
      (serviceStreamsApi.getSemanticGroups as any).mockResolvedValue({
        data: [{ id: "k8s-namespace", fields: ["namespace", "k8s_ns", "k8s_namespace_name"] }],
      });
      fetchSpy = vi.spyOn(queryClient, "fetchQuery").mockResolvedValue({
        schema: [{ name: "k8s_namespace_name" }, { name: "namespace" }],
      } as never);
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      await wrapper.vm.refreshCorrelation();
      await flushPromises();

      const [stream] = wrapper.vm.correlationData.logStreams;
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
      expect(panel.find('[data-test="rca-thread-column"]').exists()).toBe(true);
      expect(panel.find('[data-test="rca-thread-live-pill"]').exists()).toBe(true);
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
        "AutoObserve opened this incident from a stream finding, so there is no alert rule to show.",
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
      expect(body.classes()).toEqual(["flex-1", "overflow-auto", "p-3"]);
      expect(body.text()).toBe(
        "AutoObserve opened this incident from a stream finding. Its stream details are not available.",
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
      expect(byTest("incident-trigger-details-body").text()).toBe("No alert details available");
      expect(byTest("incident-finding-details").exists()).toBe(false);
      wrapper.unmount();

      await openOn("alertTriggers", {
        group_values: { service: "api" },
        alerts: [{ id: "a1", name: "ops_quiet" }] as never,
        triggers: [createAlert({ alert_id: "a1", alert_name: "ops_quiet" })],
      });
      expect(byTest("incident-trigger-details-body").text()).toBe(
        "Click on a trigger in the table to view details",
      );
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
      const labels = wrapper
        .findAll("tbody tr")
        .map((row) =>
          row
            .findAll('[data-test="trigger-label-chip"], [data-test="trigger-label-more"]')
            .map((chip) => chip.text()),
        );
      expect(labels).toEqual([
        ["Finding: Stopped sending data", "Stream name: checkout", "Stream type: Logs"],
        ["env: prod"],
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
      expect(wrapper.vm.shownTabs).toEqual(wrapper.vm.tabOrder);
      expect(wrapper.vm.shownTabs).toEqual(expect.arrayContaining(["logs", "metrics", "traces"]));
      expect(byTest("autoobserve-issue-logs").exists()).toBe(false);
    });
  });

  describe("Load failure, refresh and alert selection", () => {
    const byTest = (id: string) => wrapper.find(`[data-test="${id}"]`);

    it("shows Incident not found for a 404 and hides the tabs", async () => {
      (incidentsService.get as any).mockRejectedValue({
        isAxiosError: true,
        response: { status: 404 },
      });
      wrapper = await createWrapper({}, {}, "gone");
      await flushPromises();
      expect(byTest("incident-detail-not-found").exists()).toBe(true);
      expect(byTest("incident-overview-tab").exists()).toBe(false);
    });

    it("shows a load error with Retry for any other failure, and Retry loads it", async () => {
      (incidentsService.get as any).mockRejectedValueOnce(new Error("boom"));
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      expect(byTest("incident-detail-load-error").exists()).toBe(true);

      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1" }),
      });
      wrapper.vm.retryLoad();
      await flushPromises();
      expect(byTest("incident-detail-load-error").exists()).toBe(false);
      expect(wrapper.vm.incidentDetails.id).toBe("1");
    });

    it("refresh re-reads the incident in place, without the page spinner", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1", alert_count: 1 }),
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1", alert_count: 4 }),
      });
      const done = wrapper.vm.refreshDetails();
      expect(wrapper.vm.loading).toBe(false);
      await done;
      await flushPromises();
      expect(wrapper.vm.incidentDetails.alert_count).toBe(4);
    });

    it("a failed refresh keeps the incident on screen", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1" }),
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      (incidentsService.get as any).mockRejectedValueOnce(new Error("boom"));
      await wrapper.vm.refreshDetails();
      await flushPromises();
      expect(wrapper.vm.incidentDetails.id).toBe("1");
      expect(wrapper.vm.loadError).toBeNull();
    });

    const held = () => {
      let release!: (value: unknown) => void;
      const promise = new Promise((resolve) => (release = resolve));
      return { promise, release };
    };
    const goTo = async (id: string, query: Record<string, string> = {}) => {
      router.currentRoute.value = { ...router.currentRoute.value, params: { id }, query } as any;
      await nextTick();
    };

    it("Refresh during the first load does not leave the spinner on", async () => {
      const groups = held();
      (serviceStreamsApi.getSemanticGroups as any).mockReturnValueOnce(groups.promise);
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1" }),
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      expect(wrapper.vm.loading).toBe(true);
      const calls = (incidentsService.get as any).mock.calls.length;
      await wrapper.vm.refreshDetails();
      expect(incidentsService.get).toHaveBeenCalledTimes(calls);
      groups.release({ data: [] });
      await flushPromises();
      expect(wrapper.vm.loading).toBe(false);
    });

    it("a poll that started before a status write does not paint the old status back", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      try {
        (incidentsService.get as any).mockResolvedValue({
          data: createIncidentWithAlerts({ id: "1", status: "open" }),
        });
        wrapper = await createWrapper({}, {}, "1");
        await flushPromises();
        const calls = (incidentsService.get as any).mock.calls.length;
        const poll = held();
        (incidentsService.get as any).mockReturnValueOnce(poll.promise);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(incidentsService.get).toHaveBeenCalledTimes(calls + 1);
        (incidentsService.updateStatus as any).mockResolvedValueOnce({
          data: createIncident({ id: "1", status: "resolved" }),
        });
        mockConfirm.mockResolvedValueOnce(true);
        await wrapper.vm.handleStatusChange("resolved");
        await flushPromises();
        expect(wrapper.vm.incidentDetails.status).toBe("resolved");
        poll.release({ data: createIncidentWithAlerts({ id: "1", status: "open" }) });
        await flushPromises();
        expect(wrapper.vm.incidentDetails.status).toBe("resolved");
      } finally {
        visibility.mockRestore();
        vi.useRealTimers();
      }
    });

    it("skips a poll tick while the previous poll is still in flight", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
      try {
        (incidentsService.get as any).mockResolvedValue({
          data: createIncidentWithAlerts({ id: "1", status: "open" }),
        });
        wrapper = await createWrapper({}, {}, "1");
        await flushPromises();
        const calls = (incidentsService.get as any).mock.calls.length;
        const poll = held();
        (incidentsService.get as any).mockReturnValueOnce(poll.promise);
        await vi.advanceTimersByTimeAsync(30_000);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(incidentsService.get).toHaveBeenCalledTimes(calls + 1);
        poll.release({ data: createIncidentWithAlerts({ id: "1", alert_count: 7 }) });
        await flushPromises();
        expect(wrapper.vm.incidentDetails.alert_count).toBe(7);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(incidentsService.get).toHaveBeenCalledTimes(calls + 2);
      } finally {
        visibility.mockRestore();
        vi.useRealTimers();
      }
    });

    it("hides the previous incident's header and actions while the next one loads", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "A" }),
      });
      wrapper = await createWrapper({}, {}, "A");
      await flushPromises();
      expect(byTest("incident-detail-refresh-btn").exists()).toBe(true);
      const next = held();
      (incidentsService.get as any).mockReturnValueOnce(next.promise);
      await goTo("B");
      await flushPromises();
      expect(wrapper.vm.incidentDetails).toBeNull();
      expect(byTest("incident-detail-refresh-btn").exists()).toBe(false);
      expect(byTest("incident-detail-title").exists()).toBe(false);
      next.release({ data: createIncidentWithAlerts({ id: "B" }) });
      await flushPromises();
      expect(wrapper.vm.incidentDetails.id).toBe("B");
    });

    it("a license error on the next incident leaves nothing of the previous one", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "A" }),
      });
      wrapper = await createWrapper({}, {}, "A");
      await flushPromises();
      (incidentsService.get as any).mockRejectedValueOnce({
        response: { status: 403, data: { code: 40001, error_detail: "incidents" } },
      });
      await goTo("B");
      await flushPromises();
      expect(byTest("incident-detail-license-denied").exists()).toBe(true);
      expect(wrapper.vm.incidentDetails).toBeNull();
      expect(byTest("incident-detail-title").exists()).toBe(false);
    });

    it("a link from a finding to a regular incident keeps the tab it asks for", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({
          id: "F",
          group_values: {
            autoobserve_finding: "stream_silence",
            stream_type: "logs",
            stream_name: "checkout",
          },
          triggers: [
            {
              ...createAlert({ alert_id: "autoobserve:f1", correlation_reason: "alert_id" }),
              alert_kind: "autoobserve",
            } as IncidentAlert,
          ],
        }),
      });
      wrapper = await createWrapper({}, {}, "F");
      await flushPromises();
      expect(wrapper.vm.shownTabs).not.toContain("metrics");
      const next = held();
      (incidentsService.get as any).mockReturnValueOnce(next.promise);
      await goTo("R", { tab: "metrics" });
      expect(wrapper.vm.activeTab).toBe("metrics");
      next.release({ data: createIncidentWithAlerts({ id: "R" }) });
      await flushPromises();
      expect(wrapper.vm.activeTab).toBe("metrics");
      router.currentRoute.value = { ...router.currentRoute.value, query: {} } as any;
    });

    it("Retry after a failed first load still opens the linked run", async () => {
      router.currentRoute.value = {
        ...router.currentRoute.value,
        query: { tab: "report", run: "run-retry" },
      } as any;
      (incidentsService.get as any).mockRejectedValueOnce(new Error("boom"));
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      expect(byTest("incident-detail-load-error").exists()).toBe(true);
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({
          id: "1",
          rca: rcaSummary({
            state: "completed",
            current_run: rcaRun({ state: "completed", run_id: "run-latest" }),
            report_run: rcaRunItem({ run_id: "run-latest" }),
            history: [rcaRunItem({ run_id: "run-latest" }), rcaRunItem({ run_id: "run-retry" })],
          }),
        }),
      });
      wrapper.vm.retryLoad();
      await flushPromises();
      expect(wrapper.vm.rcaViewedRun?.run_id).toBe("run-retry");
      router.currentRoute.value = { ...router.currentRoute.value, query: {} } as any;
    });

    it("Refresh re-reads the correlated telemetry against the new firings", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1" }),
      });
      (incidentsService.getCorrelatedStreams as any).mockResolvedValue({
        serviceName: "svc",
        matchedDimensions: {},
        additionalDimensions: {},
        logStreams: [{ stream_name: "app", stream_type: "Logs", filters: {} }],
        metricStreams: [],
        traceStreams: [],
        correlationData: {},
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.activeTab = "logs";
      await flushPromises();
      const calls = (incidentsService.getCorrelatedStreams as any).mock.calls.length;
      expect(calls).toBeGreaterThan(0);
      await wrapper.vm.refreshDetails();
      await flushPromises();
      expect(incidentsService.getCorrelatedStreams).toHaveBeenCalledTimes(calls + 1);
    });

    it("one Activity refresh sends one events read", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1" }),
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.activeTab = "activity";
      await flushPromises();
      const calls = (incidentsService.getEvents as any).mock.calls.length;
      await wrapper.vm.refreshDetails();
      await flushPromises();
      expect(incidentsService.getEvents).toHaveBeenCalledTimes(calls + 1);
    });

    it("selecting one firing highlights that firing, not every firing of its alert", async () => {
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.activeTab = "alertTriggers";
      await flushPromises();
      const table = () => wrapper.findComponent({ name: "IncidentAlertTriggersTable" });
      wrapper.vm.handleTriggerRowClick("a1", 5, "a1:5");
      await flushPromises();
      expect(table().props("selectedRowId")).toBe("a1:5");
      wrapper.vm.handleTriggerRowClick("a1", 9, "a1:9");
      await flushPromises();
      expect(table().props("selectedRowId")).toBe("a1:9");
    });

    it("Unacknowledge from the status menu asks with its own dialog", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1", status: "acknowledged" }),
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      mockConfirm.mockResolvedValueOnce(false);
      await wrapper.vm.handleStatusChange("open");
      expect(mockConfirm).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Unacknowledge incident?" }),
      );
    });

    it("hides Analysis and Report while AI analysis is off", async () => {
      store.state.zoConfig.incidents_rca_enabled = false;
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1" }),
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      expect(wrapper.vm.shownTabs).not.toContain("incidentAnalysis");
      expect(wrapper.vm.shownTabs).not.toContain("report");
      expect(["incidentAnalysis", "report"]).not.toContain(wrapper.vm.activeTab);
    });

    it("selects a trigger's alert by id when two alerts share a name", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: {
          ...createIncidentWithAlerts({ id: "1" }),
          alerts: [
            { id: "a1", name: "cpu_high", stream_type: "metrics" },
            {
              id: "a2",
              name: "cpu_high",
              stream_type: "logs",
              stream_name: "app",
              query_condition: { type: "sql", sql: "SELECT * FROM app" },
              trigger_condition: { period: 5 },
            },
          ],
        },
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.handleTriggerRowClick("a2", 1700000000000000);
      await flushPromises();
      expect(wrapper.vm.selectedAlert.id).toBe("a2");
      expect(wrapper.vm.selectedAlertRoute).toEqual(
        expect.objectContaining({ name: "alertDetail", params: { alert_id: "a2" } }),
      );
      expect(wrapper.vm.selectedLogsHref).not.toBe("");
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
      ["?tab=incidentAnalysis, none succeeded", "incidentAnalysis", null, "incidentAnalysis"],
      ["?tab=report", "report", null, "report"],
      ["no tab query and an analysis succeeded", undefined, succeeded, "incidentAnalysis"],
      ["no tab query and no analysis", undefined, null, "incidentAnalysis"],
      ["another incident after the Report tab", "report", null, "incidentAnalysis", "2"],
    ])(
      "opens the tab the link asks for, else the first tab: %s",
      async (_c, tab, rca, expected, next?: string) => {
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
        router.currentRoute.value = { ...router.currentRoute.value, query: {} } as any;
      },
    );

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

  describe("Alert Graph and Report tabs", () => {
    it("the Report tab shows the analysis panel's report view, and each tab opens the other", async () => {
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.activeTab = "report";
      await flushPromises();

      const panel = wrapper.findComponent({ name: "IncidentRCAAnalysis" });
      expect(panel.props("view")).toBe("report");
      panel.vm.$emit("open-analysis");
      await flushPromises();
      expect(wrapper.vm.activeTab).toBe("incidentAnalysis");

      wrapper.findComponent({ name: "IncidentRCAAnalysis" }).vm.$emit("open-report");
      await flushPromises();
      expect(wrapper.vm.activeTab).toBe("report");
    });
  });

  describe("Tab order", () => {
    afterEach(() => localStorage.removeItem("o2_incident_detail_tab_order"));

    it.each([
      [
        "drops unknown names and slots missing tabs after their default neighbour",
        ["logs", "gone", "overview"],
        ["incidentAnalysis", "report", "logs", "metrics", "traces", "overview", "activity"],
      ],
      [
        "slots the Report tab after Incident Analysis in an order saved before it existed",
        ["overview", "activity", "incidentAnalysis", "serviceGraph"],
        ["overview", "activity", "incidentAnalysis", "report", "serviceGraph"],
      ],
      [
        "keeps the Service map where an order saved with it put it",
        ["serviceGraph", "overview", "activity", "incidentAnalysis", "report", "alertTriggers"],
        ["serviceGraph", "overview", "activity", "incidentAnalysis", "report", "alertTriggers"],
      ],
      [
        "slots the Service map after Activity in an order saved without it",
        ["incidentAnalysis", "report", "overview", "activity", "alertTriggers", "logs"],
        ["incidentAnalysis", "report", "overview", "activity", "serviceGraph", "alertTriggers"],
      ],
    ])("migrates a saved tab order: %s", async (_case, saved, expected) => {
      localStorage.setItem("o2_incident_detail_tab_order", JSON.stringify(saved));
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();

      expect(wrapper.vm.tabOrder.slice(0, expected.length)).toEqual(expected);
    });

    it("applies and saves a drag reorder", async () => {
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();

      wrapper.vm.onTabReorder({ from: "traces", to: "overview", before: false });

      expect(wrapper.vm.tabOrder.slice(0, 4).join()).toBe(
        "incidentAnalysis,report,overview,traces",
      );
      expect(JSON.parse(localStorage.getItem("o2_incident_detail_tab_order")!)).toEqual(
        wrapper.vm.tabOrder,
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
      expect(wrapper.vm.editableSeverity).toBe("P3");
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

      expect(wrapper.vm.editableSeverity).toBe("P2");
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
    it("a late on-call read for the previous incident does not land on the next one", async () => {
      let releaseA!: (value: unknown) => void;
      (oncallService.listResponsesForIncident as any).mockImplementation(({ incident_id }: any) =>
        incident_id === "oc-A"
          ? new Promise((resolve) => (releaseA = resolve))
          : Promise.resolve({ data: [record({ id: "resp-B", team_id: "team_2" })] }),
      );
      (oncallService.listTeams as any).mockResolvedValue({ data: [] });
      (incidentsService.get as any).mockImplementation((_org: string, id: string) =>
        Promise.resolve({ data: createIncidentWithAlerts({ id }) }),
      );
      wrapper = await createWrapper({}, {}, "oc-A");
      await flushPromises();
      router.currentRoute.value = {
        ...router.currentRoute.value,
        params: { id: "oc-B" },
      } as any;
      await flushPromises();
      expect(wrapper.vm.oncallResponse?.id).toBe("resp-B");
      releaseA({ data: [record({ id: "resp-A" })] });
      await flushPromises();
      expect(wrapper.vm.oncallResponse?.id).toBe("resp-B");
    });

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

      await wrapper.vm.triggerRca();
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

      await wrapper.vm.triggerRca();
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

      await wrapper.vm.triggerRca();
      await flushPromises();

      expect(incidentsService.triggerRca).toHaveBeenCalledTimes(1);
      expect(wrapper.find('[data-test="rca-blocked-reason"]').text()).toBe(
        "Paid AI usage is off, so this request wasn't sent.",
      );
      expect(wrapper.find('[data-test="rca-plans-btn"]').exists()).toBe(true);
    });

    it("the blocked banner clears once a run starts", async () => {
      vi.mocked(incidentsService.triggerRca).mockRejectedValueOnce(exhausted("subscribe"));
      await openAnalysis();
      await wrapper.vm.triggerRca();
      await flushPromises();
      expect(wrapper.vm.rcaRefusal).not.toBeNull();

      wrapper.vm.incidentDetails.rca = rcaSummary({ run_id: "run-9", state: "running" });
      await flushPromises();

      expect(wrapper.vm.rcaRefusal).toBeNull();
      expect(wrapper.find('[data-test="rca-blocked-banner"]').exists()).toBe(false);
    });

    it("the blocked banner does not carry over to another incident", async () => {
      vi.mocked(incidentsService.triggerRca).mockRejectedValueOnce(exhausted("subscribe"));
      await openAnalysis();
      await wrapper.vm.triggerRca();
      await flushPromises();
      expect(wrapper.vm.rcaRefusal).not.toBeNull();

      vi.mocked(incidentsService.get).mockResolvedValueOnce({
        data: createIncidentWithAlerts({ id: "2" }),
      } as never);
      router.currentRoute.value = {
        ...router.currentRoute.value,
        params: { id: "2" },
      } as never;
      await flushPromises();

      expect(wrapper.vm.incidentDetails.id).toBe("2");
      expect(wrapper.vm.rcaRefusal).toBeNull();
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

    it("hides the Service map outside Enterprise and when Traces is license-locked", async () => {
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
      expect(tabNames()).not.toContain("serviceGraph");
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

    it("consumes a compose request added to the open Analysis tab", async () => {
      await openIncident(true, { tab: "incidentAnalysis", page: "3" });
      expect(wrapper.find(COMPOSER).exists()).toBe(false);
      const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined);
      const route = router.currentRoute.value;
      router.currentRoute.value = { ...route, query: { ...route.query, autoresolve: "new" } };
      await flushPromises();

      expect(wrapper.find(COMPOSER).exists()).toBe(true);
      expect(replace.mock.calls).toEqual([[{ query: { page: "3", tab: "incidentAnalysis" } }]]);
      replace.mockRestore();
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

    describe("while AI analysis is off", () => {
      beforeEach(() => {
        store.state.zoConfig.incidents_rca_enabled = false;
      });

      it("keeps Analysis for AutoResolve, and ?autoresolve=new opens its new-run box once", async () => {
        const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined);
        await openIncident(true, { autoresolve: "new", page: "3" });

        expect(wrapper.vm.shownTabs).toContain("incidentAnalysis");
        expect(wrapper.vm.shownTabs).not.toContain("report");
        expect(wrapper.vm.activeTab).toBe("incidentAnalysis");
        expect(wrapper.find(COMPOSER).exists()).toBe(true);
        expect(replace.mock.calls[0]).toEqual([{ query: { page: "3" } }]);
        expect(replace.mock.calls.every(([to]) => !("autoresolve" in (to as any).query))).toBe(
          true,
        );

        wrapper.vm.activeTab = "overview";
        await flushPromises();
        wrapper.vm.activeTab = "incidentAnalysis";
        await flushPromises();
        expect(wrapper.find(COMPOSER).exists()).toBe(false);
        replace.mockRestore();
      });

      it("Triage opens the Analysis tab on the new-run box", async () => {
        await openIncident();
        wrapper.vm.activeTab = "overview";
        await flushPromises();

        await wrapper.find(BUTTON).trigger("click");
        await flushPromises();
        await flushPromises();

        expect(wrapper.vm.activeTab).toBe("incidentAnalysis");
        expect(wrapper.vm.shownTabs).toContain("incidentAnalysis");
        expect(wrapper.find(COMPOSER).exists()).toBe(true);
      });

      it("hides Analysis when AutoResolve is off too", async () => {
        await openIncident(false);

        expect(wrapper.vm.shownTabs).not.toContain("incidentAnalysis");
        expect(wrapper.vm.shownTabs).not.toContain("report");
      });
    });

    it("keeps Analysis and Report while AI analysis is on, with AutoResolve off", async () => {
      await openIncident(false);

      expect(wrapper.vm.shownTabs).toContain("incidentAnalysis");
      expect(wrapper.vm.shownTabs).toContain("report");
    });
  });

  describe("polling keeps what the page already shows", () => {
    const held = () => {
      let release!: (value: unknown) => void;
      const promise = new Promise((resolve) => (release = resolve));
      return { promise, release };
    };
    let visibility: { mockRestore: () => void };
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    });
    afterEach(() => {
      visibility.mockRestore();
      vi.useRealTimers();
    });
    const tick = () => vi.advanceTimersByTimeAsync(30_000);
    const holdNextPoll = async () => {
      const poll = held();
      (incidentsService.get as any).mockReturnValueOnce(poll.promise);
      await tick();
      return poll;
    };
    const getCalls = () => (incidentsService.get as any).mock.calls.length;

    it("a poll with the same firing times keeps the telemetry range, a new firing moves it", async () => {
      (incidentsService.get as any).mockImplementation(() =>
        Promise.resolve({
          data: createIncidentWithAlerts({ id: "1", last_alert_at: 1700000000000000 }),
        }),
      );
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      const ranges = vi.fn();
      wrapper.vm.$watch("telemetryTimeRange", ranges);
      const before = wrapper.vm.telemetryTimeRange;
      const calls = getCalls();

      await tick();
      await flushPromises();
      expect(getCalls()).toBe(calls + 1);
      expect(wrapper.vm.telemetryTimeRange).toBe(before);
      expect(ranges).not.toHaveBeenCalled();

      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1", last_alert_at: 1700000600000000 }),
      });
      await tick();
      await flushPromises();
      expect(ranges).toHaveBeenCalledTimes(1);
      expect(wrapper.vm.telemetryTimeRange.endTime).toBe(1700000600000000 + 15 * 60 * 1000000);
    });

    it("a poll that started before a severity write does not paint the old severity back", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1", severity: "P3" }),
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      const poll = await holdNextPoll();
      (incidentsService.updateIncident as any).mockResolvedValueOnce({ data: { severity: "P1" } });
      await wrapper.vm.updateSeverity("P1");
      poll.release({ data: createIncidentWithAlerts({ id: "1", severity: "P3" }) });
      await flushPromises();
      expect(wrapper.vm.incidentDetails.severity).toBe("P1");
      expect(wrapper.vm.editableSeverity).toBe("P1");
    });

    it("a poll that started before a title write does not paint the old title back", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1", title: "Old" }),
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      const poll = await holdNextPoll();
      (incidentsService.updateIncident as any).mockResolvedValueOnce({ data: { title: "New" } });
      await wrapper.vm.saveTitleEdit("New");
      poll.release({ data: createIncidentWithAlerts({ id: "1", title: "Old" }) });
      await flushPromises();
      expect(wrapper.vm.incidentDetails.title).toBe("New");
    });

    it("a poll that started before an RCA re-read keeps the newer run state", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1", status: "open" }),
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      const poll = await holdNextPoll();
      const started = rcaSummary({ state: "completed", current_run: rcaRun({ run_id: "run-9" }) });
      (incidentsService.get as any).mockResolvedValueOnce({
        data: createIncidentWithAlerts({ id: "1", rca: started }),
      });
      await wrapper.vm.reloadRca();
      expect(wrapper.vm.incidentDetails.rca).toEqual(started);
      poll.release({ data: createIncidentWithAlerts({ id: "1", alert_count: 9, rca: null }) });
      await flushPromises();
      expect(wrapper.vm.incidentDetails.alert_count).toBe(9);
      expect(wrapper.vm.incidentDetails.rca).toEqual(started);
    });

    it("a poll does not replace the run state while its live stream is open", async () => {
      const running = rcaSummary({ state: "running", run_id: "run-2" });
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1", rca: running }),
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      const streams = connections.length;
      expect(streams).toBeGreaterThan(0);
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({
          id: "1",
          alert_count: 9,
          rca: rcaSummary({ state: "completed", run_id: "run-1" }),
        }),
      });
      await tick();
      await flushPromises();
      expect(wrapper.vm.incidentDetails.alert_count).toBe(9);
      expect(wrapper.vm.incidentDetails.rca.state).toBe("running");
      expect(connections.length).toBe(streams);
    });

    it("a status write that lands after switching incidents leaves the new incident alone", async () => {
      (incidentsService.get as any).mockImplementation((_org: string, id: string) =>
        Promise.resolve({ data: createIncidentWithAlerts({ id, status: "open" }) }),
      );
      wrapper = await createWrapper({}, {}, "sw-A");
      await flushPromises();
      const write = held();
      (incidentsService.updateStatus as any).mockReturnValueOnce(write.promise);
      mockConfirm.mockResolvedValueOnce(true);
      const resolving = wrapper.vm.handleStatusChange("resolved");
      await flushPromises();
      const nextLoad = held();
      (incidentsService.get as any).mockReturnValueOnce(nextLoad.promise);
      router.currentRoute.value = { ...router.currentRoute.value, params: { id: "sw-B" } } as any;
      await flushPromises();
      write.release({ data: createIncident({ id: "sw-A", status: "resolved" }) });
      await resolving;
      nextLoad.release({ data: createIncidentWithAlerts({ id: "sw-B", status: "open" }) });
      await flushPromises();
      expect(wrapper.vm.incidentDetails?.id).toBe("sw-B");
      expect(wrapper.vm.incidentDetails.status).toBe("open");
    });

    it("a poll that finds the incident deleted shows Incident not found", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: createIncidentWithAlerts({ id: "1" }),
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      (incidentsService.get as any).mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 404 },
      });
      await tick();
      await flushPromises();
      expect(wrapper.vm.incidentDetails).toBeNull();
      expect(wrapper.find('[data-test="incident-detail-not-found"]').exists()).toBe(true);
    });

    it("a firing whose alert definition is missing says so instead of asking for a click", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: {
          ...createIncidentWithAlerts({ id: "1" }),
          alerts: [{ id: "a1", name: "cpu_high", stream_type: "metrics" }],
        },
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.activeTab = "alertTriggers";
      wrapper.vm.handleTriggerRowClick("gone", 1700000000000000, "gone:1");
      await flushPromises();
      const body = wrapper.find('[data-test="incident-trigger-details-body"]');
      expect(body.find('[data-test="incident-trigger-definition-unavailable"]').text()).toBe(
        "Alert definition unavailable",
      );
      expect(body.text()).not.toContain("Click on a trigger");
    });

    it("a clicked firing with no alerts loaded still says its definition is unavailable", async () => {
      (incidentsService.get as any).mockResolvedValue({
        data: { ...createIncidentWithAlerts({ id: "1" }), alerts: [] },
      });
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      wrapper.vm.activeTab = "alertTriggers";
      wrapper.vm.handleTriggerRowClick("gone", 1700000000000000, "gone:1");
      await flushPromises();
      const body = wrapper.find('[data-test="incident-trigger-details-body"]');
      expect(body.find('[data-test="incident-trigger-definition-unavailable"]').text()).toBe(
        "Alert definition unavailable",
      );
      expect(body.text()).not.toContain("No alert details available");
    });

    it("a poll with nothing new does not re-register the assistant context", async () => {
      (incidentsService.get as any).mockImplementation(() =>
        Promise.resolve({ data: createIncidentWithAlerts({ id: "1" }) }),
      );
      wrapper = await createWrapper({}, {}, "1");
      await flushPromises();
      const register = vi.spyOn(contextRegistry, "register");
      try {
        await tick();
        await flushPromises();
        expect(register).not.toHaveBeenCalled();
        (incidentsService.get as any).mockResolvedValue({
          data: createIncidentWithAlerts({ id: "1", title: "Renamed elsewhere" }),
        });
        await tick();
        await flushPromises();
        expect(register).toHaveBeenCalledTimes(1);
      } finally {
        register.mockRestore();
      }
    });

    describe("on-call", () => {
      beforeEach(() => {
        store.state.zoConfig.oncall_enabled = true;
      });
      afterEach(() => {
        delete store.state.zoConfig.oncall_enabled;
      });
      const responder = (id: string) => ({
        id,
        org_id: "default",
        subject: { subject_type: "alert", source_id: "alert-1", firing: 1 },
        team_id: null,
        priority: 2,
        state: "triggered",
        opened_at: 1700000000000000,
        responder_role: "owner",
      });

      it("keeps the last answer across a failed poll read and drops it with the incident", async () => {
        (incidentsService.get as any).mockImplementation((_org: string, id: string) =>
          Promise.resolve({
            data: createIncidentWithAlerts({ id, updated_at: 1700000000000001 }),
          }),
        );
        const fetchSpy = vi.spyOn(queryClient, "fetchQuery");
        try {
          fetchSpy.mockResolvedValueOnce([responder("resp-keep")]);
          wrapper = await createWrapper({}, {}, "oc-keep");
          await flushPromises();
          expect(wrapper.vm.oncallResponse?.id).toBe("resp-keep");

          (incidentsService.get as any).mockImplementation((_org: string, id: string) =>
            Promise.resolve({
              data: createIncidentWithAlerts({ id, updated_at: 1700000000000002 }),
            }),
          );
          fetchSpy.mockRejectedValueOnce(new Error("blip"));
          await tick();
          await flushPromises();
          expect(fetchSpy).toHaveBeenCalledTimes(2);
          expect(wrapper.vm.oncallResponse?.id).toBe("resp-keep");

          const next = held();
          (incidentsService.get as any).mockReturnValueOnce(next.promise);
          router.currentRoute.value = {
            ...router.currentRoute.value,
            params: { id: "oc-other" },
          } as any;
          await flushPromises();
          expect(wrapper.vm.oncallResponse).toBeNull();
        } finally {
          fetchSpy.mockRestore();
        }
      });

      it("a poll that changed nothing does not ask on-call again", async () => {
        (incidentsService.get as any).mockImplementation(() =>
          Promise.resolve({ data: createIncidentWithAlerts({ id: "oc-same" }) }),
        );
        const fetchSpy = vi.spyOn(queryClient, "fetchQuery").mockResolvedValue([]);
        try {
          wrapper = await createWrapper({}, {}, "oc-same");
          await flushPromises();
          const reads = fetchSpy.mock.calls.length;
          await tick();
          await flushPromises();
          expect(getCalls()).toBeGreaterThan(1);
          expect(fetchSpy).toHaveBeenCalledTimes(reads);
        } finally {
          fetchSpy.mockRestore();
        }
      });
    });
  });
});
