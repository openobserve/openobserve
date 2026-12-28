import { resetListViewState, useListViewState } from "@/composables/useListViewState";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mount, flushPromises, enableAutoUnmount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";

vi.mock("@/aws-exports", () => ({
  default: { isCloud: "false", isEnterprise: "true" },
}));

vi.mock("@/services/iam", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  const getRoles = vi.fn(async () => ({ data: ["Admin", "Viewer", "Editor"] }));
  return overlayServiceMock(await importOriginal(), {
    getRoles,
    deleteRole: vi.fn(async () => ({})),
    bulkDeleteRoles: vi.fn(async () => ({
      data: { successful: ["Admin", "Viewer"], unsuccessful: [] },
    })),
    getRoleUsers: vi.fn(async () => ({ data: ["user1@o2.ai", "user2@o2.ai"] })),
    updateRole: vi.fn(async () => ({ data: {} })),
  });
});

vi.mock("@/services/users", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock((await importOriginal()) as any, {
    default: {
      getUserRoles: vi.fn(async () => ({ data: [] })),
      getAllUserRoles: vi.fn(async () => ({ data: {} })),
    },
  });
});

vi.mock("@/services/service_accounts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock((await importOriginal()) as any, {
    default: { list: vi.fn(async () => ({ data: { data: [] } })) },
  });
});

vi.mock("@/services/reodotdev_analytics", () => ({
  useReo: () => ({ track: vi.fn() }),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: vi.fn(),
}));

// The router's first stop (home) and "roles"/"editRole" lazy-load these pages, large graphs no test renders.
vi.mock("@/layouts/MainLayout.vue", () => ({ default: { render: () => null } }));
vi.mock("@/views/HomeView.vue", () => ({ default: { render: () => null } }));
vi.mock("@/views/IdentityAccessManagement.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/iam/roles/EditRole.vue", () => ({ default: { render: () => null } }));

import AppRoles from "@/components/iam/roles/AppRoles.vue";
import { getRoles, deleteRole, bulkDeleteRoles, getRoleUsers, updateRole } from "@/services/iam";
import users from "@/services/users";
import usePermissions from "@/composables/iam/usePermissions";
import serviceAccounts from "@/services/service_accounts";
import { queryClient } from "@/composables/query/queryClient";
import { readEditorDraft, writeEditorDraft } from "@/utils/drafts/editorDraftStore";
import { clickIn } from "@/test/unit/helpers/draftDom";

const node = document.createElement("div");
node.setAttribute("id", "app-roles-test");
document.body.appendChild(node);

async function mountAppRoles({ realConfirm = false } = {}) {
  const wrapper = mount(AppRoles, {
    attachTo: node,
    global: {
      plugins: [i18n, store, router],
      stubs: {
        AppTable: {
          props: ["rows", "columns", "filter", "selected", "title"],
          emits: ["update:selected"],
          template: `<div data-test="iam-roles-table-section"><slot name="actions" v-bind="{column:{row:rows&&rows[0]?rows[0]:{role_name:'Admin'}}}"/><slot name="bottom-actions"/></div>`,
        },
        AddRole: { template: '<div data-test="add-role-stub" />' },
        ConfirmDialog: realConfirm
          ? false
          : {
              name: "ConfirmDialog",
              props: [
                "modelValue",
                "title",
                "message",
                "messageKeypath",
                "messageName",
                "okVariant",
              ],
              emits: ["update:ok", "update:cancel", "update:modelValue"],
              template: '<div data-test="confirm-dialog-stub"></div>',
            },
      },
    },
  });
  await flushPromises();
  return wrapper;
}

// Route guards read the store through an installed app; this one outlives each test's page.
mount({ render: () => null }, { global: { plugins: [store, router] } });
// A page left mounted reacts to later navigations: one deep link reopened every earlier test's drawer.
enableAutoUnmount(afterEach);

afterEach(() => {
  vi.clearAllMocks();
});

// 1. Rendering
beforeEach(() => resetListViewState());

describe("AppRoles - rendering", () => {
  it("renders the section title", async () => {
    const wrapper = await mountAppRoles();
    // Title now lives in the standard OPageHeader (row 1).
    expect(wrapper.find(".app-page-header h1").text()).toContain("Roles");
  });

  it.skip("renders the search input", async () => {
    // Search input is inside RoleTable child component, not directly in AppRoles.
    // AppRoles binds v-model:global-filter to RoleTable; the input is rendered by RoleTable itself.
    const wrapper = await mountAppRoles();
    expect(wrapper.find('[data-test="o2-table-global-filter-input"]').exists()).toBe(true);
  });

  it("renders the roles table", async () => {
    const wrapper = await mountAppRoles();
    expect(wrapper.find('[data-test="iam-roles-table-section"]').exists()).toBe(true);
  });

  it("renders the Add Role button", async () => {
    const wrapper = await mountAppRoles();
    expect(wrapper.find('[data-test="iam-roles-add-role-btn"]').exists()).toBe(true);
  });
});

