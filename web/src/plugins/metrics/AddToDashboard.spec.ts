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

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";

// ---------------------------------------------------------------------------
// Mock all external modules before the component is imported
// ---------------------------------------------------------------------------

const mockToast = vi.fn(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockToast(...args),
}));

vi.mock("vuex", () => ({
  useStore: () => mockStore,
}));

const mockRouterPush = vi.fn();
vi.mock("vue-router", () => ({
  useRouter: () => ({
    push: mockRouterPush,
  }),
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

const mockGetFoldersList = vi.fn().mockResolvedValue([]);
const mockGetPanelId = vi.fn().mockReturnValue("panel-id-123");
const mockAddPanel = vi.fn().mockResolvedValue({});
vi.mock("@/utils/commons", () => ({
  getFoldersList: (...args: any[]) => mockGetFoldersList(...args),
  getPanelId: () => mockGetPanelId(),
  addPanel: (...args: any[]) => mockAddPanel(...args),
}));

vi.mock("@/utils/zincutils", () => ({
  getImageURL: vi.fn(() => "test-image-url"),
}));

const mockShowErrorNotification = vi.fn();
const mockShowConfictErrorNotificationWithRefreshBtn = vi.fn();
vi.mock("@/composables/useNotifications", () => ({
  default: () => ({
    showErrorNotification: mockShowErrorNotification,
    showConfictErrorNotificationWithRefreshBtn: mockShowConfictErrorNotificationWithRefreshBtn,
  }),
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

// ---------------------------------------------------------------------------
// Import the component AFTER all mocks are registered
// ---------------------------------------------------------------------------
import AddToDashboard from "./AddToDashboard.vue";
import OFormReal from "@/lib/forms/Form/OForm.vue";
import analytics from "@/services/product_analytics";

// ---------------------------------------------------------------------------
// Shared mock store
// ---------------------------------------------------------------------------
const mockStore = {
  state: {
    theme: "light",
    selectedOrganization: {
      identifier: "test-org",
      label: "Test Org",
    },
    organizationData: {
      folders: [] as any[],
    },
    userInfo: { email: "user@example.com" },
  },
};

// ---------------------------------------------------------------------------
// ODialog stub — mirrors the migrated component's overlay surface.
// Renders the default slot so children (form, dropdowns) are queryable.
// Exposes all migrated props and emits so we can assert on them.
// ---------------------------------------------------------------------------
const ODialogStub = {
  name: "ODialog",
  template:
    "<div class='o-drawer-stub' :data-test='$attrs[\"data-test\"]' :data-open='open'>" +
    "<slot name='header' />" +
    "<slot />" +
    "<slot name='footer' />" +
    "</div>",
  props: [
    "open",
    "side",
    "persistent",
    "size",
    "width",
    "title",
    "subTitle",
    "showClose",
    "seamless",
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
    "formId",
  ],
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
};

// ---------------------------------------------------------------------------
// Minimal dashboard panel data used across tests
// ---------------------------------------------------------------------------
const defaultDashboardPanelData = {
  data: {
    id: "",
    title: "",
    type: "line",
    queries: [{ query: "up" }],
  },
  meta: {
    dateTime: { start_time: new Date(), end_time: new Date() },
  },
};

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------
const createWrapper = (props: Record<string, any> = {}) => {
  return mount(AddToDashboard, {
    props: {
      dashboardPanelData: defaultDashboardPanelData,
      open: true,
      ...props,
    },
    global: {
      // The setup file loads useFeatureLock before this spec's vuex mock, so it injects the store by key.
      provide: { store: mockStore },
      stubs: {
        ODialog: ODialogStub,
        OForm: {
          name: "OForm",
          template:
            "<form class='o-form-stub' @submit.prevent='$emit(\"submit\", {})'><slot /></form>",
          emits: ["submit"],
          methods: {
            submit() {
              (this as any).$emit("submit", {});
            },
          },
        },
        SelectFolderDropdown: {
          template:
            "<div class='select-folder-dropdown' :data-active-folder-id='activeFolderId' @click='$emit(\"folder-selected\", { value: \"folder-1\", label: \"Folder 1\" })'></div>",
          props: ["activeFolderId"],
          emits: ["folder-selected"],
        },
        SelectDashboardDropdown: {
          template:
            "<div class='select-dashboard-dropdown' :data-preferred='preferredDashboardId' @click='$emit(\"dashboard-selected\", { value: \"dash-1\", label: \"Dashboard 1\" })'></div>",
          props: ["folderId", "preferredDashboardId"],
          emits: ["dashboard-selected"],
        },
        SelectTabDropdown: {
          template:
            "<div class='select-tab-dropdown' :data-preferred-tab='preferredTabId' @click='$emit(\"tab-selected\", { value: \"tab-1\", label: \"Tab 1\" })'></div>",
          props: ["folderId", "dashboardId", "preferredTabId"],
          emits: ["tab-selected"],
        },
      },
    },
  });
};

// ---------------------------------------------------------------------------
// Test suites
// ---------------------------------------------------------------------------

describe("AddToDashboard — component initialization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetFoldersList.mockResolvedValue([]);
    mockAddPanel.mockResolvedValue({});
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("mounts without errors", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    expect(wrapper.exists()).toBe(true);
  });

  it("has the correct component name", () => {
    const wrapper = createWrapper();
    expect(wrapper.vm.$options.name).toBe("AddToDashboard");
  });

  it("calls getFoldersList on before-mount with the store", async () => {
    createWrapper();
    await flushPromises();
    expect(mockGetFoldersList).toHaveBeenCalledWith(mockStore);
  });

  it("initializes activeFolderId as 'default'", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    expect(wrapper.vm.activeFolderId).toBe("default");
  });

  it("initializes selectedDashboard as null", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    expect(wrapper.vm.selectedDashboard).toBeNull();
  });

  it("renders the SelectFolderDropdown component", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    expect(wrapper.find(".select-folder-dropdown").exists()).toBe(true);
  });

  it("does not render SelectDashboardDropdown when activeFolderId is falsy", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    // activeFolderId starts as "default" which is truthy, so the dropdown IS shown
    // Set it to empty to test the v-if guard
    wrapper.vm.activeFolderId = "";
    await nextTick();
    expect(wrapper.find(".select-dashboard-dropdown").exists()).toBe(false);
  });

  it("renders SelectDashboardDropdown when activeFolderId is set", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    // activeFolderId = "default" at start
    expect(wrapper.find(".select-dashboard-dropdown").exists()).toBe(true);
  });

  it("does not render SelectTabDropdown when selectedDashboard is null", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    // selectedDashboard is null by default
    expect(wrapper.find(".select-tab-dropdown").exists()).toBe(false);
  });

  it("renders SelectTabDropdown when both activeFolderId and selectedDashboard are set", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    wrapper.vm.selectedDashboard = "dash-1";
    await nextTick();
    expect(wrapper.find(".select-tab-dropdown").exists()).toBe(true);
  });
});

