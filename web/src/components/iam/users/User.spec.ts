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

import { describe, expect, it, beforeEach, vi, afterEach, beforeAll, afterAll } from "vitest";
import { resetListViewState } from "@/composables/useListViewState";
import { mount, flushPromises } from "@vue/test-utils";
import User from "@/components/iam/users/User.vue";
import { createI18n } from "vue-i18n";
import enLocale from "@/locales/languages/en-US.json";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import usersService from "@/services/users";
import organizationsService from "@/services/organizations";
import oncallService from "@/services/oncall";
import { getRoles } from "@/services/iam";
import analytics from "@/services/product_analytics";
import { queryClient } from "@/composables/query/queryClient";
import { userKeys } from "@/services/users.querykeys";
import { dismissAll, toastRecords } from "@/lib/feedback/Toast/useToast";

// Create i18n instance with comprehensive translations for CI/CD compatibility
const i18n = createI18n({
  locale: "en",
  fallbackLocale: "en",
  legacy: false,
  globalInjection: true,
  silentTranslationWarn: true,
  silentFallbackWarn: true,
  // Use the real en.json so dialog titles/labels resolve exactly as in the app.
  // Dialog titles (e.g. "Delete Users") are now translated via t("user.deleteUsersTitle");
  // sourcing the real dictionary keeps the title-based dialog lookups in this spec working.
  messages: {
    en: enLocale,
  },
});

// Mock services
vi.mock("@/services/users", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});
vi.mock("@/services/organizations", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});
vi.mock("@/services/iam", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});
vi.mock("@/services/product_analytics");
vi.mock("@/services/oncall", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});
// The router lazy-loads these on its first navigation; a cold import took 3-5s in CI and timed tests out.
vi.mock("@/layouts/MainLayout.vue", () => ({ default: { template: "<div />" } }));
vi.mock("@/views/HomeView.vue", () => ({ default: { template: "<div />" } }));

// Mock aws-exports config
vi.mock("@/aws-exports", () => ({
  default: {
    isEnterprise: "false",
    isCloud: "false",
  },
}));

// Mock utility functions
vi.mock("@/utils/zincutils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/zincutils")>();
  return {
    ...actual,
    timestampToTimezoneDate: vi.fn(() => "2023-12-01"),
    getImageURL: vi.fn(() => "http://test.com/image.png"),
    formatDate: vi.fn(() => "2023-12-01"),
    formatDateTime: vi.fn(() => "2023-12-01 12:00:00"),
    convertDateFormat: vi.fn(() => "2023-12-01"),
    maskText: vi.fn((value: string) => value),
  };
});

// Mock usePermissions composable with a shared users state so the
// component and test setup mutate the same object.
const sharedUsersState = { users: [] as any[] };
vi.mock("@/composables/iam/usePermissions", () => ({
  default: () => ({ usersState: sharedUsersState }),
}));