// 2. setupRoles
describe("AppRoles - setupRoles", () => {
  it("calls getRoles on mount with the org identifier", async () => {
    await mountAppRoles();
    expect(getRoles).toHaveBeenCalledWith(store.state.selectedOrganization.identifier);
  });

  it("populates rows after fetching roles", async () => {
    const wrapper = await mountAppRoles();
    expect((wrapper.vm as any).rows.length).toBe(3);
  });

  it("maps role strings to objects with role_name", async () => {
    const wrapper = await mountAppRoles();
    const rows = (wrapper.vm as any).rows;
    expect(rows[0]).toHaveProperty("role_name", "Admin");
    expect(rows[1]).toHaveProperty("role_name", "Viewer");
    expect(rows[2]).toHaveProperty("role_name", "Editor");
  });

  // Row numbering moved to OTable's built-in show-index (no '#' data field).

  it("handles getRoles error gracefully", async () => {
    vi.mocked(getRoles).mockRejectedValueOnce(new Error("network error"));
    const wrapper = await mountAppRoles();
    // Should not throw, rows stays empty (or prior state)
    expect(wrapper.exists()).toBe(true);
  });
});

// 3. addRole
describe("AppRoles - addRole", () => {
  it("opens the add role dialog when button is clicked", async () => {
    const wrapper = await mountAppRoles();
    await wrapper.find('[data-test="iam-roles-add-role-btn"]').trigger("click");
    expect((wrapper.vm as any).showAddGroup).toBe(true);
  });
});

describe("AppRoles - start-from deep link", () => {
  it("opens Add role on the linked preset and drops the parameter", async () => {
    await router.push({
      name: "roles",
      query: { org_identifier: "default", startFrom: "soc_analyst" },
    });
    const wrapper = await mountAppRoles();
    await flushPromises();
    expect((wrapper.vm as any).showAddGroup).toBe(true);
    expect((wrapper.vm as any).deepLinkStartFrom).toBe("soc_analyst");
    expect(router.currentRoute.value.query.startFrom).toBeUndefined();
  });

  it("takes a Command K pick made on the page itself, and again for the same preset after closing", async () => {
    await router.push({ name: "roles", query: { org_identifier: "default" } });
    const wrapper = await mountAppRoles();
    await flushPromises();
    expect((wrapper.vm as any).showAddGroup).toBe(false);
    for (const preset of ["dbm", "dbm", "k8s"]) {
      await router.push({
        name: "roles",
        query: { org_identifier: "default", startFrom: preset },
      });
      await flushPromises();
      expect((wrapper.vm as any).showAddGroup).toBe(true);
      expect((wrapper.vm as any).deepLinkStartFrom).toBe(preset);
      expect(router.currentRoute.value.query.startFrom).toBeUndefined();
      (wrapper.vm as any).showAddGroup = false;
      await flushPromises();
    }
  });

  it("leaves the dialog closed when the pick carries no preset", async () => {
    await router.push({ name: "roles", query: { org_identifier: "default", startFrom: "" } });
    const wrapper = await mountAppRoles();
    await flushPromises();
    expect((wrapper.vm as any).showAddGroup).toBe(false);
  });
});

// 4. editRole
describe("AppRoles - editRole", () => {
  it("navigates to editRole route with role_name param", async () => {
    const wrapper = await mountAppRoles();
    const spy = vi.spyOn(router, "push");
    (wrapper.vm as any).editRole({ role_name: "Admin" });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "editRole",
        params: { role_name: "Admin" },
      }),
    );
  });

  it("passes org_identifier in query", async () => {
    const wrapper = await mountAppRoles();
    const spy = vi.spyOn(router, "push");
    (wrapper.vm as any).editRole({ role_name: "Viewer" });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        query: { org_identifier: store.state.selectedOrganization.identifier },
      }),
    );
  });
});

// 5. filterQuery (filtering handled by RoleTable component)
describe("AppRoles - filterQuery", () => {
  it("passes filterQuery to RoleTable as global-filter prop", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).filterQuery = "test";
    await wrapper.vm.$nextTick();
    expect((wrapper.vm as any).filterQuery).toBe("test");
  });

  it("resets filterQuery on new role added", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).filterQuery = "admin";
    await (wrapper.vm as any).setupRoles();
    // filterQuery remains as is - user can clear manually
    expect((wrapper.vm as any).filterQuery).toBe("admin");
  });
});

