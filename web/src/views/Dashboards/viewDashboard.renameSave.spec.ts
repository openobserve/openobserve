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
import { reactive } from "vue";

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
  organizationData: {
    folders: [{ folderId: "default", name: "Default" }],
    allDashboardData: {},
    allDashboardListHash: {},
    allDashboardList: {},
  },
  zoConfig: { min_auto_refresh_interval: 5, auto_query_enabled: false },
});

// The real save code replaces the cached dashboard through these, as the store does.
vi.mock("vuex", async (importOriginal) => ({
  ...((await importOriginal()) as any),
  useStore: () => ({
    state: mockState,
    commit: vi.fn(),
    dispatch: vi.fn((name: string, payload: any) => {
      if (name === "setDashboardData") mockState.organizationData.allDashboardData = payload;
      if (name === "setAllDashboardListHash")
        mockState.organizationData.allDashboardListHash = payload;
      if (name === "setAllDashboardList") mockState.organizationData.allDashboardList = payload;
    }),
  }),
}));

vi.mock("@/utils/commons.ts", async (importOriginal) => ({
  ...((await importOriginal()) as any),
  getFoldersList: vi.fn().mockResolvedValue([]),
}));

const server: { doc: any; hash: number } = { doc: null, hash: 1 };
const otherDashboard = {
  dashboardId: "d2",
  title: "Other dashboard",
  version: 8,
  variables: { list: [] },
  tabs: [{ tabId: "t1", name: "Tab 1", panels: [] }],
};
vi.mock("@/services/dashboards", () => ({
  default: {
    save: vi.fn(),
    get_Dashboard: vi.fn(async (_org: string, id: string) => {
      const [doc, hash] = id === "d2" ? [otherDashboard, 50] : [server.doc, server.hash];
      return { data: { version: 8, v8: JSON.parse(JSON.stringify(doc)), hash } };
    }),
    list: vi.fn(async () => ({ data: { dashboards: [] } })),
  },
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

vi.mock("@/composables/useHomeDashboard", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    useHomeDashboard: (t: any) => ({ ...actual.useHomeDashboard(t), updateLabel: vi.fn() }),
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
import dashboardService from "@/services/dashboards";
import { getLoadedDashboardVersion, updateDashboard } from "@/utils/commons.ts";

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

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
};

const storeOnServer = async (_org: string, _id: string, body: any) => {
  server.doc = JSON.parse(JSON.stringify(body));
  server.hash += 1;
  return { data: {} };
};

const refuse = (status: number, gate?: Promise<void>) => async () => {
  if (gate) await gate;
  throw { response: { status }, message: `HTTP ${status}` };
};

const cachedTitle = () => mockState.organizationData.allDashboardData.d1.title;

describe("ViewDashboard inline title rename, with the real save code", () => {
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

  const input = () => wrapper.find('[data-test="dashboard-name-title-input"]');
  const shownTitle = () => wrapper.find('[data-test="dashboard-name-title-value"]').text();

  const blurTitle = async (value: string) => {
    await wrapper.find('[data-test="dashboard-name-title-trigger"]').trigger("click");
    await flushPromises();
    await input().setValue(value);
    await input().trigger("blur");
    await flushPromises();
  };

  beforeEach(() => {
    route.query = { dashboard: "d1", folder: "default", tab: "t1", period: "15m" };
    const doc = {
      dashboardId: "d1",
      title: OLD_TITLE,
      version: 8,
      variables: { list: [] },
      tabs: [{ tabId: "t1", name: "Tab 1", panels: [] }],
    };
    server.doc = JSON.parse(JSON.stringify(doc));
    server.hash = 1;
    mockState.organizationData.allDashboardData = { d1: doc };
    mockState.organizationData.allDashboardListHash = { d1: "1" };
    vi.mocked(dashboardService.save).mockReset();
    vi.mocked(dashboardService.save).mockImplementation(storeOnServer);
    showPositiveNotification.mockClear();
    showErrorNotification.mockClear();
    openConflict.mockClear();
    localStorage.clear();
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  it("keeps the newer name on screen while a second rename saves", async () => {
    await mountDashboard();
    await blurTitle("First");
    expect(shownTitle()).toBe("First");

    const second = deferred();
    vi.mocked(dashboardService.save).mockImplementationOnce(async (...args: any[]) => {
      await second.promise;
      return storeOnServer(...(args as [string, string, any]));
    });
    await blurTitle("Second");
    expect(shownTitle()).toBe("Second");

    second.resolve();
    await flushPromises();
    expect(shownTitle()).toBe("Second");
    expect(server.doc.title).toBe("Second");
  });

  it("puts the saved name back on screen when a later rename is refused", async () => {
    await mountDashboard();
    await blurTitle("First");
    vi.mocked(dashboardService.save).mockImplementationOnce(refuse(403));

    await blurTitle("Second");

    expect(shownTitle()).toBe("First");
    expect(cachedTitle()).toBe("First");
    expect(showErrorNotification).toHaveBeenCalledWith("HTTP 403");
  });

  it("puts the original name back when two queued renames are both refused", async () => {
    await mountDashboard();
    const first = deferred();
    vi.mocked(dashboardService.save)
      .mockImplementationOnce(refuse(403, first.promise))
      .mockImplementationOnce(refuse(403));

    await blurTitle("First");
    await blurTitle("Second");
    expect(shownTitle()).toBe("Second");
    first.resolve();
    await flushPromises();

    expect(dashboardService.save).toHaveBeenCalledTimes(2);
    expect(shownTitle()).toBe(OLD_TITLE);
    expect(cachedTitle()).toBe(OLD_TITLE);
  });

  it("leaves the cached copy and hash of a dashboard opened while a queued rename saved", async () => {
    await mountDashboard();
    const first = deferred();
    vi.mocked(dashboardService.save).mockImplementationOnce(async (...args: any[]) => {
      await first.promise;
      return storeOnServer(...(args as [string, string, any]));
    });
    await blurTitle("First");
    await blurTitle("Second");
    route.query = { dashboard: "d2", folder: "default", tab: "t1", period: "15m" };
    await wrapper.vm.loadDashboard();
    await flushPromises();

    first.resolve();
    await flushPromises();

    expect(server.doc.title).toBe("Second");
    expect(shownTitle()).toBe("Other dashboard");
    expect(mockState.organizationData.allDashboardData.d1).toBeUndefined();
    expect(mockState.organizationData.allDashboardListHash).toEqual({ d2: "50" });
    expect(getLoadedDashboardVersion("d2")?.hash).toBe("50");

    vi.mocked(dashboardService.save).mockClear();
    const store = { state: mockState, dispatch: vi.fn() };
    await updateDashboard(store, "test-org", "d2", wrapper.vm.currentDashboardData.data, "default");
    expect(vi.mocked(dashboardService.save).mock.calls.map((call) => [call[1], call[4]])).toEqual([
      ["d2", "50"],
    ]);
  });

  it("keeps the new name on screen and in the working copy when the rename conflicts", async () => {
    await mountDashboard();
    vi.mocked(dashboardService.save).mockImplementationOnce(refuse(409));

    await blurTitle("Checkout p99");

    expect(openConflict).toHaveBeenCalledTimes(1);
    expect(shownTitle()).toBe("Checkout p99");
    expect(cachedTitle()).toBe("Checkout p99");
    expect(showErrorNotification).not.toHaveBeenCalled();
  });
});
