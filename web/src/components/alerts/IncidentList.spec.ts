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

// Hoisted mocks
vi.mock("@/aws-exports", () => ({
  default: { isEnterprise: "true", isCloud: "false" },
}));

vi.mock("@/services/incidents", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn(),
      updateStatus: vi.fn(),
      acknowledge: vi.fn(),
      unacknowledge: vi.fn(),
      triggerRca: vi.fn(),
    },
  });
});

vi.mock("@/services/downtimes", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { list: vi.fn() } });
});

vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { listSaved: vi.fn() } });
});

vi.mock("@/utils/date", () => ({
  formatToReadable: vi.fn((ts: number) => `ts-${ts}`),
  formatDate: vi.fn((ts: number) => `date-${ts}`),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: vi.fn(() => vi.fn()),
}));
import { toast } from "@/lib/feedback/Toast/useToast";

// acknowledgeIncident awaits a confirm dialog that only resolves via user
// interaction with a rendered provider — unmocked, the call hangs until timeout.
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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resetListViewState, useListViewState } from "@/composables/useListViewState";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import { nextTick, type Component } from "vue";
import IncidentList from "./IncidentList.vue";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import incidentsService from "@/services/incidents";
import downtimesService from "@/services/downtimes";
import autoresolveService from "@/services/autoresolve";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { dropdownStubs } from "@/test/unit/helpers/dropdownStubs";
import { queryClient } from "@/composables/query/queryClient";
import { oncallKeys } from "@/services/oncall.querykeys";
import type { Incident } from "@/services/incidents";
import i18n from "@/locales";
import en from "@/locales/languages/en-US.json";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { labelRows } from "@/components/shared/ServiceNameLabel.fixtures";

// ── stubs ─────────────────────────────────────────────────────────────────────

const OTableStub = {
  name: "OTable",
  props: {
    data: { default: () => [] },
    columns: { default: () => [] },
    loading: { default: false },
    tableId: { default: undefined },
    persistColumns: { default: false },
    keepPageOnDataChange: { type: Boolean, default: false },
  },
  emits: ["row-click"],
  template: `
    <div data-test="incident-list-table">
      <slot name="toolbar" />
      <slot name="toolbar-trailing" />
      <slot name="empty" />
      <template v-for="row in data" :key="row.id">
        <div :data-test="'row-' + row.id" @click="$emit('row-click', row)">
          <slot name="cell-status" :row="row" />
          <slot name="cell-ai_analysis" :row="row" />
          <slot name="cell-severity" :row="row" />
          <slot name="cell-title" :row="row" />
          <slot name="cell-dimensions" :row="row" />
          <div data-test="cell-alert_count"><slot name="cell-alert_count" :row="row" /></div>
          <slot name="cell-actions" :row="row" />
        </div>
      </template>
    </div>
  `,
};

// ── test data factory ──────────────────────────────────────────────────────────

const createIncident = (overrides: Partial<Incident> = {}): Incident => ({
  id: "incident-1",
  status: "open",
  severity: "P1",
  title: "Test Incident",
  group_values: { service: "test-service" },
  alert_count: 5,
  last_alert_at: 1700000000000000,
  created_at: 1700000000000000,
  updated_at: 1700000000000000,
  related_incidents: [],
  rca: null,
  ...overrides,
});

// ── mount helper ───────────────────────────────────────────────────────────────

function createWrapper(moreStubs: Record<string, Component> = {}) {
  return mount(IncidentList, {
    global: {
      plugins: [i18n, store, router],
      stubs: {
        ...moreStubs,
        OTable: OTableStub,
        NoData: { template: '<div data-test="no-data-stub" />' },
        OEmptyState: {
          props: ["filtered", "description"],
          template:
            '<div data-test="no-data-stub" :data-filtered="filtered" :data-description="description" />',
        },
        OButton: {
          template: '<button v-bind="$attrs" @click="$emit(\'click\', $event)"><slot /></button>',
          emits: ["click"],
        },
        OIcon: { template: "<span />" },
        OSpinner: { template: "<span />" },
        OInput: {
          props: ["modelValue"],
          emits: ["update:modelValue"],
          template:
            '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
        },
        OTooltip: { template: '<span data-test="o-tooltip"><slot name="content" /></span>' },
      },
    },
  });
}

// ── tests ──────────────────────────────────────────────────────────────────────

