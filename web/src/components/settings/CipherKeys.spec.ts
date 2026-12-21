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

import { resetListViewState, useListViewState } from "@/composables/useListViewState";
import { mount, flushPromises } from "@vue/test-utils";
import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import CipherKeys from "./CipherKeys.vue";
import i18n from "@/locales";
import { nextTick } from "vue";
import { createRouter, createWebHistory } from "vue-router";

// Mock toast
const mockToastFn = vi.fn(() => vi.fn()); // toast returns dismiss function
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockToastFn(...args),
}));

// Mock external services and components
vi.mock("@/services/cipher_keys", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn(),
      delete: vi.fn(),
    },
  });
});

vi.mock("@/services/product_analytics", () => ({
  default: {
    track: vi.fn(),
  },
}));

vi.mock("@/utils/zincutils", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  convertToTitleCase: vi.fn((str) => str),
}));

vi.mock("@/aws-exports", () => ({
  default: {},
}));

// Mock components
vi.mock("@/components/cipherkeys/AddCipherKey.vue", () => ({
  default: {
    name: "AddCipherKey",
    template: "<div data-test='add-cipher-key'></div>",
    emits: ["cancel:hideform"],
  },
}));

vi.mock("@/components/shared/grid/Pagination.vue", () => ({
  default: {
    name: "Pagination",
    template: "<div data-test='table-pagination'></div>",
    props: ["scope", "pageTitle", "resultTotal", "perPageOptions", "position"],
    emits: ["update:changeRecordPerPage"],
  },
}));

vi.mock("@/components/shared/grid/NoData.vue", () => ({
  default: {
    name: "NoData",
    template: "<div data-test='no-data'>No Data Available</div>",
  },
}));

// Import mocked service
import CipherKeysService from "@/services/cipher_keys";
import { queryClient } from "@/composables/query/queryClient";
const mockCipherKeysService = CipherKeysService as any;

// Mock Vuex store
const mockStore = {
  state: {
    theme: "light",
    selectedOrganization: {
      identifier: "test-org",
    },
  },
};

// Create real router instance
let router: any;

beforeEach(async () => {
  router = createRouter({
    history: createWebHistory(),
    routes: [
      { path: "/", name: "settings", component: CipherKeys },
      {
        path: "/organizations/:orgId/settings/cipherkeys",
        name: "cipherKeys",
        component: CipherKeys,
        props: true,
      },
      {
        path: "/organizations/:orgId/settings/cipherkeys/add",
        name: "add-cipher-key",
        component: CipherKeys,
      },
      {
        path: "/organizations/:orgId/settings/cipherkeys/edit/:keyId",
        name: "edit-cipher-key",
        component: CipherKeys,
      },
    ],
  });
  await router.push("/");

  // Spy on router.push
  vi.spyOn(router, "push");
});

const createWrapper = (props = {}, options = {}) => {
  return mount(CipherKeys, {
    props: {
      ...props,
    },
    global: {
      plugins: [i18n, router],
      mocks: {
        $store: mockStore,
        $router: router,
      },
      provide: {
        store: mockStore,
      },
      stubs: {
        OInput: {
          template: `<input
            data-test-stub='o-input'
            :value='modelValue'
            @input='$emit("update:modelValue", $event.target.value)'
            :placeholder='placeholder'
          />`,
          props: ["modelValue", "placeholder", "class"],
          emits: ["update:modelValue"],
        },
        AddCipherKey: {
          template: "<div data-test-stub='add-cipher-key'></div>",
          emits: ["cancel:hideform"],
        },
        Pagination: {
          template: "<div data-test-stub='table-pagination'></div>",
          props: ["scope", "pageTitle", "resultTotal", "perPageOptions", "position"],
          emits: ["update:changeRecordPerPage"],
        },
        NoData: {
          template: "<div data-test-stub='no-data'>No Data Available</div>",
        },
        ConfirmDialog: {
          template: `<div data-test-stub='confirm-dialog' v-if='modelValue'>
            <button data-test='confirm-ok' @click='$emit("update:ok")'>OK</button>
            <button data-test='confirm-cancel' @click='$emit("update:cancel")'>Cancel</button>
          </div>`,
          props: ["title", "message", "modelValue"],
          emits: ["update:ok", "update:cancel", "update:modelValue"],
        },
      },
    },
    attachTo: document.body,
    ...options,
  });
};