describe("AddToDashboard — props", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("accepts dashboardPanelData as a required prop", async () => {
    const wrapper = createWrapper({ dashboardPanelData: defaultDashboardPanelData });
    await flushPromises();
    expect(wrapper.exists()).toBe(true);
  });

  it("makes dashboardPanelData available in the component", async () => {
    const customData = {
      data: { id: "custom-panel", title: "My Panel", type: "bar", queries: [] },
      meta: { dateTime: {} },
    };
    const wrapper = createWrapper({ dashboardPanelData: customData });
    await flushPromises();
    // The component uses it internally; verify the prop was received
    expect(wrapper.props("dashboardPanelData")).toEqual(customData);
  });

  it("accepts open prop and forwards it to ODrawer", async () => {
    const wrapper = createWrapper({ open: true });
    await flushPromises();
    const drawer = wrapper.findComponent(ODialogStub);
    expect(drawer.exists()).toBe(true);
    expect(drawer.props("open")).toBe(true);
  });

  it("defaults open prop to false when not provided", async () => {
    const wrapper = mount(AddToDashboard, {
      props: { dashboardPanelData: defaultDashboardPanelData },
      global: {
        stubs: {
          ODialog: ODialogStub,
          SelectFolderDropdown: true,
          SelectDashboardDropdown: true,
          SelectTabDropdown: true,
        },
      },
    });
    await flushPromises();
    const drawer = wrapper.findComponent(ODialogStub);
    expect(drawer.props("open")).toBe(false);
  });
});