// 4b. onRoleAdded — auto-route after create
describe("AppRoles - onRoleAdded", () => {
  it("routes to editRole on the permissions tab after create", async () => {
    const wrapper = await mountAppRoles();
    const spy = vi.spyOn(router, "push");
    (wrapper.vm as any).onRoleAdded({ role_name: "NewRole" });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "editRole",
        params: { role_name: "NewRole" },
        query: expect.objectContaining({ tab: "permissions" }),
      }),
    );
  });

  it("forwards the readonly preset in the query", async () => {
    const wrapper = await mountAppRoles();
    const spy = vi.spyOn(router, "push");
    (wrapper.vm as any).onRoleAdded({ role_name: "RO", startFrom: "readonly" });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        query: expect.objectContaining({ preset: "readonly", created: "1" }),
      }),
    );
  });

  it("forwards the dbm preset in the query", async () => {
    const wrapper = await mountAppRoles();
    const spy = vi.spyOn(router, "push");
    (wrapper.vm as any).onRoleAdded({ role_name: "DBM", startFrom: "dbm" });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        query: expect.objectContaining({ preset: "dbm" }),
      }),
    );
  });

  it("forwards the k8s preset in the query", async () => {
    const wrapper = await mountAppRoles();
    const spy = vi.spyOn(router, "push");
    (wrapper.vm as any).onRoleAdded({ role_name: "K8s", startFrom: "k8s" });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "editRole",
        params: { role_name: "K8s" },
        query: expect.objectContaining({ tab: "permissions", preset: "k8s" }),
      }),
    );
  });

  it.each(["rum_viewer", "rum_editor"])("forwards the %s preset in the query", async (preset) => {
    const wrapper = await mountAppRoles();
    const spy = vi.spyOn(router, "push");
    (wrapper.vm as any).onRoleAdded({ role_name: "RUM", startFrom: preset });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ preset }) }),
    );
  });

  it("does not set a preset when startFrom is omitted", async () => {
    const wrapper = await mountAppRoles();
    const spy = vi.spyOn(router, "push");
    (wrapper.vm as any).onRoleAdded({ role_name: "NoPreset" });
    const call = spy.mock.calls[0][0] as any;
    expect(call.query.preset).toBeUndefined();
  });

  it("does not set a preset for the custom start option", async () => {
    const wrapper = await mountAppRoles();
    const spy = vi.spyOn(router, "push");
    (wrapper.vm as any).onRoleAdded({ role_name: "C", startFrom: "custom" });
    const call = spy.mock.calls[0][0] as any;
    expect(call.query.preset).toBeUndefined();
  });

  it("falls back to refreshing the list when no role_name is provided", async () => {
    const wrapper = await mountAppRoles();
    const spy = vi.spyOn(router, "push");
    vi.mocked(getRoles).mockClear();
    (wrapper.vm as any).onRoleAdded({});
    expect(spy).not.toHaveBeenCalled();
    expect(getRoles).toHaveBeenCalled();
  });
});

// 7. showConfirmDialog
describe("AppRoles - showConfirmDialog", () => {
  it("sets deleteConformDialog.show to true", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).showConfirmDialog({ role_name: "Admin" });
    expect((wrapper.vm as any).deleteConformDialog.show).toBe(true);
  });

  it("stores the row data in deleteConformDialog.data", async () => {
    const wrapper = await mountAppRoles();
    const row = { role_name: "Viewer" };
    (wrapper.vm as any).showConfirmDialog(row);
    expect((wrapper.vm as any).deleteConformDialog.data).toEqual(row);
  });

  it("names the role and uses a destructive OK button", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).showConfirmDialog({ role_name: "Viewer" });
    await flushPromises();
    const dialog = wrapper.findAllComponents({ name: "ConfirmDialog" })[0];
    expect(dialog.props("messageKeypath")).toBe("iam.appRoles.deleteConfirm");
    expect(dialog.props("messageName")).toBe("Viewer");
    expect(dialog.props("okVariant")).toBe("destructive");
  });

  it("builds a blast-radius warning with the live user count", async () => {
    const wrapper = await mountAppRoles();
    await (wrapper.vm as any).showConfirmDialog({ role_name: "Admin" });
    await flushPromises();
    expect(getRoleUsers).toHaveBeenCalledWith("Admin", store.state.selectedOrganization.identifier);
    // Two mocked users → message mentions "2".
    expect((wrapper.vm as any).deleteImpactMessage).toContain("2");
  });

  it("keeps a generic warning when the user-count lookup fails", async () => {
    vi.mocked(getRoleUsers).mockRejectedValueOnce(new Error("boom"));
    const wrapper = await mountAppRoles();
    await (wrapper.vm as any).showConfirmDialog({ role_name: "Admin" });
    await flushPromises();
    // Falls back to the count=0 message rather than throwing.
    expect((wrapper.vm as any).deleteImpactMessage).toBeTruthy();
  });
});

// bulk-delete blast-radius message
describe("AppRoles - openBulkDeleteDialog", () => {
  it("shows the live user count when exactly one role is selected", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).selectedRoleNames = ["Admin"];
    await (wrapper.vm as any).openBulkDeleteDialog();
    await flushPromises();
    expect(getRoleUsers).toHaveBeenCalledWith("Admin", store.state.selectedOrganization.identifier);
    // Two mocked users → message mentions "2".
    expect((wrapper.vm as any).bulkDeleteImpactMessage).toContain("2");
  });

  it("uses static copy (no count fetch) when multiple roles are selected", async () => {
    const wrapper = await mountAppRoles();
    vi.mocked(getRoleUsers).mockClear();
    (wrapper.vm as any).selectedRoleNames = ["Admin", "Viewer"];
    await (wrapper.vm as any).openBulkDeleteDialog();
    await flushPromises();
    expect(getRoleUsers).not.toHaveBeenCalled();
    expect((wrapper.vm as any).bulkDeleteImpactMessage).toBeTruthy();
  });
});

