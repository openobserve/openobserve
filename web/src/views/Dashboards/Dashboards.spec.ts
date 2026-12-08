import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CancelledError } from "@tanstack/vue-query";
import { shallowMount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";
import Dashboards from "./Dashboards.vue";
import { createStore } from "vuex";
import { createRouter, createWebHistory } from "vue-router";
import { createI18n } from "vue-i18n";

// Mock external dependencies
vi.mock("@/services/dashboards", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      create: vi.fn().mockResolvedValue({}),
      list: vi.fn().mockResolvedValue([]),
    },
  });
});

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

const listReports = vi.hoisted(() => vi.fn());
vi.mock("@/services/reports", () => ({ default: { listByFolderId: listReports } }));
import analytics from "@/services/product_analytics";
import dashboardService from "@/services/dashboards";
import { deleteDashboardById } from "@/utils/commons";
import { resetListViewState, useListViewState } from "@/composables/useListViewState";

vi.mock("@/utils/commons", () => ({
  deleteDashboardById: vi.fn().mockResolvedValue({}),
  deleteFolderById: vi.fn().mockResolvedValue({}),
  getAllDashboards: vi.fn().mockResolvedValue([]),
  getAllDashboardsByFolderId: vi.fn().mockResolvedValue([]),
  loadDashboardsByFolderId: vi.fn().mockResolvedValue(undefined),
  getDashboard: vi.fn().mockResolvedValue({}),
  getFoldersList: vi.fn().mockImplementation((store) => {
    // Mock implementation that populates the store's folders
    store.state.organizationData.folders = [
      { folderId: "default", name: "Default" },
      { folderId: "folder1", name: "Folder 1" },
      { folderId: "folder2", name: "Folder 2" },
    ];
    return Promise.resolve();
  }),
  moveModuleToAnotherFolder: vi.fn().mockResolvedValue({}),
  evictDashboardsFromCache: vi.fn(),
}));

const notifications = vi.hoisted(() => ({ showErrorNotification: vi.fn() }));
vi.mock("@/composables/useNotifications", () => ({
  default: () => ({
    showPositiveNotification: vi.fn(),
    showErrorNotification: notifications.showErrorNotification,
  }),
}));

vi.mock("@/composables/useLoading", () => ({
  useLoading: vi.fn((fn) => ({
    execute: fn,
    loading: { value: false },
  })),
}));

vi.mock("@/utils/dashboard/convertDashboardSchemaVersion", () => ({
  convertDashboardSchemaVersion: vi.fn((dashboard) => dashboard),
}));

// Settings v2 KV backend for the home pin + per-user favorites — mocked so
// mount-time loads and favorite toggles never hit the network.
vi.mock("@/services/settings", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getSetting: vi.fn().mockResolvedValue({ data: null }),
      listSettings: vi.fn().mockResolvedValue({ data: {} }),
      setOrgSetting: vi.fn().mockResolvedValue({}),
      setUserSetting: vi.fn().mockResolvedValue({}),
      deleteOrgSetting: vi.fn().mockResolvedValue({}),
      deleteUserSetting: vi.fn().mockResolvedValue({}),
    },
  });
});

import settingsService from "@/services/settings";
import * as commons from "@/utils/commons";
import { useFavoriteDashboards } from "@/composables/useFavoriteDashboards";
import { useHomeDashboard } from "@/composables/useHomeDashboard";
import { dismissAll, toastRecords } from "@/lib/feedback/Toast/useToast";
import { gt } from "@/types/i18n";

// Mock DOM methods to prevent errors from missing DOM APIs
Object.defineProperty(Element.prototype, "removeAttribute", {
  writable: true,
  value: vi.fn(),
});

Object.defineProperty(Element.prototype, "setAttribute", {
  writable: true,
  value: vi.fn(),
});

Object.defineProperty(Element.prototype, "getAttribute", {
  writable: true,
  value: vi.fn().mockReturnValue(""),
});

Object.defineProperty(Element.prototype, "insertBefore", {
  writable: true,
  value: vi.fn(),
});

Object.defineProperty(Element.prototype, "appendChild", {
  writable: true,
  value: vi.fn(),
});

Object.defineProperty(Element.prototype, "removeChild", {
  writable: true,
  value: vi.fn(),
});

Object.defineProperty(Element.prototype, "addEventListener", {
  writable: true,
  value: vi.fn(),
});

Object.defineProperty(Element.prototype, "removeEventListener", {
  writable: true,
  value: vi.fn(),
});

Object.defineProperty(Node.prototype, "insertBefore", {
  writable: true,
  value: vi.fn(),
});

Object.defineProperty(Node.prototype, "appendChild", {
  writable: true,
  value: vi.fn(),
});

Object.defineProperty(Node.prototype, "removeChild", {
  writable: true,
  value: vi.fn(),
});

// Create mock store
const createMockStore = () => {
  return createStore({
    state: {
      selectedOrganization: {
        identifier: "test-org",
      },
      userInfo: {
        name: "Test User",
      },
      organizationData: {
        folders: [
          { folderId: "default", name: "Default" },
          { folderId: "folder1", name: "Folder 1" },
          { folderId: "folder2", name: "Folder 2" },
        ],
        allDashboardList: {
          default: [
            {
              dashboardId: "dashboard1",
              title: "Dashboard 1",
              description: "Test dashboard",
              owner: "Test User",
              created: "2023-01-01T00:00:00Z",
            },
          ],
          folder1: [],
        },
      },
    },
    getters: {},
    mutations: {},
    actions: {},
  });
};

// Create mock router
const createMockRouter = () => {
  return createRouter({
    history: createWebHistory(),
    routes: [
      { path: "/dashboards", component: { template: "<div>Dashboard</div>" } },
      { path: "/dashboards/view", component: { template: "<div>View</div>" } },
    ],
  });
};

// Create mock i18n
const createMockI18n = () => {
  return createI18n({
    legacy: false,
    locale: "en",
    messages: {
      en: {
        dashboard: {
          header: "Dashboards",
          search: "Search dashboards",
          searchAcross: "Search across all folders",
          searchSelf: "Search in current folder",
          searchAll: "Search in all folders",
          import: "Import",
          add: "Add Dashboard",
          folderLabel: "Folders",
          newFolderBtnLabel: "New Folder",
          name: "Name",
          identifier: "Identifier",
          description: "Description",
          owner: "Owner",
          created: "Created",
          actions: "Actions",
          folder: "Folder",
          createdashboard: "Create Dashboard",
          updateFolder: "Update Folder",
          newFolder: "New Folder",
          cancel: "Cancel",
          save: "Save",
          deleteDashboardReportsWarning:
            "Deleting also deletes this report: {names} | Deleting also deletes these {count} reports: {names}",
          deleteDashboardReportsWarningMore:
            "Deleting also deletes these {count} reports: {names} and {more} more",
        },
      },
    },
  });
};