describe("AddToDashboard — updateActiveFolderId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("updates activeFolderId when folder is selected", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.updateActiveFolderId({ value: "folder-abc" });
    await nextTick();

    expect(wrapper.vm.activeFolderId).toBe("folder-abc");
  });

  it("handles the folder-selected event from SelectFolderDropdown", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    await wrapper.find(".select-folder-dropdown").trigger("click");

    expect(wrapper.vm.activeFolderId).toBe("folder-1");
  });
});

describe("AddToDashboard — updateSelectedDashboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("sets selectedDashboard to the value from the event", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.updateSelectedDashboard({ value: "dash-xyz" });
    await nextTick();

    expect(wrapper.vm.selectedDashboard).toBe("dash-xyz");
  });

  it("sets selectedDashboard to null when the event has no value", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    wrapper.vm.selectedDashboard = "existing";

    wrapper.vm.updateSelectedDashboard({ value: undefined });
    await nextTick();

    expect(wrapper.vm.selectedDashboard).toBeNull();
  });

  it("sets selectedDashboard to null when the event is null", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.updateSelectedDashboard(null);
    await nextTick();

    expect(wrapper.vm.selectedDashboard).toBeNull();
  });
});

describe("AddToDashboard — updateActiveTabId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("sets activeTabId to the value from the event", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.updateActiveTabId({ value: "tab-999" });
    await nextTick();

    expect(wrapper.vm.activeTabId).toBe("tab-999");
  });

  it("sets activeTabId to null when event has no value", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.updateActiveTabId({ value: undefined });
    await nextTick();

    expect(wrapper.vm.activeTabId).toBeNull();
  });

  it("sets activeTabId to null when called with null", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.updateActiveTabId(null);
    await nextTick();

    expect(wrapper.vm.activeTabId).toBeNull();
  });
});

describe("AddToDashboard — onSubmit validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAddPanel.mockResolvedValue({});
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("shows an error notification when selectedDashboard is null", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    // selectedDashboard is null, activeTabId is null
    await wrapper.vm.onSubmit();
    await flushPromises();

    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
  });

  it("shows an error notification when selectedDashboard is set but activeTabId is null", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = null;

    await wrapper.vm.onSubmit();
    await flushPromises();

    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
  });

  it("calls addPanel when both dashboard and tab are selected", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "My Panel" });
    await flushPromises();

    expect(mockAddPanel).toHaveBeenCalled();
  });

  it("passes folderId to addPanel", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.activeFolderId = "my-folder";
    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "My Panel" });
    await flushPromises();

    expect(mockAddPanel).toHaveBeenCalledWith(
      mockStore,
      "dash-1",
      expect.anything(),
      "my-folder",
      "tab-1",
    );
  });

  it("keeps show_exemplars on the panel it adds from Visualize", async () => {
    const wrapper = createWrapper({
      dashboardPanelData: {
        ...defaultDashboardPanelData,
        data: {
          ...defaultDashboardPanelData.data,
          queryType: "promql",
          config: { show_exemplars: true },
        },
      },
    });
    await flushPromises();
    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "Latency" });
    await flushPromises();

    const panel = mockAddPanel.mock.calls.at(-1)?.[2];
    expect(panel.config.show_exemplars).toBe(true);
  });

  it("multi-panel mode: adds one panel per `panels` entry (convert-to-dashboard)", async () => {
    // With a non-empty `panels` prop the component adds each as a separate panel
    // in one submit. The single-panel path (no `panels`) is unchanged — see above.
    const wrapper = createWrapper({
      panels: [
        { title: "cpu", queries: [] },
        { title: "mem", queries: [] },
      ],
    });
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "" });
    await flushPromises();

    // One addPanel call per pinned metric.
    expect(mockAddPanel).toHaveBeenCalledTimes(2);
    // Each carries its own title and a freshly-assigned id.
    const titles = mockAddPanel.mock.calls.map((c: any[]) => c[2].title);
    expect(titles).toEqual(["cpu", "mem"]);
    expect(mockAddPanel.mock.calls[0][2].id).toBeDefined();
  });

  it("emits 'save' event after successful panel addition", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "New Panel" });
    await flushPromises();

    expect(wrapper.emitted("save")).toBeTruthy();
  });

  it("shows success notification after successful panel addition", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "New Panel" });
    await flushPromises();

    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });

  it("navigates to viewDashboard route after successful panel addition", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";
    wrapper.vm.activeFolderId = "folder-1";

    await wrapper.vm.onSubmit({ panelTitle: "New Panel" });
    await flushPromises();

    expect(mockRouterPush).toHaveBeenCalledWith({
      name: "viewDashboard",
      query: { dashboard: "dash-1", folder: "folder-1", tab: "tab-1" },
    });
  });

  it("closes itself after a successful add, so a kept-alive page does not reopen with it", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "New Panel" });
    await flushPromises();

    expect(wrapper.emitted("update:open")?.at(-1)).toEqual([false]);
  });
});

