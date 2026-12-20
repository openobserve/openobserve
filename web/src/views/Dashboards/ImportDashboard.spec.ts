import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";
import ImportDashboard from "./ImportDashboard.vue";
import { createStore } from "vuex";
import { createRouter, createWebHistory } from "vue-router";
import { createI18n } from "vue-i18n";
import enLocaleFull from "@/locales/languages/en-US.json";
import analytics from "@/services/product_analytics";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

// Mock external dependencies
vi.mock("@/utils/commons", async () => {
  const actual: any = await vi.importActual("@/utils/commons");
  return {
    getAllDashboards: vi.fn(),
    getFoldersList: vi.fn(),
    dedupeDashboardIds: actual.dedupeDashboardIds,
  };
});

vi.mock("@/services/dashboards", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      create: vi.fn(),
    },
  });
});

vi.mock("@/composables/useNotifications", () => ({
  default: vi.fn(() => ({
    showErrorNotification: vi.fn(),
    showPositiveNotification: vi.fn(),
  })),
}));

vi.mock("@/utils/dashboard/convertDashboardSchemaVersion", () => ({
  convertDashboardSchemaVersion: vi.fn((dashboard) => dashboard),
  CURRENT_DASHBOARD_SCHEMA_VERSION: 8,
}));

vi.mock("@/utils/dashboard/panelValidation", () => ({
  validateImportedDashboardJson: vi.fn(() => []),
}));

vi.mock("@/components/dashboards/SelectFolderDropdown.vue", () => ({
  default: {
    name: "SelectFolderDropdown",
    props: ["activeFolderId", "disabled", "loading"],
    template: '<div data-test="select-folder-dropdown"></div>',
  },
}));

vi.mock("@/components/common/AppTabs.vue", () => ({
  default: {
    name: "AppTabs",
    template: '<div data-test="app-tabs"></div>',
  },
}));

vi.mock("@/components/CodeQueryEditor.vue", async () => {
  const { defineComponent } = await import("vue");
  const component = defineComponent({
    name: "QueryEditor",
    template: '<div data-test="query-editor"></div>',
  });

  return {
    default: component,
  };
});

// Mock axios
vi.mock("axios", () => ({
  default: {
    get: vi.fn(),
  },
}));

// Mock vue-router
const mockRouterPush = vi.fn();
vi.mock("vue-router", async () => {
  const actual = await vi.importActual("vue-router");
  return {
    ...actual,
    useRoute: vi.fn(() => ({
      query: {
        folder: "default",
      },
      params: {},
    })),
    useRouter: vi.fn(() => ({
      push: mockRouterPush,
    })),
  };
});

const createMockStore = () => {
  return createStore({
    state: {
      selectedOrganization: {
        identifier: "test-org",
      },
      organizationData: {
        folders: [
          {
            folderId: "default",
            name: "default",
          },
        ],
      },
      userInfo: {
        name: "test-user",
      },
    },
  });
};

const createMockRouter = () => {
  return createRouter({
    history: createWebHistory(),
    routes: [
      { path: "/", component: { template: "<div>Home</div>" } },
      { path: "/dashboards", component: { template: "<div>Dashboards</div>" } },
    ],
  });
};

const createMockI18n = () => {
  return createI18n({
    locale: "en",
    messages: { en: enLocaleFull },
  });
};