// Shared stub configuration used across the suite.
const buildGlobalConfig = (
  store: any,
  router: any,
  i18n: any,
  routeQuery: any = { folder: "default" },
) => ({
  plugins: [store, router, i18n],
  mocks: {
    $route: { query: routeQuery },
  },
  provide: { _q_: { notify: vi.fn(() => vi.fn()), dialog: vi.fn() } },
  stubs: {
    OPageLayout: {
      name: "OPageLayout",
      template:
        '<div data-test-stub="page-layout"><slot name="header" /><slot /><slot name="footer" /></div>',
    },
    OPageHeader: {
      name: "OPageHeader",
      template: '<div data-test-stub="app-page-header"><slot /><slot name="actions" /></div>',
    },
    FolderList: true,
    OTable: {
      name: "OTable",
      template:
        '<div data-test-stub="o-table"><slot name="toolbar" /><slot name="toolbar-trailing" /><slot name="empty" /><slot name="selection-actions" /></div>',
    },
    OEmptyState: true,
    OInput: true,
    ODropdown: true,
    ODropdownItem: true,
    AddDashboardFromGitHub: true,
    OIcon: true,
    // Migrated overlay primitives — preserve props/emits for assertion
    ODrawer: {
      name: "ODrawer",
      props: [
        "open",
        "width",
        "title",
        "subTitle",
        "showClose",
        "persistent",
        "size",
        "primaryButtonLabel",
        "secondaryButtonLabel",
        "neutralButtonLabel",
        "primaryButtonVariant",
        "secondaryButtonVariant",
        "neutralButtonVariant",
        "primaryButtonDisabled",
        "secondaryButtonDisabled",
        "primaryButtonLoading",
      ],
      emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
      template:
        '<div data-test-stub="o-drawer" :data-open="open" :data-title="title"><slot /></div>',
    },
    ODialog: {
      name: "ODialog",
      props: [
        "open",
        "width",
        "title",
        "subTitle",
        "showClose",
        "persistent",
        "size",
        "primaryButtonLabel",
        "secondaryButtonLabel",
        "neutralButtonLabel",
        "formId",
      ],
      emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
      template:
        '<div data-test-stub="o-dialog" :data-open="open" :data-title="title"><slot /></div>',
    },
    AddDashboard: {
      name: "AddDashboard",
      template: '<div data-test-stub="add-dashboard"></div>',
      methods: { submit: vi.fn() },
    },
    AddFolder: {
      name: "AddFolder",
      template: '<div data-test-stub="add-folder"></div>',
      methods: { submit: vi.fn() },
    },
    MoveDashboardToAnotherFolder: {
      name: "MoveDashboardToAnotherFolder",
      props: ["open", "dashboardIds", "activeFolderId"],
      emits: ["update:open", "updated"],
      template: '<div data-test-stub="move-dashboard"></div>',
    },
    ConfirmDialog: true,
    Pagination: true,
    NoData: true,
  },
});