describe("AddToDashboard — error handling in addPanelToDashboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("calls showErrorNotification on generic error", async () => {
    mockAddPanel.mockRejectedValue(new Error("Server error"));
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "Panel" });
    await flushPromises();

    expect(mockShowErrorNotification).toHaveBeenCalled();
  });

  it("shows the error, not success, and stays put when the tab is no longer in the dashboard", async () => {
    const message = "This tab no longer exists on the dashboard. Pick another tab and try again.";
    mockAddPanel.mockRejectedValue(new Error(message));
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "discarded-tab";

    await wrapper.vm.onSubmit({ panelTitle: "Panel" });
    await flushPromises();

    expect(mockShowErrorNotification).toHaveBeenCalledWith(message);
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(wrapper.emitted("update:open")).toBeFalsy();
  });

  it("calls showConfictErrorNotificationWithRefreshBtn on 409 conflict", async () => {
    mockAddPanel.mockRejectedValue({
      response: { status: 409, data: { message: "Conflict detected" } },
      message: "Conflict",
    });
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "Panel" });
    await flushPromises();

    expect(mockShowConfictErrorNotificationWithRefreshBtn).toHaveBeenCalled();
  });

  it("still emits 'save' even when addPanel throws", async () => {
    mockAddPanel.mockRejectedValue(new Error("failure"));
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "Panel" });
    await flushPromises();

    // The finally block always emits save
    expect(wrapper.emitted("save")).toBeTruthy();
  });

  it("stays open when addPanel throws, so the user can retry", async () => {
    mockAddPanel.mockRejectedValue(new Error("failure"));
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "Panel" });
    await flushPromises();

    expect(wrapper.emitted("update:open")).toBeFalsy();
  });

  it("calls dismiss function in finally block", async () => {
    const dismissFn = vi.fn();
    mockToast.mockReturnValue(dismissFn);
    mockAddPanel.mockRejectedValue(new Error("error"));

    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "Panel" });
    await flushPromises();

    expect(dismissFn).toHaveBeenCalled();
  });
});

describe("AddToDashboard — panelTitle from @submit payload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("sets the panel title from the validated @submit payload", async () => {
    mockAddPanel.mockResolvedValue({});
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    // panelTitle is no longer a local ref — onSubmit reads it from the
    // validated form payload (single source of truth).
    await wrapper.vm.onSubmit({ panelTitle: "My Panel" });
    await flushPromises();

    expect(mockAddPanel).toHaveBeenCalledWith(
      mockStore,
      "dash-1",
      expect.objectContaining({ title: "My Panel" }),
      expect.any(String),
      "tab-1",
    );
  });
});

describe("AddToDashboard — store theme integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("exposes store from setup", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    expect(wrapper.vm.store).toBe(mockStore);
  });
});

// ---------------------------------------------------------------------------
// ODrawer surface — props, emits, and wiring contract
// ---------------------------------------------------------------------------

