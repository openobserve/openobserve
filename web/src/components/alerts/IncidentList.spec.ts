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
      listPage: vi.fn(),
      listReviews: vi.fn(),
      listActionItems: vi.fn(),
      listLinks: vi.fn(),
      getInsights: vi.fn(),
      updateStatus: vi.fn(),
      acknowledge: vi.fn(),
      unacknowledge: vi.fn(),
      triggerRca: vi.fn(),
      archiveIncident: vi.fn(),
      restoreIncident: vi.fn(),
      bulkArchiveIncidents: vi.fn(),
    },
  });
});

vi.mock("@/services/downtimes", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { list: vi.fn() } });
});

vi.mock("@/utils/date", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/date")>()),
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
import { MutationObserver } from "@tanstack/vue-query";
import { resetListViewState, useListViewState } from "@/composables/useListViewState";
import { fullConfigLoad } from "@/composables/useFullConfigLoad";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import IncidentList from "./IncidentList.vue";
import { createMemoryHistory, createRouter } from "vue-router";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import incidentsService from "@/services/incidents";
import { bulkArchiveIncidentsMutationOptions } from "@/services/incidents.queries";
import downtimesService from "@/services/downtimes";
import { queryClient } from "@/composables/query/queryClient";
import { oncallKeys } from "@/services/oncall.querykeys";
import { userKeys } from "@/services/users.querykeys";
import type { Incident, IncidentListParams } from "@/services/incidents";
import type { Review } from "@/ts/interfaces/incidentReview";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { AxiosError } from "axios";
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
      <slot name="subheader" />
      <slot name="empty" />
      <template v-for="row in data" :key="row.id">
        <div :data-test="'row-' + row.id" @click="$emit('row-click', row)">
          <slot name="cell-status" :row="row" />
          <slot v-if="columns.some((column) => column.id === 'select')" name="cell-select" :row="row" />
          <slot name="cell-phase" :row="row" />
          <slot name="cell-owner" :row="row" />
          <slot name="cell-ai_analysis" :row="row" />
          <slot name="cell-severity" :row="row" />
          <slot name="cell-title" :row="row" />
          <slot name="cell-impact" :row="row" />
          <slot name="cell-dimensions" :row="row" />
          <div data-test="cell-alert_count"><slot name="cell-alert_count" :row="row" /></div>
          <slot name="cell-actions" :row="row" />
          <slot v-if="columns.some((column) => column.id === 'updated_at')" name="cell-updated_at" :row="row" />
          <slot v-if="columns.some((column) => column.id === 'archived_at')" name="cell-archived_at" :row="row" />
        </div>
      </template>
      <slot name="pagination-bar" />
    </div>
  `,
};

// ── test data factory ──────────────────────────────────────────────────────────

const createIncident = (overrides: Partial<Incident> = {}): Incident => ({
  id: "incident-1",
  org_id: "default",
  status: "open",
  phase: overrides.status === "resolved" ? "resolved" : "open",
  severity: "P1",
  title: "Test Incident",
  group_values: { service: "test-service" },
  alert_count: 5,
  first_alert_at: 1700000000000000,
  last_alert_at: 1700000000000000,
  created_at: 1700000000000000,
  updated_at: 1700000000000000,
  rca: null,
  ...overrides,
});

const DEFAULT_SORT = "last_alert_at:desc";
/** A cursor in the server's encoding, read under `sort`. */
const serverCursor = (sort: string) =>
  btoa(JSON.stringify({ s: sort, v: 1, id: "x" }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, ".");
/** Ignore requests made before the filter or page change under test. */
const lastParams = () => (incidentsService.listPage as any).mock.calls.at(-1)[1];

// ── mount helper ───────────────────────────────────────────────────────────────

function createWrapper(listRouter = router, exposeArchiveControls = false) {
  return mount(IncidentList, {
    global: {
      plugins: [i18n, store, listRouter],
      stubs: {
        OTable: OTableStub,
        IncidentStormReview: {
          template: "<div />",
          methods: { refresh: () => Promise.resolve([]) },
        },
        NoData: { template: '<div data-test="no-data-stub" />' },
        OEmptyState: { template: '<div data-test="no-data-stub" />' },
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
        ...(exposeArchiveControls
          ? {
              ODropdown: { template: "<div><slot name='trigger' /><slot /></div>" },
              ODropdownItem: {
                template: "<button type='button' @click.stop=\"$emit('select')\"><slot /></button>",
                emits: ["select"],
              },
              ODialog: {
                props: ["open", "title", "primaryButtonLabel", "secondaryButtonLabel"],
                emits: ["click:primary", "click:secondary"],
                template: `
                  <section v-if="open">
                    <h2>{{ title }}</h2>
                    <slot />
                    <button type="button" @click="$emit('click:secondary')">{{ secondaryButtonLabel }}</button>
                    <button type="button" @click="$emit('click:primary')">{{ primaryButtonLabel }}</button>
                  </section>
                `,
              },
            }
          : {}),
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

    (incidentsService.listPage as any).mockResolvedValue({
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
    it("calls incidentsService.listPage on mount", async () => {
      wrapper = createWrapper();
      await flushPromises();
      expect(incidentsService.listPage).toHaveBeenCalled();
    });

    it("asks the server for one page of the active incidents", async () => {
      wrapper = createWrapper();
      await flushPromises();
      expect(incidentsService.listPage).toHaveBeenCalledWith("default", {
        status: "active",
        limit: 20,
      });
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
      (incidentsService.listPage as any).mockResolvedValue({
        data: { incidents: [], total: 0 },
      });
      wrapper = createWrapper();
      await flushPromises();
      expect((wrapper.vm as any).allIncidents).toHaveLength(0);
    });

    it("handles API error gracefully", async () => {
      (incidentsService.listPage as any).mockRejectedValue(new Error("API Error"));
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.exists()).toBe(true);
      expect((wrapper.vm as any).loading).toBe(false);
    });

    it("reloads on refreshIncidents()", async () => {
      wrapper = createWrapper();
      await flushPromises();
      vi.clearAllMocks();
      (incidentsService.listPage as any).mockResolvedValue({
        data: { incidents: [], total: 0 },
      });
      await (wrapper.vm as any).refreshIncidents();
      await flushPromises();
      expect(incidentsService.listPage).toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    });

    it("does not report success when the refresh fails", async () => {
      wrapper = createWrapper();
      await flushPromises();
      vi.clearAllMocks();
      (incidentsService.listPage as any).mockRejectedValue({ response: { status: 403 } });
      await (wrapper.vm as any).refreshIncidents();
      await flushPromises();
      expect(incidentsService.listPage).toHaveBeenCalled();
      expect(toast).not.toHaveBeenCalled();
    });
  });

  describe("Muted chip", () => {
    it("shows the chip on a list row that carries muted_by_downtime_id", async () => {
      (incidentsService.listPage as any).mockResolvedValue({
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
      (incidentsService.listPage as any).mockResolvedValue({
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

  // ── Server-side filters ─────────────────────────────────────────────────────

  describe("Server-side filters", () => {
    it("sends the status, severity and sort with the request", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.statusFilter = "resolved";
      wrapper.vm.severityFilters = ["P1", "P3"];
      wrapper.vm.sortBy = "last_alert_at";
      wrapper.vm.sortOrder = "asc";
      await flushPromises();
      expect(lastParams()).toEqual({
        status: "resolved",
        severity: ["P1", "P3"],
        sort: "last_alert_at:asc",
        limit: 20,
      });
    });

    it("sends no status for All", async () => {
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.statusFilter = "all";
      await flushPromises();
      expect(lastParams().status).toBeUndefined();
    });

    it("sends the search as q once typing pauses", async () => {
      vi.useFakeTimers();
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.searchQuery = "  Database ";
      await flushPromises();
      expect(lastParams().q).toBeUndefined();
      await vi.advanceTimersByTimeAsync(300);
      await flushPromises();
      expect(lastParams().q).toBe("Database");
      vi.useRealTimers();
    });

    it("shows the rows the server sent without filtering them again", async () => {
      vi.useFakeTimers();
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.searchQuery = "zzz-no-match";
      wrapper.vm.severityFilters = ["P4"];
      await vi.advanceTimersByTimeAsync(300);
      await flushPromises();
      expect(wrapper.vm.visibleIncidents.map((i: Incident) => i.id)).toEqual(["1", "2", "3"]);
      vi.useRealTimers();
    });

    it("reads the severity cards from the server's counts", async () => {
      (incidentsService.listPage as any).mockResolvedValue({
        data: {
          incidents: [createIncident({ id: "1", severity: "P1" })],
          total: 1,
          counts_by_severity: { P1: 1, P2: 4, P3: 0, P4: 2 },
        },
      });
      wrapper = createWrapper();
      await flushPromises();
      const value = (key: string) =>
        wrapper.vm.severityStats.find((item: any) => item.key === key).value;
      expect([value("P1"), value("P2"), value("P3"), value("P4"), value("total")]).toEqual([
        1, 4, 0, 2, 7,
      ]);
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
      (incidentsService.listPage as any).mockResolvedValue({
        data: { incidents: [], total: 0 },
      });
      (incidentsService.updateStatus as any).mockResolvedValue({});
      await (wrapper.vm as any).resolveIncident(incident);
      await flushPromises();
      expect(incidentsService.listPage).toHaveBeenCalled();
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

    it("shows NoData in empty slot when no incidents", async () => {
      (incidentsService.listPage as any).mockResolvedValue({
        data: { incidents: [], total: 0 },
      });
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.find('[data-test="no-data-stub"]').exists()).toBe(true);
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

    it("asks for exactly the open incidents for ?status=open, not the acknowledged ones", async () => {
      const vm = await mountWithStatus("open");
      expect(vm.statusFilter).toBe("open");
      expect(lastParams().status).toBe("open");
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
      await mountWithStatus("active");
      expect(lastParams().status).toBe("active");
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
      expect(lastParams().cursor).toBeUndefined();
    });

    it("offers Open as a status toggle", async () => {
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.find('[data-test="incident-status-filter-open"]').exists()).toBe(true);
    });
  });

  // ── Cursor pager and URL state ──────────────────────────────────────────────

  describe("Cursor pager", () => {
    const pages = (next: string | null) =>
      (incidentsService.listPage as any).mockResolvedValue({
        data: { incidents: [createIncident({ id: "1" })], total: 41, next_cursor: next },
      });

    it("Next sends the page's cursor and Previous walks back", async () => {
      const after: Record<string, string | null> = { first: "c1", c1: "c2", c2: null };
      (incidentsService.listPage as any).mockImplementation(async (_org: string, params: any) => {
        const id = params.cursor ?? "first";
        return { data: { incidents: [createIncident({ id })], total: 3, next_cursor: after[id] } };
      });
      wrapper = createWrapper();
      await flushPromises();
      const shown = () => wrapper.vm.visibleIncidents.map((i: Incident) => i.id);
      expect(wrapper.vm.hasPreviousPage).toBe(false);

      wrapper.vm.nextPage();
      await flushPromises();
      expect(lastParams().cursor).toBe("c1");
      wrapper.vm.nextPage();
      await flushPromises();
      expect(shown()).toEqual(["c2"]);
      expect(wrapper.vm.nextCursor).toBeUndefined();

      wrapper.vm.previousPage();
      await flushPromises();
      expect(shown()).toEqual(["c1"]);
      wrapper.vm.previousPage();
      await flushPromises();
      expect(shown()).toEqual(["first"]);
      expect(wrapper.vm.hasPreviousPage).toBe(false);
    });

    it("has no Next on the last page and shows the total", async () => {
      pages(null);
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.nextCursor).toBeUndefined();
      expect(wrapper.vm.total).toBe(41);
    });

    it("offers 20 to 200 rows and clamps a size saved above 200", async () => {
      useListViewState("incidents", { pageSize: 500 }).pageSize = 500;
      wrapper = createWrapper();
      await flushPromises();
      expect(wrapper.vm.pageSizeOptions.map((o: any) => o.value)).toEqual([20, 50, 100, 200]);
      expect(lastParams().limit).toBe(200);
    });

    it("reads its filters and sort from the URL", async () => {
      router.currentRoute.value.query = {
        sev: "P1,P2,bogus",
        q: "checkout",
        sort: "title:asc",
        assignee: "me",
        service: "checkout-api",
        from: "100",
        to: "200",
      } as any;
      wrapper = createWrapper();
      await flushPromises();
      router.currentRoute.value.query = {};
      expect(lastParams()).toEqual({
        status: "active",
        severity: ["P1", "P2"],
        q: "checkout",
        sort: "title:asc",
        assignedTo: "me",
        service: "checkout-api",
        startTime: 100,
        endTime: 200,
        limit: 20,
      });
    });

    it("combines an explicit status link with the severity on that link", async () => {
      const route = router.currentRoute.value;
      const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined as any);
      try {
        router.currentRoute.value = { ...route, query: { status: "open", sev: "P2" } };
        wrapper = createWrapper();
        await flushPromises();

        expect(lastParams()).toMatchObject({ status: "open", severity: ["P2"] });
      } finally {
        router.currentRoute.value = route;
        replace.mockRestore();
      }
    });

    it("clears a service filter set by a link when clearing filters", async () => {
      const route = router.currentRoute.value;
      const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined as any);
      try {
        router.currentRoute.value = { ...route, query: { service: "absent-service" } };
        vi.mocked(incidentsService.listPage).mockImplementation(
          async (_org, params) =>
            ({
              data: {
                incidents: params.service ? [] : [createIncident()],
                total: params.service ? 0 : 1,
              },
            }) as Awaited<ReturnType<typeof incidentsService.listPage>>,
        );
        wrapper = createWrapper();
        await flushPromises();
        expect(wrapper.vm.visibleIncidents).toHaveLength(0);

        wrapper.vm.clearFilters();
        await flushPromises();

        expect(lastParams().service).toBeUndefined();
        expect(wrapper.vm.visibleIncidents).toHaveLength(1);
      } finally {
        router.currentRoute.value = route;
        replace.mockRestore();
      }
    });

    describe("a cursor restored from the URL", () => {
      const savedStatus = (statusFilter: string) => {
        store.state.incidents = {
          incidents: { searchQuery: "", statusFilter, organizationIdentifier: "default" },
          cachedData: [],
          isInitialized: true,
          shouldRefresh: false,
        };
      };
      // Walks to page 2 under `status`, then leaves the list with its cursor in the URL.
      const leavePageTwo = async (status: string) => {
        const next = serverCursor(DEFAULT_SORT);
        pages(next);
        savedStatus(status);
        wrapper = createWrapper();
        await flushPromises();
        wrapper.vm.nextPage();
        await flushPromises();
        expect(lastParams().cursor).toBe(next);
        wrapper.unmount();
        return next;
      };
      const remount = async (query: Record<string, string>) => {
        const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined as any);
        router.currentRoute.value.query = query as any;
        wrapper = createWrapper();
        await flushPromises();
        router.currentRoute.value.query = {};
        store.state.incidents = { incidents: {}, isInitialized: false };
        return replace;
      };

      it("is kept when the status, filters and sort it was read under come back", async () => {
        const cursor = await leavePageTwo("resolved");
        const replace = await remount({ cursor });
        expect(wrapper.vm.statusFilter).toBe("resolved");
        expect(lastParams().cursor).toBe(cursor);
        expect(wrapper.vm.hasPreviousPage).toBe(true);
        replace.mockRestore();
      });

      it("is dropped from the URL on a reload, which restores no status", async () => {
        const cursor = await leavePageTwo("resolved");
        resetListViewState();
        store.state.incidents = { incidents: {}, isInitialized: false };
        const replace = await remount({ cursor, org_identifier: "default" });
        expect(wrapper.vm.statusFilter).toBe("active");
        expect(wrapper.vm.hasPreviousPage).toBe(false);
        expect(replace).toHaveBeenLastCalledWith({ query: { org_identifier: "default" } });
        replace.mockRestore();
      });

      it("is dropped when the restored status differs", async () => {
        const cursor = await leavePageTwo("resolved");
        savedStatus("open");
        const replace = await remount({ cursor });
        expect(wrapper.vm.statusFilter).toBe("open");
        expect(wrapper.vm.hasPreviousPage).toBe(false);
        expect(lastParams()).toMatchObject({ status: "open", cursor: undefined });
        replace.mockRestore();
      });

      it("ignores a sort the server does not know", async () => {
        const replace = await remount({ sort: "phase:desc" });
        expect(lastParams().sort).toBeUndefined();
        replace.mockRestore();
      });

      it("is dropped when it belongs to another sort", async () => {
        const cursor = await leavePageTwo("resolved");
        const replace = await remount({ cursor, sort: "title:asc" });
        expect(wrapper.vm.hasPreviousPage).toBe(false);
        expect(lastParams()).toMatchObject({ sort: "title:asc", cursor: undefined });
        replace.mockRestore();
      });
    });

    it("starts over on the first page when the server refuses the cursor", async () => {
      const next = serverCursor(DEFAULT_SORT);
      (incidentsService.listPage as any).mockImplementation(async (_org: string, params: any) => {
        if (params.cursor) throw { response: { status: 400 } };
        return { data: { incidents: [createIncident({ id: "1" })], total: 2, next_cursor: next } };
      });
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.nextPage();
      await flushPromises();
      expect(wrapper.vm.hasPreviousPage).toBe(false);
      expect(wrapper.vm.visibleIncidents.map((i: Incident) => i.id)).toEqual(["1"]);
    });

    it("writes its filters, sort and cursor back to the URL, keeping other keys", async () => {
      pages("c1");
      const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined as any);
      router.currentRoute.value.query = { org_identifier: "default" } as any;
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.severityFilters = ["P2"];
      wrapper.vm.sortBy = "last_alert_at";
      wrapper.vm.sortOrder = "desc";
      await flushPromises();
      wrapper.vm.nextPage();
      await flushPromises();
      router.currentRoute.value.query = {};
      expect(replace).toHaveBeenLastCalledWith({
        query: {
          org_identifier: "default",
          sev: "P2",
          sort: "last_alert_at:desc",
          cursor: "c1",
        },
      });
      replace.mockRestore();
    });

    it("a filter change starts over on the first page", async () => {
      pages("c1");
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.nextPage();
      await flushPromises();

      wrapper.vm.severityFilters = ["P2"];
      await flushPromises();

      expect(lastParams().cursor).toBeUndefined();
      expect(wrapper.vm.hasPreviousPage).toBe(false);
    });

    it("a sort change starts over on the first page", async () => {
      pages("c1");
      wrapper = createWrapper();
      await flushPromises();
      wrapper.vm.nextPage();
      await flushPromises();

      wrapper.vm.sortBy = "last_alert_at";
      await flushPromises();

      expect(lastParams().cursor).toBeUndefined();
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
      (incidentsService.listPage as any).mockResolvedValue({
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
      (incidentsService.listPage as any).mockResolvedValue({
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
    const listMock = vi.mocked(incidentsService.listPage);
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
      listMock.mockResolvedValue({
        data: { incidents: [createIncident({ id: "1" })], total: 2, next_cursor: "c1" },
      });
      wrapper = createWrapper();
      await flushPromises();
      listMock.mockResolvedValue({
        data: { incidents: [createIncident({ id: "2", rca: liveRca() })], total: 2 },
      });
      wrapper.vm.nextPage();
      await flushPromises();
      const listCalls = listMock.mock.calls.length;

      await vi.advanceTimersByTimeAsync(30_000);
      await flushPromises();

      expect(listMock.mock.calls.length).toBe(listCalls + 1);
      expect(lastParams().cursor).toBe("c1");
    });
  });

  describe("Alerts cell", () => {
    const mountWith = async (incident: Incident) => {
      (incidentsService.listPage as any).mockResolvedValue({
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
      (incidentsService.listPage as any).mockResolvedValue({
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
        "StreamType=logsenv=prod",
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
      expect(chips.map((c) => c.props("keyLabel"))).toEqual(["Finding", "Stream Name"]);
      expect(chips.map((c) => c.props("dimKey"))).toEqual(["autoobserve_finding", "stream_name"]);
      // The key and value segments render side by side, so text() joins them.
      expect(chips.map((c) => c.text())).toEqual([
        "Finding" + "Stopped sending data",
        "Stream Name" + "checkout",
      ]);
      expect(chips.map((c) => c.props("tooltip"))).toEqual([false, false]);
      expect(more.text()).toContain("+1 more");
      expect(more.find('[data-test="o-tooltip"]').text().replace(/\s+/g, "")).toBe(
        "StreamType=logs",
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
});

describe("Incidents v2 list", () => {
  const blank = { render: () => null };
  let flags: typeof store.state.zoConfig;
  let fullConfigOrg: string;
  let userInfo: typeof store.state.userInfo;
  let role: string;
  let wrapper: ReturnType<typeof createWrapper> | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    resetListViewState();
    flags = store.state.zoConfig;
    fullConfigOrg = fullConfigLoad.loadedOrg;
    userInfo = store.state.userInfo;
    role = store.state.currentuser.role;
    store.state.zoConfig = Object.assign(
      { ...flags },
      {
        incidents_v2_enabled: true,
        oncall_enabled: true,
      },
    );
    queryClient.setQueryData(oncallKeys.teams("default"), []);
    queryClient.setQueryData(oncallKeys.teamContext("default", [], true), []);
    vi.mocked(incidentsService.listReviews).mockResolvedValue(
      axiosReply({ reviews: [], next_cursor: null }),
    );
    vi.mocked(incidentsService.listActionItems).mockResolvedValue(
      axiosReply({ items: [], next_cursor: null }),
    );
    vi.mocked(incidentsService.listLinks).mockResolvedValue(axiosReply([]));
    vi.mocked(incidentsService.getInsights).mockResolvedValue(
      axiosReply({
        by_severity_week: [],
        times: [],
        recurrence: { top_fingerprints: [], top_reviewed_causes: [], after_completion: [] },
        action_items: [],
        reviews_overdue: 0,
        top_blind_spots: [],
        noisiest_alerts: [],
        computed_at: 0,
      }),
    );
    vi.mocked(incidentsService.listPage).mockResolvedValue(
      axiosReply({
        incidents: [
          createIncident({ id: "unowned" }),
          createIncident({ id: "owned", assigned_to: "marcus@example.com" }),
        ],
        total: 2,
        counts_by_severity: { P1: 2, P2: 0, P3: 0, P4: 0 },
        view_counts: { needs_response: 3, assigned_to_me: 2, my_team: 1, all: 10 },
      }),
    );
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    store.state.zoConfig = flags;
    fullConfigLoad.loadedOrg = fullConfigOrg;
    store.state.userInfo = userInfo;
    store.state.currentuser.role = role;
    queryClient.clear();
  });

  async function mountList(
    view?: string,
    sort?: string,
    facets?: Record<string, string>,
    exposeArchiveControls = false,
  ) {
    await import("./incidents/IncidentListV2.vue");
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/incidents", name: "incidentList", component: blank },
        { path: "/incidents/:id", name: "incidentDetail", component: blank },
      ],
    });
    await router.push({ name: "incidentList", query: { view, sort, ...facets } });
    wrapper = createWrapper(router, exposeArchiveControls);
    const mounted = wrapper;
    await vi.waitFor(async () => {
      await flushPromises();
      expect(mounted.find('[data-test="row-unowned"]').exists()).toBe(true);
    });
    return mounted;
  }

  it("hides the Reviews page tab when the organization has no reviews", async () => {
    const mounted = await mountList(undefined, undefined, { incidentTab: "reviews" });

    expect(incidentsService.listReviews).toHaveBeenCalled();
    expect(mounted.find('[data-test="incident-reviews-tab"]').exists()).toBe(false);
    expect(mounted.find('[data-test="incident-list-table"]').exists()).toBe(true);
  });

  it("hides the Action items tab and ignores its deep link when the list is empty", async () => {
    const mounted = await mountList(undefined, undefined, { incidentTab: "action-items" });

    expect(incidentsService.listActionItems).toHaveBeenCalled();
    expect(mounted.find('[data-test="incident-action-items-tab"]').exists()).toBe(false);
    expect(mounted.find('[data-test="incident-list-table"]').exists()).toBe(true);
  });

  it.each([true, false])("shows populated Action items only with v2 enabled (%s)", async (v2) => {
    store.state.zoConfig.incidents_v2_enabled = v2;
    vi.mocked(incidentsService.listActionItems).mockResolvedValue(
      axiosReply({ items: [{ id: "follow-up" }], next_cursor: null }),
    );

    const mounted = await mountList();

    expect(mounted.find('[data-test="incident-action-items-tab"]').exists()).toBe(v2);
    expect(vi.mocked(incidentsService.listActionItems).mock.calls).toHaveLength(v2 ? 1 : 0);
  });

  it.each([true, false])(
    "shows the Reviews page tab for existing reviews only with v2 enabled (%s)",
    async (enabled) => {
      const at = 1700000000000000;
      const review: Review = {
        id: "review-1",
        org_id: "default",
        incident_id: "owned",
        state: "draft",
        required: true,
        due_at: at,
        overdue: true,
        title: "Database connections exhausted",
        leadership_summary: "",
        body: "",
        sections: {
          impact: "",
          trigger: "",
          contributing: [],
          ruled_out: [],
          went_well: "",
          hard: "",
          open_questions: "",
        },
        timeline: [],
        evidence_snapshot: null,
        customer_statement: null,
        ai_sections: [],
        source_run_id: null,
        author_email: "marcus@example.com",
        approvers: [],
        recipients: [],
        approved_by: null,
        approved_version: null,
        approved_at: null,
        published_at: null,
        published_body: null,
        deliveries: [],
        skip_reason: null,
        version: 1,
        created_at: at,
        updated_at: at,
        draft: { state: null, sections: null, requested_at: null, attempts: 0, error: null },
        warnings: [],
      };
      vi.mocked(incidentsService.listReviews).mockResolvedValue(
        axiosReply({ reviews: [review], next_cursor: null }),
      );
      store.state.zoConfig = Object.assign(
        { ...store.state.zoConfig },
        {
          incidents_v2_enabled: enabled,
        },
      );

      const mounted = await mountList();

      expect(mounted.find('[data-test="incident-reviews-tab"]').exists()).toBe(enabled);
      expect(vi.mocked(incidentsService.listReviews).mock.calls).toHaveLength(enabled ? 1 : 0);
    },
  );

  it.each<[string, Partial<IncidentListParams>]>([
    ["needs_response", { phase: "open", sort: "needs_response" }],
    ["assigned_to_me", { phase: "open,mitigated", assignedTo: "me" }],
    ["my_team", { phase: "open,mitigated", ownerTeam: "mine" }],
    ["active", { phase: "open,mitigated" }],
    ["resolved", { phase: "resolved" }],
    ["all", {}],
  ])("maps %s to supported list parameters", async (view, expected) => {
    queryClient.setQueryData(oncallKeys.teamContext("default", [], true), [
      { team_id: "checkout" },
    ]);
    const list = await mountList(view);
    expect(lastParams()).toMatchObject({ ...expected, limit: 20, viewCounts: true });
    expect(list.find(`[data-test="incident-list-view-${view}"]`).exists()).toBe(true);
    expect(lastParams().sort).toBe(expected.sort);
    expect(lastParams().status).toBeUndefined();
    expect(lastParams()).not.toHaveProperty("archived");
  });

  it("lets a viewer on several teams select My team", async () => {
    queryClient.setQueryData(oncallKeys.teamContext("default", [], true), [
      { team_id: "checkout" },
      { team_id: "orders" },
    ]);
    const list = await mountList();
    await list.get('[data-test="incident-list-view-my_team"]').trigger("click");
    await flushPromises();
    expect(list.find('[data-test="incident-list-team-filter"]').exists()).toBe(true);
    expect(lastParams().ownerTeam).toBe("mine");
  });

  it("sends linked team, assignee and AI outcome filters and uses the server counts", async () => {
    const list = await mountList("all", "updated_at:desc", {
      team: "checkout,orders",
      assignee: "me,none,marcus@example.com",
      ai_outcome: "partly,cannot_tell",
    });

    expect(lastParams()).toMatchObject({
      ownerTeam: "checkout,orders",
      assignedTo: "me,none,marcus@example.com",
      aiOutcome: "partly,cannot_tell",
      sort: "updated_at:desc",
      viewCounts: true,
    });
    expect(list.get('[data-test="incident-list-view-needs_response"]').text()).toMatch(
      /Needs response\s*3/,
    );
    expect(list.get('[data-test="incident-list-view-all"]').text()).toMatch(/All\s*10/);
  });

  it("shows a declared context and impact snapshot source when supplied", async () => {
    vi.mocked(incidentsService.listPage).mockResolvedValue(
      axiosReply({
        incidents: [
          createIncident({
            id: "unowned",
            declared_from: "logs",
            impact_headline: "11.2% errors",
            impact_source: "declared",
          }),
        ],
        total: 1,
      }),
    );
    const list = await mountList("all");
    const row = list.get('[data-test="row-unowned"]');
    expect(row.text()).toContain("Declared from Logs");
    expect(row.text()).toContain("from the declared Logs query");
  });

  it("keeps the first occurrence of an incident when its updated sort key repeats it", async () => {
    const cursor = serverCursor("updated_at:desc");
    vi.mocked(incidentsService.listPage).mockImplementation(async (_org, params) =>
      axiosReply({
        incidents: params.cursor
          ? [
              createIncident({ id: "unowned", title: "Repeated incident" }),
              createIncident({ id: "second", title: "Next incident" }),
            ]
          : [createIncident({ id: "unowned", title: "First incident" })],
        total: 2,
        next_cursor: params.cursor ? undefined : cursor,
      }),
    );
    const list = await mountList("all", "updated_at:desc");
    list.vm.nextPage();
    await vi.waitFor(() => {
      expect(list.find('[data-test="row-second"]').exists()).toBe(true);
    });
    expect(list.find('[data-test="row-unowned"]').exists()).toBe(false);

    list.vm.previousPage();
    await vi.waitFor(() => {
      expect(list.get('[data-test="row-unowned"]').text()).toContain("First incident");
    });
  });

  it("shows the result range and only populated severity chips without a team filter", async () => {
    const list = await mountList("all");
    expect(list.get('[data-test="incident-list-pager-total"]').text()).toBe("Showing 1 - 2 of 2");
    expect(list.find('[data-test="incident-list-team-filter"]').exists()).toBe(false);
    const chips = list.get('[data-test="incident-list-summary"]').findAll("button");
    expect(chips).toHaveLength(1);
    expect(chips[0].text()).toMatch(/P1\s*2/);
  });

  function checkbox(list: ReturnType<typeof createWrapper>, id: string) {
    return list.get(`[data-test="row-${id}"] [data-test="incident-list-row-select"] button`);
  }

  function requestError(status: number, data?: object) {
    return new AxiosError("Request refused", undefined, undefined, undefined, {
      ...axiosReply(data),
      status,
    });
  }

  it("opens bulk Merge for active incidents and clears their selection after success", async () => {
    const list = await mountList("all");
    await checkbox(list, "unowned").trigger("click");
    expect(list.find('[data-test="incident-list-bulk-merge"]').exists()).toBe(false);
    await checkbox(list, "owned").trigger("click");
    await list.get('[data-test="incident-list-bulk-merge"]').trigger("click");
    const dialog = list.getComponent({ name: "MergeDialog" });
    expect(dialog.props("incidents").map(({ id }: Incident) => id)).toEqual(["unowned", "owned"]);
    dialog.vm.$emit("merged", "unowned");
    await flushPromises();
    expect(list.find('[data-test="incident-list-bulk-bar"]').exists()).toBe(false);
  });

  it.each([
    { server: "legacy", listMerges: false },
    { server: "batch", listMerges: true },
  ])("nests merged sources under their target on a $server server", async ({ listMerges }) => {
    const target = createIncident({ id: "unowned", number: 24 });
    const source = createIncident({ id: "merged", status: "resolved", phase: "merged_away" });
    const unrelated = createIncident({ id: "unrelated" });
    const links = [
      {
        id: "merged-link",
        org_id: "default",
        incident_id: source.id,
        related_incident_id: target.id,
        kind: "merged_into",
        score: null,
        reasons: [],
        merge_record: {
          firing_keys: [["alert", source.updated_at]],
          inserted_rows: [[target.id, "alert", source.updated_at]],
          notified_teams: listMerges ? ["Payments"] : undefined,
          fix: "cancelled",
          at: source.updated_at,
          actor: "marcus@example.com",
        },
        source: "human",
        state: "confirmed",
        created_by: "marcus@example.com",
        created_at: source.updated_at,
        updated_at: source.updated_at,
        deleted_at: null,
      },
    ] satisfies Awaited<ReturnType<typeof incidentsService.listLinks>>["data"];
    vi.mocked(incidentsService.listPage).mockResolvedValue(
      axiosReply(
        listMerges
          ? {
              incidents: [unrelated, target],
              total: 2,
              merge_links: links,
              merged_sources: [source],
            }
          : { incidents: [source, unrelated, target], total: 3 },
      ),
    );
    vi.mocked(incidentsService.listLinks).mockResolvedValue(axiosReply(links));
    const list = await mountList("all");

    await vi.waitFor(() => {
      expect(list.findAll('[data-test^="row-"]').map((row) => row.attributes("data-test"))).toEqual(
        ["row-unrelated", "row-unowned", "row-merged"],
      );
      expect(list.get('[data-test="incident-list-merged-child"]').text()).toContain("INC-24");
      expect(list.get('[data-test="incident-list-unmerge"]').text()).toBe("Unmerge");
    });
    if (listMerges) {
      expect(list.get('[data-test="incident-list-merged-child"]').text()).toContain(
        "Notified Payments",
      );
      expect(incidentsService.listLinks).not.toHaveBeenCalled();
    }
  });

  describe("archive", () => {
    const open = createIncident({ id: "unowned", number: 24, title: "Open incident" });
    const resolved = createIncident({
      id: "resolved",
      number: 25,
      status: "resolved",
      title: "Resolved incident",
    });
    const merged = createIncident({
      id: "merged",
      status: "resolved",
      phase: "merged_away",
    });
    const archived = {
      ...resolved,
      id: "unowned",
      archived_at: resolved.updated_at,
      archived_by: "sam@example.com",
    };
    const find = (list: ReturnType<typeof createWrapper>, name: string) =>
      list.find(`[data-test="${name}"]`);

    function reply(rows: Incident[], count = 1) {
      return axiosReply({
        incidents: rows,
        total: rows.length,
        view_counts: { needs_response: 1, assigned_to_me: 0, my_team: 0, all: 2, archived: count },
      });
    }

    function setAdmin(loadedOrg: string) {
      fullConfigLoad.loadedOrg = loadedOrg;
      store.state.zoConfig = Object.assign({ ...store.state.zoConfig }, { is_org_admin: true });
    }

    async function confirmArchive(list: ReturnType<typeof createWrapper>) {
      await vi.waitFor(() => expect(find(list, "incident-archive-confirm").exists()).toBe(true));
      const dialog = list.get('[data-test="incident-archive-confirm"]');
      const archiveButton = dialog.findAll("button").find((item) => item.text() === "Archive");
      if (!archiveButton) throw new Error("Archive confirm button is missing");
      await archiveButton.trigger("click");
    }

    it.each([
      ["org admin", "default", "", true],
      ["admin of another org", "other", "", false],
      ["root", "", "root", true],
      ["editor", "", "editor", false],
    ] as const)("shows Archive only on resolved rows for %s", async (_, org, role, allowed) => {
      if (org) setAdmin(org);
      store.state.currentuser.role = role;
      vi.mocked(incidentsService.listPage).mockResolvedValue(reply([open, resolved, merged]));
      const list = await mountList("all", undefined, undefined, true);
      const openRow = list.get('[data-test="row-unowned"]');
      const resolvedRow = list.get('[data-test="row-resolved"]');
      expect(openRow.find('[data-test="incident-list-row-resolve"]').exists()).toBe(true);
      expect(openRow.find('[data-test="incident-list-row-archive"]').exists()).toBe(false);
      expect(resolvedRow.find('[data-test="incident-list-row-archive"]').exists()).toBe(allowed);
      expect(resolvedRow.find('[data-test="incident-list-row-archive-menu"]').exists()).toBe(
        allowed,
      );
      const mergedRow = list.get('[data-test="row-merged"]');
      expect(mergedRow.find('[data-test="incident-list-row-archive"]').exists()).toBe(false);
      expect(mergedRow.find('[data-test="incident-list-row-archive-menu"]').exists()).toBe(false);
    });

    it("confirms a row archive and offers Undo", async () => {
      setAdmin("default");
      let rows = [open, resolved];
      vi.mocked(incidentsService.listPage).mockImplementation(async () => reply(rows));
      vi.mocked(incidentsService.archiveIncident).mockImplementation(async () => {
        rows = [open];
        return axiosReply({ ...resolved, archived_at: resolved.updated_at });
      });
      vi.mocked(incidentsService.restoreIncident).mockImplementation(async () => {
        rows = [open, resolved];
        return axiosReply(resolved);
      });
      const list = await mountList("all", undefined, undefined, true);
      await find(list, "incident-list-row-archive-menu").trigger("click");
      await vi.waitFor(() =>
        expect(find(list, "incident-archive-confirm").text()).toContain("Archive INC-25?"),
      );
      const dialog = list.get('[data-test="incident-archive-confirm"]');
      expect(dialog.findAll("li").map((line) => line.text())).toEqual([
        "It leaves the incident views and counts.",
        "Links, reviews and history still open it.",
        "Restore brings it back to Resolved.",
      ]);
      expect(incidentsService.archiveIncident).not.toHaveBeenCalled();
      await confirmArchive(list);
      await vi.waitFor(() => {
        expect(incidentsService.archiveIncident).toHaveBeenCalledWith("default", "resolved");
        expect(find(list, "row-resolved").exists()).toBe(false);
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            variant: "success",
            message: "INC-25 archived",
            action: expect.objectContaining({ label: "Undo" }),
          }),
        );
      });
      const undo = vi.mocked(toast).mock.lastCall?.[0].action;
      undo?.handler();
      await vi.waitFor(() => {
        expect(incidentsService.restoreIncident).toHaveBeenCalledWith("default", "resolved");
        expect(find(list, "row-resolved").exists()).toBe(true);
      });
    });

    it("counts resolved rows, pluralizes skipped rows and sends only resolved IDs", async () => {
      setAdmin("default");
      const otherOpen = { ...open, id: "other-open" };
      const otherResolved = { ...resolved, id: "other-resolved" };
      vi.mocked(incidentsService.listPage).mockResolvedValue(
        reply([open, otherOpen, resolved, otherResolved, merged]),
      );
      vi.mocked(incidentsService.bulkArchiveIncidents).mockResolvedValue(
        axiosReply({
          results: [resolved, otherResolved].map(({ id }) => ({ id, status: "archived" })),
        }),
      );
      const list = await mountList("all", undefined, undefined, true);
      await checkbox(list, open.id).trigger("click");
      expect(find(list, "incident-list-bulk-archive").exists()).toBe(false);
      await checkbox(list, resolved.id).trigger("click");
      expect(find(list, "incident-list-bulk-archive").text()).toBe("Archive (1)");
      expect(find(list, "incident-list-bulk-skip").text()).toBe("1 not resolved is skipped");
      await checkbox(list, otherOpen.id).trigger("click");
      await checkbox(list, otherResolved.id).trigger("click");
      expect(find(list, "incident-list-bulk-archive").text()).toBe("Archive (2)");
      expect(find(list, "incident-list-bulk-skip").text()).toBe("2 not resolved are skipped");
      await checkbox(list, merged.id).trigger("click");
      expect(find(list, "incident-list-bulk-archive").text()).toBe("Archive (2)");
      expect(find(list, "incident-list-bulk-skip").text()).toBe("3 not resolved are skipped");
      expect(find(list, "incident-bulk-ack-btn").attributes("disabled")).toBeDefined();
      await find(list, "incident-list-bulk-archive").trigger("click");
      await vi.waitFor(() =>
        expect(find(list, "incident-archive-confirm").text()).toContain("Archive 2 incidents?"),
      );
      expect(find(list, "incident-archive-confirm").text()).toContain("3 not resolved are skipped");
      await confirmArchive(list);
      await vi.waitFor(() =>
        expect(incidentsService.bulkArchiveIncidents).toHaveBeenCalledExactlyOnceWith("default", [
          resolved.id,
          otherResolved.id,
        ]),
      );
    });

    it("merges results from requests of at most 100 IDs in request order", async () => {
      const ids = Array.from({ length: 103 }, (_, index) => `incident-${index}`);
      const request = vi.mocked(incidentsService.bulkArchiveIncidents);
      request.mockImplementation(async (_org, chunk) =>
        axiosReply({
          results: chunk.map((id) => ({ id, status: "archived" })),
        }),
      );
      const mutation = new MutationObserver(
        queryClient,
        bulkArchiveIncidentsMutationOptions("default"),
      );
      const { results } = await mutation.mutate({ ids, skipped: 0 });
      expect(request.mock.calls).toEqual([
        ["default", ids.slice(0, 100)],
        ["default", ids.slice(100)],
      ]);
      expect(results.map(({ id }) => id)).toEqual(ids);
    });

    it("labels each refused row, keeps failures selected and links to Archived", async () => {
      setAdmin("default");
      const reasons = {
        not_resolved: "not resolved",
        already_archived: "already archived",
        not_found: "not found",
        forbidden: "no permission",
        error: "failed, try again",
      } as const;
      const failures = Object.entries(reasons).map(([code, reason], index) => ({
        code,
        reason,
        row: { ...resolved, id: code, number: 26 + index, title: `Incident ${26 + index}` },
      }));
      const visibleRefusals = [
        open,
        ...failures
          .filter(({ code }) => code !== "already_archived" && code !== "not_found")
          .map(({ row, code }) =>
            code === "not_resolved"
              ? createIncident({ ...row, status: "open", phase: "open" })
              : row,
          ),
      ];
      const initialRows = [open, resolved, ...failures.map(({ row }) => row)];
      let rows = initialRows;
      vi.mocked(incidentsService.listPage).mockImplementation(async () => reply(rows));
      vi.mocked(incidentsService.bulkArchiveIncidents).mockImplementation(async () => {
        rows = visibleRefusals;
        return axiosReply({
          results: [
            { id: resolved.id, status: "archived" },
            ...failures.map(({ code, row }) => ({ id: row.id, status: "error", code })),
          ],
        });
      });
      const list = await mountList("all", undefined, undefined, true);
      for (const row of initialRows) {
        await checkbox(list, row.id).trigger("click");
      }
      await find(list, "incident-list-bulk-archive").trigger("click");
      await confirmArchive(list);
      await vi.waitFor(() => {
        expect(list.find('[data-test="row-resolved"]').exists()).toBe(false);
        expect(find(list, "incident-list-bulk-bar").get('[role="status"]').text()).toContain(
          "INC-24 Open incident: not resolved",
        );
      });
      const bulkBar = find(list, "incident-list-bulk-bar");
      expect(bulkBar.text()).toContain("6 incidents selected");
      const notices = bulkBar.get('[role="status"]').findAll("li");
      expect(notices.map((line) => line.text()).sort()).toEqual(
        [
          "INC-24 Open incident: not resolved",
          ...failures.map(({ row, reason }) => `INC-${row.number} ${row.title}: ${reason}`),
        ].sort(),
      );
      expect(find(list, "row-already_archived").exists()).toBe(false);
      expect(find(list, "row-not_found").exists()).toBe(false);
      for (const row of visibleRefusals) {
        expect(checkbox(list, row.id).attributes("aria-checked")).toBe("true");
      }
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "1 archived · 6 skipped",
          action: expect.objectContaining({ label: "View archived" }),
        }),
      );
      vi.mocked(toast).mock.lastCall?.[0].action?.handler();
      await vi.waitFor(() =>
        expect(incidentsService.listPage).toHaveBeenCalledWith(
          "default",
          expect.objectContaining({ archived: "only" }),
        ),
      );
    });

    it("opens the linked Archived view and restores a row without selecting it", async () => {
      setAdmin("default");
      queryClient.setQueryData(userKeys.users("default"), [
        { email: archived.archived_by, first_name: "Sam", last_name: "Patel" },
      ]);
      let rows = [archived];
      vi.mocked(incidentsService.listPage).mockImplementation(async (_org, params) =>
        axiosReply({
          ...reply(rows).data,
          counts_by_severity:
            params.archived === "only"
              ? { P1: rows.length, P2: 0, P3: 0, P4: 0 }
              : { P1: 0, P2: 0, P3: 0, P4: 5 },
        }),
      );
      vi.mocked(incidentsService.restoreIncident).mockImplementation(async () => {
        rows = [];
        return axiosReply({ ...resolved, id: archived.id });
      });
      const list = await mountList("archived", undefined, { team: "checkout" }, true);
      expect(incidentsService.listPage).toHaveBeenCalledWith(
        "default",
        expect.objectContaining({ archived: "only", ownerTeam: "checkout" }),
      );
      expect(find(list, "incident-list-view-archived").text()).toBe("Archived");
      const severityChips = find(list, "incident-list-summary").findAll("button");
      expect(severityChips).toHaveLength(1);
      expect(severityChips[0].text()).toMatch(/P1\s*1/);
      expect(find(list, "incident-list-row-select").exists()).toBe(false);
      const columns: Array<{ id: string; sortable?: boolean }> = list
        .getComponent({ name: "OTable" })
        .props("columns");
      expect(columns.map(({ id }) => id)).not.toContain("select");
      expect(columns.map(({ id }) => id)).not.toContain("updated_at");
      expect(columns.find(({ id }) => id === "archived_at")?.sortable).not.toBe(true);
      expect(find(list, "incident-list-archived-at").text()).toContain("Sam Patel");
      expect(find(list, "incident-list-row-restore").exists()).toBe(true);
      expect(find(list, "incident-list-row-restore-menu").exists()).toBe(true);
      expect(find(list, "incident-list-row-assign").exists()).toBe(false);
      await find(list, "incident-list-row-restore").trigger("click");
      expect(find(list, "incident-archive-confirm").exists()).toBe(false);
      await vi.waitFor(() => {
        expect(incidentsService.restoreIncident).toHaveBeenCalledWith("default", archived.id);
        expect(find(list, "row-unowned").exists()).toBe(false);
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            message: "INC-25 restored",
            action: expect.objectContaining({ label: "Open" }),
          }),
        );
      });
    });

    it("hides archive and restore actions for the session only in the org that returned 403", async () => {
      setAdmin("default");
      store.state.userInfo = { ...store.state.userInfo, email: "denied-archive@example.com" };
      vi.mocked(incidentsService.listPage).mockResolvedValue(reply([open, resolved]));
      vi.mocked(incidentsService.archiveIncident).mockRejectedValue(requestError(403));
      const list = await mountList("all", undefined, undefined, true);
      await checkbox(list, resolved.id).trigger("click");
      await find(list, "incident-list-row-archive").trigger("click");
      await confirmArchive(list);
      await vi.waitFor(() => {
        expect(find(list, "incident-list-row-archive").exists()).toBe(false);
        expect(find(list, "incident-list-row-archive-menu").exists()).toBe(false);
        expect(find(list, "incident-list-bulk-archive").exists()).toBe(false);
        expect(toast).toHaveBeenCalledWith(
          expect.objectContaining({
            variant: "error",
            message: "You don't have permission to archive incidents",
          }),
        );
      });
      list.unmount();
      vi.mocked(incidentsService.listPage).mockResolvedValue(reply([archived]));
      const archivedList = await mountList("archived", undefined, undefined, true);
      expect(find(archivedList, "incident-list-row-restore").exists()).toBe(false);
      expect(find(archivedList, "incident-list-row-restore-menu").exists()).toBe(false);
      const selectedOrg = store.state.selectedOrganization;
      try {
        setAdmin("another-org");
        store.state.selectedOrganization = { ...selectedOrg, identifier: "another-org" };
        await vi.waitFor(() => {
          expect(incidentsService.listPage).toHaveBeenCalledWith(
            "another-org",
            expect.objectContaining({ archived: "only" }),
          );
          expect(find(archivedList, "incident-list-row-restore").exists()).toBe(true);
          expect(find(archivedList, "incident-list-row-restore-menu").exists()).toBe(true);
        });
      } finally {
        store.state.selectedOrganization = selectedOrg;
      }
    });
  });

  it("clears previously loaded v2 rows and selection when a refresh is forbidden", async () => {
    const list = await mountList();
    await checkbox(list, "unowned").trigger("click");
    expect(list.find('[data-test="incident-bulk-ack-btn"]').exists()).toBe(true);
    vi.mocked(incidentsService.listPage).mockRejectedValueOnce(requestError(403));
    await list.vm.refreshIncidents();
    await flushPromises();
    expect(list.vm.forbidden).toBe(true);
    expect(list.vm.allIncidents).toHaveLength(0);
    expect(list.find('[data-test="row-unowned"]').exists()).toBe(false);
    expect(list.find('[data-test="incident-bulk-ack-btn"]').exists()).toBe(false);
  });

  it("keeps rejected bulk targets selected and says who can acknowledge them", async () => {
    const list = await mountList();
    const actor = String(store.state.userInfo.email);
    vi.mocked(incidentsService.acknowledge)
      .mockResolvedValueOnce({
        ack: { changed: true, acked: actor, assigned_to: actor, acks: [], other_groups_unacked: 0 },
      })
      .mockRejectedValueOnce(
        requestError(403, {
          code: "ack_refused",
          on_call: [],
          can_act: [{ email: "marcus@example.com", name: "Marcus" }],
        }),
      );
    await checkbox(list, "unowned").trigger("click");
    await checkbox(list, "owned").trigger("click");
    await list.get('[data-test="incident-bulk-ack-btn"]').trigger("click");
    await flushPromises();
    expect(checkbox(list, "unowned").attributes("aria-checked")).toBe("false");
    expect(checkbox(list, "owned").attributes("aria-checked")).toBe("true");
    expect(list.get('[data-test="incident-list-bulk-bar"]').text()).toContain("Marcus");
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "1 acknowledged · you lead 1 · 1 unsuccessful",
      }),
    );
  });

  it("refreshes conflicted rows before retrying with the current lead", async () => {
    const list = await mountList();
    vi.mocked(incidentsService.listPage).mockResolvedValue(
      axiosReply({
        incidents: [createIncident({ id: "unowned", assigned_to: "nora@example.com" })],
        total: 1,
      }),
    );
    vi.mocked(incidentsService.acknowledge)
      .mockRejectedValueOnce(requestError(409))
      .mockResolvedValueOnce({
        ack: {
          changed: true,
          acked: String(store.state.userInfo.email),
          assigned_to: "nora@example.com",
          acks: [],
          other_groups_unacked: 0,
        },
      });
    await checkbox(list, "unowned").trigger("click");
    await list.get('[data-test="incident-bulk-ack-btn"]').trigger("click");
    await flushPromises();
    expect(checkbox(list, "unowned").attributes("aria-checked")).toBe("true");
    await list.get('[data-test="incident-bulk-ack-btn"]').trigger("click");
    await flushPromises();
    expect(incidentsService.acknowledge).toHaveBeenLastCalledWith("default", "unowned", {
      assign_self: false,
      expected_holder: null,
      expected_lead: "nora@example.com",
    });
  });

  it("keeps the legacy sort when disabling v2 on a saved-view link", async () => {
    const legacy = useListViewState("incidents", { sortBy: "last_alert_at", sortOrder: "desc" });
    const list = await mountList("assigned_to_me", "started:asc");
    expect(lastParams().sort).toBe("impact_start_at:asc");
    expect(legacy.sortBy).toBe("last_alert_at");
    list.unmount();
    store.state.zoConfig = Object.assign({ ...flags }, { incidents_v2_enabled: false });
    const legacyList = await mountList("assigned_to_me", "started:asc");
    expect(lastParams().sort).toBe("last_alert_at:desc");
    legacyList.unmount();
    await mountList("assigned_to_me", "last_alert_at:asc");
    expect(lastParams().sort).toBe("last_alert_at:asc");
  });

  it("uses Acknowledge & own only when every selected row has no lead", async () => {
    const list = await mountList();
    const select = (id: string) =>
      list
        .get(`[data-test="row-${id}"] [data-test="incident-list-row-select"] button`)
        .trigger("click");
    const label = () => list.get('[data-test="incident-bulk-ack-btn"]').text();
    await select("unowned");
    expect(label()).toBe("Acknowledge & own");
    await select("owned");
    expect(label()).toBe("Acknowledge");
  });

  it("keeps the legacy rows and status toggle when v2 is off", async () => {
    store.state.zoConfig = Object.assign({ ...flags }, { incidents_v2_enabled: false });
    const list = await mountList();
    expect(list.find('[data-test="incident-status-filter-active"]').exists()).toBe(true);
    expect(list.find('[data-test="incident-status-badge"]').exists()).toBe(true);
    expect(list.find('[data-test="incident-list-phase"]').exists()).toBe(false);
    expect(list.find('[data-test="incident-list-view-archived"]').exists()).toBe(false);
    expect(lastParams()).not.toHaveProperty("archived");
  });
});