// Stub ODialog so the migrated confirmation dialogs are deterministic
// (no Portal/Reka teleport) and we can assert on forwarded props +
// trigger the dialog button events the component listens to.
const ODialogStub = {
  name: "ODialog",
  props: [
    "open",
    "size",
    "title",
    "subTitle",
    "persistent",
    "showClose",
    "width",
    "primaryButtonLabel",
    "secondaryButtonLabel",
    "neutralButtonLabel",
    "primaryButtonVariant",
    "secondaryButtonVariant",
    "neutralButtonVariant",
    "primaryButtonDisabled",
    "secondaryButtonDisabled",
    "neutralButtonDisabled",
    "primaryButtonLoading",
    "secondaryButtonLoading",
    "neutralButtonLoading",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
  template: `
    <div
      class="o-dialog-stub"
      :data-test="'o-dialog-stub-' + (title || '')"
      :data-open="String(open)"
      :data-size="size"
      :data-title="title"
      :data-primary-label="primaryButtonLabel"
      :data-secondary-label="secondaryButtonLabel"
    >
      <slot name="header" />
      <slot />
      <slot name="footer" />
      <button
        class="o-dialog-stub-primary"
        @click="$emit('click:primary')"
      >{{ primaryButtonLabel }}</button>
      <button
        class="o-dialog-stub-secondary"
        @click="$emit('click:secondary')"
      >{{ secondaryButtonLabel }}</button>
    </div>
  `,
};

// Lightweight stubs for embedded child dialogs / table helpers so the
// component renders without trying to set up the real table.
const UpdateUserRoleStub = {
  name: "UpdateUserRole",
  props: ["open", "modelValue"],
  emits: ["update:open", "update:modelValue", "updated"],
  template: `<div class="update-user-role-stub" :data-open="String(open)" />`,
};

const AddUserStub = {
  name: "AddUser",
  props: ["open", "modelValue", "isUpdated", "userRole", "roles", "customRoles", "isCloud"],
  emits: ["update:open", "update:modelValue", "updated"],
  template: `<div class="add-user-stub" :data-open="String(open)" />`,
};

const InviteMembersDialogStub = {
  name: "InviteMembersDialog",
  props: ["open", "initialEmail"],
  emits: ["update:open", "inviteSent"],
  template: `<div class="invite-members-dialog-stub" :data-open="String(open)" :data-initial-email="initialEmail" />`,
};

const NoDataStub = {
  name: "NoData",
  template: `<div class="no-data-stub" />`,
};

const PaginationStub = {
  name: "Pagination",
  props: ["scope", "resultTotal", "perPageOptions", "position"],
  emits: ["update:changeRecordPerPage"],
  template: `<div class="table-pagination-stub" />`,
};

const mountUser = () =>
  mount(User, {
    global: {
      provide: { store },
      plugins: [i18n, router, store],
      stubs: {
        ODialog: ODialogStub,
        UpdateUserRole: UpdateUserRoleStub,
        AddUser: AddUserStub,
        InviteMembersDialog: InviteMembersDialogStub,
        NoData: NoDataStub,
        Pagination: PaginationStub,
        OIcon: { template: "<i />" },
        OButton: {
          props: ["variant", "size", "disabled", "loading"],
          template: '<button class="o-button-stub" @click="$emit(\'click\')"><slot /></button>',
          emits: ["click"],
        },
      },
    },
  });

const mockUsersService = vi.mocked(usersService);
const mockOrganizationsService = vi.mocked(organizationsService);
const mockGetRoles = vi.mocked(getRoles);
const mockAnalytics = vi.mocked(analytics);

beforeAll(() => {
  process.env.TZ = "UTC";
  vi.spyOn(Date, "now").mockReturnValue(1704067200000);
});

afterAll(() => {
  delete process.env.TZ;
  vi.restoreAllMocks();
});

describe("User Component", () => {
  let wrapper: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    sharedUsersState.users = [];

    mockUsersService.getRoles.mockResolvedValue({
      data: [{ label: "admin", value: "admin" }],
    } as any);
    mockUsersService.orgUsers.mockResolvedValue({
      data: {
        data: [
          {
            email: "test@example.com",
            first_name: "Test",
            last_name: "User",
            role: "admin",
            is_external: false,
          },
        ],
      },
    } as any);
    mockUsersService.invitedUsers.mockResolvedValue({
      status: 200,
      data: [],
    } as any);
    mockUsersService.getUserGroups.mockResolvedValue({
      data: ["group1", "group2"],
    } as any);
    mockUsersService.getUserRoles.mockResolvedValue({
      data: ["role1", "role2"],
    } as any);
    mockUsersService.getAllUserRoles.mockResolvedValue({
      data: {},
    } as any);
    mockUsersService.delete.mockResolvedValue({ data: { code: 200 } } as any);
    mockUsersService.bulkDelete.mockResolvedValue({
      data: { successful: [], unsuccessful: [] },
    } as any);
    mockGetRoles.mockResolvedValue({ data: [] } as any);
    mockOrganizationsService.update_member_role.mockResolvedValue({
      data: {},
    } as any);
    mockOrganizationsService.revoke_invite.mockResolvedValue({
      data: {},
    } as any);

    wrapper = mountUser();
    await flushPromises();
  });

  afterEach(() => {
    if (wrapper && typeof wrapper.unmount === "function") wrapper.unmount();
    vi.useRealTimers();
    resetListViewState();
  });

  it("ORs two picked role chips", async () => {
    wrapper.vm.rows = [
      { email: "a@x.io", role: "admin" },
      { email: "e@x.io", role: "editor" },
      { email: "v@x.io", role: "viewer" },
    ];
    wrapper.vm.onStatSelect("admin");
    wrapper.vm.onStatSelect("viewer");
    await flushPromises();
    expect(wrapper.vm.displayedRows.map((r: any) => r.email)).toEqual(["a@x.io", "v@x.io"]);
    wrapper.vm.onStatSelect("total");
    expect(wrapper.vm.roleFilters).toEqual([]);
  });

  it("keeps the search text when the user comes back to the list", async () => {
    wrapper.vm.filterQuery = "alice";
    wrapper.unmount();
    wrapper = mountUser();
    await flushPromises();
    expect(wrapper.vm.filterQuery).toBe("alice");
  });

  it("counts the summary tiles over the searched rows, not the role facet", async () => {
    wrapper.vm.rows = [
      { email: "ann@example.com", role: "admin", roles: ["admin"] },
      { email: "bob@example.com", role: "viewer", roles: ["viewer"] },
    ];
    const tile = (key: string) => wrapper.vm.summaryStats.find((s: any) => s.key === key)?.value;

    wrapper.vm.filterQuery = "ann";
    wrapper.vm.roleFilter = "viewer";
    expect([tile("admin"), tile("viewer"), tile("total")]).toEqual([1, 0, 1]);

    wrapper.vm.filterQuery = "zzqq";
    expect([tile("admin"), tile("viewer"), tile("total")]).toEqual([0, 0, 0]);
  });

  // ---------------------------------------------------------------------
  // Initialization
  // ---------------------------------------------------------------------
  // ---------------------------------------------------------------------
  // ODialog migration coverage
  // ---------------------------------------------------------------------
  describe("Confirm Delete ODialog", () => {
    it("opens when confirmDeleteAction is invoked", async () => {
      wrapper.vm.confirmDeleteAction({ email: "to-delete@example.com" });
      await flushPromises();
      expect(wrapper.vm.confirmDelete).toBe(true);
    });

    it("names the user in bold and uses a destructive OK button", async () => {
      wrapper.vm.confirmDeleteAction({ email: "to-delete@example.com" });
      await flushPromises();
      const dialog = wrapper
        .findAllComponents(ODialogStub)
        .find((d: any) => d.props("title") === "Delete User")!;
      expect(dialog.props("primaryButtonVariant")).toBe("destructive");
      const name = dialog.find('[data-test="user-delete-dialog-message"] span.font-semibold');
      expect(name.text()).toBe("to-delete@example.com");
    });

    it("closes the dialog when secondary button is clicked", async () => {
      wrapper.vm.confirmDelete = true;
      await flushPromises();
      const dialog = wrapper
        .findAllComponents(ODialogStub)
        .find((d: any) => d.props("title") === "Delete User")!;
      await dialog.vm.$emit("click:secondary");
      expect(wrapper.vm.confirmDelete).toBe(false);
    });

    it("invokes deleteUser when primary is clicked", async () => {
      wrapper.vm.confirmDeleteAction({ email: "to-delete@example.com" });
      await flushPromises();
      const dialog = wrapper
        .findAllComponents(ODialogStub)
        .find((d: any) => d.props("title") === "Delete User")!;
      await dialog.vm.$emit("click:primary");
      await flushPromises();
      expect(mockUsersService.delete).toHaveBeenCalledWith(
        store.state.selectedOrganization.identifier,
        "to-delete@example.com",
      );
      expect(wrapper.vm.confirmDelete).toBe(false);
    });
  });

  describe("Confirm Revoke ODialog", () => {
    it("opens when confirmRevokeAction is invoked", async () => {
      wrapper.vm.confirmRevokeAction({
        email: "pending@example.com",
        token: "tok-123",
      });
      await flushPromises();
      expect(wrapper.vm.confirmRevoke).toBe(true);
      expect(wrapper.vm.revokeInviteEmail).toBe("pending@example.com");
    });

    it("names the invited email in bold and uses a destructive OK button", async () => {
      wrapper.vm.confirmRevokeAction({ email: "pending@example.com", token: "tok-123" });
      await flushPromises();
      const dialog = wrapper
        .findAllComponents(ODialogStub)
        .find((d: any) => d.props("title") === "Revoke Invitation")!;
      expect(dialog.props("primaryButtonVariant")).toBe("destructive");
      const name = dialog.find('[data-test="user-revoke-dialog-message"] span.font-semibold');
      expect(name.text()).toBe("pending@example.com");
    });

    it("closes when secondary button is clicked", async () => {
      wrapper.vm.confirmRevoke = true;
      await flushPromises();
      const dialog = wrapper
        .findAllComponents(ODialogStub)
        .find((d: any) => d.props("title") === "Revoke Invitation")!;
      await dialog.vm.$emit("click:secondary");
      expect(wrapper.vm.confirmRevoke).toBe(false);
    });

    it("invokes revokeInvite when primary is clicked", async () => {
      wrapper.vm.confirmRevokeAction({
        email: "pending@example.com",
        token: "tok-123",
      });
      await flushPromises();
      const dialog = wrapper
        .findAllComponents(ODialogStub)
        .find((d: any) => d.props("title") === "Revoke Invitation")!;
      await dialog.vm.$emit("click:primary");
      await flushPromises();
      expect(mockOrganizationsService.revoke_invite).toHaveBeenCalledWith(
        store.state.selectedOrganization.identifier,
        "tok-123",
      );
      expect(wrapper.vm.confirmRevoke).toBe(false);
    });
  });

  describe("on-call teams the removal touches", () => {
    const savedZoConfig = store.state.zoConfig;
    // Payments loses its last member only when ana and bo leave together.
    const impactOf = (emails: string[]) => ({
      deleted_teams:
        emails.includes("ana@example.com") && emails.includes("bo@example.com") ? ["Payments"] : [],
      left_empty: emails.includes("bo@example.com")
        ? [{ team: "Core", reason: "it is the org's default team" }]
        : [],
    });

    beforeEach(() => {
      store.state.zoConfig = { ...savedZoConfig, oncall_enabled: true };
      vi.mocked(oncallService.leaveImpact).mockImplementation(
        async ({ user_emails }) => ({ data: impactOf(user_emails) }) as any,
      );
    });
    afterEach(() => {
      store.state.zoConfig = savedZoConfig;
    });

    const note = () => wrapper.find('[data-test="oncall-leave-impact"]');

    // R7: the confirm names the teams that go and the teams left empty, with why.
    it("lists them in the remove confirm, read before it opens", async () => {
      await wrapper.vm.confirmDeleteAction({ email: "bo@example.com" });
      await flushPromises();

      expect(wrapper.vm.confirmDelete).toBe(true);
      expect(note().text()).toContain("Core");
      expect(note().text()).toContain("it is the org's default team");
    });

    // R7: a bulk removal asks once for everyone selected, so a team they all share is named.
    it("asks once for everyone in a bulk removal", async () => {
      wrapper.vm.selectedUsers = [{ email: "ana@example.com" }, { email: "bo@example.com" }];
      await wrapper.vm.openBulkDeleteDialog();
      await flushPromises();

      expect(oncallService.leaveImpact).toHaveBeenCalledOnce();
      expect(oncallService.leaveImpact).toHaveBeenCalledWith(
        expect.objectContaining({ user_emails: ["ana@example.com", "bo@example.com"] }),
      );
      expect(note().find('[data-test="oncall-leave-impact-deleted"]').text()).toContain("Payments");
      expect(note().find('[data-test="oncall-leave-impact-empty"]').text()).toContain("Core");
    });

    // R7: nothing to say, or no answer, leaves the confirm as it was; the removal is never blocked.
    it.each([
      ["nothing is touched", () => undefined],
      [
        "the read fails",
        () => vi.mocked(oncallService.leaveImpact).mockRejectedValue(new Error("boom")),
      ],
      [
        "on-call is off",
        () => (store.state.zoConfig = { ...savedZoConfig, oncall_enabled: false }),
      ],
    ])("shows the plain confirm when %s", async (_, arrange) => {
      arrange();
      await wrapper.vm.confirmDeleteAction({ email: "cy@example.com" });
      await flushPromises();

      expect(wrapper.vm.confirmDelete).toBe(true);
      expect(note().exists()).toBe(false);
    });
  });

  describe("Bulk Delete ODialog", () => {
    it("opens via openBulkDeleteDialog", async () => {
      wrapper.vm.openBulkDeleteDialog();
      await flushPromises();
      expect(wrapper.vm.confirmBulkDelete).toBe(true);
    });

    it("forwards labels and size to ODialog", async () => {
      wrapper.vm.confirmBulkDelete = true;
      await flushPromises();
      const dialog = wrapper
        .findAllComponents(ODialogStub)
        .find((d: any) => d.props("title") === "Delete Users");
      expect(dialog).toBeTruthy();
      expect(dialog!.props("size")).toBe("sm");
      expect(dialog!.props("primaryButtonLabel")).toBe("OK");
      expect(dialog!.props("primaryButtonVariant")).toBe("destructive");
      expect(dialog!.props("secondaryButtonLabel")).toBe("Cancel");
      expect(dialog!.props("open")).toBe(true);
    });

    it("closes when secondary button is clicked", async () => {
      wrapper.vm.confirmBulkDelete = true;
      await flushPromises();
      const dialog = wrapper
        .findAllComponents(ODialogStub)
        .find((d: any) => d.props("title") === "Delete Users")!;
      await dialog.vm.$emit("click:secondary");
      expect(wrapper.vm.confirmBulkDelete).toBe(false);
    });

    it("invokes bulkDeleteUsers when primary is clicked", async () => {
      wrapper.vm.selectedUsers = [
        { email: "a@example.com", enableDelete: true },
        { email: "b@example.com", enableDelete: true },
      ];
      mockUsersService.bulkDelete.mockResolvedValue({
        data: { successful: ["a@example.com", "b@example.com"], unsuccessful: [] },
      } as any);
      wrapper.vm.confirmBulkDelete = true;
      await flushPromises();
      const dialog = wrapper
        .findAllComponents(ODialogStub)
        .find((d: any) => d.props("title") === "Delete Users")!;
      await dialog.vm.$emit("click:primary");
      await flushPromises();
      expect(mockUsersService.bulkDelete).toHaveBeenCalledWith(
        store.state.selectedOrganization.identifier,
        { ids: ["a@example.com", "b@example.com"] },
      );
      expect(wrapper.vm.confirmBulkDelete).toBe(false);
    });

    it("keeps the opened count while the dialog closes after the delete", async () => {
      wrapper.vm.selectedUsers = [
        { email: "a@example.com", enableDelete: true },
        { email: "b@example.com", enableDelete: true },
      ];
      mockUsersService.bulkDelete.mockResolvedValue({
        data: { successful: ["a@example.com", "b@example.com"], unsuccessful: [] },
      } as any);
      wrapper.vm.openBulkDeleteDialog();
      await flushPromises();
      const dialog = wrapper
        .findAllComponents(ODialogStub)
        .find((d: any) => d.props("title") === "Delete Users")!;
      await dialog.vm.$emit("click:primary");
      await flushPromises();
      expect(wrapper.vm.selectedUsers).toEqual([]);
      expect(dialog.props("open")).toBe(false);
      expect(dialog.text()).toContain("delete 2 users?");
    });
  });

  // ---------------------------------------------------------------------
  // Preserved behavior coverage
  // ---------------------------------------------------------------------
  describe("getRoles", () => {
    it("should fetch roles successfully", async () => {
      const mockRoles = [
        { label: "admin", value: "admin" },
        { label: "member", value: "member" },
      ];
      mockUsersService.getRoles.mockResolvedValue({ data: mockRoles } as any);
      // The mount already warmed this query, so without clearing it the
      // override above would be a cache hit and never reach the service.
      queryClient.clear();

      await wrapper.vm.getRoles();

      expect(mockUsersService.getRoles).toHaveBeenCalledWith(
        store.state.selectedOrganization.identifier,
      );
      expect(wrapper.vm.options).toEqual(mockRoles);
    });

    it("should handle getRoles error gracefully", async () => {
      mockUsersService.getRoles.mockRejectedValue(new Error("API Error"));
      queryClient.clear();

      await expect(wrapper.vm.getRoles()).resolves.toBe(true);
      expect(mockUsersService.getRoles).toHaveBeenCalled();
    });
  });

  describe("getCustomRoles", () => {
    it("should fetch custom roles successfully", async () => {
      mockGetRoles.mockResolvedValue({ data: [{ name: "custom_role" }] } as any);
      await expect(wrapper.vm.getCustomRoles()).resolves.toBeUndefined();
    });

    it("should handle getCustomRoles error", async () => {
      mockGetRoles.mockRejectedValue(new Error("Custom roles error"));
      await expect(wrapper.vm.getCustomRoles()).resolves.toBeUndefined();
    });
  });

  describe("rbac license", () => {
    const savedZoConfig = store.state.zoConfig;

    const mountEnterprise = async (rbac: string) => {
      const config = (await import("@/aws-exports")).default as any;
      config.isEnterprise = "true";
      store.state.zoConfig = { ...savedZoConfig, rbac_enabled: true, features: { rbac } };
      wrapper.unmount();
      queryClient.clear();
      mockGetRoles.mockClear();
      wrapper = mountUser();
      await flushPromises();
    };

    afterEach(async () => {
      const config = (await import("@/aws-exports")).default as any;
      config.isEnterprise = "false";
      store.state.zoConfig = savedZoConfig;
    });

    it("never requests the gated custom roles list while rbac is locked", async () => {
      await mountEnterprise("locked");
      expect(mockGetRoles).not.toHaveBeenCalled();
      expect(wrapper.vm.customRoles).toEqual([]);
    });

    it("loads custom roles once rbac is enabled", async () => {
      mockGetRoles.mockResolvedValue({ data: ["custom_role"] } as any);
      await mountEnterprise("enabled");
      expect(mockGetRoles).toHaveBeenCalledWith(store.state.selectedOrganization.identifier);
      expect(wrapper.vm.customRoles).toEqual(["custom_role"]);
    });
  });

  describe("getInvitedMembers", () => {
    it("should fetch invited members successfully", async () => {
      const mockInvitedMembers = [{ email: "invited@example.com", status: "pending" }];
      mockUsersService.invitedUsers.mockResolvedValue({
        status: 200,
        data: mockInvitedMembers,
      } as any);

      const result = await wrapper.vm.getInvitedMembers();

      expect(mockUsersService.invitedUsers).toHaveBeenCalledWith(
        store.state.selectedOrganization.identifier,
      );
      expect(result).toEqual(mockInvitedMembers);
    });

    it("should return empty array for non-200 status", async () => {
      mockUsersService.invitedUsers.mockResolvedValue({ status: 404, data: null } as any);
      const result = await wrapper.vm.getInvitedMembers();
      expect(result).toEqual([]);
    });

    it("should handle getInvitedMembers error", async () => {
      mockUsersService.invitedUsers.mockRejectedValue(new Error("Fetch error"));
      await expect(wrapper.vm.getInvitedMembers()).rejects.toEqual([]);
    });
  });

  describe("getOrgMembers", () => {
    it("should fetch organization members successfully", async () => {
      const mockUsers = [
        {
          email: "user1@example.com",
          first_name: "User",
          last_name: "One",
          role: "admin",
          is_external: false,
        },
        {
          email: "user2@example.com",
          first_name: "User",
          last_name: "Two",
          role: "member",
          is_external: false,
        },
      ];
      mockUsersService.orgUsers.mockResolvedValue({ data: { data: mockUsers } } as any);
      mockUsersService.invitedUsers.mockResolvedValue({ status: 200, data: [] } as any);

      await wrapper.vm.getOrgMembers(true);
      await flushPromises();

      expect(mockUsersService.orgUsers).toHaveBeenCalledWith(
        store.state.selectedOrganization.identifier,
      );
      expect(wrapper.vm.usersState.users).toHaveLength(2);
    });

    it("should handle current user identification", async () => {
      const mockUsers = [
        {
          email: store.state.userInfo.email,
          first_name: "Current",
          last_name: "User",
          role: "admin",
          is_external: false,
        },
      ];
      mockUsersService.orgUsers.mockResolvedValue({ data: { data: mockUsers } } as any);

      await wrapper.vm.getOrgMembers(true);

      expect(wrapper.vm.currentUserRole).toBe("admin");
      expect(wrapper.vm.isCurrentUserInternal).toBe(true);
    });

    it("should handle getOrgMembers error", async () => {
      mockUsersService.orgUsers.mockRejectedValue(new Error("Fetch error"));
      await expect(wrapper.vm.getOrgMembers(true)).rejects.toBe(false);
    });
  });

  describe("shouldAllowEdit", () => {
    it("should allow root users to edit themselves only", () => {
      const rootUser = { email: store.state.userInfo.email, role: "root" };
      const otherRootUser = { email: "other@example.com", role: "root" };

      expect(wrapper.vm.shouldAllowEdit(rootUser)).toBe(true);
      expect(wrapper.vm.shouldAllowEdit(otherRootUser)).toBe(false);
    });

    it("should allow editing for non-root users", () => {
      expect(wrapper.vm.shouldAllowEdit({ email: "a@example.com", role: "admin" })).toBe(true);
      expect(wrapper.vm.shouldAllowEdit({ email: "b@example.com", role: "member" })).toBe(true);
    });

    describe("shouldAllowEdit — cloud mode", () => {
      // config is imported from "@/aws-exports" which is mocked as a mutable object.
      // We flip config.isCloud to "true" for each cloud test and restore it in afterEach.
      let config: any;

      beforeEach(async () => {
        config = (await import("@/aws-exports")).default;
        config.isCloud = "true";
      });

      afterEach(() => {
        config.isCloud = "false";
      });

      it("returns false when the current user tries to edit themselves on cloud", () => {
        // Arrange — user email matches store.state.userInfo.email ("example@gmail.com")
        const selfUser = { email: "example@gmail.com", role: "admin" };

        // Act
        const result = wrapper.vm.shouldAllowEdit(selfUser);

        // Assert
        expect(result).toBe(false);
      });

      it("returns true when editing another non-root user on cloud", () => {
        // Arrange
        const otherUser = { email: "other@example.com", role: "member" };

        // Act
        const result = wrapper.vm.shouldAllowEdit(otherUser);

        // Assert
        expect(result).toBe(true);
      });

      it("returns true for root self-edit on cloud because root check fires before cloud check", () => {
        // Arrange — root user whose email matches the logged-in user
        const selfRootUser = { email: "example@gmail.com", role: "root" };

        // Act
        const result = wrapper.vm.shouldAllowEdit(selfRootUser);

        // Assert — root self-edit always allowed regardless of cloud flag
        expect(result).toBe(true);
      });

      it("performs case-insensitive email comparison on cloud — mixed-case self email returns false", () => {
        // Arrange — same address as "example@gmail.com" but different casing
        const selfUserMixedCase = { email: "Example@Gmail.com", role: "admin" };

        // Act
        const result = wrapper.vm.shouldAllowEdit(selfUserMixedCase);

        // Assert — treated as same user, editing blocked
        expect(result).toBe(false);
      });
    });
  });

  describe("shouldAllowChangeRole", () => {
    it("should not allow role change for root users", () => {
      wrapper.vm.currentUserRole = "admin";
      expect(wrapper.vm.shouldAllowChangeRole({ email: "root@example.com", role: "root" })).toBe(
        false,
      );
    });

    it("should allow role change for non-root users when current user is admin", () => {
      wrapper.vm.currentUserRole = "admin";
      expect(
        wrapper.vm.shouldAllowChangeRole({ email: "member@example.com", role: "member" }),
      ).toBe(true);
    });

    it("should not allow logged in user to change their own role", () => {
      wrapper.vm.currentUserRole = "admin";
      expect(
        wrapper.vm.shouldAllowChangeRole({
          email: store.state.userInfo.email,
          role: "admin",
          isLoggedinUser: true,
        }),
      ).toBe(false);
    });
  });

  describe("shouldAllowDelete", () => {
    it("should not allow deleting root users", () => {
      wrapper.vm.currentUserRole = "admin";
      expect(wrapper.vm.shouldAllowDelete({ email: "root@example.com", role: "root" })).toBe(false);
    });

    it("should not allow users to delete themselves", () => {
      wrapper.vm.currentUserRole = "admin";
      wrapper.vm.isEnterprise = false;
      expect(
        wrapper.vm.shouldAllowDelete({
          email: store.state.userInfo.email,
          role: "admin",
          isLoggedinUser: true,
        }),
      ).toBe(false);
    });

    it("should allow admin to delete non-root users", () => {
      wrapper.vm.currentUserRole = "admin";
      expect(wrapper.vm.shouldAllowDelete({ email: "m@example.com", role: "member" })).toBe(true);
    });
  });

  describe("addUser", () => {
    it("should handle updating existing user", () => {
      const userProps = { row: { email: "test@example.com", role: "admin" } };
      wrapper.vm.addUser(userProps, true);
      expect(wrapper.vm.isUpdated).toBe(true);
      expect(wrapper.vm.selectedUser).toEqual(userProps.row);
      expect(mockAnalytics.track).toHaveBeenCalledWith("Button Click", {
        button: "Actions",
        user_org: store.state.selectedOrganization.identifier,
        page: "Users",
      });
    });

    it("does not reopen the dialog on repaint after a manual edit", async () => {
      vi.useFakeTimers();
      try {
        const org = store.state.selectedOrganization.identifier;
        await router.replace({
          query: {
            ...router.currentRoute.value.query,
            action: "update",
            email: "test@example.com",
          },
        });
        queryClient.setQueryData(userKeys.users(org), [
          {
            email: "test@example.com",
            first_name: "Test",
            last_name: "User",
            role: "viewer",
            is_external: false,
          },
        ]);
        wrapper.vm.addUser({ row: { email: "test@example.com", role: "viewer" } }, true);
        await vi.advanceTimersByTimeAsync(150);
        expect(wrapper.vm.showAddUserDialog).toBe(true);

        // Save closes the dialog; a repaint while ?email= lingers must not reopen it.
        wrapper.vm.showAddUserDialog = false;
        await wrapper.vm.getOrgMembers(true);
        await vi.advanceTimersByTimeAsync(200);
        expect(wrapper.vm.showAddUserDialog).toBe(false);
      } finally {
        vi.useRealTimers();
        await router.replace({ query: {} });
      }
    });
  });

  describe("addRoutePush", () => {
    it("should navigate to update user route", () => {
      const pushSpy = vi.spyOn(router, "push").mockImplementation(() => Promise.resolve());

      wrapper.vm.addRoutePush({ email: "test@example.com", role: "admin" });

      expect(pushSpy).toHaveBeenCalledWith({
        name: "users",
        query: {
          action: "update",
          org_identifier: store.state.selectedOrganization.identifier,
          email: "test@example.com",
        },
      });
    });

    it("should navigate to add user route", () => {
      const pushSpy = vi.spyOn(router, "push").mockImplementation(() => Promise.resolve());

      wrapper.vm.addRoutePush({});

      expect(pushSpy).toHaveBeenCalledWith({
        name: "users",
        query: {
          action: "add",
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
    });

    it("opens a row's editor once when its own edit link lands", async () => {
      sharedUsersState.users = [{ email: "test@example.com", role: "admin" }];
      // The first visit loads the lazy route; a warm one lands well inside the open timer.
      await router.push({ name: "users", query: {} });
      const pushSpy = vi.spyOn(router, "push").mockImplementation(() => Promise.resolve());
      mockAnalytics.track.mockClear();
      wrapper.vm.addRoutePush({ email: "test@example.com", role: "admin" });
      pushSpy.mockRestore();
      // The link addRoutePush wrote lands before the 100 ms open timer fires.
      await router.push({ name: "users", query: { action: "update", email: "test@example.com" } });
      await new Promise((r) => setTimeout(r, 150));
      expect(wrapper.vm.showAddUserDialog).toBe(true);
      expect(mockAnalytics.track).toHaveBeenCalledTimes(1);
      await router.replace({ query: {} });
    });
  });

  describe("Invite flow", () => {
    let config: any;

    const mountAs = async (role: string, cloud = "true") => {
      config.isCloud = cloud;
      mockUsersService.orgUsers.mockResolvedValue({
        data: {
          data: [
            { email: "example@gmail.com", first_name: "Me", last_name: "", role },
            { email: "member@example.com", first_name: "M", last_name: "", role: "viewer" },
          ],
        },
      } as any);
      queryClient.clear();
      wrapper.unmount();
      wrapper = mountUser();
      await flushPromises();
    };

    // OTable holds its skeleton for a 50ms minimum before the empty slot can render.
    const settleTable = async () => {
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 60));
      await flushPromises();
    };

    beforeEach(async () => {
      config = (await import("@/aws-exports")).default;
    });

    afterEach(() => {
      config.isCloud = "false";
    });

    it("shows the Invite members button to a Cloud admin instead of New user", async () => {
      await mountAs("admin");
      expect(wrapper.find('[data-test="invite-members-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="add-basic-user"]').exists()).toBe(false);
      expect(wrapper.find(".invite-members-dialog-stub").exists()).toBe(true);
    });

    it("hides the Invite members button from a Cloud non-admin", async () => {
      await mountAs("viewer");
      expect(wrapper.find('[data-test="invite-members-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="add-basic-user"]').exists()).toBe(false);
    });

    it("keeps New user and no invite dialog outside Cloud", async () => {
      await mountAs("admin", "false");
      expect(wrapper.find('[data-test="add-basic-user"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="invite-members-btn"]').exists()).toBe(false);
      expect(wrapper.find(".invite-members-dialog-stub").exists()).toBe(false);
    });

    it("opens the dialog with no prefilled email from the button", async () => {
      await mountAs("admin");
      await wrapper.find('[data-test="invite-members-btn"]').trigger("click");
      const dialog = wrapper.find(".invite-members-dialog-stub");
      expect(dialog.attributes("data-open")).toBe("true");
      expect(dialog.attributes("data-initial-email")).toBe("");
    });

    it("routes the Cloud add flow (empty state + shortcut) to the invite dialog", async () => {
      await mountAs("admin");
      const pushSpy = vi.spyOn(router, "push").mockImplementation(() => Promise.resolve());
      wrapper.vm.openAddFlow();
      expect(wrapper.vm.showInviteDialog).toBe(true);
      expect(pushSpy).not.toHaveBeenCalled();
    });

    it("opens neither Add-user nor Invite for a Cloud non-admin", async () => {
      await mountAs("viewer");
      const pushSpy = vi.spyOn(router, "push").mockImplementation(() => Promise.resolve());
      wrapper.vm.openAddFlow();
      expect(wrapper.vm.showInviteDialog).toBe(false);
      expect(wrapper.vm.showAddUserDialog).toBe(false);
      expect(pushSpy).not.toHaveBeenCalled();
    });

    it("keeps addRoutePush for the add flow outside Cloud", async () => {
      await mountAs("admin", "false");
      const pushSpy = vi.spyOn(router, "push").mockImplementation(() => Promise.resolve());
      wrapper.vm.openAddFlow();
      expect(wrapper.vm.showInviteDialog).toBe(false);
      expect(pushSpy).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ action: "add" }) }),
      );
    });

    it("offers a search that is one non-member email as an invite (lowercased)", async () => {
      await mountAs("admin");
      wrapper.vm.filterQuery = "  New@Example.com ";
      expect(wrapper.vm.searchInviteEmail).toBe("new@example.com");
    });

    it("does not offer an invite for a member, a non-email or several emails", async () => {
      await mountAs("admin");
      wrapper.vm.filterQuery = "Member@Example.com";
      expect(wrapper.vm.searchInviteEmail).toBe("");
      wrapper.vm.filterQuery = "new";
      expect(wrapper.vm.searchInviteEmail).toBe("");
      wrapper.vm.filterQuery = "a@example.com, b@example.com";
      expect(wrapper.vm.searchInviteEmail).toBe("");
    });

    it("does not offer an invite to a non-admin or outside Cloud", async () => {
      await mountAs("viewer");
      wrapper.vm.filterQuery = "new@example.com";
      expect(wrapper.vm.searchInviteEmail).toBe("");

      await mountAs("admin", "false");
      wrapper.vm.filterQuery = "new@example.com";
      expect(wrapper.vm.searchInviteEmail).toBe("");
    });

    it("renders the invite action in the empty state and opens the dialog prefilled", async () => {
      await mountAs("admin");
      wrapper.vm.filterQuery = "new@example.com";
      await settleTable();

      const invite = wrapper.find('[data-test="user-list-invite-searched-email"]');
      expect(invite.exists()).toBe(true);
      expect(invite.text()).toContain("Invite new@example.com");
      expect(wrapper.find('[data-test="user-list-clear-filters"]').exists()).toBe(true);

      await invite.trigger("click");
      const dialog = wrapper.find(".invite-members-dialog-stub");
      expect(dialog.attributes("data-open")).toBe("true");
      expect(dialog.attributes("data-initial-email")).toBe("new@example.com");
    });

    it("keeps only Clear filters in the empty state when the search is not an email", async () => {
      await mountAs("admin");
      wrapper.vm.filterQuery = "nobody";
      await settleTable();

      expect(wrapper.find('[data-test="o2-empty-state"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="user-list-invite-searched-email"]').exists()).toBe(false);
    });

    it("clears search and role filter from the custom Clear filters card", async () => {
      await mountAs("admin");
      wrapper.vm.filterQuery = "new@example.com";
      wrapper.vm.roleFilters = ["viewer"];
      await settleTable();

      await wrapper.find('[data-test="user-list-clear-filters"]').trigger("click");
      expect(wrapper.vm.filterQuery).toBe("");
      expect(wrapper.vm.roleFilters).toEqual([]);
    });

    it("refreshes the members list after an invite is sent", async () => {
      await mountAs("admin");
      mockUsersService.orgUsers.mockClear();
      wrapper.findComponent({ name: "InviteMembersDialog" }).vm.$emit("inviteSent");
      await flushPromises();
      expect(mockUsersService.orgUsers).toHaveBeenCalled();
    });
  });

  describe("fetchUserGroups", () => {
    it("should fetch and update user groups", async () => {
      mockUsersService.getUserGroups.mockResolvedValue({
        data: ["group1", "group2"],
      } as any);
      wrapper.vm.usersState.users = [{ email: "test@example.com" }];

      await wrapper.vm.fetchUserGroups("test@example.com");

      expect(mockUsersService.getUserGroups).toHaveBeenCalledWith(
        store.state.selectedOrganization.identifier,
        "test@example.com",
      );
      expect(wrapper.vm.usersState.users[0].user_groups).toBe("group1, group2");
    });
  });

  describe("fetchUserRoles", () => {
    it("should fetch and update user roles", async () => {
      mockUsersService.getUserRoles.mockResolvedValue({
        data: ["role1", "role2"],
      } as any);
      wrapper.vm.usersState.users = [{ email: "test@example.com" }];

      await wrapper.vm.fetchUserRoles("test@example.com");

      expect(mockUsersService.getUserRoles).toHaveBeenCalledWith(
        store.state.selectedOrganization.identifier,
        "test@example.com",
      );
      expect(wrapper.vm.usersState.users[0].user_roles).toBe("role1, role2");
    });
  });

  describe("updateMember", () => {
    it("should refresh member list on successful update", async () => {
      wrapper.vm.showUpdateUserDialog = true;
      await wrapper.vm.updateMember({ data: { success: true } });
      expect(wrapper.vm.showUpdateUserDialog).toBe(false);
    });

    it("should not refresh if no data provided", async () => {
      wrapper.vm.showUpdateUserDialog = true;
      await wrapper.vm.updateMember({});
      // Dialog state remains unchanged when there is no data payload
      expect(wrapper.vm.showUpdateUserDialog).toBe(true);
    });
  });

  describe("AddUser dialog dismissal (#15546)", () => {
    it("clears action/email from the URL when the dialog is cancelled", async () => {
      const replaceSpy = vi.spyOn(router, "replace").mockImplementation(() => Promise.resolve());
      wrapper.vm.showAddUserDialog = true;
      await flushPromises();

      wrapper.findComponent(AddUserStub).vm.$emit("update:open", false);
      await flushPromises();

      expect(wrapper.vm.showAddUserDialog).toBe(false);
      expect(replaceSpy).toHaveBeenCalledWith({
        name: "users",
        query: { org_identifier: store.state.selectedOrganization.identifier },
      });
      replaceSpy.mockRestore();
    });

    it("drops a pending open timer when the form is hidden", async () => {
      const replaceSpy = vi.spyOn(router, "replace").mockImplementation(() => Promise.resolve());
      wrapper.vm.addUser({ row: { email: "test@example.com" } }, true);
      wrapper.vm.hideForm();
      await new Promise((r) => setTimeout(r, 150));

      expect(wrapper.vm.showAddUserDialog).toBe(false);
      replaceSpy.mockRestore();
    });

    it("does not reopen the edit dialog when it was cancelled while the page was still loading", async () => {
      sharedUsersState.users = [];
      queryClient.clear();
      let resolveRoles: (v: any) => void = () => {};
      mockUsersService.getRoles.mockReturnValue(new Promise((r) => (resolveRoles = r)) as any);
      await router.push({
        name: "users",
        query: {
          action: "update",
          email: "test@example.com",
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
      const late = mountUser();
      await flushPromises();

      late.findComponent(AddUserStub).vm.$emit("update:open", false);
      // The real router's replace settles asynchronously, so wait for the URL rather than one flush.
      await vi.waitFor(() => expect(router.currentRoute.value.query.action).toBeUndefined());

      resolveRoles({ data: [{ label: "admin", value: "admin" }] });
      await flushPromises();
      await new Promise((r) => setTimeout(r, 150));

      expect((late.vm as any).showAddUserDialog).toBe(false);
      late.unmount();
    });
  });

  describe("hideForm", () => {
    it("should hide add user dialog and navigate", () => {
      const replaceSpy = vi.spyOn(router, "replace").mockImplementation(() => Promise.resolve());
      wrapper.vm.showAddUserDialog = true;

      wrapper.vm.hideForm();

      expect(wrapper.vm.showAddUserDialog).toBe(false);
      expect(replaceSpy).toHaveBeenCalledWith({
        name: "users",
        query: { org_identifier: store.state.selectedOrganization.identifier },
      });
    });
  });

  describe("addMember", () => {
    const added = { email: "new@example.com", organization: "test" };
    it.each([
      [{ code: 200 }, added, "User added successfully.", "success"],
      [
        { code: 200, existing_sso_account: true },
        added,
        enLocale.iam.user.userAddedExistingSso,
        "warning",
      ],
      [
        { code: 200 },
        { ...added, first_name: "Priya", signs_in_with_sso: true },
        enLocale.iam.user.userAddedSso.replace("{name}", "Priya"),
        "success",
      ],
    ])("should handle successful user creation %o %o", async (res, data, message, variant) => {
      const pushSpy = vi.spyOn(router, "push").mockImplementation(() => Promise.resolve());
      const replaceSpy = vi.spyOn(router, "replace").mockImplementation(() => Promise.resolve());
      dismissAll();

      await wrapper.vm.addMember(res, data, "created");

      expect(wrapper.vm.showAddUserDialog).toBe(false);
      expect(pushSpy).toHaveBeenCalled();
      expect(replaceSpy).toHaveBeenCalled();
      expect(toastRecords.map((r) => [r.message, r.variant])).toContainEqual([message, variant]);
    });

    it("should handle successful user update", async () => {
      const pushSpy = vi.spyOn(router, "push").mockImplementation(() => Promise.resolve());

      await wrapper.vm.addMember(
        { code: 200 },
        { email: "updated@example.com", organization: "test" },
        "updated",
      );

      expect(pushSpy).toHaveBeenCalled();
    });

    it("should handle unsuccessful response", async () => {
      const replaceSpy = vi.spyOn(router, "replace").mockImplementation(() => Promise.resolve());

      await wrapper.vm.addMember({ code: 400 }, { email: "failed@example.com" }, "created");

      expect(wrapper.vm.showAddUserDialog).toBe(false);
      expect(replaceSpy).toHaveBeenCalled();
    });
  });

  describe("deleteUser", () => {
    it("should delete user successfully", async () => {
      mockUsersService.delete.mockResolvedValue({ data: { code: 200 } } as any);
      await wrapper.vm.deleteUser();
      expect(mockUsersService.delete).toHaveBeenCalledWith(
        store.state.selectedOrganization.identifier,
        "",
      );
    });

    it("should handle delete user error", async () => {
      mockUsersService.delete.mockRejectedValue({ response: { status: 500 } });
      await wrapper.vm.deleteUser();
      expect(mockUsersService.delete).toHaveBeenCalled();
    });

    it("should handle 403 error silently", async () => {
      mockUsersService.delete.mockRejectedValue({ response: { status: 403 } });
      await wrapper.vm.deleteUser();
      expect(mockUsersService.delete).toHaveBeenCalled();
    });

    it("should set confirmDelete to false before calling service", async () => {
      wrapper.vm.confirmDelete = true;
      await wrapper.vm.deleteUser();
      expect(wrapper.vm.confirmDelete).toBe(false);
    });
  });

  describe("revokeInvite", () => {
    it("should set confirmRevoke to false before calling service", async () => {
      wrapper.vm.confirmRevoke = true;
      await wrapper.vm.revokeInvite();
      expect(wrapper.vm.confirmRevoke).toBe(false);
      expect(mockOrganizationsService.revoke_invite).toHaveBeenCalled();
    });

    it("tracks invite_revoked with no properties once the revoke succeeds", async () => {
      await wrapper.vm.revokeInvite();
      await flushPromises();
      expect(mockAnalytics.track).toHaveBeenCalledWith("invite_revoked");
      expect(mockAnalytics.track).not.toHaveBeenCalledWith("Button Click", expect.anything());
    });

    it("should handle revokeInvite error", async () => {
      mockOrganizationsService.revoke_invite.mockRejectedValue({
        response: { data: { message: "fail" } },
      });
      await wrapper.vm.revokeInvite();
      expect(mockOrganizationsService.revoke_invite).toHaveBeenCalled();
    });
  });

  describe("bulkDeleteUsers", () => {
    it("should call bulkDelete with selected user emails", async () => {
      wrapper.vm.selectedUsers = [
        { email: "a@example.com", enableDelete: true },
        { email: "b@example.com", enableDelete: true },
      ];
      mockUsersService.bulkDelete.mockResolvedValue({
        data: { successful: ["a@example.com", "b@example.com"], unsuccessful: [] },
      } as any);

      await wrapper.vm.bulkDeleteUsers();

      expect(mockUsersService.bulkDelete).toHaveBeenCalledWith(
        store.state.selectedOrganization.identifier,
        { ids: ["a@example.com", "b@example.com"] },
      );
      expect(wrapper.vm.confirmBulkDelete).toBe(false);
    });

    it("should handle partial success response", async () => {
      wrapper.vm.selectedUsers = [
        { email: "a@example.com", enableDelete: true },
        { email: "b@example.com", enableDelete: true },
      ];
      mockUsersService.bulkDelete.mockResolvedValue({
        data: { successful: ["a@example.com"], unsuccessful: ["b@example.com"] },
      } as any);

      await wrapper.vm.bulkDeleteUsers();

      expect(wrapper.vm.confirmBulkDelete).toBe(false);
    });

    it("should handle all unsuccessful response", async () => {
      wrapper.vm.selectedUsers = [{ email: "a@example.com", enableDelete: true }];
      mockUsersService.bulkDelete.mockResolvedValue({
        data: { successful: [], unsuccessful: ["a@example.com"] },
      } as any);

      await wrapper.vm.bulkDeleteUsers();

      expect(wrapper.vm.confirmBulkDelete).toBe(false);
    });

    it("should handle bulkDelete error", async () => {
      wrapper.vm.selectedUsers = [{ email: "a@example.com", enableDelete: true }];
      mockUsersService.bulkDelete.mockRejectedValue({
        response: { status: 500, data: { message: "boom" } },
      });

      await wrapper.vm.bulkDeleteUsers();

      expect(mockUsersService.bulkDelete).toHaveBeenCalled();
    });

    it("deletes regular users and blocks domain-mapped users in separate calls", async () => {
      wrapper.vm.selectedUsers = [
        { email: "a@example.com", enableDelete: true },
        { email: "b@acme.com", enableDelete: true, isDomainMapped: true },
      ];
      mockOrganizationsService.get_organization_settings.mockResolvedValue({
        data: { data: { domain_management_config: { domains: [], blocked_emails: [] } } },
      } as any);
      mockOrganizationsService.post_organization_settings.mockResolvedValue({ data: {} } as any);
      mockUsersService.bulkDelete.mockImplementation(
        async (_org: string, { ids }: { ids: string[] }) =>
          ({ data: { successful: ids, unsuccessful: [] } }) as any,
      );

      await wrapper.vm.bulkDeleteUsers();

      const org = store.state.selectedOrganization.identifier;
      expect(mockUsersService.bulkDelete).toHaveBeenCalledWith(org, { ids: ["a@example.com"] });
      expect(mockUsersService.bulkDelete).toHaveBeenCalledWith(org, { ids: ["b@acme.com"] });
      expect(mockOrganizationsService.post_organization_settings).toHaveBeenCalledWith(
        org,
        expect.objectContaining({
          domain_management_config: expect.objectContaining({ blocked_emails: ["b@acme.com"] }),
        }),
      );
    });

    it("does not remove domain-mapped users when the block write fails", async () => {
      wrapper.vm.selectedUsers = [
        { email: "b@acme.com", enableDelete: true, isDomainMapped: true },
      ];
      mockOrganizationsService.get_organization_settings.mockRejectedValue(
        new Error("settings down"),
      );

      await wrapper.vm.bulkDeleteUsers();

      expect(mockUsersService.bulkDelete).not.toHaveBeenCalled();
    });

    it("should suppress 403 errors", async () => {
      wrapper.vm.selectedUsers = [{ email: "a@example.com", enableDelete: true }];
      mockUsersService.bulkDelete.mockRejectedValue({
        response: { status: 403 },
      });

      await wrapper.vm.bulkDeleteUsers();

      expect(mockUsersService.bulkDelete).toHaveBeenCalled();
    });
  });

  describe("updateUserRole", () => {
    it("should update user role successfully", async () => {
      mockOrganizationsService.update_member_role.mockResolvedValue({ data: {} } as any);

      await wrapper.vm.updateUserRole({
        orgMemberId: "123",
        role: "admin",
        email: "test@example.com",
      });

      expect(mockOrganizationsService.update_member_role).toHaveBeenCalledWith(
        {
          id: 123,
          role: "admin",
          email: "test@example.com",
          organization_id: parseInt(store.state.selectedOrganization.id as any),
        },
        store.state.selectedOrganization.identifier,
      );
      expect(mockAnalytics.track).toHaveBeenCalledWith("Button Click", {
        button: "Update Role",
        user_org: store.state.selectedOrganization.identifier,
        page: "Users",
      });
    });

    it("should handle update role error", async () => {
      mockOrganizationsService.update_member_role.mockRejectedValue(new Error("Update error"));

      await wrapper.vm.updateUserRole({
        orgMemberId: "123",
        role: "admin",
        email: "test@example.com",
      });

      expect(mockOrganizationsService.update_member_role).toHaveBeenCalled();
    });

    it("should handle error members in response", async () => {
      mockOrganizationsService.update_member_role.mockResolvedValue({
        data: { error_members: ["error"] },
      } as any);

      await wrapper.vm.updateUserRole({
        orgMemberId: "123",
        role: "admin",
        email: "test@example.com",
      });

      expect(mockOrganizationsService.update_member_role).toHaveBeenCalled();
    });
  });

  describe("Sign-in methods row action", () => {
    const saved = {
      zoConfig: store.state.zoConfig,
      organizations: store.state.organizations,
      selectedOrganization: store.state.selectedOrganization,
    };
    const savedZoConfig = saved.zoConfig;
    afterEach(() => {
      Object.assign(store.state, saved);
    });

    it("lets self-hosted root open a Native user's failed sign-ins in _meta, never on root's row", async () => {
      store.state.zoConfig = { ...savedZoConfig, sso_enabled: true, meta_org: "_meta" };
      store.state.organizations = [{ id: 1, identifier: "_meta", name: "_meta" }];
      wrapper.vm.currentUserRole = "root";
      const action = wrapper.vm.rowActions.find((a: any) => a.id === "signInMethods");
      const lena = { email: "lena@acme.io", rawEmail: "lena@acme.io", role: "Admin" };
      expect(action.visible(lena)).toBe(true);
      expect(action.visible({ ...lena, role: "Root" })).toBe(false);
      expect(action.visible({ ...lena, status: "pending" })).toBe(false);
      const pushSpy = vi.spyOn(router, "push").mockImplementation(() => Promise.resolve());
      action.onSelect(lena);
      expect(pushSpy).toHaveBeenCalledWith({
        name: "domainManagement",
        query: { view: "refused", q: "lena@acme.io", org_identifier: "_meta" },
      });
      expect(store.state.selectedOrganization.identifier, "the page needs _meta selected").toBe(
        "_meta",
      );
      wrapper.vm.currentUserRole = "admin";
      expect(action.visible(lena), "only root speaks for every domain").toBe(false);
    });
  });

  describe("Enterprise and Cloud Features", () => {
    it("should handle enterprise role-change permissions", () => {
      wrapper.vm.isEnterprise = true;
      wrapper.vm.isCurrentUserInternal = true;
      wrapper.vm.currentUserRole = "admin";

      const user = { isExternal: false, role: "member", isLoggedinUser: false };
      expect(wrapper.vm.shouldAllowChangeRole(user)).toBe(true);
    });

    it("should handle enterprise delete permissions", () => {
      wrapper.vm.isEnterprise = true;
      wrapper.vm.currentUserRole = "admin";
      wrapper.vm.isCurrentUserInternal = true;

      expect(
        wrapper.vm.shouldAllowDelete({
          role: "member",
          email: "other@example.com",
          isExternal: false,
          isLoggedinUser: false,
        }),
      ).toBe(true);
    });
  });

  describe("pa gap fixes: user list test ids (P8)", () => {
    it("P8-R4: the edit actions' test ids carry a row index, never the email", async () => {
      const OTableRows = {
        props: ["data", "rowActions"],
        template: `<div><div v-for="(row, i) in data" :key="i"><i v-for="action in rowActions" :key="action.id" :data-test="action.dataTest(row, i)" /></div></div>`,
      };
      const w = mount(User, {
        global: {
          provide: { store },
          plugins: [i18n, router, store],
          stubs: {
            ODialog: ODialogStub,
            AddUser: AddUserStub,
            OTable: OTableRows,
            OIcon: { template: "<i />" },
          },
        },
      });
      await flushPromises();
      const ids = w
        .findAll("[data-test]")
        .map((el) => el.attributes("data-test") ?? "")
        .filter((id) => id.startsWith("edit-basic-user-"));
      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids) {
        expect(id).not.toContain("test@example.com");
        expect(id).toMatch(/^edit-basic-user-\d+(-menu)?$/);
      }
      w.unmount();
    });
  });
});

