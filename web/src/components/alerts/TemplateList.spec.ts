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

import { describe, expect, it, beforeEach, vi, afterEach, onTestFinished } from "vitest";
import { mount, flushPromises, DOMWrapper, type VueWrapper } from "@vue/test-utils";
import type { RouteLocationNormalizedLoaded } from "vue-router";
import TemplateList from "./TemplateList.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { http, HttpResponse } from "msw";
import templateService from "@/services/alert_templates";
import alertsFixture from "@/test/unit/mockData/alerts";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import { queryClient } from "@/composables/query/queryClient";
import { templateKeys } from "@/services/alert_templates.querykeys";
import type { Template } from "@/ts/interfaces";
import { limitedNoteText } from "@/utils/alerts/notificationKinds";
import { resetListViewState, useListViewState } from "@/composables/useListViewState";
import {
  readEditorDraft,
  writeEditorDraft,
  type EditorDraftScope,
} from "@/utils/drafts/editorDraftStore";

interface TemplateListVm {
  showTemplateEditor: boolean;
  editingTemplate: Template | null;
  cloningTemplate: boolean;
  cloningSource: string | null;
  templates: Template[];
  lastUpdatedAt: number;
  cloneTemplate: (template: Template) => void;
}

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

// OTable holds the skeleton visible for MIN_SKELETON_MS = 2000ms via setTimeout.
// Use fake timers so we can advance past that hold without real waits.
const SKELETON_HOLD_MS = 2100;