describe("AddToDashboard — ODrawer surface", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAddPanel.mockResolvedValue({});
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("renders the ODrawer with the migrated data-test attribute", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    expect(wrapper.find('[data-test="add-to-dashboard-dialog"]').exists()).toBe(true);
  });

  it("passes the localized title to ODrawer", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    const drawer = wrapper.findComponent(ODialogStub);
    expect(drawer.props("title")).toBe("dashboard.addDashboard");
  });

  it("passes the localized primary button label to ODrawer", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    const drawer = wrapper.findComponent(ODialogStub);
    expect(drawer.props("primaryButtonLabel")).toBe("metrics.add");
  });

  it("passes a secondary button label (Cancel) to ODrawer", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    const drawer = wrapper.findComponent(ODialogStub);
    expect(drawer.props("secondaryButtonLabel")).toBe("metrics.addToDashboardPage.cancel");
  });

  it("passes the configured size (md) to ODialog", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    const drawer = wrapper.findComponent(ODialogStub);
    expect(drawer.props("size")).toBe("md");
  });

  // R3: Save is always enabled — submit is gated by the Zod schema, not the
  // button. Loading is automatic (OForm awaits @submit) — no manual props.
  it("keeps the primary button always enabled (schema gates submit)", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    const drawer = wrapper.findComponent(ODialogStub);
    expect(drawer.props("primaryButtonDisabled")).toBeFalsy();
  });

  it("does not bind primaryButtonLoading (Save spinner is automatic)", async () => {
    const wrapper = createWrapper();
    await flushPromises();
    const drawer = wrapper.findComponent(ODialogStub);
    expect(drawer.props("primaryButtonLoading")).toBeFalsy();
  });

  it("invokes onSubmit when OForm emits submit", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    const form = wrapper.findComponent({ name: "OForm" });
    await form.vm.$emit("submit", { panelTitle: "Panel" });
    await flushPromises();

    expect(mockAddPanel).toHaveBeenCalled();
  });

  it("emits update:open=false when ODrawer emits click:secondary", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    const drawer = wrapper.findComponent(ODialogStub);
    await drawer.vm.$emit("click:secondary");
    await nextTick();

    const events = wrapper.emitted("update:open");
    expect(events).toBeTruthy();
    expect(events![events!.length - 1]).toEqual([false]);
  });

  it("re-emits update:open with the same value when ODrawer emits update:open", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    const drawer = wrapper.findComponent(ODialogStub);
    await drawer.vm.$emit("update:open", false);
    await nextTick();

    const events = wrapper.emitted("update:open");
    expect(events).toBeTruthy();
    expect(events![events!.length - 1]).toEqual([false]);
  });

  it("re-emits update:open=true when ODrawer emits update:open=true", async () => {
    const wrapper = createWrapper({ open: false });
    await flushPromises();

    const drawer = wrapper.findComponent(ODialogStub);
    await drawer.vm.$emit("update:open", true);
    await nextTick();

    const events = wrapper.emitted("update:open");
    expect(events).toBeTruthy();
    expect(events![events!.length - 1]).toEqual([true]);
  });
});

describe("AddToDashboard — getPanelId integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAddPanel.mockResolvedValue({});
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("calls getPanelId before calling addPanel", async () => {
    const wrapper = createWrapper();
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "Test" });
    await flushPromises();

    expect(mockGetPanelId).toHaveBeenCalled();
    expect(mockAddPanel).toHaveBeenCalled();
  });

  it("assigns the generated panel id to dashboardPanelData.data.id", async () => {
    mockGetPanelId.mockReturnValue("generated-id-456");
    const panelData = {
      data: { id: "", title: "", type: "line", queries: [] },
      meta: { dateTime: {} },
    };
    const wrapper = createWrapper({ dashboardPanelData: panelData });
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "Test" });
    await flushPromises();

    // After execute, the data id was mutated to the generated id
    expect(panelData.data.id).toBe("generated-id-456");
  });

  it("keeps what addPanel writes (the layout) out of the editor's panel data", async () => {
    mockAddPanel.mockImplementationOnce(async (_store: any, _dash: any, data: any) => {
      data.layout = { x: 0, y: 0, w: 96, h: 18, i: 1 };
    });
    const panelData = {
      data: { id: "", title: "", type: "line", queries: [] },
      meta: { dateTime: {} },
    };
    const wrapper = createWrapper({ dashboardPanelData: panelData });
    await flushPromises();

    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "Test" });
    await flushPromises();

    expect(mockAddPanel.mock.calls[0][2]).not.toBe(panelData.data);
    expect(mockAddPanel.mock.calls[0][2].title).toBe("Test");
    expect(panelData.data).not.toHaveProperty("layout");
  });
});

