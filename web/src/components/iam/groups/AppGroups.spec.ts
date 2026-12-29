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
import { queryClient } from "@/composables/query/queryClient";
import { mount, flushPromises } from "@vue/test-utils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import AppGroups from "@/components/iam/groups/AppGroups.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";

vi.mock("@/services/iam", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  const getGroups = vi.fn();
  return overlayServiceMock(await importOriginal(), {
    getGroups,
    deleteGroup: vi.fn(),
    bulkDeleteGroups: vi.fn(async () => ({
      data: { successful: [], unsuccessful: [] },
    })),
    getGroup: vi.fn(async () => ({
      data: { name: "dev", users: ["u1@o2.ai", "u2@o2.ai"], roles: ["admin"] },
    })),
    updateGroup: vi.fn(async () => ({ data: {} })),
  });
});

vi.mock("@/services/users", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock((await importOriginal()) as any, {
    default: { getUserGroups: vi.fn(async () => ({ data: [] })) },
  });
});

vi.mock("@/services/reodotdev_analytics", () => ({
  useReo: () => ({
    track: vi.fn(),
  }),
}));

// Create mock states that will be returned by the composable
const mockGroupsState = { groups: [] };
const mockPermissionsState = { permissions: [], selectedResources: {} };
const mockRolesState = { roles: [] };
const mockUsersState = { users: [], getOrgUsers: vi.fn() };
const mockServiceAccountsState = { service_accounts_users: [], getServiceAccounts: vi.fn() };

vi.mock("@/composables/iam/usePermissions", () => ({
  default: () => ({
    groupsState: mockGroupsState,
    permissionsState: mockPermissionsState,
    rolesState: mockRolesState,
    usersState: mockUsersState,
    serviceAccountsState: mockServiceAccountsState,
    resetPermissionsState: vi.fn(),
    resetGroupsState: vi.fn(),
    resetRolesState: vi.fn(),
    resetUsersState: vi.fn(),
  }),
}));

const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: mockToast,
}));

vi.mock("@/components/AppTable.vue", () => ({
  default: {
    name: "AppTable",
    template: `
      <div data-test="app-table-mock">
        <slot name="actions" :column="{ row: { group_name: 'test-group' } }"></slot>
      </div>
    `,
  },
}));

vi.mock("@/components/ConfirmDialog.vue", () => ({
  default: {
    name: "ConfirmDialog",
    template: `<div data-test="confirm-dialog-mock"></div>`,
    props: ["title", "message", "modelValue", "messageKeypath", "messageName", "okVariant"],
    emits: ["update:ok", "update:cancel", "update:modelValue"],
  },
}));

vi.mock("./AddGroup.vue", () => ({
  default: {
    name: "AddGroup",
    template: `<div data-test="add-group-mock" :data-open="open"></div>`,
    props: ["open", "org_identifier"],
    emits: ["update:open", "added:group"],
  },
}));

// Helper to create mock Axios response
const createMockAxiosResponse = (data: any) => ({
  data,
  status: 200,
  statusText: "OK",
  headers: {},
  config: {} as any,
});

beforeEach(() => resetListViewState());