describe("Alert List", async () => {
  let wrapper: any;
  beforeEach(async () => {
    // Install fake timers before mounting so OTable's skeleton-hold setTimeout
    // is registered as a fake timer. Only fake setTimeout/clearTimeout/Date to
    // keep MSW's fetch/http machinery on real timers.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

    wrapper = mount(TemplateList, {
      attachTo: "#app",
      global: {
        provide: {
          store: store,
        },
        plugins: [i18n, router],
      },
    });

    // Let MSW respond and the component finish its initial data fetch.
    await flushPromises();
    // Advance past OTable's 2-second skeleton hold timer so real rows are visible.
    vi.advanceTimersByTime(SKELETON_HOLD_MS);
    await flushPromises();
  });

  afterEach(() => {
    wrapper.unmount();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("has no kind banner, kind filter or Applies to column, also in the column chooser", () => {
    expect(wrapper.find('[data-test="template-list-all-kinds-notice"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="template-list-applies-to-filter"]').exists()).toBe(false);
    const headers = wrapper
      .findAll('[data-test="alert-templates-list-table"] th')
      .map((th: DOMWrapper<Element>) => th.text());
    expect(headers.some((h: string) => h.includes("Applies to"))).toBe(false);
    expect(wrapper.find('[data-test="alert-template-list-Template2-applies-to"]').exists()).toBe(
      false,
    );
    const chooserIds = wrapper
      .findComponent({ name: "OTableColumnToggle" })
      .props("columns")
      .map((c: { id: string }) => c.id);
    expect(chooserIds).not.toContain("applies_to");
  });

  describe("create access", () => {
    const gated = () => wrapper.findAllComponents({ name: "AccessGatedButton" });

    it("leaves the add and import buttons enabled when the list loads", () => {
      expect(gated().length).toBeGreaterThanOrEqual(2);
      gated().forEach((b) => expect(b.props("forbidden")).not.toBe(true));
    });

    it("gates them when the list read is refused", async () => {
      wrapper.unmount();
      queryClient.clear();
      global.server.use(
        http.get(
          `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/alerts/templates`,
          () => HttpResponse.json({ message: "forbidden" }, { status: 403 }),
        ),
      );
      wrapper = mount(TemplateList, {
        attachTo: "#app",
        global: { provide: { store }, plugins: [i18n, router] },
      });
      await flushPromises();
      vi.advanceTimersByTime(SKELETON_HOLD_MS);
      await flushPromises();
      expect(gated().length).toBeGreaterThanOrEqual(2);
      gated().forEach((b) => expect(b.props("forbidden")).toBe(true));
    });
  });

  describe("limited chip and prebuilt badge", () => {
    const listKey = () => templateKeys.list(store.state.selectedOrganization.identifier);
    const allSix = ["alert", "incident", "anomaly", "synthetics", "downtime", "on_call"];
    const rows = [
      { name: "prebuilt_default", type: "http", body: "", isPrebuilt: true, applies_to: [] },
      { name: "prebuilt_slack", type: "http", body: "", isPrebuilt: true, applies_to: [] },
      { name: "prebuilt_narrow", type: "http", body: "", isPrebuilt: true, applies_to: ["alert"] },
      { name: "limited", type: "http", body: "", applies_to: ["downtime", "synthetics"] },
      { name: "every", type: "http", body: "", applies_to: [] },
      { name: "all_six", type: "http", body: "", applies_to: allSix },
    ];
    beforeEach(async () => {
      queryClient.setQueryData(listKey(), rows);
      await flushPromises();
    });
    afterEach(() => {
      queryClient.removeQueries({ queryKey: listKey() });
    });
    const chip = (name: string) =>
      wrapper.find(`[data-test="alert-template-list-${name}-limited-chip"]`);

    it("greys the delete icon of a prebuilt row only", () => {
      const icon = (name: string) =>
        wrapper
          .find(`[data-test="alert-template-list-${name}-delete-template"] [data-destructive-icon]`)
          .classes();
      expect(icon("prebuilt_default")).toContain("text-current!");
      expect(icon("every")).not.toContain("text-current!");
    });

    it("shows the Limited chip only on a limited user row, titled with the editor note", () => {
      expect(chip("limited").text()).toBe("Limited: Synthetics, Downtime");
      expect(chip("limited").attributes("title")).toBe(
        limitedNoteText(["synthetics", "downtime"], i18n.global.t as any),
      );
      for (const name of [
        "prebuilt_default",
        "prebuilt_slack",
        "prebuilt_narrow",
        "every",
        "all_six",
      ])
        expect(chip(name).exists(), name).toBe(false);
    });

    it("tells on a prebuilt channel badge that other kinds use prebuilt_default", () => {
      const badgeTitle = (name: string) =>
        wrapper
          .findAll('[data-test="o2-table-body"] tr')
          .find((tr: DOMWrapper<Element>) => tr.text().includes(name))!
          .find('[data-test="alert-template-prebuilt-badge"]')
          .attributes("title");
      const hint = String(i18n.global.t("alert_templates.prebuiltBadgeHint"));
      expect(badgeTitle("prebuilt_slack")).toContain("prebuilt_default");
      expect(badgeTitle("prebuilt_slack")).toBe(
        `${i18n.global.t("alert_templates.prebuiltChannelBadgeHint")} ${hint}`,
      );
      expect(badgeTitle("prebuilt_default")).toBe(hint);
    });
  });

  it("titles itself with the SECTION, so the peer tabs never move", () => {
    // All four alerting pages carry this identical string: the title block
    // sizes to its content, so a per-page title would shift the tab strip
    // horizontally on every navigation. The active tab says which page it is.
    expect(wrapper.find(".app-page-header h1").text()).toBe("Alerts");
  });

  it("Should reder table with templates", () => {
    expect(wrapper.find('[data-test="alert-templates-list-table"]').exists()).toBeTruthy();
  });

  it("Should display table column headers", async () => {
    const tableData = wrapper
      .find('[data-test="alert-templates-list-table"]')
      .find("thead")
      .find("tr")
      .findAll("th");
    // Index 0 is the checkbox column, so actual columns start at index 1
    expect(tableData[1].text()).toBe("#");
    expect(tableData[2].text()).toContain("Name");
    // Action column headers are rendered empty by OTable for isAction columns
    expect(tableData[3].exists()).toBe(true);
  });

  it("Should display table row data", async () => {
    // Target the real data tbody (not the skeleton tbody).
    const tableData = wrapper
      .find('[data-test="alert-templates-list-table"]')
      .find('[data-test="o2-table-body"]')
      .find("tr")
      .findAll("td");
    // Index 0 is the checkbox cell; actual data cells start at index 1.
    expect(tableData[1].text()).toBe("01");
    // The Name cell now includes a Prebuilt/Custom badge next to the name,
    // so concat'd text() ends with the badge label (e.g. "Template2Custom").
    expect(tableData[2].text()).toContain("Template2");
  });

  it("names the template and uses a destructive confirm", async () => {
    await wrapper
      .find('[data-test="alert-template-list-Template2-delete-template"]')
      .trigger("click");
    await flushPromises();

    const dialog = wrapper
      .findAllComponents({ name: "ConfirmDialog" })
      .find((c: any) => c.props("messageKeypath") === "alert_templates.deleteTemplateMessage");
    expect(dialog.props("messageName")).toBe("Template2");
    expect(dialog.props("okVariant")).toBe("destructive");
  });

  describe("selection follows the visible rows", () => {
    const rows = [
      { name: "every", type: "http", body: "", applies_to: [] },
      { name: "anomaly_only", type: "http", body: "", applies_to: ["anomaly"] },
      { name: "alert_only", type: "http", body: "", applies_to: ["alert"] },
    ];
    const listKey = () => templateKeys.list(store.state.selectedOrganization.identifier);
    // What the server lists; a test can change it to model a delete.
    let serverRows: any[] = rows;
    beforeEach(() => {
      serverRows = rows;
      // A refetch after a delete must return these rows, not the shared fixture.
      global.server.use(
        http.get(
          `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/alerts/templates`,
          () => HttpResponse.json(serverRows),
        ),
      );
    });
    afterEach(async () => {
      // The tab, search, and filter persist across mounts; reset them.
      const vm = wrapper.vm as any;
      vm.activeTab = "all";
      vm.filterQuery = "";
      await flushPromises();
      // Drop these rows, so the next mount fetches the shared fixture.
      global.server.resetHandlers();
      queryClient.removeQueries({ queryKey: listKey() });
    });
    const selectAll = async (vm: any) => {
      // Wait for the refetch, so a late response cannot replace these rows.
      await queryClient.refetchQueries({ queryKey: listKey() });
      await flushPromises();
      expect(vm.templates.map((r: any) => r.name)).toEqual(rows.map((r) => r.name));
      vm.handleSelectedIdsUpdate(rows.map((r) => r.name));
      await flushPromises();
      expect(vm.selectedTemplateIds).toEqual(rows.map((r) => r.name));
    };

    it("drops a selected row that the search hides", async () => {
      const vm = wrapper.vm as any;
      await selectAll(vm);
      vm.filterQuery = "anomaly";
      await flushPromises();
      expect(vm.selectedTemplateIds).toEqual(["anomaly_only"]);
    });

    it("clears the selection when the Prebuilt tab hides every custom row", async () => {
      const vm = wrapper.vm as any;
      await selectAll(vm);
      vm.activeTab = "prebuilt";
      await flushPromises();
      expect(vm.selectedTemplateIds).toEqual([]);
    });

    it("keeps a selection on page 1 and page 2 while paging through the table", async () => {
      const vm = wrapper.vm as any;
      serverRows = Array.from({ length: 25 }, (_, i) => ({
        name: `row_${String(i).padStart(2, "0")}`,
        type: "http",
        body: "",
        applies_to: [],
      }));
      await queryClient.refetchQueries({ queryKey: listKey() });
      await flushPromises();
      // Past OTable's skeleton hold, so the rows render.
      vi.advanceTimersByTime(SKELETON_HOLD_MS);
      await flushPromises();
      expect(vm.templates).toHaveLength(25);
      // Mocked so the URL rewrite does not leak a navigation into later tests.
      const replaceSpy = vi
        .spyOn(router, "replace")
        .mockImplementation((() => Promise.resolve()) as any);
      const body = () =>
        wrapper
          .find('[data-test="alert-templates-list-table"]')
          .find('[data-test="o2-table-body"]');
      try {
        expect(body().text()).toContain("row_00");
        expect(body().text()).not.toContain("row_24");
        vm.handleSelectedIdsUpdate(["row_00", "row_24"]);
        await flushPromises();

        const pager = wrapper.findComponent({ name: "OTablePagination" });
        pager.vm.$emit("next-page");
        vi.advanceTimersByTime(10);
        await flushPromises();
        expect(body().text()).toContain("row_24");
        expect(body().text()).not.toContain("row_00");
        expect(vm.selectedTemplateIds).toEqual(["row_00", "row_24"]);

        pager.vm.$emit("prev-page");
        vi.advanceTimersByTime(10);
        await flushPromises();
        expect(body().text()).toContain("row_00");
        expect(vm.selectedTemplateIds).toEqual(["row_00", "row_24"]);
      } finally {
        replaceSpy.mockRestore();
      }
      // Rendering 25 rows twice takes longer than the default 5 seconds.
    }, 20000);

    it("bulk deletes only the visible selection and keeps a failed row selected for retry", async () => {
      const vm = wrapper.vm as any;
      await selectAll(vm);
      // "e" matches every and alert_only by name, not anomaly_only.
      vm.filterQuery = "e";
      await flushPromises();
      const bulk = vi.spyOn(templateService, "bulkDelete").mockResolvedValue({
        data: { successful: ["every"], unsuccessful: ["alert_only"] },
      } as any);
      // The server no longer lists the deleted row.
      serverRows = rows.filter((r) => r.name !== "every");
      vm.bulkDeleteTemplates();
      await flushPromises();
      expect(bulk).toHaveBeenCalledTimes(1);
      expect(bulk.mock.calls[0][1]).toEqual({ ids: ["every", "alert_only"] });
      // Wait for the refetch the delete started, then check the selection survived it.
      await vi.waitFor(() =>
        expect(queryClient.getQueryState(listKey())?.fetchStatus).toBe("idle"),
      );
      await flushPromises();
      expect(vm.templates.map((r: any) => r.name)).toEqual(["anomaly_only", "alert_only"]);
      expect(vm.selectedTemplateIds).toEqual(["alert_only"]);

      // Retry sends only the row that failed.
      bulk.mockResolvedValue({ data: { successful: ["alert_only"], unsuccessful: [] } } as any);
      vm.bulkDeleteTemplates();
      await flushPromises();
      expect(bulk).toHaveBeenCalledTimes(2);
      expect(bulk.mock.calls[1][1]).toEqual({ ids: ["alert_only"] });
      expect(vm.selectedTemplateIds).toEqual([]);
      bulk.mockRestore();
    });
  });

  it("uses a destructive confirm for bulk delete", () => {
    const dialog = wrapper
      .findAllComponents({ name: "ConfirmDialog" })
      .find((c: any) => c.props("title") === i18n.global.t("alert_templates.deleteTemplatesTitle"));
    expect(dialog.props("okVariant")).toBe("destructive");
  });

  describe("When user clicks on delete alert", () => {
    const template_name = "Template2";
    const deleteAlert = vi.spyOn(templateService, "delete");
    const listTemplates = vi.spyOn(templateService, "list");
    let listCallsBeforeDelete = 0;
    // The page's own list reads; the dependency graph's usage read is a separate request.
    const plainListCalls = () =>
      listTemplates.mock.calls.filter((args: any[]) => !args[0]?.include_usage).length;
    beforeEach(async () => {
      const templatesUrl = `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/alerts/templates`;
      global.server.use(
        http.delete(`${templatesUrl}/${template_name}`, () => {
          return HttpResponse.json({ code: 200 });
        }),
        // The delete's invalidation refetches the list; the shared fixture would put the row back.
        http.get(templatesUrl, () =>
          HttpResponse.json(
            alertsFixture.templates.get.filter((tpl: any) => tpl.name !== template_name),
          ),
        ),
      );
      listCallsBeforeDelete = plainListCalls();

      // Click the delete button — only visible once skeleton is cleared (done in outer beforeEach).
      await wrapper
        .find(`[data-test="alert-template-list-${template_name}-delete-template"]`)
        .trigger("click");
      await flushPromises();

      // Confirm the deletion in the dialog.
      const mainWrapper = new DOMWrapper(document.body);
      await mainWrapper.find('[data-test="o-dialog-primary-btn"]').trigger("click");
      await flushPromises();
    });

    it("Should delete alert from the list", () => {
      expect(deleteAlert).toHaveBeenCalledTimes(1);
    });

    it("drops the deleted row in place, leaving the rest of the list alone", () => {
      // The mutation's invalidation refetches the mounted list in the background; the splice keeps the row gone meanwhile.
      expect(plainListCalls()).toBe(listCallsBeforeDelete + 1);
      const body = wrapper
        .find('[data-test="alert-templates-list-table"]')
        .find('[data-test="o2-table-body"]');
      expect(body.findAll("tr").length).toBe(2);
      expect(body.text()).not.toContain(template_name);
      expect(body.text()).toContain("Template3");
    });
  });
});

// ── pagination restoration ────────────────────────────────────────────────
// This spec mounts the real OTable (not stubbed), so the TanStack pageIndex
// restoration itself (setTimeout(0) + OTable restorePage) isn't exercised
// end-to-end here. These tests cover what IS reachable: seeding currentPage
// from the URL, and that navigating to/from the add/edit/clone/import views
// preserves the `page` query param instead of stripping it.
describe("TemplateList pagination persistence", () => {
  let wrapper: any;

  const mountComponent = () =>
    mount(TemplateList, {
      attachTo: "#app",
      global: {
        provide: { store },
        plugins: [i18n, router],
      },
    });

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  it("seeds currentPage from the URL's page query param", async () => {
    (router as any).currentRoute.value.query = { page: "3" };
    // Mocked so the clamp's own URL rewrite (covered below) never becomes a real navigation that leaks into later tests.
    const replaceSpy = vi
      .spyOn(router, "replace")
      .mockImplementation((() => Promise.resolve()) as any);
    onTestFinished(() => replaceSpy.mockRestore());
    wrapper = mountComponent();

    // Read before the fetch settles: once it does, a page past the end is clamped.
    expect((wrapper.vm as any).currentPage).toBe(3);
  });

  it("falls back to page 1 once the list loads shorter than the URL's page", async () => {
    // Only timers are fake: the list still arrives through MSW, and the clamp's setTimeout(0) runs when advanced.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => vi.useRealTimers());
    (router as any).currentRoute.value.query = { page: "3" };
    const replaceSpy = vi
      .spyOn(router, "replace")
      .mockImplementation((() => Promise.resolve()) as any);
    onTestFinished(() => replaceSpy.mockRestore());
    wrapper = mountComponent();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(10);
    expect((wrapper.vm as any).currentPage).toBe(1);

    expect(replaceSpy).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ page: "1" }) }),
    );
  });

  it("defaults currentPage to 1 when no page query param is present", async () => {
    (router as any).currentRoute.value.query = {};
    wrapper = mountComponent();
    await flushPromises();

    expect((wrapper.vm as any).currentPage).toBe(1);
  });

  it("onPageChange updates currentPage and replaces the URL, preserving other query params", async () => {
    (router as any).currentRoute.value.query = { org_identifier: "test-org" };
    wrapper = mountComponent();
    await flushPromises();
    const replaceSpy = vi.spyOn(router, "replace");

    (wrapper.vm as any).onPageChange(3);

    expect((wrapper.vm as any).currentPage).toBe(3);
    expect(replaceSpy).toHaveBeenCalledWith({
      query: { org_identifier: "test-org", page: "3" },
    });
  });

  it("onPageChange is a no-op on the URL when the page hasn't actually changed", async () => {
    (router as any).currentRoute.value.query = { page: "1" };
    wrapper = mountComponent();
    await flushPromises();
    const replaceSpy = vi.spyOn(router, "replace");

    (wrapper.vm as any).onPageChange(1);

    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it("editTemplate(null) preserves the page query param when opening the add form", async () => {
    (router as any).currentRoute.value.query = {};
    wrapper = mountComponent();
    await flushPromises();
    (router as any).currentRoute.value.query = { page: "3", org_identifier: "test-org" };
    const pushSpy = vi.spyOn(router, "push");

    (wrapper.vm as any).editTemplate(null);

    const pushedQuery = pushSpy.mock.calls[0][0].query;
    expect(pushedQuery.page).toBe("3");
    expect(pushedQuery.action).toBe("add");
  });

  it("editTemplate(row) preserves the page query param when opening the edit form", async () => {
    (router as any).currentRoute.value.query = {};
    wrapper = mountComponent();
    await flushPromises();
    (router as any).currentRoute.value.query = { page: "3", org_identifier: "test-org" };
    const pushSpy = vi.spyOn(router, "push");

    (wrapper.vm as any).editTemplate({ name: "Template2" });

    const pushedQuery = pushSpy.mock.calls[0][0].query;
    expect(pushedQuery.page).toBe("3");
    expect(pushedQuery.action).toBe("update");
    expect(pushedQuery.name).toBe("Template2");
  });

  it("cloneTemplate preserves the page query param", async () => {
    (router as any).currentRoute.value.query = {};
    wrapper = mountComponent();
    await flushPromises();
    (router as any).currentRoute.value.query = { page: "3", org_identifier: "test-org" };
    const pushSpy = vi.spyOn(router, "push");

    (wrapper.vm as any).cloneTemplate({ name: "Template2" });

    const pushedQuery = pushSpy.mock.calls[0][0].query;
    expect(pushedQuery.page).toBe("3");
    expect(pushedQuery.action).toBe("add");
    expect(pushedQuery.clone).toBe("Template2");
  });

  it("cuts a clone name to the 256-character server limit", async () => {
    (router as any).currentRoute.value.query = {};
    wrapper = mountComponent();
    await flushPromises();

    (wrapper.vm as any).cloneTemplate({ name: "é".repeat(250) });

    const name = (wrapper.vm as any).editingTemplate.name as string;
    expect(Array.from(name)).toHaveLength(256);
    expect(name.startsWith("Copy_of_")).toBe(true);
  });

  it("importTemplate preserves the page query param", async () => {
    (router as any).currentRoute.value.query = {};
    wrapper = mountComponent();
    await flushPromises();
    (router as any).currentRoute.value.query = { page: "3", org_identifier: "test-org" };
    const pushSpy = vi.spyOn(router, "push");

    (wrapper.vm as any).importTemplate();

    const pushedQuery = pushSpy.mock.calls[0][0].query;
    expect(pushedQuery.page).toBe("3");
    expect(pushedQuery.action).toBe("import");
  });

  it("toggleTemplateEditor drops action/name but keeps page when closing the editor", async () => {
    (router as any).currentRoute.value.query = {};
    wrapper = mountComponent();
    await flushPromises();
    (wrapper.vm as any).showTemplateEditor = true;
    (router as any).currentRoute.value.query = {
      action: "update",
      name: "Template2",
      page: "3",
      org_identifier: "test-org",
    };
    const pushSpy = vi.spyOn(router, "push");

    (wrapper.vm as any).toggleTemplateEditor();

    const pushedQuery = pushSpy.mock.calls[0][0].query;
    expect(pushedQuery.page).toBe("3");
    expect(pushedQuery.action).toBeUndefined();
    expect(pushedQuery.name).toBeUndefined();
  });

  it("toggleTemplateEditor drops applies_to when closing, so the next new template previews as Alert", async () => {
    (router as any).currentRoute.value.query = {};
    wrapper = mountComponent();
    await flushPromises();
    (wrapper.vm as any).showTemplateEditor = true;
    (router as any).currentRoute.value.query = {
      action: "add",
      applies_to: "anomaly",
      page: "2",
      org_identifier: "test-org",
    };
    const pushSpy = vi.spyOn(router, "push");

    (wrapper.vm as any).toggleTemplateEditor();

    const pushedQuery = pushSpy.mock.calls[0][0].query;
    expect(pushedQuery.applies_to).toBeUndefined();
    expect(pushedQuery.page).toBe("2");
  });

  it("editTemplate(null) keeps applies_to, which the picker's create link passes", async () => {
    (router as any).currentRoute.value.query = { applies_to: "anomaly" };
    wrapper = mountComponent();
    await flushPromises();
    const pushSpy = vi.spyOn(router, "push").mockImplementation((() => Promise.resolve()) as any);

    (wrapper.vm as any).editTemplate(null);

    expect(pushSpy.mock.calls[0][0].query.applies_to).toBe("anomaly");
    pushSpy.mockRestore();
    (router as any).currentRoute.value.query = {};
  });
});