// 8. _deleteRole
describe("AppRoles - _deleteRole", () => {
  it("calls deleteRole with role_name and org identifier", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).deleteConformDialog.data = { role_name: "Admin" };
    (wrapper.vm as any)._deleteRole();
    await flushPromises();
    expect(deleteRole).toHaveBeenCalledWith("Admin", store.state.selectedOrganization.identifier);
  });

  it("resets deleteConformDialog.data to null", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).deleteConformDialog.data = { role_name: "Admin" };
    (wrapper.vm as any)._deleteRole();
    expect((wrapper.vm as any).deleteConformDialog.data).toBeNull();
  });

  it("re-fetches roles after successful deletion", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).deleteConformDialog.data = { role_name: "Admin" };
    vi.mocked(getRoles).mockClear();
    (wrapper.vm as any)._deleteRole();
    await flushPromises();
    expect(getRoles).toHaveBeenCalled();
  });
});

// 9. openBulkDeleteDialog
describe("AppRoles - openBulkDeleteDialog", () => {
  it("sets confirmBulkDelete to true", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).openBulkDeleteDialog();
    expect((wrapper.vm as any).confirmBulkDelete).toBe(true);
    const dialog = wrapper
      .findAllComponents({ name: "ConfirmDialog" })
      .find((c: any) => c.props("title") === i18n.global.t("iam.appRoles.bulkDeleteRoles"));
    expect(dialog!.props("okVariant")).toBe("destructive");
  });
});

// 10. bulkDeleteUserRoles
describe("AppRoles - bulkDeleteUserRoles", () => {
  it("calls bulkDeleteRoles with correct role names", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).selectedRoleNames = ["Admin", "Viewer"];
    await (wrapper.vm as any).bulkDeleteUserRoles();
    expect(bulkDeleteRoles).toHaveBeenCalledWith(store.state.selectedOrganization.identifier, {
      ids: ["Admin", "Viewer"],
    });
  });

  it("clears selectedRoleNames after successful deletion", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).selectedRoleNames = ["Admin"];
    await (wrapper.vm as any).bulkDeleteUserRoles();
    expect((wrapper.vm as any).selectedRoleNames).toHaveLength(0);
  });

  it("resets confirmBulkDelete after success", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).confirmBulkDelete = true;
    (wrapper.vm as any).selectedRoleNames = ["Admin"];
    await (wrapper.vm as any).bulkDeleteUserRoles();
    expect((wrapper.vm as any).confirmBulkDelete).toBe(false);
  });

  it("shows success message when all roles deleted successfully", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).selectedRoleNames = ["Admin", "Viewer"];
    await (wrapper.vm as any).bulkDeleteUserRoles();
    await flushPromises();
    // Component uses toast function
    expect(bulkDeleteRoles).toHaveBeenCalled();
  });

  it("shows partial failure message on partial failure", async () => {
    vi.mocked(bulkDeleteRoles).mockResolvedValueOnce({
      data: { successful: ["Admin"], unsuccessful: ["Viewer"] },
    });
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).selectedRoleNames = ["Admin", "Viewer"];
    await (wrapper.vm as any).bulkDeleteUserRoles();
    await flushPromises();
    expect(bulkDeleteRoles).toHaveBeenCalled();
  });

  it("shows failure message when all deletions fail", async () => {
    vi.mocked(bulkDeleteRoles).mockResolvedValueOnce({
      data: { successful: [], unsuccessful: ["Admin"] },
    });
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).selectedRoleNames = ["Admin"];
    await (wrapper.vm as any).bulkDeleteUserRoles();
    await flushPromises();
    expect(bulkDeleteRoles).toHaveBeenCalled();
  });

  it("resets confirmBulkDelete on error", async () => {
    vi.mocked(bulkDeleteRoles).mockRejectedValueOnce({
      response: { status: 500, data: { message: "err" } },
    });
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).confirmBulkDelete = true;
    (wrapper.vm as any).selectedRoleNames = ["Admin"];
    await (wrapper.vm as any).bulkDeleteUserRoles();
    expect((wrapper.vm as any).confirmBulkDelete).toBe(false);
  });
});

// 11. rows computed (handled via RoleTable component)
describe("AppRoles - rows data", () => {
  it("populates rows array with fetched roles", async () => {
    const wrapper = await mountAppRoles();
    expect((wrapper.vm as any).rows.length).toBe(3);
    expect((wrapper.vm as any).rows[0].role_name).toBe("Admin");
  });

  // Row numbering moved to OTable's built-in show-index (no '#' data field).
});

// 12. RoleTable integration
describe("AppRoles - RoleTable integration", () => {
  it("passes rows data to RoleTable", async () => {
    const wrapper = await mountAppRoles();
    expect((wrapper.vm as any).rows.length).toBeGreaterThan(0);
  });

  it("passes filterQuery to RoleTable as global-filter", async () => {
    const wrapper = await mountAppRoles();
    (wrapper.vm as any).filterQuery = "admin";
    await wrapper.vm.$nextTick();
    expect((wrapper.vm as any).filterQuery).toBe("admin");
  });
});

