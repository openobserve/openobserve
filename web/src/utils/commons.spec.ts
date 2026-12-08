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

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AxiosResponse } from "axios";
import {
  modifySQLQuery,
  getConsumableDateTime,
  getAllDashboards,
  getFoldersListByType,
  getAllDashboardsByFolderId,
  evictDashboardsFromCache,
  getTabDataFromTabId,
  addPanel,
  addVariable,
  deleteVariable,
  deletePanel,
  updateVariable,
  updatePanel,
  deleteDashboardById,
  getPanel,
  getPanelId,
  getTabId,
  deleteTab,
  editTab,
  renameDashboard,
  addTab,
  movePanelToAnotherTab,
  getFoldersList,
  deleteFolderById,
  deleteFolderByIdByType,
  createFolder,
  createFolderByType,
  updateFolder,
  updateFolderByType,
  moveDashboardToAnotherFolder,
  moveModuleToAnotherFolder,
  checkIfVariablesAreLoaded,
  getDashboard,
  fetchLatestDashboard,
  fetchServerDashboard,
  getLoadedDashboardVersion,
  hasUnsavedDashboardEdits,
  isDashboardStoredAtOldVersion,
  findDashboardFolderId,
} from "./commons";
import { convertDashboardSchemaVersion } from "./dashboard/convertDashboardSchemaVersion";
import { gt } from "@/types/i18n";

// Mock dependencies
vi.mock("../services/dashboards", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn(),
      get_Dashboard: vi.fn(),
      save: vi.fn(),
      delete: vi.fn(),
      list_Folders: vi.fn(),
      delete_Folder: vi.fn(),
      new_Folder: vi.fn(),
      edit_Folder: vi.fn(),
      move_Dashboard: vi.fn(),
    },
  });
});

vi.mock("../services/common", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list_Folders: vi.fn(),
      delete_Folder: vi.fn(),
      new_Folder: vi.fn(),
      edit_Folder: vi.fn(),
      move_across_folders: vi.fn(),
    },
  });
});

vi.mock("./dashboard/convertDashboardSchemaVersion", () => ({
  CURRENT_DASHBOARD_SCHEMA_VERSION: 8,
  convertDashboardSchemaVersion: vi.fn((data) => data),
}));

// Mock moment globally
global.moment = vi.fn(() => ({
  format: vi.fn((format) => {
    if (format === "YYYY-MM-DDThh:mm:ssZ") {
      return "2023-01-01T12:00:00Z";
    }
    return "2023-01-01T12:00:00Z";
  }),
}));

vi.mock("moment", () => ({
  default: global.moment,
}));

import dashboardService from "../services/dashboards";
import commonService from "../services/common";
import { readPanelDraft, writePanelDraft } from "@/composables/dashboard/usePanelDraft";
import { readEditorDraft, writeEditorDraft } from "@/utils/drafts/editorDraftStore";
import { queryClient } from "@/composables/query/queryClient";
import { reportKeys } from "@/services/reports.querykeys";

const draftInput = {
  tabId: "tab-1",
  data: {},
  layout: { currentQueryIndex: 0, vrlFunctionToggle: false },
  sessionVariables: [],
  variablesWithCurrentPanel: [],
};
const draftScope = (dashboardId: string, panelId?: string) => ({
  userEmail: "me@x.io",
  org: "test-org",
  dashboardId,
  panelId,
});

const settingsDraftScope = (entityId: string) => ({
  kind: "dashboard_settings" as const,
  org: "test-org",
  entityId,
  userEmail: "me@x.io",
});

const serveDashboard = (dashboard: object) => {
  vi.mocked(dashboardService.save).mockResolvedValue({
    data: { success: true },
  } as unknown as AxiosResponse);
  vi.mocked(dashboardService.get_Dashboard).mockResolvedValue({
    data: { version: 1, v1: dashboard, hash: 123 },
  } as unknown as AxiosResponse);
};