// ---------------------------------------------------------------------------
// Regression: the Zod schema must actually gate submit. AddToDashboard is an
// Options-API component, so `:schema="addToDashboardSchema"` only resolves if
// that import is RETURNED from setup() — otherwise it is undefined and
// validation is silently disabled (a panel gets added with an empty title).
// The other suites stub OForm, so they cannot catch this — these mount the REAL
// OForm and drive form.handleSubmit() so the schema actually runs.
// ---------------------------------------------------------------------------
describe("AddToDashboard — schema gates submit (real OForm)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetFoldersList.mockResolvedValue([]);
  });

  const mountReal = () =>
    mount(AddToDashboard, {
      props: { dashboardPanelData: defaultDashboardPanelData, open: true },
      global: {
        stubs: {
          ODialog: { template: "<div><slot /></div>" },
          SelectFolderDropdown: true,
          SelectDashboardDropdown: true,
          SelectTabDropdown: true,
          // OForm + OFormInput intentionally REAL so the Zod schema runs.
        },
      },
    });

  it("does NOT add the panel when panelTitle is empty", async () => {
    const wrapper = mountReal();
    await flushPromises();
    // Satisfy onSubmit's own dashboard/tab guards so ONLY the schema can block.
    (wrapper.vm as any).selectedDashboard = "dash-1";
    (wrapper.vm as any).activeTabId = "tab-1";
    await flushPromises();

    const form = (wrapper.findComponent(OFormReal).vm as any).form;
    await form.handleSubmit();
    await flushPromises();

    expect(form.state.isValid).toBe(false);
    expect(mockAddPanel).not.toHaveBeenCalled();
  });

  it("adds the panel when panelTitle is provided", async () => {
    const wrapper = mountReal();
    await flushPromises();
    (wrapper.vm as any).selectedDashboard = "dash-1";
    (wrapper.vm as any).activeTabId = "tab-1";
    const form = (wrapper.findComponent(OFormReal).vm as any).form;
    form.setFieldValue("panelTitle", "My Panel");
    await flushPromises();
    await form.handleSubmit();
    await flushPromises();

    expect(form.state.isValid).toBe(true);
    expect(mockAddPanel).toHaveBeenCalled();
  });

  it("seeds the title with defaultPanelTitle, again on every open", async () => {
    const wrapper = mount(AddToDashboard, {
      props: {
        dashboardPanelData: { data: { ...defaultDashboardPanelData.data } },
        open: true,
        defaultPanelTitle: "Rate by zone · http_requests_total",
      },
      global: {
        stubs: {
          // Like ODialog, the body exists only while open, so a reopen re-seeds the form.
          ODialog: { props: ["open"], template: "<div><slot v-if='open' /></div>" },
          SelectFolderDropdown: true,
          SelectDashboardDropdown: true,
          SelectTabDropdown: true,
        },
      },
    });
    await flushPromises();
    const formOf = () => (wrapper.findComponent(OFormReal).vm as any).form;

    // An edit abandoned by closing the dialog does not survive the next open.
    formOf().setFieldValue("panelTitle", "Edited");
    await flushPromises();
    await wrapper.setProps({ open: false });
    await flushPromises();
    expect(wrapper.findComponent(OFormReal).exists()).toBe(false);
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(formOf().state.values.panelTitle).toBe("Rate by zone · http_requests_total");

    (wrapper.vm as any).selectedDashboard = "dash-1";
    (wrapper.vm as any).activeTabId = "tab-1";
    await formOf().handleSubmit();
    await flushPromises();

    expect(mockAddPanel).toHaveBeenCalledWith(
      mockStore,
      "dash-1",
      expect.objectContaining({ title: "Rate by zone · http_requests_total" }),
      "default",
      "tab-1",
    );
  });
});

describe("AddToDashboard — product analytics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("tracks panel_added_to_dashboard once the panel is added", async () => {
    mockAddPanel.mockResolvedValueOnce({});
    const wrapper = createWrapper();
    await flushPromises();
    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "Panel" });
    await flushPromises();

    expect(analytics.track).toHaveBeenCalledTimes(1);
    expect(analytics.track).toHaveBeenCalledWith("panel_added_to_dashboard", { panel_count: 1 });
  });

  it("counts every panel in multi-panel mode", async () => {
    mockAddPanel.mockResolvedValue({});
    const wrapper = createWrapper({
      panels: [
        { title: "cpu", queries: [] },
        { title: "mem", queries: [] },
      ],
    });
    await flushPromises();
    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "" });
    await flushPromises();

    expect(analytics.track).toHaveBeenCalledWith("panel_added_to_dashboard", { panel_count: 2 });
  });

  it("counts the panels already written when a later one fails", async () => {
    mockAddPanel
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("Server error"));
    const wrapper = createWrapper({
      panels: [
        { title: "cpu", queries: [] },
        { title: "mem", queries: [] },
        { title: "disk", queries: [] },
      ],
    });
    await flushPromises();
    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "" });
    await flushPromises();

    expect(mockAddPanel).toHaveBeenCalledTimes(3);
    expect(analytics.track).toHaveBeenCalledTimes(1);
    expect(analytics.track).toHaveBeenCalledWith("panel_added_to_dashboard", { panel_count: 2 });
  });

  it("does not track when adding the panel fails", async () => {
    mockAddPanel.mockRejectedValueOnce(new Error("Server error"));
    const wrapper = createWrapper();
    await flushPromises();
    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "Panel" });
    await flushPromises();

    expect(analytics.track).not.toHaveBeenCalled();
  });
});

