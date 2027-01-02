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

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter, type Router } from "vue-router";

const { toast, confirm, screen } = vi.hoisted(() => ({
  toast: vi.fn(),
  confirm: vi.fn(),
  screen: { wide: true },
}));
vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "true", isCloud: "false" } }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));
vi.mock("@/composables/useConfirmDialog", () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  return {
    default: () => ({
      isMobile: computed(() => false),
      mdUp: computed(() => true),
      lgUp: computed(() => screen.wide),
      xl2Up: computed(() => true),
    }),
  };
});

import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { queryClient } from "@/composables/query/queryClient";
import { resetListViewState } from "@/composables/useListViewState";
import i18n from "@/locales";
import autoresolveService from "@/services/autoresolve";
import downtimesService from "@/services/downtimes";
import incidentInsights from "@/services/incidentInsights";
import incidents, { type Incident } from "@/services/incidents";
import { rcaSummary } from "@/test/unit/fixtures/rcaThread";
import { dropdownStubs } from "@/test/unit/helpers/dropdownStubs";
import { axiosReply } from "@/test/unit/helpers/mockService";
import store from "@/test/unit/helpers/store";
import IncidentList from "./IncidentList.vue";

const listPage = vi.spyOn(incidents, "listPage");
const recurring = vi.spyOn(incidentInsights, "recurring");
const acknowledge = vi.spyOn(incidents, "acknowledge");
const resolve = vi.spyOn(incidents, "resolve");
const triggerRca = vi.spyOn(incidents, "triggerRca");
const listDowntimes = vi.spyOn(downtimesService, "list");
const listAutoResolve = vi.spyOn(autoresolveService, "listSaved");

const OTableStub = {
  name: "OTable",
  inheritAttrs: false,
  props: [
    "data",
    "columns",
    "loading",
    "error",
    "forbidden",
    "totalCount",
    "currentPage",
    "pageSize",
    "sortBy",
    "sortOrder",
    "sortDisabled",
    "activeRowIndex",
    "tableId",
    "persistColumns",
  ],
  emits: ["row-click", "retry", "sort-change", "update:current-page", "update:page-size"],
  template: `
    <div data-test="incident-list-table">
      <slot name="toolbar" /><slot name="toolbar-trailing" /><slot name="subheader" />
      <table><tbody><slot name="body-start" /></tbody></table>
      <slot v-if="!data.length" name="empty" />
      <div v-for="row in data" :key="row.id" :data-test="'row-' + row.id" @click="$emit('row-click', row)">
        <div v-for="column in columns" :key="column.id" :data-test="'cell-' + column.id">
          <slot :name="'cell-' + column.id" :row="row" />
        </div>
      </div>
    </div>`,
};
const ResolveDialogStub = {
  name: "IncidentResolveDialog",
  props: ["open", "suggestedCause", "submitting"],
  emits: ["update:open", "resolve"],
  template: `<div v-if="open" data-test="resolve-dialog">{{ suggestedCause }}</div>`,
};
const PanelAnalysisStub = {
  name: "IncidentPanelAnalysis",
  props: ["org", "incidentId"],
  emits: ["open-full"],
  template: `<div data-test="panel-analysis">{{ incidentId }}</div>`,
};
const EmptyStub = {
  name: "OEmptyState",
  props: ["filtered", "title", "description"],
  emits: ["action"],
  template: `<div data-test="empty" :data-filtered="filtered">{{ title }}|{{ description }}</div>`,
};

const incident = (over: Partial<Incident> = {}): Incident =>
  ({
    id: "1",
    org_id: "default",
    status: "open",
    severity: "P1",
    title: "Disk full",
    group_values: { service: "api" },
    alert_count: 5,
    first_alert_at: 1_700_000_000_000_000,
    last_alert_at: 1_700_000_000_000_000,
    created_at: 1_700_000_000_000_000,
    updated_at: 1_700_000_000_000_000,
    rca: null,
    ...over,
  }) as Incident;
const answer = (rows: Incident[], over: object = {}) =>
  axiosReply({
    incidents: rows,
    total: rows.length,
    severity_counts: { P1: rows.length },
    ...over,
  });