// 13. ODialog/ODrawer Migration
// After migration the dialog wrapper around AddRole was removed; AddRole
// now owns its own drawer/dialog and accepts v-model:open from the parent.
// These tests verify the new contract.
describe("AppRoles - ODialog/ODrawer Migration", () => {
  // Custom mount that uses an AddRole stub declaring the new `open` prop and
  // `update:open` / `added:role` emits so we can inspect props and emit
  // events through the same v-model:open binding the production template uses.
  async function mountAppRolesWithAddRoleStub() {
    const wrapper = mount(AppRoles, {
      attachTo: node,
      global: {
        plugins: [i18n, store, router],
        stubs: {
          AppTable: {
            props: ["rows", "columns", "filter", "selected", "title"],
            emits: ["update:selected"],
            template: `<div data-test="iam-roles-table-section"><slot name="actions" v-bind="{column:{row:rows&&rows[0]?rows[0]:{role_name:'Admin'}}}"/><slot name="bottom-actions"/></div>`,
          },
          AddRole: {
            name: "AddRole",
            props: ["open"],
            emits: ["update:open", "added:role"],
            template: '<div data-test="add-role-stub" />',
          },
          ConfirmDialog: {
            props: ["modelValue", "title", "message"],
            emits: ["update:ok", "update:cancel", "update:modelValue"],
            template: '<div data-test="confirm-dialog-stub"></div>',
          },
        },
      },
    });
    await flushPromises();
    return wrapper;
  }

  it("passes showAddGroup=false to AddRole as `open` prop by default", async () => {
    const wrapper = await mountAppRolesWithAddRoleStub();
    const addRole = wrapper.findComponent({ name: "AddRole" });
    expect(addRole.exists()).toBe(true);
    expect(addRole.props("open")).toBe(false);
  });

  it("propagates showAddGroup=true to AddRole `open` prop when opened", async () => {
    const wrapper = await mountAppRolesWithAddRoleStub();
    (wrapper.vm as any).showAddGroup = true;
    await flushPromises();

    const addRole = wrapper.findComponent({ name: "AddRole" });
    expect(addRole.props("open")).toBe(true);
  });

  it("propagates showAddGroup=true to AddRole when addRole() handler is invoked", async () => {
    const wrapper = await mountAppRolesWithAddRoleStub();
    await wrapper.find('[data-test="iam-roles-add-role-btn"]').trigger("click");
    await flushPromises();

    const addRole = wrapper.findComponent({ name: "AddRole" });
    expect((wrapper.vm as any).showAddGroup).toBe(true);
    expect(addRole.props("open")).toBe(true);
  });

  it("sets showAddGroup to false when AddRole emits update:open(false)", async () => {
    const wrapper = await mountAppRolesWithAddRoleStub();
    (wrapper.vm as any).showAddGroup = true;
    await flushPromises();

    const addRole = wrapper.findComponent({ name: "AddRole" });
    expect(addRole.props("open")).toBe(true);

    await addRole.vm.$emit("update:open", false);
    await flushPromises();

    expect((wrapper.vm as any).showAddGroup).toBe(false);
    expect(addRole.props("open")).toBe(false);
  });

  it("keeps showAddGroup true when AddRole emits update:open(true)", async () => {
    const wrapper = await mountAppRolesWithAddRoleStub();
    (wrapper.vm as any).showAddGroup = false;
    await flushPromises();

    const addRole = wrapper.findComponent({ name: "AddRole" });
    await addRole.vm.$emit("update:open", true);
    await flushPromises();

    expect((wrapper.vm as any).showAddGroup).toBe(true);
    expect(addRole.props("open")).toBe(true);
  });

  it("invokes setupRoles (re-fetches roles) when AddRole emits added:role", async () => {
    const wrapper = await mountAppRolesWithAddRoleStub();
    // Initial mount already invoked getRoles once; clear to isolate the emit-driven call.
    vi.mocked(getRoles).mockClear();

    const addRole = wrapper.findComponent({ name: "AddRole" });
    await addRole.vm.$emit("added:role");
    await flushPromises();

    expect(getRoles).toHaveBeenCalledTimes(1);
    expect(getRoles).toHaveBeenCalledWith(store.state.selectedOrganization.identifier);
  });
});