describe("ImportDashboard.vue", () => {
  let wrapper: any;
  let store: any;
  let router: any;
  let i18n: any;

  beforeEach(async () => {
    store = createMockStore();
    router = createMockRouter();
    i18n = createMockI18n();
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
    vi.clearAllMocks();
  });

  const mountComponent = (options = {}) => {
    return mount(ImportDashboard, {
      global: {
        plugins: [store, router, i18n],
        stubs: {
          // Stub QueryEditor component properly
          QueryEditor: {
            name: "QueryEditor",
            template: '<div data-test="query-editor" class="query-editor"><slot /></div>',
            props: ["debounceTime", "language", "editorId", "query"],
            emits: ["update:query"],
          },
        },
      },
      ...options,
    });
  };

  it("should call goBack function and navigate to dashboards", async () => {
    wrapper = mountComponent();
    await nextTick();

    // Clear any previous calls
    mockRouterPush.mockClear();

    // Call goBack method directly to test the function
    await wrapper.vm.goBack();

    expect(mockRouterPush).toHaveBeenCalledWith({
      path: "/dashboards",
      query: {
        org_identifier: "test-org",
        folder: "default",
      },
    });
  });

  it("should open community dashboards in a new window", async () => {
    // Mock window.open
    const mockWindowOpen = vi.fn();
    Object.defineProperty(window, "open", {
      value: mockWindowOpen,
      writable: true,
    });

    wrapper = mountComponent();
    await nextTick();

    // Call goToCommunityDashboards method directly
    wrapper.vm.goToCommunityDashboards();

    expect(mockWindowOpen).toHaveBeenCalledWith(
      "https://github.com/openobserve/dashboards",
      "_blank",
    );
  });

  it("should reset form data when switching tabs", async () => {
    wrapper = mountComponent();
    await flushPromises();

    // url/jsonFiles are now form-owned (rule ②); set them via the form so the
    // read-only projection refs stay coherent.
    wrapper.vm.jsonStr = '{"test": "data"}';
    wrapper.vm.form.setFieldValue("jsonFiles", [{ name: "test.json" }]);
    wrapper.vm.form.setFieldValue("url", "http://example.com");
    await flushPromises();

    // Call updateActiveTab
    wrapper.vm.updateActiveTab();
    await flushPromises();

    // Verify all fields are reset
    expect(wrapper.vm.jsonStr).toBe("");
    expect(wrapper.vm.jsonFiles).toBe(null);
    expect(wrapper.vm.url).toBe("");
  });

  it("should test jsonStr watcher - valid JSON string", async () => {
    wrapper = mountComponent();
    await nextTick();

    const testJson = '{"title": "Test Dashboard", "panels": []}';

    // Test the jsonStr watcher directly
    wrapper.vm.jsonStr = testJson;
    await nextTick();

    // Should format the JSON
    expect(wrapper.vm.jsonStr).toBe(JSON.stringify(JSON.parse(testJson), null, 2));
  });

  it("should test jsonStr watcher - empty string resets other fields", async () => {
    wrapper = mountComponent();
    await flushPromises();

    // url is form-owned (rule ②) — set via the form.
    wrapper.vm.form.setFieldValue("url", "http://example.com");
    await flushPromises();

    // The jsonStr watcher only resets when newVal == "" (exactly empty string)
    wrapper.vm.jsonStr = '{"test": "data"}';
    await nextTick();

    // Now set to empty string to trigger the reset logic
    wrapper.vm.jsonStr = "";
    await flushPromises();

    // The watcher clears the form-owned url/jsonFiles → projected to the refs
    expect(wrapper.vm.url).toBe("");
    expect(wrapper.vm.jsonFiles).toBe(null);
  });

  it("should validate dashboard with missing title through importDashboard", async () => {
    wrapper = mountComponent();
    await nextTick();

    const dashboard = { title: "", panels: [] };
    wrapper.vm.jsonStr = JSON.stringify(dashboard);
    wrapper.vm.activeTab = "import_json_file";

    // Call importDashboard which will trigger validation
    wrapper.vm.importDashboard();

    // Should add error for missing title
    expect(wrapper.vm.dashboardErrorsToDisplay.length).toBe(1);
    expect(wrapper.vm.dashboardErrorsToDisplay[0].field).toBe("dashboard_title");
    expect(wrapper.vm.dashboardErrorsToDisplay[0].message).toContain("Title is required");
  });

  it("should validate dashboard with non-string title through importDashboard", async () => {
    wrapper = mountComponent();
    await nextTick();

    const dashboard = { title: 123, panels: [] };
    wrapper.vm.jsonStr = JSON.stringify(dashboard);
    wrapper.vm.activeTab = "import_json_file";

    // Call importDashboard which will trigger validation
    wrapper.vm.importDashboard();

    // Should add error for invalid title type
    expect(wrapper.vm.dashboardErrorsToDisplay.length).toBe(1);
    expect(wrapper.vm.dashboardErrorsToDisplay[0].field).toBe("dashboard_title");
    expect(wrapper.vm.dashboardErrorsToDisplay[0].message).toContain("should be a string");
  });

  it("should test updateDashboardTitle with array JSON", async () => {
    wrapper = mountComponent();
    await nextTick();

    const dashboards = [{ title: "Old Title 1" }, { title: "Old Title 2" }];

    wrapper.vm.jsonStr = JSON.stringify(dashboards);

    // Update first dashboard title
    wrapper.vm.updateDashboardTitle("New Title", 0);

    const updatedJson = JSON.parse(wrapper.vm.jsonStr);
    expect(updatedJson[0].title).toBe("New Title");
    expect(updatedJson[1].title).toBe("Old Title 2");
  });

  it("should test updateDashboardTitle with single object JSON", async () => {
    wrapper = mountComponent();
    await nextTick();

    const dashboard = { title: "Old Title" };
    wrapper.vm.jsonStr = JSON.stringify(dashboard);

    // Update dashboard title
    wrapper.vm.updateDashboardTitle("New Title", 0);

    const updatedJson = JSON.parse(wrapper.vm.jsonStr);
    expect(updatedJson.title).toBe("New Title");
  });

  it("should test updateStreamType with array JSON", async () => {
    wrapper = mountComponent();
    await nextTick();

    const dashboards = [
      {
        title: "Test",
        tabs: [
          {
            panels: [
              {
                queries: [
                  {
                    fields: { stream_type: "logs" },
                  },
                ],
              },
            ],
          },
        ],
      },
    ];

    wrapper.vm.jsonStr = JSON.stringify(dashboards);

    // Update stream type
    wrapper.vm.updateStreamType("metrics", 0, 0, 0, 0);

    const updatedJson = JSON.parse(wrapper.vm.jsonStr);
    expect(updatedJson[0].tabs[0].panels[0].queries[0].fields.stream_type).toBe("metrics");
  });

  it("should test all template conditional rendering branches", async () => {
    wrapper = mountComponent();
    await nextTick();

    // Test query editor placeholder flag changes
    expect(wrapper.vm.queryEditorPlaceholderFlag).toBe(true);

    // Test loading state
    wrapper.vm.isLoading = "files";
    await nextTick();
    expect(wrapper.vm.isLoading).toBe("files");

    // Test splitter model
    expect(wrapper.vm.splitterModel).toBe(60);

    // Test stream type options
    expect(wrapper.vm.streamTypeOptions).toEqual([
      "logs",
      "metrics",
      "traces",
      "enrichment_tables",
    ]);
  });

  it.each(["import_json_file", "import_json_url"])(
    "locks the folder picker on %s while an import is running",
    async (tab) => {
      wrapper = mountComponent();
      wrapper.vm.activeTab = tab;
      await nextTick();
      const picker = () => wrapper.findComponent({ name: "SelectFolderDropdown" });
      expect(picker().props("disabled")).toBe(false);

      wrapper.vm.isLoading = tab === "import_json_url" ? "url" : "files";
      await nextTick();
      expect(picker().props("disabled")).toBe(true);

      wrapper.vm.isLoading = false;
      await nextTick();
      expect(picker().props("disabled")).toBe(false);
    },
  );

  it("keeps the folder picker locked until a pending create settles", async () => {
    const dashboardService = (await import("@/services/dashboards")).default;
    let settle: (v: unknown) => void = () => {};
    (dashboardService.create as any).mockReturnValue(new Promise((resolve) => (settle = resolve)));
    wrapper = mountComponent();
    await nextTick();
    wrapper.vm.jsonStr = JSON.stringify({ title: "Pending", tabs: [{ tabId: "t1", panels: [] }] });

    const run = wrapper.vm.importFromJsonStr();
    await flushPromises();
    expect(wrapper.findComponent({ name: "SelectFolderDropdown" }).props("disabled")).toBe(true);

    settle({ data: {} });
    await run;
    await flushPromises();
    expect(wrapper.findComponent({ name: "SelectFolderDropdown" }).props("disabled")).toBe(false);
  });

  it("clears the editor once every file is removed, so Import has nothing stale to send", async () => {
    const content = JSON.stringify({ title: "From A", tabs: [{ tabId: "t1", panels: [] }] });
    wrapper = mountComponent();
    await nextTick();
    wrapper.vm.form.setFieldValue("jsonFiles", [
      new File([content], "a.json", { type: "application/json" }),
    ]);
    await vi.waitFor(() => expect(wrapper.vm.jsonStr).toContain("From A"));
    wrapper.vm.form.setFieldValue("jsonFiles", []);
    await vi.waitFor(() => expect(wrapper.vm.jsonStr).toBe(""));
  });

  it("asks for a JSON object when Import is clicked after every file was removed", async () => {
    const useNotifications = (await import("@/composables/useNotifications")).default as any;
    const content = JSON.stringify({ title: "From A", tabs: [{ tabId: "t1", panels: [] }] });
    wrapper = mountComponent();
    await nextTick();
    const { showErrorNotification } = useNotifications.mock.results.at(-1).value;
    wrapper.vm.form.setFieldValue("jsonFiles", [
      new File([content], "a.json", { type: "application/json" }),
    ]);
    await vi.waitFor(() => expect(wrapper.vm.jsonStr).toContain("From A"));
    wrapper.vm.form.setFieldValue("jsonFiles", []);
    await vi.waitFor(() => expect(wrapper.vm.jsonStr).toBe(""));
    wrapper.vm.importDashboard();
    expect(showErrorNotification).toHaveBeenCalledWith("Please Enter a JSON object for import");
  });

  it("keeps a pick's valid file when another file in the same pick is refused", async () => {
    const dash = (title: string) =>
      new File([JSON.stringify({ title, tabs: [{ tabId: "t1", panels: [] }] })], `${title}.json`, {
        type: "application/json",
      });
    wrapper = mountComponent();
    await nextTick();
    wrapper.vm.form.setFieldValue("jsonFiles", [dash("From A")]);
    await vi.waitFor(() => expect(wrapper.vm.jsonStr).toContain("From A"));
    const refused = new File(["x"], "c.txt", { type: "text/plain" });
    wrapper.findComponent({ name: "OFile" }).vm.$emit("rejected", [{ file: refused, reason: "x" }]);
    wrapper.vm.form.setFieldValue("jsonFiles", [dash("From B")]);
    await vi.waitFor(() => expect(wrapper.vm.jsonStr).toContain("From B"));
    await flushPromises();
    expect(wrapper.vm.jsonFiles).toHaveLength(1);
  });

  it("keeps the folder picker locked while uploaded files are importing", async () => {
    const dashboardService = (await import("@/services/dashboards")).default;
    let settle: (v: unknown) => void = () => {};
    (dashboardService.create as any).mockReturnValue(new Promise((resolve) => (settle = resolve)));
    const content = JSON.stringify({ title: "Pending", tabs: [{ tabId: "t1", panels: [] }] });
    wrapper = mountComponent();
    await nextTick();
    wrapper.vm.form.setFieldValue("jsonFiles", [
      new File([content], "a.json", { type: "application/json" }),
    ]);
    await flushPromises();
    wrapper.vm.jsonStr = JSON.stringify([JSON.parse(content)]);
    const picker = () => wrapper.findComponent({ name: "SelectFolderDropdown" });

    void wrapper.vm.importFiles();
    await flushPromises();
    expect(picker().props("disabled")).toBe(true);

    settle({ data: {} });
    await flushPromises();
    expect(picker().props("disabled")).toBe(false);
  });

  it("imports every uploaded dashboard into the folder chosen when the import started", async () => {
    const dashboardService = (await import("@/services/dashboards")).default;
    const settles: Array<(v: unknown) => void> = [];
    (dashboardService.create as any).mockImplementation(
      () => new Promise((resolve) => settles.push(resolve)),
    );
    const dash = (title: string) => ({ title, tabs: [{ tabId: "t1", panels: [] }] });
    wrapper = mountComponent();
    await nextTick();
    wrapper.vm.selectedFolder = { label: "A", value: "folder-a" };
    wrapper.vm.form.setFieldValue("jsonFiles", [
      new File([JSON.stringify([dash("One"), dash("Two")])], "a.json", {
        type: "application/json",
      }),
    ]);
    await flushPromises();
    wrapper.vm.jsonStr = JSON.stringify([[dash("One"), dash("Two")]]);

    void wrapper.vm.importFiles();
    await flushPromises();
    wrapper.vm.selectedFolder = { label: "B", value: "folder-b" };
    settles.shift()?.({ data: {} });
    await flushPromises();
    settles.shift()?.({ data: {} });
    await flushPromises();

    const folders = (dashboardService.create as any).mock.calls.map((c: any[]) => c[2]);
    expect(folders).toEqual(["folder-a", "folder-a"]);
  });

  // Real-OForm validation wiring (playbook §5): the OForm covers only the
  // url/jsonFiles input collection. The URL-format rule is the one field check
  // (non-required, so the paste-JSON flow is preserved).
  describe("Import OForm (real form)", () => {
    const submitForm = async (w: any) => {
      await w.vm.form.handleSubmit();
      await nextTick();
    };

    it("rejects a URL without an http(s) protocol", async () => {
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.form.setFieldValue("url", "ftp://example.com");
      await submitForm(wrapper);

      expect(wrapper.vm.form.state.isValid).toBe(false);
    });

    it("accepts a valid http(s) URL", async () => {
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.form.setFieldValue("url", "https://example.com/dash.json");
      await submitForm(wrapper);

      expect(wrapper.vm.form.state.isValid).toBe(true);
    });

    it("treats an empty URL as valid (URL is non-required; JSON paste allowed)", async () => {
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.form.setFieldValue("url", "");
      await submitForm(wrapper);

      expect(wrapper.vm.form.state.isValid).toBe(true);
    });
  });

  describe("import id uniqueness", () => {
    it("dedupes duplicate panel ids and layout ids on import (before create)", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      (dashboardService.create as any).mockResolvedValue({ data: { dashboardId: "d1" } });

      wrapper = mountComponent();
      await nextTick();

      wrapper.vm.jsonStr = JSON.stringify({
        title: "Dup Dashboard",
        tabs: [
          {
            tabId: "tab-1",
            panels: [
              { id: "panel-1", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } },
              { id: "panel-1", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } },
            ],
          },
        ],
      });

      await wrapper.vm.importFromJsonStr();
      await flushPromises();

      // migrateSchema dedupes after schema migration and before validation,
      // so the dashboard reaching create has unique panel ids and layout ids.
      expect(dashboardService.create).toHaveBeenCalledTimes(1);
      const sentDashboard = (dashboardService.create as any).mock.calls[0][1];
      const panels = sentDashboard.tabs[0].panels;
      expect(new Set(panels.map((p: any) => p.id)).size).toBe(panels.length);
      expect(new Set(panels.map((p: any) => p.layout.i)).size).toBe(panels.length);
    });
  });

  describe("product analytics", () => {
    const dashboard = { title: "Imported", tabs: [{ tabId: "t1", panels: [] }] };

    it("tracks one dashboard_imported with source json for pasted JSON", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      (dashboardService.create as any).mockResolvedValue({ data: {} });
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.jsonStr = JSON.stringify(dashboard);

      await wrapper.vm.importFromJsonStr();
      await flushPromises();

      expect(analytics.track).toHaveBeenCalledWith("dashboard_created");
      expect(analytics.track).toHaveBeenCalledWith("dashboard_imported", {
        source: "json",
        count: 1,
      });
    });

    it("tracks one dashboard_imported counting every dashboard of a URL import", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      (dashboardService.create as any)
        .mockResolvedValueOnce({ data: {} })
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValueOnce({ data: {} });
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.activeTab = "import_json_url";
      wrapper.vm.form.setFieldValue("url", "https://example.com/d.json");
      await flushPromises();
      wrapper.vm.jsonStr = JSON.stringify([dashboard, dashboard, dashboard]);

      await wrapper.vm.importFromUrl();
      await flushPromises();

      const imported = vi
        .mocked(analytics.track)
        .mock.calls.filter((c) => c[0] === "dashboard_imported");
      expect(imported).toEqual([["dashboard_imported", { source: "url", count: 2 }]]);
    });

    it("tracks one dashboard_imported counting every dashboard across uploaded files", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      (dashboardService.create as any).mockResolvedValue({ data: {} });
      const content = JSON.stringify([[dashboard, dashboard], dashboard]);
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.form.setFieldValue("jsonFiles", [
        new File([content], "a.json", { type: "application/json" }),
        new File([content], "b.json", { type: "application/json" }),
      ]);
      await flushPromises();
      wrapper.vm.jsonStr = content;

      await wrapper.vm.importFiles();
      await flushPromises();

      const imported = vi
        .mocked(analytics.track)
        .mock.calls.filter((c) => c[0] === "dashboard_imported");
      expect(imported).toEqual([["dashboard_imported", { source: "file", count: 3 }]]);
      expect(analytics.track).toHaveBeenCalledTimes(4);
    });

    it("still tracks dashboard_imported when the refresh after a confirmed create fails", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      const { getAllDashboards } = await import("@/utils/commons");
      (dashboardService.create as any).mockResolvedValue({ data: {} });
      (getAllDashboards as any).mockRejectedValueOnce(new Error("refresh failed"));
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.jsonStr = JSON.stringify(dashboard);

      await wrapper.vm.importFromJsonStr();
      await flushPromises();

      expect(analytics.track).toHaveBeenCalledWith("dashboard_imported", {
        source: "json",
        count: 1,
      });
    });

    it("does not track dashboard_imported when create rejects", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      (dashboardService.create as any).mockRejectedValue(new Error("boom"));
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.jsonStr = JSON.stringify(dashboard);

      await wrapper.vm.importFromJsonStr();
      await flushPromises();

      expect(analytics.track).not.toHaveBeenCalled();
    });
  });
  describe("target folder", () => {
    const routeTo = async (folder: string) => {
      const { useRoute } = await import("vue-router");
      vi.mocked(useRoute).mockReturnValue({ query: { folder }, params: {} } as any);
    };

    afterEach(async () => {
      const { useRoute } = await import("vue-router");
      vi.mocked(useRoute).mockReturnValue({ query: { folder: "default" }, params: {} } as any);
    });

    it("imports into default from the Favorites view, which is not a folder", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      (dashboardService.create as any).mockResolvedValue({ data: {} });
      await routeTo("__favorites__");
      wrapper = mountComponent();
      await flushPromises();

      expect(wrapper.vm.selectedFolder).toEqual({ label: "default", value: "default" });
      wrapper.vm.jsonStr = JSON.stringify({ title: "Fav", tabs: [{ tabId: "t1", panels: [] }] });
      await wrapper.vm.importFromJsonStr();
      await flushPromises();
      expect((dashboardService.create as any).mock.calls[0][2]).toBe("default");
    });

    it("keeps a real folder from the route", async () => {
      store.state.organizationData.folders.push({ folderId: "f-ops", name: "Ops" });
      await routeTo("f-ops");
      wrapper = mountComponent();
      await flushPromises();

      expect(wrapper.vm.selectedFolder).toEqual({ label: "Ops", value: "f-ops" });
    });

    it("waits for the folder list, then imports into the URL's folder", async () => {
      const { getFoldersList } = await import("@/utils/commons");
      let land!: () => void;
      vi.mocked(getFoldersList).mockImplementationOnce(
        () => new Promise<void>((resolve) => (land = resolve)) as any,
      );
      await routeTo("f-ops");
      wrapper = mountComponent();
      await flushPromises();
      const picker = wrapper.findComponent({ name: "SelectFolderDropdown" });
      const importButton = () => wrapper.find('[data-test="dashboard-import-submit-btn"]');

      expect(picker.props("loading")).toBe(true);
      expect(importButton().attributes("disabled")).toBeDefined();

      store.state.organizationData.folders.push({ folderId: "f-ops", name: "Ops" });
      land();
      await flushPromises();

      expect(picker.props("loading")).toBe(false);
      expect(importButton().attributes("disabled")).toBeUndefined();
      expect(wrapper.vm.selectedFolder).toEqual({ label: "Ops", value: "f-ops" });
    });

    it("lets Import run when the folder list fails to load", async () => {
      const { getFoldersList } = await import("@/utils/commons");
      vi.mocked(getFoldersList).mockRejectedValueOnce(new Error("offline"));
      wrapper = mountComponent();
      await flushPromises();

      expect(wrapper.findComponent({ name: "SelectFolderDropdown" }).props("loading")).toBe(false);
      expect(
        wrapper.find('[data-test="dashboard-import-submit-btn"]').attributes("disabled"),
      ).toBeUndefined();
    });
  });

  describe("import request errors", () => {
    const rejected = (message?: string) =>
      Object.assign(new Error("Request failed with status code 422"), {
        response: { status: 422, data: message ? { code: 422, message } : "" },
      });
    const backendMessage =
      'Failed to deserialize the JSON body into the target type: invalid type: string "yes", expected a boolean';
    const dashboard = { title: "Bad", tabs: [{ tabId: "t1", panels: [] }] };

    const importFile = async () => {
      const content = JSON.stringify(dashboard);
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.form.setFieldValue("jsonFiles", [
        new File([content], "a.json", { type: "application/json" }),
      ]);
      await flushPromises();
      wrapper.vm.jsonStr = JSON.stringify([dashboard]);
      await wrapper.vm.importFiles();
      await flushPromises();
      return wrapper.vm.filesImportResults[0].reason.error;
    };

    it("shows the backend's message for a refused uploaded file", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      (dashboardService.create as any).mockRejectedValue(rejected(backendMessage));
      expect(await importFile()).toBe(backendMessage);
      expect(wrapper.find('[data-test="dashboard-import-file-rejected"]').text()).toContain(
        backendMessage,
      );
    });

    it("falls back to the request error when the response has no message", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      (dashboardService.create as any).mockRejectedValue(rejected());
      expect(await importFile()).toBe("Request failed with status code 422");
    });

    it("shows a plain-text error body, which is how the backend reports a bad JSON field", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      (dashboardService.create as any).mockRejectedValue(
        Object.assign(new Error("Request failed with status code 422"), {
          response: { status: 422, data: `  ${backendMessage}\n` },
        }),
      );
      expect(await importFile()).toBe(backendMessage);
    });

    it("shows a JSON message ahead of anything else, as for a missing folder", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      (dashboardService.create as any).mockRejectedValue(
        Object.assign(new Error("Request failed with status code 404"), {
          response: { status: 404, data: { code: 404, message: "Folder not found" } },
        }),
      );
      expect(await importFile()).toBe("Folder not found");
    });

    it("falls back to the request error for a blank text body", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      (dashboardService.create as any).mockRejectedValue(
        Object.assign(new Error("Request failed with status code 422"), {
          response: { status: 422, data: "   " },
        }),
      );
      expect(await importFile()).toBe("Request failed with status code 422");
    });

    it("shows a plain-text error body for refused pasted JSON", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      const useNotifications = (await import("@/composables/useNotifications")).default;
      (dashboardService.create as any).mockRejectedValue(
        Object.assign(new Error("Request failed with status code 422"), {
          response: { status: 422, data: backendMessage },
        }),
      );
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.jsonStr = JSON.stringify(dashboard);
      await wrapper.vm.importFromJsonStr();
      await flushPromises();
      const { showErrorNotification } = vi.mocked(useNotifications).mock.results.at(-1)!.value;
      expect(showErrorNotification).toHaveBeenCalledWith(backendMessage);
    });

    it("shows the backend's message for a refused URL import", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      (dashboardService.create as any).mockRejectedValue(rejected(backendMessage));
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.form.setFieldValue("url", "https://example.com/d.json");
      await flushPromises();
      wrapper.vm.jsonStr = JSON.stringify(dashboard);
      await wrapper.vm.importFromUrl();
      await flushPromises();
      expect(wrapper.vm.filesImportResults[0].reason.error).toBe(backendMessage);
    });

    it("shows the backend's message for refused pasted JSON", async () => {
      const dashboardService = (await import("@/services/dashboards")).default;
      const useNotifications = (await import("@/composables/useNotifications")).default;
      (dashboardService.create as any).mockRejectedValue(rejected(backendMessage));
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.jsonStr = JSON.stringify(dashboard);
      await wrapper.vm.importFromJsonStr();
      await flushPromises();
      const { showErrorNotification } = vi.mocked(useNotifications).mock.results.at(-1)!.value;
      expect(showErrorNotification).toHaveBeenCalledWith(backendMessage);
    });
  });

  describe("panel settings validation", () => {
    afterEach(async () => {
      const { validateImportedDashboardJson } = await import("@/utils/dashboard/panelValidation");
      vi.mocked(validateImportedDashboardJson).mockImplementation(() => []);
    });

    it("refuses an alert list panel the panel editor would refuse, without creating it", async () => {
      const panelValidation = await import("@/utils/dashboard/panelValidation");
      const actual = await vi.importActual<typeof panelValidation>(
        "@/utils/dashboard/panelValidation",
      );
      vi.mocked(panelValidation.validateImportedDashboardJson).mockImplementation(
        actual.validateImportedDashboardJson,
      );
      const dashboardService = (await import("@/services/dashboards")).default;
      const dashboard = {
        dashboardId: "d1",
        title: "Alerts",
        version: 8,
        tabs: [
          {
            tabId: "t1",
            name: "Default",
            panels: [
              {
                id: "p-alerts",
                type: "alert-list",
                title: "Alerts",
                layout: { x: 0, y: 0, w: 12, h: 8, i: 1 },
                queries: [{ query: "", customQuery: false, fields: {} }],
                config: { alert_list_max: 5000, alert_list_state: ["silenced"] },
              },
            ],
          },
        ],
      };
      wrapper = mountComponent();
      await nextTick();
      wrapper.vm.form.setFieldValue("jsonFiles", [
        new File([JSON.stringify(dashboard)], "a.json", { type: "application/json" }),
      ]);
      await flushPromises();
      wrapper.vm.jsonStr = JSON.stringify([dashboard]);
      await wrapper.vm.importFiles();
      await flushPromises();

      expect(dashboardService.create).not.toHaveBeenCalled();
      const rejected = wrapper.find('[data-test="dashboard-import-file-rejected"]').text();
      expect(rejected).toContain('Unsupported value "silenced"');
      expect(rejected).toContain("Maximum alerts must be between 1 and 1000");
    });
  });
});