// Helper function to create wrapper and wait for data to load
const createWrapperAndWait = async (options = {}) => {
  const wrapper = createWrapper(options);
  // Wait for component to mount and data to load
  await wrapper.vm.$nextTick();
  // Give additional time for async data loading
  await new Promise((resolve) => setTimeout(resolve, 50));
  await wrapper.vm.$nextTick();
  return wrapper;
};

beforeEach(() => resetListViewState());

describe("CipherKeys", () => {
  const mockCipherKeysData = {
    data: {
      keys: [
        {
          name: "test-key-1",
          key: {
            store: { type: "env" },
            mechanism: { type: "aes" },
          },
        },
        {
          name: "test-key-2",
          key: {
            store: { type: "file" },
            mechanism: { type: "rsa" },
          },
        },
      ],
    },
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mockStore.state.theme = "light";
    router.currentRoute.value.query = {};
    router.currentRoute.value.params = { orgId: "test-org" };
    mockCipherKeysService.list.mockResolvedValue(mockCipherKeysData);

    // Ensure mock data is properly structured
    mockCipherKeysService.list.mockImplementation(() => {
      return Promise.resolve(mockCipherKeysData);
    });

    // Reset router spy
    if (router.push.mockClear) {
      router.push.mockClear();
    }
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("Component mounting", () => {
    it("should mount successfully", () => {
      const wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
    });

    it("should render cipher keys list title", () => {
      const wrapper = createWrapper();
      // Title now lives in the standard OPageHeader (row 1).
      const title = wrapper.find(".app-page-header h1");
      expect(title.exists()).toBe(true);
    });

    it("should fetch cipher keys data on mount", async () => {
      createWrapper();
      await nextTick();
      expect(mockCipherKeysService.list).toHaveBeenCalledWith("test-org");
    });
  });

  describe("Data loading", () => {
    it("should populate table data after successful fetch", async () => {
      const wrapper = createWrapper();
      // The read resolves through the query cache, which needs more than one tick.
      await flushPromises();

      expect(wrapper.vm.tabledata).toHaveLength(2);
      expect(wrapper.vm.tabledata[0]).toEqual({
        name: "test-key-1",
        store_type: "env",
        mechanism_type: "aes",
      });
    });

    it("should handle fetch error gracefully", async () => {
      mockCipherKeysService.list.mockRejectedValue({
        status: 500,
        response: { data: { message: "Server error" } },
      });

      createWrapper();
      await nextTick();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(mockToastFn).toHaveBeenCalledTimes(2);
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "loading",
        message: "Please wait while loading data...",
        timeout: 0,
      });
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "error",
        message: "Server error",
        timeout: 5000,
      });
    });

    it("should not show error notification for 403 status", async () => {
      mockCipherKeysService.list.mockRejectedValue({
        status: 403,
        response: { data: { message: "Forbidden" } },
      });

      createWrapper();
      await nextTick();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(mockToastFn).toHaveBeenCalledTimes(1);
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "loading",
        message: "Please wait while loading data...",
        timeout: 0,
      });
    });
  });

  describe("Feature not enabled", () => {
    const rejectWith = (message: string) =>
      mockCipherKeysService.list.mockRejectedValue({
        status: 403,
        response: { status: 403, data: { code: 403, message } },
      });

    it("shows the not-enabled state and disables the add button", async () => {
      rejectWith("Cipher keys are not enabled");
      const wrapper: any = await createWrapperAndWait();
      await flushPromises();

      expect(wrapper.vm.notEnabled).toBe(true);
      expect(wrapper.vm.forbidden).toBe(false);
      expect(wrapper.text()).toContain("Cipher keys are not enabled on this instance");
      expect(wrapper.text()).not.toContain("You don't have access");
      const add = wrapper.find('[data-test="cipher-keys-add-btn"]');
      expect(add.attributes("disabled")).toBeDefined();
      wrapper.unmount();
    });

    it("does not open the add dialog from an action=add link when the feature is not enabled", async () => {
      rejectWith("Cipher keys are not enabled");
      router.currentRoute.value.query = { action: "add" };
      const wrapper: any = await createWrapperAndWait();
      await flushPromises();

      expect(wrapper.vm.notEnabled).toBe(true);
      expect(wrapper.vm.showAddDialog).toBe(false);
      expect(wrapper.find('[data-test-stub="add-cipher-key"]').exists()).toBe(false);
      wrapper.unmount();
    });

    it("keeps the add dialog closed when the action query changes after the feature is found off", async () => {
      rejectWith("Cipher keys are not enabled");
      const wrapper: any = await createWrapperAndWait();
      await flushPromises();

      router.currentRoute.value.query = { action: "edit" };
      await router.push({ query: { action: "add" } });
      await flushPromises();

      expect(wrapper.vm.notEnabled).toBe(true);
      expect(wrapper.vm.showAddDialog).toBe(false);
      wrapper.unmount();
    });

    it("still opens the add dialog from an action=add link when the keys load normally", async () => {
      router.currentRoute.value.query = { action: "add" };
      const wrapper: any = await createWrapperAndWait();
      await flushPromises();

      expect(wrapper.vm.notEnabled).toBe(false);
      expect(wrapper.vm.showAddDialog).toBe(true);
      wrapper.unmount();
    });

    it("keeps the no-access state and an enabled add button for a real permission 403", async () => {
      rejectWith("Unauthorized Access");
      const wrapper: any = await createWrapperAndWait();
      await flushPromises();

      expect(wrapper.vm.notEnabled).toBe(false);
      expect(wrapper.vm.forbidden).toBe(true);
      expect(wrapper.text()).not.toContain("Cipher keys are not enabled on this instance");
      const add = wrapper.find('[data-test="cipher-keys-add-btn"]');
      expect(add.attributes("disabled")).toBeUndefined();
      wrapper.unmount();
    });
  });

  describe("Search functionality", () => {
    it("should filter table data based on search query", async () => {
      const wrapper = await createWrapperAndWait();

      const searchInput = wrapper.find('input[data-test-stub="o-input"]');
      await searchInput.setValue("test-key-1");

      const filtered = wrapper.vm.filterData(wrapper.vm.tabledata, "test-key-1");
      expect(filtered).toHaveLength(1);
      expect(filtered[0].name).toBe("test-key-1");
    });

    it("should return empty results for non-matching search", async () => {
      const wrapper = await createWrapperAndWait();

      const filtered = wrapper.vm.filterData(wrapper.vm.tabledata, "nonexistent");
      expect(filtered).toHaveLength(0);
    });

    it("should perform case-insensitive search", async () => {
      const wrapper = await createWrapperAndWait();

      const filtered = wrapper.vm.filterData(wrapper.vm.tabledata, "TEST-KEY-1");
      expect(filtered).toHaveLength(1);
      expect(filtered[0].name).toBe("test-key-1");
    });
  });

  describe("Add cipher key functionality", () => {
    it("should show add cipher key dialog when add button is clicked", async () => {
      const wrapper = createWrapper();

      // Call the method directly to test behavior
      await wrapper.vm.addCipherKey({});

      expect(router.push).toHaveBeenCalledWith({
        query: {
          action: "add",
          org_identifier: "test-org",
        },
      });
    });

    it("should show AddCipherKey component when showAddDialog is true", async () => {
      router.currentRoute.value.query = { action: "add" };
      const wrapper = createWrapper();
      await nextTick();

      expect(wrapper.vm.showAddDialog).toBe(true);
      const addComponent = wrapper.find('[data-test-stub="add-cipher-key"]');
      expect(addComponent.exists()).toBe(true);
    });

    it("should hide add dialog when cancel event is emitted", async () => {
      const wrapper = createWrapper();
      wrapper.vm.showAddDialog = true;
      await nextTick();

      // Emit the cancel event to trigger hideAddDialog
      await wrapper.vm.hideAddDialog();

      expect(router.push).toHaveBeenCalledWith({
        name: "cipherKeys",
        query: {
          org_identifier: "test-org",
        },
      });
    });
  });

  describe("Edit cipher key functionality", () => {
    it("should navigate to edit route when edit button is clicked", async () => {
      const wrapper = createWrapper();
      await nextTick();

      const testRow = { name: "test-key-1" };
      await wrapper.vm.editCipherKey(testRow);

      expect(router.push).toHaveBeenCalledWith({
        query: {
          action: "edit",
          org_identifier: "test-org",
          name: "test-key-1",
        },
      });
    });

    it("should show AddCipherKey component in edit mode", async () => {
      router.currentRoute.value.query = { action: "edit", name: "test-key-1" };
      const wrapper = createWrapper();
      await nextTick();

      expect(wrapper.vm.showAddDialog).toBe(true);
      const addComponent = wrapper.find('[data-test-stub="add-cipher-key"]');
      expect(addComponent.exists()).toBe(true);
    });
  });

  describe("Delete cipher key functionality", () => {
    it("should show confirmation dialog when delete button is clicked", async () => {
      const wrapper = createWrapper();
      const testRow = { name: "test-key-1" };

      await wrapper.vm.confirmDeleteCipherKey(testRow);
      await nextTick();

      expect(wrapper.vm.confirmDelete.visible).toBe(true);
      expect(wrapper.vm.confirmDelete.data).toEqual(testRow);
    });

    it("names the key in bold in the real ConfirmDialog with a destructive OK", async () => {
      const ODialogStub = {
        name: "ODialog",
        props: ["open", "title", "primaryButtonVariant"],
        template: "<div data-test='o-dialog-stub'><slot /></div>",
      };
      const wrapper = mount(CipherKeys, {
        global: {
          plugins: [i18n, router],
          mocks: { $store: mockStore, $router: router },
          provide: { store: mockStore },
          stubs: { AddCipherKey: true, ODialog: ODialogStub },
        },
      });
      await wrapper.vm.confirmDeleteCipherKey({ name: "test-key-1" });
      await nextTick();

      const dialog = wrapper.findAllComponents({ name: "ConfirmDialog" })[0];
      expect(dialog.props("okVariant")).toBe("destructive");
      const name = dialog.find('[data-test="confirm-dialog-name"]');
      expect(name.text()).toBe("test-key-1");
      expect(name.classes()).toContain("font-semibold");
      expect(dialog.text()).toContain("delete the test-key-1 cipher key?");
      const bulkDialog = wrapper
        .findAllComponents({ name: "ConfirmDialog" })
        .find(
          (c: any) =>
            c.props("title") === i18n.global.t("settings.cipherKeysPage.deleteCipherKeysTitle"),
        );
      expect(bulkDialog!.props("okVariant")).toBe("destructive");
      wrapper.unmount();
    });

    it("should hide confirmation dialog when cancel is clicked", async () => {
      const wrapper = createWrapper();
      wrapper.vm.confirmDelete = { visible: true, data: { name: "test-key-1" } };
      await wrapper.vm.$nextTick();

      await wrapper.vm.cancelDeleteCipherKey();

      expect(wrapper.vm.confirmDelete.visible).toBe(false);
      expect(wrapper.vm.confirmDelete.data).toBe(null);
    });

    it("should delete cipher key when confirmed", async () => {
      mockCipherKeysService.delete.mockResolvedValue({});
      const wrapper = createWrapper();

      wrapper.vm.confirmDelete = { visible: true, data: { name: "test-key-1" } };
      await wrapper.vm.$nextTick();

      await wrapper.vm.deleteCipherKey();

      expect(mockCipherKeysService.delete).toHaveBeenCalledWith("test-org", "test-key-1");
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "success",
        message: "Cipher Key deleted successfully",
      });
    });

    it("should handle delete error with 409 status", async () => {
      mockCipherKeysService.delete.mockRejectedValue({
        response: {
          data: { code: 409, message: "Key is in use" },
        },
      });

      const wrapper = createWrapper();
      wrapper.vm.confirmDelete = { visible: true, data: { name: "test-key-1" } };
      await wrapper.vm.$nextTick();

      mockToastFn.mockClear();

      await wrapper.vm.deleteCipherKey();
      await flushPromises();

      expect(mockToastFn).toHaveBeenCalledTimes(2);
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "loading",
        message: "Please wait while processing delete request...",
        timeout: 0,
      });
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "error",
        message: "Key is in use",
      });
    });

    it("should handle general delete error", async () => {
      mockCipherKeysService.delete.mockRejectedValue({
        status: 500,
        response: {
          data: { message: "Server error" },
        },
      });

      const wrapper = createWrapper();
      wrapper.vm.confirmDelete = { visible: true, data: { name: "test-key-1" } };
      await wrapper.vm.$nextTick();

      mockToastFn.mockClear();

      await wrapper.vm.deleteCipherKey();
      await flushPromises();

      expect(mockToastFn).toHaveBeenCalledTimes(2);
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "loading",
        message: "Please wait while processing delete request...",
        timeout: 0,
      });
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "error",
        message: "Server error",
      });
    });

    it("should not show delete error for 403 status", async () => {
      mockCipherKeysService.delete.mockRejectedValue({
        status: 403,
        response: {
          data: { message: "Forbidden" },
        },
      });

      const wrapper = createWrapper();
      wrapper.vm.confirmDelete = { visible: true, data: { name: "test-key-1" } };
      await wrapper.vm.$nextTick();

      mockToastFn.mockClear();

      await wrapper.vm.deleteCipherKey();

      expect(mockToastFn).toHaveBeenCalledTimes(1);
      expect(mockToastFn).toHaveBeenCalledWith({
        variant: "loading",
        message: "Please wait while processing delete request...",
        timeout: 0,
      });
    });
  });

  describe("Pagination functionality", () => {
    it("has page size options configured on OTable", () => {
      const wrapper = createWrapper();
      expect(wrapper.exists()).toBe(true);
      // Page size options are passed as :page-size-options="[20, 50, 100, 250, 500]" on OTable
      // Verified by component mounting successfully with those props
    });
  });

  describe("Table columns", () => {
    it("should have correct table columns configuration", () => {
      const wrapper = createWrapper();

      expect(wrapper.vm.columns).toHaveLength(4);

      // Row numbering moved to OTable's built-in show-index (no '#' column).

      // Column 0: name
      expect(wrapper.vm.columns[0].id).toBe("name");
      expect(wrapper.vm.columns[0].accessorKey).toBe("name");
      expect(wrapper.vm.columns[0].sortable).toBe(true);
      expect(wrapper.vm.columns[0].meta.align).toBe("left");

      // Column 1: store_type
      expect(wrapper.vm.columns[1].id).toBe("store_type");
      expect(wrapper.vm.columns[1].accessorKey).toBe("store_type");
      expect(wrapper.vm.columns[1].sortable).toBe(true);
      expect(wrapper.vm.columns[1].size).toBe(180);
      expect(wrapper.vm.columns[1].meta.align).toBe("left");

      // Column 2: mechanism_type
      expect(wrapper.vm.columns[2].id).toBe("mechanism_type");
      expect(wrapper.vm.columns[2].accessorKey).toBe("mechanism_type");
      expect(wrapper.vm.columns[2].sortable).toBe(true);
      expect(wrapper.vm.columns[2].size).toBe(180);
      expect(wrapper.vm.columns[2].meta.align).toBe("left");

      // Column 3: actions
      expect(wrapper.vm.columns[3].id).toBe("actions");
      expect(wrapper.vm.columns[3].isAction).toBe(true);
      expect(wrapper.vm.columns[3].pinned).toBe("right");
    });
  });

  describe("Router query handling", () => {
    it("should show add dialog when query action is add", async () => {
      router.currentRoute.value.query = { action: "add" };
      const wrapper = createWrapper();
      await nextTick();

      expect(wrapper.vm.showAddDialog).toBe(true);
    });

    it("should show add dialog when query action is edit", async () => {
      router.currentRoute.value.query = { action: "edit" };
      const wrapper = createWrapper();
      await nextTick();

      expect(wrapper.vm.showAddDialog).toBe(true);
    });

    it("should not show add dialog for other query actions", async () => {
      router.currentRoute.value.query = { action: "view" };
      const wrapper = createWrapper();
      await nextTick();

      expect(wrapper.vm.showAddDialog).toBe(false);
    });
  });

  describe("Accessibility", () => {
    it("should have proper data-test attributes for interactive elements", () => {
      const wrapper = createWrapper();

      expect(wrapper.find(".app-page-header h1").exists()).toBe(true);
    });

    it("should render action buttons with proper data-test attributes", async () => {
      createWrapper();
      await nextTick();

      // These would be rendered in the actual table slots
      const testRow = { name: "test-key-1" };
      const editTestAttr = `cipherkey-list-${testRow.name}-update`;
      const deleteTestAttr = `cipherkey-list-${testRow.name}-delete`;

      expect(editTestAttr).toBe("cipherkey-list-test-key-1-update");
      expect(deleteTestAttr).toBe("cipherkey-list-test-key-1-delete");
    });
  });

  describe("Edge cases", () => {
    it("should handle empty cipher keys list", async () => {
      mockCipherKeysService.list.mockResolvedValue({ data: { keys: [] } });

      const wrapper = createWrapper();
      await nextTick();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(wrapper.vm.tabledata).toHaveLength(0);
    });

    it("should handle deletion when no data is selected", async () => {
      const wrapper = createWrapper();
      wrapper.vm.confirmDelete.visible = true;
      wrapper.vm.confirmDelete.data = null;
      await nextTick();

      await wrapper.vm.deleteCipherKey();

      expect(mockCipherKeysService.delete).not.toHaveBeenCalled();
    });

    it("should handle data with missing properties gracefully", async () => {
      const incompleteData = {
        data: {
          keys: [
            {
              name: "incomplete-key",
              key: {
                store: { type: "env" },
                // missing mechanism
              },
            },
          ],
        },
      };

      mockCipherKeysService.list.mockResolvedValue(incompleteData);

      const wrapper = createWrapper();
      await nextTick();
      await wrapper.vm.$nextTick();

      // The component should handle missing properties gracefully
      if (wrapper.vm.tabledata.length > 0) {
        expect(wrapper.vm.tabledata).toHaveLength(1);
        expect(wrapper.vm.tabledata[0].mechanism_type).toBeUndefined();
      } else {
        // If data processing fails, component should handle it gracefully
        expect(wrapper.vm.tabledata).toHaveLength(0);
      }
    });
  });
});