describe("alertTemplates view state restore", () => {
  let viewWrapper: any;
  const mountComponent = () =>
    mount(TemplateList, {
      attachTo: "#app",
      global: { provide: { store }, plugins: [i18n, router] },
    });

  beforeEach(() => resetListViewState());

  afterEach(() => viewWrapper?.unmount());

  it("ignores applies_to in the address and lists every row", async () => {
    const org = store.state.selectedOrganization.identifier;
    global.server.use(
      http.get(`${store.state.API_ENDPOINT}/api/${org}/alerts/templates`, () =>
        HttpResponse.json([
          { name: "alert_only", type: "http", body: "", applies_to: ["alert"] },
          { name: "every", type: "http", body: "", applies_to: [] },
        ]),
      ),
    );
    queryClient.removeQueries({ queryKey: templateKeys.list(org), exact: true });
    (router as any).currentRoute.value.query = { applies_to: "anomaly" };
    try {
      viewWrapper = mountComponent();
      await vi.waitFor(() => expect((viewWrapper.vm as any).templates.length).toBe(2));
      await flushPromises();
      expect((viewWrapper.vm as any).visibleRows.map((r: any) => r.name)).toEqual([
        "alert_only",
        "every",
      ]);
    } finally {
      (router as any).currentRoute.value.query = {};
      global.server.resetHandlers();
      queryClient.removeQueries({ queryKey: templateKeys.list(org), exact: true });
    }
  });

  it("says no template matches the filter, and its clear action resets the filter too", async () => {
    const org = store.state.selectedOrganization.identifier;
    global.server.use(
      http.get(`${store.state.API_ENDPOINT}/api/${org}/alerts/templates`, () =>
        HttpResponse.json([{ name: "alert_only", type: "http", body: "", applies_to: ["alert"] }]),
      ),
    );
    queryClient.removeQueries({ queryKey: templateKeys.list(org), exact: true });
    useListViewState("alertTemplates", { filterQuery: "nomatch" });
    (router as any).currentRoute.value.query = {};
    try {
      viewWrapper = mountComponent();
      await vi.waitFor(() => expect((viewWrapper.vm as any).templates.length).toBe(1));
      await flushPromises();
      const vm = viewWrapper.vm as any;
      expect(vm.visibleRows).toEqual([]);
      await vi.waitFor(() =>
        expect(viewWrapper.findComponent({ name: "OEmptyState" }).exists()).toBe(true),
      );
      const empty = viewWrapper.findComponent({ name: "OEmptyState" });
      expect(empty.props("filtered")).toBe(true);

      empty.vm.$emit("action", "clear-filters");
      await flushPromises();
      expect(vm.filterQuery).toBe("");
      expect(vm.visibleRows.map((r: any) => r.name)).toEqual(["alert_only"]);
    } finally {
      global.server.resetHandlers();
      queryClient.removeQueries({ queryKey: templateKeys.list(org), exact: true });
    }
  });

  it("restores search, tab, page size and sort", () => {
    useListViewState("alertTemplates", {
      filterQuery: "slack",
      tab: "custom",
      pageSize: 50,
      sortBy: "name",
      sortOrder: "desc",
    });
    viewWrapper = mountComponent();
    const vm = viewWrapper.vm as any;
    expect(vm.filterQuery).toBe("slack");
    expect(vm.activeTab).toBe("custom");
    expect(vm.pageSize).toBe(50);
    expect(vm.sortBy).toBe("name");
    expect(vm.sortOrder).toBe("desc");
  });

  it("saves changes to the view state", async () => {
    viewWrapper = mountComponent();
    const vm = viewWrapper.vm as any;
    vm.filterQuery = "abc";
    vm.activeTab = "prebuilt";
    vm.pageSize = 100;
    await flushPromises();
    const saved: any = useListViewState("alertTemplates", {});
    expect(saved.filterQuery).toBe("abc");
    expect(saved.tab).toBe("prebuilt");
    expect(saved.pageSize).toBe(100);
  });
});

