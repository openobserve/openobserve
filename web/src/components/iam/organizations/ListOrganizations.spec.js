import { mount, flushPromises } from "@vue/test-utils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resetListViewState } from "@/composables/useListViewState";
import { createRouter, createMemoryHistory } from "vue-router";
import { createStore } from "vuex";
import logsModule from "@/stores/logs";
import streamsModule from "@/stores/streams";
import i18n from "@/locales";
import ListOrganizations from "./ListOrganizations.vue";
import organizationsService from "@/services/organizations";
import config from "@/aws-exports";
import OTable from "@/lib/core/Table/OTable.vue";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { orgCreatePending } from "@/utils/orgScopedRoutes";

// Mock the organizations service
vi.mock("@/services/organizations", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn(),
      // getOrganizations() sources the list from the _meta admin endpoint (so it can
      // surface status / deleted_at); resurrect_org + delete_org are used by row actions.
      get_admin_org: vi.fn(),
      resurrect_org: vi.fn(),
      delete_org: vi.fn(),
    },
  });
});

vi.mock("@/lib/forms/SaveBar/useLeaveGuard", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, confirmLeave: vi.fn(actual.confirmLeave) };
});

// Mock product analytics
vi.mock("@/services/product_analytics", () => ({
  default: {
    track: vi.fn(),
  },
}));

// Mock config
vi.mock("@/aws-exports", () => ({
  default: {
    isCloud: "false",
  },
}));

// Mock toast (component uses toast() from @/lib/feedback/Toast/useToast)
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: vi.fn(() => vi.fn()),
}));

import { toast } from "@/lib/feedback/Toast/useToast";
import { confirmLeave } from "@/lib/forms/SaveBar/useLeaveGuard";