describe("Dashboards.vue", () => {
  let wrapper: any;
  let store: any;
  let router: any;
  let i18n: any;

  beforeEach(() => {
    store = createMockStore();
    router = createMockRouter();
    i18n = createMockI18n();

    // Mock window.document methods
    const mockElement = {
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      getAttribute: vi.fn().mockReturnValue(""),
      insertBefore: vi.fn(),
      appendChild: vi.fn(),
      removeChild: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      click: vi.fn(),
      style: {},
      classList: {
        add: vi.fn(),
        remove: vi.fn(),
        contains: vi.fn().mockReturnValue(false),
      },
      parentNode: null,
      childNodes: [],
    };

    document.createElement = vi.fn().mockReturnValue(mockElement);
    document.body.appendChild = vi.fn();
    document.body.insertBefore = vi.fn();
    document.body.removeChild = vi.fn();

    // Mock AbortController
    global.AbortController = vi.fn(function () {
      return {
        abort: vi.fn(),
        signal: {},
      };
    }) as any;

    // Mock window methods
    Object.defineProperty(window, "getComputedStyle", {
      value: vi.fn().mockReturnValue({
        getPropertyValue: vi.fn().mockReturnValue(""),
      }),
    });
  });

  afterEach(() => {
    if (wrapper) {
      try {
        wrapper.unmount();
      } catch {
        // ignore unmount errors when component failed to initialize
      }
    }
    wrapper = undefined;
    vi.clearAllMocks();
  });

  describe("Component Initialization", () => {
    it("should initialize with default folder when no route query parameter", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n, {}),
      });

      // Wait for component initialization to complete
      await nextTick();
      await nextTick();

      expect(wrapper.exists()).toBe(true);
      expect(wrapper.vm.activeFolderId).toBe("default");
    });

    it("should stop the loading skeleton when the folder list is forbidden", async () => {
      // A 403 folder list used to abort mount before the landing decision ran,
      // leaving the table on its skeleton forever instead of the empty state.
      vi.mocked(commons.getFoldersList).mockRejectedValueOnce(
        Object.assign(new Error("Request failed with status code 403"), {
          response: { status: 403 },
        }),
      );

      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n, {}),
      });

      await nextTick();
      await nextTick();
      await nextTick();

      expect(wrapper.vm.activeFolderId).toBe("default");
      expect(wrapper.vm.loading).toBe(false);
    });

    it("keys the table on the folder so a folder switch shows the skeleton, not the last folder's rows", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      await nextTick();
      const table = () => wrapper.findComponent({ name: "OTable" });
      wrapper.vm.updateActiveFolderId("folder1");
      await nextTick();
      expect(table().vm.$attrs["loading-reset-key"]).toBe("folder1");

      wrapper.vm.updateActiveFolderId("folder2");
      await nextTick();
      expect(table().vm.$attrs["loading-reset-key"]).toBe("folder2");
    });
  });

  // T1.3 (design 4.3/§6): template cards render only on the true "new org" empty state.
  describe("Empty-state template suggestion cards", () => {
    const findCards = () => wrapper.findComponent({ name: "TemplateSuggestionCards" });

    it("renders TemplateSuggestionCards for the default folder with no filter", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      await nextTick();
      await nextTick();
      expect(findCards().exists()).toBe(true);
    });

    it("does not render them in a non-default folder", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n, { folder: "folder1" }),
      });
      await nextTick();
      await nextTick();
      expect(findCards().exists()).toBe(false);
    });

    it("does not render them while a filter query is active", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      await nextTick();
      wrapper.vm.filterQuery = "cpu";
      await nextTick();
      // The cards' own frozen spec pins that this prop suppresses rendering.
      expect(findCards().props("filterQuery")).toBe("cpu");
    });

    it("does not render them on the favorites view", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n, { folder: "__favorites__" }),
      });
      await nextTick();
      await nextTick();
      expect(findCards().exists()).toBe(false);
    });

    it("opens the templates drawer on the cards' open-drawer event", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      await nextTick();
      await nextTick();
      findCards().vm.$emit("open-drawer");
      await nextTick();
      expect(wrapper.vm.showAddDashboardFromGitHub).toBe(true);
    });
  });

  describe("First-data card", () => {
    const findPanel = () => wrapper.findComponent({ name: "FirstDataPanel" });
    const settle = async () => {
      await flushPromises();
      await nextTick();
    };

    it("mounts no card, and so no watcher, while the folder lists dashboards in an org without data", async () => {
      store.state.organizationData.isDataIngested = false;
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      await settle();
      expect(wrapper.vm.loading).toBe(false);
      expect(wrapper.vm.dashboards).toHaveLength(1);
      expect(wrapper.vm.showFirstData).toBe(false);
      expect(findPanel().exists()).toBe(false);
    });

    it("mounts no card in an org with data, even in an empty folder", async () => {
      store.state.organizationData.isDataIngested = true;
      await router.push({ path: "/dashboards", query: { folder: "folder1" } });
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n, { folder: "folder1" }),
      });
      await settle();
      expect(wrapper.vm.loading).toBe(false);
      expect(wrapper.vm.dashboards).toHaveLength(0);
      expect(wrapper.vm.showFirstData).toBe(false);
      expect(findPanel().exists()).toBe(false);
    });
  });

  describe("Table footer", () => {
    it("hands the bulk actions to the table's selection footer", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      await nextTick();
      await nextTick();

      // Read from the component tree: this suite mocks document.createElement, so there is no DOM to query.
      const actions = wrapper
        .findComponent({ name: "OTable" })
        .findAllComponents({ name: "OButton" })
        .map((button: any) => button.vm.$attrs["data-test"]);
      expect(actions).toEqual(
        expect.arrayContaining([
          "dashboard-list-move-across-folders-btn",
          "dashboard-list-export-dashboards-btn",
          "dashboard-list-delete-dashboards-btn",
        ]),
      );
    });
  });

  describe("Favorite dashboards", () => {
    const storeWithTwo = () => {
      const testStore = createMockStore();
      // an org with data: an empty folder mounts no first-data card, and this suite's DOM cannot take new nodes
      testStore.state.organizationData.isDataIngested = true;
      testStore.state.organizationData.allDashboardList = {
        default: [
          {
            dashboardId: "dash1",
            title: "Dashboard 1",
            description: "",
            owner: "",
            created: "2023-01-01T00:00:00Z",
          },
          {
            dashboardId: "dash2",
            title: "Dashboard 2",
            description: "",
            owner: "",
            created: "2023-01-01T00:00:00Z",
          },
        ],
      };
      return testStore;
    };

    beforeEach(() => {
      useFavoriteDashboards().favorites.value = [];
    });

    afterEach(() => {
      // Module-level shared ref — never leak favorites into later mounts,
      // which would flip their favorites-first landing.
      useFavoriteDashboards().favorites.value = [];
    });

    it("shows the selected folder normally, and only favorites in the Favorites view", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await nextTick();
      await nextTick();

      useFavoriteDashboards().favorites.value = [
        { dashboardId: "dash2", folderId: "default", label: "Dashboard 2" },
      ];
      expect(wrapper.vm.dashboards).toHaveLength(2);

      wrapper.vm.updateActiveFolderId("__favorites__");
      await nextTick();

      expect(wrapper.vm.showFavoritesOnly).toBe(true);
      expect(wrapper.vm.dashboards).toHaveLength(1);
      expect(wrapper.vm.dashboards[0].id).toBe("dash2");

      wrapper.vm.updateActiveFolderId("default");
      await nextTick();
      expect(wrapper.vm.showFavoritesOnly).toBe(false);
      expect(wrapper.vm.dashboards).toHaveLength(2);
    });

    it("lists favorites from OTHER folders too — favorites are folder-independent", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await nextTick();
      await nextTick();

      // This favorite lives in folder1 (whose dashboard list is not cached),
      // so the row must come from the stored favorite entry itself.
      useFavoriteDashboards().favorites.value = [
        { dashboardId: "remote1", folderId: "folder1", label: "Remote Dash" },
        { dashboardId: "dash1", folderId: "default", label: "Dashboard 1" },
      ];
      wrapper.vm.updateActiveFolderId("__favorites__");
      await nextTick();

      expect(wrapper.vm.dashboards).toHaveLength(2);
      const remote = wrapper.vm.dashboards.find((r: any) => r.id === "remote1");
      expect(remote).toBeDefined();
      expect(remote.folder_id).toBe("folder1");
      expect(remote.folder).toBe("Folder 1"); // resolved from the folders list
      expect(remote.name).toBe("Remote Dash"); // stored label, folder not cached
      // The cached default-folder favorite is enriched from the store list.
      const local = wrapper.vm.dashboards.find((r: any) => r.id === "dash1");
      expect(local.name).toBe("Dashboard 1");

      // The favorites view shows the folder column, like cross-folder search.
      const columnIds = wrapper.vm.columns.map((c: any) => c.id);
      expect(columnIds).toContain("folder");
    });

    it("TV playlist takes the selected favorites from several folders, in the order they were ticked", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await nextTick();
      await nextTick();
      useFavoriteDashboards().favorites.value = [
        { dashboardId: "remote1", folderId: "folder1", label: "Remote Dash" },
        { dashboardId: "dash1", folderId: "default", label: "Dashboard 1" },
      ];
      wrapper.vm.updateActiveFolderId("__favorites__");
      await nextTick();
      wrapper.vm.selectedIds = ["dash1"];
      wrapper.vm.selectedIds = ["remote1", "dash1"];

      const button = wrapper
        .findAllComponents({ name: "OButton" })
        .find((b: any) => b.vm.$attrs["data-test"] === "dashboard-list-tv-playlist-btn");
      button.vm.$emit("click");
      await nextTick();

      const dialog = wrapper.findComponent({ name: "PlaylistDialog" });
      expect(dialog.props("open")).toBe(true);
      expect(dialog.props("entries")).toEqual([
        { dashboardId: "dash1", folderId: "default", title: "Dashboard 1", folderName: "Default" },
        {
          dashboardId: "remote1",
          folderId: "folder1",
          title: "Remote Dash",
          folderName: "Folder 1",
        },
      ]);
      // Opening the dialog leaves the bulk selection as it was.
      expect(wrapper.vm.selectedIds).toEqual(["remote1", "dash1"]);

      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const push = vi.spyOn(router, "push");
      dialog.vm.$emit("open", {
        org: "default",
        entries: [{ dashboardId: "remote1", folderId: "folder1" }],
        intervalSeconds: 60,
        slideIndex: 0,
        period: "1h",
        theme: "current",
        fit: true,
        timezone: null,
      });
      const [href, target] = open.mock.calls[0];
      expect(target).toBe("_blank");
      const url = new URL(String(href), window.location.origin);
      expect(url.pathname).toBe("/dashboards/tv");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        org_identifier: "default",
        playlist: "remote1:folder1",
        interval: "1m",
        slide: "1",
        period: "1h",
        fit: "true",
      });
      expect(push).not.toHaveBeenCalled();
      open.mockRestore();
    });

    it("selecting a folder exits the favorites view and shows that folder", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await nextTick();
      await nextTick();

      useFavoriteDashboards().favorites.value = [
        { dashboardId: "dash1", folderId: "default", label: "Dashboard 1" },
      ];
      wrapper.vm.updateActiveFolderId("__favorites__");
      await nextTick();
      expect(wrapper.vm.dashboards).toHaveLength(1);

      // A folder click while favorites is on must drop the user into the
      // normal folder view — the view is just another rail location now.
      wrapper.vm.updateActiveFolderId("folder1");
      await nextTick();

      expect(wrapper.vm.showFavoritesOnly).toBe(false);
      expect(wrapper.vm.activeFolderId).toBe("folder1");
    });

    // The component reads the query via useRoute(), so the deep-link tests
    // drive the REAL mock router rather than the $route mock.
    const settle = async () => {
      await nextTick();
      await nextTick();
      await nextTick();
    };

    it("lands on Favorites when the user has favorites and no deep link", async () => {
      useFavoriteDashboards().favorites.value = [
        { dashboardId: "dash1", folderId: "default", label: "Dashboard 1" },
      ];
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await settle();

      expect(wrapper.vm.activeFolderId).toBe("__favorites__");
      expect(wrapper.vm.showFavoritesOnly).toBe(true);
    });

    it("lands on the default folder when there are no favorites", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await settle();

      expect(wrapper.vm.activeFolderId).toBe("default");
    });

    it("stamps the landing folder onto the URL by replacing the entry, so Back leaves the page in one press", async () => {
      await router.push({ path: "/dashboards" });
      const push = vi.spyOn(router, "push");
      const replace = vi.spyOn(router, "replace");
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await settle();

      const stamped = (spy: typeof push) =>
        spy.mock.calls.filter(
          ([to]) => typeof to === "object" && (to as any).query?.folder === "default",
        );
      expect(stamped(replace).length).toBeGreaterThan(0);
      expect(stamped(push)).toHaveLength(0);
    });

    it("still pushes an entry when the user switches folder", async () => {
      await router.push({ path: "/dashboards", query: { folder: "default" } });
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await settle();
      const push = vi.spyOn(router, "push");
      wrapper.vm.updateActiveFolderId("folder1");
      await settle();

      expect(push.mock.calls.some(([to]) => (to as any).query?.folder === "folder1")).toBe(true);
    });

    it("a folder deep link beats the favorites-first landing", async () => {
      useFavoriteDashboards().favorites.value = [
        { dashboardId: "dash1", folderId: "default", label: "Dashboard 1" },
      ];
      await router.push({ path: "/dashboards", query: { folder: "folder1" } });
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await settle();

      expect(wrapper.vm.activeFolderId).toBe("folder1");
      expect(wrapper.vm.showFavoritesOnly).toBe(false);
    });

    it("?folder=default in the URL wins over the favorites-first landing", async () => {
      // getFoldersList always guarantees a "default" folder entry, so it is
      // trusted the same way any other real folder id in the URL already is
      // — e.g. after the dashboard-view back button pushes ?folder=default,
      // or after a reload of that same URL.
      useFavoriteDashboards().favorites.value = [
        { dashboardId: "dash1", folderId: "default", label: "Dashboard 1" },
      ];
      await router.push({ path: "/dashboards", query: { folder: "default" } });
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await settle();

      expect(wrapper.vm.activeFolderId).toBe("default");
    });

    it("ignores folder emissions that arrive before the landing decision", async () => {
      useFavoriteDashboards().favorites.value = [
        { dashboardId: "dash1", folderId: "default", label: "Dashboard 1" },
      ];
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      // FolderList's async init emits "default" before onMounted decides —
      // simulate that immediate emission.
      wrapper.vm.updateActiveFolderId("default");
      await settle();

      expect(wrapper.vm.activeFolderId).toBe("__favorites__");
    });

    it("a Favorites deep link is honored even with zero favorites", async () => {
      await router.push({
        path: "/dashboards",
        query: { folder: "__favorites__" },
      });
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await settle();

      expect(wrapper.vm.activeFolderId).toBe("__favorites__");
    });

    it("restores the page from the URL and keeps it there after the landing decision's own URL sync", async () => {
      await router.push({ path: "/dashboards", query: { folder: "default", page: "3" } });
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await settle();
      await flushPromises();
      await settle();

      expect(wrapper.vm.currentPage).toBe(3);
      // The folder-switch watcher rewrites the URL as part of landing — it must not drop `page` while doing so.
      expect(router.currentRoute.value.query.page).toBe("3");
    });

    it("resets to page 1 and drops page from the URL on a folder switch after landing", async () => {
      await router.push({ path: "/dashboards", query: { folder: "default", page: "3" } });
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(storeWithTwo(), router, i18n),
      });
      await settle();
      await flushPromises();
      await settle();
      expect(wrapper.vm.currentPage).toBe(3);

      wrapper.vm.updateActiveFolderId("folder1");
      await settle();
      await flushPromises();
      await settle();

      expect(wrapper.vm.currentPage).toBe(1);
      expect(router.currentRoute.value.query.folder).toBe("folder1");
      expect(router.currentRoute.value.query.page).toBeUndefined();
    });

    it("toggleFavorite persists the per-user setting resolved to the active folder", async () => {
      const testStore = storeWithTwo();
      (testStore.state.userInfo as any).email = "me@example.com";
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(testStore, router, i18n),
      });
      await nextTick();
      await nextTick();

      await wrapper.vm.toggleFavorite({ id: "dash1", name: "Dashboard 1" });

      expect(settingsService.setUserSetting).toHaveBeenCalledWith(
        "test-org",
        "me@example.com",
        "favorite_dashboards",
        [{ dashboardId: "dash1", folderId: "default", label: "Dashboard 1" }],
        "ui",
      );
      expect(wrapper.vm.isFavorite("dash1")).toBe(true);
    });

    it("toggleFavorite on an existing favorite removes it", async () => {
      const testStore = storeWithTwo();
      (testStore.state.userInfo as any).email = "me@example.com";
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(testStore, router, i18n),
      });
      await nextTick();
      await nextTick();

      useFavoriteDashboards().favorites.value = [
        { dashboardId: "dash1", folderId: "default", label: "Dashboard 1" },
      ];
      await wrapper.vm.toggleFavorite({ id: "dash1", name: "Dashboard 1" });

      expect(wrapper.vm.isFavorite("dash1")).toBe(false);
      expect(settingsService.setUserSetting).toHaveBeenCalledWith(
        "test-org",
        "me@example.com",
        "favorite_dashboards",
        [],
        "ui",
      );
    });
  });

  describe("Delete dialogs", () => {
    it("names the dashboard in the delete dialog with a destructive button", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      wrapper.vm.showDeleteDialogFn({ row: { id: "d1", name: "cpu-overview" } });
      await nextTick();

      const dialog = wrapper
        .findAllComponents({ name: "ConfirmDialog" })
        .find((c: any) => c.vm.$attrs["data-test"] === "dashboard-confirm-dialog");
      expect(dialog.props()).toMatchObject({
        messageKeypath: "dashboard.deleteDashboardConfirmMsg",
        messageName: "cpu-overview",
        okVariant: "destructive",
      });
    });

    const findDialog = (dataTest: string) =>
      wrapper
        .findAllComponents({ name: "ConfirmDialog" })
        .find((c) => c.vm.$attrs["data-test"] === dataTest);

    // The list API returns one row per report and dashboard pair.
    const reportsUsing = (...dashboardIds: string[][]) =>
      listReports.mockResolvedValue({
        data: dashboardIds.flatMap((ids, i) =>
          ids.map((dashboard) => ({
            report_id: `r${i}`,
            name: `report-${i}`,
            dashboards: [{ dashboard, folder: "default" }],
          })),
        ),
      });

    it("names only the first five reports when a dashboard feeds many", async () => {
      reportsUsing(...Array.from({ length: 80 }, () => ["d1"]));
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      await wrapper.vm.showDeleteDialogFn({ row: { id: "d1", name: "cpu-overview" } });
      await flushPromises();

      expect(findDialog("dashboard-confirm-dialog").props("warningMessage")).toBe(
        "Deleting also deletes these 80 reports: report-0, report-1, report-10, report-11, report-12 and 75 more",
      );
    });

    it("lists only the reports left with no dashboard, not those that cover another one", async () => {
      reportsUsing(["d1", "d2"], ["d2"], ["d1"]);
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      wrapper.vm.showDeleteDialogFn({ row: { id: "d1", name: "cpu-overview" } });
      await flushPromises();

      expect(findDialog("dashboard-confirm-dialog").props("warningMessage")).toBe(
        "Deleting also deletes this report: report-2",
      );
    });

    it("shows no reports warning when no report includes the dashboard", async () => {
      reportsUsing(["d2"]);
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      wrapper.vm.showDeleteDialogFn({ row: { id: "d1", name: "cpu-overview" } });
      await flushPromises();

      expect(findDialog("dashboard-confirm-dialog").props("warningMessage")).toBeUndefined();
    });

    it("shows the clicked delete action loading until the reports warning is ready", async () => {
      let resolveReports: (value: { data: [] }) => void = () => {};
      listReports.mockReturnValue(new Promise((resolve) => (resolveReports = resolve)));
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      const opening = wrapper.vm.showDeleteDialogFn({ row: { id: "d1", name: "cpu-overview" } });
      await nextTick();

      expect(wrapper.vm.deleteLoadingId).toBe("d1");
      expect(wrapper.vm.confirmDeleteDialog).toBe(false);
      wrapper.vm.showDeleteDialogFn({ row: { id: "d2", name: "mem-overview" } });
      expect(wrapper.vm.selectedDelete.id).toBe("d1");

      resolveReports({ data: [] });
      await opening;

      expect(wrapper.vm.deleteLoadingId).toBeNull();
      expect(wrapper.vm.confirmDeleteDialog).toBe(true);
    });

    it("shows the bulk delete button loading until the reports warning is ready", async () => {
      let resolveReports: (value: { data: [] }) => void = () => {};
      listReports.mockReturnValue(new Promise((resolve) => (resolveReports = resolve)));
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      const opening = wrapper.vm.openBulkDeleteDialog();
      await nextTick();

      expect(wrapper.vm.bulkDeleteLoading).toBe(true);
      expect(wrapper.vm.confirmBulkDelete).toBe(false);

      resolveReports({ data: [] });
      await opening;

      expect(wrapper.vm.bulkDeleteLoading).toBe(false);
      expect(wrapper.vm.confirmBulkDelete).toBe(true);
    });

    it("opens the delete dialog without the warning when listing reports hangs", async () => {
      listReports.mockReturnValue(new Promise(() => {}));
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const opening = wrapper.vm.showDeleteDialogFn({ row: { id: "d1", name: "cpu-overview" } });
        await vi.advanceTimersByTimeAsync(5000);
        await opening;
      } finally {
        vi.useRealTimers();
      }

      expect(wrapper.vm.confirmDeleteDialog).toBe(true);
      expect(wrapper.vm.deleteLoadingId).toBeNull();
      expect(findDialog("dashboard-confirm-dialog").props("warningMessage")).toBeUndefined();
    });

    it("still opens the delete dialog when reports cannot be listed", async () => {
      listReports.mockRejectedValue({ response: { status: 403 } });
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      await wrapper.vm.showDeleteDialogFn({ row: { id: "d1", name: "cpu-overview" } });

      expect(listReports).toHaveBeenLastCalledWith(
        "test-org",
        undefined,
        undefined,
        undefined,
        undefined,
        { silentForbidden: true },
      );
      expect(wrapper.vm.confirmDeleteDialog).toBe(true);
      expect(findDialog("dashboard-confirm-dialog").props("warningMessage")).toBeUndefined();
    });

    it("names a report once when it covers several dashboards in a bulk delete", async () => {
      reportsUsing(["d3", "d4"], ["d5"]);
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      await flushPromises();
      wrapper.vm.selectedIds = ["d3", "d4"];
      wrapper.vm.openBulkDeleteDialog();
      await flushPromises();

      expect(findDialog("dashboard-confirm-bulk-delete-dialog").props("warningMessage")).toBe(
        "Deleting also deletes this report: report-0",
      );
    });

    it("uses a destructive button in the bulk delete dialog", () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });
      const dialog = wrapper
        .findAllComponents({ name: "ConfirmDialog" })
        .find((c: any) => c.vm.$attrs["data-test"] === "dashboard-confirm-bulk-delete-dialog");
      expect(dialog.props("okVariant")).toBe("destructive");
    });
  });

  describe("List view state persistence", () => {
    const defaults = {
      searchQuery: "",
      filterQuery: "",
      searchAcrossFolders: false,
      sortBy: "",
      sortOrder: "asc" as "asc" | "desc",
      pageSize: 20,
    };

    beforeEach(() => resetListViewState());
    afterEach(() => resetListViewState());

    const settle = async () => {
      await nextTick();
      await nextTick();
      await nextTick();
    };
    const mountSettled = async () => {
      await router.push({ path: "/dashboards", query: { folder: "default" } });
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(createMockStore(), router, i18n),
      });
      await settle();
      await flushPromises();
      await settle();
    };

    it("seeds the search text, sort and page size from the saved view", async () => {
      Object.assign(useListViewState("dashboards", defaults), {
        filterQuery: "cpu",
        sortBy: "title",
        sortOrder: "desc",
        pageSize: 50,
      });
      await mountSettled();

      expect(wrapper.vm.filterQuery).toBe("cpu");
      expect(wrapper.vm.sortBy).toBe("title");
      expect(wrapper.vm.sortOrder).toBe("desc");
      expect(wrapper.vm.pageSize).toBe(50);
    });

    it("keeps a saved cross-folder search through the landing run", async () => {
      Object.assign(useListViewState("dashboards", defaults), {
        searchAcrossFolders: true,
        searchQuery: "cpu",
      });
      await mountSettled();

      expect(wrapper.vm.searchAcrossFolders).toBe(true);
      expect(wrapper.vm.searchQuery).toBe("cpu");
    });

    it("saves search and sort changes into the view state", async () => {
      await mountSettled();

      wrapper.vm.filterQuery = "mem";
      wrapper.vm.sortBy = "created";
      await flushPromises();

      expect(useListViewState("dashboards", defaults)).toMatchObject({
        filterQuery: "mem",
        sortBy: "created",
      });
    });
  });

  // Helper: locate ODialog instances by title prop.
  // Each migrated dialog differs only by title, so this gives us a
  // deterministic, attribute-free lookup against the global stub.
  const findDrawerByTitle = (w: any, title: string) => {
    const drawers = w.findAllComponents({ name: "ODialog" });
    return drawers.find((d: any) => d.props("title") === title);
  };

  describe("ODrawer migration: Add Dashboard drawer", () => {
    it("should open the add dashboard drawer when addDashboard() is invoked", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });

      await nextTick();
      await nextTick();

      wrapper.vm.addDashboard();
      await nextTick();

      const drawer = findDrawerByTitle(wrapper, "Create Dashboard");
      expect(drawer.props("open")).toBe(true);
    });

    it("should close drawer when ODrawer emits click:secondary", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });

      await nextTick();
      await nextTick();

      wrapper.vm.showAddDashboardDialog = true;
      await nextTick();

      const drawer = findDrawerByTitle(wrapper, "Create Dashboard");
      await drawer.vm.$emit("click:secondary");
      await nextTick();

      expect(wrapper.vm.showAddDashboardDialog).toBe(false);
    });
  });

  describe("ODrawer migration: Add/Edit Folder drawer", () => {
    it("should switch drawer title to 'Update Folder' when in edit mode", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });

      await nextTick();
      await nextTick();

      wrapper.vm.editFolder("folder1");
      await nextTick();

      const drawer = findDrawerByTitle(wrapper, "Update Folder");
      expect(drawer).toBeTruthy();
      expect(drawer.props("open")).toBe(true);
    });

    it("should close the folder drawer on click:secondary", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });

      await nextTick();
      await nextTick();

      wrapper.vm.showAddFolderDialog = true;
      await nextTick();

      const drawer = findDrawerByTitle(wrapper, "New Folder");
      await drawer.vm.$emit("click:secondary");
      await nextTick();

      expect(wrapper.vm.showAddFolderDialog).toBe(false);
    });
  });

  describe("Move Dashboard component (v-model:open contract)", () => {
    it("should sync close via update:open emit from MoveDashboardToAnotherFolder", async () => {
      wrapper = shallowMount(Dashboards, {
        global: buildGlobalConfig(store, router, i18n),
      });

      await nextTick();
      await nextTick();

      // Manually open
      wrapper.vm.showMoveDashboardDialog = true;
      await nextTick();

      const move = wrapper.findComponent({ name: "MoveDashboardToAnotherFolder" });
      expect(move.props("open")).toBe(true);

      await move.vm.$emit("update:open", false);
      await nextTick();

      expect(wrapper.vm.showMoveDashboardDialog).toBe(false);
    });
  });

  describe("Home pins", () => {
    const pin = (dashboardId: string, folderId: string) => ({
      dashboardId,
      folderId,
      label: `Pinned ${dashboardId}`,
    });

    const pinsAnswer = (pins: unknown[]) => ({
      data: { home_dashboards: { setting_value: pins } },
    });

    afterEach(() => {
      useHomeDashboard(gt).homeDashboards.value = [];
      vi.mocked(settingsService.listSettings).mockResolvedValue({ data: {} } as any);
      vi.mocked(settingsService.setOrgSetting).mockResolvedValue({} as any);
      dismissAll();
    });

    const mountWithPins = async (...pins: ReturnType<typeof pin>[]) => {
      vi.mocked(settingsService.listSettings).mockResolvedValue(pinsAnswer(pins) as any);
      wrapper = shallowMount(Dashboards, { global: buildGlobalConfig(store, router, i18n) });
      await flushPromises();
      expect(useHomeDashboard(gt).homeDashboards.value).toEqual(pins);
    };

    it("closes the move dialog and leaves the pins to the move itself", async () => {
      await mountWithPins(pin("d1", "B"));

      wrapper.vm.selectedDashboardIdToMove = ["d1"];
      await wrapper.findComponent({ name: "MoveDashboardToAnotherFolder" }).vm.$emit("updated");
      await flushPromises();

      expect(wrapper.vm.showMoveDashboardDialog).toBe(false);
      expect(settingsService.setOrgSetting).not.toHaveBeenCalled();
    });

    it("drops only the deleted dashboard's pin", async () => {
      await mountWithPins(pin("d1", "default"), pin("d2", "default"));
      wrapper.vm.showDeleteDialogFn({ row: { id: "d1", folder_id: "default" } });

      await wrapper.vm.deleteDashboard();
      await flushPromises();

      expect(useHomeDashboard(gt).homeDashboards.value).toEqual([pin("d2", "default")]);
      expect(settingsService.setOrgSetting).toHaveBeenCalledWith(
        "test-org",
        "home_dashboards",
        [pin("d2", "default")],
        "ui",
        undefined,
        { silentForbidden: true },
      );
      expect(notifications.showErrorNotification).not.toHaveBeenCalled();
    });

    it("drops the pins of every dashboard a bulk delete removed, and only those", async () => {
      vi.mocked(dashboardService.bulkDelete).mockResolvedValueOnce({
        data: { successful: ["d1"], unsuccessful: ["d2"] },
      } as any);
      await mountWithPins(pin("d1", "default"), pin("d2", "default"), pin("d3", "default"));
      wrapper.vm.selectedIds = ["d1", "d2"];

      await wrapper.vm.bulkDeleteDashboards();
      await flushPromises();

      expect(useHomeDashboard(gt).homeDashboards.value).toEqual([
        pin("d2", "default"),
        pin("d3", "default"),
      ]);
    });

    describe("the header shortcut", () => {
      const mountShortcut = async (...pins: ReturnType<typeof pin>[]) => {
        vi.mocked(settingsService.listSettings).mockResolvedValue(pinsAnswer(pins) as any);
        const global = buildGlobalConfig(store, router, i18n);
        wrapper = shallowMount(Dashboards, {
          global: {
            ...global,
            stubs: {
              ...global.stubs,
              OPageLayout: {
                name: "OPageLayout",
                template: '<div><slot name="actions-overflow" /></div>',
              },
              OButton: { name: "OButton", template: "<div><slot /></div>" },
              ODropdown: { template: '<div><slot name="trigger" /><slot /></div>' },
              ODropdownItem: {
                name: "ODropdownItem",
                emits: ["select"],
                template: "<div><slot /></div>",
              },
              OTruncatedText: { name: "OTruncatedText", template: "<span><slot /></span>" },
            },
          },
        });
        await flushPromises();
      };
      // This suite fakes document.createElement, so the shortcut is read from the component tree.
      const shortcuts = () =>
        [
          ...wrapper.findAllComponents({ name: "OButton" }),
          ...wrapper.findAllComponents({ name: "ODropdownItem" }),
        ]
          .map((c: any) => c.vm.$attrs["data-test"])
          .filter((id?: string) => id?.startsWith("dashboard-home-shortcut"));

      it("is one button that opens the only pinned dashboard", async () => {
        await mountShortcut(pin("d1", "f1"));
        expect(shortcuts()).toEqual(["dashboard-home-shortcut"]);
      });

      it("lists every pinned dashboard and opens the one picked, in its folder", async () => {
        await mountShortcut(pin("d1", "f1"), pin("d2", "f2"));
        expect(shortcuts()).toEqual([
          "dashboard-home-shortcut",
          "dashboard-home-shortcut-d1",
          "dashboard-home-shortcut-d2",
        ]);
        vi.mocked(commons.getDashboard).mockResolvedValueOnce({ title: "Pinned d2" } as any);
        const push = vi.spyOn(router, "push");

        await wrapper
          .findAllComponents({ name: "ODropdownItem" })
          .find((c: any) => c.vm.$attrs["data-test"] === "dashboard-home-shortcut-d2")
          .vm.$emit("select");
        await flushPromises();

        expect(push).toHaveBeenCalledWith({
          path: "/dashboards/view",
          query: { org_identifier: "test-org", dashboard: "d2", folder: "f2" },
        });
      });

      it("shows each pinned dashboard's name in a truncated text that can reveal it whole", async () => {
        await mountShortcut(pin("d1", "f1"), pin("d2", "f2"));
        // Read from the slot, not the DOM: this suite fakes document.createElement.
        const texts = wrapper.findAllComponents({ name: "OTruncatedText" }).map((c: any) =>
          c.vm.$slots
            .default?.()
            .map((node: any) => node.children)
            .join(""),
        );
        expect(texts).toEqual(expect.arrayContaining(["Pinned d1", "Pinned d2"]));
      });

      it("drops a deleted dashboard's pin for a user who may not save that, without a permission error", async () => {
        // An id no other test pins: once its unpin is refused, this session keeps it hidden.
        await mountShortcut(pin("deleted", "f1"), pin("d2", "f2"));
        vi.mocked(commons.getDashboard).mockRejectedValueOnce({ response: { status: 404 } });
        vi.mocked(settingsService.setOrgSetting).mockRejectedValue({ response: { status: 403 } });
        dismissAll();

        await wrapper
          .findAllComponents({ name: "ODropdownItem" })
          .find((c: any) => c.vm.$attrs["data-test"] === "dashboard-home-shortcut-deleted")
          .vm.$emit("select");
        await flushPromises();

        expect(settingsService.setOrgSetting).toHaveBeenCalledWith(
          "test-org",
          "home_dashboards",
          [pin("d2", "f2")],
          "ui",
          undefined,
          { silentForbidden: true },
        );
        expect(useHomeDashboard(gt).homeDashboards.value).toEqual([pin("d2", "f2")]);
        expect(toastRecords.map((r) => r.message)).toEqual(["dashboard.homePinNotFound"]);
      });
    });
  });

  describe("product analytics", () => {
    const mountDashboards = async () => {
      wrapper = shallowMount(Dashboards, { global: buildGlobalConfig(store, router, i18n) });
      await flushPromises();
    };

    it("tracks dashboard_created once a duplicate is created", async () => {
      await mountDashboards();

      await wrapper.vm.duplicateDashboard("d1", "default");

      expect(dashboardService.create).toHaveBeenCalled();
      expect(analytics.track).toHaveBeenCalledWith("dashboard_created");
    });

    it("does not track dashboard_created when the duplicate fails", async () => {
      vi.mocked(dashboardService.create).mockRejectedValueOnce(new Error("boom"));
      await mountDashboards();

      await wrapper.vm.duplicateDashboard("d1", "default");

      expect(analytics.track).not.toHaveBeenCalledWith("dashboard_created");
    });

    it("tracks dashboard_deleted once a single delete succeeds", async () => {
      await mountDashboards();
      wrapper.vm.showDeleteDialogFn({ row: { id: "d1", folder_id: "default" } });

      await wrapper.vm.deleteDashboard();

      expect(analytics.track).toHaveBeenCalledWith("dashboard_deleted", { count: 1 });
    });

    it("does not track dashboard_deleted when a single delete fails", async () => {
      vi.mocked(deleteDashboardById).mockRejectedValueOnce(new Error("boom"));
      await mountDashboards();
      wrapper.vm.showDeleteDialogFn({ row: { id: "d1", folder_id: "default" } });

      await wrapper.vm.deleteDashboard();

      expect(analytics.track).not.toHaveBeenCalledWith("dashboard_deleted", expect.anything());
    });

    it("tracks dashboard_deleted with the server-confirmed bulk count", async () => {
      vi.mocked(dashboardService.bulkDelete).mockResolvedValueOnce({
        data: { successful: ["d1"], unsuccessful: ["d2"] },
      } as any);
      await mountDashboards();
      wrapper.vm.selectedIds = ["d1", "d2"];

      await wrapper.vm.bulkDeleteDashboards();

      expect(analytics.track).toHaveBeenCalledWith("dashboard_deleted", { count: 1 });
    });

    it("does not track dashboard_deleted when the bulk delete removed nothing", async () => {
      vi.mocked(dashboardService.bulkDelete).mockResolvedValueOnce({
        data: { successful: [], unsuccessful: ["d1"] },
      } as any);
      await mountDashboards();
      wrapper.vm.selectedIds = ["d1"];

      await wrapper.vm.bulkDeleteDashboards();

      expect(dashboardService.bulkDelete).toHaveBeenCalled();
      expect(analytics.track).not.toHaveBeenCalledWith("dashboard_deleted", expect.anything());
    });

    describe("home unpin", () => {
      const D1 = { dashboardId: "d1", folderId: "default", label: "Pinned" };
      const pinD1 = () => {
        useHomeDashboard(gt).homeDashboards.value = [D1];
        vi.mocked(settingsService.listSettings).mockResolvedValue({
          data: { home_dashboards: { setting_value: [D1] } },
        } as any);
      };

      afterEach(() => {
        useHomeDashboard(gt).homeDashboards.value = [];
        vi.mocked(settingsService.listSettings).mockResolvedValue({ data: {} } as any);
      });

      it("pinning a second dashboard from the list keeps the first", async () => {
        await mountDashboards();
        pinD1();

        await wrapper.vm.toggleHome({ id: "d2", name: "Checkout", folder_id: "default" });
        await flushPromises();

        expect(useHomeDashboard(gt).isHome("d2")).toBe(true);
        expect(useHomeDashboard(gt).isHome("d1")).toBe(true);
        expect(settingsService.setOrgSetting).toHaveBeenLastCalledWith(
          "test-org",
          "home_dashboards",
          [D1, { dashboardId: "d2", folderId: "default", label: "Checkout" }],
          "ui",
          undefined,
          undefined,
        );
      });

      it("tracks home_dashboard_unpinned once the pin is cleared", async () => {
        await mountDashboards();
        pinD1();

        await wrapper.vm.toggleHome({ id: "d1" });

        expect(analytics.track).toHaveBeenCalledWith("home_dashboard_unpinned", {
          source: "dashboard_list",
        });
      });

      it("does not track an unpin the server refused", async () => {
        vi.mocked(settingsService.setOrgSetting).mockRejectedValueOnce({
          response: { status: 500 },
        });
        await mountDashboards();
        pinD1();

        await wrapper.vm.toggleHome({ id: "d1" });

        expect(useHomeDashboard(gt).isHome("d1")).toBe(true);
        expect(analytics.track).not.toHaveBeenCalledWith(
          "home_dashboard_unpinned",
          expect.anything(),
        );
      });
    });
  });
  describe("Cross-folder search failure", () => {
    it("keeps the list renderable when the debounced search fails", async () => {
      wrapper = shallowMount(Dashboards, { global: buildGlobalConfig(store, router, i18n) });
      await flushPromises();
      vi.mocked(dashboardService.list).mockRejectedValueOnce(new Error("boom"));
      wrapper.vm.searchAcrossFolders = true;
      wrapper.vm.searchQuery = "cpu";
      await flushPromises();
      vi.mocked(dashboardService.list).mockRejectedValueOnce(new Error("boom"));

      wrapper.vm.debouncedSearch("cpu");
      await wrapper.vm.debouncedSearch.flush();
      await flushPromises();

      expect(wrapper.vm.filteredResults).toEqual([]);
      expect(() => wrapper.vm.dashboards).not.toThrow();
    });

    it("keeps the list renderable when the across-folders search fails", async () => {
      const errorHandler = vi.fn();
      const global = buildGlobalConfig(store, router, i18n);
      wrapper = shallowMount(Dashboards, { global: { ...global, config: { errorHandler } } });
      await flushPromises();
      vi.mocked(dashboardService.list).mockRejectedValue(new Error("boom"));
      wrapper.vm.searchQuery = "cpu";
      await flushPromises();

      wrapper.vm.searchAcrossFolders = true;
      await flushPromises();

      expect(errorHandler).not.toHaveBeenCalled();
      expect(wrapper.vm.filteredResults).toEqual([]);
      expect(() => wrapper.vm.dashboards).not.toThrow();
      vi.mocked(dashboardService.list).mockResolvedValue([] as any);
    });
  });
  describe("Cross-folder search races", () => {
    beforeEach(() => resetListViewState());
    afterEach(() => resetListViewState());

    const pending = () => {
      let resolve!: (response: unknown) => void;
      const promise = new Promise((r) => (resolve = r));
      return { promise, resolve };
    };
    const found = (title: string) => ({
      data: {
        dashboards: [
          {
            version: 8,
            v8: { dashboardId: title, title, created: "2026-11-30T10:00:00.000Z" },
            hash: 1,
            folder_id: "default",
            folder_name: "Default",
          },
        ],
      },
      config: { params: { title } },
    });
    const titles = () => wrapper.vm.filteredResults.map((r: any) => r.dashboard.title);
    const searchedTitles = () => vi.mocked(dashboardService.list).mock.calls.map((c) => c[7]);
    // The spec's AbortController stub hands out plain objects, so a call's signal names its controller.
    const controllerOfCall = (index: number) => {
      const signal = vi.mocked(dashboardService.list).mock.calls[index][8]?.signal;
      return vi
        .mocked(global.AbortController)
        .mock.results.map((r) => r.value)
        .find((c) => signal && c.signal === signal);
    };
    const type = async (query: string) => {
      wrapper.vm.searchQuery = query;
      await flushPromises();
      wrapper.vm.debouncedSearch.flush();
      await flushPromises();
    };
    const mountAcrossFolders = async () => {
      wrapper = shallowMount(Dashboards, { global: buildGlobalConfig(store, router, i18n) });
      await flushPromises();
      wrapper.vm.searchAcrossFolders = true;
      await flushPromises();
      vi.mocked(dashboardService.list).mockClear();
    };

    it("lets only the newest query write the results and the loading state, and aborts the one it replaced", async () => {
      await mountAcrossFolders();
      vi.mocked(dashboardService.list).mockResolvedValueOnce(found("cpu") as any);
      await type("cpu");
      expect(titles()).toEqual(["cpu"]);

      const replaced = pending();
      const newest = pending();
      vi.mocked(dashboardService.list)
        .mockReturnValueOnce(replaced.promise as any)
        .mockReturnValueOnce(newest.promise as any);
      await type("cpu u");
      await type("cpu us");
      expect(searchedTitles()).toEqual(["cpu", "cpu u", "cpu us"]);

      replaced.resolve(found("cpu u"));
      await flushPromises();
      expect(wrapper.vm.loading).toBe(true);
      expect(titles()).toEqual(["cpu"]);
      expect(controllerOfCall(1)?.abort.mock.calls).toHaveLength(1);

      newest.resolve(found("cpu us"));
      await flushPromises();
      expect(wrapper.vm.loading).toBe(false);
      expect(titles()).toEqual(["cpu us"]);
    });

    it("aborts the search in flight when the query is cleared, and its late answer writes nothing", async () => {
      await mountAcrossFolders();
      const late = pending();
      vi.mocked(dashboardService.list).mockReturnValueOnce(late.promise as any);
      await type("cpu");

      await type("");
      expect(controllerOfCall(0)?.abort.mock.calls).toHaveLength(1);
      expect(wrapper.vm.loading).toBe(false);

      late.resolve(found("cpu"));
      await flushPromises();
      expect(wrapper.vm.loading).toBe(false);
      expect(titles()).toEqual([]);
    });

    it("searches once when switching to All folders carries the folder's query over", async () => {
      wrapper = shallowMount(Dashboards, { global: buildGlobalConfig(store, router, i18n) });
      await flushPromises();
      wrapper.vm.filterQuery = "cpu";
      await flushPromises();
      vi.mocked(dashboardService.list)
        .mockClear()
        .mockResolvedValueOnce(found("cpu") as any);

      wrapper.vm.searchAcrossFolders = true;
      await flushPromises();
      wrapper.vm.debouncedSearch.flush();
      await flushPromises();

      expect(searchedTitles()).toEqual(["cpu"]);
      expect(titles()).toEqual(["cpu"]);
      expect(wrapper.vm.loading).toBe(false);
    });
  });
  describe("No-match empty state", () => {
    const scopes = [
      { scope: "This folder", acrossFolders: false, model: "filterQuery" },
      { scope: "All folders", acrossFolders: true, model: "searchQuery" },
    ];
    beforeEach(() => resetListViewState());
    afterEach(() => resetListViewState());

    it.each(scopes)(
      "hands a $scope search with no match to the template cards, which hide on it",
      async ({ acrossFolders, model }) => {
        wrapper = shallowMount(Dashboards, { global: buildGlobalConfig(store, router, i18n) });
        await flushPromises();
        wrapper.vm.searchAcrossFolders = acrossFolders;
        await flushPromises();
        wrapper.vm[model] = "no such dashboard";
        await flushPromises();
        // The cards' own spec pins that a non-empty filterQuery hides them.
        const cards = wrapper.findComponent({ name: "TemplateSuggestionCards" });
        expect(cards.props("filterQuery")).toBe("no such dashboard");
      },
    );

    it.each(scopes)(
      "reads a $scope search with no match as filtered, and Clear clears that search",
      async ({ acrossFolders, model }) => {
        wrapper = shallowMount(Dashboards, { global: buildGlobalConfig(store, router, i18n) });
        await flushPromises();
        wrapper.vm.searchAcrossFolders = acrossFolders;
        await flushPromises();
        wrapper.vm[model] = "no such dashboard";
        await flushPromises();
        const emptyState = () => wrapper.findComponent({ name: "OEmptyState" });
        expect(emptyState().props("filtered")).toBe(true);

        emptyState().vm.$emit("action", "clear-filters");
        await flushPromises();
        expect(wrapper.vm[model]).toBe("");
        expect(emptyState().props("filtered")).toBe(false);
      },
    );
  });
  describe("Folder load cancellation", () => {
    it("stays silent when a folder load is cancelled by a newer one", async () => {
      wrapper = shallowMount(Dashboards, { global: buildGlobalConfig(store, router, i18n) });
      await flushPromises();
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      notifications.showErrorNotification.mockClear();
      vi.mocked(commons.loadDashboardsByFolderId).mockRejectedValueOnce(new CancelledError());

      wrapper.vm.activeFolderId = "folder1";
      await flushPromises();

      expect(commons.loadDashboardsByFolderId).toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalledWith("Error loading dashboards:", expect.anything());
      expect(notifications.showErrorNotification).not.toHaveBeenCalled();
      consoleError.mockRestore();
    });

    it("still reports a real folder load failure", async () => {
      wrapper = shallowMount(Dashboards, { global: buildGlobalConfig(store, router, i18n) });
      await flushPromises();
      notifications.showErrorNotification.mockClear();
      vi.mocked(commons.loadDashboardsByFolderId).mockRejectedValueOnce(new Error("boom"));

      wrapper.vm.activeFolderId = "folder1";
      await flushPromises();

      expect(notifications.showErrorNotification).toHaveBeenCalled();
    });
  });
});