const page = { template: "<i/>" };
let router: Router;
let wrapper: VueWrapper;
const zoConfig = store.state.zoConfig;

async function open(query: Record<string, string> = {}, stubs: Record<string, object> = {}) {
  await router.push({ name: "incidentList", query });
  wrapper = mount(IncidentList, {
    attachTo: document.body,
    global: {
      plugins: [i18n, store, router],
      stubs: {
        OTable: OTableStub,
        IncidentResolveDialog: ResolveDialogStub,
        IncidentPanelAnalysis: PanelAnalysisStub,
        IncidentSectionTabs: true,
        OEmptyState: EmptyStub,
        OTooltip: true,
        ...stubs,
      },
    },
  });
  await flushPromises();
}
const table = () => wrapper.getComponent({ name: "OTable" });
const columnIds = () => (table().props("columns") as OTableColumnDef[]).map(({ id }) => id);
const inRow = (id: string, test: string) =>
  wrapper.find(`[data-test="row-${id}"] [data-test="${test}"]`);
const lastRequest = () => listPage.mock.calls.at(-1)?.[1];

describe("IncidentList.vue", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    queryClient.clear();
    resetListViewState();
    store.commit("incidents/resetIncidents");
    screen.wide = true;
    store.state.zoConfig = { ...zoConfig, incidents_rca_enabled: true };
    store.state.selectedOrganization = {
      ...store.state.selectedOrganization,
      identifier: "default",
    };
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/incidents", name: "incidentList", component: page },
        { path: "/incidents/:id", name: "incidentDetail", component: page },
        { path: "/downtimes/:id", name: "downtimeDetail", component: page },
        { path: "/cases", name: "securityCases", component: page },
      ],
    });
    confirm.mockResolvedValue(true);
    listPage.mockResolvedValue(
      answer([
        incident(),
        incident({ id: "2", status: "acknowledged", severity: "P2" }),
        incident({ id: "3", rca: rcaSummary({ run_id: "run-3", state: "completed" }) }),
      ]),
    );
    recurring.mockResolvedValue(axiosReply({ groups: [], total: 0 }));
    listAutoResolve.mockResolvedValue(axiosReply({ autoresolve: [] }));
    acknowledge.mockResolvedValue({} as never);
    resolve.mockResolvedValue({} as never);
  });
  afterEach(() => {
    wrapper?.unmount();
    store.state.zoConfig = zoConfig;
    vi.useRealTimers();
  });

  describe("reading the list", () => {
    it("asks the server for one page and shows its total", async () => {
      listPage.mockResolvedValue(answer([incident()], { total: 2000 }));
      await open();

      expect(wrapper.find('[data-test="incident-list"]').exists()).toBe(true);
      expect(listPage).toHaveBeenCalledWith(
        "default",
        expect.objectContaining({ status: ["open", "acknowledged"], limit: 20, offset: 0 }),
      );
      expect(table().props("totalCount")).toBe(2000);
      expect(table().props()).toMatchObject({ tableId: "alerts-incident-list" });
    });

    it("sends the filters of a link, and drops them on Clear", async () => {
      await open({ status: "open", severity: "P1", owner: "none", labels: '{"app":["api"]}' });
      expect(lastRequest()).toMatchObject({
        status: ["open"],
        severity: ["P1"],
        owner: "none",
        labels: { app: ["api"] },
      });

      await wrapper.get('[data-test="incident-filters-clear"]').trigger("click");
      await flushPromises();
      expect(lastRequest()).not.toHaveProperty("owner");
      expect(router.currentRoute.value.query).toEqual({ status: "open" });
    });

    it("a sort, page or page size change reads that page", async () => {
      await open();
      table().vm.$emit("update:current-page", 2);
      await flushPromises();
      expect(lastRequest()).toMatchObject({ offset: 20 });

      table().vm.$emit("sort-change", { column: "last_alert", order: "asc" });
      await flushPromises();
      expect(lastRequest()).toMatchObject({ sort: "last_alert", order: "desc", offset: 0 });
      expect(table().props("currentPage")).toBe(1);

      table().vm.$emit("update:page-size", 50);
      await flushPromises();
      expect(lastRequest()).toMatchObject({ limit: 50 });
    });

    it("says so once when the server is too old for the filters", async () => {
      listPage.mockResolvedValue(axiosReply({ incidents: [incident()], total: 1 }));
      await open({ severity: "P1" });

      expect(wrapper.findAll('[data-test="incident-list-unsupported"]')).toHaveLength(1);
      expect(lastRequest()).toEqual({ limit: 20, offset: 0 });
      expect(table().props("sortDisabled")).toBe(true);
    });

    it("says when the label filter could not read everything", async () => {
      listPage.mockResolvedValue(answer([incident()], { labels_cut: true }));
      await open({ labels: '{"app":["api"]}' });
      expect(wrapper.find('[data-test="incident-list-labels-cut"]').exists()).toBe(true);
    });

    it("a failed read is an error with a retry, and a 403 is no access without a toast", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      listPage.mockRejectedValue({ response: { status: 500 } });
      await open();
      expect(table().props("error")).toBe("Failed to load incidents");
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));

      listPage.mockResolvedValue(answer([incident()]));
      table().vm.$emit("retry");
      await flushPromises();
      expect(table().props("error")).toBeNull();

      toast.mockClear();
      listPage.mockRejectedValue({ response: { status: 403 } });
      await wrapper.get('[data-test="incident-list-refresh-btn"]').trigger("click");
      await flushPromises();
      expect(table().props("forbidden")).toBe(true);
      expect(toast).not.toHaveBeenCalled();
    });

    it("tells a filtered empty list from an organization without incidents", async () => {
      listPage.mockResolvedValue(answer([]));
      await open({ q: "nothing" });
      expect(wrapper.get('[data-test="empty"]').attributes("data-filtered")).toBe("true");
      expect(wrapper.get('[data-test="empty"]').text()).toContain("No active incidents match");

      wrapper.getComponent({ name: "OEmptyState" }).vm.$emit("action", "clear-filters");
      await flushPromises();
      expect(wrapper.get('[data-test="empty"]').attributes("data-filtered")).toBe("false");
    });
  });

  describe("views", () => {
    it("Resolved shows why and by whom", async () => {
      listPage.mockResolvedValue(
        answer([incident({ status: "resolved", resolved_by: null, resolve_cause: null })]),
      );
      await open({ status: "resolved" });

      expect(columnIds()).toEqual(expect.arrayContaining(["reason", "resolved"]));
      expect(inRow("1", "incident-reason").text()).toContain("Not recorded");
      expect(inRow("1", "incident-reopen-btn").exists()).toBe(true);
    });

    it("Recurring shows its own columns under one group line", async () => {
      recurring.mockResolvedValue(
        axiosReply({
          groups: [
            { incident: incident({ id: "9" }), count: 12, opening_alert_id: "a", last_cause: null },
          ],
          total: 1,
        }),
      );
      await open({ view: "recurring" });

      expect(inRow("9", "incident-recurring").text()).toBe("12");
      expect(inRow("9", "incident-last-cause").text()).toBe("No cause recorded");
      expect(columnIds()).not.toContain("calibration");
      expect(wrapper.get('[data-test="incident-recurring-group"]').text()).toContain(
        "Last 30 days.",
      );
      expect(listPage).not.toHaveBeenCalledWith(
        "default",
        expect.objectContaining({ sort: "severity" }),
      );
    });
  });

  describe("rows", () => {
    it("names the downtime that muted an incident, and says when it is not loaded", async () => {
      store.state.zoConfig = { ...store.state.zoConfig, downtimes_enabled: true };
      listDowntimes.mockResolvedValue(
        axiosReply({ items: [{ id: "dt-1", name: "Deploy freeze" }], total: 600 }),
      );
      listPage.mockResolvedValue(
        answer([
          incident({ muted_by_downtime_id: "dt-1" }),
          incident({ id: "2", muted_by_downtime_id: "dt-far" }),
          incident({ id: "3" }),
        ]),
      );
      await open();

      expect(inRow("1", "incident-list-muted").text()).toContain("Muted · Deploy freeze");
      expect(inRow("2", "incident-list-muted").text()).toContain("Downtime not loaded");
      expect(inRow("2", "incident-list-muted").text()).not.toContain("dt-far");
      expect(inRow("3", "incident-list-muted").exists()).toBe(false);
    });

    it("opens the incident with the list's filters, for the way back", async () => {
      await open({ status: "open", org_identifier: "default", tab: "logs" });
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
      await wrapper.get('[data-test="row-2"]').trigger("click");

      expect(push).toHaveBeenCalledWith({
        name: "incidentDetail",
        params: { id: "2" },
        query: { status: "open", org_identifier: "default" },
      });
      push.mockRestore();
    });

    it("the title is a real link that does not also run the row click", async () => {
      await open();
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
      const link = inRow("1", "incident-list-title-link");

      expect(link.attributes("href")).toContain("/1");
      await link.trigger("click");
      expect(push).toHaveBeenCalledTimes(1);
      push.mockRestore();
    });

    it("reaches every linked case from the tag", async () => {
      listPage.mockResolvedValue(answer([incident({ linked_ids: ["case-a", "case-b"] })]));
      await open();
      expect(inRow("1", "linked-case-menu").exists()).toBe(true);
    });

    it("Analyze sends one POST, skips the row click and reads the list again", async () => {
      triggerRca.mockResolvedValue(axiosReply({ message: "started", run_id: "run-1" }));
      await open();
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
      const reads = listPage.mock.calls.length;
      await inRow("1", "incident-ai-analysis-analyze-btn").trigger("click");
      await flushPromises();

      expect(triggerRca).toHaveBeenCalledTimes(1);
      expect(push).not.toHaveBeenCalled();
      expect(listPage.mock.calls.length).toBeGreaterThan(reads);
      push.mockRestore();
    });
  });

  describe("actions", () => {
    it("acknowledges through the one ack and reads the list again", async () => {
      await open();
      const reads = listPage.mock.calls.length;
      await inRow("1", "incident-ack-btn").trigger("click");
      await flushPromises();

      expect(acknowledge).toHaveBeenCalledWith("default", "1");
      expect(listPage.mock.calls.length).toBeGreaterThan(reads);
    });

    it("resolves only with a cause, offering the AI's as a start", async () => {
      listPage.mockResolvedValue(
        answer([
          incident({
            rca: rcaSummary({
              state: "completed",
              outcome: "root_cause_identified",
              summary: { headline: "Bad image" },
            }),
          }),
        ]),
      );
      await open();
      await inRow("1", "incident-resolve-btn").trigger("click");
      expect(wrapper.get('[data-test="resolve-dialog"]').text()).toBe("Bad image");
      expect(resolve).not.toHaveBeenCalled();

      const dialog = wrapper.getComponent({ name: "IncidentResolveDialog" });
      dialog.vm.$emit("resolve", { cause: "genuine_defect" });
      await flushPromises();
      expect(resolve).toHaveBeenCalledWith("default", "1", { cause: "genuine_defect" });
      expect(wrapper.find('[data-test="resolve-dialog"]').exists()).toBe(false);
    });

    it("closing the resolve dialog changes nothing", async () => {
      await open();
      await inRow("1", "incident-resolve-btn").trigger("click");
      wrapper.getComponent({ name: "IncidentResolveDialog" }).vm.$emit("update:open", false);
      await flushPromises();
      expect(wrapper.find('[data-test="resolve-dialog"]').exists()).toBe(false);
      expect(resolve).not.toHaveBeenCalled();
    });

    it("offers AutoResolve triage only to someone who may use it", async () => {
      const TRIAGE = "incident-autoresolve-triage-btn";
      store.state.zoConfig = { ...store.state.zoConfig, autoresolve_enabled: true };
      await open({}, dropdownStubs);
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
      await inRow("2", TRIAGE).trigger("click");
      expect(push.mock.calls).toEqual([
        [
          expect.objectContaining({
            name: "incidentDetail",
            params: { id: "2" },
            query: expect.objectContaining({ tab: "incidentAnalysis", autoresolve: "new" }),
          }),
        ],
      ]);
      push.mockRestore();
      wrapper.unmount();

      queryClient.clear();
      listAutoResolve.mockRejectedValue(
        Object.assign(new Error("refused"), { response: { status: 403 } }),
      );
      await open();
      expect(inRow("1", TRIAGE).exists()).toBe(false);
      expect(inRow("1", "incident-ack-btn").exists()).toBe(true);
    });
  });

  describe("the analysis beside the list", () => {
    const chatIcon = (id = "3") => inRow(id, "incident-ai-analysis-panel-btn");
    const panel = () => wrapper.find('[data-test="incident-list-panel"]');

    it("opens for the row, narrows the table, and gives focus back on close", async () => {
      await open();
      await chatIcon().trigger("click");
      await flushPromises();

      expect(wrapper.get('[data-test="panel-analysis"]').text()).toBe("3");
      expect(columnIds()).toEqual(["title", "severity", "ai_analysis", "actions"]);
      expect(table().props("activeRowIndex")).toBe(2);
      expect(document.activeElement?.getAttribute("data-test")).toBe("incident-list-panel-title");

      await wrapper.get('[data-test="incident-list-panel-close"]').trigger("click");
      await flushPromises();
      expect(panel().exists()).toBe(false);
      expect(columnIds()).toContain("owner");
      expect(document.activeElement).toBe(chatIcon().element);
    });

    it("follows the clicked row, and the same icon closes it", async () => {
      const run = rcaSummary({ run_id: "r", state: "completed" });
      listPage.mockResolvedValue(answer([incident({ rca: run }), incident({ id: "2", rca: run })]));
      await open();
      await chatIcon("1").trigger("click");
      await chatIcon("2").trigger("click");
      expect(wrapper.get('[data-test="panel-analysis"]').text()).toBe("2");

      await chatIcon("2").trigger("click");
      expect(panel().exists()).toBe(false);
    });

    it("Esc closes the panel and stays on the list", async () => {
      await open();
      const { fullPath } = router.currentRoute.value;
      await chatIcon().trigger("click");
      await flushPromises();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await flushPromises();

      expect(panel().exists()).toBe(false);
      expect(router.currentRoute.value.fullPath).toBe(fullPath);
    });

    it("stays open when a filter takes its row away", async () => {
      await open();
      await chatIcon().trigger("click");
      listPage.mockResolvedValue(answer([incident()]));
      table().vm.$emit("update:page-size", 50);
      await flushPromises();

      expect(wrapper.get('[data-test="panel-analysis"]').text()).toBe("3");
      expect(table().props("activeRowIndex")).toBeNull();
    });

    it("the pill opens the AI analysis tab instead, as does the panel's link", async () => {
      await open();
      const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
      const toTab = expect.objectContaining({
        params: { id: "3" },
        query: expect.objectContaining({ tab: "incidentAnalysis" }),
      });
      await inRow("3", "incident-ai-analysis-label").trigger("click");
      expect(push.mock.calls).toEqual([[toTab]]);
      expect(panel().exists()).toBe(false);

      await chatIcon().trigger("click");
      wrapper.getComponent({ name: "IncidentPanelAnalysis" }).vm.$emit("open-full");
      expect(push.mock.calls).toEqual([[toTab], [toTab]]);
      wrapper.getComponent({ name: "IncidentPanelAnalysis" }).vm.$emit("open-full", "report");
      expect(push).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ tab: "report" }) }),
      );
      push.mockRestore();
    });

    it("is a drawer over the full table on a narrow screen", async () => {
      screen.wide = false;
      await open(
        {},
        {
          ODrawer: {
            name: "ODrawer",
            props: ["open", "title"],
            template: `<div data-test="drawer">{{ title }}<slot name="header-right" /><slot /></div>`,
          },
        },
      );
      await chatIcon().trigger("click");
      await flushPromises();

      expect(wrapper.text()).toContain("Disk full · AI analysis");
      expect(columnIds()).toContain("owner");
      wrapper.getComponent({ name: "ODrawer" }).vm.$emit("update:open", false);
      await flushPromises();
      expect(wrapper.find('[data-test="panel-analysis"]').exists()).toBe(false);
    });
  });
});
