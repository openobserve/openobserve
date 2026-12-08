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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { computed, reactive } from "vue";
import { readEditorDraft, writeEditorDraft } from "@/utils/drafts/editorDraftStore";
import { useRecentlyViewed } from "@/components/commandPalette/useRecentlyViewed";

const route = reactive<{ path: string; params: Record<string, any>; query: Record<string, any> }>({
  path: "/dashboards/view",
  params: {},
  query: {},
});

vi.mock("vue-router", () => ({
  useRoute: () => route,
  useRouter: () => ({
    push: vi.fn().mockResolvedValue(undefined),
    replace: vi.fn().mockResolvedValue(undefined),
    back: vi.fn(),
    options: { history: { state: { back: null } } },
    afterEach: vi.fn(() => vi.fn()),
  }),
  onBeforeRouteLeave: vi.fn(),
  onBeforeRouteUpdate: vi.fn(),
}));

const mockState: Record<string, any> = reactive({
  selectedOrganization: { identifier: "test-org" },
  userInfo: { email: "me@x.io" },
  printMode: false,
  kioskMode: false,
  timezone: "UTC",
  organizationData: { folders: [{ folderId: "default", name: "Default" }], allDashboardData: {} },
  zoConfig: { min_auto_refresh_interval: 5, auto_query_enabled: false },
});

vi.mock("vuex", async (importOriginal) => ({
  ...((await importOriginal()) as any),
  useStore: () => ({ state: mockState, commit: vi.fn(), dispatch: vi.fn() }),
}));

// Reactive like the store's dashboard cache, so an in-place title edit re-renders the header.
const dashboards: Record<string, any> = reactive({});

vi.mock("@/utils/commons.ts", async (importOriginal) => ({
  ...((await importOriginal()) as any),
  getDashboard: vi.fn(async (_store: any, id: string) => dashboards[id]),
  getFoldersList: vi.fn().mockResolvedValue([]),
  renameDashboard: vi.fn(),
}));

const showPositiveNotification = vi.fn();
const showErrorNotification = vi.fn();
vi.mock("@/composables/useNotifications", () => ({
  default: () => ({
    showPositiveNotification,
    showErrorNotification,
    showConfictErrorNotificationWithRefreshBtn: vi.fn(),
  }),
}));

const openConflict = vi.fn();
vi.mock("@/composables/dashboard/useDashboardSaveConflict", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    useDashboardSaveConflict: () => ({
      isConflict: actual.isDashboardConflictError,
      openConflict,
    }),
  };
});

const updateLabel = vi.fn();
vi.mock("@/composables/useHomeDashboard", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    useHomeDashboard: (t: any) => ({ ...actual.useHomeDashboard(t), updateLabel }),
  };
});

vi.mock("@/services/reports", () => ({ default: { list: vi.fn() } }));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/composables/dashboard/useCancelQuery", () => ({
  default: () => ({
    traceIdRef: { value: null },
    searchRequestTraceIds: vi.fn(),
    cancelQuery: vi.fn(),
  }),
}));
vi.mock("moment-timezone", () => ({
  default: vi.fn(() => ({ tz: vi.fn().mockReturnThis(), format: vi.fn().mockReturnValue("") })),
}));

import ViewDashboard from "@/views/Dashboards/ViewDashboard.vue";
import i18n from "@/locales";
import { getDashboard, renameDashboard } from "@/utils/commons.ts";

const OLD_TITLE = "Checkout latency";

const RenderDashboardChartsStub = {
  name: "RenderDashboardCharts",
  methods: {
    syncAllPanelDateTimePickers: vi.fn(),
    commitAllVariables: vi.fn(),
    getUrlParams: () => ({}),
    syncGridToLayout: vi.fn(),
  },
  template: "<div />",
};

const settingsDraftScope = {
  kind: "dashboard_settings" as const,
  org: "test-org",
  entityId: "d1",
  userEmail: "me@x.io",
};

