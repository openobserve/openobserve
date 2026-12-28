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
import { shallowMount, flushPromises, type VueWrapper } from "@vue/test-utils";
import { createStore } from "vuex";
import { createRouter, createWebHistory, type Router } from "vue-router";
import i18n from "@/locales";

const notify = vi.hoisted(() => ({
  warning: vi.fn(),
  error: vi.fn(),
  positive: vi.fn(),
}));
const rowsByFolder = vi.hoisted(() => ({}) as Record<string, unknown[]>);

vi.mock("@/utils/commons", () => ({
  deleteDashboardById: vi.fn(),
  deleteFolderById: vi.fn(),
  evictDashboardsFromCache: vi.fn(),
  getAllDashboards: vi.fn().mockResolvedValue([]),
  getAllDashboardsByFolderId: vi.fn().mockResolvedValue([]),
  loadDashboardsByFolderId: vi.fn(),
  getDashboard: vi.fn().mockResolvedValue({}),
  getFoldersList: vi.fn().mockResolvedValue(undefined),
  getFoldersListByType: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/settings", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getSetting: vi.fn().mockResolvedValue({ data: null }),
      setOrgSetting: vi.fn().mockResolvedValue({}),
      setUserSetting: vi.fn().mockResolvedValue({}),
    },
  });
});
vi.mock("@/lib/vue-shortcut-manager", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/vue-shortcut-manager")>()),
  useShortcuts: vi.fn(),
}));
vi.mock("@/composables/useNotifications", () => ({
  default: () => ({
    showPositiveNotification: notify.positive,
    showErrorNotification: notify.error,
    showWarningNotification: notify.warning,
  }),
}));

import Dashboards from "./Dashboards.vue";
import { getFoldersList, getFoldersListByType, loadDashboardsByFolderId } from "@/utils/commons";
import { queryClient } from "@/composables/query/queryClient";
import { folderKeys } from "@/services/common.querykeys";

const FOLDERS = [
  { folderId: "default", name: "default" },
  { folderId: "payments", name: "Payments team" },
];

const buildStore = (folders = FOLDERS) =>
  createStore({
    state: {
      selectedOrganization: { identifier: "test-org" },
      userInfo: { name: "Test User" },
      zoConfig: { public_dashboards_enabled: false },
      timezone: "UTC",
      organizationData: {
        folders: [...folders],
        foldersByType: { dashboards: [...folders] },
        allDashboardList: { default: [] },
      },
    },
  });

const buildRouter = () =>
  createRouter({
    history: createWebHistory(),
    routes: [
      { path: "/dashboards", name: "dashboards", component: { template: "<div />" } },
      { path: "/logs", name: "logs", component: { template: "<div />" } },
    ],
  });

const mountAt = async (
  router: Router,
  store: ReturnType<typeof buildStore>,
  query: Record<string, string>,
) => {
  await router.push({ path: "/dashboards", query });
  const w = shallowMount(Dashboards, {
    global: {
      plugins: [store, router, i18n],
      provide: { store },
      stubs: {
        OPageLayout: { template: "<div><slot name='actions' /><slot /></div>" },
        OButton: { template: "<button @click=\"$emit('click')\"><slot /></button>" },
        OTable: {
          name: "OTable",
          props: ["loading"],
          template: "<div data-test='dashboard-table'><slot v-if='!loading' name='empty' /></div>",
        },
      },
    },
  });
  await flushPromises();
  return w;
};

const notFoundText = () => i18n.global.t("dashboard.dashboards.folderNotFound");
const loadedFolderIds = () => vi.mocked(loadDashboardsByFolderId).mock.calls.map((c) => c[1]);