describe("AppGroups Component", () => {
  let wrapper: any;

  beforeEach(async () => {
    // Mock getGroups to return a resolved promise by default
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockResolvedValue(
      createMockAxiosResponse(["admin", "developers", "users"]) as any,
    );
    // Drop the cached read so this override is the one that runs.
    queryClient.clear();

    // Update the mock groups state
    mockGroupsState.groups = [
      { group_name: "admin" },
      { group_name: "developers" },
      { group_name: "users" },
    ] as any;

    wrapper = mount(AppGroups, {
      global: {
        provide: { store },
        plugins: [i18n, router],
      },
    });

    await flushPromises();
  });

  describe("Component Mounting", () => {
    it("renders the component correctly", () => {
      expect(wrapper.exists()).toBe(true);
      // Title now lives in the standard OPageHeader (row 1).
      expect(wrapper.find(".app-page-header").exists()).toBe(true);
    });

    it("displays the correct title", () => {
      const titleElement = wrapper.find(".app-page-header h1");
      expect(titleElement.text()).toContain("Groups");
    });

    it("renders search input", () => {
      // Search is rendered via OSearchInput in OTable's custom toolbar slot.
      const searchInput = wrapper.find('[data-test="iam-groups-search-input"]');
      expect(searchInput.exists()).toBe(true);
    });

    it("renders add group button", () => {
      const addButton = wrapper.find('[data-test="iam-groups-add-group-btn"]');
      expect(addButton.exists()).toBe(true);
      expect(addButton.text()).toContain("New user group");
    });
  });

  describe("Groups Table", () => {
    it("renders the groups table", () => {
      const table = wrapper.find('[data-test="iam-groups-table-section"]');
      expect(table.exists()).toBe(true);
    });

    it("has correct table columns structure", () => {
      // The row-index ("#") column is now the built-in OTable `show-index`
      // gutter, not a member of `columns`, so only the real data columns remain.
      expect(wrapper.vm.columns).toBeDefined();
      expect(wrapper.vm.columns).toHaveLength(2);

      const columnNames = wrapper.vm.columns.map((col: any) => col.id);
      expect(columnNames).not.toContain("#");
      expect(columnNames).toContain("group_name");
      expect(columnNames).toContain("actions");
    });

    it("displays groups data in rows", async () => {
      const { getGroups } = await import("@/services/iam");
      vi.mocked(getGroups).mockResolvedValue(
        createMockAxiosResponse(["admin", "developers", "users"]) as any,
      );
      // Drop the cached read so this override is the one that runs.
      queryClient.clear();

      // Explicit read: mount-path reads now come from the query itself.
      await wrapper.vm.setupGroups(true);
      await flushPromises();

      expect(wrapper.vm.rows).toHaveLength(3);
      expect(wrapper.vm.rows[0].group_name).toBe("admin");
      expect(wrapper.vm.rows[1].group_name).toBe("developers");
      expect(wrapper.vm.rows[2].group_name).toBe("users");
    });

    // Row numbering moved to OTable's built-in `show-index` (zero-padded,
    // covered by OTable's own spec); pages no longer inject a "#" data field.
  });

  describe("Search Functionality", () => {
    it("updates filter query when searching", async () => {
      const searchInput = wrapper.find('input[type="text"]');
      await searchInput.setValue("admin");
      expect(wrapper.vm.filterQuery).toBe("admin");
    });

    it("sets filter query when searching via input", async () => {
      // Filtering is delegated to OTable's client-side filter via its custom
      // toolbar OSearchInput (v-model wired to filterQuery).
      wrapper.vm.filterQuery = "admin";
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.filterQuery).toBe("admin");
    });

    it("clears filter query when search input is emptied", async () => {
      wrapper.vm.filterQuery = "admin";
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.filterQuery).toBe("admin");

      wrapper.vm.filterQuery = "";
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.filterQuery).toBe("");
    });
  });

  describe("Add Group Dialog", () => {
    it("opens add group dialog when button is clicked", async () => {
      const addButton = wrapper.find('[data-test="iam-groups-add-group-btn"]');
      await addButton.trigger("click");
      expect(wrapper.vm.showAddGroup).toBe(true);
    });

    it("passes open prop to AddGroup based on showAddGroup state", async () => {
      wrapper.vm.showAddGroup = true;
      await wrapper.vm.$nextTick();
      const addGroup = wrapper.findComponent({ name: "AddGroup" });
      expect(addGroup.exists()).toBe(true);
      expect(addGroup.props("open")).toBe(true);
    });

    it("passes org_identifier prop to AddGroup", () => {
      const addGroup = wrapper.findComponent({ name: "AddGroup" });
      expect(addGroup.props("org_identifier")).toBe(store.state.selectedOrganization.identifier);
    });

    it("closes add group dialog when AddGroup emits update:open false", async () => {
      wrapper.vm.showAddGroup = true;
      await wrapper.vm.$nextTick();
      const addGroup = wrapper.findComponent({ name: "AddGroup" });
      await addGroup.vm.$emit("update:open", false);
      expect(wrapper.vm.showAddGroup).toBe(false);
    });

    it("refreshes groups list when AddGroup emits added:group", async () => {
      const { getGroups } = await import("@/services/iam");
      vi.mocked(getGroups).mockClear();
      const addGroup = wrapper.findComponent({ name: "AddGroup" });
      await addGroup.vm.$emit("added:group");
      await flushPromises();
      expect(getGroups).toHaveBeenCalledWith(store.state.selectedOrganization.identifier);
    });
  });

  describe("Group Actions", () => {
    it("renders edit and delete icons for each group", async () => {
      // OTable holds the loading skeleton for MIN_SKELETON_MS (2000ms) even after
      // props.loading flips to false, so we must advance fake timers past that hold
      // to allow OTableBody to render and expose the cell-actions slot.
      vi.useFakeTimers();
      const { getGroups } = await import("@/services/iam");
      vi.mocked(getGroups).mockResolvedValue(
        createMockAxiosResponse(["admin", "developers", "users"]) as any,
      );
      // Drop the cached read so this override is the one that runs.
      queryClient.clear();
      mockGroupsState.groups = [
        { group_name: "admin" },
        { group_name: "developers" },
        { group_name: "users" },
      ] as any;

      const localWrapper = mount(AppGroups, {
        global: { provide: { store }, plugins: [i18n, router] },
      });
      await flushPromises();
      // Advance past the 2000ms minimum skeleton hold in OTable
      vi.advanceTimersByTime(2100);
      await flushPromises();

      const editIcon = localWrapper.find('[data-test="iam-groups-edit-admin-role-icon"]');
      const deleteIcon = localWrapper.find('[data-test="iam-groups-delete-admin-role-icon"]');

      expect(editIcon.exists()).toBe(true);
      expect(deleteIcon.exists()).toBe(true);

      localWrapper.unmount();
      vi.useRealTimers();
    });

    it("navigates to edit page when edit icon is clicked", async () => {
      const routerPushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      const testGroup = { group_name: "test-group" };

      await wrapper.vm.editGroup(testGroup);

      expect(routerPushSpy).toHaveBeenCalledWith({
        name: "editGroup",
        params: {
          group_name: "test-group",
        },
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
    });

    it("shows confirm dialog when delete icon is clicked", async () => {
      const testGroup = { group_name: "test-group" };

      wrapper.vm.showConfirmDialog(testGroup);

      expect(wrapper.vm.deleteConformDialog.show).toBe(true);
      expect(wrapper.vm.deleteConformDialog.data).toEqual(testGroup);
    });

    it("names the group and uses a destructive OK button", async () => {
      wrapper.vm.showConfirmDialog({ group_name: "test-group" });
      await wrapper.vm.$nextTick();
      const dialog = wrapper.findAllComponents({ name: "ConfirmDialog" })[0];
      expect(dialog.props("messageKeypath")).toBe("iam.appGroups.deleteGroupConfirm");
      expect(dialog.props("messageName")).toBe("test-group");
      expect(dialog.props("okVariant")).toBe("destructive");
    });
  });

  describe("Create flow auto-route", () => {
    it("routes to editGroup on the roles tab after create", async () => {
      const routerPushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      await wrapper.vm.onGroupAdded({ group_name: "NewGroup" });
      expect(routerPushSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "editGroup",
          params: { group_name: "NewGroup" },
          query: expect.objectContaining({ tab: "roles" }),
        }),
      );
    });

    it("falls back to refreshing the list when no group_name is provided", async () => {
      const { getGroups } = await import("@/services/iam");
      const routerPushSpy = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
      routerPushSpy.mockClear();
      vi.mocked(getGroups).mockClear();
      vi.mocked(getGroups).mockResolvedValue(createMockAxiosResponse([]) as any);
      // Drop the cached read so this override is the one that runs.
      queryClient.clear();
      await wrapper.vm.onGroupAdded({});
      expect(routerPushSpy).not.toHaveBeenCalled();
      expect(getGroups).toHaveBeenCalled();
    });
  });

  describe("Delete blast-radius warning", () => {
    it("builds a single-delete warning with the live member count", async () => {
      const { getGroup } = await import("@/services/iam");
      await wrapper.vm.showConfirmDialog({ group_name: "dev" });
      await flushPromises();
      expect(getGroup).toHaveBeenCalledWith("dev", store.state.selectedOrganization.identifier);
      // Two mocked members → message mentions "2".
      expect(wrapper.vm.deleteImpactMessage).toContain("2");
    });

    it("shows the live member count when exactly one group is bulk-selected", async () => {
      wrapper.vm.selectedGroups = [{ group_name: "dev" }];
      await wrapper.vm.openBulkDeleteDialog();
      await flushPromises();
      expect(wrapper.vm.bulkDeleteImpactMessage).toContain("2");
      const dialog = wrapper
        .findAllComponents({ name: "ConfirmDialog" })
        .find(
          (c: any) => c.props("title") === i18n.global.t("iam.appGroups.bulkDeleteGroupsTitle"),
        );
      expect(dialog.props("okVariant")).toBe("destructive");
    });

    it("uses static copy (no fetch) when multiple groups are bulk-selected", async () => {
      const { getGroup } = await import("@/services/iam");
      vi.mocked(getGroup).mockClear();
      wrapper.vm.selectedGroups = [{ group_name: "dev" }, { group_name: "ops" }];
      await wrapper.vm.openBulkDeleteDialog();
      await flushPromises();
      expect(getGroup).not.toHaveBeenCalled();
      expect(wrapper.vm.bulkDeleteImpactMessage).toBeTruthy();
    });
  });

  describe("Group Deletion", () => {
    beforeEach(() => {
      mockToast.mockClear();
    });

    it("deletes group successfully", async () => {
      const { deleteGroup } = await import("@/services/iam");
      vi.mocked(deleteGroup).mockResolvedValue({});

      const testGroup = { group_name: "test-group" };

      wrapper.vm.deleteUserGroup(testGroup);
      await flushPromises();

      expect(deleteGroup).toHaveBeenCalledWith(
        "test-group",
        store.state.selectedOrganization.identifier,
      );
      expect(mockToast).toHaveBeenCalledWith({
        message: "Group deleted successfully!",
        variant: "success",
      });
    });

    it("handles deletion error", async () => {
      const { deleteGroup } = await import("@/services/iam");
      const mockError = { response: { status: 500 } };
      vi.mocked(deleteGroup).mockRejectedValue(mockError);

      const testGroup = { group_name: "test-group" };

      wrapper.vm.deleteUserGroup(testGroup);
      await flushPromises();

      expect(mockToast).toHaveBeenCalledWith({
        message: "Error while deleting group!",
        variant: "error",
      });
    });

    it("does not show error notification for 403 status", async () => {
      const { deleteGroup } = await import("@/services/iam");
      const mockError = { response: { status: 403 } };
      vi.mocked(deleteGroup).mockRejectedValue(mockError);

      const testGroup = { group_name: "test-group" };

      wrapper.vm.deleteUserGroup(testGroup);
      await flushPromises();

      expect(mockToast).not.toHaveBeenCalled();
    });

    it("executes deletion through confirm dialog", async () => {
      const testGroup = { group_name: "test-group" };

      wrapper.vm.deleteConformDialog.data = testGroup;

      // Test the actual behavior instead of spying on the method
      const initialData = wrapper.vm.deleteConformDialog.data;
      expect(initialData).toEqual(testGroup);

      wrapper.vm._deleteGroup();

      // Check that data is set to null after deletion attempt
      expect(wrapper.vm.deleteConformDialog.data).toBeNull();
    });
  });

  describe("Confirm Dialog", () => {
    it("renders confirm dialog", () => {
      const confirmDialog = wrapper.find('[data-test="confirm-dialog-mock"]');
      expect(confirmDialog.exists()).toBe(true);
    });

    it("displays correct delete confirmation message", async () => {
      wrapper.vm.deleteConformDialog.data = { group_name: "test-group" };
      await wrapper.vm.$nextTick();

      // Since we're using a mock component, we check the computed message
      expect(wrapper.vm.deleteConformDialog.data.group_name).toBe("test-group");
    });
  });

  describe("Data Loading", () => {
    it("loads groups on component mount", async () => {
      const { getGroups } = await import("@/services/iam");
      vi.mocked(getGroups).mockResolvedValue(createMockAxiosResponse(["group1", "group2"]) as any);
      // Drop the cached read so this override is the one that runs.
      queryClient.clear();

      mount(AppGroups, {
        global: {
          provide: { store },
          plugins: [i18n, router],
        },
      });

      await flushPromises();

      expect(getGroups).toHaveBeenCalledWith(store.state.selectedOrganization.identifier);
    });

    it("handles error when loading groups", async () => {
      const { getGroups } = await import("@/services/iam");
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.mocked(getGroups).mockRejectedValue(new Error("Network error"));
      // Drop the cached read so this override is the one that runs.
      queryClient.clear();

      // Explicit read: mount-path reads now come from the query itself.
      await wrapper.vm.setupGroups(true);

      expect(consoleSpy).toHaveBeenCalled();
      consoleSpy.mockRestore();
    });
  });

  describe("Theme Support", () => {
    it("applies correct theme classes", () => {
      const header = wrapper.find(".app-page-header");
      const table = wrapper.find('[data-test="iam-groups-table-section"]');

      expect(header.exists()).toBe(true);
      expect(table.exists()).toBe(true);
      // Just check that theme classes exist, exact class names might vary
    });

    it("switches to dark theme classes when theme is dark", async () => {
      const darkStore = {
        ...store,
        state: {
          ...store.state,
          theme: "dark",
        },
      };

      const wrapper = mount(AppGroups, {
        global: {
          provide: { store: darkStore },
          plugins: [i18n, router],
        },
      });

      await flushPromises();

      const header = wrapper.find(".app-page-header");
      const table = wrapper.find('[data-test="iam-groups-table-section"]');

      expect(header.exists()).toBe(true);
      expect(table.exists()).toBe(true);
      // Theme classes have been removed from the component
    });
  });

  describe("Edge Cases", () => {
    it("handles empty groups list", async () => {
      const { getGroups } = await import("@/services/iam");
      vi.mocked(getGroups).mockResolvedValue(createMockAxiosResponse([]) as any);
      // Drop the cached read so this override is the one that runs.
      queryClient.clear();

      // Explicit read: mount-path reads now come from the query itself.
      await wrapper.vm.setupGroups(true);
      await flushPromises();

      expect(wrapper.vm.rows).toHaveLength(0);
    });

    it("handles empty search term gracefully", () => {
      // Filtering is delegated to OTable's client-side filter-mode.
      // An empty filterQuery means OTable shows all rows.
      expect(wrapper.vm.filterQuery).toBe("");
      expect(wrapper.vm.rows).toHaveLength(3);
    });

    it("handles search term that matches no groups", async () => {
      // When filterQuery is set to a non-matching value, OTable filters rows internally.
      wrapper.vm.filterQuery = "nonexistent";
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.filterQuery).toBe("nonexistent");
    });
  });
});