describe("AddToDashboard — multi-panel title list", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAddPanel.mockResolvedValue({});
  });

  const mountWithForm = (props: Record<string, any> = {}) =>
    mount(AddToDashboard, {
      props: { dashboardPanelData: { data: {} }, open: true, ...props },
      global: {
        stubs: {
          ODialog: { template: "<div><slot /></div>" },
          SelectFolderDropdown: true,
          SelectDashboardDropdown: true,
          SelectTabDropdown: true,
        },
      },
    });

  it("lists the panel titles instead of the panel title field", async () => {
    const wrapper = mountWithForm({
      panels: [
        { title: "Rate", queries: [] },
        { title: "Errors", queries: [] },
      ],
    });
    await flushPromises();

    const items = wrapper.findAll('[data-test="add-to-dashboard-panel-title"]');
    expect(items.map((i) => i.text())).toEqual(["Rate", "Errors"]);
    expect(wrapper.find('[data-test="metrics-new-dashboard-panel-title"]').exists()).toBe(false);
  });

  it("keeps the panel title field in single-panel mode", async () => {
    const wrapper = mountWithForm();
    await flushPromises();

    expect(wrapper.find('[data-test="add-to-dashboard-panel-titles"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="metrics-new-dashboard-panel-title"]').exists()).toBe(true);
  });

  it("submits multi-panel mode with no panel title", async () => {
    const wrapper = mountWithForm({ panels: [{ title: "Rate", queries: [] }] });
    await flushPromises();
    (wrapper.vm as any).selectedDashboard = "dash-1";
    (wrapper.vm as any).activeTabId = "tab-1";

    const form = (wrapper.findComponent(OFormReal).vm as any).form;
    await form.handleSubmit();
    await flushPromises();

    expect(mockAddPanel).toHaveBeenCalledTimes(1);
    expect(mockAddPanel.mock.calls[0][2].title).toBe("Rate");
  });
});

describe("AddToDashboard — retry after a partial failure", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const threePanels = () => [
    { title: "Rate", queries: [] },
    { title: "Errors", queries: [] },
    { title: "Duration", queries: [] },
  ];

  it("adds only the panels that failed on the next submit", async () => {
    mockAddPanel
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("Server error"))
      .mockResolvedValue({});
    const wrapper = createWrapper({ panels: threePanels() });
    await flushPromises();
    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";

    await wrapper.vm.onSubmit({ panelTitle: "" });
    await flushPromises();
    expect(mockAddPanel.mock.calls.map((c: any[]) => c[2].title)).toEqual(["Rate", "Errors"]);

    mockAddPanel.mockClear();
    await wrapper.vm.onSubmit({ panelTitle: "" });
    await flushPromises();

    expect(mockAddPanel.mock.calls.map((c: any[]) => c[2].title)).toEqual(["Errors", "Duration"]);
  });

  it("adds every panel again after a full success to the same dashboard", async () => {
    mockAddPanel.mockResolvedValue({});
    const wrapper = createWrapper({ panels: threePanels() });
    await flushPromises();
    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";
    await wrapper.vm.onSubmit({ panelTitle: "" });
    await flushPromises();

    mockAddPanel.mockClear();
    await wrapper.vm.onSubmit({ panelTitle: "" });
    await flushPromises();

    expect(mockAddPanel).toHaveBeenCalledTimes(3);
  });

  it("adds every panel again when the retry targets another dashboard", async () => {
    mockAddPanel.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("Server error"));
    const wrapper = createWrapper({ panels: threePanels() });
    await flushPromises();
    wrapper.vm.selectedDashboard = "dash-1";
    wrapper.vm.activeTabId = "tab-1";
    await wrapper.vm.onSubmit({ panelTitle: "" });
    await flushPromises();

    mockAddPanel.mockClear();
    mockAddPanel.mockResolvedValue({});
    wrapper.vm.selectedDashboard = "dash-2";
    await wrapper.vm.onSubmit({ panelTitle: "" });
    await flushPromises();

    expect(mockAddPanel).toHaveBeenCalledTimes(3);
  });
});