describe("Dashboards.vue unknown folder in the URL", () => {
  let wrapper: VueWrapper | undefined;
  let router: Router;
  let store: ReturnType<typeof buildStore>;

  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(rowsByFolder)) delete rowsByFolder[k];
    vi.mocked(getFoldersList).mockResolvedValue(undefined);
    vi.mocked(loadDashboardsByFolderId).mockImplementation((async (
      _store: unknown,
      folderId: string,
      opts: { apply: (rows: unknown[]) => void; loading?: { value: boolean } },
    ) => {
      opts.apply(rowsByFolder[folderId] ?? []);
      // The real helper clears loading when the fetch settles.
      if (opts.loading) opts.loading.value = false;
    }) as never);
    router = buildRouter();
    store = buildStore();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
  });

  it("falls back to the default folder, says so, and corrects the URL in place", async () => {
    const push = vi.spyOn(router, "push");
    const replace = vi.spyOn(router, "replace");
    wrapper = await mountAt(router, store, { folder: "doesnotexist" });

    expect(router.currentRoute.value.query.folder).toBe("default");
    expect(notify.warning).toHaveBeenCalledTimes(1);
    expect(notify.warning).toHaveBeenCalledWith(notFoundText());
    expect(loadedFolderIds()).toContain("default");
    expect(replace).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ folder: "default" }) }),
    );
    expect(push).not.toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ folder: "default" }) }),
    );
  });

  it("keeps a listed folder, even when it is empty", async () => {
    wrapper = await mountAt(router, store, { folder: "payments" });

    expect(router.currentRoute.value.query.folder).toBe("payments");
    expect(notify.warning).not.toHaveBeenCalled();
    expect(loadedFolderIds()).toEqual(["payments"]);
  });

  it("keeps an unlisted folder whose dashboards the user can still read", async () => {
    rowsByFolder.hidden = [{ dashboardId: "d1", title: "Checkout latency" }];
    wrapper = await mountAt(router, store, { folder: "hidden" });

    expect(router.currentRoute.value.query.folder).toBe("hidden");
    expect(notify.warning).not.toHaveBeenCalled();
  });

  it("keeps a folder a teammate created after the cached folder list was read, refreshing the rail in the same re-read", async () => {
    vi.mocked(getFoldersList).mockImplementation((async () => {
      if (vi.mocked(getFoldersList).mock.calls.length > 1) {
        store.state.organizationData.folders.push({ folderId: "fresh", name: "Fresh" });
      }
    }) as never);
    wrapper = await mountAt(router, store, { folder: "fresh" });

    expect(getFoldersList).toHaveBeenCalledTimes(2);
    expect(getFoldersListByType).toHaveBeenCalledTimes(1);
    expect(getFoldersListByType).toHaveBeenCalledWith(store, "dashboards");
    expect(router.currentRoute.value.query.folder).toBe("fresh");
    expect(notify.warning).not.toHaveBeenCalled();
  });

  it("bypasses the folders staleTime before re-reading the folder list", async () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
    let invalidatedBeforeReread = false;
    vi.mocked(getFoldersList).mockImplementation((async () => {
      if (vi.mocked(getFoldersList).mock.calls.length === 2) {
        invalidatedBeforeReread = invalidate.mock.calls.length > 0;
      }
    }) as never);
    wrapper = await mountAt(router, store, { folder: "doesnotexist" });

    expect(getFoldersList).toHaveBeenCalledTimes(2);
    expect(invalidatedBeforeReread).toBe(true);
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: folderKeys.list("test-org", "dashboards"),
      exact: true,
      refetchType: "none",
    });
    invalidate.mockRestore();
  });

  it("does not redirect while the folder list is still loading", async () => {
    let release: () => void = () => {};
    vi.mocked(getFoldersList).mockReturnValue(new Promise<void>((r) => (release = r)) as never);
    wrapper = await mountAt(router, store, { folder: "doesnotexist" });

    expect(router.currentRoute.value.query.folder).toBe("doesnotexist");
    expect(notify.warning).not.toHaveBeenCalled();
    expect(loadedFolderIds()).toEqual([]);

    release();
    await flushPromises();
    expect(router.currentRoute.value.query.folder).toBe("default");
    expect(notify.warning).toHaveBeenCalledTimes(1);
  });

  it("does not call a folder missing when the folder list could not be read", async () => {
    vi.mocked(getFoldersList).mockRejectedValue(new Error("boom") as never);
    wrapper = await mountAt(router, store, { folder: "doesnotexist" });

    expect(router.currentRoute.value.query.folder).toBe("doesnotexist");
    expect(notify.warning).not.toHaveBeenCalled();
  });

  it("does not re-read or redirect when only the first folder-list read failed", async () => {
    vi.mocked(getFoldersList).mockRejectedValueOnce(new Error("boom") as never);
    wrapper = await mountAt(router, store, { folder: "doesnotexist" });

    expect(getFoldersList).toHaveBeenCalledTimes(1);
    expect(getFoldersListByType).not.toHaveBeenCalled();
    expect(router.currentRoute.value.query.folder).toBe("doesnotexist");
    expect(notify.warning).not.toHaveBeenCalled();
  });

  it("leaves a forbidden folder to the access state instead of the not-found fallback", async () => {
    vi.mocked(loadDashboardsByFolderId).mockRejectedValue({ response: { status: 403 } } as never);
    wrapper = await mountAt(router, store, { folder: "doesnotexist" });

    expect(router.currentRoute.value.query.folder).toBe("doesnotexist");
    expect(notify.warning).not.toHaveBeenCalled();
  });

  it("shows the load error and keeps the folder when the server fails with a 500", async () => {
    vi.mocked(loadDashboardsByFolderId).mockRejectedValue({
      response: { status: 500 },
      message: "Request failed with status code 500",
    } as never);
    wrapper = await mountAt(router, store, { folder: "doesnotexist" });

    expect(notify.error).toHaveBeenCalledTimes(1);
    expect(notify.warning).not.toHaveBeenCalled();
    expect(router.currentRoute.value.query.folder).toBe("doesnotexist");
  });

  it("leaves the default folder and a missing folder param alone", async () => {
    wrapper = await mountAt(router, store, { folder: "default" });
    expect(router.currentRoute.value.query.folder).toBe("default");
    wrapper.unmount();

    wrapper = await mountAt(router, buildStore(), {});
    expect(router.currentRoute.value.query.folder).toBe("default");
    expect(notify.warning).not.toHaveBeenCalled();
  });

  it("falls back when the rail later points at a folder that is gone", async () => {
    wrapper = await mountAt(router, store, { folder: "payments" });
    wrapper.findComponent({ name: "FolderList" }).vm.$emit("update:activeFolderId", "deleted");
    await flushPromises();

    expect(router.currentRoute.value.query.folder).toBe("default");
    expect(notify.warning).toHaveBeenCalledTimes(1);
  });

  it("keeps the page the user came from in history when the missing folder was opened from a row", async () => {
    wrapper = await mountAt(router, store, { folder: "payments" });
    const push = vi.spyOn(router, "push");
    const replace = vi.spyOn(router, "replace");
    wrapper.findComponent({ name: "FolderList" }).vm.$emit("update:activeFolderId", "deleted");
    await flushPromises();

    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ folder: "default" }) }),
    );
    expect(replace).not.toHaveBeenCalled();
  });

  describe("while the folder list is re-read", () => {
    let settle: (fail?: boolean) => void = () => {};

    beforeEach(() => {
      vi.mocked(getFoldersList).mockImplementation((() => {
        if (vi.mocked(getFoldersList).mock.calls.length === 1) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
          settle = (fail) => (fail ? reject(new Error("boom")) : resolve());
        });
      }) as never);
    });

    it("keeps loading until the re-read settles, then falls back", async () => {
      wrapper = await mountAt(router, store, { folder: "doesnotexist" });
      expect((wrapper.vm as any).loading).toBe(true);
      expect(wrapper.findComponent({ name: "OTable" }).props("loading")).toBe(true);
      expect(wrapper.find("o-empty-state-stub").exists()).toBe(false);
      expect(notify.warning).not.toHaveBeenCalled();

      settle();
      await flushPromises();
      expect((wrapper.vm as any).loading).toBe(false);
      expect(router.currentRoute.value.query.folder).toBe("default");
    });

    it("stops loading when the re-read fails and keeps the folder", async () => {
      wrapper = await mountAt(router, store, { folder: "doesnotexist" });
      expect((wrapper.vm as any).loading).toBe(true);
      expect(wrapper.find("o-empty-state-stub").exists()).toBe(false);

      settle(true);
      await flushPromises();
      expect((wrapper.vm as any).loading).toBe(false);
      expect(router.currentRoute.value.query.folder).toBe("doesnotexist");
      expect(notify.warning).not.toHaveBeenCalled();
    });

    it("stays silent when the user left the page before the re-read succeeded", async () => {
      const push = vi.spyOn(router, "push");
      const replace = vi.spyOn(router, "replace");
      wrapper = await mountAt(router, store, { folder: "doesnotexist" });
      await router.push("/logs");
      wrapper.unmount();
      wrapper = undefined;
      push.mockClear();
      replace.mockClear();

      settle();
      await flushPromises();
      expect(notify.warning).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
    });

    it("does not pull the user back when the re-read fails after they left the page", async () => {
      const push = vi.spyOn(router, "push");
      const replace = vi.spyOn(router, "replace");
      wrapper = await mountAt(router, store, { folder: "doesnotexist" });
      await router.push("/logs");
      wrapper.unmount();
      wrapper = undefined;
      push.mockClear();
      replace.mockClear();

      settle(true);
      await flushPromises();
      expect(notify.warning).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
    });

    it("keeps the folder the user switched to while the re-read was pending", async () => {
      wrapper = await mountAt(router, store, { folder: "doesnotexist" });
      wrapper.findComponent({ name: "FolderList" }).vm.$emit("update:activeFolderId", "payments");
      await flushPromises();

      settle();
      await flushPromises();
      expect(router.currentRoute.value.query.folder).toBe("payments");
      expect(notify.warning).not.toHaveBeenCalled();
    });

    it("does not rewrite the newer folder's query when the stale landing run settles", async () => {
      const push = vi.spyOn(router, "push");
      const replace = vi.spyOn(router, "replace");
      wrapper = await mountAt(router, store, { folder: "doesnotexist", page: "3" });
      wrapper.findComponent({ name: "FolderList" }).vm.$emit("update:activeFolderId", "payments");
      await flushPromises();
      expect(router.currentRoute.value.query.folder).toBe("payments");
      push.mockClear();
      replace.mockClear();

      settle();
      await flushPromises();
      expect(push).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      expect(router.currentRoute.value.query.folder).toBe("payments");
      expect(router.currentRoute.value.query.page).toBeUndefined();
    });

    it("keeps loading for the newer folder when the older re-read settles first", async () => {
      wrapper = await mountAt(router, store, { folder: "doesnotexist" });
      let finishPayments: () => void = () => {};
      vi.mocked(loadDashboardsByFolderId).mockImplementation(((
        _store: unknown,
        _folderId: string,
        opts: { apply: (rows: unknown[]) => void; loading?: { value: boolean } },
      ) => {
        if (opts.loading) opts.loading.value = true;
        return new Promise<void>((resolve) => {
          finishPayments = () => {
            opts.apply([]);
            if (opts.loading) opts.loading.value = false;
            resolve();
          };
        });
      }) as never);
      wrapper.findComponent({ name: "FolderList" }).vm.$emit("update:activeFolderId", "payments");
      await flushPromises();

      settle();
      await flushPromises();
      expect(router.currentRoute.value.query.folder).not.toBe("default");
      expect((wrapper.vm as any).loading).toBe(true);

      finishPayments();
      await flushPromises();
      expect((wrapper.vm as any).loading).toBe(false);
      expect(router.currentRoute.value.query.folder).toBe("payments");
    });
  });
});