describe("Commons Utility Functions", () => {
  let mockStore: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockStore = {
      state: {
        selectedOrganization: {
          identifier: "test-org",
        },
        organizationData: {
          allDashboardList: {},
          allDashboardData: {},
          allDashboardListHash: {},
          folders: [],
          foldersByType: {},
        },
      },
      dispatch: vi.fn(),
    };
  });

  describe("modifySQLQuery", () => {
    it("should modify SQL query with time_range when WHERE clause exists", async () => {
      const currentTimeObj = {
        start_time: "2023-01-01T00:00:00Z",
        end_time: "2023-01-01T23:59:59Z",
      };
      const querySQL = "SELECT * FROM logs WHERE level = 'error'";
      const timestampColumn = "_timestamp";

      const result = await modifySQLQuery(currentTimeObj, querySQL, timestampColumn);

      expect(result).toContain(
        "time_range(_timestamp,'2023-01-01T12:00:00Z', '2023-01-01T12:00:00Z')",
      );
      expect(result).toContain("WHERE");
      expect(result).toContain("level = 'error'");
    });

    it.skip("should modify SQL query by replacing existing time_range", async () => {
      const currentTimeObj = {
        start_time: "2023-01-01T00:00:00Z",
        end_time: "2023-01-01T23:59:59Z",
      };
      const querySQL =
        "SELECT * FROM logs WHERE time_range(_timestamp,'old_start','old_end') AND level = 'error'";
      const timestampColumn = "_timestamp";

      const result = await modifySQLQuery(currentTimeObj, querySQL, timestampColumn);

      expect(result).not.toContain("old_start");
      expect(result).not.toContain("old_end");
      expect(result).toContain(
        "time_range(_timestamp,'2023-01-01T12:00:00Z', '2023-01-01T12:00:00Z')",
      );
    });

    it.skip("should return original query when no WHERE clause and no existing time_range", async () => {
      const currentTimeObj = {
        start_time: "2023-01-01T00:00:00Z",
        end_time: "2023-01-01T23:59:59Z",
      };
      const querySQL = "SELECT * FROM logs";
      const timestampColumn = "_timestamp";

      const result = await modifySQLQuery(currentTimeObj, querySQL, timestampColumn);

      expect(result).toBe(querySQL);
    });

    it.skip("should handle complex time_range patterns", async () => {
      const currentTimeObj = {
        start_time: "2023-01-01T00:00:00Z",
        end_time: "2023-01-01T23:59:59Z",
      };
      const querySQL =
        "SELECT * FROM logs WHERE time_range(_timestamp, '2023-01-01', '2023-01-02') AND user_id = 123";
      const timestampColumn = "_timestamp";

      const result = await modifySQLQuery(currentTimeObj, querySQL, timestampColumn);

      expect(result).toContain(
        "time_range(_timestamp,'2023-01-01T12:00:00Z', '2023-01-01T12:00:00Z')",
      );
      expect(result).toContain("user_id = 123");
    });
  });

  describe("getConsumableDateTime", () => {
    it("should handle relative date with minutes", () => {
      const dateObj = {
        tab: "relative",
        relative: {
          value: 30,
          period: { label: "Minutes" },
        },
      };

      const result = getConsumableDateTime(dateObj);

      expect(result).toHaveProperty("start_time");
      expect(result).toHaveProperty("end_time");
      expect(result.start_time).toBeInstanceOf(Date);
      expect(result.end_time).toBeInstanceOf(Date);
    });

    it("should handle relative date with weeks (convert to days)", () => {
      const dateObj = {
        tab: "relative",
        relative: {
          value: 2,
          period: { label: "Weeks" },
        },
      };

      const result = getConsumableDateTime(dateObj);

      expect(result).toHaveProperty("start_time");
      expect(result).toHaveProperty("end_time");
      expect(result.start_time).toBeInstanceOf(Date);
      expect(result.end_time).toBeInstanceOf(Date);
    });

    it("should handle relative date with string value", () => {
      const dateObj = {
        tab: "relative",
        relative: {
          value: "5h",
          period: { label: "Hours" },
        },
      };

      const result = getConsumableDateTime(dateObj);

      expect(result).toHaveProperty("start_time");
      expect(result).toHaveProperty("end_time");
    });

    it("should handle absolute date with complete date and time", () => {
      const dateObj = {
        tab: "absolute",
        absolute: {
          date: {
            from: "2023-01-01",
            to: "2023-01-02",
          },
          startTime: "00:00:00",
          endTime: "23:59:59",
        },
      };

      const result = getConsumableDateTime(dateObj);

      expect(result).toHaveProperty("start_time");
      expect(result).toHaveProperty("end_time");
      expect(result.start_time).toBeInstanceOf(Date);
      expect(result.end_time).toBeInstanceOf(Date);
    });

    it("should handle absolute date with empty values (default to current date)", () => {
      const dateObj = {
        tab: "absolute",
        absolute: {
          date: { from: "", to: "" },
          startTime: "",
          endTime: "",
        },
      };

      const result = getConsumableDateTime(dateObj);

      expect(result).toHaveProperty("start_time");
      expect(result).toHaveProperty("end_time");
      expect(result.start_time).toBeInstanceOf(Date);
      expect(result.end_time).toBeInstanceOf(Date);
    });

    it("should handle partial absolute date values", () => {
      const dateObj = {
        tab: "absolute",
        absolute: {
          date: { from: "2023-01-01", to: "" },
          startTime: "12:00:00",
          endTime: "",
        },
      };

      const result = getConsumableDateTime(dateObj);

      expect(result).toHaveProperty("start_time");
      expect(result).toHaveProperty("end_time");
    });
  });

  describe("getAllDashboards", () => {
    it("should fetch and store dashboard list for given folderId", async () => {
      const folderId = "test-folder";
      const mockResponse = {
        data: {
          dashboards: [
            {
              version: 1,
              folder_id: "test-folder",
              folder_name: "Test Folder",
              dashboard_id: "dashboard-1",
              title: "Dashboard 1",
              description: "Test dashboard",
              role: "admin",
              owner: "user@test.com",
              created: "2023-01-01T00:00:00Z",
              hash: 123456,
            },
          ],
        },
      };

      (dashboardService.list as any).mockResolvedValue(mockResponse);

      await getAllDashboards(mockStore, folderId);

      expect(dashboardService.list).toHaveBeenCalledWith(
        0,
        1000,
        "name",
        false,
        "",
        "test-org",
        folderId,
        "",
      );
      expect(mockStore.dispatch).toHaveBeenCalledWith("setAllDashboardList", expect.any(Object));
    });

    it("should return early when no folderId provided", async () => {
      await getAllDashboards(mockStore, null);

      expect(dashboardService.list).not.toHaveBeenCalled();
      expect(mockStore.dispatch).not.toHaveBeenCalled();
    });

    it("should throw error when API call fails", async () => {
      const folderId = "test-folder";
      const error = new Error("API Error");
      (dashboardService.list as any).mockRejectedValue(error);

      await expect(getAllDashboards(mockStore, folderId)).rejects.toThrow("API Error");
    });

    it("should sort dashboards by created date in descending order", async () => {
      const folderId = "test-folder";
      const mockResponse = {
        data: {
          dashboards: [
            {
              version: 1,
              folder_id: "test-folder",
              folder_name: "Test Folder",
              dashboard_id: "dashboard-1",
              title: "Dashboard 1",
              description: "Test dashboard",
              role: "admin",
              owner: "user@test.com",
              created: "2023-01-01T00:00:00Z",
              hash: 123456,
            },
            {
              version: 1,
              folder_id: "test-folder",
              folder_name: "Test Folder",
              dashboard_id: "dashboard-2",
              title: "Dashboard 2",
              description: "Test dashboard 2",
              role: "admin",
              owner: "user@test.com",
              created: "2023-01-02T00:00:00Z",
              hash: 123457,
            },
          ],
        },
      };

      (dashboardService.list as any).mockResolvedValue(mockResponse);

      await getAllDashboards(mockStore, folderId);

      expect(mockStore.dispatch).toHaveBeenCalledWith(
        "setAllDashboardList",
        expect.objectContaining({
          [folderId]: expect.arrayContaining([
            expect.objectContaining({ created: "2023-01-02T00:00:00Z" }),
            expect.objectContaining({ created: "2023-01-01T00:00:00Z" }),
          ]),
        }),
      );
    });
  });

  describe("getFoldersListByType", () => {
    it("should fetch folders by type and put default folder first", async () => {
      const type = "dashboards";
      const mockResponse = {
        data: {
          list: [
            { folderId: "folder1", name: "Folder 1", description: "Folder 1" },
            { folderId: "default", name: "Default", description: "Default folder" },
            { folderId: "folder2", name: "Folder 2", description: "Folder 2" },
          ],
        },
      };

      (commonService.list_Folders as any).mockResolvedValue(mockResponse);
      mockStore.state.organizationData.foldersByType[type] = [
        { folderId: "default", name: "Default", description: "Default folder" },
        { folderId: "folder1", name: "Folder 1", description: "Folder 1" },
        { folderId: "folder2", name: "Folder 2", description: "Folder 2" },
      ];

      const result = await getFoldersListByType(mockStore, type);

      expect(commonService.list_Folders).toHaveBeenCalledWith("test-org", type);
      expect(mockStore.dispatch).toHaveBeenCalledWith("setFoldersByType", {
        [type]: expect.arrayContaining([
          expect.objectContaining({ folderId: "default" }),
          expect.objectContaining({ folderId: "folder1" }),
          expect.objectContaining({ folderId: "folder2" }),
        ]),
      });
      expect(result[0].folderId).toBe("default");
    });

    it("should create default folder when not present in response", async () => {
      const type = "dashboards";
      const mockResponse = {
        data: {
          list: [{ folderId: "folder1", name: "Folder 1", description: "Folder 1" }],
        },
      };

      (commonService.list_Folders as any).mockResolvedValue(mockResponse);
      mockStore.state.organizationData.foldersByType[type] = [
        { name: "default", folderId: "default", description: "default" },
        { folderId: "folder1", name: "Folder 1", description: "Folder 1" },
      ];

      const result = await getFoldersListByType(mockStore, type);

      expect(result[0]).toEqual({
        name: "default",
        folderId: "default",
        description: "default",
      });
    });

    it("should throw error when API call fails", async () => {
      const type = "dashboards";
      const error = new Error("API Error");
      (commonService.list_Folders as any).mockRejectedValue(error);

      await expect(getFoldersListByType(mockStore, type)).rejects.toThrow("API Error");
    });
  });

  describe("getAllDashboardsByFolderId", () => {
    it("should revalidate even when the store already holds the folder", async () => {
      // The store is a bridge, not a cache — short-circuiting on it froze a
      // folder for the whole session. The query's staleTime governs instead.
      const folderId = "test-folder";
      mockStore.state.organizationData.allDashboardList[folderId] = [
        { dashboardId: "stale-dashboard" },
      ];
      vi.mocked(dashboardService.list).mockResolvedValue({
        data: { dashboards: [] },
      } as never);

      await getAllDashboardsByFolderId(mockStore, folderId);

      expect(dashboardService.list).toHaveBeenCalledTimes(1);
    });

    it("should fetch dashboard list when not in store", async () => {
      const folderId = "test-folder";
      const mockResponse = {
        data: {
          dashboards: [
            {
              version: 1,
              folder_id: "test-folder",
              folder_name: "Test Folder",
              dashboard_id: "dashboard-1",
              title: "Dashboard 1",
              description: "Test dashboard",
              role: "admin",
              owner: "user@test.com",
              created: "2023-01-01T00:00:00Z",
              hash: 123456,
            },
          ],
        },
      };

      (dashboardService.list as any).mockResolvedValue(mockResponse);

      await getAllDashboardsByFolderId(mockStore, folderId);

      expect(dashboardService.list).toHaveBeenCalled();
    });
  });

  describe("evictDashboardsFromCache", () => {
    it("should remove the given dashboards from their folder lists", () => {
      mockStore.state.organizationData.allDashboardList = {
        "folder-a": [{ dashboardId: "d1" }, { dashboardId: "d2" }],
        "folder-b": [{ dashboardId: "d3" }],
      };

      evictDashboardsFromCache(
        mockStore,
        new Map([
          ["folder-a", ["d1"]],
          ["folder-b", ["d3"]],
        ]),
      );

      expect(mockStore.dispatch).toHaveBeenCalledWith("setAllDashboardList", {
        "folder-a": [{ dashboardId: "d2" }],
        "folder-b": [],
      });
    });

    it("removes the browser drafts of bulk-deleted dashboards", () => {
      localStorage.clear();
      mockStore.state.organizationData.allDashboardList = {};
      writePanelDraft(draftScope("d1", "p1"), draftInput);
      writePanelDraft(draftScope("d2"), draftInput);

      evictDashboardsFromCache(mockStore, new Map([["folder-a", ["d1"]]]));

      expect(readPanelDraft(draftScope("d1", "p1"))).toBeNull();
      expect(readPanelDraft(draftScope("d2"))).not.toBeNull();
      localStorage.clear();
    });

    it("removes the settings drafts of bulk-deleted dashboards", () => {
      localStorage.clear();
      mockStore.state.organizationData.allDashboardList = {};
      writeEditorDraft(settingsDraftScope("d1"), { data: { tab: "generalSettings" } });
      writeEditorDraft(settingsDraftScope("d2"), { data: { tab: "generalSettings" } });

      evictDashboardsFromCache(mockStore, new Map([["folder-a", ["d1"]]]));

      expect(readEditorDraft(settingsDraftScope("d1"))).toBeNull();
      expect(readEditorDraft(settingsDraftScope("d2"))).not.toBeNull();
      localStorage.clear();
    });

    it("should leave other folders untouched", () => {
      const untouched = [{ dashboardId: "d9" }];
      mockStore.state.organizationData.allDashboardList = {
        "folder-a": [{ dashboardId: "d1" }],
        "folder-b": untouched,
      };

      evictDashboardsFromCache(mockStore, new Map([["folder-a", ["d1"]]]));

      const next = mockStore.dispatch.mock.calls[0][1];
      expect(next["folder-b"]).toBe(untouched);
    });

    it("should not dispatch when nothing matched", () => {
      mockStore.state.organizationData.allDashboardList = {
        "folder-a": [{ dashboardId: "d1" }],
      };

      evictDashboardsFromCache(mockStore, new Map([["folder-a", ["nope"]]]));

      expect(mockStore.dispatch).not.toHaveBeenCalled();
    });

    it("drops the cached report lists, since a deleted dashboard deletes or changes the reports that include it", () => {
      mockStore.state.organizationData.allDashboardList = {};
      const invalidate = vi.spyOn(queryClient, "invalidateQueries");

      evictDashboardsFromCache(mockStore, new Map([["folder-a", ["d1"]]]));

      expect(invalidate).toHaveBeenCalledWith({ queryKey: reportKeys.all("test-org") });
      invalidate.mockRestore();
    });

    it("should skip folders that were never fetched", () => {
      mockStore.state.organizationData.allDashboardList = {};

      evictDashboardsFromCache(mockStore, new Map([["folder-x", ["d1"]]]));

      expect(mockStore.dispatch).not.toHaveBeenCalled();
    });
  });

  describe("getTabDataFromTabId", () => {
    it("should return tab data for matching tabId", () => {
      const dashboardData = {
        tabs: [
          { tabId: "tab1", name: "Tab 1" },
          { tabId: "tab2", name: "Tab 2" },
        ],
      };

      const result = getTabDataFromTabId(dashboardData, "tab2");

      expect(result).toEqual({ tabId: "tab2", name: "Tab 2" });
    });

    it("should return undefined when tabId not found", () => {
      const dashboardData = {
        tabs: [
          { tabId: "tab1", name: "Tab 1" },
          { tabId: "tab2", name: "Tab 2" },
        ],
      };

      const result = getTabDataFromTabId(dashboardData, "tab3");

      expect(result).toBeUndefined();
    });

    it("should handle undefined dashboardData", () => {
      const result = getTabDataFromTabId(undefined, "tab1");

      expect(result).toBeUndefined();
    });

    it("should handle dashboardData with no tabs", () => {
      const dashboardData = {};

      const result = getTabDataFromTabId(dashboardData, "tab1");

      expect(result).toBeUndefined();
    });
  });

  describe("getPanelId", () => {
    it("should generate a panel ID with correct prefix", () => {
      const panelId = getPanelId();

      expect(panelId).toMatch(/^Panel_ID\d+$/);
      expect(panelId).toContain("Panel_ID");
    });

    it("should generate different IDs on multiple calls", () => {
      const id1 = getPanelId();
      const id2 = getPanelId();

      expect(id1).not.toBe(id2);
    });
  });

  describe("getTabId", () => {
    it("should generate a numeric tab ID as string", () => {
      const tabId = getTabId();

      expect(typeof tabId).toBe("string");
      expect(parseInt(tabId)).toBeGreaterThanOrEqual(10);
      expect(parseInt(tabId)).toBeLessThanOrEqual(100009);
    });

    it("should generate different IDs on multiple calls", () => {
      const id1 = getTabId();
      const id2 = getTabId();

      expect(id1).not.toBe(id2);
    });
  });

  describe("checkIfVariablesAreLoaded", () => {
    it("should return true when all variables are loaded", () => {
      const variablesData = {
        values: [
          { isLoading: false, isVariableLoadingPending: false },
          { isLoading: false, isVariableLoadingPending: false },
        ],
        isVariablesLoading: false,
      };

      const result = checkIfVariablesAreLoaded(variablesData);

      expect(result).toBe(true);
    });

    it("should return false when no values present", () => {
      const variablesData = {
        values: [],
        isVariablesLoading: false,
      };

      const result = checkIfVariablesAreLoaded(variablesData);

      expect(result).toBe(false);
    });

    it("should return false when some variables are loading", () => {
      const variablesData = {
        values: [
          { isLoading: true, isVariableLoadingPending: false },
          { isLoading: false, isVariableLoadingPending: false },
        ],
        isVariablesLoading: false,
      };

      const result = checkIfVariablesAreLoaded(variablesData);

      expect(result).toBe(false);
    });

    it("should return false when some variables have pending loading", () => {
      const variablesData = {
        values: [
          { isLoading: false, isVariableLoadingPending: true },
          { isLoading: false, isVariableLoadingPending: false },
        ],
        isVariablesLoading: false,
      };

      const result = checkIfVariablesAreLoaded(variablesData);

      expect(result).toBe(false);
    });

    it("should return false when isVariablesLoading is true", () => {
      const variablesData = {
        values: [
          { isLoading: false, isVariableLoadingPending: false },
          { isLoading: false, isVariableLoadingPending: false },
        ],
        isVariablesLoading: true,
      };

      const result = checkIfVariablesAreLoaded(variablesData);

      expect(result).toBe(false);
    });

    it("should handle undefined variablesData", () => {
      const result = checkIfVariablesAreLoaded(undefined);

      expect(result).toBe(false);
    });

    it("should handle variablesData with undefined values", () => {
      const variablesData = {
        values: undefined,
        isVariablesLoading: false,
      };

      const result = checkIfVariablesAreLoaded(variablesData);

      expect(result).toBe(false);
    });
  });

  describe("addPanel", () => {
    it("adds a duplicated panel to the panel-scoped variables of its source", async () => {
      const mockDashboard = {
        tabs: [
          { tabId: "tab-1", panels: [{ id: "p1", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } }] },
        ],
        variables: {
          list: [
            { name: "svc", type: "custom", scope: "panels", panels: ["p1", "p9"] },
            { name: "other", type: "custom", scope: "panels", panels: ["p9"] },
            { name: "env", type: "constant", scope: "global" },
          ],
        },
      };
      mockStore.state.organizationData.allDashboardData["dash-dup"] = mockDashboard;
      serveDashboard(mockDashboard);

      await addPanel(mockStore, "dash-dup", { id: "p2" }, "f", "tab-1", {
        variableNames: [],
        newPanelId: "p2",
        sourcePanelId: "p1",
      });

      const [svc, other, env] = mockDashboard.variables.list;
      expect(svc.panels).toEqual(["p1", "p9", "p2"]);
      expect(other.panels).toEqual(["p9"]);
      expect(env).toEqual({ name: "env", type: "constant", scope: "global" });
    });

    it("should add panel with correct layout to empty tab", async () => {
      const dashboardId = "dashboard-1";
      const panelData = { id: "panel-1", title: "Test Panel" };
      const folderId = "test-folder";
      const tabId = "tab-1";

      const mockDashboard = {
        tabs: [{ tabId: "tab-1", panels: [] }],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await addPanel(mockStore, dashboardId, panelData, folderId, tabId);

      expect(mockDashboard.tabs[0].panels).toHaveLength(1);
      expect(mockDashboard.tabs[0].panels[0].layout).toEqual({
        x: 0,
        y: 0,
        w: 96,
        h: 18,
        i: 1,
        panelId: "panel-1",
        static: false,
      });
    });

    it("should add panel with calculated position when tab has existing panels", async () => {
      const dashboardId = "dashboard-1";
      const panelData = { id: "panel-2", title: "Test Panel 2" };
      const folderId = "test-folder";
      const tabId = "tab-1";

      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-1",
            panels: [
              {
                id: "panel-1",
                layout: { x: 0, y: 5, w: 24, h: 9, i: 1, panelId: "panel-1" },
              },
            ],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await addPanel(mockStore, dashboardId, panelData, folderId, tabId);

      expect(mockDashboard.tabs[0].panels).toHaveLength(2);
      const newPanel = mockDashboard.tabs[0].panels[1];
      // Logic: 48 - (0 + 24) = 24, which equals the new panel width of 24
      // So it should place horizontally at x=24, y=5
      expect(newPanel.layout.x).toBe(24); // x + w of existing panel
      expect(newPanel.layout.y).toBe(5); // Same y as existing panel
      expect(newPanel.layout.i).toBe(2); // maxI + 1
    });

    it("should place panel next to existing panel when there's space", async () => {
      const dashboardId = "dashboard-1";
      const panelData = { id: "panel-2", title: "Test Panel 2" };
      const folderId = "test-folder";
      const tabId = "tab-1";

      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-1",
            panels: [
              {
                id: "panel-1",
                layout: { x: 0, y: 0, w: 20, h: 9, i: 1, panelId: "panel-1" }, // leaves 28 space (48-20=28)
              },
            ],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await addPanel(mockStore, dashboardId, panelData, folderId, tabId);

      const newPanel = mockDashboard.tabs[0].panels[1];
      expect(newPanel.layout.x).toBe(20); // x + w of previous panel
      expect(newPanel.layout.y).toBe(0); // same y as previous panel
    });

    it("throws and saves nothing when the tab is not in the dashboard", async () => {
      const mockDashboard = { tabs: [{ tabId: "tab-1", panels: [] }] };
      mockStore.state.organizationData.allDashboardData["dash-no-tab"] = mockDashboard;
      (dashboardService.save as any).mockClear();

      await expect(
        addPanel(mockStore, "dash-no-tab", { id: "p1" }, "f", "discarded-tab"),
      ).rejects.toThrow("This tab no longer exists on the dashboard");

      expect(dashboardService.save).not.toHaveBeenCalled();
      expect(mockDashboard.tabs[0].panels).toHaveLength(0);
    });

    it("leaves the dashboard's variables untouched when the tab is not in the dashboard", async () => {
      const kept = { name: "env", scope: "panels", panels: ["current_panel", "src"] };
      const mockDashboard = { tabs: [{ tabId: "tab-1", panels: [] }], variables: { list: [kept] } };
      mockStore.state.organizationData.allDashboardData["dash-no-tab-vars"] = mockDashboard;

      await expect(
        addPanel(
          mockStore,
          "dash-no-tab-vars",
          { id: "p1" },
          "f",
          "discarded-tab",
          { variableNames: ["env"], newPanelId: "p1", sourcePanelId: "src" },
          [{ name: "region" }],
        ),
      ).rejects.toThrow("This tab no longer exists on the dashboard");

      expect(mockDashboard.variables.list).toEqual([
        { name: "env", scope: "panels", panels: ["current_panel", "src"] },
      ]);
    });
  });

  describe("getDashboard — reserved _timestamp alias", () => {
    it("normalizes a _timestamp output alias, then saves and re-fetches (like duplicate panel ids)", async () => {
      const dashboardId = "dashboard-ts";
      const folderId = "test-folder";
      const mockDashboard = {
        tabs: [
          {
            panels: [
              {
                config: {},
                queries: [
                  {
                    customQuery: true,
                    query:
                      'SELECT histogram(_timestamp) AS "_timestamp" FROM "x" GROUP BY _timestamp',
                    fields: {
                      x: [{ alias: "_timestamp", column: "_timestamp", isDerived: false }],
                    },
                  },
                ],
              },
            ],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      const result = await getDashboard(mockStore, dashboardId, folderId);

      // alias normalized in place (SQL string + field alias)
      const query = mockDashboard.tabs[0].panels[0].queries[0];
      expect(query.query).toContain('AS "ts"');
      expect(query.query).toContain("GROUP BY ts");
      expect(query.query).not.toContain('AS "_timestamp"');
      expect(query.fields.x[0].alias).toBe("ts");
      expect(query.fields.x[0].column).toBe("_timestamp"); // source preserved

      // persisted like duplicate panel ids: saved and re-fetched
      expect(dashboardService.save).toHaveBeenCalled();
      expect(dashboardService.get_Dashboard).toHaveBeenCalled();
      expect(result).toBe(mockDashboard);
    });

    it("does not save when no query uses the reserved alias", async () => {
      const dashboardId = "dashboard-clean";
      const mockDashboard = {
        tabs: [
          {
            panels: [
              {
                config: {},
                queries: [
                  {
                    customQuery: true,
                    query: 'SELECT count(*) AS "ts" FROM "x"',
                    fields: { x: [] },
                  },
                ],
              },
            ],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });

      await getDashboard(mockStore, dashboardId, "test-folder");

      expect(dashboardService.save).not.toHaveBeenCalled();
    });

    it("uses the configured timestamp_column (zoConfig) as the reserved alias", async () => {
      const dashboardId = "dashboard-custom-ts";
      mockStore.state.zoConfig = { timestamp_column: "event_time" };
      const mockDashboard = {
        tabs: [
          {
            panels: [
              {
                config: {},
                queries: [
                  {
                    customQuery: true,
                    query:
                      'SELECT histogram(event_time) AS "event_time" FROM "x" GROUP BY event_time',
                    fields: {
                      x: [{ alias: "event_time", column: "event_time", isDerived: false }],
                    },
                  },
                ],
              },
            ],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({
        data: { success: true },
      });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await getDashboard(mockStore, dashboardId, "test-folder");

      const query = mockDashboard.tabs[0].panels[0].queries[0];
      expect(query.query).toContain('AS "ts"');
      expect(query.query).not.toContain('AS "event_time"');
      expect(query.fields.x[0].alias).toBe("ts");
      expect(dashboardService.save).toHaveBeenCalled();
    });
  });

  describe("getDashboard — duplicate layout ids", () => {
    it("reassigns duplicate layout.i per tab, then saves and re-fetches", async () => {
      const dashboardId = "dashboard-dup-layout";
      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-1",
            panels: [
              { id: "panel-1", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } },
              { id: "panel-2", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } },
              { id: "panel-3", layout: { x: 0, y: 0, w: 24, h: 9, i: 2 } },
            ],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await getDashboard(mockStore, dashboardId, "test-folder");

      const ids = mockDashboard.tabs[0].panels.map((p: any) => p.layout.i);
      // first occurrence kept, collisions reassigned from max i (2) upward
      expect(ids[0]).toBe(1);
      expect(ids[2]).toBe(2);
      expect(new Set(ids).size).toBe(ids.length); // all unique
      expect(dashboardService.save).toHaveBeenCalled();
      expect(dashboardService.get_Dashboard).toHaveBeenCalled();
    });

    it("dedupes layout.i independently within each tab", async () => {
      const dashboardId = "dashboard-dup-layout-tabs";
      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-1",
            panels: [{ id: "panel-1", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } }],
          },
          {
            tabId: "tab-2",
            panels: [{ id: "panel-2", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } }],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });

      await getDashboard(mockStore, dashboardId, "test-folder");

      // same i across different tabs is fine (grid is per-tab) → no save
      expect(mockDashboard.tabs[0].panels[0].layout.i).toBe(1);
      expect(mockDashboard.tabs[1].panels[0].layout.i).toBe(1);
      expect(dashboardService.save).not.toHaveBeenCalled();
    });

    it("does not save when all layout ids are already unique", async () => {
      const dashboardId = "dashboard-unique-layout";
      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-1",
            panels: [
              { id: "panel-1", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } },
              { id: "panel-2", layout: { x: 0, y: 0, w: 24, h: 9, i: 2 } },
            ],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });

      await getDashboard(mockStore, dashboardId, "test-folder");

      expect(dashboardService.save).not.toHaveBeenCalled();
    });
  });

  describe("addVariable", () => {
    it("should add variable to dashboard with empty variables", async () => {
      const dashboardId = "dashboard-1";
      const variableData = { name: "var1", type: "query", query: "SELECT 1" };
      const folderId = "test-folder";

      const mockDashboard = {};

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await addVariable(gt, mockStore, dashboardId, variableData, folderId);

      expect(mockDashboard.variables).toEqual({
        showDynamicFilters: false,
        list: [variableData],
      });
    });

    it("should add variable to existing variables list", async () => {
      const dashboardId = "dashboard-1";
      const variableData = { name: "var2", type: "query", query: "SELECT 2" };
      const folderId = "test-folder";

      const mockDashboard = {
        variables: {
          showDynamicFilters: true,
          list: [{ name: "var1", type: "query", query: "SELECT 1" }],
        },
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await addVariable(gt, mockStore, dashboardId, variableData, folderId);

      expect(mockDashboard.variables.list).toHaveLength(2);
      expect(mockDashboard.variables.list[1]).toBe(variableData);
    });

    it("should throw error when variable with same name exists", async () => {
      const dashboardId = "dashboard-1";
      const variableData = { name: "var1", type: "query", query: "SELECT 2" };
      const folderId = "test-folder";

      const mockDashboard = {
        variables: {
          showDynamicFilters: false,
          list: [{ name: "var1", type: "query", query: "SELECT 1" }],
        },
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;

      await expect(addVariable(gt, mockStore, dashboardId, variableData, folderId)).rejects.toThrow(
        "Variable with same name already exists",
      );
    });
  });

  describe("deleteVariable", () => {
    it("should delete variable by name", async () => {
      const dashboardId = "dashboard-1";
      const variableName = "var1";
      const folderId = "test-folder";

      const mockDashboard = {
        variables: {
          list: [
            { name: "var1", type: "query" },
            { name: "var2", type: "query" },
          ],
        },
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await deleteVariable(mockStore, dashboardId, variableName, folderId);

      expect(mockDashboard.variables.list).toHaveLength(1);
      expect(mockDashboard.variables.list[0].name).toBe("var2");
    });
  });

  describe("updateVariable", () => {
    it("should update variable data", async () => {
      const dashboardId = "dashboard-1";
      const variableName = "var1";
      const variableData = { name: "var1", type: "query", query: "UPDATE SELECT 1" };
      const folderId = "test-folder";

      const mockDashboard = {
        variables: {
          list: [{ name: "var1", type: "query", query: "SELECT 1" }],
        },
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await updateVariable(gt, mockStore, dashboardId, variableName, variableData, folderId);

      expect(mockDashboard.variables.list[0]).toBe(variableData);
    });

    it("should throw error when renaming to existing variable name", async () => {
      const dashboardId = "dashboard-1";
      const variableName = "var1";
      const variableData = { name: "var2", type: "query", query: "SELECT 1" };
      const folderId = "test-folder";

      const mockDashboard = {
        variables: {
          list: [
            { name: "var1", type: "query", query: "SELECT 1" },
            { name: "var2", type: "query", query: "SELECT 2" },
          ],
        },
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;

      await expect(
        updateVariable(gt, mockStore, dashboardId, variableName, variableData, folderId),
      ).rejects.toThrow("Variable with same name already exists");
    });
  });

  describe("deletePanel", () => {
    it("should remove panel from tab", async () => {
      const dashboardId = "dashboard-1";
      const panelId = "panel-1";
      const folderId = "test-folder";
      const tabId = "tab-1";

      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-1",
            panels: [
              { id: "panel-1", title: "Panel 1" },
              { id: "panel-2", title: "Panel 2" },
            ],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await deletePanel(mockStore, dashboardId, panelId, folderId, tabId);

      expect(mockDashboard.tabs[0].panels).toHaveLength(1);
      expect(mockDashboard.tabs[0].panels[0].id).toBe("panel-2");
    });

    it("drops the deleted panel from annotation sources limited to it", async () => {
      const dashboardId = "dashboard-2";
      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-1",
            panels: [
              { id: "panel-1", title: "Panel 1" },
              { id: "panel-2", title: "Panel 2" },
            ],
          },
        ],
        annotationSources: [
          { id: "a", panels: ["panel-1"] },
          { id: "b", panels: ["panel-1", "panel-2"] },
          { id: "c" },
        ],
      };
      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      vi.mocked(dashboardService.save).mockResolvedValue({
        data: { success: true },
      } as unknown as AxiosResponse);
      vi.mocked(dashboardService.get_Dashboard).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      } as unknown as AxiosResponse);

      await deletePanel(mockStore, dashboardId, "panel-1", "f", "tab-1");

      const saved = vi.mocked(dashboardService.save).mock.calls.at(-1)![2];
      expect(saved.annotationSources.map((it: { panels?: string[] }) => it.panels)).toEqual([
        [],
        ["panel-2"],
        undefined,
      ]);
    });

    it("removes the deleted panel's browser draft and keeps the others", async () => {
      localStorage.clear();
      const mockDashboard = {
        tabs: [{ tabId: "tab-1", panels: [{ id: "panel-1" }, { id: "panel-2" }] }],
      };
      mockStore.state.organizationData.allDashboardData["dashboard-d"] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });
      writePanelDraft(draftScope("dashboard-d", "panel-1"), draftInput);
      writePanelDraft(draftScope("dashboard-d", "panel-2"), draftInput);
      writePanelDraft(draftScope("dashboard-d"), draftInput);

      await deletePanel(mockStore, "dashboard-d", "panel-1", "f", "tab-1");

      expect(readPanelDraft(draftScope("dashboard-d", "panel-1"))).toBeNull();
      expect(readPanelDraft(draftScope("dashboard-d", "panel-2"))).not.toBeNull();
      expect(readPanelDraft(draftScope("dashboard-d"))).not.toBeNull();
      localStorage.clear();
    });
  });

  describe("updatePanel", () => {
    it("should update panel data in tab", async () => {
      const dashboardId = "dashboard-1";
      const panelData = { id: "panel-1", title: "Updated Panel 1" };
      const folderId = "test-folder";
      const tabId = "tab-1";

      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-1",
            panels: [{ id: "panel-1", title: "Panel 1" }],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await updatePanel(mockStore, dashboardId, panelData, folderId, tabId);

      expect(mockDashboard.tabs[0].panels[0]).toBe(panelData);
    });

    it("updates a panel that was moved to another tab instead of writing index -1", async () => {
      const dashboardId = "dashboard-moved";
      const panelData = { id: "panel-1", title: "Edited" };
      const mockDashboard: any = {
        tabs: [
          { tabId: "tab-1", panels: [{ id: "panel-2", title: "Other" }] },
          { tabId: "tab-2", panels: [{ id: "panel-1", title: "Panel 1" }] },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await updatePanel(mockStore, dashboardId, panelData, "f", "tab-1");

      expect(mockDashboard.tabs[1].panels[0]).toBe(panelData);
      expect(mockDashboard.tabs[0].panels).toEqual([{ id: "panel-2", title: "Other" }]);
      expect(mockDashboard.tabs[0].panels[-1]).toBeUndefined();
    });

    it("throws instead of saving when the panel no longer exists", async () => {
      const dashboardId = "dashboard-gone";
      mockStore.state.organizationData.allDashboardData[dashboardId] = {
        tabs: [{ tabId: "tab-1", panels: [] }],
      };
      (dashboardService.save as any).mockClear();

      await expect(
        updatePanel(mockStore, dashboardId, { id: "panel-1" }, "f", "tab-1"),
      ).rejects.toThrow();
      expect(dashboardService.save).not.toHaveBeenCalled();
    });
  });

  describe("getPanel", () => {
    it("finds a panel that was moved to another tab", async () => {
      const dashboardId = "dashboard-moved-get";
      mockStore.state.organizationData.allDashboardData[dashboardId] = {
        tabs: [
          { tabId: "tab-1", panels: [] },
          { tabId: "tab-2", panels: [{ id: "panel-1", title: "Moved" }] },
        ],
      };

      const result = await getPanel(mockStore, dashboardId, "panel-1", "f", "tab-1");

      expect(result).toEqual({ id: "panel-1", title: "Moved" });
    });

    it("should return panel by ID from specified tab", async () => {
      const dashboardId = "dashboard-1";
      const panelId = "panel-2";
      const folderId = "test-folder";
      const tabId = "tab-1";

      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-1",
            panels: [
              { id: "panel-1", title: "Panel 1" },
              { id: "panel-2", title: "Panel 2" },
            ],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;

      const result = await getPanel(mockStore, dashboardId, panelId, folderId, tabId);

      expect(result).toEqual({ id: "panel-2", title: "Panel 2" });
    });

    it("should return undefined when panel not found", async () => {
      const dashboardId = "dashboard-1";
      const panelId = "panel-3";
      const folderId = "test-folder";
      const tabId = "tab-1";

      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-1",
            panels: [{ id: "panel-1", title: "Panel 1" }],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;

      const result = await getPanel(mockStore, dashboardId, panelId, folderId, tabId);

      expect(result).toBeUndefined();
    });
  });

  describe("deleteTab", () => {
    it("should delete tab without moving panels", async () => {
      const dashboardId = "dashboard-1";
      const folderId = "test-folder";
      const deleteTabId = "tab-2";

      const mockDashboard = {
        tabs: [
          { tabId: "tab-1", name: "Tab 1", panels: [] },
          { tabId: "tab-2", name: "Tab 2", panels: [] },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await deleteTab(mockStore, dashboardId, folderId, deleteTabId);

      expect(mockDashboard.tabs).toHaveLength(1);
      expect(mockDashboard.tabs[0].tabId).toBe("tab-1");
    });

    it("removes drafts of panels deleted with the tab, but not of moved panels", async () => {
      localStorage.clear();
      const dropped = {
        tabs: [
          { tabId: "tab-1", panels: [{ id: "keep-1" }] },
          { tabId: "tab-2", panels: [{ id: "gone-1" }] },
        ],
      };
      const moved = {
        tabs: [
          { tabId: "tab-1", panels: [] },
          { tabId: "tab-2", panels: [{ id: "moved-1", layout: { x: 0, y: 0, w: 4, h: 4, i: 1 } }] },
        ],
      };
      mockStore.state.organizationData.allDashboardData["dash-drop"] = dropped;
      mockStore.state.organizationData.allDashboardData["dash-move"] = moved;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockImplementation(
        async (_org: string, id: string) => ({
          data: { version: 1, v1: id === "dash-drop" ? dropped : moved, hash: 123 },
        }),
      );
      writePanelDraft(draftScope("dash-drop", "gone-1"), draftInput);
      writePanelDraft(draftScope("dash-drop", "keep-1"), draftInput);
      writePanelDraft(draftScope("dash-move", "moved-1"), draftInput);

      await deleteTab(mockStore, "dash-drop", "f", "tab-2");
      await deleteTab(mockStore, "dash-move", "f", "tab-2", "tab-1");

      expect(readPanelDraft(draftScope("dash-drop", "gone-1"))).toBeNull();
      expect(readPanelDraft(draftScope("dash-drop", "keep-1"))).not.toBeNull();
      expect(readPanelDraft(draftScope("dash-move", "moved-1"))).not.toBeNull();
      (dashboardService.get_Dashboard as any).mockReset();
      localStorage.clear();
    });

    it("should delete tab and move panels to another tab", async () => {
      const dashboardId = "dashboard-1";
      const folderId = "test-folder";
      const deleteTabId = "tab-2";
      const moveToTabId = "tab-1";

      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-1",
            name: "Tab 1",
            panels: [{ id: "panel-1", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } }],
          },
          {
            tabId: "tab-2",
            name: "Tab 2",
            panels: [{ id: "panel-2", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } }],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await deleteTab(mockStore, dashboardId, folderId, deleteTabId, moveToTabId);

      expect(mockDashboard.tabs).toHaveLength(1);
      expect(mockDashboard.tabs[0].panels).toHaveLength(2);
      expect(mockDashboard.tabs[0].panels[1].id).toBe("panel-2");
      // Panel should be repositioned
      // maxY = max(all panel y values) = 0, then maxY += 20 → 20
      expect(mockDashboard.tabs[0].panels[1].layout.i).toBe(2);
      expect(mockDashboard.tabs[0].panels[1].layout.y).toBe(20);
    });

    it("moves the deleted tab's variables the moved panels use to the target tab", async () => {
      const mockDashboard = {
        tabs: [
          { tabId: "tab-1", panels: [] },
          {
            tabId: "tab-2",
            panels: [
              {
                id: "p1",
                queries: [{ query: "svc = $svc" }],
                layout: { x: 0, y: 0, w: 24, h: 9, i: 1 },
              },
            ],
          },
        ],
        variables: {
          list: [
            { name: "svc", type: "custom", scope: "tabs", tabs: ["tab-2"] },
            { name: "unused", type: "custom", scope: "tabs", tabs: ["tab-2"] },
            { name: "pv", type: "custom", scope: "panels", tabs: ["tab-2"], panels: ["p1"] },
            { name: "env", type: "constant", scope: "global" },
          ],
        },
      };
      mockStore.state.organizationData.allDashboardData["dash-del-var"] = mockDashboard;
      serveDashboard(mockDashboard);

      await deleteTab(mockStore, "dash-del-var", "f", "tab-2", "tab-1");

      const [svc, unused, pv, env] = mockDashboard.variables.list;
      expect(svc.tabs).toEqual(["tab-1"]);
      expect(unused.tabs).toEqual(["tab-2"]);
      expect(pv.tabs).toEqual(["tab-1"]);
      expect(env).toEqual({ name: "env", type: "constant", scope: "global" });
    });

    it("moves the tab-scoped parents of a panel-scoped variable listing a moved panel", async () => {
      const mockDashboard = {
        tabs: [
          { tabId: "tab-1", panels: [] },
          { tabId: "tab-2", panels: [{ id: "p1", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } }] },
        ],
        variables: {
          list: [
            { name: "t", type: "custom", scope: "tabs", tabs: ["tab-2"] },
            {
              name: "p",
              type: "query_values",
              scope: "panels",
              tabs: ["tab-2"],
              panels: ["p1"],
              query_data: { filter: [{ value: "$t" }] },
            },
            { name: "unrelated", type: "custom", scope: "tabs", tabs: ["tab-2"] },
          ],
        },
      };
      mockStore.state.organizationData.allDashboardData["dash-del-pv-parent"] = mockDashboard;
      serveDashboard(mockDashboard);

      await deleteTab(mockStore, "dash-del-pv-parent", "f", "tab-2", "tab-1");

      expect(mockDashboard.variables.list.map((v) => v.tabs)).toEqual([
        ["tab-1"],
        ["tab-1"],
        ["tab-2"],
      ]);
    });

    it("drops the deleted tab from variables when its panels are deleted too", async () => {
      const mockDashboard = {
        tabs: [
          { tabId: "tab-1", panels: [] },
          { tabId: "tab-2", panels: [] },
        ],
        variables: {
          list: [{ name: "svc", type: "custom", scope: "tabs", tabs: ["tab-1", "tab-2"] }],
        },
      };
      mockStore.state.organizationData.allDashboardData["dash-del-drop"] = mockDashboard;
      serveDashboard(mockDashboard);

      await deleteTab(mockStore, "dash-del-drop", "f", "tab-2");

      expect(mockDashboard.variables.list[0].tabs).toEqual(["tab-1"]);
    });
  });

  describe("editTab", () => {
    it("should update tab name", async () => {
      const dashboardId = "dashboard-1";
      const folderId = "test-folder";
      const tabId = "tab-1";
      const tabData = { name: "Updated Tab Name" };

      const mockDashboard = {
        tabs: [{ tabId: "tab-1", name: "Old Tab Name" }],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      const result = await editTab(mockStore, dashboardId, folderId, tabId, tabData);

      expect(mockDashboard.tabs[0].name).toBe("Updated Tab Name");
      expect(result.name).toBe("Updated Tab Name");
    });
  });

  describe("renameDashboard", () => {
    it("saves the cached dashboard under the new title and keeps the rest", async () => {
      const mockDashboard = {
        title: "Old title",
        description: "kept",
        tabs: [{ tabId: "tab-1", name: "Tab 1", panels: [] }],
      };
      mockStore.state.organizationData.allDashboardData["dash-rename"] = mockDashboard;
      serveDashboard(mockDashboard);
      vi.mocked(dashboardService.list).mockResolvedValue({ data: { dashboards: [] } } as never);

      await renameDashboard(mockStore, "dash-rename", "f1", "New title");

      expect(dashboardService.save).toHaveBeenCalledWith(
        "test-org",
        "dash-rename",
        expect.objectContaining({ title: "New title", description: "kept" }),
        "f1",
        undefined,
      );
    });

    it("puts the old title back on the cached dashboard when the save is refused", async () => {
      const mockDashboard = { title: "Old title", tabs: [] };
      mockStore.state.organizationData.allDashboardData["dash-refused"] = mockDashboard;
      const refused = { response: { status: 403 } };
      vi.mocked(dashboardService.save).mockRejectedValueOnce(refused);

      await expect(renameDashboard(mockStore, "dash-refused", "f1", "New title")).rejects.toBe(
        refused,
      );

      expect(mockDashboard.title).toBe("Old title");
    });

    it("keeps the new title on the cached dashboard when the save conflicts", async () => {
      const mockDashboard = { title: "Old title", tabs: [] };
      mockStore.state.organizationData.allDashboardData["dash-conflict"] = mockDashboard;
      const conflict = { response: { status: 409 } };
      vi.mocked(dashboardService.save).mockRejectedValueOnce(conflict);

      await expect(renameDashboard(mockStore, "dash-conflict", "f1", "New title")).rejects.toBe(
        conflict,
      );

      expect(mockDashboard.title).toBe("New title");
    });

    it("counts the rename as saved when only the re-read after the save fails", async () => {
      const mockDashboard = { title: "Old title", tabs: [] };
      mockStore.state.organizationData.allDashboardData["dash-reread"] = mockDashboard;
      vi.mocked(dashboardService.save).mockResolvedValueOnce({ data: {} } as never);
      vi.mocked(dashboardService.get_Dashboard).mockRejectedValueOnce(new Error("network"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      await expect(
        renameDashboard(mockStore, "dash-reread", "f1", "New title"),
      ).resolves.toBeUndefined();

      expect(mockDashboard.title).toBe("New title");
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    });

    it("renames a dashboard another one replaced in the cache on its server copy, and leaves the cache alone", async () => {
      mockStore.state.organizationData.allDashboardData = {
        "dash-open": { title: "Open", tabs: [] },
      };
      mockStore.state.organizationData.allDashboardListHash = { "dash-open": "50" };
      vi.mocked(dashboardService.get_Dashboard).mockResolvedValueOnce({
        data: {
          version: 8,
          v8: { version: 8, title: "Old title", description: "kept", tabs: [] },
          hash: 7,
        },
      } as never);
      vi.mocked(dashboardService.save).mockResolvedValueOnce({ data: {} } as never);
      vi.mocked(dashboardService.list).mockResolvedValue({ data: { dashboards: [] } } as never);

      await renameDashboard(mockStore, "dash-left", "f1", "New title");

      expect(dashboardService.save).toHaveBeenCalledWith(
        "test-org",
        "dash-left",
        expect.objectContaining({ title: "New title", description: "kept" }),
        "f1",
        "7",
      );
      expect(dashboardService.get_Dashboard).toHaveBeenCalledTimes(1);
      const cacheWrites = mockStore.dispatch.mock.calls.filter(([name]: [string]) =>
        ["setDashboardData", "setAllDashboardListHash"].includes(name),
      );
      expect(cacheWrites).toEqual([]);
    });
  });

  describe("addTab", () => {
    it("should add new tab with generated tabId", async () => {
      const dashboardId = "dashboard-1";
      const folderId = "test-folder";
      const newTabData = { name: "New Tab", panels: [] };

      const mockDashboard = {
        tabs: [{ tabId: "tab-1", name: "Existing Tab" }],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      const result = await addTab(mockStore, dashboardId, folderId, newTabData);

      expect(mockDashboard.tabs).toHaveLength(2);
      expect(mockDashboard.tabs[1].name).toBe("New Tab");
      expect(result.tabId).toBeDefined();
      expect(typeof result.tabId).toBe("string");
    });
  });

  describe("movePanelToAnotherTab", () => {
    it("should move panel from one tab to another", async () => {
      const dashboardId = "dashboard-1";
      const panelId = "panel-1";
      const folderId = "test-folder";
      const currentTabId = "tab-1";
      const moveToTabId = "tab-2";

      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-1",
            panels: [{ id: "panel-1", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } }],
          },
          {
            tabId: "tab-2",
            panels: [{ id: "panel-2", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } }],
          },
        ],
      };

      mockStore.state.organizationData.allDashboardData[dashboardId] = mockDashboard;
      (dashboardService.save as any).mockResolvedValue({ data: { success: true } });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 1, v1: mockDashboard, hash: 123 },
      });

      await movePanelToAnotherTab(
        mockStore,
        dashboardId,
        panelId,
        folderId,
        currentTabId,
        moveToTabId,
      );

      expect(mockDashboard.tabs[0].panels).toHaveLength(0); // Panel removed from original tab
      expect(mockDashboard.tabs[1].panels).toHaveLength(2); // Panel added to target tab
      expect(mockDashboard.tabs[1].panels[1].id).toBe("panel-1");
      // Panel should be repositioned
      // maxY = max(all panel y values) = 0, then y = maxY + 20 → 20
      expect(mockDashboard.tabs[1].panels[1].layout.i).toBe(2);
      expect(mockDashboard.tabs[1].panels[1].layout.y).toBe(20);
    });

    it("widens the source tab's variables the moved panel uses to the target tab", async () => {
      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-a",
            panels: [
              {
                id: "p1",
                queries: [{ query: "SELECT * FROM t WHERE svc = '${svc}' AND env = '$env'" }],
                layout: { x: 0, y: 0, w: 24, h: 9, i: 1 },
              },
            ],
          },
          { tabId: "tab-b", panels: [] },
        ],
        variables: {
          list: [
            { name: "svc", type: "query_values", scope: "tabs", tabs: ["tab-a"] },
            {
              name: "pod",
              type: "query_values",
              scope: "tabs",
              tabs: ["tab-a"],
              query_data: { filter: [{ value: "$svc" }] },
            },
            { name: "unused", type: "custom", scope: "tabs", tabs: ["tab-a"] },
            { name: "env", type: "constant", scope: "global" },
            { name: "other", type: "custom", scope: "tabs", tabs: ["tab-c"] },
          ],
        },
      };
      mockStore.state.organizationData.allDashboardData["dash-move-var"] = mockDashboard;
      serveDashboard(mockDashboard);

      await movePanelToAnotherTab(mockStore, "dash-move-var", "p1", "f", "tab-a", "tab-b");

      const [svc, pod, unused, env, other] = mockDashboard.variables.list;
      expect(svc.tabs).toEqual(["tab-a", "tab-b"]);
      expect(pod.tabs).toEqual(["tab-a"]);
      expect(unused.tabs).toEqual(["tab-a"]);
      expect(env).toEqual({ name: "env", type: "constant", scope: "global" });
      expect(other.tabs).toEqual(["tab-c"]);
    });

    it("widens the parent variables a used tab-scoped variable depends on", async () => {
      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-a",
            panels: [
              {
                id: "p1",
                queries: [{ query: "x = $pod" }],
                layout: { x: 0, y: 0, w: 24, h: 9, i: 1 },
              },
            ],
          },
          { tabId: "tab-b", panels: [] },
        ],
        variables: {
          list: [
            { name: "svc", type: "query_values", scope: "tabs", tabs: ["tab-a"] },
            {
              name: "pod",
              type: "query_values",
              scope: "tabs",
              tabs: ["tab-a"],
              query_data: { filter: [{ value: "$svc" }] },
            },
          ],
        },
      };
      mockStore.state.organizationData.allDashboardData["dash-move-parent"] = mockDashboard;
      serveDashboard(mockDashboard);

      await movePanelToAnotherTab(mockStore, "dash-move-parent", "p1", "f", "tab-a", "tab-b");

      expect(mockDashboard.variables.list.map((v) => v.tabs)).toEqual([
        ["tab-a", "tab-b"],
        ["tab-a", "tab-b"],
      ]);
    });

    it.each([
      ["title", { title: "Latency for $svc" }],
      ["no data text", { config: { no_data_text: "No traffic for $svc" } }],
      ["drilldown url", { config: { drilldown: [{ data: { url: "https://x.io/?s=${svc}" } }] } }],
      [
        "drilldown logs query",
        { config: { drilldown: [{ data: { logsQuery: "svc = '{{svc}}'" } }] } },
      ],
      [
        "drilldown variable",
        { config: { drilldown: [{ data: { variables: [{ name: "s", value: "${svc}" }] } }] } },
      ],
      ["markdown", { markdownContent: "Service: {{svc}}" }],
      ["html", { htmlContent: "<b>${svc}</b>" }],
    ])("widens the variables a moved panel's %s uses", async (_type, content) => {
      const mockDashboard = {
        tabs: [
          {
            tabId: "tab-a",
            panels: [{ id: "p1", ...content, layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } }],
          },
          { tabId: "tab-b", panels: [] },
        ],
        variables: {
          list: [
            { name: "svc", type: "custom", scope: "tabs", tabs: ["tab-a"] },
            { name: "unused", type: "custom", scope: "tabs", tabs: ["tab-a"] },
          ],
        },
      };
      mockStore.state.organizationData.allDashboardData["dash-move-text"] = mockDashboard;
      serveDashboard(mockDashboard);

      await movePanelToAnotherTab(mockStore, "dash-move-text", "p1", "f", "tab-a", "tab-b");

      expect(mockDashboard.variables.list.map((v) => v.tabs)).toEqual([
        ["tab-a", "tab-b"],
        ["tab-a"],
      ]);
    });

    it("widens the tab-scoped parents of a panel-scoped variable the moved panel never references", async () => {
      const mockDashboard = {
        tabs: [
          { tabId: "tab-a", panels: [{ id: "p1", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } }] },
          { tabId: "tab-b", panels: [] },
        ],
        variables: {
          list: [
            { name: "t", type: "custom", scope: "tabs", tabs: ["tab-a"] },
            {
              name: "p",
              type: "query_values",
              scope: "panels",
              tabs: ["tab-a"],
              panels: ["p1"],
              query_data: { filter: [{ value: "$t" }] },
            },
            { name: "unrelated", type: "custom", scope: "tabs", tabs: ["tab-a"] },
          ],
        },
      };
      mockStore.state.organizationData.allDashboardData["dash-move-pv-parent"] = mockDashboard;
      serveDashboard(mockDashboard);

      await movePanelToAnotherTab(mockStore, "dash-move-pv-parent", "p1", "f", "tab-a", "tab-b");

      expect(mockDashboard.variables.list.map((v) => v.tabs)).toEqual([
        ["tab-a", "tab-b"],
        ["tab-a", "tab-b"],
        ["tab-a"],
      ]);
    });

    it("adds the target tab to panel-scoped variables listing the moved panel", async () => {
      const mockDashboard = {
        tabs: [
          { tabId: "tab-a", panels: [{ id: "p1", layout: { x: 0, y: 0, w: 24, h: 9, i: 1 } }] },
          { tabId: "tab-b", panels: [] },
        ],
        variables: {
          list: [
            { name: "pv", type: "custom", scope: "panels", tabs: ["tab-a"], panels: ["p1"] },
            { name: "other", type: "custom", scope: "panels", tabs: ["tab-a"], panels: ["p9"] },
          ],
        },
      };
      mockStore.state.organizationData.allDashboardData["dash-move-pv"] = mockDashboard;
      serveDashboard(mockDashboard);

      await movePanelToAnotherTab(mockStore, "dash-move-pv", "p1", "f", "tab-a", "tab-b");

      expect(mockDashboard.variables.list.map((v) => v.tabs)).toEqual([
        ["tab-a", "tab-b"],
        ["tab-a"],
      ]);
    });
  });

  describe("getFoldersList", () => {
    it("should fetch dashboard folders and put default first", async () => {
      const mockResponse = {
        data: {
          list: [
            { folderId: "folder1", name: "Folder 1", description: "Folder 1" },
            { folderId: "default", name: "Default", description: "Default folder" },
          ],
        },
      };

      (commonService.list_Folders as any).mockResolvedValue(mockResponse);

      await getFoldersList(mockStore);

      expect(commonService.list_Folders).toHaveBeenCalledWith("test-org", "dashboards");
      expect(mockStore.dispatch).toHaveBeenCalledWith("setFolders", [
        { folderId: "default", name: "Default", description: "Default folder" },
        { folderId: "folder1", name: "Folder 1", description: "Folder 1" },
      ]);
    });

    it("should create default folder when not present", async () => {
      const mockResponse = {
        data: {
          list: [{ folderId: "folder1", name: "Folder 1", description: "Folder 1" }],
        },
      };

      (commonService.list_Folders as any).mockResolvedValue(mockResponse);

      await getFoldersList(mockStore);

      expect(mockStore.dispatch).toHaveBeenCalledWith("setFolders", [
        { name: "default", folderId: "default", description: "default" },
        { folderId: "folder1", name: "Folder 1", description: "Folder 1" },
      ]);
    });
  });

  describe("deleteDashboardById", () => {
    it("should delete dashboard and update store", async () => {
      const dashboardId = "dashboard-1";
      const folderId = "test-folder";

      mockStore.state.organizationData.allDashboardList = {
        [folderId]: [
          { dashboardId: "dashboard-1", title: "Dashboard 1" },
          { dashboardId: "dashboard-2", title: "Dashboard 2" },
        ],
      };
      mockStore.state.organizationData.allDashboardData = {
        [dashboardId]: { title: "Dashboard 1" },
      };
      mockStore.state.organizationData.allDashboardListHash = {
        [dashboardId]: "hash123",
      };

      (dashboardService.delete as any).mockResolvedValue({ success: true });

      await deleteDashboardById(mockStore, dashboardId, folderId);

      expect(dashboardService.delete).toHaveBeenCalledWith("test-org", dashboardId, folderId);
      expect(mockStore.dispatch).toHaveBeenCalledWith("setAllDashboardList", {
        [folderId]: [{ dashboardId: "dashboard-2", title: "Dashboard 2" }],
      });
      expect(mockStore.dispatch).toHaveBeenCalledWith("setDashboardData", {});
    });

    it("drops the cached report lists, since a deleted dashboard deletes or changes the reports that include it", async () => {
      mockStore.state.organizationData.allDashboardList = {};
      mockStore.state.organizationData.allDashboardData = {};
      vi.mocked(dashboardService.delete).mockResolvedValue({} as AxiosResponse);
      const invalidate = vi.spyOn(queryClient, "invalidateQueries");

      await deleteDashboardById(mockStore, "dashboard-1", "test-folder");

      expect(invalidate).toHaveBeenCalledWith({ queryKey: reportKeys.all("test-org") });
      invalidate.mockRestore();
    });

    it("removes every browser draft of the deleted dashboard only", async () => {
      localStorage.clear();
      mockStore.state.organizationData.allDashboardList = {};
      mockStore.state.organizationData.allDashboardData = {};
      (dashboardService.delete as any).mockResolvedValue({ success: true });
      writePanelDraft(draftScope("dashboard-gone"), draftInput);
      writePanelDraft(draftScope("dashboard-gone", "panel-1"), draftInput);
      writePanelDraft(draftScope("dashboard-kept", "panel-1"), draftInput);

      await deleteDashboardById(mockStore, "dashboard-gone", "f");

      expect(readPanelDraft(draftScope("dashboard-gone"))).toBeNull();
      expect(readPanelDraft(draftScope("dashboard-gone", "panel-1"))).toBeNull();
      expect(readPanelDraft(draftScope("dashboard-kept", "panel-1"))).not.toBeNull();
      localStorage.clear();
    });

    it("removes the deleted dashboard's settings draft only", async () => {
      localStorage.clear();
      mockStore.state.organizationData.allDashboardList = {};
      mockStore.state.organizationData.allDashboardData = {};
      vi.mocked(dashboardService.delete).mockResolvedValue({ success: true } as never);
      writeEditorDraft(settingsDraftScope("dashboard-gone"), { data: { tab: "generalSettings" } });
      writeEditorDraft(settingsDraftScope("dashboard-kept"), { data: { tab: "generalSettings" } });

      await deleteDashboardById(mockStore, "dashboard-gone", "f");

      expect(readEditorDraft(settingsDraftScope("dashboard-gone"))).toBeNull();
      expect(readEditorDraft(settingsDraftScope("dashboard-kept"))).not.toBeNull();
      localStorage.clear();
    });
  });

  describe("createFolder and updateFolder", () => {
    it("should create new folder", async () => {
      const data = { name: "New Folder", description: "Description" };
      const mockResponse = { data: { folderId: "new-folder" } };

      (dashboardService.new_Folder as any).mockResolvedValue(mockResponse);
      (dashboardService.list_Folders as any).mockResolvedValue({ data: { list: [] } });
      (commonService.list_Folders as any).mockResolvedValue({ data: { list: [] } });

      const result = await createFolder(mockStore, data);

      expect(dashboardService.new_Folder).toHaveBeenCalledWith("test-org", data);
      expect(result).toBe(mockResponse);
    });

    it("should update folder", async () => {
      const folderId = "folder-1";
      const data = { name: "Updated Folder" };

      (dashboardService.edit_Folder as any).mockResolvedValue({ success: true });
      (dashboardService.list_Folders as any).mockResolvedValue({ data: { list: [] } });
      (commonService.list_Folders as any).mockResolvedValue({ data: { list: [] } });

      await updateFolder(mockStore, folderId, data);

      expect(dashboardService.edit_Folder).toHaveBeenCalledWith("test-org", folderId, data);
    });

    it("should delete folder by id", async () => {
      const folderId = "folder-1";

      (dashboardService.delete_Folder as any).mockResolvedValue({ success: true });
      (dashboardService.list_Folders as any).mockResolvedValue({ data: { list: [] } });

      await deleteFolderById(mockStore, folderId);

      expect(dashboardService.delete_Folder).toHaveBeenCalledWith("test-org", folderId);
    });
  });

  describe("Type-specific folder operations", () => {
    it("should create folder by type", async () => {
      const data = { name: "New Alert Folder" };
      const type = "alerts";
      const mockResponse = { data: { folderId: "new-alert-folder" } };

      (commonService.new_Folder as any).mockResolvedValue(mockResponse);
      (commonService.list_Folders as any).mockResolvedValue({ data: { list: [] } });

      const result = await createFolderByType(mockStore, data, type);

      expect(commonService.new_Folder).toHaveBeenCalledWith("test-org", type, data);
      expect(result).toBe(mockResponse);
    });

    it("should update folder by type", async () => {
      const folderId = "folder-1";
      const data = { name: "Updated Alert Folder" };
      const type = "alerts";

      (commonService.edit_Folder as any).mockResolvedValue({ success: true });
      (commonService.list_Folders as any).mockResolvedValue({ data: { list: [] } });

      await updateFolderByType(mockStore, folderId, data, type);

      expect(commonService.edit_Folder).toHaveBeenCalledWith("test-org", type, folderId, data);
    });

    it("should delete folder by id by type", async () => {
      const folderId = "folder-1";
      const type = "alerts";

      (commonService.delete_Folder as any).mockResolvedValue({ success: true });
      (commonService.list_Folders as any).mockResolvedValue({ data: { list: [] } });

      await deleteFolderByIdByType(mockStore, folderId, type);

      expect(commonService.delete_Folder).toHaveBeenCalledWith("test-org", type, folderId);
    });

    it("keeps deleting the last listable synthetics folder a success when the refresh is a 403", async () => {
      const denied = { response: { status: 403, data: {} } };
      (commonService.delete_Folder as any).mockResolvedValue({ success: true });
      (commonService.list_Folders as any).mockRejectedValue(denied);

      await deleteFolderByIdByType(mockStore, "team", "synthetics");
      expect(mockStore.dispatch).toHaveBeenCalledWith("setFoldersByType", { synthetics: [] });

      await expect(deleteFolderByIdByType(mockStore, "team", "alerts")).rejects.toBe(denied);
    });

    // The dashboards module keeps a second, legacy folder list
    // (organizationData.folders) consumed by SelectFolderDropdown and the
    // move-dashboard dialogs. The *ByType mutations must refresh it too, or a
    // folder created from the shared sidebar rail never shows up in the
    // new-dashboard folder select until a full page reload.
    describe("legacy dashboards folder list sync", () => {
      const newFolderList = {
        data: {
          list: [
            { folderId: "default", name: "Default", description: "Default" },
            { folderId: "zzzz", name: "zzzz", description: "" },
          ],
        },
      };

      beforeEach(() => {
        (commonService.list_Folders as any).mockResolvedValue(newFolderList);
        (dashboardService.list_Folders as any).mockResolvedValue(newFolderList);
      });

      it("createFolderByType('dashboards') refreshes the legacy folders list too", async () => {
        (commonService.new_Folder as any).mockResolvedValue({
          data: { folderId: "zzzz" },
        });

        await createFolderByType(mockStore, { name: "zzzz" }, "dashboards");

        // byType list refreshed for the sidebar rail…
        expect(mockStore.dispatch).toHaveBeenCalledWith("setFoldersByType", {
          dashboards: newFolderList.data.list,
        });
        // …AND the legacy list refreshed for SelectFolderDropdown, from the
        // same cached query rather than a second request.
        expect(mockStore.dispatch).toHaveBeenCalledWith("setFolders", newFolderList.data.list);
      });

      it("updateFolderByType('dashboards') refreshes the legacy folders list too", async () => {
        (commonService.edit_Folder as any).mockResolvedValue({ success: true });

        await updateFolderByType(mockStore, "zzzz", { name: "zzzz2" }, "dashboards");

        expect(mockStore.dispatch).toHaveBeenCalledWith("setFolders", newFolderList.data.list);
      });

      it("deleteFolderByIdByType('dashboards') refreshes the legacy folders list too", async () => {
        (commonService.delete_Folder as any).mockResolvedValue({ success: true });

        await deleteFolderByIdByType(mockStore, "zzzz", "dashboards");

        expect(mockStore.dispatch).toHaveBeenCalledWith("setFolders", newFolderList.data.list);
      });

      it("does NOT touch the legacy dashboards list for other types", async () => {
        (commonService.new_Folder as any).mockResolvedValue({
          data: { folderId: "alert-folder" },
        });

        await createFolderByType(mockStore, { name: "alert folder" }, "alerts");

        expect(dashboardService.list_Folders).not.toHaveBeenCalled();
        expect(mockStore.dispatch).not.toHaveBeenCalledWith("setFolders", expect.anything());
      });
    });
  });

  describe("stored schema version", () => {
    const respond = (version: number, doc: any) =>
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version, [`v${version}`]: doc, hash: 5 },
      });

    it("remembers the version the server stores, not the one the browser upgraded it to", async () => {
      vi.mocked(convertDashboardSchemaVersion).mockImplementationOnce((d: any) => ({
        ...d,
        version: 8,
      }));
      respond(3, { version: 3, tabs: [] });
      await fetchLatestDashboard(mockStore, "d3", "default");
      expect(getLoadedDashboardVersion("d3")?.storedVersion).toBe(3);
      expect(getLoadedDashboardVersion("d3")?.snapshot.version).toBe(8);
      expect(isDashboardStoredAtOldVersion("d3")).toBe(true);
      expect(isDashboardStoredAtOldVersion("never-loaded")).toBe(false);
    });

    it("is not old at the current version", async () => {
      respond(8, { version: 8, tabs: [] });
      await fetchLatestDashboard(mockStore, "d8", "default");
      expect(getLoadedDashboardVersion("d8")?.storedVersion).toBe(8);
      expect(isDashboardStoredAtOldVersion("d8")).toBe(false);
    });

    it("reports the stored version of the server's copy too", async () => {
      respond(3, { version: 3, tabs: [] });
      expect((await fetchServerDashboard(mockStore, "d3", "default")).storedVersion).toBe(3);
    });
  });

  describe("hasUnsavedDashboardEdits", () => {
    const stored = () => ({
      version: 8,
      title: "T",
      tabs: [
        {
          tabId: "a",
          name: "A",
          panels: [{ id: "p1", layout: { x: 0, y: 0, w: 4, h: 4, i: 1 }, queries: [] }],
        },
        { tabId: "b", name: "B", panels: [] },
      ],
    });
    const reversedKeys = (v: any): any =>
      Array.isArray(v)
        ? v.map(reversedKeys)
        : v && typeof v === "object"
          ? Object.fromEntries(
              Object.entries(v)
                .reverse()
                .map(([k, x]) => [k, reversedKeys(x)]),
            )
          : v;
    const load = async () => {
      mockStore.dispatch.mockImplementation((type: string, payload: any) => {
        if (type === "setDashboardData")
          mockStore.state.organizationData.allDashboardData = payload;
      });
      (dashboardService.get_Dashboard as any).mockResolvedValue({
        data: { version: 8, v8: stored(), hash: 5 },
      });
      return getDashboard(mockStore, "dash", "default");
    };

    it("sees no edit right after load, though the viewer filled in variables", async () => {
      const dashboard = await load();
      expect(dashboard.variables).toEqual({ showDynamicFilters: false, list: [] });
      expect(hasUnsavedDashboardEdits("dash", dashboard)).toBe(false);
      expect(hasUnsavedDashboardEdits("dash", reversedKeys(dashboard))).toBe(false);
    });

    it.each([
      ["a moved panel", (d: any) => (d.tabs[0].panels[0].layout.y = 8)],
      ["reordered tabs", (d: any) => d.tabs.reverse()],
      ["a renamed dashboard", (d: any) => (d.title = "U")],
      ["a new variable", (d: any) => d.variables.list.push({ name: "env" })],
    ])("sees %s", async (_, edit) => {
      const dashboard = await load();
      edit(dashboard);
      expect(hasUnsavedDashboardEdits("dash", dashboard)).toBe(true);
    });
  });

  describe("moveDashboardToAnotherFolder", () => {
    it("should move dashboards between folders", async () => {
      const dashboardIds = ["dashboard-1", "dashboard-2"];
      const from = "folder-1";
      const to = "folder-2";

      (dashboardService.move_Dashboard as any).mockResolvedValue({ success: true });
      (dashboardService.list as any).mockResolvedValue({ data: { dashboards: [] } });

      await moveDashboardToAnotherFolder(mockStore, dashboardIds, from, to);

      expect(dashboardService.move_Dashboard).toHaveBeenCalledWith(
        "test-org",
        dashboardIds,
        from,
        to,
      );
    });
  });

  describe("moveModuleToAnotherFolder", () => {
    it("should move module items between folders", async () => {
      const data = { itemIds: ["item-1", "item-2"], from: "folder-1", to: "folder-2" };
      const type = "alerts";
      const folder_id = "folder-2";

      (commonService.move_across_folders as any).mockResolvedValue({ success: true });

      await moveModuleToAnotherFolder(mockStore, data, type, folder_id);

      expect(commonService.move_across_folders).toHaveBeenCalledWith(
        "test-org",
        type,
        data,
        folder_id,
      );
    });
  });

  describe("getDashboard — prototype keys", () => {
    it.each(["__proto__", "constructor", "prototype"])(
      "never hands back the object behind %s",
      async (id) => {
        const result = await getDashboard(mockStore, id, "default");

        expect(result).toEqual({});
        expect(result).not.toBe(Object.prototype);
        expect(({} as any).variables).toBeUndefined();
      },
    );

    it.each(["toString", "hasOwnProperty"])(
      "fetches %s instead of reading it off the prototype",
      async (id) => {
        vi.mocked(dashboardService.get_Dashboard).mockRejectedValueOnce(new Error("404"));

        await expect(getDashboard(mockStore, id, "default")).rejects.toThrow("404");
        expect(dashboardService.get_Dashboard).toHaveBeenCalledTimes(1);
        expect((Object.prototype.toString as any).variables).toBeUndefined();
      },
    );
  });

  describe("findDashboardFolderId", () => {
    beforeEach(() => {
      vi.mocked(dashboardService.get_Dashboard).mockRejectedValue(new Error("403"));
    });

    it("finds the folder through the dashboard's title search before scanning folders", async () => {
      vi.mocked(dashboardService.get_Dashboard).mockResolvedValue({
        data: { version: 8, v8: { title: "Checkout" } },
      } as unknown as AxiosResponse);
      vi.mocked(dashboardService.list).mockResolvedValue({
        data: {
          dashboards: [
            { dashboard_id: "other", folder_id: "f1" },
            { dashboard_id: "d1", folder_id: "f2" },
          ],
        },
      } as unknown as AxiosResponse);

      await expect(findDashboardFolderId("test-org", "d1")).resolves.toBe("f2");
      expect(dashboardService.list).toHaveBeenCalledTimes(1);
      expect(vi.mocked(dashboardService.list).mock.calls[0][7]).toBe("Checkout");
      expect(commonService.list_Folders).not.toHaveBeenCalled();
    });

    const serveFolders = (rowsByFolder: Record<string, { dashboard_id: string }[]>) => {
      vi.mocked(commonService.list_Folders).mockResolvedValue({
        data: { list: Object.keys(rowsByFolder).map((folderId) => ({ folderId, name: folderId })) },
      } as unknown as AxiosResponse);
      vi.mocked(dashboardService.list).mockImplementation(async (...args) => {
        const rows = rowsByFolder[args[6]];
        if (!rows) throw new Error("403");
        return { data: { dashboards: rows } } as unknown as AxiosResponse;
      });
    };

    it("scans folder by folder when the dashboard cannot be read from the default folder", async () => {
      serveFolders({ f1: [{ dashboard_id: "other" }], f2: [{ dashboard_id: "d1" }] });

      await expect(findDashboardFolderId("test-org", "d1")).resolves.toBe("f2");
      expect(vi.mocked(dashboardService.list).mock.calls.map((call) => call[6])).not.toContain(
        "default",
      );
      expect(commonService.list_Folders).toHaveBeenCalledWith("test-org", "dashboards", {
        silentForbidden: true,
      });
      expect(dashboardService.list).toHaveBeenCalledWith(
        0,
        1000,
        "name",
        false,
        "",
        "test-org",
        "f2",
        "",
        {
          silentForbidden: true,
        },
      );
    });

    it("skips a folder the user may not list and keeps looking", async () => {
      vi.mocked(commonService.list_Folders).mockResolvedValue({
        data: {
          list: [
            { folderId: "barred", name: "barred" },
            { folderId: "f2", name: "f2" },
          ],
        },
      } as unknown as AxiosResponse);
      vi.mocked(dashboardService.list).mockImplementation(async (...args) => {
        if (args[6] === "barred") throw new Error("403");
        return { data: { dashboards: [{ dashboard_id: "d1" }] } } as unknown as AxiosResponse;
      });

      await expect(findDashboardFolderId("test-org", "d1")).resolves.toBe("f2");
    });

    it("finds a dashboard past the first 100 of many folders' dashboards", async () => {
      const many = Array.from({ length: 150 }, (_, i) => ({ dashboard_id: `x${i}` }));
      const folders: Record<string, { dashboard_id: string }[]> = {};
      for (let i = 0; i < 10; i++) folders[`f${i}`] = many;
      folders.f10 = [...many, { dashboard_id: "d1" }];
      serveFolders(folders);

      await expect(findDashboardFolderId("test-org", "d1")).resolves.toBe("f10");
    });

    it("reads the folders again on every lookup, so a moved dashboard is found where it is now", async () => {
      serveFolders({ f1: [{ dashboard_id: "d1" }] });
      await expect(findDashboardFolderId("test-org", "d1")).resolves.toBe("f1");

      serveFolders({ f1: [], f2: [{ dashboard_id: "d1" }] });
      await expect(findDashboardFolderId("test-org", "d1")).resolves.toBe("f2");
    });

    it("gives null when no folder holds the dashboard", async () => {
      serveFolders({ f1: [{ dashboard_id: "other" }] });

      await expect(findDashboardFolderId("test-org", "d1")).resolves.toBeNull();
    });
  });
});