const keepSettingsDraft = (name: string) =>
  writeEditorDraft(settingsDraftScope, {
    data: {
      tab: "generalSettings",
      general: {
        values: {
          name,
          description: "edited, not saved",
          showDynamicFilters: false,
          defaultRefreshInterval: 0,
        },
        dateTime: null,
      },
      variable: null,
      tabRename: null,
    },
  });

const keptDraftValues = () => readEditorDraft<any>(settingsDraftScope)?.data.general.values;

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
};

describe("ViewDashboard inline title rename", () => {
  let wrapper: any;

  const mountDashboard = async () => {
    wrapper = shallowMount(ViewDashboard, {
      attachTo: document.body,
      global: {
        plugins: [i18n],
        renderStubDefaultSlot: true,
        stubs: {
          OPageLayout: { template: '<div><slot name="title" /></div>' },
          OInlineEdit: false,
          RenderDashboardCharts: RenderDashboardChartsStub,
        },
      },
    });
    await flushPromises();
  };

  const trigger = () => wrapper.find('[data-test="dashboard-name-title-trigger"]');
  const input = () => wrapper.find('[data-test="dashboard-name-title-input"]');
  const shownTitle = () => wrapper.find('[data-test="dashboard-name-title-value"]').text();

  const typeTitle = async (value: string) => {
    await trigger().trigger("click");
    await flushPromises();
    await input().setValue(value);
  };

  const commitTitle = async (value: string) => {
    await typeTitle(value);
    await input().trigger("keydown", { key: "Enter" });
    await flushPromises();
  };

  // Commits "First" and, while its save is held, "Second"; the returned release lets the first save finish.
  const commitTwoRenames = async () => {
    const first = deferred();
    vi.mocked(renameDashboard).mockImplementationOnce(async (_store, id, _folder, title) => {
      await first.promise;
      dashboards[id] = { ...dashboards[id], title };
    });
    await typeTitle("First");
    await input().trigger("blur");
    await flushPromises();
    await typeTitle("Second");
    await input().trigger("blur");
    await flushPromises();
    return first.resolve;
  };

  const savedRenames = () =>
    vi.mocked(renameDashboard).mock.calls.map((call) => [call[1], call[2], call[3]]);

  beforeEach(() => {
    route.path = "/dashboards/view";
    route.query = { dashboard: "d1", folder: "default", tab: "t1", period: "15m" };
    dashboards.d1 = {
      dashboardId: "d1",
      title: OLD_TITLE,
      variables: { list: [] },
      tabs: [{ tabId: "t1", name: "Tab 1", panels: [] }],
    };
    mockState.printMode = false;
    mockState.kioskMode = false;
    vi.mocked(getDashboard).mockClear();
    vi.mocked(renameDashboard).mockReset();
    // The save stores a fresh copy, so the header must not depend on the copy it shows being edited in place.
    vi.mocked(renameDashboard).mockImplementation(async (_store, id, _folder, title) => {
      dashboards[id] = { ...dashboards[id], title };
    });
    updateLabel.mockClear();
    showPositiveNotification.mockClear();
    showErrorNotification.mockClear();
    openConflict.mockClear();
    localStorage.clear();
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  it("saves the trimmed title when the header name is committed", async () => {
    await mountDashboard();

    await commitTitle("  Checkout p99  ");

    expect(renameDashboard).toHaveBeenCalledTimes(1);
    expect(renameDashboard).toHaveBeenCalledWith(
      expect.anything(),
      "d1",
      "default",
      "Checkout p99",
    );
    expect(shownTitle()).toBe("Checkout p99");
    expect(showPositiveNotification).toHaveBeenCalledWith(
      i18n.global.t("dashboard.generalSettingsPage.updatedSuccessfully"),
    );
  });

  it("restores the old title on Escape and saves nothing", async () => {
    await mountDashboard();

    await typeTitle("Something else");
    await input().trigger("keydown", { key: "Escape" });
    await flushPromises();

    expect(renameDashboard).not.toHaveBeenCalled();
    expect(shownTitle()).toBe(OLD_TITLE);
  });

  it.each([
    ["an empty", "   "],
    ["an unchanged", OLD_TITLE],
  ])("keeps the old title and saves nothing for %s name", async (_label, value) => {
    await mountDashboard();

    await commitTitle(value);

    expect(renameDashboard).not.toHaveBeenCalled();
    expect(shownTitle()).toBe(OLD_TITLE);
  });

  it.each([
    ["print mode", () => (mockState.printMode = true)],
    ["TV mode", () => (mockState.kioskMode = true)],
  ])("shows the title read-only in %s", async (_label, enter) => {
    enter();
    await mountDashboard();

    expect(trigger().exists()).toBe(false);
    expect(shownTitle()).toBe(OLD_TITLE);
  });

  it("shows the title read-only while the layout is being edited", async () => {
    await mountDashboard();
    expect(trigger().exists()).toBe(true);

    wrapper.vm.enterLayoutEdit();
    await flushPromises();

    expect(trigger().exists()).toBe(false);
    expect(wrapper.find('[data-test="dashboard-edit-badge"]').exists()).toBe(true);
  });

  it("opens the conflict dialog with the rename as my change when the save conflicts", async () => {
    vi.mocked(renameDashboard).mockRejectedValueOnce({ response: { status: 409 } });
    await mountDashboard();

    await commitTitle("Checkout p99");

    expect(openConflict).toHaveBeenCalledWith(
      expect.objectContaining({
        dashboardId: "d1",
        folderId: "default",
        change: i18n.global.t("dashboard.saveConflict.change.renamedDashboard", {
          from: OLD_TITLE,
          to: "Checkout p99",
        }),
      }),
    );
    expect(showErrorNotification).not.toHaveBeenCalled();
    expect(shownTitle()).toBe("Checkout p99");
  });

  it("puts the old title back and reports the error when the save is refused", async () => {
    vi.mocked(renameDashboard).mockRejectedValueOnce({
      response: { status: 403 },
      message: "Unauthorized Access",
    });
    await mountDashboard();

    await commitTitle("Checkout p99");

    expect(shownTitle()).toBe(OLD_TITLE);
    expect(showErrorNotification).toHaveBeenCalledWith("Unauthorized Access");
    expect(openConflict).not.toHaveBeenCalled();
  });

  it("writes the new name into a kept settings draft so it cannot save the old name back", async () => {
    keepSettingsDraft(OLD_TITLE);
    await mountDashboard();

    await commitTitle("Checkout p99");

    expect(keptDraftValues()).toMatchObject({
      name: "Checkout p99",
      description: "edited, not saved",
    });
  });

  it("leaves a kept draft whose name was changed on purpose", async () => {
    keepSettingsDraft("Checkout p95 (draft)");
    await mountDashboard();

    await commitTitle("Checkout p99");

    expect(keptDraftValues().name).toBe("Checkout p95 (draft)");
  });

  it("keeps the page as it is after a save: no reload, so leaving mid-save lands nowhere and panels do not re-run", async () => {
    await mountDashboard();
    expect(getDashboard).toHaveBeenCalledTimes(1);

    await commitTitle("Checkout p99");

    expect(renameDashboard).toHaveBeenCalledTimes(1);
    expect(getDashboard).toHaveBeenCalledTimes(1);
    expect(showErrorNotification).not.toHaveBeenCalled();
  });

  it("puts the new name on the Home pin after a save", async () => {
    await mountDashboard();

    await commitTitle("Checkout p99");

    expect(updateLabel).toHaveBeenCalledWith("test-org", "d1", "Checkout p99");
  });

  it("applies the rename to the kept draft and the Home pin only when the conflict is overwritten", async () => {
    vi.mocked(renameDashboard).mockRejectedValueOnce({ response: { status: 409 } });
    keepSettingsDraft(OLD_TITLE);
    await mountDashboard();
    await commitTitle("Checkout p99");
    const { onResolved } = openConflict.mock.calls[0][0];

    await onResolved("reloaded");
    expect(keptDraftValues().name).toBe(OLD_TITLE);
    expect(updateLabel).not.toHaveBeenCalled();

    await onResolved("overwritten");
    expect(keptDraftValues().name).toBe("Checkout p99");
    expect(updateLabel).toHaveBeenCalledWith("test-org", "d1", "Checkout p99");
  });

  it("saves nothing when a stored title with surrounding spaces is opened and left untyped", async () => {
    dashboards.d1.title = `  ${OLD_TITLE}  `;
    await mountDashboard();

    await trigger().trigger("click");
    await flushPromises();
    await input().trigger("blur");
    await flushPromises();

    expect(renameDashboard).not.toHaveBeenCalled();
  });

  it("saves a second rename only after the first one has finished", async () => {
    const first = deferred();
    vi.mocked(renameDashboard).mockImplementationOnce(async (_store, id, _folder, title) => {
      await first.promise;
      dashboards[id] = { ...dashboards[id], title };
    });
    await mountDashboard();

    await typeTitle("First");
    await input().trigger("blur");
    await flushPromises();
    await commitTitle("Second");
    expect(vi.mocked(renameDashboard).mock.calls.map((call) => call[3])).toEqual(["First"]);

    first.resolve();
    await flushPromises();
    expect(vi.mocked(renameDashboard).mock.calls.map((call) => call[3])).toEqual([
      "First",
      "Second",
    ]);
    expect(shownTitle()).toBe("Second");
  });

  it("saves a rename queued before leaving for the list on the dashboard it was typed on", async () => {
    await mountDashboard();
    const releaseFirst = await commitTwoRenames();

    route.path = "/dashboards";
    route.query = { folder: "default" };
    await flushPromises();
    releaseFirst();
    await flushPromises();

    expect(savedRenames()).toEqual([
      ["d1", "default", "First"],
      ["d1", "default", "Second"],
    ]);
    expect(showErrorNotification).not.toHaveBeenCalled();
  });

  it("saves a rename queued before a drilldown on the dashboard it was typed on, not the one opened", async () => {
    dashboards.d2 = {
      dashboardId: "d2",
      title: "Other dashboard",
      variables: { list: [] },
      tabs: [{ tabId: "t1", name: "Tab 1", panels: [] }],
    };
    await mountDashboard();
    const releaseFirst = await commitTwoRenames();

    route.query = { dashboard: "d2", folder: "default", tab: "t1", period: "15m" };
    await wrapper.vm.loadDashboard();
    await flushPromises();
    releaseFirst();
    await flushPromises();

    expect(savedRenames()).toEqual([
      ["d1", "default", "First"],
      ["d1", "default", "Second"],
    ]);
    expect(shownTitle()).toBe("Other dashboard");
    expect(dashboards.d2.title).toBe("Other dashboard");
    expect(updateLabel).not.toHaveBeenCalledWith("test-org", "d2", expect.anything());
  });

  it("puts the new name in the recently viewed list after a save", async () => {
    const recent = useRecentlyViewed({
      deployment: computed(() => "test"),
      subject: computed(() => "me@x.io"),
      org: computed(() => "test-org"),
    });
    const recentName = () => recent.items.value.find((visit) => visit.id === "d1")?.name;
    await mountDashboard();
    expect(recentName()).toBe(OLD_TITLE);

    await commitTitle("Checkout p99");

    expect(recentName()).toBe("Checkout p99");
  });

  it("lets a loaded dashboard with an empty title be renamed", async () => {
    dashboards.d1.title = "";
    await mountDashboard();

    expect(trigger().exists()).toBe(true);
  });

  it("names the heading's control after the dashboard, not the field", async () => {
    await mountDashboard();

    expect(trigger().attributes("aria-label")).toBe(
      i18n.global.t("dashboard.renameDashboard", { title: OLD_TITLE }),
    );
  });
});