describe("User load failure and subtitle", () => {
  let wrapper: any;
  const mockUsers = vi.mocked(usersService);
  beforeEach(() => {
    vi.clearAllMocks();
    sharedUsersState.users = [];
    mockUsers.getRoles.mockResolvedValue({ data: [] } as any);
    mockUsers.invitedUsers.mockResolvedValue({ status: 200, data: [] } as any);
    mockUsers.getAllUserRoles.mockResolvedValue({ data: {} } as any);
    vi.mocked(getRoles).mockResolvedValue({ data: [] } as any);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    wrapper?.unmount();
    resetListViewState();
    dismissAll();
  });

  const presets = () =>
    wrapper.findAllComponents({ name: "OEmptyState" }).map((e: any) => e.props("preset"));

  it("renders load-error, not no-users, when org members fail with 500", async () => {
    mockUsers.orgUsers.mockRejectedValue({
      response: { status: 500, data: { message: "boom" } },
    } as any);
    wrapper = mountUser();
    await flushPromises();
    expect(presets()).toContain("load-error");
    expect(presets()).not.toContain("no-users");
  });

  it("shows the filtered empty state, not load-error, when a refresh fails with rows on screen", async () => {
    mockUsers.orgUsers.mockResolvedValue({
      data: { data: [{ email: "a@example.com", role: "admin", is_external: false }] },
    } as any);
    wrapper = mountUser();
    await flushPromises();
    mockUsers.orgUsers.mockRejectedValue({ response: { status: 500 } } as any);
    await wrapper.vm.refreshUsers().catch(() => {});
    wrapper.vm.filterQuery = "no-such-user";
    await flushPromises();
    expect(presets()).not.toContain("load-error");
    expect(presets()).toContain("no-users");
  });

  it("still loads role options when the first member load fails", async () => {
    mockUsers.orgUsers.mockRejectedValue({ response: { status: 500 } } as any);
    wrapper = mountUser();
    await flushPromises();
    expect(mockUsers.getRoles).toHaveBeenCalled();
  });

  it("does not render load-error on 403", async () => {
    mockUsers.orgUsers.mockRejectedValue({
      response: { status: 403, data: { message: "no" } },
    } as any);
    wrapper = mountUser();
    await flushPromises();
    expect(presets()).not.toContain("load-error");
    expect(wrapper.find('[data-test="o2-table-forbidden"]').exists()).toBe(true);
  });

  it.each([
    ["empty label", { label: "", identifier: "acme" }],
    ["no label", { identifier: "acme" }],
  ])("subtitle falls back to the identifier with %s", async (_n, org) => {
    mockUsers.orgUsers.mockResolvedValue({ data: { data: [] } } as any);
    const prev = store.state.selectedOrganization;
    store.state.selectedOrganization = org as any;
    try {
      wrapper = mountUser();
      await flushPromises();
      expect(wrapper.text()).toContain("acme");
      expect(wrapper.text()).not.toContain(" to .");
    } finally {
      store.state.selectedOrganization = prev;
    }
  });
});