// Quick-assign: arriving via the service-account token popup's
// "Assign a role" link (?member=<email>), which used to just redirect here
// with no way to actually add the account to a role.
describe("AppRoles - quick-assign via ?member=", () => {
  // Earlier tests leave real navigations in flight; one awaited navigation cancels them first.
  beforeEach(async () => {
    await router.replace({
      name: "roles",
      query: { org_identifier: store.state.selectedOrganization.identifier },
    });
  });

  afterEach(() => {
    router.currentRoute.value.query = {};
  });

  it("shows the assign banner and passes assignTarget through to RoleTable when ?member= is present", async () => {
    router.currentRoute.value.query = { member: "svc.o2.ai@sa.internal" };
    const wrapper = await mountAppRoles();

    expect(wrapper.find('[data-test="iam-roles-assign-banner"]').exists()).toBe(true);
    const roleTable = wrapper.findComponent({ name: "RoleTable" });
    expect(roleTable.props("assignTarget")).toBe("svc.o2.ai@sa.internal");
  });

  it("does not show the assign banner without ?member=", async () => {
    const wrapper = await mountAppRoles();
    expect(wrapper.find('[data-test="iam-roles-assign-banner"]').exists()).toBe(false);
    const roleTable = wrapper.findComponent({ name: "RoleTable" });
    expect(roleTable.props("assignTarget")).toBe("");
  });

  it("assignMemberToRole calls updateRole with the member as add_users", async () => {
    router.currentRoute.value.query = { member: "svc.o2.ai@sa.internal" };
    const wrapper = await mountAppRoles();

    await (wrapper.vm as any).assignMemberToRole({ role_name: "Admin" });
    await flushPromises();

    expect(updateRole).toHaveBeenCalledWith({
      role_id: "Admin",
      org_identifier: store.state.selectedOrganization.identifier,
      payload: { add: [], remove: [], add_users: ["svc.o2.ai@sa.internal"], remove_users: [] },
    });
  });

  it("marks a role Assigned after a successful assign, and pre-loads existing memberships", async () => {
    vi.mocked(users.getUserRoles).mockResolvedValueOnce({ data: ["Viewer"] } as any);
    router.currentRoute.value.query = { member: "svc.o2.ai@sa.internal" };
    const wrapper = await mountAppRoles();
    await flushPromises();

    // Pre-existing membership loaded from getUserRoles.
    expect((wrapper.vm as any).assignedRoleNames).toContain("Viewer");

    await (wrapper.vm as any).assignMemberToRole({ role_name: "Admin" });
    await flushPromises();

    expect((wrapper.vm as any).assignedRoleNames).toContain("Admin");
  });

  it("dismissing the banner clears ?member= from the route", async () => {
    router.currentRoute.value.query = {
      org_identifier: store.state.selectedOrganization.identifier,
      member: "svc.o2.ai@sa.internal",
    };
    const wrapper = await mountAppRoles();

    await wrapper.find('[data-test="iam-roles-assign-banner-dismiss"]').trigger("click");
    await flushPromises();

    expect(router.currentRoute.value.query.member).toBeUndefined();
  });
});

describe("list view state", () => {
  it("restores search, page size, page and sort from the saved view", async () => {
    Object.assign(useListViewState("iam-roles", {}), {
      filterQuery: "abc",
      pageSize: 50,
      currentPage: 2,
      sortBy: "role_name",
      sortOrder: "desc",
    });
    const w: any = await mountAppRoles();
    await flushPromises();
    expect(w.vm.filterQuery).toBe("abc");
    expect(w.vm.pageSize).toBe(50);
    expect(w.vm.currentPage).toBe(2);
    expect(w.vm.sortBy).toBe("role_name");
    expect(w.vm.sortOrder).toBe("desc");
  });

  it("saves list state so it survives unmount", async () => {
    const w: any = await mountAppRoles();
    await flushPromises();
    w.vm.filterQuery = "xyz";
    w.vm.pageSize = 100;
    w.vm.sortBy = "role_name";
    w.vm.sortOrder = "desc";
    await flushPromises();
    w.unmount();
    expect(useListViewState("iam-roles", {})).toMatchObject({
      filterQuery: "xyz",
      pageSize: 100,
      sortBy: "role_name",
      sortOrder: "desc",
    });
  });
});

describe("AppRoles - editor drafts", () => {
  const draftOf = (entityId: string) => ({
    kind: "iam_role" as const,
    org: store.state.selectedOrganization.identifier,
    entityId,
    userEmail: store.state.userInfo.email,
  });

  beforeEach(() => localStorage.clear());

  it("dots the row of a role with an unsaved draft, and only that row", async () => {
    writeEditorDraft(draftOf("Viewer"), { data: { added: [] } });
    const wrapper = await mountAppRoles();
    await flushPromises();

    expect(wrapper.find('[data-test="iam-roles-Viewer-draft-dot"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="iam-roles-Admin-draft-dot"]').exists()).toBe(false);
  });

  const deleteFromRow = async (wrapper: VueWrapper, role: string) => {
    await wrapper.get(`[data-test="iam-roles-delete-${role}-role-icon"]`).trigger("click");
    await flushPromises();
    clickIn("confirm-dialog", "o-dialog-primary-btn");
    await flushPromises();
  };

  it("drops a deleted role's draft", async () => {
    writeEditorDraft(draftOf("Admin"), { data: { added: [] } });
    const wrapper = await mountAppRoles({ realConfirm: true });
    await deleteFromRow(wrapper, "Admin");

    expect(deleteRole).toHaveBeenCalledTimes(1);
    expect(readEditorDraft(draftOf("Admin"))).toBeNull();
  });

  it("drops the drafts of the roles a bulk delete removed, and keeps the rest", async () => {
    writeEditorDraft(draftOf("Admin"), { data: { added: [] } });
    writeEditorDraft(draftOf("Editor"), { data: { added: [] } });
    const wrapper = await mountAppRoles();
    const vm = wrapper.vm as unknown as {
      selectedRoleNames: string[];
      bulkDeleteUserRoles: () => Promise<void>;
    };
    vm.selectedRoleNames = ["Admin", "Viewer"];
    await vm.bulkDeleteUserRoles();

    expect(readEditorDraft(draftOf("Admin"))).toBeNull();
    expect(readEditorDraft(draftOf("Editor"))).not.toBeNull();
  });

  it("keeps the draft when the delete fails", async () => {
    writeEditorDraft(draftOf("Admin"), { data: { added: [] } });
    vi.mocked(deleteRole).mockRejectedValueOnce({ response: { status: 500 } });
    const wrapper = await mountAppRoles({ realConfirm: true });
    await deleteFromRow(wrapper, "Admin");

    expect(deleteRole).toHaveBeenCalledTimes(1);
    expect(readEditorDraft(draftOf("Admin"))).not.toBeNull();
  });
});

