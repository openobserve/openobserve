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

import { queryClient } from "@/composables/query/queryClient";
import { functionKeys } from "@/services/jstransform.querykeys";
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import {
  clearForbiddenReads,
  isForbiddenRead,
  rememberForbiddenRead,
} from "@/utils/forbiddenReads";
import { resetListViewState, useListViewState } from "@/composables/useListViewState";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";
import FunctionList from "./FunctionList.vue";
import analytics from "@/services/product_analytics";
import i18n from "@/locales";
import { createRouter, createWebHistory } from "vue-router";
import { createStore } from "vuex";
import {
  readEditorDraft,
  writeEditorDraft,
  type EditorDraftScope,
} from "@/utils/drafts/editorDraftStore";

const {
  mockJsTransformList,
  mockJsTransformDelete,
  mockBulkDelete,
  mockGetAssociatedPipelines,
  mockToastFn,
  mockDownloadFile,
} = vi.hoisted(() => ({
  mockJsTransformList: vi.fn(),
  mockJsTransformDelete: vi.fn(),
  mockBulkDelete: vi.fn(),
  mockGetAssociatedPipelines: vi.fn(),
  mockToastFn: vi.fn(() => () => {}),
  mockDownloadFile: vi.fn(() => true),
}));

// Export writes the file straight from the list, so the download is what these
// tests read instead of a dialog's state.
vi.mock("@/utils/dom", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, downloadFile: (...args: any[]) => mockDownloadFile(...args) };
});

// Only `toast` is spied on; everything else in the module stays real, since the
// components under this tree reach for the rest of it.
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, toast: (...args: any[]) => mockToastFn(...args) };
});

// A plain module mock. The query declarations live in `jstransform.queries.ts`
// and reach the transport through a normal import, so this replacement is what
// their queryFn calls — no overlay helper, and nothing left pointing at the real
// endpoint.
vi.mock("@/services/jstransform", () => ({
  default: {
    list: mockJsTransformList,
    delete: mockJsTransformDelete,
    bulkDelete: mockBulkDelete,
    getAssociatedPipelines: mockGetAssociatedPipelines,
  },
}));

vi.mock("@/services/product_analytics", () => ({
  default: {
    track: vi.fn(),
  },
}));

vi.mock("@/stores", () => ({
  default: { state: { selectedOrganization: { identifier: "test-org" } } },
}));

vi.mock("@/utils/zincutils", () => ({
  getImageURL: vi.fn((url: string) => url),
  verifyOrganizationStatus: vi.fn(),
}));

vi.mock("@/services/reodotdev_analytics", () => ({
  useReo: () => ({
    track: vi.fn(),
  }),
}));

vi.mock("@/composables/useLogs/searchState", () => ({
  default: () => ({
    searchObj: {
      data: {
        transforms: [],
      },
    },
  }),
}));