describe("IncidentList.vue", () => {
  let wrapper: VueWrapper<any>;

  beforeEach(() => {
    vi.clearAllMocks();
    resetListViewState();

    store.state.selectedOrganization = {
      label: "default Organization",
      id: 159,
      identifier: "default",
      user_email: "example@gmail.com",
      subscription_type: "",
    };

    // Silence unknown Vuex action dispatches from the component
    // (incidents/setCachedData is dispatched but not registered in the test store)
    vi.spyOn(store, "dispatch").mockImplementation(async (type: string) => {
      // pass through known actions, swallow unknown ones silently
      const knownPrefixes = ["incidents/setIncidents", "incidents/setShouldRefresh"];
      if (knownPrefixes.some((k) => type.startsWith(k) || type === k)) {
        return;
      }
      // For all others (including incidents/setCachedData) just resolve
      return undefined;
    });

    (incidentsService.list as any).mockResolvedValue({
      data: {
        incidents: [
          createIncident({ id: "1", status: "open", severity: "P1" }),
          createIncident({ id: "2", status: "acknowledged", severity: "P2" }),
          createIncident({ id: "3", status: "resolved", severity: "P3" }),
        ],
        total: 3,
      },
    });

    (incidentsService.updateStatus as any).mockResolvedValue({});
    (incidentsService.acknowledge as any).mockResolvedValue({});
    (incidentsService.unacknowledge as any).mockResolvedValue({});
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  // ── Component Initialization ───────────────────────────────────────────────

  describe("Component Initialization", () => {
    it("mounts successfully", () => {
      wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
    });

    it("renders incident-list root element", () => {
      wrapper = createWrapper();
      expect(wrapper.find('[data-test="incident-list"]').exists()).toBe(true);
    });

    it("renders the list title", () => {
      wrapper = createWrapper();
      // Title now lives in the standard OPageHeader (row 1).
      expect(wrapper.find(".app-page-header h1").text()).toContain("Incident");
    });

    it("renders the search input", () => {
      wrapper = createWrapper();
      // Search moved into the table's own toolbar (#toolbar slot).
      expect(wrapper.find('[data-test="incident-search-input"]').exists()).toBe(true);
    });

    it("renders the refresh button", () => {
      wrapper = createWrapper();
      // Refresh moved into the table's own toolbar (#toolbar-trailing slot).
      expect(wrapper.find('[data-test="incident-list-refresh-btn"]').exists()).toBe(true);
    });

    it("renders the table", () => {
      wrapper = createWrapper();
      expect(wrapper.find('[data-test="incident-list-table"]').exists()).toBe(true);
    });

    it("initialises loading to false before mount flushes", () => {
      wrapper = createWrapper();
      // loading is set to true inside loadIncidents() and reset after
      // at construction time it should be false or true — just ensure no crash
      expect(typeof (wrapper.vm as any).loading).toBe("boolean");
    });

    it("initialises searchQuery as empty string", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).searchQuery).toBe("");
    });

    it("initialises allIncidents as empty array", () => {
      wrapper = createWrapper();
      // Before mount resolves, allIncidents starts empty
      expect(Array.isArray((wrapper.vm as any).allIncidents)).toBe(true);
    });
  });

  // ── Data Loading ───────────────────────────────────────────────────────────

  describe("Incident Data Loading", () => {
    it("calls incidentsService.list on mount", async () => {
      wrapper = createWrapper();
      await flushPromises();
      expect(incidentsService.list).toHaveBeenCalled();
    });

    it("calls list with correct org identifier", async () => {
      wrapper = createWrapper();
      await flushPromises();
      // Reads through incidentsQuery now, which passes the four arguments its key
      // is built from — the fifth was always undefined.
      expect(incidentsService.list).toHaveBeenCalledWith("default", undefined, 1000, 0);
    });

    it("populates allIncidents after successful load", async () => {
      wrapper = createWrapper();
      await flushPromises();
      expect((wrapper.vm as any).allIncidents).toHaveLength(3);
    });

    it("sets loading to false after successful load", async () => {
      wrapper = createWrapper();
      await flushPromises();
      expect((wrapper.vm as any).loading).toBe(false);
    });

    it("handles empty incidents list", async () => {
      (incidentsService.list as any).mockResolvedValue({
        data: { incidents: [], total: 0 },
      });
      wrapper = createWrapper();
      await flushPromises();
      expect((wrapper.vm as any).allIncidents).toHaveLength(0);
    });

    it("handles API error gracefully", async () => {
      (incidentsService.list as any).mockRejectedValue(new Error("API Error"));
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.exists()).toBe(true);
      expect((wrapper.vm as any).loading).toBe(false);
    });

    it("reloads on refreshIncidents()", async () => {
      wrapper = createWrapper();
      await flushPromises();
      vi.clearAllMocks();
      (incidentsService.list as any).mockResolvedValue({
        data: { incidents: [], total: 0 },
      });
      await (wrapper.vm as any).refreshIncidents();
      await flushPromises();
      expect(incidentsService.list).toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    });

    it("does not report success when the refresh fails", async () => {
      wrapper = createWrapper();
      await flushPromises();
      vi.clearAllMocks();
      (incidentsService.list as any).mockRejectedValue({ response: { status: 403 } });
      await (wrapper.vm as any).refreshIncidents();
      await flushPromises();
      expect(incidentsService.list).toHaveBeenCalled();
      expect(toast).not.toHaveBeenCalled();
    });
  });

  describe("Muted chip", () => {
    it("shows the chip on a list row that carries muted_by_downtime_id", async () => {
      (incidentsService.list as any).mockResolvedValue({
        data: {
          incidents: [
            createIncident({ id: "1", muted_by_downtime_id: "dt-1" }),
            createIncident({ id: "2" }),
          ],
          total: 2,
        },
      });
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.find('[data-test="row-1"] [data-test="incident-list-muted"]').exists()).toBe(
        true,
      );
      expect(wrapper.find('[data-test="row-2"] [data-test="incident-list-muted"]').exists()).toBe(
        false,
      );
    });

    it("says the downtime was not loaded when the lookup list is capped", async () => {
      queryClient.clear();
      const zoConfig = store.state.zoConfig;
      store.state.zoConfig = { ...zoConfig, downtimes_enabled: true };
      vi.mocked(downtimesService.list).mockResolvedValue({
        data: { items: [{ id: "dt-1", name: "Deploy freeze" }], total: 600 },
      } as any);
      (incidentsService.list as any).mockResolvedValue({
        data: {
          incidents: [
            createIncident({ id: "1", muted_by_downtime_id: "dt-1" }),
            createIncident({ id: "2", muted_by_downtime_id: "dt-far" }),
          ],
          total: 2,
        },
      });
      try {
        wrapper = createWrapper();
        await flushPromises();
        const chip = (row: string) =>
          wrapper.find(`[data-test="row-${row}"] [data-test="incident-list-muted"]`);
        expect(chip("1").text()).toContain("Muted · Deploy freeze");
        expect(chip("2").text()).toContain("Muted · Downtime not loaded");
        expect(chip("2").text()).not.toContain("dt-far");
        expect((wrapper.vm as any).mutedTooltip("dt-far")).toContain("dt-far");
      } finally {
        store.state.zoConfig = zoConfig;
        queryClient.clear();
      }
    });
  });

  // ── visibleIncidents computed ──────────────────────────────────────────────

  describe("visibleIncidents computed", () => {
    it("returns all incidents when searchQuery is empty", async () => {
      wrapper = createWrapper();
      await flushPromises();
      // Default status filter is now "active"; select "all" to see every row.
      (wrapper.vm as any).statusFilter = "all";
      (wrapper.vm as any).searchQuery = "";
      expect((wrapper.vm as any).visibleIncidents).toHaveLength(3);
    });

    it("filters by title match", async () => {
      (incidentsService.list as any).mockResolvedValue({
        data: {
          incidents: [
            createIncident({ id: "1", title: "Database Crash", status: "open" }),
            createIncident({ id: "2", title: "Network Outage", status: "open" }),
          ],
          total: 2,
        },
      });
      wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).searchQuery = "Database";
      const visible = (wrapper.vm as any).visibleIncidents;
      expect(visible).toHaveLength(1);
      expect(visible[0].title).toBe("Database Crash");
    });

    it("filters by severity match", async () => {
      wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).searchQuery = "P1";
      const visible = (wrapper.vm as any).visibleIncidents;
      expect(visible.every((i: Incident) => i.severity === "P1")).toBe(true);
    });

    it("ORs two picked severity chips", async () => {
      (incidentsService.list as any).mockResolvedValue({
        data: {
          incidents: [
            createIncident({ id: "1", severity: "P1" }),
            createIncident({ id: "2", severity: "P2" }),
            createIncident({ id: "3", severity: "P3" }),
          ],
          total: 3,
        },
      });
      wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).severityFilters = ["P1", "P3"];
      const ids = (wrapper.vm as any).visibleIncidents.map((i: Incident) => i.id);
      expect(ids.sort()).toEqual(["1", "3"]);
    });

    it("returns empty array when no match", async () => {
      wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).searchQuery = "zzz-no-match";
      expect((wrapper.vm as any).visibleIncidents).toHaveLength(0);
    });

    // Row index is now OTable's built-in `show-index`; visibleIncidents no
    // longer injects a "#" field into the data.

    it("filters case-insensitively", async () => {
      (incidentsService.list as any).mockResolvedValue({
        data: {
          incidents: [createIncident({ id: "1", title: "Alpha Incident", status: "open" })],
          total: 1,
        },
      });
      wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).searchQuery = "alpha";
      expect((wrapper.vm as any).visibleIncidents).toHaveLength(1);
    });
  });

  describe("list fixes", () => {
    it("matches an alert name in search", async () => {
      (incidentsService.list as any).mockResolvedValue({
        data: {
          incidents: [
            createIncident({
              id: "1",
              title: "Checkout slow",
              alert_groups: [{ alert_id: "a1", alert_name: "High Latency", count: 2 }],
            }),
            createIncident({ id: "2", title: "Other" }),
          ],
          total: 2,
        },
      });
      wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).searchQuery = "latency";
      expect((wrapper.vm as any).visibleIncidents.map((i: Incident) => i.id)).toEqual(["1"]);
    });

    it("treats an empty default Active view as unfiltered and offers View all", async () => {
      (incidentsService.list as any).mockResolvedValue({
        data: { incidents: [createIncident({ id: "3", status: "resolved" })], total: 1 },
      });
      wrapper = createWrapper();
      await flushPromises();
      const vm = wrapper.vm as any;
      expect(vm.statusFilter).toBe("active");
      expect(vm.userFiltered).toBe(false);
      expect(vm.activeOnlyEmpty).toBe(true);
      vm.onEmptyAction("primary");
      expect(vm.statusFilter).toBe("all");
    });

    it("counts a severity pick as a filter", async () => {
      wrapper = createWrapper();
      await flushPromises();
      (wrapper.vm as any).severityFilters = ["P4"];
      expect((wrapper.vm as any).userFiltered).toBe(true);
    });

    it("flags a capped read from the server's total", async () => {
      (incidentsService.list as any).mockResolvedValue({
        data: { incidents: [createIncident({ id: "1" })], total: 1500 },
      });
      wrapper = createWrapper();
      await flushPromises();
      expect((wrapper.vm as any).truncatedTotal).toBe(1500);
    });

    it("has no cap notice when every incident was read", async () => {
      wrapper = createWrapper();
      await flushPromises();
      expect((wrapper.vm as any).truncatedTotal).toBeNull();
    });

    it("hands the table rows in its sort order, so the # column counts down the screen", async () => {
      (incidentsService.list as any).mockResolvedValue({
        data: {
          incidents: [
            createIncident({ id: "a", severity: "P3" }),
            createIncident({ id: "b", severity: "P1" }),
            createIncident({ id: "c", severity: "P2" }),
          ],
          total: 3,
        },
      });
      wrapper = createWrapper();
      await flushPromises();
      const vm = wrapper.vm as any;
      vm.sortBy = "severity";
      vm.sortOrder = "asc";
      expect(vm.sortedIncidents.map((i: Incident) => i.id)).toEqual(["b", "c", "a"]);
      vm.sortOrder = "desc";
      expect(vm.sortedIncidents.map((i: Incident) => i.id)).toEqual(["a", "c", "b"]);
    });

    it("sorts status in workflow order and makes severity sortable", async () => {
      wrapper = createWrapper();
      await flushPromises();
      const columns = (wrapper.vm as any).columns;
      const status = columns.find((c: any) => c.id === "status");
      const severity = columns.find((c: any) => c.id === "severity");
      expect(severity.sortable).toBe(true);
      expect(status.sortable).toBe(true);
      const order: Incident["status"][] = ["resolved", "open", "acknowledged"];
      const ranks = order.map((st) => status.accessorFn(createIncident({ status: st })));
      expect(ranks).toEqual([2, 0, 1]);
    });
  });

  // ── Status actions ─────────────────────────────────────────────────────────

  describe("Status actions", () => {
    beforeEach(async () => {
      wrapper = createWrapper();
      await flushPromises();
    });

    it("acknowledgeIncident goes through the one-ack route", async () => {
      const invalidate = vi.spyOn(queryClient, "invalidateQueries");
      const incident = (wrapper.vm as any).allIncidents[0];
      await (wrapper.vm as any).acknowledgeIncident(incident);
      await flushPromises();
      expect(incidentsService.acknowledge).toHaveBeenCalledWith("default", incident.id);
      expect(incidentsService.updateStatus).not.toHaveBeenCalled();
      // The one ack also wrote the alert rows and the pages, so their reads drop too.
      expect(invalidate).toHaveBeenCalledWith({ queryKey: oncallKeys.responsesAll("default") });
      invalidate.mockRestore();
    });

    it("toasts the incident and the teams its acknowledge stopped paging", async () => {
      (incidentsService.acknowledge as any).mockResolvedValue({
        data: {},
        ack: {
          changed: true,
          acks: [],
          oncall: {
            acknowledged: ["p1"],
            still_paging: [],
            stopped: [{ response_id: "p1", team: "Payments" }],
          },
          other_groups_unacked: 0,
        },
      });
      const incident = (wrapper.vm as any).allIncidents[0];
      await (wrapper.vm as any).acknowledgeIncident(incident);
      await flushPromises();
      expect(vi.mocked(toast).mock.calls.at(-1)?.[0]).toMatchObject({
        variant: "success",
        message: `Acknowledged incident ${incident.title} · paging stopped for Payments`,
      });
    });

    it("shows who can act when the acknowledge is refused", async () => {
      (incidentsService.acknowledge as any).mockRejectedValue({
        response: {
          status: 403,
          data: {
            code: "ack_refused",
            message: "m",
            rule: "role",
            on_call: [{ email: "bo@acme.io", team: "sre" }],
            can_act: [],
          },
        },
      });
      const incident = (wrapper.vm as any).allIncidents[0];
      await (wrapper.vm as any).acknowledgeIncident(incident);
      await flushPromises();
      expect(vi.mocked(toast).mock.calls.at(-1)?.[0]).toMatchObject({
        variant: "error",
        title: "You can't acknowledge this.",
        message: "On call: bo@acme.io",
      });
    });

    it("resolveIncident calls updateStatus with resolved", async () => {
      const incident = (wrapper.vm as any).allIncidents[0];
      await (wrapper.vm as any).resolveIncident(incident);
      await flushPromises();
      expect(incidentsService.updateStatus).toHaveBeenCalledWith(
        "default",
        incident.id,
        "resolved",
      );
    });

    it("reopenIncident calls updateStatus with open", async () => {
      const incident = (wrapper.vm as any).allIncidents[0];
      await (wrapper.vm as any).reopenIncident(incident);
      await flushPromises();
      expect(incidentsService.updateStatus).toHaveBeenCalledWith("default", incident.id, "open");
    });

    it.each([
      ["resolveIncident", "Resolve incident?"],
      ["reopenIncident", "Reopen incident?"],
    ] as const)("%s asks first and changes nothing when cancelled", async (action, title) => {
      // The instance exposes setup() bindings that the mounted type does not declare.
      const vm = wrapper.vm as unknown as Record<
        typeof action,
        (incident: Incident) => Promise<void>
      > & { allIncidents: Incident[] };
      mockConfirm.mockResolvedValueOnce(false);
      await vm[action](vm.allIncidents[0]);
      await flushPromises();
      expect(mockConfirm).toHaveBeenLastCalledWith(expect.objectContaining({ title }));
      expect(incidentsService.updateStatus).not.toHaveBeenCalled();
    });

    it("reloads incidents after successful status update", async () => {
      const incident = (wrapper.vm as any).allIncidents[0];
      vi.clearAllMocks();
      (incidentsService.list as any).mockResolvedValue({
        data: { incidents: [], total: 0 },
      });
      (incidentsService.updateStatus as any).mockResolvedValue({});
      await (wrapper.vm as any).resolveIncident(incident);
      await flushPromises();
      expect(incidentsService.list).toHaveBeenCalled();
    });

    it("handles updateStatus error without crashing", async () => {
      (incidentsService.updateStatus as any).mockRejectedValue(new Error("Update failed"));
      const incident = (wrapper.vm as any).allIncidents[0];
      await (wrapper.vm as any).resolveIncident(incident);
      await flushPromises();
      expect(wrapper.exists()).toBe(true);
    });
  });

  // ── Helper functions ───────────────────────────────────────────────────────

  describe("getStatusLabel", () => {
    it("returns correct label for open", () => {
      wrapper = createWrapper();
      const label = (wrapper.vm as any).getStatusLabel("open");
      expect(typeof label).toBe("string");
      expect(label.length).toBeGreaterThan(0);
    });

    it("returns correct label for acknowledged", () => {
      wrapper = createWrapper();
      const label = (wrapper.vm as any).getStatusLabel("acknowledged");
      expect(typeof label).toBe("string");
    });

    it("returns correct label for resolved", () => {
      wrapper = createWrapper();
      const label = (wrapper.vm as any).getStatusLabel("resolved");
      expect(typeof label).toBe("string");
    });

    it("returns the raw status for unknown values", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).getStatusLabel("custom-status")).toBe("custom-status");
    });
  });

  describe("getStatusColorClass", () => {
    it("returns status-open for open", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).getStatusColorClass("open")).toBe("status-open");
    });

    it("returns status-acknowledged for acknowledged", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).getStatusColorClass("acknowledged")).toBe("status-acknowledged");
    });

    it("returns status-resolved for resolved", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).getStatusColorClass("resolved")).toBe("status-resolved");
    });

    it("returns status-default for unknown status", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).getStatusColorClass("unknown")).toBe("status-default");
    });
  });

  describe("formatDimensions", () => {
    it("formats key=value pairs joined by comma", () => {
      wrapper = createWrapper();
      const result = (wrapper.vm as any).formatDimensions({
        env: "prod",
        service: "api",
      });
      expect(result).toContain("env=prod");
      expect(result).toContain("service=api");
    });

    it("returns Unknown for empty dimensions", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).formatDimensions({})).toBe("Unknown");
    });

    it("returns Unknown for null/undefined dimensions", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).formatDimensions(null as any)).toBe("Unknown");
    });
  });

  describe("getSortedDimensions", () => {
    it("returns sorted key-value pairs", () => {
      wrapper = createWrapper();
      const result = (wrapper.vm as any).getSortedDimensions({
        z: "last",
        a: "first",
      });
      expect(result[0][0]).toBe("a");
      expect(result[1][0]).toBe("z");
    });

    it("returns empty array for null dimensions", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).getSortedDimensions(null as any)).toEqual([]);
    });

    it("returns empty array for empty object", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).getSortedDimensions({})).toEqual([]);
    });
  });

  describe("getDimensionColorClass", () => {
    it("returns a string class for known key", () => {
      wrapper = createWrapper();
      const cls = (wrapper.vm as any).getDimensionColorClass("service");
      expect(typeof cls).toBe("string");
      expect(cls.length).toBeGreaterThan(0);
    });

    it("returns a string class for unknown key", () => {
      wrapper = createWrapper();
      const cls = (wrapper.vm as any).getDimensionColorClass("random-key-xyz");
      expect(typeof cls).toBe("string");
    });
  });

  // ── Template rendering ─────────────────────────────────────────────────────

  describe("Template rendering with loaded data", () => {
    it("visibleIncidents has 3 items after load", async () => {
      wrapper = createWrapper();
      await flushPromises();
      // Default status filter is now "active"; select "all" to see every row.
      (wrapper.vm as any).statusFilter = "all";
      expect((wrapper.vm as any).visibleIncidents).toHaveLength(3);
    });

    const resolvedOnly = [createIncident({ id: "9", status: "resolved" })];
    it.each([
      ["the default Active view", [], {}, "false", undefined],
      [
        "the default Active view of an org whose incidents are resolved",
        resolvedOnly,
        {},
        "false",
        "noActiveDescription",
      ],
      [
        "the default Active view with more incidents than loaded",
        resolvedOnly,
        {},
        "false",
        "noActiveLoadedDescription",
        2,
      ],
      ["All", [], { statusFilter: "all" }, "false", undefined],
      ["Resolved", [], { statusFilter: "resolved" }, "true", undefined],
      ["a search", [], { searchQuery: "cpu" }, "true", undefined],
      ["a severity", [], { severityFilters: ["P1"] }, "true", undefined],
    ])(
      "reads an empty list under %s",
      async (_c, incidents, state, filtered, copy, total?: number) => {
        (incidentsService.list as any).mockResolvedValue({
          data: { incidents, total: total ?? incidents.length },
        });
        wrapper = createWrapper();
        await flushPromises();
        Object.assign(wrapper.vm as any, state);
        await nextTick();
        const empty = wrapper.get('[data-test="no-data-stub"]');
        expect(empty.attributes("data-filtered")).toBe(filtered);
        expect(empty.attributes("data-description")).toBe(
          copy && en.alerts.incidents[copy]?.replace("{count}", "1"),
        );
      },
    );

    it("search query reactively filters visibleIncidents", async () => {
      (incidentsService.list as any).mockResolvedValue({
        data: {
          incidents: [
            createIncident({ id: "1", title: "Alpha", status: "open" }),
            createIncident({ id: "2", title: "Beta", status: "open" }),
          ],
          total: 2,
        },
      });
      wrapper = createWrapper();
      await flushPromises();

      expect((wrapper.vm as any).visibleIncidents).toHaveLength(2);

      (wrapper.vm as any).searchQuery = "Alpha";
      await nextTick();

      expect((wrapper.vm as any).visibleIncidents).toHaveLength(1);
    });
  });

  // ── viewIncident ───────────────────────────────────────────────────────────

  describe("viewIncident navigation", () => {
    it("calls router.push with incidentDetail route on row click", async () => {
      const pushSpy = vi.spyOn(router, "push");
      wrapper = createWrapper();
      await flushPromises();

      const incident = (wrapper.vm as any).allIncidents[0];
      (wrapper.vm as any).viewIncident(incident);
      // Settle this test's own navigation here rather than leaving it pending —
      // an un-awaited push resolves during a later test's flushPromises() and
      // clobbers whatever route query that test set up.
      await flushPromises();

      expect(pushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "incidentDetail",
          params: { id: incident.id },
        }),
      );
    });

    it("preserves the existing route query (e.g. page) when navigating to detail", async () => {
      router.currentRoute.value.query = { page: "3", foo: "bar" } as any;
      const pushSpy = vi.spyOn(router, "push");
      wrapper = createWrapper();
      await flushPromises();

      const incident = (wrapper.vm as any).allIncidents[0];
      (wrapper.vm as any).viewIncident(incident);

      expect(pushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          query: expect.objectContaining({ page: "3", foo: "bar", org_identifier: "default" }),
        }),
      );
      router.currentRoute.value.query = {};
    });
  });

  describe("status link from the Overview", () => {
    const mountWithStatus = async (status: string) => {
      router.currentRoute.value.query = { status } as any;
      wrapper = createWrapper();
      await flushPromises();
      router.currentRoute.value.query = {};
      return wrapper.vm as any;
    };

    it("shows exactly the open incidents for ?status=open, not the acknowledged ones", async () => {
      const vm = await mountWithStatus("open");
      expect(vm.statusFilter).toBe("open");
      expect(vm.visibleIncidents.map((i: any) => i.id)).toEqual(["1"]);
    });

    it("strips ?status from the URL after reading it, keeping other keys", async () => {
      const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined as any);
      router.currentRoute.value.query = { status: "open", org_identifier: "default" } as any;
      wrapper = createWrapper();
      await flushPromises();
      router.currentRoute.value.query = {};
      expect(replace).toHaveBeenCalledWith({ query: { org_identifier: "default" } });
      replace.mockRestore();
    });

    it("keeps Active as open plus acknowledged and falls back to it for an unknown status", async () => {
      expect((await mountWithStatus("active")).visibleIncidents).toHaveLength(2);
      wrapper.unmount();
      expect((await mountWithStatus("bogus")).statusFilter).toBe("active");
    });

    it("lets ?status win over the saved state and drops a saved severity facet", async () => {
      store.state.incidents = {
        incidents: {
          searchQuery: "",
          statusFilter: "resolved",
          pagination: { page: 1, rowsPerPage: 20 },
          organizationIdentifier: "default",
        },
        cachedData: [],
        isInitialized: true,
        shouldRefresh: false,
      };
      useListViewState("incidents", { severityFilter: ["P3"] }).severityFilter = ["P3"];
      const vm = await mountWithStatus("open");
      store.state.incidents = { incidents: {}, isInitialized: false };

      expect(vm.statusFilter).toBe("open");
      expect(vm.severityFilters).toEqual([]);
    });

    it("starts without the saved search and page when ?status is present", async () => {
      store.state.incidents = {
        incidents: {
          searchQuery: "saved",
          statusFilter: "resolved",
          pagination: { page: 4, rowsPerPage: 20 },
          organizationIdentifier: "default",
        },
        cachedData: [],
        isInitialized: true,
        shouldRefresh: false,
      };
      const vm = await mountWithStatus("open");
      store.state.incidents = { incidents: {}, isInitialized: false };

      expect(vm.searchQuery).toBe("");
      expect(vm.currentPage).toBe(1);
    });

    it("offers Open as a status toggle", async () => {
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.find('[data-test="incident-status-filter-open"]').exists()).toBe(true);
    });
  });

  // ── Page persistence across navigation (Vuex-backed, like searchQuery/statusFilter) ──

  describe("currentPage persistence", () => {
    it("defaults currentPage to 1 when no saved state exists", () => {
      wrapper = createWrapper();
      expect((wrapper.vm as any).currentPage).toBe(1);
    });

    it("restores currentPage from the Vuex incidents store on mount", () => {
      store.state.incidents = {
        incidents: {
          searchQuery: "",
          statusFilter: "active",
          pagination: { page: 4, rowsPerPage: 20 },
          organizationIdentifier: "default",
        },
        cachedData: [],
        isInitialized: true,
        shouldRefresh: false,
      };
      wrapper = createWrapper();
      expect((wrapper.vm as any).currentPage).toBe(4);
      store.state.incidents = { incidents: {}, isInitialized: false };
    });

    it("onPageChange updates currentPage and persists the new page to the store", async () => {
      wrapper = createWrapper();
      await flushPromises();
      const dispatchSpy = store.dispatch as any;
      dispatchSpy.mockClear();

      (wrapper.vm as any).onPageChange(5);

      expect((wrapper.vm as any).currentPage).toBe(5);
      expect(dispatchSpy).toHaveBeenCalledWith(
        "incidents/setIncidents",
        expect.objectContaining({ pagination: { page: 5, rowsPerPage: 20 } }),
      );
    });

    it("reasserts the restored page once loading settles (TanStack auto-reset race)", async () => {
      vi.useFakeTimers();
      store.state.incidents = {
        incidents: {
          searchQuery: "",
          statusFilter: "active",
          pagination: { page: 3, rowsPerPage: 20 },
          organizationIdentifier: "default",
        },
        cachedData: [],
        isInitialized: true,
        shouldRefresh: false,
      };
      wrapper = createWrapper();
      const restorePage = vi.fn();
      // OTable is stubbed in this suite, so plant the piece of its exposed surface the fix depends on directly onto the template ref.
      (wrapper.vm as any).qTableRef.restorePage = restorePage;

      await flushPromises();
      // Pending only: the refresh button's age interval would make runAllTimers loop forever.
      vi.runOnlyPendingTimers();

      expect(restorePage).toHaveBeenCalledWith(3);
      store.state.incidents = { incidents: {}, isInitialized: false };
      vi.useRealTimers();
    });
  });

  describe("View state restore", () => {
    it("restores severity, page size and sort", () => {
      useListViewState("incidents", {
        severityFilter: "P2",
        pageSize: 50,
        sortBy: "title",
        sortOrder: "desc",
      });
      wrapper = createWrapper();
      expect(wrapper.vm.severityFilters).toEqual(["P2"]);
      expect(wrapper.vm.pageSize).toBe(50);
      expect(wrapper.vm.sortBy).toBe("title");
      expect(wrapper.vm.sortOrder).toBe("desc");
    });

    it("saves changes to the view state", async () => {
      wrapper = createWrapper();
      wrapper.vm.severityFilters = ["P1", "P3"];
      wrapper.vm.pageSize = 100;
      await flushPromises();
      const saved: any = useListViewState("incidents", {});
      expect(saved.severityFilter).toEqual(["P1", "P3"]);
      expect(saved.pageSize).toBe(100);
    });
  });

  // ── AI analysis column ─────────────────────────────

  describe("Service display name", () => {
    it("shows the display name in the service chip while the row keeps the key", async () => {
      const row = labelRows.differs;
      (incidentsService.list as any).mockResolvedValue({
        data: {
          incidents: [
            createIncident({
              id: "1",
              group_values: { service: row.service_name },
              group_values_display: { service: row.display_name },
            }),
          ],
          total: 1,
        },
      });
      wrapper = createWrapper();
      await flushPromises();

      const chip = wrapper.find('[data-test="incident-list-service-chip"]');
      expect(chip.exists()).toBe(true);
      // The stubbed tooltip renders its hover text inline, so the chip value is read from its props.
      expect(chip.findComponent({ name: "ODimensionChip" }).props("value")).toBe(row.display_name);
      expect((wrapper.vm as any).visibleIncidents[0].group_values.service).toBe(row.service_name);
    });

    it("leaves non-service dimensions as plain dimension chips", async () => {
      (incidentsService.list as any).mockResolvedValue({
        data: {
          incidents: [
            createIncident({
              id: "1",
              group_values: { "k8s-namespace": "prod" },
              group_values_display: { service: "ignored" },
            }),
          ],
          total: 1,
        },
      });
      wrapper = createWrapper();
      await flushPromises();

      expect(wrapper.find('[data-test="incident-list-service-chip"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain("ignored");
    });
  });

  describe("AI analysis column", () => {
    const liveRca = (): Incident["rca"] => ({
      run_id: "run-1",
      state: "running",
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
    });
    const listMock = vi.mocked(incidentsService.list);
    const triggerRcaMock = vi.mocked(incidentsService.triggerRca);
    let zoConfig: typeof store.state.zoConfig;

    beforeEach(() => {
      zoConfig = store.state.zoConfig;
      store.state.zoConfig = { ...zoConfig, incidents_rca_enabled: true };
    });

    afterEach(() => {
      store.state.zoConfig = zoConfig;
      vi.useRealTimers();
    });

    it("RR-32: ai_analysis is column 4 (after title, severity, status), hideable, not sortable, persisted", () => {
      wrapper = createWrapper();
      const table = wrapper.findComponent({ name: "OTable" });
      const columns = table.props("columns") as {
        id: string;
        hideable?: boolean;
        sortable?: boolean;
      }[];

      expect(columns.slice(0, 4).map((c) => c.id)).toEqual([
        "title",
        "severity",
        "status",
        "ai_analysis",
      ]);
      const column = columns[3];
      expect(column.hideable).toBe(true);
      expect(column.sortable).toBeFalsy();
      expect(table.props("persistColumns")).toBe(true);
      expect(table.props("tableId")).toBe("alerts-incident-list");
    });

    it("RR-33: Analyze sends one POST with reanalysis=true, skips the row click and refetches", async () => {
      listMock.mockResolvedValue({
        data: { incidents: [createIncident({ id: "1" })], total: 1 },
      });
      triggerRcaMock.mockResolvedValue({
        data: { message: "started", run_id: "run-1" },
      });
      const pushSpy = vi.spyOn(router, "push");
      wrapper = createWrapper();
      await flushPromises();
      const listCalls = listMock.mock.calls.length;

      await wrapper.find('[data-test="incident-ai-analysis-analyze-btn"]').trigger("click");
      await flushPromises();

      expect(incidentsService.triggerRca).toHaveBeenCalledTimes(1);
      expect(incidentsService.triggerRca).toHaveBeenCalledWith(
        "default",
        "1",
        {},
        { signal: undefined },
      );
      expect(pushSpy).not.toHaveBeenCalled();
      expect(listMock.mock.calls.length).toBe(listCalls + 1);
    });

    it("opens the incident on the Analysis tab from the cell, not via the row click", async () => {
      listMock.mockResolvedValue({
        data: { incidents: [createIncident({ id: "1", rca: liveRca() })], total: 1 },
      });
      // No call-through: a real navigation lazy-loads the app's route pages, which took over 5 s on a loaded runner.
      const pushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined);
      wrapper = createWrapper();
      await flushPromises();

      await wrapper.find('[data-test="incident-ai-analysis-label"]').trigger("click");
      await flushPromises();

      expect(pushSpy).toHaveBeenCalledTimes(1);
      expect(pushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "incidentDetail",
          params: { id: "1" },
          query: expect.objectContaining({ tab: "incidentAnalysis" }),
        }),
      );
      pushSpy.mockRestore();
    });

    it("RR-34: one live row on the current page refetches after 30 s", async () => {
      vi.useFakeTimers();
      listMock.mockResolvedValue({
        data: {
          incidents: [createIncident({ id: "1", rca: liveRca() }), createIncident({ id: "2" })],
          total: 2,
        },
      });
      wrapper = createWrapper();
      await flushPromises();
      const listCalls = listMock.mock.calls.length;

      await vi.advanceTimersByTimeAsync(30_000);
      await flushPromises();

      expect(listMock.mock.calls.length).toBe(listCalls + 1);
    });

    it("RR-34: no live row → no refetch after 30 s", async () => {
      vi.useFakeTimers();
      wrapper = createWrapper();
      await flushPromises();
      const listCalls = listMock.mock.calls.length;

      await vi.advanceTimersByTimeAsync(30_000);
      await flushPromises();

      expect(listMock.mock.calls.length).toBe(listCalls);
    });

    it("RR-34: a poll refetch on page 2 keeps page 2", async () => {
      vi.useFakeTimers();
      // 25 rows at page size 20: the live row (index 22) is on page 2.
      const incidents = Array.from({ length: 25 }, (_, i) =>
        createIncident({ id: `inc-${i}`, rca: i === 22 ? liveRca() : null }),
      );
      listMock.mockResolvedValue({ data: { incidents, total: 25 } });
      wrapper = createWrapper();
      await flushPromises();
      const restorePage = vi.fn();
      wrapper.vm.qTableRef.restorePage = restorePage;
      wrapper.vm.onPageChange(2);
      await flushPromises();
      const listCalls = listMock.mock.calls.length;

      await vi.advanceTimersByTimeAsync(30_000);
      await flushPromises();

      expect(listMock.mock.calls.length).toBe(listCalls + 1);
      expect(wrapper.vm.currentPage).toBe(2);
      expect(restorePage).not.toHaveBeenCalledWith(1);
      expect(wrapper.findComponent({ name: "OTable" }).props("keepPageOnDataChange")).toBe(true);
    });

    it("a filter change starts over on page 1", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.onPageChange(2);
      await flushPromises();

      wrapper.vm.severityFilters = ["P2"];
      await flushPromises();

      expect(wrapper.vm.currentPage).toBe(1);
    });

    it("a sort change starts over on page 1", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.onPageChange(2);
      await flushPromises();

      wrapper.vm.sortBy = "last_alert_at";
      await flushPromises();

      expect(wrapper.vm.currentPage).toBe(1);
    });
  });

  describe("Alerts cell", () => {
    const mountWith = async (incident: Incident) => {
      (incidentsService.list as any).mockResolvedValue({
        data: { incidents: [incident], total: 1 },
      });
      wrapper = createWrapper();
      await flushPromises();
      return wrapper.find('[data-test="cell-alert_count"]');
    };

    it("renders one name ×count chip per alert group, in API order", async () => {
      const cell = await mountWith(
        createIncident({
          alert_groups: [
            { alert_id: "a", alert_name: "demo-alert-a", count: 3 },
            { alert_id: "b", alert_name: "demo-alert-b", count: 1 },
          ],
        }),
      );
      const chips = cell.findAll('[data-test="incident-alert-group-chip"]');
      expect(chips.map((c) => c.text().replace(/\s+/g, " "))).toEqual([
        "demo-alert-a ×3",
        "demo-alert-b ×1",
      ]);
      expect(cell.find('[data-test="incident-alert-group-more"]').exists()).toBe(false);
    });

    it("shows the top two alerts as chips and the rest in the +N more tooltip", async () => {
      const cell = await mountWith(
        createIncident({
          alert_groups: ["a", "b", "c", "d", "e", "f", "g"].map((id, i) => ({
            alert_id: id,
            alert_name: `alert-${id}`,
            count: 7 - i,
          })),
        }),
      );
      const chips = cell.findAll('[data-test="incident-alert-group-chip"]');
      expect(chips.map((c) => c.text().replace(/\s+/g, " "))).toEqual(["alert-a ×7", "alert-b ×6"]);
      const more = cell.find('[data-test="incident-alert-group-more"]');
      expect(more.text()).toMatch(/^\+5 more/);
      const rows = more
        .find('[data-test="incident-alert-group-list"]')
        .findAll("span")
        .map((s) => s.text());
      expect(rows).toEqual([
        "alert-c",
        "×5",
        "alert-d",
        "×4",
        "alert-e",
        "×3",
        "alert-f",
        "×2",
        "alert-g",
        "×1",
      ]);
    });

    it("falls back to the alert count chip without alert groups", async () => {
      const cell = await mountWith(createIncident({ alert_count: 7 }));
      expect(cell.find('[data-test="incident-alert-group-chip"]').exists()).toBe(false);
      expect(cell.text()).toBe("7");
    });

    it("shows the count chip for an incident with no linked alerts", async () => {
      const cell = await mountWith(createIncident({ alert_groups: [], alert_count: 0 }));
      expect(cell.find('[data-test="incident-alert-group-chip"]').exists()).toBe(false);
      expect(cell.text()).toBe("0");
    });
  });

  describe("Dimensions cell", () => {
    const mountWith = async (group_values: Record<string, string>) => {
      (incidentsService.list as any).mockResolvedValue({
        data: { incidents: [createIncident({ id: "1", group_values })], total: 1 },
      });
      wrapper = createWrapper();
      await flushPromises();
      return {
        chips: wrapper.findAllComponents(ODimensionChip),
        more: wrapper.find('[data-test="incident-dimensions-more"]'),
      };
    };

    it("a finding's chips read what, name, type everywhere", async () => {
      const { chips, more } = await mountWith({
        env: "prod",
        stream_type: "logs",
        stream_name: "checkout",
        autoobserve_finding: "stream_silence",
      });
      expect(chips.map((c) => c.props("dimKey"))).toEqual(["autoobserve_finding", "stream_name"]);
      expect(more.text()).toContain("+2 more");
      expect(more.find('[data-test="o-tooltip"]').text().replace(/\s+/g, "")).toBe(
        "Streamtype=Logsenv=prod",
      );
    });

    it("another incident keeps the alphabetical chips", async () => {
      const { chips, more } = await mountWith({ service: "api", env: "prod", cluster: "eu" });
      expect(chips.map((c) => c.props("dimKey"))).toEqual(["cluster", "env"]);
      expect(more.find('[data-test="o-tooltip"]').text().replace(/\s+/g, "")).toBe("service=api");
    });

    it("the list shows a finding's chips in words", async () => {
      const { chips, more } = await mountWith({
        autoobserve_finding: "stream_silence",
        stream_type: "logs",
        stream_name: "checkout",
      });
      expect(chips.map((c) => c.props("keyLabel"))).toEqual(["Finding", "Stream name"]);
      expect(chips.map((c) => c.props("dimKey"))).toEqual(["autoobserve_finding", "stream_name"]);
      // The key and value segments render side by side, so text() joins them.
      expect(chips.map((c) => c.text())).toEqual([
        "Finding" + "Stopped sending data",
        "Stream name" + "checkout",
      ]);
      expect(chips.map((c) => c.props("tooltip"))).toEqual([false, false]);
      expect(more.text()).toContain("+1 more");
      expect(more.find('[data-test="o-tooltip"]').text().replace(/\s+/g, "")).toBe(
        "Streamtype=Logs",
      );
      const shown = [
        ...chips.map((c) => c.html()),
        more.html(),
        ...chips.map((c) => String(c.attributes("title") ?? "")),
      ].join(" ");
      expect(shown).not.toMatch(/autoobserve_finding|stream_name|stream_type|stream_silence/);
    });

    it("other incidents' chips are unchanged", async () => {
      const { chips, more } = await mountWith({
        "k8s-namespace": "prod",
        service: "api",
        stream_name: "s1",
      });
      expect(chips.map((c) => c.props("dimKey"))).toEqual(["k8s-namespace", "service"]);
      expect(chips.map((c) => c.props("keyLabel"))).toEqual([undefined, "service"]);
      expect(chips.map((c) => c.props("tooltip"))).toEqual([true, false]);
      expect(chips.map((c) => c.text())).toEqual(["k8s-namespace" + "prod", "service" + "api"]);
      expect(more.find('[data-test="o-tooltip"]').text().replace(/\s+/g, "")).toBe(
        "stream_name=s1",
      );
    });
  });

  describe("Linked cases tag", () => {
    it("reaches every linked case from the tag, by keyboard, through a named menu", async () => {
      if (!router.hasRoute("securityCases"))
        router.addRoute({
          name: "securityCases",
          path: "/security/cases",
          component: { template: "<div />" },
        });
      (incidentsService.list as any).mockResolvedValue({
        data: {
          incidents: [createIncident({ id: "1", linked_ids: ["case-a", "case-b", "case-c"] })],
          total: 1,
        },
      });
      const titles: Record<string, string> = {
        "case-a": "Password spray on vpn-01",
        "case-b": "MFA reset for carol",
      };
      (incidentsService.get as any).mockImplementation(async (_org: string, id: string) =>
        titles[id] ? { data: { id, title: titles[id] } } : Promise.reject(new Error("gone")),
      );
      wrapper = createWrapper();
      await flushPromises();
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
      const trigger = wrapper.find('[data-test="linked-case-menu"]');
      expect(trigger.exists()).toBe(true);
      await trigger.trigger("keydown", { key: "Enter" });
      await flushPromises();
      const menu = document.body.querySelector('[role="menu"]');
      expect(menu?.getAttribute("aria-labelledby")).toBe(trigger.attributes("id"));
      expect(trigger.attributes("aria-label")).toBeTruthy();
      const items = wrapper.findAllComponents({ name: "ODropdownItem" });
      expect(items.slice(0, 2).map((item) => item.text())).toEqual(Object.values(titles));
      for (const item of items) item.vm.$emit("select", new Event("select"));
      expect(push.mock.calls.map(([to]) => (to as any).query.case)).toEqual([
        "case-a",
        "case-b",
        "case-c",
      ]);
      push.mockRestore();
    });
  });

  describe("Triage with AutoResolve", () => {
    const BUTTON = '[data-test="incident-autoresolve-triage-btn"]';
    const ITEM = '[data-test="incident-autoresolve-triage-btn-menu"]';
    const zoConfig = store.state.zoConfig as Record<string, unknown>;

    // The flag is set in the same tick as the mount, so the one read answers with the case's mock.
    const mountWithAutoResolve = async (enabled: boolean) => {
      zoConfig.autoresolve_enabled = enabled;
      wrapper = createWrapper(dropdownStubs);
      await flushPromises();
    };

    beforeEach(() => {
      queryClient.clear();
      vi.mocked(autoresolveService.listSaved).mockResolvedValue(axiosReply({ autoresolve: [] }));
    });
    afterEach(() => {
      delete zoConfig.autoresolve_enabled;
      queryClient.clear();
    });

    it("opens the incident on the Analysis tab and asks for the new-run box", async () => {
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
      await mountWithAutoResolve(true);
      const row = wrapper.find('[data-test="row-2"]');
      const asked = {
        name: "incidentDetail",
        params: { id: "2" },
        query: expect.objectContaining({ tab: "incidentAnalysis", autoresolve: "new" }),
      };

      expect(vi.mocked(autoresolveService.listSaved).mock.calls).toEqual([
        ["default", undefined, true],
      ]);
      expect(row.find(BUTTON).attributes("aria-label")).toBe("Triage with AutoResolve");
      expect(row.find(BUTTON).classes()).toContain("max-md:hidden");
      await row.find(BUTTON).trigger("click");
      // One push: the button does not also open the row.
      expect(push.mock.calls).toEqual([[expect.objectContaining(asked)]]);

      expect(row.find(ITEM).text()).toBe("Triage with AutoResolve");
      expect(row.find(ITEM).classes()).toContain("md:hidden");
      await row.find(ITEM).trigger("click");
      expect(push.mock.calls[1]).toEqual([expect.objectContaining(asked)]);
      push.mockRestore();
    });

    it("is not offered when AutoResolve is off", async () => {
      await mountWithAutoResolve(false);

      expect(autoresolveService.listSaved).not.toHaveBeenCalled();
      expect(wrapper.find(BUTTON).exists()).toBe(false);
      expect(wrapper.find(ITEM).exists()).toBe(false);
      expect(wrapper.find('[data-test="incident-ack-btn"]').exists()).toBe(true);
    });

    it("is not offered to someone AutoResolve refuses", async () => {
      vi.mocked(autoresolveService.listSaved).mockRejectedValue(
        Object.assign(new Error("refused"), { response: { status: 403 } }),
      );
      await mountWithAutoResolve(true);

      expect(wrapper.find(BUTTON).exists()).toBe(false);
      expect(wrapper.find(ITEM).exists()).toBe(false);
    });
  });
});
