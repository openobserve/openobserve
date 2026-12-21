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

import { resetListViewState, useListViewState } from "@/composables/useListViewState";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ref, nextTick } from "vue";
import { mount, flushPromises } from "@vue/test-utils";
import { createStore } from "vuex";
import regexPatternsService from "@/services/regex_pattern";
import { queryClient } from "@/composables/query/queryClient";
import { convertUnixToDateFormat } from "@/utils/zincutils";

// Mock dependencies
vi.mock("@/services/regex_pattern", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn(),
      delete: vi.fn(),
    },
  });
});

vi.mock("@/utils/zincutils", async (importOriginal) => {
  // Preserve all real exports (the mounted component pulls in modules that
  // reference other zincutils helpers like useLocalOrganization) while still
  // letting the existing setup-style tests stub convertUnixToDateFormat.
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    convertUnixToDateFormat: vi.fn(),
  };
});

vi.mock("@/aws-exports", () => ({
  default: {
    isEnterprise: "true",
  },
}));

// Mock vue-router so that RegexPatternList's useRouter() resolves without
// requiring a real router instance for the mounted ODrawer-migration tests.
vi.mock("vue-router", async () => {
  const actual = await vi.importActual<any>("vue-router");
  return {
    ...actual,
    useRouter: () => ({
      currentRoute: { value: { query: {} } },
      push: vi.fn(),
    }),
  };
});

// Mock vue-i18n's useI18n so that t() returns the key (avoids needing a full
// i18n plugin to be installed for the mounted ODrawer-migration tests).
vi.mock("vue-i18n", async () => {
  const actual = await vi.importActual<any>("vue-i18n");
  return {
    ...actual,
    useI18n: () => ({ t: (k: string) => k }),
  };
});

import RegexPatternList from "./RegexPatternList.vue";

// Mock Blob
class MockBlob {
  content: any;
  options: any;
  constructor(content: any, options: any) {
    this.content = content;
    this.options = options;
  }
}
global.Blob = MockBlob as any;

// Mock URL.createObjectURL and URL.revokeObjectURL
const mockCreateObjectURL = vi.fn(() => "mock-blob-url");
const mockRevokeObjectURL = vi.fn();
global.URL.createObjectURL = mockCreateObjectURL as any;
global.URL.revokeObjectURL = mockRevokeObjectURL as any;

// Mock document.createElement
const mockClick = vi.fn();
const mockLink = {
  href: "",
  download: "",
  click: mockClick,
};
const originalCreateElement = document.createElement.bind(document);
document.createElement = vi.fn((tagName: string) => {
  if (tagName === "a") {
    return mockLink as any;
  }
  return originalCreateElement(tagName);
}) as any;

// Mock i18n
const mockT = vi.fn((key) => key);

// Mock store
const mockStore = {
  state: {
    selectedOrganization: {
      identifier: "default",
    },
    organizationData: {
      regexPatterns: [],
      regexPatternPrompt: "",
      regexPatternTestValue: "",
    },
    theme: "light",
  },
  dispatch: vi.fn(),
};

// Mock router
const mockRouter = {
  currentRoute: {
    value: {
      query: {},
    },
  },
  push: vi.fn(),
};

// Mock notify
const mockNotify = {
  notify: vi.fn(),
};

beforeEach(() => resetListViewState());