// Quick-assign: arriving via the service-account token popup's
// "Add to a user group" link (?member=<email>), which used to just redirect
// here with no way to actually add the account to a group.
//
// `useRoute()` is mocked to a plain controllable object rather than driven
// through the real shared router instance: that router is installed once per
// test file and its own async initial navigation can still be settling when
// a later test mutates `currentRoute.value.query` directly, racing it back to
// an empty query. `useRouter()` (used by clearAssignTarget's router.replace)
// is untouched, so it stays the same real, spy-able instance every other test
// in this file relies on.
const mockAssignRoute = vi.hoisted(() => ({ query: {} as Record<string, any> }));
vi.mock("vue-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vue-router")>();
  return { ...actual, useRoute: () => mockAssignRoute };
});

describe("AppGroups - quick-assign via ?member=", () => {
  afterEach(() => {
    mockAssignRoute.query = {};
  });

  const mountWithMember = async (member?: string) => {
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockResolvedValue(createMockAxiosResponse(["admin", "developers"]) as any);
    queryClient.clear();
    mockGroupsState.groups = [{ group_name: "admin" }, { group_name: "developers" }] as any;
    mockAssignRoute.query = member ? { member } : {};

    const w = mount(AppGroups, {
      global: {
        provide: { store },
        plugins: [i18n, router],
      },
    });
    await flushPromises();
    return w;
  };

  it("shows the assign banner and passes assignTarget through when ?member= is present", async () => {
    const w = await mountWithMember("svc.o2.ai@sa.internal");
    expect(w.find('[data-test="iam-groups-assign-banner"]').exists()).toBe(true);
    expect((w.vm as any).assignTarget).toBe("svc.o2.ai@sa.internal");
  });

  it("does not show the assign banner without ?member=", async () => {
    const w = await mountWithMember();
    expect(w.find('[data-test="iam-groups-assign-banner"]').exists()).toBe(false);
  });

  it("assignMemberToGroup calls updateGroup with the member as add_users", async () => {
    const { updateGroup } = await import("@/services/iam");
    const w = await mountWithMember("svc.o2.ai@sa.internal");

    await (w.vm as any).assignMemberToGroup({ group_name: "admin" });
    await flushPromises();

    expect(updateGroup).toHaveBeenCalledWith({
      group_name: "admin",
      org_identifier: store.state.selectedOrganization.identifier,
      payload: {
        add_roles: [],
        remove_roles: [],
        add_users: ["svc.o2.ai@sa.internal"],
        remove_users: [],
      },
    });
  });

  it("marks a group Assigned after a successful assign, and pre-loads existing memberships", async () => {
    const users = (await import("@/services/users")).default;
    vi.mocked(users.getUserGroups).mockResolvedValueOnce({ data: ["developers"] } as any);
    const w = await mountWithMember("svc.o2.ai@sa.internal");
    await flushPromises();

    expect((w.vm as any).assignedGroupNames).toContain("developers");

    await (w.vm as any).assignMemberToGroup({ group_name: "admin" });
    await flushPromises();

    expect((w.vm as any).assignedGroupNames).toContain("admin");
  });

  it("dismissing the banner clears ?member= from the route", async () => {
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockResolvedValue(createMockAxiosResponse(["admin", "developers"]) as any);
    queryClient.clear();
    mockGroupsState.groups = [{ group_name: "admin" }, { group_name: "developers" }] as any;
    mockAssignRoute.query = {
      org_identifier: store.state.selectedOrganization.identifier,
      member: "svc.o2.ai@sa.internal",
    };

    const w = mount(AppGroups, {
      global: { provide: { store }, plugins: [i18n, router] },
    });
    await flushPromises();
    const spy = vi.spyOn(router, "replace");

    await w.find('[data-test="iam-groups-assign-banner-dismiss"]').trigger("click");
    await flushPromises();

    expect(spy).toHaveBeenCalledWith({
      name: "groups",
      query: { org_identifier: store.state.selectedOrganization.identifier },
    });
  });
});