describe("TemplateList drafts", () => {
  let wrapper: VueWrapper;
  const scope = (entityId: string | null): EditorDraftScope => ({
    kind: "alert_template",
    org: "default",
    entityId,
    userEmail: "example@gmail.com",
  });

  beforeEach(async () => {
    localStorage.clear();
    writeEditorDraft(scope(null), { data: {} });
    writeEditorDraft(scope("Template2"), { data: {} });
    router.currentRoute.value.query = {};
    resetListViewState();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    wrapper = mount(TemplateList, {
      attachTo: "#app",
      global: { provide: { store }, plugins: [i18n, router] },
    });
    await flushPromises();
    vi.advanceTimersByTime(SKELETON_HOLD_MS);
    await flushPromises();
  });

  afterEach(() => {
    wrapper.unmount();
    vi.useRealTimers();
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("marks the Add button and the drafted row only", () => {
    const add = wrapper.get('[data-test="template-list-add-btn"]');
    expect(add.find('[data-test="template-list-add-draft-dot"]').exists()).toBe(true);
    expect(add.attributes("aria-label")).toContain("unsaved draft");
    expect(wrapper.find('[data-test="alert-template-list-Template2-draft-dot"]').exists()).toBe(
      true,
    );
    expect(wrapper.find('[data-test="alert-template-list-Template3-draft-dot"]').exists()).toBe(
      false,
    );
  });

  it("marks the clone action of a template whose clone has a kept draft", async () => {
    writeEditorDraft({ ...scope(null), variant: "clone:Template2" }, { data: {} });
    await flushPromises();

    const clone = wrapper.get('[data-test="alert-template-list-Template2-clone-template"]');
    expect(clone.find('[data-test="alert-template-list-Template2-clone-draft-dot"]').exists()).toBe(
      true,
    );
    expect(clone.attributes("aria-label")).toMatch(/^Clone · unsaved draft · .*\d/);
    // Sighted users read the same dated name in the button's own tooltip, not a bare native title.
    expect(clone.attributes("title")).toBeUndefined();
    const tip = clone.findComponent(OTooltip);
    expect(tip.props("content")).toBe(clone.attributes("aria-label"));
    expect(
      wrapper.find('[data-test="alert-template-list-Template3-clone-draft-dot"]').exists(),
    ).toBe(false);
    const plain = wrapper.get('[data-test="alert-template-list-Template3-clone-template"]');
    expect(plain.findComponent(OTooltip).props("content")).toBe("Clone");
  });

  it("marks the phone row menu and its Clone item for a kept clone draft", async () => {
    writeEditorDraft({ ...scope(null), variant: "clone:Template2" }, { data: {} });
    await flushPromises();

    const triggers = wrapper.findAll('[data-test="alert-template-list-row-more-actions"]');
    const trigger = triggers.find((t: DOMWrapper<Element>) =>
      t.find('[data-test="alert-template-list-Template2-more-actions-draft-dot"]').exists(),
    );
    expect(trigger?.attributes("aria-label")).toMatch(/^More actions · unsaved draft · .*\d/);
    expect(trigger?.attributes("title")).toBeUndefined();
    expect(wrapper.findAll('[data-test$="-more-actions-draft-dot"]').length).toBe(1);

    await trigger!.trigger("keydown", { key: "Enter" });
    await flushPromises();
    const item = document.body.querySelector(
      '[data-test="alert-template-list-Template2-clone-template-menu"]',
    );
    const menuDot = item?.querySelector(
      '[data-test="alert-template-list-Template2-clone-template-menu-draft-dot"]',
    );
    expect(menuDot?.getAttribute("aria-label")).toMatch(/^Unsaved draft · .*\d/);
  });

  it("drops a deleted template's draft", async () => {
    const templatesUrl = `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/alerts/templates`;
    global.server.use(
      http.delete(`${templatesUrl}/Template2`, () => HttpResponse.json({ code: 200 })),
      http.get(templatesUrl, () =>
        HttpResponse.json(
          alertsFixture.templates.get.filter((tpl: { name: string }) => tpl.name !== "Template2"),
        ),
      ),
    );
    await wrapper
      .find('[data-test="alert-template-list-Template2-delete-template"]')
      .trigger("click");
    await flushPromises();
    await new DOMWrapper(document.body).find('[data-test="o-dialog-primary-btn"]').trigger("click");
    await flushPromises();

    expect(readEditorDraft(scope("Template2"))).toBeNull();
    expect(readEditorDraft(scope(null))).not.toBeNull();
  });
});

describe("TemplateList refetch while the editor is open", () => {
  let wrapper: VueWrapper | null = null;
  let routeName: RouteLocationNormalizedLoaded["name"];
  const route = () => router.currentRoute.value;
  const vm = () => wrapper!.vm as unknown as TemplateListVm;

  const mountAt = async (query: Record<string, string>) => {
    route().query = query;
    wrapper = mount(TemplateList, {
      attachTo: "#app",
      global: { provide: { store }, plugins: [i18n, router] },
    });
    await vi.waitFor(() => expect(vm().showTemplateEditor).toBe(true), { timeout: 3000 });
    // AddTemplate is an async component, so it can land after the list says the editor is open.
    await vi.waitFor(
      () => expect(wrapper!.findComponent({ name: "AddTemplate" }).exists()).toBe(true),
      { timeout: 3000 },
    );
    await flushPromises();
  };

  const refetch = async () => {
    const { queryClient } = await import("@/composables/query/queryClient");
    const before = vm().lastUpdatedAt;
    await queryClient.refetchQueries();
    await vi.waitFor(() => expect(vm().lastUpdatedAt).not.toBe(before), { timeout: 3000 });
    await flushPromises();
  };

  beforeEach(() => {
    localStorage.clear();
    resetListViewState();
    // Pinned: a real navigation through the app router lands at an unpredictable moment and rewrites the query.
    vi.spyOn(router, "push").mockImplementation((() => Promise.resolve()) as never);
    vi.spyOn(router, "replace").mockImplementation((() => Promise.resolve()) as never);
    // AddTemplate runs drafts only on its own route.
    routeName = route().name;
    route().name = "alertTemplates";
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.restoreAllMocks();
    route().name = routeName;
  });

  it("keeps the edit open on the same template", async () => {
    await mountAt({ action: "update", name: "Template2" });
    expect(vm().editingTemplate?.name).toBe("Template2");

    await refetch();

    expect(vm().showTemplateEditor).toBe(true);
    expect(vm().editingTemplate?.name).toBe("Template2");
    expect(wrapper!.findComponent({ name: "AddTemplate" }).exists()).toBe(true);
  });

  it("keeps a new template open", async () => {
    await mountAt({ action: "add" });

    await refetch();

    expect(vm().showTemplateEditor).toBe(true);
    expect(vm().editingTemplate).toBeNull();
  });

  it("opens a clone on its own draft slot, never offering the new-template draft", async () => {
    writeEditorDraft(
      { kind: "alert_template", org: "default", entityId: null, userEmail: "example@gmail.com" },
      { data: {} },
    );
    route().query = {};
    wrapper = mount(TemplateList, {
      attachTo: "#app",
      global: { provide: { store }, plugins: [i18n, router] },
    });
    await vi.waitFor(() => expect(vm().templates.length).toBeGreaterThan(0), {
      timeout: 3000,
    });
    const source = vm().templates[0].name;
    vm().cloneTemplate(vm().templates[0]);
    await vi.waitFor(
      () => expect(wrapper!.findComponent({ name: "AddTemplate" }).exists()).toBe(true),
      { timeout: 3000 },
    );
    await flushPromises();

    expect(wrapper!.findComponent({ name: "AddTemplate" }).props("cloneSource")).toBe(source);
    expect(document.body.querySelector('[data-test="editor-draft-restore-dialog"]')).toBeNull();
  });

  it("reopens a clone from its URL on reload and offers the clone's own draft", async () => {
    writeEditorDraft(
      {
        kind: "alert_template",
        org: "default",
        entityId: null,
        userEmail: "example@gmail.com",
        variant: "clone:Template2",
      },
      { data: {} },
    );
    await mountAt({ action: "add", clone: "Template2" });

    expect(vm().cloningTemplate).toBe(true);
    expect(vm().editingTemplate?.name).toBe("Copy_of_Template2");
    expect(wrapper!.findComponent({ name: "AddTemplate" }).props("cloneSource")).toBe("Template2");
    await vi.waitFor(() =>
      expect(
        document.body.querySelector('[data-test="editor-draft-restore-dialog"]'),
      ).not.toBeNull(),
    );

    await refetch();
    expect(vm().showTemplateEditor).toBe(true);
    expect(vm().cloningSource).toBe("Template2");
  });

  it("keeps a clone open with its copied content", async () => {
    route().query = {};
    wrapper = mount(TemplateList, {
      attachTo: "#app",
      global: { provide: { store }, plugins: [i18n, router] },
    });
    await vi.waitFor(() => expect(vm().templates.length).toBeGreaterThan(0), {
      timeout: 3000,
    });
    vm().cloneTemplate(vm().templates[0]);
    route().query = {
      action: "add",
      clone: vm().templates[0].name,
    };
    await flushPromises();

    await refetch();

    expect(vm().showTemplateEditor).toBe(true);
    expect(vm().cloningTemplate).toBe(true);
    expect(vm().editingTemplate?.name).toMatch(/^Copy_of_/);
  });
});