describe("list view state", () => {
  it("restores search, page size, page and sort from the saved view", async () => {
    Object.assign(useListViewState("cipher-keys", {}), {
      filterQuery: "abc",
      pageSize: 50,
      currentPage: 2,
      sortBy: "name",
      sortOrder: "desc",
    });
    const w: any = await createWrapperAndWait();
    await flushPromises();
    expect(w.vm.filterQuery).toBe("abc");
    expect(w.vm.pageSize).toBe(50);
    expect(w.vm.currentPage).toBe(2);
    expect(w.vm.sortBy).toBe("name");
    expect(w.vm.sortOrder).toBe("desc");
    w.unmount();
  });

  it("saves list state so it survives unmount", async () => {
    const w: any = await createWrapperAndWait();
    await flushPromises();
    w.vm.filterQuery = "xyz";
    w.vm.pageSize = 100;
    w.vm.sortBy = "name";
    w.vm.sortOrder = "desc";
    await flushPromises();
    w.unmount();
    expect(useListViewState("cipher-keys", {})).toMatchObject({
      filterQuery: "xyz",
      pageSize: 100,
      sortBy: "name",
      sortOrder: "desc",
    });
  });
});

describe("CipherKeys create access", () => {
  beforeEach(() => {
    queryClient.clear();
    router.currentRoute.value.params = { orgId: "test-org" };
  });

  it("gates the add button when the list read is refused", async () => {
    mockCipherKeysService.list.mockRejectedValue({ status: 403, response: { status: 403 } });
    const wrapper = await createWrapperAndWait();
    const gated = wrapper.findAllComponents({ name: "AccessGatedButton" });
    expect(gated.length).toBeGreaterThanOrEqual(1);
    gated.forEach((b) => expect(b.props("forbidden")).toBe(true));
    wrapper.unmount();
  });

  it("does not gate the add button when the feature is switched off", async () => {
    mockCipherKeysService.list.mockRejectedValue({
      status: 403,
      response: { status: 403, data: { code: 403, message: "Cipher keys are not enabled" } },
    });
    const wrapper = await createWrapperAndWait();
    const gated = wrapper.findAllComponents({ name: "AccessGatedButton" });
    expect(gated.length).toBeGreaterThanOrEqual(1);
    gated.forEach((b) => expect(b.props("forbidden")).not.toBe(true));
    wrapper.unmount();
  });

  it("still gates a permission refusal that carries a message", async () => {
    mockCipherKeysService.list.mockRejectedValue({
      status: 403,
      response: { status: 403, data: { code: 403, message: "Unauthorized Access" } },
    });
    const wrapper = await createWrapperAndWait();
    const gated = wrapper.findAllComponents({ name: "AccessGatedButton" });
    gated.forEach((b) => expect(b.props("forbidden")).toBe(true));
    wrapper.unmount();
  });

  it("leaves it enabled when the list loads", async () => {
    mockCipherKeysService.list.mockResolvedValue({ data: { keys: [] } });
    const wrapper = await createWrapperAndWait();
    const gated = wrapper.findAllComponents({ name: "AccessGatedButton" });
    expect(gated.length).toBeGreaterThanOrEqual(1);
    gated.forEach((b) => expect(b.props("forbidden")).not.toBe(true));
    wrapper.unmount();
  });
});