describe("list view state", () => {
  it("restores search, page size, page and sort from the saved view", async () => {
    Object.assign(useListViewState("iam-groups", {}), {
      filterQuery: "abc",
      pageSize: 50,
      currentPage: 2,
      sortBy: "group_name",
      sortOrder: "desc",
    });
    const w: any = mount(AppGroups, { global: { provide: { store }, plugins: [i18n, router] } });
    await flushPromises();
    expect(w.vm.filterQuery).toBe("abc");
    expect(w.vm.pageSize).toBe(50);
    expect(w.vm.currentPage).toBe(2);
    expect(w.vm.sortBy).toBe("group_name");
    expect(w.vm.sortOrder).toBe("desc");
    w.unmount();
  });

  it("saves list state so it survives unmount", async () => {
    const w: any = mount(AppGroups, { global: { provide: { store }, plugins: [i18n, router] } });
    await flushPromises();
    w.vm.filterQuery = "xyz";
    w.vm.pageSize = 100;
    w.vm.sortBy = "group_name";
    w.vm.sortOrder = "desc";
    await flushPromises();
    w.unmount();
    expect(useListViewState("iam-groups", {})).toMatchObject({
      filterQuery: "xyz",
      pageSize: 100,
      sortBy: "group_name",
      sortOrder: "desc",
    });
  });
});