describe("AddToDashboard — remembers the last dashboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAddPanel.mockResolvedValue({});
    window.localStorage.clear();
  });

  afterEach(() => {
    mockStore.state.organizationData.folders = [];
    window.localStorage.clear();
  });

  const saveTo = async (folder: string, dashboard: string, tab: string) => {
    const wrapper = createWrapper();
    await flushPromises();
    wrapper.vm.activeFolderId = folder;
    wrapper.vm.selectedDashboard = dashboard;
    wrapper.vm.activeTabId = tab;
    await wrapper.vm.onSubmit({ panelTitle: "Panel" });
    await flushPromises();
    wrapper.unmount();
  };

  it("preselects the folder and dashboard used last time", async () => {
    mockStore.state.organizationData.folders = [{ folderId: "folder-9", name: "Ops" }];
    await saveTo("folder-9", "dash-9", "tab-9");

    const wrapper = createWrapper();
    await flushPromises();

    expect(wrapper.vm.activeFolderId).toBe("folder-9");
    expect(wrapper.find(".select-folder-dropdown").attributes("data-active-folder-id")).toBe(
      "folder-9",
    );
    expect(wrapper.find(".select-dashboard-dropdown").attributes("data-preferred")).toBe("dash-9");
  });

  it("preselects the remembered tab only on the remembered dashboard", async () => {
    mockStore.state.organizationData.folders = [{ folderId: "folder-9", name: "Ops" }];
    await saveTo("folder-9", "dash-9", "tab-9");

    const wrapper = createWrapper();
    await flushPromises();
    wrapper.vm.selectedDashboard = "dash-9";
    await flushPromises();
    expect(wrapper.find(".select-tab-dropdown").attributes("data-preferred-tab")).toBe("tab-9");

    wrapper.vm.selectedDashboard = "dash-other";
    await flushPromises();
    expect(wrapper.find(".select-tab-dropdown").attributes("data-preferred-tab")).toBeUndefined();
  });

  it("does not save a target when adding the panel fails", async () => {
    mockAddPanel.mockRejectedValueOnce(new Error("Server error"));
    mockStore.state.organizationData.folders = [{ folderId: "folder-9", name: "Ops" }];
    await saveTo("folder-9", "dash-9", "tab-9");

    const wrapper = createWrapper();
    await flushPromises();

    expect(wrapper.vm.activeFolderId).toBe("default");
  });

  it("falls back to the default folder when the remembered one is gone", async () => {
    mockStore.state.organizationData.folders = [{ folderId: "folder-9", name: "Ops" }];
    await saveTo("folder-9", "dash-9", "tab-9");
    mockStore.state.organizationData.folders = [];

    const wrapper = createWrapper();
    await flushPromises();

    expect(wrapper.vm.activeFolderId).toBe("default");
  });

  it("keeps the remembered target per user", async () => {
    mockStore.state.organizationData.folders = [{ folderId: "folder-9", name: "Ops" }];
    await saveTo("folder-9", "dash-9", "tab-9");
    mockStore.state.userInfo = { email: "other@example.com" };

    const wrapper = createWrapper();
    await flushPromises();
    mockStore.state.userInfo = { email: "user@example.com" };

    expect(wrapper.vm.activeFolderId).toBe("default");
  });
});

describe("AddToDashboard — license lock", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    delete (mockStore.state as any).zoConfig;
    vi.clearAllMocks();
  });

  it("keeps the dialog closed and lists no folders while dashboards is locked", async () => {
    (mockStore.state as any).zoConfig = { features: { dashboards: "locked" } };
    const wrapper = createWrapper();
    await flushPromises();
    expect(wrapper.findComponent({ name: "ODialog" }).props("open")).toBe(false);
    expect(mockGetFoldersList).not.toHaveBeenCalled();
  });

  it("opens and lists folders while dashboards is enabled", async () => {
    (mockStore.state as any).zoConfig = { features: { dashboards: "enabled" } };
    const wrapper = createWrapper();
    await flushPromises();
    expect(wrapper.findComponent({ name: "ODialog" }).props("open")).toBe(true);
    expect(mockGetFoldersList).toHaveBeenCalledWith(mockStore);
  });
});