describe("FunctionList", () => {
  let store: any;
  let router: any;

  const mockFunctionData = {
    data: {
      list: [
        { name: "func1", function: "identity()", params: "", transType: 0 },
        { name: "func2", function: "drop()", params: "", transType: 0 },
        { name: "js_func", function: "return event;", params: "", transType: 1 },
      ],
    },
  };

  const ODialogStub = {
    name: "ODialog",
    props: ["open", "persistent", "size", "title"],
    emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
    template:
      '<div data-test-stub="o-dialog" :data-open="open" :data-title="title" :data-size="size" :data-persistent="persistent">' +
      '<span data-test-stub="o-dialog-title">{{ title }}</span>' +
      '<slot name="header"></slot>' +
      "<slot></slot>" +
      '<slot name="footer"></slot>' +
      '<button data-test-stub="o-dialog-update-open" @click="$emit(\'update:open\', false)">close</button>' +
      "</div>",
  };

  const globalStubs = {
    AddFunction: true,
    NoData: true,
    ConfirmDialog: true,
    ODialog: ODialogStub,
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    resetListViewState();

    mockJsTransformList.mockResolvedValue(mockFunctionData);
    mockJsTransformDelete.mockResolvedValue({
      data: { code: 200, message: "Deleted successfully" },
    });
    mockBulkDelete.mockResolvedValue({ data: { successful: ["func1"], unsuccessful: [] } });
    mockGetAssociatedPipelines.mockResolvedValue({ data: { list: [] } });

    store = createStore({
      state: {
        selectedOrganization: { identifier: "test-org" },
        userInfo: { email: "test@example.com" },
        theme: "light",
      },
    });

    router = createRouter({
      history: createWebHistory(),
      routes: [
        {
          path: "/functions",
          name: "functionList",
          component: { template: "<div>FunctionList</div>" },
        },
        {
          path: "/pipelines/editor",
          name: "pipelineEditor",
          component: { template: "<div>Pipeline</div>" },
        },
      ],
    });

    await router.push("/functions");
    await router.isReady();
  });

  // The list otherwise gives no clue whether a function is JS or VRL, so the
  // language gets its own Type column rendered as a badge.
  describe("Type column (JS vs VRL badge)", () => {
    const mountList = () =>
      mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

    it("badges each function with its language and keeps the name intact", async () => {
      const wrapper = mountList();
      await flushPromises();
      // OTable holds its skeleton for MIN_SKELETON_MS (50ms) after loading
      // clears, so the row cells — and the badges in them — do not exist until
      // that hold releases. A real wait is the only way past a real timer.
      await new Promise((r) => setTimeout(r, 80));
      await nextTick();

      // fixture: func1 + func2 are VRL (transType 0), js_func is JS (transType 1)
      const js = wrapper.findAll('[data-test="function-list-type-badge-js"]');
      const vrl = wrapper.findAll('[data-test="function-list-type-badge-vrl"]');
      expect(js).toHaveLength(1);
      expect(vrl.length).toBeGreaterThanOrEqual(2);

      expect(js[0].text()).toBe("JavaScript");
      expect(vrl[0].text()).toBe("VRL");

      // the badge is its own column — the name cell is untouched
      expect(wrapper.find('[data-test="function-list-name-cell-js_func"]').text()).toBe("js_func");
    });
  });

  describe("create and import access", () => {
    const mountList = async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });
      await flushPromises();
      return wrapper;
    };
    const add = (wrapper: any) => wrapper.find('[data-test="function-list-add-function-btn"]');
    const importBtn = (wrapper: any) =>
      wrapper.find('[data-test="function-list-import-function-btn"]');

    it("keeps New and Import enabled when the list loads", async () => {
      const wrapper = await mountList();

      expect(add(wrapper).attributes("aria-disabled")).toBeUndefined();
      expect(importBtn(wrapper).attributes("aria-disabled")).toBeUndefined();
    });

    it("disables New and Import with the reason when the role cannot read the list", async () => {
      mockJsTransformList.mockRejectedValue({ response: { status: 403 } });
      const wrapper = await mountList();

      expect(add(wrapper).attributes("aria-disabled")).toBe("true");
      expect(importBtn(wrapper).attributes("aria-disabled")).toBe("true");
      expect(add(wrapper).text()).toContain("You can't create functions");
    });

    it("forgets this org's remembered refusals when Refresh is pressed", async () => {
      onTestFinished(() => clearForbiddenReads());
      rememberForbiddenRead("test-org/functions");
      rememberForbiddenRead("other-org/functions");
      const wrapper = await mountList();

      await wrapper.find('[data-test="functions-list-refresh-btn"]').trigger("click");
      await flushPromises();

      expect(isForbiddenRead("test-org/functions")).toBe(false);
      expect(isForbiddenRead("other-org/functions")).toBe(true);
    });

    it("keeps them enabled after a failure that is not a role refusal", async () => {
      mockJsTransformList.mockRejectedValue({ response: { status: 500 } });
      const wrapper = await mountList();

      expect(add(wrapper).attributes("aria-disabled")).toBeUndefined();
    });

    it.each([
      ["n", false, 1],
      ["n", true, 0],
      ["i", false, 1],
      ["i", true, 0],
    ])("key %s with the list refused=%s acts %i times", async (key, refused, acted) => {
      mockJsTransformList.mockImplementation(() =>
        refused ? Promise.reject({ response: { status: 403 } }) : Promise.resolve(mockFunctionData),
      );
      const wrapper = await mountList();
      const vm = wrapper.vm as any;
      vm.showAddJSTransformDialog = false;
      router.push = vi.fn();

      window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      await flushPromises();

      const opened = key === "n" ? vm.showAddJSTransformDialog : router.push.mock.calls.length > 0;
      expect(opened).toBe(acted === 1);
      wrapper.unmount();
    });

    it("does not open the create form from a palette intent once a refresh is refused", async () => {
      const wrapper = await mountList();
      const vm = wrapper.vm as any;
      mockJsTransformList.mockRejectedValue({ response: { status: 403 } });
      await vm.refreshJSTransforms();
      await flushPromises();
      expect(vm.forbidden).toBe(true);

      await router.push({
        name: "functionList",
        query: { action: "add", palette_intent: "denied", org_identifier: "test-org" },
      });
      await flushPromises();

      expect(vm.showAddJSTransformDialog).toBe(false);
      wrapper.unmount();
    });
  });

  describe("Component Rendering", () => {
    it("should render the component", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      expect(wrapper.exists()).toBe(true);
      await flushPromises();
    });

    it("should render the add function button", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      expect(wrapper.find('[data-test="function-list-add-function-btn"]').exists()).toBe(true);
    });

    it("should render the search input", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      expect(wrapper.find('[data-test="functions-list-search-input"]').exists()).toBe(true);
    });

    it("should show list view by default (not add form)", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      const vm = wrapper.vm as any;
      expect(vm.showAddJSTransformDialog).toBe(false);
    });
  });

  describe("Data Loading", () => {
    it("should call jsTransformService.list on mount", async () => {
      mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      expect(mockJsTransformList).toHaveBeenCalledWith(1, 100000, "name", false, "", "test-org");
    });

    it("should populate jsTransforms after load", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      expect(vm.jsTransforms).toHaveLength(3);
    });

    it("should handle load error for non-403 status", async () => {
      mockJsTransformList.mockRejectedValue({ response: { status: 500 } });

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      expect(wrapper.exists()).toBe(true);
    });

    it("should not show error notification for 403 status", async () => {
      mockJsTransformList.mockRejectedValue({ response: { status: 403 } });

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      expect(wrapper.exists()).toBe(true);
    });
  });

  describe("Add/Update Function (showAddUpdateFn)", () => {
    it("should show AddFunction form when add button is clicked", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      expect(vm.showAddJSTransformDialog).toBe(false);

      const addBtn = wrapper.find('[data-test="function-list-add-function-btn"]');
      await addBtn.trigger("click");

      expect(vm.showAddJSTransformDialog).toBe(true);
    });

    it("should set isUpdated to false when adding new function", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.showAddUpdateFn({ row: undefined });
      expect(vm.isUpdated).toBe(false);
    });

    it("should set isUpdated to true when updating existing function", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.showAddUpdateFn({ row: { name: "func1", function: "identity()", transType: "0" } });
      expect(vm.isUpdated).toBe(true);
    });

    it("should set formData when updating function", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      const funcData = { name: "func1", function: "identity()", transType: "0" };
      vm.showAddUpdateFn({ row: funcData });

      expect(vm.formData).toEqual(funcData);
    });
  });

  describe("Delete Function (deleteFn)", () => {
    it("should show delete confirmation dialog", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.showDeleteDialogFn({ row: { name: "func1" } });

      expect(vm.confirmDelete).toBe(true);
      expect(vm.selectedDelete.name).toBe("func1");
    });

    it("names the function in the delete dialog with a destructive button", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });
      await flushPromises();

      (wrapper.vm as any).showDeleteDialogFn({ row: { name: "func1" } });
      await flushPromises();

      const dialog = wrapper
        .findAllComponents({ name: "ConfirmDialog" })
        .find((c) => c.props("messageKeypath") === "function.deleteTransformConfirmMessage");
      expect(dialog?.props()).toMatchObject({ messageName: "func1", okVariant: "destructive" });
    });

    it("should call delete API with correct parameters", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      vi.clearAllMocks();
      mockJsTransformList.mockResolvedValue(mockFunctionData);
      mockJsTransformDelete.mockResolvedValue({ data: { code: 200, message: "Deleted" } });

      const vm = wrapper.vm as any;
      vm.selectedDelete = { name: "func1", ingest: false };
      vm.deleteFn();

      await flushPromises();
      expect(mockJsTransformDelete).toHaveBeenCalledWith("test-org", "func1");
      expect(analytics.track).toHaveBeenCalledWith("Button Click", {
        button: "Delete Function",
        user_org: "test-org",
        function_name: "func1",
        is_ingest_func: false,
        page: "Functions",
      });
    });

    it("should refresh list after successful delete", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      vi.clearAllMocks();
      mockJsTransformDelete.mockResolvedValue({ data: { code: 200, message: "Deleted" } });
      mockJsTransformList.mockResolvedValue(mockFunctionData);

      const vm = wrapper.vm as any;
      vm.selectedDelete = { name: "func1", ingest: false };
      vm.deleteFn();

      await flushPromises();
      expect(mockJsTransformList).toHaveBeenCalled();
    });

    it("should handle 409 conflict (pipeline association) error", async () => {
      mockJsTransformDelete.mockRejectedValue({
        response: {
          status: 409,
          data: {
            code: 409,
            message: "Function is used in ['pipeline1', 'pipeline2']",
          },
        },
      });

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.selectedDelete = { name: "func1", ingest: false };
      vm.deleteFn();

      await flushPromises();
      expect(wrapper.exists()).toBe(true);
    });

    it("should handle delete error for non-403 status", async () => {
      mockJsTransformDelete.mockRejectedValue({
        response: { status: 500, data: { message: "Server error" } },
      });

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.selectedDelete = { name: "func1", ingest: false };
      vm.deleteFn();

      await flushPromises();
      expect(wrapper.exists()).toBe(true);
    });
  });

  describe("Associated Pipelines (getAssociatedPipelines)", () => {
    it("should fetch and show associated pipelines dialog", async () => {
      const pipelines = {
        data: {
          list: [
            { id: "p1", name: "Pipeline 1" },
            { id: "p2", name: "Pipeline 2" },
          ],
        },
      };
      mockGetAssociatedPipelines.mockResolvedValue(pipelines);

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.getAssociatedPipelines({ row: { name: "func1" } });
      await flushPromises();

      expect(mockGetAssociatedPipelines).toHaveBeenCalledWith("test-org", "func1");
      expect(vm.confirmForceDelete).toBe(true);
      expect(vm.pipelineList).toHaveLength(2);
    });

    it("should set selectedDelete when getting associated pipelines", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.getAssociatedPipelines({ row: { name: "func1" } });
      await flushPromises();

      expect(vm.selectedDelete.name).toBe("func1");
    });

    it("should compute transformedPipelineList correctly", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.pipelineList = [
        { id: "p1", name: "Pipeline 1" },
        { id: "p2", name: "Pipeline 2" },
      ];

      expect(vm.transformedPipelineList).toEqual([
        { label: "Pipeline 1", value: "p1" },
        { label: "Pipeline 2", value: "p2" },
      ]);
    });

    it("should close force delete dialog when closeDialog is called", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.confirmForceDelete = true;
      vm.closeDialog();

      expect(vm.confirmForceDelete).toBe(false);
    });
  });

  describe("Bulk Delete (bulkDeleteFunctions)", () => {
    it("should open bulk delete dialog", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.openBulkDeleteDialog();
      expect(vm.confirmBulkDelete).toBe(true);
      const dialog = wrapper
        .findAllComponents({ name: "ConfirmDialog" })
        .find(
          (c: any) => c.props("title") === i18n.global.t("function.deleteFunctionsDialogTitle"),
        );
      expect(dialog!.props("okVariant")).toBe("destructive");
    });

    it("should call bulkDelete API with selected function names", async () => {
      mockBulkDelete.mockResolvedValue({
        data: { successful: ["func1", "func2"], unsuccessful: [] },
      });

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      vi.clearAllMocks();
      mockJsTransformList.mockResolvedValue(mockFunctionData);

      const vm = wrapper.vm as any;
      vm.selectedFunctions = [{ name: "func1" }, { name: "func2" }];

      await vm.bulkDeleteFunctions();
      await flushPromises();

      expect(mockBulkDelete).toHaveBeenCalledWith("test-org", { ids: ["func1", "func2"] });
    });

    it("should clear selectedFunctions after successful bulk delete", async () => {
      mockBulkDelete.mockResolvedValue({
        data: { successful: ["func1"], unsuccessful: [] },
      });

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      vi.clearAllMocks();
      mockJsTransformList.mockResolvedValue(mockFunctionData);

      const vm = wrapper.vm as any;
      vm.selectedFunctions = [{ name: "func1" }];

      await vm.bulkDeleteFunctions();
      await flushPromises();

      expect(vm.selectedFunctions).toHaveLength(0);
    });

    it("should handle partial bulk delete failure", async () => {
      mockBulkDelete.mockResolvedValue({
        data: { successful: ["func1"], unsuccessful: ["func2"] },
      });

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.selectedFunctions = [{ name: "func1" }, { name: "func2" }];

      await vm.bulkDeleteFunctions();
      await flushPromises();

      expect(wrapper.exists()).toBe(true);
    });

    it("should handle all-failed bulk delete", async () => {
      mockBulkDelete.mockResolvedValue({
        data: { successful: [], unsuccessful: ["func1", "func2"] },
      });

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.selectedFunctions = [{ name: "func1" }, { name: "func2" }];

      await vm.bulkDeleteFunctions();
      await flushPromises();

      expect(wrapper.exists()).toBe(true);
    });

    it("should handle bulk delete with no response data (fallback message)", async () => {
      mockBulkDelete.mockResolvedValue({});

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      vi.clearAllMocks();
      mockJsTransformList.mockResolvedValue(mockFunctionData);

      const vm = wrapper.vm as any;
      vm.selectedFunctions = [{ name: "func1" }];

      await vm.bulkDeleteFunctions();
      await flushPromises();

      expect(wrapper.exists()).toBe(true);
    });

    it("should notify when no functions are selected", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.selectedFunctions = [];

      await vm.bulkDeleteFunctions();
      await flushPromises();

      expect(mockBulkDelete).not.toHaveBeenCalled();
    });

    it("should handle bulk delete API error", async () => {
      mockBulkDelete.mockRejectedValue({
        response: { status: 500, data: { message: "Server error" } },
        message: "Server error",
      });

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.selectedFunctions = [{ name: "func1" }];

      await vm.bulkDeleteFunctions();
      await flushPromises();

      expect(wrapper.exists()).toBe(true);
    });

    it("should reset confirmBulkDelete after bulk delete completes", async () => {
      mockBulkDelete.mockResolvedValue({
        data: { successful: ["func1"], unsuccessful: [] },
      });

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      vi.clearAllMocks();
      mockJsTransformList.mockResolvedValue(mockFunctionData);

      const vm = wrapper.vm as any;
      vm.selectedFunctions = [{ name: "func1" }];
      vm.confirmBulkDelete = true;

      await vm.bulkDeleteFunctions();
      await flushPromises();

      expect(vm.confirmBulkDelete).toBe(false);
    });
  });

  describe("Navigation (hideForm / refreshList)", () => {
    it("should hide form when hideForm is called", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.showAddJSTransformDialog = true;
      vm.hideForm();

      await flushPromises();
      expect(vm.showAddJSTransformDialog).toBe(false);
    });

    it("should hide form when refreshList is called", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.showAddJSTransformDialog = true;
      vm.refreshList();

      await flushPromises();
      expect(vm.showAddJSTransformDialog).toBe(false);
    });

    // `refreshList` used to re-call the list endpoint itself. It no longer does:
    // the write invalidates the scope and the mounted query reloads. This is the
    // assertion that replaces it — and unlike the old one it fails if a key stops
    // matching the scope the writes declare.
    it("should reload the list when the functions scope is invalidated", async () => {
      mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      vi.clearAllMocks();
      mockJsTransformList.mockResolvedValue(mockFunctionData);

      await queryClient.invalidateQueries({ queryKey: functionKeys.all("test-org") });
      await flushPromises();

      expect(mockJsTransformList).toHaveBeenCalled();
    });
  });

  describe("Filter and Search", () => {
    it("should filterData by function name", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      const rows = [
        { name: "FUNC_ONE", function: "identity()" },
        { name: "func_two", function: "drop()" },
        { name: "transform_fn", function: "custom()" },
      ];

      const result = vm.filterData(rows, "func");
      expect(result).toHaveLength(2);
    });

    it("should return empty array when filterData finds no match", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      expect(
        vm.filterData([{ name: "func1", function: "identity()" }], "xyz_no_match"),
      ).toHaveLength(0);
    });

    it("should compute visibleRows returning all rows when no filter", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.filterQuery = "";
      expect(vm.visibleRows).toHaveLength(3);
    });

    it("should compute visibleRows with filter applied", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.filterQuery = "func1";
      expect(vm.visibleRows).toHaveLength(1);
      expect(vm.visibleRows[0].name).toBe("func1");
    });

    it("should compute hasVisibleRows as true when rows exist", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.filterQuery = "";
      expect(vm.hasVisibleRows).toBe(true);
    });

    it("should compute hasVisibleRows as false when no rows match filter", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();

      const vm = wrapper.vm as any;
      vm.filterQuery = "zzz_no_match_xyz";
      expect(vm.hasVisibleRows).toBe(false);
    });
  });

  describe("Associated Pipelines ODialog (migrated)", () => {
    it("should render ODialog stub for associated pipelines", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      expect(wrapper.find('[data-test-stub="o-dialog"]').exists()).toBe(true);
    });

    it("should bind selectedDelete.name into ODialog title prop", async () => {
      mockGetAssociatedPipelines.mockResolvedValue({
        data: { list: [{ id: "p1", name: "Pipeline 1" }] },
      });

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      const vm = wrapper.vm as any;
      vm.getAssociatedPipelines({ row: { name: "func1" } });
      await flushPromises();

      const dialog = wrapper.find('[data-test-stub="o-dialog"]');
      expect(dialog.attributes("data-title")).toBe("Pipelines Associated with func1");
    });

    it("should set ODialog size=md and persistent attributes", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      const dialog = wrapper.find('[data-test-stub="o-dialog"]');
      expect(dialog.attributes("data-size")).toBe("md");
      // boolean attribute with `true` renders as the empty string in DOM
      expect(dialog.attributes("data-persistent")).toBe("");
    });

    it("should reflect confirmForceDelete=true on ODialog data-open", async () => {
      mockGetAssociatedPipelines.mockResolvedValue({
        data: { list: [{ id: "p1", name: "Pipeline 1" }] },
      });

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      const vm = wrapper.vm as any;
      vm.getAssociatedPipelines({ row: { name: "func1" } });
      await flushPromises();

      const dialog = wrapper.find('[data-test-stub="o-dialog"]');
      expect(dialog.attributes("data-open")).toBe("true");
    });

    it("should close ODialog when it emits update:open=false", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      const vm = wrapper.vm as any;
      vm.confirmForceDelete = true;
      await flushPromises();

      await wrapper.find('[data-test-stub="o-dialog-update-open"]').trigger("click");

      expect(vm.confirmForceDelete).toBe(false);
    });

    it("should render 'No pipelines' fallback when transformedPipelineList is empty", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      const vm = wrapper.vm as any;
      vm.pipelineList = [];
      vm.confirmForceDelete = true;
      await flushPromises();

      const dialog = wrapper.find('[data-test-stub="o-dialog"]');
      expect(dialog.text()).toContain("No pipelines associated with this function");
    });

    it("should render pipeline items inside ODialog when list is non-empty", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      const vm = wrapper.vm as any;
      vm.pipelineList = [
        { id: "p1", name: "Pipeline 1" },
        { id: "p2", name: "Pipeline 2" },
      ];
      vm.confirmForceDelete = true;
      await flushPromises();

      const dialog = wrapper.find('[data-test-stub="o-dialog"]');
      expect(dialog.text()).toContain("1. Pipeline 1");
      expect(dialog.text()).toContain("2. Pipeline 2");
    });
  });

  describe("Page persistence across editor round trip (OTable pagination-reset fix)", () => {
    // 45 rows / pageSize 20 gives 3 pages, so page 3 is a real target to restore.
    const manyFunctionsData = {
      data: {
        list: Array.from({ length: 45 }, (_, i) => ({
          name: `func${i + 1}`,
          function: "identity()",
          params: "",
          transType: 0,
        })),
      },
    };

    const mountList = () =>
      mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("starts loading=true before the initial fetch resolves", () => {
      mockJsTransformList.mockResolvedValue(manyFunctionsData);
      const wrapper = mountList();
      expect((wrapper.vm as any).loading).toBe(true);
    });

    it("defaults currentPage to 1", async () => {
      mockJsTransformList.mockResolvedValue(manyFunctionsData);
      const wrapper = mountList();
      await flushPromises();
      expect((wrapper.vm as any).currentPage).toBe(1);
    });

    it("onPageChange updates currentPage", async () => {
      mockJsTransformList.mockResolvedValue(manyFunctionsData);
      const wrapper = mountList();
      await flushPromises();
      const vm = wrapper.vm as any;
      vm.onPageChange(3);
      expect(vm.currentPage).toBe(3);
    });

    it("restorePageIndex reasserts the page via a macrotask (setTimeout(0))", async () => {
      mockJsTransformList.mockResolvedValue(manyFunctionsData);
      const wrapper = mountList();
      await flushPromises();
      vi.useFakeTimers();
      const vm = wrapper.vm as any;
      vm.currentPage = 3;
      const restorePage = vi.fn();
      vm.oTableRef = { restorePage };

      vm.restorePageIndex();
      expect(restorePage).not.toHaveBeenCalled();

      // Pending only: the refresh button's age interval would make runAllTimers loop forever.
      vi.runOnlyPendingTimers();
      expect(restorePage).toHaveBeenCalledWith(3);
    });

    it("keeps the page after Cancel unmounts and remounts OTable via the AddFunction v-if swap", async () => {
      mockJsTransformList.mockResolvedValue(manyFunctionsData);
      const wrapper = mountList();
      await flushPromises();
      const vm = wrapper.vm as any;

      vm.onPageChange(3);
      await flushPromises();
      expect(vm.oTableRef.table.getState().pagination.pageIndex).toBe(2);

      vm.showAddJSTransformDialog = true;
      await flushPromises();
      expect(vm.oTableRef).toBeNull();

      vm.hideForm();
      await flushPromises();

      expect(vm.oTableRef.table.getState().pagination.pageIndex).toBe(2);
    });

    it("keeps the page after Save triggers an async refetch that races TanStack's own reset", async () => {
      mockJsTransformList.mockResolvedValue(manyFunctionsData);
      const wrapper = mountList();
      await flushPromises();
      const vm = wrapper.vm as any;

      vm.onPageChange(3);
      await flushPromises();
      expect(vm.oTableRef.table.getState().pagination.pageIndex).toBe(2);

      vm.showAddJSTransformDialog = true;
      await flushPromises();

      mockJsTransformList.mockResolvedValue(manyFunctionsData);
      vm.refreshList();
      await flushPromises();
      // flush the setTimeout(0) macrotask that restorePageIndex scheduled
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(vm.oTableRef.table.getState().pagination.pageIndex).toBe(2);
    });
  });

  describe("Route Query Action Handling", () => {
    it("consumes repeated Command K create intents on the same mounted page", async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });
      await flushPromises();
      await router.push({
        name: "functionList",
        query: { action: "add", palette_intent: "one", org_identifier: "test-org" },
      });
      await flushPromises();
      const vm = wrapper.vm as InstanceType<typeof FunctionList>;
      expect(vm.showAddJSTransformDialog).toBe(true);
      expect(router.currentRoute.value.query.palette_intent).toBeUndefined();
      vm.hideForm();
      await flushPromises();
      await router.push({
        name: "functionList",
        query: { action: "add", palette_intent: "two", org_identifier: "test-org" },
      });
      await flushPromises();
      expect(vm.showAddJSTransformDialog).toBe(true);
      expect(router.currentRoute.value.query.palette_intent).toBeUndefined();
      wrapper.unmount();
    });

    it("should trigger getJSTransforms when route has action=add query param", async () => {
      router.push({
        name: "functionList",
        query: { action: "add", org_identifier: "test-org" },
      });
      await flushPromises();

      mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      expect(mockJsTransformList).toHaveBeenCalled();
    });

    it("should show update form when route has action=update with matching function name", async () => {
      router.push({
        name: "functionList",
        query: { action: "update", name: "func1", org_identifier: "test-org" },
      });
      await flushPromises();

      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

      await flushPromises();
      const vm = wrapper.vm as any;
      expect(vm.isUpdated).toBe(true);
    });
  });

  // The list query already carries every field the file needs, so export reads
  // from it rather than fetching each definition again.
  describe("Export", () => {
    const mountList = async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });
      await flushPromises();
      return wrapper;
    };

    // The file itself is the product, so these read the download rather than a
    // dialog's state: there is no dialog, and a preview modal for a one-format
    // export would only stand between the user and the file.
    const downloadedPayload = () => JSON.parse(mockDownloadFile.mock.calls.at(-1)![1] as string);
    const downloadedName = () => mockDownloadFile.mock.calls.at(-1)![0] as string;

    it("writes the row's definition straight to a file named after it", async () => {
      const wrapper = await mountList();
      const vm = wrapper.vm as any;

      await vm.exportFunction({ name: "js_func" });
      await flushPromises();

      expect(downloadedName()).toBe("js_func.json");
      // A single function is written as an object, not a one-element array —
      // that is what a hand-written one-function file looks like, and the import
      // screen takes either.
      //
      // `streams` is deliberately absent: the deprecated stream association
      // names streams that mean nothing in the org this file is imported into.
      // `numArgs` is absent too: the server derives it from `params`, so
      // carrying it would put a field in the file that import reads from nowhere.
      expect(downloadedPayload()).toEqual({
        name: "js_func",
        function: "return event;",
        params: "",
        transType: 1,
      });
      expect(mockToastFn).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    });

    it("exports every selected row into one dated file", async () => {
      const wrapper = await mountList();
      const vm = wrapper.vm as any;

      vm.selectedFunctionIds = ["func1", "js_func"];
      await nextTick();
      await vm.exportSelectedFunctions();
      await flushPromises();

      expect(downloadedPayload().map((fn: any) => fn.name)).toEqual(["func1", "js_func"]);
      expect(downloadedName()).toMatch(/^functions-\d{4}-\d{2}-\d{2}\.json$/);
      // Keeping the ticks after the file is written would leave the next press
      // exporting rows the user believes they are done with.
      expect(vm.selectedFunctionIds).toEqual([]);
    });

    // The row is on screen, so a miss means the cache has moved on rather than
    // that the function is gone. One re-read before giving up.
    it("re-reads the list once when a row is missing from the cache", async () => {
      const wrapper = await mountList();
      const vm = wrapper.vm as any;
      const callsBefore = mockJsTransformList.mock.calls.length;

      mockJsTransformList.mockResolvedValueOnce({
        data: { list: [...mockFunctionData.data.list, { name: "late_fn", function: ".a = 1" }] },
      });
      await vm.exportFunction({ name: "late_fn" });
      await flushPromises();

      expect(mockJsTransformList.mock.calls.length).toBe(callsBefore + 1);
      expect(downloadedPayload()).toMatchObject({ name: "late_fn" });
    });

    // The selection outlives the rows: selectedFunctions is filtered against the
    // loaded list, so a function deleted elsewhere used to fall out of the file
    // with nothing said. Export asks for the ids the user actually ticked.
    it("names the rows it could not find instead of quietly shortening the file", async () => {
      const wrapper = await mountList();
      const vm = wrapper.vm as any;

      vm.selectedFunctionIds = ["func1", "gone_fn"];
      await nextTick();
      await vm.exportSelectedFunctions();
      await flushPromises();

      // One survivor, so the file is the object form rather than a
      // one-element array.
      expect(downloadedPayload()).toMatchObject({ name: "func1" });
      expect(mockToastFn).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "info",
          message: expect.stringContaining("gone_fn"),
        }),
      );
    });

    it("shows the bulk button busy while the list is being re-read", async () => {
      const wrapper = await mountList();
      const vm = wrapper.vm as any;

      expect(vm.exportLoading).toBe(false);
      vm.selectedFunctionIds = ["func1"];
      await nextTick();
      const done = vm.exportSelectedFunctions();
      expect(vm.exportLoading).toBe(true);
      await done;
      await flushPromises();
      expect(vm.exportLoading).toBe(false);
    });

    it("reports a row the re-read cannot find instead of writing an empty file", async () => {
      const wrapper = await mountList();
      const vm = wrapper.vm as any;

      await vm.exportFunction({ name: "gone_fn" });
      await flushPromises();

      expect(mockDownloadFile).not.toHaveBeenCalled();
      expect(mockToastFn).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });

    // A refused download is not an export. Saying it succeeded would leave the
    // user looking for a file the browser never wrote.
    it("reports an error when the browser refuses the download", async () => {
      const wrapper = await mountList();
      const vm = wrapper.vm as any;
      mockDownloadFile.mockReturnValueOnce(false);

      await vm.exportFunction({ name: "func1" });
      await flushPromises();

      expect(mockToastFn).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
      expect(mockToastFn).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    });
  });

  describe("View state restore", () => {
    const mountList = () =>
      mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });

    it("restores search, page, size and sort", () => {
      useListViewState("functions", {
        filterQuery: "func",
        pageSize: 50,
        currentPage: 2,
        sortBy: "name",
        sortOrder: "desc",
      });
      const wrapper = mountList();
      expect(wrapper.vm.filterQuery).toBe("func");
      expect(wrapper.vm.pageSize).toBe(50);
      expect(wrapper.vm.currentPage).toBe(2);
      expect(wrapper.vm.sortBy).toBe("name");
      expect(wrapper.vm.sortOrder).toBe("desc");
      wrapper.unmount();
    });

    it("saves changes to the view state", async () => {
      const wrapper = mountList();
      wrapper.vm.filterQuery = "js";
      wrapper.vm.sortOrder = "desc";
      await nextTick();
      const saved: any = useListViewState("functions", {});
      expect(saved.filterQuery).toBe("js");
      expect(saved.sortOrder).toBe("desc");
      wrapper.unmount();
    });
  });

  describe("Editor drafts", () => {
    interface DraftListVm {
      selectedDelete: { name: string; ingest: boolean };
      selectedFunctions: { name: string }[];
      deleteFn: () => void;
      bulkDeleteFunctions: () => Promise<void>;
    }
    const draftScope = (
      entityId: string | null,
      userEmail = "test@example.com",
    ): EditorDraftScope => ({
      kind: "function",
      org: "test-org",
      entityId,
      userEmail,
    });
    const seed = (scope: EditorDraftScope) => writeEditorDraft(scope, { data: {} });

    const mountRows = async () => {
      const wrapper = mount(FunctionList, {
        global: { plugins: [i18n, store, router], stubs: globalStubs },
      });
      // OTable holds its skeleton for MIN_SKELETON_MS before rows render.
      await vi.waitFor(() =>
        expect(wrapper.find('[data-test="function-list-name-cell-func1"]').exists()).toBe(true),
      );
      return wrapper;
    };

    beforeEach(() => localStorage.clear());

    it("dots the rows and the New function button that have drafts", async () => {
      seed(draftScope("func1"));
      seed(draftScope(null));
      seed(draftScope("func2", "other@example.com"));
      const wrapper = await mountRows();

      const dot = wrapper.get('[data-test="function-list-func1-draft-dot"]');
      expect(dot.attributes("aria-label")).toMatch(/^Unsaved draft · /);
      expect(wrapper.find('[data-test="function-list-func2-draft-dot"]').exists()).toBe(false);

      const addButton = wrapper.get('[data-test="function-list-add-function-btn"]');
      expect(addButton.attributes("aria-label")).toBe("New function · unsaved draft");
      expect(addButton.find('[data-test="function-list-add-function-draft-dot"]').exists()).toBe(
        true,
      );
    });

    it("updates the dots when a draft is written or removed", async () => {
      const wrapper = await mountRows();
      expect(wrapper.find('[data-test="function-list-func2-draft-dot"]').exists()).toBe(false);
      expect(
        wrapper.get('[data-test="function-list-add-function-btn"]').attributes("aria-label"),
      ).toBeUndefined();

      seed(draftScope("func2"));
      await nextTick();
      expect(wrapper.find('[data-test="function-list-func2-draft-dot"]').exists()).toBe(true);
    });

    it("drops every user's draft of a deleted function", async () => {
      seed(draftScope("func1"));
      seed(draftScope("func1", "other@example.com"));
      seed(draftScope("func2"));
      const wrapper = await mountRows();
      const vm = wrapper.vm as unknown as DraftListVm;
      vm.selectedDelete = { name: "func1", ingest: false };
      vm.deleteFn();
      await flushPromises();

      expect(readEditorDraft(draftScope("func1"))).toBeNull();
      expect(readEditorDraft(draftScope("func1", "other@example.com"))).toBeNull();
      expect(readEditorDraft(draftScope("func2"))).not.toBeNull();
    });

    it("keeps the draft when the delete fails", async () => {
      mockJsTransformDelete.mockResolvedValue({ data: { code: 500, message: "nope" } });
      seed(draftScope("func1"));
      const wrapper = await mountRows();
      const vm = wrapper.vm as unknown as DraftListVm;
      vm.selectedDelete = { name: "func1", ingest: false };
      vm.deleteFn();
      await flushPromises();

      expect(readEditorDraft(draftScope("func1"))).not.toBeNull();
    });

    it("drops drafts only of the functions a bulk delete removed", async () => {
      mockBulkDelete.mockResolvedValue({
        data: { successful: ["func1"], unsuccessful: ["func2"] },
      });
      seed(draftScope("func1"));
      seed(draftScope("func2"));
      const wrapper = await mountRows();
      const vm = wrapper.vm as unknown as DraftListVm;
      vm.selectedFunctions = [{ name: "func1" }, { name: "func2" }];
      await vm.bulkDeleteFunctions();
      await flushPromises();

      expect(readEditorDraft(draftScope("func1"))).toBeNull();
      expect(readEditorDraft(draftScope("func2"))).not.toBeNull();
    });
  });
});