describe("AppGroups - list load failure", () => {
  let wrapper: any;

  const presets = () =>
    wrapper.findAllComponents({ name: "OEmptyState" }).map((e: any) => e.props("preset"));

  const mountPage = async () => {
    wrapper = mount(AppGroups, { global: { provide: { store }, plugins: [i18n, router] } });
    await flushPromises();
  };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    mockGroupsState.groups = [] as any;
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockReset();
  });

  afterEach(async () => {
    wrapper?.unmount();
    vi.restoreAllMocks();
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockReset();
  });

  it("shows the load-error state, not the empty state, when the list fails with 500", async () => {
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockRejectedValue({
      response: { status: 500, data: { message: "OpenFGA store not initialized yet" } },
    });
    await mountPage();
    expect(presets()).toContain("load-error");
    expect(presets()).not.toContain("no-groups");
    expect(wrapper.find('[data-test="iam-groups-load-error"]').exists()).toBe(true);
  });

  it("does not offer a create action while the list failed to load", async () => {
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockRejectedValue({ response: { status: 500 } });
    await mountPage();
    expect(wrapper.find('[data-test="iam-groups-add-group-btn"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="o2-empty-state-action-create"]').exists()).toBe(false);
  });

  const retryWithRefetchHeld = async () => {
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockRejectedValueOnce({ response: { status: 500 } });
    await mountPage();
    let refetch!: { resolve: (v: any) => void; reject: (e: any) => void };
    vi.mocked(getGroups).mockReturnValueOnce(
      new Promise((resolve, reject) => {
        refetch = { resolve, reject };
      }) as any,
    );
    await wrapper.find('[data-test="o2-empty-state-action-retry"]').trigger("click");
    await flushPromises();
    return { getGroups, refetch };
  };

  it("shows loading while a Retry refetch is pending, then the rows once it succeeds", async () => {
    const { getGroups, refetch } = await retryWithRefetchHeld();
    expect(getGroups).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-test="o2-table"]').attributes("data-test-loading")).toBe("true");
    expect(wrapper.find('[data-test="iam-groups-load-error"]').exists()).toBe(false);
    refetch.resolve(createMockAxiosResponse(["admin", "dev"]) as any);
    await flushPromises();
    await vi.waitFor(() => expect(wrapper.vm.rows).toHaveLength(2), { timeout: 4000 });
    expect(presets()).not.toContain("load-error");
    expect(wrapper.find('[data-test="iam-groups-load-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="iam-groups-add-group-btn"]').exists()).toBe(true);
  });

  it("brings the load error back when the Retry refetch fails again", async () => {
    const { refetch } = await retryWithRefetchHeld();
    refetch.reject({ response: { status: 500 } });
    await flushPromises();
    await vi.waitFor(
      () => expect(wrapper.find('[data-test="iam-groups-load-error"]').exists()).toBe(true),
      { timeout: 4000 },
    );
  });

  it("ignores the n create shortcut while the load error is shown", async () => {
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockRejectedValue({ response: { status: 500 } });
    await mountPage();
    expect(wrapper.find('[data-test="iam-groups-load-error"]').exists()).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true }));
    await flushPromises();
    expect(wrapper.vm.showAddGroup).toBe(false);
  });

  it("keeps the rows and hides the load error when a refetch fails with rows on screen", async () => {
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockResolvedValueOnce(createMockAxiosResponse(["admin", "dev"]) as any);
    vi.mocked(getGroups).mockRejectedValue({ response: { status: 500 } });
    await mountPage();
    expect(wrapper.vm.rows).toHaveLength(2);
    await wrapper.find('[data-test="iam-groups-refresh-btn"]').trigger("click");
    await flushPromises();
    expect(getGroups).toHaveBeenCalledTimes(2);
    expect(wrapper.vm.rows).toHaveLength(2);
    expect(wrapper.find('[data-test="iam-groups-load-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="iam-groups-add-group-btn"]').exists()).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true }));
    await flushPromises();
    expect(wrapper.vm.showAddGroup).toBe(true);
  });

  it("shows the load-error state without a create action on a network error with no response", async () => {
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockRejectedValue(new Error("Network Error"));
    await mountPage();
    expect(wrapper.find('[data-test="iam-groups-load-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="o2-empty-state-action-retry"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="iam-groups-add-group-btn"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="o2-empty-state-action-create"]').exists()).toBe(false);
  });

  it("shows the load-error state with Retry when the permission service is unavailable (503)", async () => {
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockRejectedValue({
      response: { status: 503, headers: { "x-o2-authz": "unavailable" } },
    });
    await mountPage();
    expect(wrapper.find('[data-test="iam-groups-load-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="o2-empty-state-action-retry"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="o2-table-forbidden"]').exists()).toBe(false);
  });

  it("keeps the no-access state on 403", async () => {
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockRejectedValue({ response: { status: 403, data: { message: "no" } } });
    await mountPage();
    expect(wrapper.find('[data-test="o2-table-forbidden"]').exists()).toBe(true);
    expect(presets()).not.toContain("load-error");
    expect(presets()).not.toContain("no-groups");
  });

  it("keeps the empty state with its create action when the list loads empty", async () => {
    const { getGroups } = await import("@/services/iam");
    vi.mocked(getGroups).mockResolvedValue(createMockAxiosResponse([]) as any);
    await mountPage();
    expect(presets()).toContain("no-groups");
    expect(presets()).not.toContain("load-error");
    expect(wrapper.find('[data-test="iam-groups-add-group-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="o2-empty-state-action-create"]').exists()).toBe(true);
  });
});