describe("RegexPatternList.vue Component Logic", () => {
  const mockRegexPatterns = [
    {
      id: "1",
      name: "Test Pattern 1",
      pattern: "^test.*",
      description: "Test description 1",
      created_at: 1640995200,
      updated_at: 1640995200,
    },
    {
      id: "2",
      name: "Test Pattern 2",
      pattern: ".*test$",
      description: "Test description 2",
      created_at: 1640995300,
      updated_at: 1640995300,
    },
  ];

  beforeEach(() => {
    // Reset mocks
    vi.clearAllMocks();

    // Setup service mocks
    regexPatternsService.list.mockResolvedValue({
      data: {
        patterns: mockRegexPatterns,
      },
    });

    regexPatternsService.delete.mockResolvedValue({});

    convertUnixToDateFormat.mockImplementation((timestamp) => `2022-01-01 ${timestamp}`);

    // Reset URL mocks
    mockCreateObjectURL.mockClear();
    mockCreateObjectURL.mockReturnValue("mock-blob-url");
    mockRevokeObjectURL.mockClear();
    mockClick.mockClear();

    // Reset mockLink
    mockLink.href = "";
    mockLink.download = "";

    // Reset router
    mockRouter.currentRoute.value = { query: {} };
    mockRouter.push.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // Create a mock component setup function that mimics the actual component setup
  const createComponentSetup = () => {
    const regexPatternListTableRef = ref(null);
    const pagination = ref({ rowsPerPage: 20 });
    const filterQuery = ref("");
    const regexPatterns = ref([]);
    const resultTotal = ref(0);
    const perPageOptions = ref([10, 20, 50, 100]);
    const listLoading = ref(false);
    const selectedPerPage = ref(20);
    const showImportRegexPatternDialog = ref(false);
    const showAddRegexPatternDialog = ref({
      show: false,
      data: {},
      isEdit: false,
    });
    const deleteDialog = ref({
      show: false,
      data: "",
      name: "",
    });

    const columns = ref([
      { name: "#", label: "#", field: "#", align: "left", style: "width: 67px" },
      { name: "name", field: "name", label: "regex_patterns.name", align: "left", sortable: true },
      { name: "pattern", field: "pattern", label: "regex_patterns.pattern", align: "left" },
      {
        name: "created_at",
        field: "created_at",
        label: "regex_patterns.created_at",
        align: "left",
        style: "width: 150px",
      },
      {
        name: "updated_at",
        field: "updated_at",
        label: "regex_patterns.updated_at",
        align: "left",
        sortable: true,
        style: "width: 150px",
      },
      {
        name: "actions",
        field: "actions",
        label: "regex_patterns.actions",
        align: "left",
        classes: "actions-column",
      },
    ]);

    const changePagination = (val) => {
      let rowsPerPage = val.value ? val.value : val;
      selectedPerPage.value = rowsPerPage;
      pagination.value.rowsPerPage = rowsPerPage;
      regexPatternListTableRef.value?.setPagination(pagination.value);
    };

    const filterData = (rows, terms) => {
      var filtered = [];
      if (!terms) return rows; // Handle null/undefined/empty terms
      terms = terms.toLowerCase();
      for (var i = 0; i < rows.length; i++) {
        if (rows[i]["name"].toLowerCase().includes(terms)) {
          filtered.push(rows[i]);
        }
      }
      resultTotal.value = filtered.length;
      return filtered;
    };

    const createRegexPattern = () => {
      showAddRegexPatternDialog.value.show = true;
      showAddRegexPatternDialog.value.isEdit = false;
      showAddRegexPatternDialog.value.data = {};
    };

    const getRegexPatterns = async () => {
      listLoading.value = true;
      try {
        const response = await regexPatternsService.list(
          mockStore.state.selectedOrganization.identifier,
        );
        let counter = 1;
        regexPatterns.value = response.data.patterns.map((pattern) => ({
          ...pattern,
          "#": counter <= 9 ? `0${counter++}` : `${counter++}`,
          created_at: convertUnixToDateFormat(pattern.created_at),
          updated_at: convertUnixToDateFormat(pattern.updated_at),
        }));
        mockStore.dispatch("setRegexPatterns", regexPatterns.value);
        resultTotal.value = regexPatterns.value.length;
      } catch (error) {
        mockNotify.notify({
          message: error.data?.message || "Error fetching regex patterns",
          color: "negative",
          icon: "error",
        });
      } finally {
        listLoading.value = false;
      }
    };

    const editRegexPattern = (row) => {
      showAddRegexPatternDialog.value.show = true;
      showAddRegexPatternDialog.value.isEdit = true;
      showAddRegexPatternDialog.value.data = row;
    };

    const confirmDeleteRegexPattern = (row) => {
      deleteDialog.value.show = true;
      deleteDialog.value.data = row.id;
    };

    const deleteRegexPattern = async () => {
      try {
        await regexPatternsService.delete(
          mockStore.state.selectedOrganization.identifier,
          deleteDialog.value.data,
        );
        getRegexPatterns();
        mockNotify.notify({
          message: "Regex pattern deleted successfully.",
          color: "positive",
          timeout: 1500,
        });
      } catch (error) {
        mockNotify.notify({
          message:
            error?.data?.message ||
            error?.response?.data?.message ||
            "Error deleting regex pattern",
          color: "negative",
          timeout: 1500,
        });
      }
    };

    const importRegexPattern = () => {
      showImportRegexPatternDialog.value = true;
      mockRouter.push({
        path: "/settings/regex_patterns",
        query: {
          org_identifier: mockStore.state.selectedOrganization.identifier,
          action: "import",
        },
      });
    };

    const exportRegexPattern = (row) => {
      let url = "";
      try {
        const regexPatternToBeExported = {
          name: row.name,
          pattern: row.pattern,
          description: row.description,
        };

        const regexPatternJson = JSON.stringify(regexPatternToBeExported, null, 2);
        const blob = new Blob([regexPatternJson], { type: "application/json" });
        url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `${row.name || "regex_pattern"}.json`;
        link.click();
        mockNotify.notify({
          message: "Regex pattern exported successfully",
          color: "positive",
          icon: "check",
        });
      } catch (error) {
        mockNotify.notify({
          message: error.data?.message || "Error exporting regex pattern",
          color: "negative",
          icon: "error",
        });
      } finally {
        if (url) {
          URL.revokeObjectURL(url);
        }
      }
    };

    const closeAddRegexPatternDialog = () => {
      showAddRegexPatternDialog.value.show = false;
      mockStore.state.organizationData.regexPatternPrompt = "";
      mockStore.state.organizationData.regexPatternTestValue = "";
      mockRouter.push({
        path: "/settings/regex_patterns",
        query: {
          org_identifier: mockStore.state.selectedOrganization.identifier,
        },
      });
    };

    return {
      regexPatternListTableRef,
      pagination,
      filterQuery,
      columns,
      regexPatterns,
      filterData,
      resultTotal,
      perPageOptions,
      changePagination,
      createRegexPattern,
      listLoading,
      editRegexPattern,
      deleteRegexPattern,
      deleteDialog,
      confirmDeleteRegexPattern,
      showAddRegexPatternDialog,
      getRegexPatterns,
      selectedPerPage,
      showImportRegexPatternDialog,
      importRegexPattern,
      exportRegexPattern,
      closeAddRegexPatternDialog,
      t: mockT,
      store: mockStore,
      router: mockRouter,
    };
  };

  // Test 1: Component setup initializes correctly
  it("should initialize reactive data correctly", () => {
    const setup = createComponentSetup();

    expect(setup.pagination.value.rowsPerPage).toBe(20);
    expect(setup.filterQuery.value).toBe("");
    expect(setup.regexPatterns.value).toEqual([]);
    expect(setup.resultTotal.value).toBe(0);
    expect(setup.selectedPerPage.value).toBe(20);
    expect(setup.listLoading.value).toBe(false);
    expect(setup.showImportRegexPatternDialog.value).toBe(false);
  });

  // Test 2: Columns are defined correctly
  it("should have correct column definitions", () => {
    const setup = createComponentSetup();
    const columns = setup.columns.value;

    expect(columns).toHaveLength(6);
    expect(columns[0].name).toBe("#");
    expect(columns[1].name).toBe("name");
    expect(columns[2].name).toBe("pattern");
    expect(columns[3].name).toBe("created_at");
    expect(columns[4].name).toBe("updated_at");
    expect(columns[5].name).toBe("actions");
  });

  // Test 3: changePagination function handles object value
  it("should handle object value in changePagination", () => {
    const setup = createComponentSetup();

    setup.changePagination({ label: "50", value: 50 });

    expect(setup.selectedPerPage.value).toBe(50);
    expect(setup.pagination.value.rowsPerPage).toBe(50);
  });

  // Test 4: changePagination function handles direct number value
  it("should handle direct number value in changePagination", () => {
    const setup = createComponentSetup();

    setup.changePagination(100);

    expect(setup.selectedPerPage.value).toBe(100);
    expect(setup.pagination.value.rowsPerPage).toBe(100);
  });

  // Test 5: filterData function filters by name (case insensitive)
  it("should filter data by name case insensitively", () => {
    const setup = createComponentSetup();

    const result = setup.filterData(mockRegexPatterns, "TEST");

    expect(result).toHaveLength(2);
    expect(setup.resultTotal.value).toBe(2);
  });

  // Test 6: filterData function filters by partial name match
  it("should filter data by partial name match", () => {
    const setup = createComponentSetup();

    const result = setup.filterData(mockRegexPatterns, "Pattern 1");

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("Test Pattern 1");
    expect(setup.resultTotal.value).toBe(1);
  });

  // Test 7: filterData function returns empty array for no matches
  it("should return empty array when no matches found", () => {
    const setup = createComponentSetup();

    const result = setup.filterData(mockRegexPatterns, "nonexistent");

    expect(result).toHaveLength(0);
    expect(setup.resultTotal.value).toBe(0);
  });

  // Test 8: createRegexPattern function opens add dialog
  it("should open add dialog when createRegexPattern is called", () => {
    const setup = createComponentSetup();

    setup.createRegexPattern();

    expect(setup.showAddRegexPatternDialog.value.show).toBe(true);
    expect(setup.showAddRegexPatternDialog.value.isEdit).toBe(false);
    expect(setup.showAddRegexPatternDialog.value.data).toEqual({});
  });

  // Test 9: getRegexPatterns function sets loading state
  it("should set loading state during getRegexPatterns", async () => {
    const setup = createComponentSetup();

    const promise = setup.getRegexPatterns();
    expect(setup.listLoading.value).toBe(true);

    await promise;
    expect(setup.listLoading.value).toBe(false);
  });

  // Test 10: getRegexPatterns function processes API response correctly
  it("should process API response correctly in getRegexPatterns", async () => {
    const setup = createComponentSetup();

    await setup.getRegexPatterns();

    expect(setup.regexPatterns.value).toHaveLength(2);
    expect(setup.regexPatterns.value[0]["#"]).toBe("01");
    expect(setup.regexPatterns.value[1]["#"]).toBe("02");
    expect(setup.resultTotal.value).toBe(2);
  });

  // Test 11: editRegexPattern function opens edit dialog
  it("should open edit dialog when editRegexPattern is called", () => {
    const setup = createComponentSetup();
    const testRow = mockRegexPatterns[0];

    setup.editRegexPattern(testRow);

    expect(setup.showAddRegexPatternDialog.value.show).toBe(true);
    expect(setup.showAddRegexPatternDialog.value.isEdit).toBe(true);
    expect(setup.showAddRegexPatternDialog.value.data).toEqual(testRow);
  });

  // Test 12: confirmDeleteRegexPattern function shows delete dialog
  it("should show delete dialog when confirmDeleteRegexPattern is called", () => {
    const setup = createComponentSetup();
    const testRow = mockRegexPatterns[0];

    setup.confirmDeleteRegexPattern(testRow);

    expect(setup.deleteDialog.value.show).toBe(true);
    expect(setup.deleteDialog.value.data).toBe(testRow.id);
  });

  // Test 13: deleteRegexPattern function calls API
  it("should call API in deleteRegexPattern", async () => {
    const setup = createComponentSetup();
    setup.deleteDialog.value.data = "1";

    await setup.deleteRegexPattern();

    expect(regexPatternsService.delete).toHaveBeenCalledWith("default", "1");
    expect(regexPatternsService.list).toHaveBeenCalled(); // Called by getRegexPatterns
  });

  // Test 14: importRegexPattern function shows import dialog and navigates
  it("should show import dialog and navigate in importRegexPattern", () => {
    const setup = createComponentSetup();

    setup.importRegexPattern();

    expect(setup.showImportRegexPatternDialog.value).toBe(true);
    expect(mockRouter.push).toHaveBeenCalledWith({
      path: "/settings/regex_patterns",
      query: {
        org_identifier: "default",
        action: "import",
      },
    });
  });

  // Test 15: exportRegexPattern function creates and downloads file
  it("should create and download file in exportRegexPattern", () => {
    const setup = createComponentSetup();
    const testRow = mockRegexPatterns[0];

    setup.exportRegexPattern(testRow);

    expect(mockCreateObjectURL).toHaveBeenCalled();
    expect(mockLink.download).toBe("Test Pattern 1.json");
    expect(mockClick).toHaveBeenCalled();
    expect(mockRevokeObjectURL).toHaveBeenCalledWith("mock-blob-url");
  });

  // Test 16: exportRegexPattern function uses default filename when name is missing
  it("should use default filename when name is missing in exportRegexPattern", () => {
    const setup = createComponentSetup();
    const testRow = { ...mockRegexPatterns[0], name: "" };

    setup.exportRegexPattern(testRow);

    expect(mockLink.download).toBe("regex_pattern.json");
  });

  // Test 17: exportRegexPattern creates correct JSON structure
  it("should create correct JSON structure in exportRegexPattern", () => {
    const setup = createComponentSetup();
    const testRow = mockRegexPatterns[0];

    // Spy on Blob constructor
    const blobSpy = vi.spyOn(global, "Blob" as any);

    setup.exportRegexPattern(testRow);

    expect(blobSpy).toHaveBeenCalled();
    const blobCall = blobSpy.mock.calls[0];
    const jsonString = blobCall[0][0];
    const exportedData = JSON.parse(jsonString);

    expect(exportedData).toEqual({
      name: testRow.name,
      pattern: testRow.pattern,
      description: testRow.description,
    });

    blobSpy.mockRestore();
  });

  // Test 18: closeAddRegexPatternDialog function closes dialog and resets store
  it("should close dialog and reset store in closeAddRegexPatternDialog", () => {
    const setup = createComponentSetup();
    setup.showAddRegexPatternDialog.value.show = true;

    setup.closeAddRegexPatternDialog();

    expect(setup.showAddRegexPatternDialog.value.show).toBe(false);
    expect(setup.store.state.organizationData.regexPatternPrompt).toBe("");
    expect(setup.store.state.organizationData.regexPatternTestValue).toBe("");
    expect(mockRouter.push).toHaveBeenCalledWith({
      path: "/settings/regex_patterns",
      query: {
        org_identifier: "default",
      },
    });
  });

  // Test 19: Delete dialog is initialized correctly
  it("should initialize delete dialog correctly", () => {
    const setup = createComponentSetup();
    const deleteDialog = setup.deleteDialog.value;

    expect(deleteDialog.show).toBe(false);
    expect(deleteDialog.data).toBe("");
    expect(deleteDialog.name).toBe("");
  });

  // Test 20: Per page options are set correctly
  it("should have correct per page options", () => {
    const setup = createComponentSetup();
    const perPageOptions = setup.perPageOptions.value;

    expect(perPageOptions).toEqual([10, 20, 50, 100]);
  });

  // Test 21: Show add regex pattern dialog is initialized correctly
  it("should initialize add regex pattern dialog correctly", () => {
    const setup = createComponentSetup();
    const dialog = setup.showAddRegexPatternDialog.value;

    expect(dialog.show).toBe(false);
    expect(dialog.data).toEqual({});
    expect(dialog.isEdit).toBe(false);
  });

  // Test 22: Component handles API errors gracefully
  it("should handle API error in getRegexPatterns", async () => {
    regexPatternsService.list.mockRejectedValue({
      data: { message: "API Error" },
    });

    const setup = createComponentSetup();

    await setup.getRegexPatterns();

    expect(setup.listLoading.value).toBe(false);
    expect(mockNotify.notify).toHaveBeenCalledWith({
      message: "API Error",
      color: "negative",
      icon: "error",
    });
  });

  // Test 23: Component handles API errors without message
  it("should handle API error without message in getRegexPatterns", async () => {
    regexPatternsService.list.mockRejectedValue({});

    const setup = createComponentSetup();

    await setup.getRegexPatterns();

    expect(setup.listLoading.value).toBe(false);
    expect(mockNotify.notify).toHaveBeenCalledWith({
      message: "Error fetching regex patterns",
      color: "negative",
      icon: "error",
    });
  });

  // Test 24: deleteRegexPattern handles API errors
  it("should handle API errors in deleteRegexPattern", async () => {
    regexPatternsService.delete.mockRejectedValue({
      data: { message: "Delete error" },
    });

    const setup = createComponentSetup();

    await setup.deleteRegexPattern();

    expect(mockNotify.notify).toHaveBeenCalledWith({
      message: "Delete error",
      color: "negative",
      timeout: 1500,
    });
  });

  // Test 25: exportRegexPattern handles errors
  it("should handle error in exportRegexPattern", () => {
    mockCreateObjectURL.mockImplementationOnce(() => {
      throw new Error("Blob error");
    });

    const setup = createComponentSetup();

    setup.exportRegexPattern(mockRegexPatterns[0]);

    expect(mockNotify.notify).toHaveBeenCalledWith({
      message: "Error exporting regex pattern",
      color: "negative",
      icon: "error",
    });
  });

  // Test 26: Component handles double digit counter formatting
  it("should format counters correctly without leading zeros for double digits", async () => {
    // Create mock data with more than 9 items
    const manyPatterns = Array.from({ length: 15 }, (_, i) => ({
      id: `${i + 1}`,
      name: `Pattern ${i + 1}`,
      pattern: `.*${i + 1}`,
      description: `Description ${i + 1}`,
      created_at: 1640995200 + i,
      updated_at: 1640995200 + i,
    }));

    regexPatternsService.list.mockResolvedValue({
      data: { patterns: manyPatterns },
    });

    const setup = createComponentSetup();
    await setup.getRegexPatterns();

    expect(setup.regexPatterns.value[9]["#"]).toBe("10"); // No leading zero for 10
    expect(setup.regexPatterns.value[14]["#"]).toBe("15"); // No leading zero for 15
  });

  // Test 27: Component reactive data updates correctly
  it("should update reactive data correctly", () => {
    const setup = createComponentSetup();

    // Update regexPatterns
    setup.regexPatterns.value = mockRegexPatterns;
    expect(setup.regexPatterns.value).toEqual(mockRegexPatterns);

    // Update resultTotal
    setup.resultTotal.value = 5;
    expect(setup.resultTotal.value).toBe(5);
  });

  // Test 28: Component integrates with store properly
  it("should integrate with store properly", () => {
    const setup = createComponentSetup();

    // Verify store access
    expect(setup.store.state.selectedOrganization.identifier).toBe("default");
    expect(setup.store.state.organizationData).toBeDefined();
  });

  // Test 29: Component handles theme state
  it("should access theme state correctly", () => {
    const setup = createComponentSetup();

    expect(setup.store.state.theme).toBe("light");
  });

  // Test 30: Component state management works correctly
  it("should manage component state correctly", () => {
    const setup = createComponentSetup();

    // Test initial state
    expect(setup.listLoading.value).toBe(false);
    expect(setup.resultTotal.value).toBe(0);
    expect(setup.showImportRegexPatternDialog.value).toBe(false);

    // Test state changes
    setup.listLoading.value = true;
    expect(setup.listLoading.value).toBe(true);
  });

  // Test 31: Component manages dialog state correctly
  it("should manage dialog state correctly", () => {
    const setup = createComponentSetup();

    // Test import dialog state
    expect(setup.showImportRegexPatternDialog.value).toBe(false);
    setup.showImportRegexPatternDialog.value = true;
    expect(setup.showImportRegexPatternDialog.value).toBe(true);

    // Test add dialog state
    expect(setup.showAddRegexPatternDialog.value.show).toBe(false);
    setup.showAddRegexPatternDialog.value.show = true;
    expect(setup.showAddRegexPatternDialog.value.show).toBe(true);
  });

  // Test 32: Component manages filter state correctly
  it("should manage filter state correctly", () => {
    const setup = createComponentSetup();

    expect(setup.filterQuery.value).toBe("");

    setup.filterQuery.value = "test search";
    expect(setup.filterQuery.value).toBe("test search");
  });

  // Test 33: Component handles number formatting for counters
  it("should format counters correctly with leading zeros", async () => {
    const setup = createComponentSetup();
    await setup.getRegexPatterns();

    expect(setup.regexPatterns.value[0]["#"]).toBe("01");
    expect(setup.regexPatterns.value[1]["#"]).toBe("02");
  });

  // Test 34: Component columns have proper structure
  it("should have properly structured columns", () => {
    const setup = createComponentSetup();
    const columns = setup.columns.value;

    // Check first column structure
    expect(columns[0]).toMatchObject({
      name: "#",
      label: "#",
      field: "#",
      align: "left",
    });

    // Check actions column
    const actionsColumn = columns.find((col) => col.name === "actions");
    expect(actionsColumn).toMatchObject({
      name: "actions",
      field: "actions",
      align: "left",
      classes: "actions-column",
    });
  });

  // Test 35: Component resultTotal updates correctly with filtered data
  it("should update resultTotal correctly with filter data", () => {
    const setup = createComponentSetup();

    // Test with results
    setup.filterData(mockRegexPatterns, "Test");
    expect(setup.resultTotal.value).toBe(2);

    // Test with no results
    setup.filterData(mockRegexPatterns, "nonexistent");
    expect(setup.resultTotal.value).toBe(0);
  });

  // Test 36: Component handles pagination setPagination when table ref exists
  it("should handle pagination setPagination when table ref exists", () => {
    const setup = createComponentSetup();

    // Mock table ref with setPagination method
    setup.regexPatternListTableRef.value = {
      setPagination: vi.fn(),
    };

    setup.changePagination(50);

    expect(setup.regexPatternListTableRef.value.setPagination).toHaveBeenCalledWith(
      setup.pagination.value,
    );
  });

  // Test 37: Component dispatches store actions correctly
  it("should dispatch setRegexPatterns action after fetching data", async () => {
    const setup = createComponentSetup();

    await setup.getRegexPatterns();

    expect(mockStore.dispatch).toHaveBeenCalledWith("setRegexPatterns", expect.any(Array));
  });

  // Test 38: Component handles successful delete operation
  it("should handle successful delete operation", async () => {
    const setup = createComponentSetup();
    setup.deleteDialog.value.data = "1";

    await setup.deleteRegexPattern();

    expect(regexPatternsService.delete).toHaveBeenCalledWith("default", "1");
    expect(regexPatternsService.list).toHaveBeenCalled(); // Called by getRegexPatterns
    expect(mockNotify.notify).toHaveBeenCalledWith({
      message: "Regex pattern deleted successfully.",
      color: "positive",
      timeout: 1500,
    });
  });

  // Test 39: Component handles export notifications correctly
  it("should show success notification after export", () => {
    const setup = createComponentSetup();
    const testRow = mockRegexPatterns[0];

    setup.exportRegexPattern(testRow);

    expect(mockNotify.notify).toHaveBeenCalledWith({
      message: "Regex pattern exported successfully",
      color: "positive",
      icon: "check",
    });
  });

  // Test 40: Component handles API error with response.data.message in deleteRegexPattern
  it("should handle API error with response.data.message in deleteRegexPattern", async () => {
    regexPatternsService.delete.mockRejectedValue({
      response: { data: { message: "Response delete error" } },
    });

    const setup = createComponentSetup();

    await setup.deleteRegexPattern();

    expect(mockNotify.notify).toHaveBeenCalledWith({
      message: "Response delete error",
      color: "negative",
      timeout: 1500,
    });
  });

  // Test 41: Component handles API error without specific message in deleteRegexPattern
  it("should handle API error without specific message in deleteRegexPattern", async () => {
    regexPatternsService.delete.mockRejectedValue({});

    const setup = createComponentSetup();

    await setup.deleteRegexPattern();

    expect(mockNotify.notify).toHaveBeenCalledWith({
      message: "Error deleting regex pattern",
      color: "negative",
      timeout: 1500,
    });
  });

  // Test 42: Component maintains reference integrity
  it("should maintain reference integrity for table ref", () => {
    const setup = createComponentSetup();

    expect(setup.regexPatternListTableRef.value).toBe(null);

    setup.regexPatternListTableRef.value = { test: "value" };
    expect(setup.regexPatternListTableRef.value).toEqual({ test: "value" });
  });

  // Test 43: Component manages loading states properly
  it("should manage loading states properly", () => {
    const setup = createComponentSetup();

    expect(setup.listLoading.value).toBe(false);

    setup.listLoading.value = true;
    expect(setup.listLoading.value).toBe(true);

    setup.listLoading.value = false;
    expect(setup.listLoading.value).toBe(false);
  });

  // Test 44: Component handles empty regex patterns array
  it("should handle empty regex patterns array", () => {
    const setup = createComponentSetup();

    const result = setup.filterData([], "test");

    expect(result).toHaveLength(0);
    expect(setup.resultTotal.value).toBe(0);
  });

  // Test 45: Component handles null/undefined filter terms
  it("should handle null/undefined filter terms", () => {
    const setup = createComponentSetup();

    const result1 = setup.filterData(mockRegexPatterns, "");
    expect(result1).toHaveLength(2);

    const result2 = setup.filterData(mockRegexPatterns, null);
    expect(result2).toHaveLength(2);
  });

  // Test 46: Component service integration works correctly
  it("should integrate with regex patterns service correctly", async () => {
    const setup = createComponentSetup();

    await setup.getRegexPatterns();

    expect(regexPatternsService.list).toHaveBeenCalledWith("default");
    expect(convertUnixToDateFormat).toHaveBeenCalled();
  });

  // Test 47: Component pagination state updates correctly
  it("should update pagination state correctly", () => {
    const setup = createComponentSetup();

    expect(setup.pagination.value.rowsPerPage).toBe(20);

    setup.changePagination(50);

    expect(setup.pagination.value.rowsPerPage).toBe(50);
    expect(setup.selectedPerPage.value).toBe(50);
  });

  // Test 48: Component dialog state management is consistent
  it("should manage dialog states consistently", () => {
    const setup = createComponentSetup();

    // Initial states
    expect(setup.deleteDialog.value.show).toBe(false);
    expect(setup.showAddRegexPatternDialog.value.show).toBe(false);
    expect(setup.showImportRegexPatternDialog.value).toBe(false);

    // Change states
    setup.deleteDialog.value.show = true;
    setup.showAddRegexPatternDialog.value.show = true;
    setup.showImportRegexPatternDialog.value = true;

    expect(setup.deleteDialog.value.show).toBe(true);
    expect(setup.showAddRegexPatternDialog.value.show).toBe(true);
    expect(setup.showImportRegexPatternDialog.value).toBe(true);
  });

  // Test 49: Component handles data transformation correctly
  it("should transform API data correctly", async () => {
    const setup = createComponentSetup();

    await setup.getRegexPatterns();

    expect(setup.regexPatterns.value[0]).toMatchObject({
      id: "1",
      name: "Test Pattern 1",
      pattern: "^test.*",
      "#": "01",
      created_at: "2022-01-01 1640995200",
      updated_at: "2022-01-01 1640995200",
    });
  });

  // Test 50: Component function references are correctly exposed
  it("should expose all required functions", () => {
    const setup = createComponentSetup();

    expect(typeof setup.changePagination).toBe("function");
    expect(typeof setup.filterData).toBe("function");
    expect(typeof setup.createRegexPattern).toBe("function");
    expect(typeof setup.getRegexPatterns).toBe("function");
    expect(typeof setup.editRegexPattern).toBe("function");
    expect(typeof setup.confirmDeleteRegexPattern).toBe("function");
    expect(typeof setup.deleteRegexPattern).toBe("function");
    expect(typeof setup.importRegexPattern).toBe("function");
    expect(typeof setup.exportRegexPattern).toBe("function");
    expect(typeof setup.closeAddRegexPatternDialog).toBe("function");
  });
});

// -----------------------------------------------------------------------------
// ODrawer Migration tests
//
// The AddRegexPattern dialog was migrated to <ODrawer>. The
// rest of the spec exercises the setup() function in isolation, so a focused
// describe block here mounts the real component with a minimal stub surface
// to assert the new ODrawer contract (open binding, width,
// show-close=false, AddRegexPattern rendered inside).
// -----------------------------------------------------------------------------
describe("RegexPatternList.vue - ODrawer Migration", () => {
  // Lightweight stub mirroring the ODrawer prop surface — renders slots
  // unconditionally so the AddRegexPattern child can always be inspected,
  // and exposes `open`, `width`, and `showClose` so the migration contract
  // can be asserted directly via props.
  const ODrawerStub = {
    name: "ODrawer",
    inheritAttrs: false,
    props: {
      open: { type: Boolean, default: false },
      width: { type: [String, Number], default: undefined },
      showClose: { type: Boolean, default: true },
      size: { type: String, default: undefined },
      persistent: { type: Boolean, default: false },
      title: { type: String, default: "" },
      subTitle: { type: String, default: "" },
      primaryButtonLabel: { type: String, default: "" },
      secondaryButtonLabel: { type: String, default: "" },
      neutralButtonLabel: { type: String, default: "" },
      primaryButtonVariant: { type: String, default: "primary" },
      secondaryButtonVariant: { type: String, default: "outline" },
      neutralButtonVariant: { type: String, default: "ghost" },
      primaryButtonDisabled: { type: Boolean, default: false },
      secondaryButtonDisabled: { type: Boolean, default: false },
      neutralButtonDisabled: { type: Boolean, default: false },
      primaryButtonLoading: { type: Boolean, default: false },
      secondaryButtonLoading: { type: Boolean, default: false },
      neutralButtonLoading: { type: Boolean, default: false },
    },
    emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
    template: `
      <div
        data-test="o-drawer-stub"
        :data-open="String(open)"
        :data-width="width"
        :data-show-close="String(!!showClose)"
      >
        <slot name="header" />
        <slot />
        <slot name="footer" />
      </div>
    `,
  };

  // Stub AddRegexPattern so the tests don't pull in the full implementation
  // (heavy input/table/AI chat dependencies). The component now owns the
  // ODrawer internally, so the host passes v-model:open and the drawer
  // mechanics are encapsulated here.
  const AddRegexPatternStub = {
    name: "AddRegexPattern",
    inheritAttrs: false,
    props: {
      data: { type: Object, default: () => ({}) },
      isEdit: { type: Boolean, default: false },
      open: { type: Boolean, default: false },
    },
    emits: ["update:list", "close", "update:open"],
    template: `
      <div
        data-test="add-regex-pattern-stub"
        :data-is-edit="String(isEdit)"
        :data-open="String(open)"
      >AddRegexPattern</div>
    `,
  };

  const buildStore = () =>
    createStore({
      state: {
        theme: "light",
        selectedOrganization: { identifier: "default" },
        organizationData: {
          regexPatterns: [
            // Pre-seed with one entry so onMounted's `length == 0` branch
            // does NOT invoke getRegexPatterns and we keep the test focused
            // on the ODrawer contract.
            {
              id: "seed",
              name: "seed",
              pattern: ".*",
              created_at: "2022-01-01",
              updated_at: "2022-01-01",
              "#": "01",
            },
          ],
          regexPatternPrompt: "",
          regexPatternTestValue: "",
        },
      },
      actions: {
        setRegexPatterns: vi.fn(),
      },
    });

  const mountComponent = async () => {
    const store = buildStore();

    const wrapper = mount(RegexPatternList as any, {
      global: {
        provide: { store },
        plugins: [store],
        stubs: {
          ODrawer: ODrawerStub,
          AddRegexPattern: AddRegexPatternStub,
          ImportRegexPattern: true,
          ConfirmDialog: true,
          NoData: true,
          Pagination: true,
          OButton: true,
          Pencil: true,
          Trash2: true,
          Download: true,
          // Layout primitives are stubbed so the page renders without
          // needing a Layout context; without one the page could silently
          // fail to render its slot, which would hide the ODrawer that lives
          // inside.
          QTr: { template: "<tr><slot /></tr>" },
          QTd: { template: "<td><slot /></td>" },
          QTh: { template: "<th><slot /></th>" },
          OTable: { template: "<div><slot /></div>" },
          OIcon: { template: "<span />" },
          OInput: { template: "<input />", methods: { focus() {} } },
        },
      },
    });
    return { wrapper, store };
  };

  let w: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    // Provide a deterministic resolution for `regexPatternsService.list` even
    // though the seeded store should short-circuit the onMounted fetch — this
    // protects against any future refactor that always calls the service.
    (regexPatternsService.list as any).mockResolvedValue({
      data: { patterns: [] },
    });
    const mounted = await mountComponent();
    w = mounted.wrapper;
  });

  afterEach(() => {
    w?.unmount();
    vi.clearAllMocks();
  });

  it("gates the add and import buttons when the list read is refused", async () => {
    queryClient.clear();
    (regexPatternsService.list as any).mockRejectedValue({ response: { status: 403 } });
    const refused = (await mountComponent()).wrapper;
    await flushPromises();
    const gated = refused.findAllComponents({ name: "AccessGatedButton" });
    expect(gated.length).toBeGreaterThanOrEqual(2);
    gated.forEach((b) => expect(b.props("forbidden")).toBe(true));
    refused.unmount();
  });

  it("leaves the add and import buttons enabled when the list loads", async () => {
    await flushPromises();
    const gated = w.findAllComponents({ name: "AccessGatedButton" });
    expect(gated.length).toBeGreaterThanOrEqual(2);
    gated.forEach((b) => expect(b.props("forbidden")).not.toBe(true));
  });

  it("renders exactly one AddRegexPattern instance for the dialog", () => {
    const children = w.findAllComponents(AddRegexPatternStub);
    expect(children.length).toBe(1);
  });

  it("forwards showAddRegexPatternDialog.show to AddRegexPattern open prop (closed by default)", () => {
    const child = w.findComponent(AddRegexPatternStub);
    expect(child.props("open")).toBe(false);
    expect(child.attributes("data-open")).toBe("false");
  });

  it("opens AddRegexPattern when showAddRegexPatternDialog.show becomes true", async () => {
    w.vm.showAddRegexPatternDialog.show = true;
    await nextTick();
    const child = w.findComponent(AddRegexPatternStub);
    expect(child.props("open")).toBe(true);
    expect(child.attributes("data-open")).toBe("true");
  });

  it("forwards isEdit and data props from showAddRegexPatternDialog to AddRegexPattern", async () => {
    const row = { id: "99", name: "editing", pattern: "p" };
    w.vm.showAddRegexPatternDialog.show = true;
    w.vm.showAddRegexPatternDialog.isEdit = true;
    w.vm.showAddRegexPatternDialog.data = row;
    await nextTick();

    const child = w.findComponent(AddRegexPatternStub);
    expect(child.props("isEdit")).toBe(true);
    expect(child.props("data")).toEqual(row);
  });

  it("closes showAddRegexPatternDialog.show when AddRegexPattern emits close", async () => {
    w.vm.showAddRegexPatternDialog.show = true;
    await nextTick();
    expect(w.findComponent(AddRegexPatternStub).props("open")).toBe(true);

    const child = w.findComponent(AddRegexPatternStub);
    await child.vm.$emit("close");
    await flushPromises();

    expect(w.vm.showAddRegexPatternDialog.show).toBe(false);
    expect(w.findComponent(AddRegexPatternStub).props("open")).toBe(false);
  });

  it("closes showAddRegexPatternDialog.show when AddRegexPattern emits update:open=false", async () => {
    w.vm.showAddRegexPatternDialog.show = true;
    await nextTick();
    const child = w.findComponent(AddRegexPatternStub);
    expect(child.props("open")).toBe(true);

    await child.vm.$emit("update:open", false);
    await flushPromises();
    expect(w.vm.showAddRegexPatternDialog.show).toBe(false);
  });

  it("names the pattern picked at open time and uses a destructive OK button", async () => {
    w.vm.confirmDeleteRegexPattern({ id: "p1", name: "email-mask" });
    await nextTick();
    const dialog = w.findAllComponents({ name: "ConfirmDialog" })[0];
    expect(dialog.props("messageKeypath")).toBe("settings.regexPatternList.deleteMessage");
    expect(dialog.props("messageName")).toBe("email-mask");
    expect(dialog.props("okVariant")).toBe("destructive");
    expect(w.findAllComponents({ name: "ConfirmDialog" })[1].props("okVariant")).toBe(
      "destructive",
    );

    w.vm.confirmDeleteRegexPattern({ id: "p2", name: "ip-mask" });
    await nextTick();
    expect(w.findAllComponents({ name: "ConfirmDialog" })[0].props("messageName")).toBe("ip-mask");
  });

  it("restores saved list state and writes changes back", async () => {
    Object.assign(useListViewState("regex-patterns", {}), {
      filterQuery: "abc",
      pageSize: 50,
      currentPage: 2,
      sortBy: "name",
      sortOrder: "desc",
    });
    const { wrapper } = await mountComponent();
    const vm: any = wrapper.vm;
    expect([vm.filterQuery, vm.pageSize, vm.currentPage, vm.sortBy, vm.sortOrder]).toEqual([
      "abc",
      50,
      2,
      "name",
      "desc",
    ]);
    vm.pageSize = 100;
    await vm.$nextTick();
    expect(useListViewState("regex-patterns", {}).pageSize).toBe(100);
    wrapper.unmount();
  });
});