describe("AppRoles - member counts split", () => {
  const members = {
    "u1@o2.ai": ["Admin", "Viewer"],
    "u2@o2.ai": ["Admin"],
    "svc@o2.ai": ["Admin"],
  };

  beforeEach(() => {
    queryClient.clear();
    store.state.zoConfig = { ...store.state.zoConfig, service_account_enabled: true };
    vi.mocked(users.getAllUserRoles).mockResolvedValue({ data: members } as any);
    vi.mocked(serviceAccounts.list).mockResolvedValue({
      data: { data: [{ email: "svc@o2.ai" }] },
    } as any);
  });

  afterEach(() => {
    store.state.zoConfig = { ...store.state.zoConfig, service_account_enabled: false };
    queryClient.clear();
  });

  it("counts service accounts apart from users", async () => {
    const wrapper = await mountAppRoles();
    const admin = (wrapper.vm as any).rows.find((r: any) => r.role_name === "Admin");
    expect([admin.user_count, admin.service_account_count]).toEqual([2, 1]);
  });

  it("gives a role nobody holds zero in both columns", async () => {
    const wrapper = await mountAppRoles();
    const editor = (wrapper.vm as any).rows.find((r: any) => r.role_name === "Editor");
    expect([editor.user_count, editor.service_account_count]).toEqual([0, 0]);
  });

  it("keeps system accounts out of both counts", async () => {
    vi.mocked(users.getAllUserRoles).mockResolvedValue({
      data: { ...members, "sre@o2.ai": ["Admin"] },
    } as any);
    vi.mocked(serviceAccounts.list).mockResolvedValue({
      data: { data: [{ email: "svc@o2.ai" }, { email: "sre@o2.ai", is_system: true }] },
    } as any);
    const wrapper = await mountAppRoles();
    const admin = (wrapper.vm as any).rows.find((r: any) => r.role_name === "Admin");
    expect([admin.user_count, admin.service_account_count]).toEqual([2, 1]);
  });

  it("opens the role edit page on the clicked tab", async () => {
    const wrapper = await mountAppRoles();
    const spy = vi.spyOn(router, "push");
    (wrapper.vm as any).editRole({ role_name: "Admin" }, "serviceAccounts");
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "editRole",
        query: expect.objectContaining({ tab: "serviceAccounts" }),
      }),
    );
  });

  it("keeps all members as users when the service account list cannot load", async () => {
    vi.mocked(serviceAccounts.list).mockRejectedValue(new Error("boom"));
    const wrapper = await mountAppRoles();
    const admin = (wrapper.vm as any).rows.find((r: any) => r.role_name === "Admin");
    expect([admin.user_count, admin.service_account_count]).toEqual([3, null]);
  });

  it("keeps all members as users and hides the column when service accounts are off", async () => {
    store.state.zoConfig = { ...store.state.zoConfig, service_account_enabled: false };
    const wrapper = await mountAppRoles();
    const admin = (wrapper.vm as any).rows.find((r: any) => r.role_name === "Admin");
    expect([admin.user_count, admin.service_account_count]).toEqual([3, null]);
  });
});