describe("ListOrganizations", () => {
  let wrapper;
  let router;
  let mockStore;
  let mockOrganizations;

  beforeEach(() => {
    // Reset config to non-cloud for each test (some tests may flip it)
    config.isCloud = "false";

    // Create a new router instance for each test using memory history
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {
          path: "/organizations",
          name: "organizations",
          component: ListOrganizations,
        },
      ],
    });

    // Setup mock store
    mockStore = {
      state: {
        selectedOrganization: {
          identifier: "test-org",
        },
        zoConfig: {
          meta_org: "_meta",
        },
        userInfo: {
          email: "test@example.com",
        },
        theme: "light",
      },
      dispatch: vi.fn(),
      commit: vi.fn(),
    };

    // Setup mock organizations data
    mockOrganizations = {
      data: {
        data: [
          {
            name: "Test Org 1",
            identifier: "test-org-1",
            type: "personal",
            plan: "0",
          },
          {
            name: "Test Org 2",
            identifier: "test-org-2",
            type: "team",
            plan: "1",
          },
        ],
      },
    };

    // Mock the organizations service list method
    organizationsService.list.mockResolvedValue(mockOrganizations);
    organizationsService.delete_org.mockResolvedValue({});

    wrapper = mount(ListOrganizations, {
      global: {
        plugins: [i18n, router],
        provide: {
          store: mockStore,
        },
        stubs: {
          AddUpdateOrganization: {
            name: "AddUpdateOrganization",
            template: '<div class="add-update-organization-stub" v-if="open" />',
            props: ["open", "modelValue"],
            emits: ["update:open", "updated"],
          },
          NoData: true,
        },
      },
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    wrapper.unmount();
    resetListViewState();
  });

  it("keeps the search text when the user comes back to the list", async () => {
    wrapper.vm.filterQuery = "acme";
    const again = mount(ListOrganizations, {
      global: {
        plugins: [i18n, router],
        provide: { store: mockStore },
        stubs: { AddUpdateOrganization: true, NoData: true, OTable: true },
      },
    });
    expect(again.vm.filterQuery).toBe("acme");
    again.unmount();
  });

  describe("Component Initialization", () => {
    it("should mount successfully", () => {
      expect(wrapper.exists()).toBe(true);
    });

    it("should initialize with correct default values", async () => {
      const freshWrapper = mount(ListOrganizations, {
        global: {
          plugins: [i18n, router],
          provide: {
            store: mockStore,
          },
          stubs: {
            AddUpdateOrganization: true,
            NoData: true,
            OTable: true,
          },
        },
      });

      expect(freshWrapper.vm.filterQuery).toBe("");
      // loading is true immediately after mount because getOrganizations() is
      // called synchronously in setup and sets loading=true before the promise resolves
      expect(freshWrapper.vm.loading).toBe(true);
      await flushPromises();
      expect(freshWrapper.vm.loading).toBe(false);
      freshWrapper.unmount();
    });

    it("passes correct pagination and filter props to OTable", () => {
      const otable = wrapper.findComponent(OTable);
      expect(otable.exists()).toBe(true);
      expect(otable.props("pageSize")).toBe(20);
      expect(otable.props("pageSizeOptions")).toEqual([20, 50, 100, 250, 500]);
      expect(otable.props("globalFilter")).toBe("");
    });

    it("should setup columns correctly for non-cloud mode", () => {
      const columns = wrapper.vm.columns;
      // The row index is rendered by OTable's `show-index` prop, so there is no
      // "#" column in the definition. Non-cloud columns are:
      // name, identifier, type, actions = 4
      expect(columns.map((c) => c.id)).toEqual(["name", "identifier", "type", "actions"]);
      expect(columns.map((c) => c.id)).not.toContain("plan");
      expect(columns[columns.length - 1].isAction).toBe(true);
    });

    it("should add plan column when isCloud is true", async () => {
      // Set cloud mode before mounting a fresh wrapper
      config.isCloud = "true";

      const wrapperWithCloud = mount(ListOrganizations, {
        global: {
          plugins: [i18n, router],
          provide: {
            store: {
              ...mockStore,
              state: {
                ...mockStore.state,
              },
            },
          },
          stubs: {
            AddUpdateOrganization: true,
            NoData: true,
            OTable: true,
          },
        },
      });

      await flushPromises();
      // When isCloud is true a "plan" column is inserted before "actions":
      // name, identifier, type, plan, actions = 5
      expect(wrapperWithCloud.vm.columns.map((c) => c.id)).toEqual([
        "name",
        "identifier",
        "type",
        "plan",
        "actions",
      ]);
      wrapperWithCloud.unmount();

      config.isCloud = "false";
    });
  });

  describe("Data Loading", () => {
    it("should load organizations on mount via the user-scoped list endpoint", async () => {
      await flushPromises();
      expect(organizationsService.list).toHaveBeenCalledWith(0, 1000000, "name", false, "");
      expect(organizationsService.get_admin_org).not.toHaveBeenCalled();
      // The user-scoped list feeds the header switcher.
      expect(mockStore.dispatch).toHaveBeenCalledWith("setOrganizations", expect.anything());
    });

    it.each([
      ["cloud", "true"],
      ["off-cloud", "false"],
    ])("should stay user-scoped in the _meta context on %s", async (_label, isCloud) => {
      config.isCloud = isCloud;
      organizationsService.list.mockClear();
      organizationsService.get_admin_org.mockClear();
      organizationsService.list.mockResolvedValue(mockOrganizations);
      mockStore.dispatch.mockClear();
      const metaWrapper = mount(ListOrganizations, {
        global: {
          plugins: [i18n, router],
          provide: {
            store: {
              ...mockStore,
              state: {
                ...mockStore.state,
                selectedOrganization: { identifier: "_meta" },
              },
            },
          },
          stubs: { OTable: true },
        },
      });
      await flushPromises();
      // IAM lists only the user's own orgs: the all-orgs admin endpoint belongs
      // to Settings → Organization Management, never here.
      expect(organizationsService.list).toHaveBeenCalledWith(0, 1000000, "name", false, "");
      expect(organizationsService.get_admin_org).not.toHaveBeenCalled();
      // Always the user-scoped list, so it always feeds the header switcher.
      expect(mockStore.dispatch).toHaveBeenCalledWith("setOrganizations", expect.anything());
      metaWrapper.unmount();
      config.isCloud = "false";
    });

    it("should transform organization data correctly", async () => {
      await flushPromises();
      expect(wrapper.vm.organizations[0].name).toBe("Test Org 1");
      expect(wrapper.vm.organizations[1].type).toBe("Team");
    });

    it("should load organizations into the local list", async () => {
      await flushPromises();
      expect(wrapper.vm.organizations).toHaveLength(mockOrganizations.data.data.length);
      expect(wrapper.vm.organizations[0].identifier).toBe(
        mockOrganizations.data.data[0].identifier,
      );
    });

    it("should handle loading state correctly", async () => {
      // After initial mount and flushPromises, loading should be false
      await flushPromises();
      expect(wrapper.vm.loading).toBe(false);
      // Calling getOrganizations() sets loading=true synchronously
      wrapper.vm.getOrganizations();
      expect(wrapper.vm.loading).toBe(true);
      await flushPromises();
      expect(wrapper.vm.loading).toBe(false);
    });

    it("should format billing plans correctly", async () => {
      await flushPromises();
      expect(wrapper.vm.organizations[0].plan).toBe("Free");
      expect(wrapper.vm.organizations[1].plan).toBe("Pay as you go");
    });

    it("should fall back to '-' for unknown billing plan values", async () => {
      organizationsService.list.mockResolvedValueOnce({
        data: {
          data: [
            { name: "Unknown Plan Org", identifier: "unknown-org", type: "enterprise", plan: "99" },
          ],
        },
      });
      await wrapper.vm.getOrganizations();
      await flushPromises();
      expect(wrapper.vm.organizations[0].plan).toBe("-");
    });
  });

  describe("Search and Filtering", () => {
    it("should bind filterQuery to search input and pass to OTable as global-filter", async () => {
      // The filterQuery is bound via v-model to OInput and passed to OTable as :global-filter
      const otable = wrapper.findComponent(OTable);
      expect(otable.exists()).toBe(true);

      // Initially empty filter
      expect(otable.props("globalFilter")).toBe("");

      // Update filterQuery (this is what typing in the search box does)
      wrapper.vm.filterQuery = "Test Org 1";
      await wrapper.vm.$nextTick();

      // OTable should receive the updated global-filter prop
      expect(otable.props("globalFilter")).toBe("Test Org 1");
    });

    it("should pass empty global-filter to OTable when filterQuery is empty", async () => {
      wrapper.vm.filterQuery = "";
      await wrapper.vm.$nextTick();

      const otable = wrapper.findComponent(OTable);
      expect(otable.props("globalFilter")).toBe("");
    });
  });

  describe("Route Action Handling", () => {
    it("opens dialog with populated data when route action is update via watcher", async () => {
      await router.push({
        path: "/organizations",
        query: {
          action: "update",
          to_be_updated_org_id: "org-update-1",
          to_be_updated_org_name: "Updated Org Name",
        },
      });
      await flushPromises();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.showAddOrganizationDialog).toBe(true);
      expect(wrapper.vm.toBeUpdatedOrganization.id).toBe("org-update-1");
      expect(wrapper.vm.toBeUpdatedOrganization.name).toBe("Updated Org Name");
    });

    it.skip("opens dialog on mount when route has action=add", async () => {
      // Push the route before mounting so onMounted sees it
      await router.push({ path: "/organizations", query: { action: "add" } });
      await router.isReady();

      const freshWrapper = mount(ListOrganizations, {
        global: {
          plugins: [i18n, router],
          provide: { store: mockStore },
          stubs: { AddUpdateOrganization: true, NoData: true, OTable: true },
        },
      });
      await flushPromises();

      // onMounted should open the dialog
      expect(freshWrapper.vm.showAddOrganizationDialog).toBe(true);
      freshWrapper.unmount();
    });

    it("opens dialog with populated data on mount when route has action=update", async () => {
      // Push the route before mounting so onMounted sees it
      await router.push({
        path: "/organizations",
        query: {
          action: "update",
          to_be_updated_org_id: "mount-org-id",
          to_be_updated_org_name: "Mount Org Name",
        },
      });
      await router.isReady();

      const freshWrapper = mount(ListOrganizations, {
        global: {
          plugins: [i18n, router],
          provide: { store: mockStore },
          stubs: { AddUpdateOrganization: true, NoData: true, OTable: true },
        },
      });
      await flushPromises();

      expect(freshWrapper.vm.showAddOrganizationDialog).toBe(true);
      expect(freshWrapper.vm.toBeUpdatedOrganization.id).toBe("mount-org-id");
      expect(freshWrapper.vm.toBeUpdatedOrganization.name).toBe("Mount Org Name");
      freshWrapper.unmount();
    });
  });

  describe("Add Organization Dialog", () => {
    it("should open add organization dialog", async () => {
      await router.push("/organizations");
      await flushPromises();

      await wrapper.vm.addOrganization();
      await flushPromises();

      expect(router.currentRoute.value.query).toEqual({
        action: "add",
        org_identifier: "test-org",
      });
    });

    it("should track add organization button click", async () => {
      await router.push("/organizations");
      await flushPromises();

      const mockEvent = {
        target: {
          innerText: "Add Organization",
        },
      };
      await wrapper.vm.addOrganization(mockEvent);
      await flushPromises();

      expect(router.currentRoute.value.query.action).toBe("add");
    });

    it("should hide add organization dialog", async () => {
      await router.push({
        path: "/organizations",
        query: { action: "add", org_identifier: "test-org" },
      });
      await flushPromises();

      await wrapper.vm.hideAddOrgDialog();
      await flushPromises();

      expect(router.currentRoute.value.query).toEqual({
        org_identifier: "test-org",
      });
    });

    it("should handle dialog state on route change", async () => {
      await router.push({
        path: "/organizations",
        query: { action: "add" },
      });
      await flushPromises();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.showAddOrganizationDialog).toBe(true);
    });

    it("should render AddUpdateOrganization with v-model:open bound to showAddOrganizationDialog", async () => {
      wrapper.vm.showAddOrganizationDialog = true;
      await flushPromises();
      await wrapper.vm.$nextTick();

      const addUpdate = wrapper.findComponent({ name: "AddUpdateOrganization" });
      expect(addUpdate.exists()).toBe(true);
      expect(addUpdate.props("open")).toBe(true);
    });

    it("should close dialog when AddUpdateOrganization emits update:open false", async () => {
      await router.push("/organizations");
      await flushPromises();
      wrapper.vm.showAddOrganizationDialog = true;
      await flushPromises();
      await wrapper.vm.$nextTick();

      const addUpdate = wrapper.findComponent({ name: "AddUpdateOrganization" });
      expect(addUpdate.exists()).toBe(true);

      await addUpdate.vm.$emit("update:open", false);
      await flushPromises();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.showAddOrganizationDialog).toBe(false);
    });

    it("should refresh organization list when AddUpdateOrganization emits updated", async () => {
      wrapper.vm.showAddOrganizationDialog = true;
      await flushPromises();
      await wrapper.vm.$nextTick();

      const addUpdate = wrapper.findComponent({ name: "AddUpdateOrganization" });
      expect(addUpdate.exists()).toBe(true);

      organizationsService.list.mockClear();
      await addUpdate.vm.$emit("updated");
      await flushPromises();

      expect(organizationsService.list).toHaveBeenCalled();
      expect(wrapper.vm.showAddOrganizationDialog).toBe(false);
    });

    it("keeps dialog open when onDrawerOpenChange is called with true", async () => {
      wrapper.vm.showAddOrganizationDialog = true;
      await wrapper.vm.$nextTick();

      wrapper.vm.onDrawerOpenChange(true);

      expect(wrapper.vm.showAddOrganizationDialog).toBe(true);
    });
  });

  describe("Organization Updates", () => {
    it("should handle successful organization addition", async () => {
      await router.push("/organizations");
      await flushPromises();

      await wrapper.vm.updateOrganizationList();
      await flushPromises();

      expect(router.currentRoute.value.name).toBe("organizations");
      expect(wrapper.vm.showAddOrganizationDialog).toBe(false);
    });

    it("should refresh organization list after update", async () => {
      const spy = vi.spyOn(wrapper.vm, "getOrganizations");
      await wrapper.vm.updateOrganizationList();
      expect(spy).toHaveBeenCalled();
    });

    it("should show success notification on organization update", async () => {
      // Clear previous toast calls from getOrganizations on mount
      toast.mockClear();

      await wrapper.vm.updateOrganizationList();

      // updateOrganizationList calls toast() for success notification
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "success",
          message: "Organization added successfully.",
        }),
      );
    });

    it("should show updated message when isUpdated is true", async () => {
      // Set toBeUpdatedOrganization.id to a non-empty string so isUpdated === true
      wrapper.vm.toBeUpdatedOrganization = { id: "existing-org-id", name: "", identifier: "" };
      toast.mockClear();

      await wrapper.vm.updateOrganizationList();

      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "success",
          message: "Organization updated successfully.",
        }),
      );
    });
  });

  describe("Organization Management Methods", () => {
    it("should set dialog state when inviteTeam is called", () => {
      const props = {
        row: { id: "1", name: "Test Org", role: "admin", identifier: "test-org-1" },
      };

      wrapper.vm.inviteTeam(props);

      expect(wrapper.vm.organization).toEqual({
        id: "1",
        name: "Test Org",
        role: "admin",
        identifier: "test-org-1",
        member_lists: [],
      });
      expect(wrapper.vm.showJoinOrganizationDialog).toBe(true);
    });

    it("should close join dialog and show toast when joinOrganization is called", () => {
      wrapper.vm.showJoinOrganizationDialog = true;
      toast.mockClear();

      wrapper.vm.joinOrganization();

      expect(wrapper.vm.showJoinOrganizationDialog).toBe(false);
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "success",
          message: "Request completed successfully.",
          timeout: 5000,
        }),
      );
    });

    it("should copy API key to clipboard when copyAPIKey is called", async () => {
      wrapper.vm.organizationAPIKey = "test-api-key-123";

      wrapper.vm.copyAPIKey();
      await flushPromises();

      expect(navigator.clipboard.writeText).toHaveBeenCalledWith("test-api-key-123");
    });

    it("names the organization and uses a destructive button in the delete confirm", async () => {
      const { currentDialog, handleCancel } = useConfirmDialog();
      const pending = wrapper.vm.deleteOrganization({ name: "Acme", identifier: "acme" });
      await flushPromises();

      expect(currentDialog.value).toMatchObject({
        messageKeypath: "iam.listOrganizations.deleteConfirm",
        messageName: "Acme",
        confirmVariant: "destructive",
      });
      handleCancel();
      await pending;
      expect(organizationsService.delete_org).not.toHaveBeenCalled();
    });
  });

  describe("Switching organizations", () => {
    const rowOf = (name) => wrapper.findAll("tbody tr").find((row) => row.text().includes(name));

    beforeEach(async () => {
      mockStore.state.organizations = mockOrganizations.data.data;
      mockStore.state.selectedOrganization.identifier = "test-org-1";
      await wrapper.vm.getOrganizations();
      await flushPromises();
      mockStore.dispatch.mockClear();
    });

    it("does not switch when a name or a row is clicked", async () => {
      const row = rowOf("Test Org 2");
      const nameCell = row.findAll("td").find((cell) => cell.text().includes("Test Org 2"));
      expect(nameCell.find("a, button").exists()).toBe(false);

      await nameCell.trigger("click");
      await row.trigger("click");

      expect(mockStore.dispatch).not.toHaveBeenCalledWith(
        "setSelectedOrganization",
        expect.anything(),
      );
    });

    it("switches to the row's organization from its Switch action", async () => {
      await rowOf("Test Org 2").find('[data-test="organization-switch"]').trigger("click");

      expect(mockStore.dispatch).toHaveBeenCalledWith(
        "setSelectedOrganization",
        expect.objectContaining({ identifier: "test-org-2" }),
      );
    });

    it("drops the cached Logs search of the organization being left", async () => {
      const store = createStore({
        state: { ...mockStore.state, organizationData: { isDataIngested: true } },
        mutations: { select: (state, org) => (state.selectedOrganization = org) },
        actions: {
          setSelectedOrganization: ({ commit }, org) => commit("select", org),
          setIsDataIngested: () => {},
        },
        modules: { logs: logsModule, streams: streamsModule },
      });
      store.dispatch("logs/setLogs", { organizationIdentifier: "test-org-1" });
      store.dispatch("logs/setIsInitialized", true);
      const list = mount(ListOrganizations, {
        global: {
          plugins: [i18n, router],
          provide: { store },
          stubs: { AddUpdateOrganization: true, NoData: true },
        },
      });
      await flushPromises();

      const row = list.findAll("tbody tr").find((tr) => tr.text().includes("Test Org 2"));
      await row.find('[data-test="organization-switch"]').trigger("click");

      expect(store.state.selectedOrganization.identifier).toBe("test-org-2");
      expect(store.state.logs).toEqual({ logs: {}, isInitialized: false });
      list.unmount();
    });

    it("tags the current organization and gives it no Switch action", () => {
      const current = rowOf("Test Org 1");
      expect(current.find('[data-test="organization-current-tag"]').exists()).toBe(true);
      expect(current.find('[data-test="organization-switch"]').exists()).toBe(false);
      expect(wrapper.findAll('[data-test="organization-current-tag"]')).toHaveLength(1);
    });
  });

  describe("Error Handling", () => {
    it("should handle empty organization list", async () => {
      organizationsService.list.mockResolvedValueOnce({ data: { data: [] } });
      await wrapper.vm.getOrganizations();
      await flushPromises();
      expect(wrapper.vm.organizations).toHaveLength(0);
    });

    it("should transform the 10th org row correctly in a large list", async () => {
      // Generate 12 orgs; the row index is now rendered by OTable's `show-index`
      // prop, so the transformed data no longer carries a "#" field. Assert the
      // mapped fields for the 10th item instead.
      const largeOrgs = Array.from({ length: 12 }, (_, i) => ({
        name: `Org ${i + 1}`,
        identifier: `org-${i + 1}`,
        type: "team",
        plan: "0",
      }));

      organizationsService.list.mockResolvedValueOnce({
        data: { data: largeOrgs },
      });

      await wrapper.vm.getOrganizations();
      await flushPromises();

      expect(wrapper.vm.organizations).toHaveLength(12);
      // The transformation maps type via convertToTitleCase and plan "0" → "Free".
      expect(wrapper.vm.organizations[9]).toMatchObject({
        name: "Org 10",
        identifier: "org-10",
        type: "Team",
        plan: "Free",
      });
      // No "#" field is added by the component anymore.
      expect(wrapper.vm.organizations[9]["#"]).toBeUndefined();
    });
  });

  describe("Edge Cases", () => {
    it("falls back to empty string when update route lacks to_be_updated_org_name", async () => {
      await router.push({
        path: "/organizations",
        query: { action: "update" }, // no to_be_updated_org_id or to_be_updated_org_name
      });
      await flushPromises();
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.showAddOrganizationDialog).toBe(true);
      // Falls back to empty string via || ""
      expect(wrapper.vm.toBeUpdatedOrganization.name).toBe("");
      expect(wrapper.vm.toBeUpdatedOrganization.id).toBe("");
    });

    it("renameOrganization opens the edit dialog and updates the route", async () => {
      const row = { name: "Test Org", identifier: "org-rename-1" };
      await router.push("/organizations");

      expect(() => wrapper.vm.renameOrganization(row)).not.toThrow();
      await flushPromises();

      expect(wrapper.vm.showAddOrganizationDialog).toBe(true);
      expect(wrapper.vm.toBeUpdatedOrganization).toEqual({
        id: "org-rename-1",
        name: "Test Org",
        identifier: "org-rename-1",
      });
      expect(router.currentRoute.value.query).toEqual({
        action: "update",
        org_identifier: "test-org",
        to_be_updated_org_id: "org-rename-1",
        to_be_updated_org_name: "Test Org",
      });
    });
  });
  describe("Create from the org switcher", () => {
    const mountList = () =>
      mount(ListOrganizations, {
        global: {
          plugins: [i18n, router],
          provide: { store: mockStore },
          stubs: { AddUpdateOrganization: true, NoData: true },
        },
      });

    afterEach(() => {
      orgCreatePending.value = false;
    });

    it("F1 opens the create dialog on mount when the flag is set, and clears it", async () => {
      orgCreatePending.value = true;
      const list = mountList();
      await flushPromises();
      expect(list.vm.showAddOrganizationDialog).toBe(true);
      expect(list.vm.toBeUpdatedOrganization.id).toBe("");
      expect(orgCreatePending.value).toBe(false);
      list.unmount();
    });

    it("F1 opens the dialog in place when the flag is set while mounted", async () => {
      await router.push({ path: "/organizations", query: { org_identifier: "test-org" } });
      await flushPromises();
      wrapper.vm.toBeUpdatedOrganization = { id: "stale", name: "Stale", identifier: "stale" };
      orgCreatePending.value = true;
      await flushPromises();
      expect(wrapper.vm.showAddOrganizationDialog).toBe(true);
      expect(wrapper.vm.toBeUpdatedOrganization.id).toBe("");
      expect(orgCreatePending.value).toBe(false);
      expect(router.currentRoute.value.query).toEqual({ org_identifier: "test-org" });
    });

    it("F2 a reload of action=add with the flag clear stays on the list", async () => {
      await router.push({ path: "/organizations", query: { action: "add" } });
      await flushPromises();
      const list = mountList();
      await flushPromises();
      expect(list.vm.showAddOrganizationDialog).toBe(false);
      list.unmount();
    });

    it("F4 the create toast offers to switch to the new org", async () => {
      mockStore.state.organizations = mockOrganizations.data.data;
      toast.mockClear();
      await wrapper.vm.updateOrganizationList("test-org-2", "Test Org 2");
      await flushPromises();
      const { action, title, message, timeout } = toast.mock.calls.at(-1)[0];
      expect(message).toBe("Test Org 2 is ready to use.\nID: test-org-2");
      expect(timeout).toBe(10000);
      expect(title).toBe("Organization created");
      expect(action).toMatchObject({
        label: "Switch to Test Org 2",
        dataTest: "organization-created-toast-switch",
      });
      mockStore.dispatch.mockClear();
      await action.handler();
      expect(mockStore.dispatch).toHaveBeenCalledWith(
        "setSelectedOrganization",
        expect.objectContaining({ identifier: "test-org-2" }),
      );
    });

    it("F4 a switch clicked before the list reload lands waits for it", async () => {
      mockStore.state.organizations = mockOrganizations.data.data;
      const created = { name: "Brand new", identifier: "brand-new", type: "custom", plan: "0" };
      let resolveList;
      organizationsService.list.mockReturnValueOnce(new Promise((r) => (resolveList = r)));
      mockStore.dispatch.mockImplementation((name, payload) => {
        if (name === "setOrganizations") mockStore.state.organizations = payload;
      });
      toast.mockClear();
      wrapper.vm.updateOrganizationList("brand-new");
      const { action } = toast.mock.calls.at(-1)[0];

      const pending = action.handler();
      await flushPromises();
      expect(mockStore.dispatch).not.toHaveBeenCalledWith(
        "setSelectedOrganization",
        expect.anything(),
      );

      resolveList({ data: { data: [...mockOrganizations.data.data, created] } });
      await pending;
      expect(mockStore.dispatch).toHaveBeenCalledWith(
        "setSelectedOrganization",
        expect.objectContaining({ identifier: "brand-new" }),
      );
    });

    const createdToastAction = async (identifier, name) => {
      mockStore.state.organizations = mockOrganizations.data.data;
      toast.mockClear();
      wrapper.vm.updateOrganizationList(identifier, name);
      await flushPromises();
      mockStore.dispatch.mockClear();
      return toast.mock.calls.at(-1)[0];
    };

    it("C1 asks the leave guard first and does not switch when the user keeps editing", async () => {
      const { action } = await createdToastAction("test-org-2", "Test Org 2");
      vi.mocked(confirmLeave).mockResolvedValueOnce(false);
      await action.handler();
      expect(confirmLeave).toHaveBeenCalled();
      expect(mockStore.dispatch).not.toHaveBeenCalledWith(
        "setSelectedOrganization",
        expect.anything(),
      );
    });

    it("F7 a second click while a switch waits does nothing more", async () => {
      const { action } = await createdToastAction("test-org-2", "Test Org 2");
      await Promise.all([action.handler(), action.handler()]);
      const switches = mockStore.dispatch.mock.calls.filter(
        ([name]) => name === "setSelectedOrganization",
      );
      expect(switches).toHaveLength(1);
    });

    it("F13 a newer toast's switch wins over an older one still waiting for its reload", async () => {
      const a = { name: "Org A", identifier: "org-a", type: "custom", plan: "0" };
      const b = { name: "Org B", identifier: "org-b", type: "custom", plan: "0" };
      let resolveA;
      organizationsService.list
        .mockReturnValueOnce(new Promise((r) => (resolveA = r)))
        .mockResolvedValueOnce({ data: { data: [...mockOrganizations.data.data, a, b] } });
      mockStore.state.organizations = mockOrganizations.data.data;
      mockStore.dispatch.mockImplementation((name, payload) => {
        if (name === "setOrganizations") mockStore.state.organizations = payload;
      });
      toast.mockClear();
      wrapper.vm.updateOrganizationList("org-a", "Org A");
      const actionA = toast.mock.calls.at(-1)[0].action;
      wrapper.vm.updateOrganizationList("org-b", "Org B");
      const actionB = toast.mock.calls.at(-1)[0].action;
      await flushPromises();
      mockStore.dispatch.mockClear();

      const pendingA = actionA.handler();
      await actionB.handler();
      resolveA({ data: { data: [...mockOrganizations.data.data, a, b] } });
      await pendingA;
      const switches = mockStore.dispatch.mock.calls.filter(
        ([name]) => name === "setSelectedOrganization",
      );
      expect(switches.map(([, org]) => org.identifier)).toEqual(["org-b"]);
    });

    it("F7 does not switch once the user has left the organizations page", async () => {
      router.addRoute({
        path: "/elsewhere",
        name: "elsewhere",
        component: { template: "<div />" },
      });
      const { action } = await createdToastAction("test-org-2", "Test Org 2");
      await router.push("/elsewhere");
      await action.handler();
      expect(mockStore.dispatch).not.toHaveBeenCalledWith(
        "setSelectedOrganization",
        expect.anything(),
      );
      expect(router.currentRoute.value.name).toBe("elsewhere");
    });

    it("C2 puts each org's name and identifier in its own toast message", async () => {
      const first = await createdToastAction("test-org-1", "Test Org 1");
      const second = await createdToastAction("test-org-2", "Test Org 2");
      expect(first.title).toBe(second.title);
      expect(first.message).toBe("Test Org 1 is ready to use.\nID: test-org-1");
      expect(second.message).toBe("Test Org 2 is ready to use.\nID: test-org-2");
    });

    it("C4 keeps two creates with the same name apart by identifier", async () => {
      const first = await createdToastAction("acme", "Acme");
      const second = await createdToastAction("acme_2", "Acme");
      expect(first.message).not.toBe(second.message);
    });

    it("F4 says so when the new org is still missing after the reload", async () => {
      mockStore.state.organizations = mockOrganizations.data.data;
      organizationsService.list.mockRejectedValueOnce(new Error("network"));
      toast.mockClear();
      wrapper.vm.updateOrganizationList("brand-new");
      await flushPromises();
      const { action } = toast.mock.calls.at(-1)[0];
      await action.handler();
      expect(toast).toHaveBeenLastCalledWith(
        expect.objectContaining({
          variant: "error",
          message:
            "The new organization is not in the list yet. Refresh the list and switch from its row.",
        }),
      );
    });

    it("F4 the rename toast has no switch action", async () => {
      wrapper.vm.toBeUpdatedOrganization = { id: "test-org-2", name: "", identifier: "" };
      toast.mockClear();
      await wrapper.vm.updateOrganizationList();
      expect(toast.mock.calls.at(-1)[0].action).toBeUndefined();
    });
  });

  describe("create access", () => {
    const mountPage = async () => {
      const w = mount(ListOrganizations, {
        global: {
          plugins: [i18n, router],
          provide: { store: mockStore },
          stubs: { AddUpdateOrganization: true, NoData: true },
        },
      });
      await flushPromises();
      return w;
    };

    it("gates the add button when the list read is refused", async () => {
      organizationsService.list.mockRejectedValue({ response: { status: 403 } });
      const w = await mountPage();
      const gated = w.findAllComponents({ name: "AccessGatedButton" });
      expect(gated.length).toBeGreaterThanOrEqual(1);
      gated.forEach((b) => expect(b.props("forbidden")).toBe(true));
      w.unmount();
    });

    it("leaves it enabled when the list loads", async () => {
      const w = await mountPage();
      const gated = w.findAllComponents({ name: "AccessGatedButton" });
      expect(gated.length).toBeGreaterThanOrEqual(1);
      gated.forEach((b) => expect(b.props("forbidden")).not.toBe(true));
      w.unmount();
    });
  });
});