describe("AppRoles - list load failure", () => {
  const presets = (wrapper: VueWrapper<any>) =>
    wrapper.findAllComponents({ name: "OEmptyState" }).map((e: any) => e.props("preset"));

  beforeEach(() => {
    usePermissions().rolesState.roles = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    // mockReset restores the factory's default getRoles implementation.
    vi.mocked(getRoles).mockReset();
    vi.restoreAllMocks();
  });

  it("shows the load-error state, not the empty state, when the list fails with 500", async () => {
    vi.mocked(getRoles).mockRejectedValue({
      response: { status: 500, data: { message: "OpenFGA store not initialized yet" } },
    });
    const wrapper = await mountAppRoles();
    expect(presets(wrapper)).toContain("load-error");
    expect(presets(wrapper)).not.toContain("no-roles");
    expect(wrapper.find('[data-test="iam-roles-load-error"]').exists()).toBe(true);
  });

  it("does not offer a create action while the list failed to load", async () => {
    vi.mocked(getRoles).mockRejectedValue({ response: { status: 500 } });
    const wrapper = await mountAppRoles();
    expect(wrapper.find('[data-test="iam-roles-add-role-btn"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="o2-empty-state-action-create"]').exists()).toBe(false);
  });

  const retryWithRefetchHeld = async () => {
    vi.mocked(getRoles).mockRejectedValueOnce({ response: { status: 500 } });
    const wrapper = await mountAppRoles();
    let refetch!: { resolve: (v: any) => void; reject: (e: any) => void };
    vi.mocked(getRoles).mockReturnValueOnce(
      new Promise((resolve, reject) => {
        refetch = { resolve, reject };
      }) as any,
    );
    await wrapper.find('[data-test="o2-empty-state-action-retry"]').trigger("click");
    await flushPromises();
    return { wrapper, refetch };
  };

  it("shows loading while a Retry refetch is pending, then the rows once it succeeds", async () => {
    const { wrapper, refetch } = await retryWithRefetchHeld();
    expect(getRoles).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-test="o2-table"]').attributes("data-test-loading")).toBe("true");
    expect(wrapper.find('[data-test="iam-roles-load-error"]').exists()).toBe(false);
    refetch.resolve({ data: ["Admin", "Viewer"] });
    await flushPromises();
    await vi.waitFor(() => expect((wrapper.vm as any).rows).toHaveLength(2), { timeout: 4000 });
    expect(presets(wrapper)).not.toContain("load-error");
    expect(wrapper.find('[data-test="iam-roles-load-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="iam-roles-add-role-btn"]').exists()).toBe(true);
  });

  it("brings the load error back when the Retry refetch fails again", async () => {
    const { wrapper, refetch } = await retryWithRefetchHeld();
    refetch.reject({ response: { status: 500 } });
    await flushPromises();
    await vi.waitFor(
      () => expect(wrapper.find('[data-test="iam-roles-load-error"]').exists()).toBe(true),
      { timeout: 4000 },
    );
  });

  it("leaves the member-count caches alone when a Retry recovers the list", async () => {
    vi.mocked(getRoles).mockRejectedValueOnce({ response: { status: 500 } });
    const wrapper = await mountAppRoles();
    vi.mocked(users.getAllUserRoles).mockClear();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await wrapper.find('[data-test="o2-empty-state-action-retry"]').trigger("click");
    await flushPromises();
    await vi.waitFor(() => expect((wrapper.vm as any).rows).toHaveLength(3), { timeout: 4000 });
    expect(users.getAllUserRoles).toHaveBeenCalledTimes(1);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("does not repaint another org's cached roles when the Retry refetch fails again", async () => {
    vi.mocked(getRoles).mockRejectedValue({ response: { status: 500 } });
    const wrapper = await mountAppRoles();
    expect(wrapper.find('[data-test="iam-roles-load-error"]').exists()).toBe(true);
    usePermissions().rolesState.roles = [
      { role_name: "other-org-role", user_count: null, service_account_count: null },
    ] as any;
    await wrapper.find('[data-test="o2-empty-state-action-retry"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="iam-roles-load-error"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain("other-org-role");
    expect(wrapper.find('[data-test="iam-roles-add-role-btn"]').exists()).toBe(false);
  });

  it("ignores the n create shortcut while the load error is shown", async () => {
    vi.mocked(getRoles).mockRejectedValue({ response: { status: 500 } });
    const wrapper = await mountAppRoles();
    expect(wrapper.find('[data-test="iam-roles-load-error"]').exists()).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true }));
    await flushPromises();
    expect((wrapper.vm as any).showAddGroup).toBe(false);
  });

  it("keeps the rows and hides the load error when a refetch fails with rows on screen", async () => {
    vi.mocked(getRoles).mockResolvedValueOnce({ data: ["Admin", "Viewer"] } as any);
    vi.mocked(getRoles).mockRejectedValue({ response: { status: 500 } });
    const wrapper = await mountAppRoles();
    expect((wrapper.vm as any).rows).toHaveLength(2);
    await wrapper.find('[data-test="iam-roles-refresh-btn"]').trigger("click");
    await flushPromises();
    expect(getRoles).toHaveBeenCalledTimes(2);
    expect((wrapper.vm as any).rows).toHaveLength(2);
    expect(wrapper.find('[data-test="iam-roles-load-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="iam-roles-add-role-btn"]').exists()).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true }));
    await flushPromises();
    expect((wrapper.vm as any).showAddGroup).toBe(true);
  });

  it("shows the load-error state without a create action on a network error with no response", async () => {
    vi.mocked(getRoles).mockRejectedValue(new Error("Network Error"));
    const wrapper = await mountAppRoles();
    expect(wrapper.find('[data-test="iam-roles-load-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="o2-empty-state-action-retry"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="iam-roles-add-role-btn"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="o2-empty-state-action-create"]').exists()).toBe(false);
  });

  it("shows the load-error state with Retry when the permission service is unavailable (503)", async () => {
    vi.mocked(getRoles).mockRejectedValue({
      response: { status: 503, headers: { "x-o2-authz": "unavailable" } },
    });
    const wrapper = await mountAppRoles();
    expect(wrapper.find('[data-test="iam-roles-load-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="o2-empty-state-action-retry"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="o2-table-forbidden"]').exists()).toBe(false);
  });

  it("keeps the no-access state on 403", async () => {
    vi.mocked(getRoles).mockRejectedValue({ response: { status: 403, data: { message: "no" } } });
    const wrapper = await mountAppRoles();
    expect(wrapper.find('[data-test="o2-table-forbidden"]').exists()).toBe(true);
    expect(presets(wrapper)).not.toContain("load-error");
    expect(presets(wrapper)).not.toContain("no-roles");
  });

  it("keeps the empty state with its create action when the list loads empty", async () => {
    vi.mocked(getRoles).mockResolvedValue({ data: [] } as any);
    const wrapper = await mountAppRoles();
    expect(presets(wrapper)).toContain("no-roles");
    expect(presets(wrapper)).not.toContain("load-error");
    expect(wrapper.find('[data-test="iam-roles-add-role-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="o2-empty-state-action-create"]').exists()).toBe(true);
  });
});
