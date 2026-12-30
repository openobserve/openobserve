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

// @vitest-environment jsdom
//
// Render tests for SyntheticMonitoring.vue — the main synthetics list page.

import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { defineComponent, h, nextTick } from "vue";
import store from "@/test/unit/helpers/store";
import { resetListViewState, useListViewState } from "@/composables/useListViewState";

const $t = (key: string) => key;

// ── Mock functions hoisted so vi.mock factories can reference them ────────
const {
  mockServiceList,
  mockServiceEnable,
  mockServiceDelete,
  mockServiceBulkDelete,
  mockServiceRun,
  mockServiceGet,
  mockServiceCreate,
  mockServiceGetLocations,
  mockServiceGetAgentSetup,
  mockStatusPagesList,
  mockListDomains,
  mockStatusPagesDelete,
  mockRouterPush,
  mockRouterReplace,
  mockRoute,
} = vi.hoisted(() => ({
  mockServiceList: vi.fn().mockResolvedValue({ data: { monitors: [] } }),
  mockServiceEnable: vi.fn().mockResolvedValue({}),
  mockServiceDelete: vi.fn().mockResolvedValue({}),
  mockServiceBulkDelete: vi.fn().mockResolvedValue({}),
  mockServiceRun: vi.fn().mockResolvedValue({}),
  mockServiceGet: vi.fn().mockResolvedValue({ data: {} }),
  mockServiceCreate: vi.fn().mockResolvedValue({ data: { id: "new-1" } }),
  mockServiceGetLocations: vi.fn().mockResolvedValue({ data: { locations: [] } }),
  mockServiceGetAgentSetup: vi
    .fn()
    .mockResolvedValue({ data: { install: "curl ...", token: "abc123" } }),
  // router.push returns a Promise in vue-router; callers here chain .catch() on it.
  mockRouterPush: vi.fn().mockResolvedValue(undefined),
  mockRouterReplace: vi.fn().mockResolvedValue(undefined),
  mockStatusPagesList: vi.fn().mockResolvedValue({ data: { pages: [] } }),
  mockListDomains: vi.fn().mockResolvedValue({ data: [] }),
  mockStatusPagesDelete: vi.fn().mockResolvedValue({}),
  // `query` is swapped for a reactive proxy by the vue-router mock, so a test can drive `?section=` the way Back/Forward would.
  mockRoute: { query: {} as Record<string, string> },
}));

// ── Module mocks ─────────────────────────────────────────────────────────
vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({ t: $t })),
}));

vi.mock("vue-router", async () => {
  const { reactive } = await import("vue");
  mockRoute.query = reactive(mockRoute.query);
  return {
    useRoute: () => ({
      params: {},
      query: mockRoute.query,
    }),
    useRouter: () => ({
      push: mockRouterPush,
      replace: mockRouterReplace,
      currentRoute: { value: { query: mockRoute.query } },
    }),
  };
});

vi.mock("@/services/synthetics", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      listByFolderId: mockServiceList,
      list: mockServiceList,
      get: mockServiceGet,
      create: mockServiceCreate,
      enable: mockServiceEnable,
      delete: mockServiceDelete,
      bulkDelete: mockServiceBulkDelete,
      run: mockServiceRun,
      getLocations: mockServiceGetLocations,
      getAgentSetup: mockServiceGetAgentSetup,
    },
  });
});

vi.mock("@/services/status_pages", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: mockStatusPagesList,
      delete: mockStatusPagesDelete,
      listDomains: mockListDomains,
    },
  });
});

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
import analytics from "@/services/product_analytics";

const { confirmMock } = vi.hoisted(() => ({ confirmMock: vi.fn() }));
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: confirmMock }),
}));

vi.mock("@/utils/commons", () => ({
  getFoldersListByType: vi.fn().mockResolvedValue([{ folderId: "default", name: "Default" }]),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: vi.fn(() => vi.fn()),
}));

vi.mock("@/utils/synthetics/buildPayload", () => ({
  mapResponseToBrowserCheck: vi.fn((data: any) => data),
  buildCreateBrowserTestPayload: vi.fn((data: any) => ({ ...data, type: "browser" })),
  mapResponseToProtocolCheck: vi.fn((data: any) => ({ ...data, checkType: data.type })),
  buildCreateProtocolCheckPayload: vi.fn((data: any) => ({ ...data, type: data.checkType })),
}));

import SyntheticMonitoring from "./SyntheticMonitoring.vue";
import StatusPagesList from "@/views/synthetics/status-pages/StatusPagesList.vue";
import { getFoldersListByType } from "@/utils/commons";
import {
  readEditorDraft,
  writeEditorDraft,
  type EditorDraftKind,
  type EditorDraftScope,
} from "@/utils/drafts/editorDraftStore";
import { toast } from "@/lib/feedback/Toast/useToast";
import config from "@/aws-exports";
import {
  buildCreateBrowserTestPayload,
  buildCreateProtocolCheckPayload,
} from "@/utils/synthetics/buildPayload";

// ── Test helpers ─────────────────────────────────────────────────────────

/** Standard set of stubs for child components used across all mounts. */
const baseStubs = {
  FolderList: {
    template: '<div data-test="synthetic-monitoring-folder-list" />',
  },
  MonitorTable: {
    template:
      '<div data-test="synthetic-monitoring-monitors-table"><slot name="toolbar" /><slot name="toolbar-trailing" /></div>',
    props: [
      "mode",
      "data",
      "loading",
      "selectedIds",
      "showFolderColumn",
      "toggleLoadingMap",
      "triggerLoadingMap",
      "bulkActionLoading",
      "emptyMessage",
      "hasFilters",
      "pageSize",
      "currentPage",
      "sortBy",
      "sortOrder",
      "draftSavedAt",
      "forbidden",
      "error",
    ],
    emits: ["update:currentPage", "update:pageSize", "update:sortBy", "update:sortOrder", "retry"],
  },
  CheckTypePicker: {
    template: '<div data-test="check-type-picker-stub"><slot /></div>',
    props: ["variant", "layout", "disabledTypes", "comingSoonTypes"],
    emits: ["select"],
  },
  MoveAcrossFolders: {
    template: '<div data-test="synthetic-monitoring-move-dialog" />',
    props: ["type", "moduleId", "activeFolderId", "open"],
  },
  SelectFolderDropDown: {
    name: "SelectFolderDropDown",
    template: "<div />",
    props: ["type", "activeFolderId", "disableDropdown"],
    emits: ["folder-selected"],
  },
  ODropdown: {
    template:
      '<div><div data-test="odropdown-trigger"><slot name="trigger" /></div><div v-if="true"><slot /></div></div>',
    props: ["align"],
  },
  ODropdownItem: {
    template: '<div data-test="odropdown-item"><slot /></div>',
    props: ["iconLeft", "dataTest"],
  },
  OIcon: {
    template: "<span />",
    props: ["name", "size", "class"],
  },
  ODialog: {
    template: '<div v-if="open"><slot /></div>',
    props: [
      "open",
      "size",
      "title",
      "subTitle",
      "primaryButtonLabel",
      "secondaryButtonLabel",
      "primaryButtonDisabled",
      "primaryButtonVariant",
    ],
    emits: ["click:primary", "click:secondary", "update:open"],
  },
  OButton: {
    template:
      '<button :data-test="$attrs[\'data-test\']"><slot name="icon-left" /><slot name="icon-right" /><slot /></button>',
    props: ["variant", "size", "class", "loading", "title", "iconLeft"],
    inheritAttrs: true,
  },
  OSelect: {
    template: "<select :data-test=\"$attrs['data-test']\" />",
    props: ["modelValue", "options", "size"],
  },
  OInput: {
    template:
      '<input :data-test="$attrs[\'data-test\']" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
    props: ["modelValue", "placeholder", "label", "error", "errorMessage"],
    emits: ["update:modelValue"],
  },
  OToggleGroup: {
    template: "<div><slot /></div>",
    props: ["modelValue"],
  },
  OToggleGroupItem: {
    template: "<button :data-test=\"$attrs['data-test']\"><slot /></button>",
    props: ["value", "size", "iconLeft"],
    inheritAttrs: true,
  },
  // ── Stubs for tabs-below header tabs (Reka-UI backed, must be stubbed) ──
  OTabs: {
    template: '<div data-test="synthetic-monitoring-header-tabs"><slot /></div>',
    props: ["modelValue", "align", "dense", "bordered", "orientation", "reorderable"],
    emits: ["change", "update:modelValue", "reorder"],
  },
  OTab: {
    template: '<div data-test="synthetic-monitoring-header-tab"><slot /></div>',
    props: ["value", "name", "label", "icon", "disable", "tooltip"],
  },
  OText: {
    template: "<span><slot /></span>",
    props: ["variant"],
  },
  // ── Stubs for Private Locations functionality ────────────────────────
  PrivateLocations: {
    template: '<div data-test="synthetic-monitoring-private-locations-stub" />',
    props: ["locations", "loading"],
    emits: ["refresh", "copy-setup", "delete"],
  },
  AgentSetupDrawer: {
    template: '<div data-test="synthetic-monitoring-agent-setup-drawer-stub" />',
    props: ["open", "install", "locationName", "locationId", "token", "org", "o2Url", "scriptUrl"],
    emits: ["update:open"],
  },
};

function mountPage(stubs: Record<string, unknown> = baseStubs) {
  return mount(SyntheticMonitoring, {
    global: {
      plugins: [store],
      stubs,
    },
  });
}

/** The page with its real folder sidebar, which selects and announces the folder itself. */
const withFolderList = { ...baseStubs, FolderList: false };

/** Renders the page as an OSS build sees it: no private locations. */
function mountPageWithoutPrivateLocations() {
  store.state.zoConfig.synthetics_private_locations_enabled = false;
  return mountPage();
}

describe("SyntheticMonitoring", () => {
  let wrapper: VueWrapper;

  beforeEach(() => {
    vi.clearAllMocks();
    confirmMock.mockResolvedValue(true);
    resetListViewState();
    mockServiceList.mockResolvedValue({ data: { monitors: [] } });
    vi.mocked(getFoldersListByType).mockResolvedValue([{ folderId: "default", name: "Default" }]);
    // Both are process-global and mutated by individual tests, so they are
    // restored here rather than left for the next test to inherit.
    for (const k of Object.keys(mockRoute.query)) delete mockRoute.query[k];
    store.state.zoConfig.synthetics_private_locations_enabled = true;
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  describe("initial render", () => {
    it("should render the page shell with the new check button", () => {
      wrapper = mountPage();
      expect(wrapper.exists()).toBe(true);
      expect(wrapper.find('[data-test="synthetic-monitoring-new-check-btn"]').exists()).toBe(true);
    });

    it("should render the sidebar folder list", () => {
      wrapper = mountPage();
      expect(wrapper.find('[data-test="synthetic-monitoring-folder-list"]').exists()).toBe(true);
    });

    it("should render the MonitorTable", () => {
      wrapper = mountPage();
      expect(wrapper.find('[data-test="synthetic-monitoring-monitors-table"]').exists()).toBe(true);
    });
  });

  describe("list view state", () => {
    const seed = () =>
      useListViewState("synthetics", {
        folder: "",
        activeTab: "all",
        statusFilter: [] as string[] | string,
        typeFilter: "all",
        locationFilter: "all",
        search: "",
        currentPage: 1,
        pageSize: 20,
        sortBy: "",
        sortOrder: "asc" as "asc" | "desc",
      });

    it("restores search, page, page size and sort from the saved view", () => {
      Object.assign(seed(), {
        search: "checkout",
        currentPage: 3,
        pageSize: 50,
        sortBy: "name",
        sortOrder: "desc",
      });
      wrapper = mountPage();
      const mt = wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
      expect(
        (
          wrapper.find('[data-test="synthetic-monitoring-search-input"]')
            .element as HTMLInputElement
        ).value,
      ).toBe("checkout");
      expect(mt.props("currentPage")).toBe(3);
      expect(mt.props("pageSize")).toBe(50);
      expect(mt.props("sortBy")).toBe("name");
      expect(mt.props("sortOrder")).toBe("desc");
    });

    it("restores a legacy single status and saves picked statuses as a list", async () => {
      Object.assign(seed(), { statusFilter: "failed" });
      wrapper = mountPage();
      const vm = wrapper.vm as any;
      expect(vm.statusFilters).toEqual(["failed"]);
      vm.statusFilters = ["failed", "warning"];
      await nextTick();
      expect(seed().statusFilter).toEqual(["failed", "warning"]);
    });

    it("restores the type tab and drops the stored page when the folder differs", async () => {
      Object.assign(seed(), {
        activeTab: "browser",
        typeFilter: "BROWSER",
        currentPage: 4,
        folder: "other",
      });
      mockRoute.query.folder = "default";
      wrapper = mountPage();
      await flushPromises();
      const mt = wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
      expect(mt.props("mode")).toBe("browser");
      expect(mt.props("currentPage")).toBe(1);
    });

    it("saves search and table changes back to the view state", async () => {
      wrapper = mountPage();
      await wrapper.find('[data-test="synthetic-monitoring-search-input"]').setValue("api");
      const mt = wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
      mt.vm.$emit("update:currentPage", 2);
      mt.vm.$emit("update:sortBy", "status");
      mt.vm.$emit("update:sortOrder", "desc");
      mt.vm.$emit("update:pageSize", 25);
      await nextTick();
      const saved = seed();
      expect(saved.search).toBe("api");
      expect(saved.currentPage).toBe(2);
      expect(saved.sortBy).toBe("status");
      expect(saved.sortOrder).toBe("desc");
      expect(saved.pageSize).toBe(25);
    });
  });

  describe("service calls on mount", () => {
    it("should call listByFolderId when initialised", async () => {
      wrapper = mountPage();
      await flushPromises();
      expect(mockServiceList).toHaveBeenCalled();
    });

    it("loads the checks once the org hydrates, and refresh retries a failed folder load", async () => {
      const org = store.state.selectedOrganization;
      let down = false;
      vi.mocked(getFoldersListByType).mockImplementation(async (s: any) => {
        if (down || !s.state.selectedOrganization.identifier) throw new Error("unavailable");
        return [{ folderId: "team", name: "Team" }];
      });
      store.state.selectedOrganization = { ...org, identifier: "" };
      wrapper = mountPage(withFolderList);
      await flushPromises();
      store.state.selectedOrganization = org;
      await flushPromises();
      expect(mockServiceList).toHaveBeenCalledWith("default", "team");

      wrapper.unmount();
      mockServiceList.mockClear();
      down = true;
      wrapper = mountPage(withFolderList);
      await flushPromises();
      expect(mockServiceList).not.toHaveBeenCalled();
      down = false;
      wrapper.findComponent('[data-test="synthetic-monitoring-refresh-btn"]').vm.$emit("click");
      await flushPromises();
      expect(mockServiceList).toHaveBeenCalledWith("default", "team");
    });

    it("shows the denial once a deleted folder leaves none listable", async () => {
      const byType = store.state.organizationData.foldersByType;
      byType.synthetics = [{ folderId: "team", name: "Team" }];
      wrapper = mountPage(withFolderList);
      await flushPromises();
      const table = () =>
        wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
      expect(table().props("forbidden")).toBe(false);

      byType.synthetics = [];
      await flushPromises();
      expect(table().props("forbidden")).toBe(true);
      delete byType.synthetics;
    });

    it.each([
      { status: 403, forbidden: true, error: null },
      { status: 500, forbidden: false, error: "synthetics.checkDetails.foldersUnavailable" },
    ])(
      "shows a $status folder-list failure until a remounted folder list loads, and Retry reloads it",
      async ({ status, forbidden, error }) => {
        vi.mocked(getFoldersListByType).mockRejectedValue({ response: { status, data: {} } });
        wrapper = mountPage(withFolderList);
        await flushPromises();
        const mt = wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
        expect(mt.props("forbidden")).toBe(forbidden);
        expect(mt.props("error") ?? null).toBe(error);
        expect(mt.props("loading")).toBe(false);
        expect(mockServiceList).not.toHaveBeenCalled();
        const calls = vi.mocked(getFoldersListByType).mock.calls.length;
        mt.vm.$emit("retry");
        await flushPromises();
        expect(getFoldersListByType).toHaveBeenCalledTimes(calls + 1);

        vi.mocked(getFoldersListByType).mockResolvedValue([
          { folderId: "default", name: "Default" },
        ]);
        (wrapper.vm as any).activeSection = "private";
        await flushPromises();
        (wrapper.vm as any).activeSection = "checks";
        await flushPromises();
        const back = wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
        expect(back.props("forbidden")).toBe(false);
        expect(back.props("error") ?? null).toBeNull();
        expect(back.props("loading")).toBe(false);
        expect(back.props("data")).toEqual([]);
      },
    );
  });

  describe("MonitorTable has-filters prop", () => {
    it("passes false when no filters are active", () => {
      wrapper = mountPage();
      const mt = wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
      expect(mt.props("hasFilters")).toBe(false);
    });

    it("passes true when search has a value", async () => {
      wrapper = mountPage();
      const input = wrapper.find('[data-test="synthetic-monitoring-search-input"]');
      await input.setValue("test");
      const mt = wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
      expect(mt.props("hasFilters")).toBe(true);
    });

    it("passes false after search value is cleared", async () => {
      wrapper = mountPage();
      const input = wrapper.find('[data-test="synthetic-monitoring-search-input"]');
      await input.setValue("test");
      await input.setValue("");
      const mt = wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
      expect(mt.props("hasFilters")).toBe(false);
    });
  });

  describe("empty-action handler via MonitorTable", () => {
    it("routes to create page when actionId is 'create'", () => {
      wrapper = mountPage();
      const mt = wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
      mt.vm.$emit("empty-action", "create");
      expect(mockRouterPush).toHaveBeenCalled();
    });

    it("does not route when actionId is 'clear-filters'", () => {
      wrapper = mountPage();
      const mt = wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
      mockRouterPush.mockClear();
      mt.vm.$emit("empty-action", "clear-filters");
      expect(mockRouterPush).not.toHaveBeenCalled();
    });

    it("clears search input on 'clear-filters'", async () => {
      wrapper = mountPage();
      const input = wrapper.find('[data-test="synthetic-monitoring-search-input"]');
      await input.setValue("test");

      const mt = wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
      mt.vm.$emit("empty-action", "clear-filters");
      await nextTick();

      expect((input.element as HTMLInputElement).value).toBe("");
    });

    it("resets hasFilters to false on 'clear-filters'", async () => {
      wrapper = mountPage();
      const input = wrapper.find('[data-test="synthetic-monitoring-search-input"]');
      await input.setValue("test");

      const mt = wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
      mt.vm.$emit("empty-action", "clear-filters");
      await nextTick();

      expect(mt.props("hasFilters")).toBe(false);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Header tabs (tabs-below pattern: OTabs in the OPageLayout #header-tabs slot)
  // ═══════════════════════════════════════════════════════════════════════
  describe("header tabs", () => {
    it("renders every tab (Checks, Private Locations, Status Pages, Variables) in the header", () => {
      wrapper = mountPage();
      const tabsWrapper = wrapper.find('[data-test="synthetic-monitoring-header-tabs"]');
      expect(tabsWrapper.exists()).toBe(true);

      const tabElements = wrapper.findAll('[data-test="synthetic-monitoring-header-tab"]');
      expect(tabElements).toHaveLength(4);
    });

    it("sits the section tabs in a lock-exempt container, so they stay live on a license-locked page", () => {
      wrapper = mountPage();
      const tabsWrapper = wrapper.find('[data-test="synthetic-monitoring-header-tabs"]');
      expect(tabsWrapper.element.closest("[data-feature-lock-exempt]")).not.toBeNull();
      const newCheck = wrapper.find('[data-test="synthetic-monitoring-new-check-btn"]');
      expect(newCheck.exists()).toBe(true);
      expect(newCheck.element.closest("[data-feature-lock-exempt]")).toBeNull();
    });

    it("hides the Private Locations tab when private locations are unavailable", () => {
      // Private locations are served by agents deployed inside the customer's
      // network, which is the one enterprise part of synthetics. An OSS build
      // must not offer a tab whose contents it cannot serve. Status Pages ships
      // with synthetics unconditionally, so it still renders alongside Checks.
      wrapper = mountPageWithoutPrivateLocations();
      const tabElements = wrapper.findAll('[data-test="synthetic-monitoring-header-tab"]');
      // Checks, Status Pages and Variables remain: none is feature-flagged.
      expect(tabElements).toHaveLength(3);
    });

    it("falls back to Checks when ?section=private but private locations are unavailable", () => {
      // Otherwise a deep link from an enterprise deployment lands on a tab that
      // is not rendered, and the page looks empty rather than unavailable.
      mockRoute.query.section = "private";
      wrapper = mountPageWithoutPrivateLocations();
      expect((wrapper.vm as any).activeSection).toBe("checks");
    });

    it("defaults activeSection to 'checks'", () => {
      wrapper = mountPage();
      expect((wrapper.vm as any).activeSection).toBe("checks");
    });

    it("allows switching activeSection to 'private'", async () => {
      wrapper = mountPage();
      (wrapper.vm as any).activeSection = "private";
      await nextTick();
      expect((wrapper.vm as any).activeSection).toBe("private");
    });

    it("can switch activeSection back from 'private' to 'checks'", async () => {
      wrapper = mountPage();
      (wrapper.vm as any).activeSection = "private";
      await nextTick();
      (wrapper.vm as any).activeSection = "checks";
      await nextTick();
      expect((wrapper.vm as any).activeSection).toBe("checks");
    });
  });

  describe("section query round-trip", () => {
    const lastReplacedQuery = () =>
      mockRouterReplace.mock.calls.at(-1)?.[0]?.query as Record<string, string> | undefined;

    it("lands on the Environments & Variables tab when mounted with ?section=variables", () => {
      mockRoute.query.section = "variables";
      wrapper = mountPage();
      expect((wrapper.vm as any).activeSection).toBe("variables");
      expect(wrapper.find('[data-test="synthetic-monitoring-add-variable-btn"]').exists()).toBe(
        true,
      );
    });

    it("writes the new section to the URL with router.replace when the tab changes", async () => {
      wrapper = mountPage();
      (wrapper.vm as any).activeSection = "status-pages";
      await nextTick();
      expect(lastReplacedQuery()).toMatchObject({ section: "status-pages" });
    });

    it("keeps the other query keys (folder) when writing the section", async () => {
      mockRoute.query.folder = "f-ops";
      wrapper = mountPage();
      (wrapper.vm as any).activeSection = "variables";
      await nextTick();
      expect(lastReplacedQuery()).toEqual({ folder: "f-ops", section: "variables" });
    });

    it("uses replace rather than push so a tab click adds no history entry", async () => {
      wrapper = mountPage();
      (wrapper.vm as any).activeSection = "status-pages";
      await nextTick();
      const pushedWithSection = mockRouterPush.mock.calls.some(
        (call) => call[0]?.query?.section !== undefined,
      );
      expect(pushedWithSection).toBe(false);
      expect(mockRouterReplace).toHaveBeenCalled();
    });

    it("does not leave a stale section in the URL after returning to Checks", async () => {
      mockRoute.query.section = "status-pages";
      wrapper = mountPage();
      (wrapper.vm as any).activeSection = "checks";
      await nextTick();
      // Either `section=checks` or no key is acceptable; a leftover `status-pages` is not.
      const query = lastReplacedQuery();
      expect(query).toBeDefined();
      expect(query!.section ?? "checks").toBe("checks");
    });

    it("switches the tab when route.query.section changes externally", async () => {
      wrapper = mountPage();
      mockRoute.query.section = "status-pages";
      await nextTick();
      expect((wrapper.vm as any).activeSection).toBe("status-pages");
      expect(wrapper.find('[data-test="status-pages-new-btn"]').exists()).toBe(true);
    });

    it("returns to Checks when the section key disappears from the URL", async () => {
      mockRoute.query.section = "variables";
      wrapper = mountPage();
      expect((wrapper.vm as any).activeSection).toBe("variables");
      delete mockRoute.query.section;
      await nextTick();
      expect((wrapper.vm as any).activeSection).toBe("checks");
    });

    it("falls back to Checks when the URL changes to a section this build does not render", async () => {
      mockRoute.query.section = "status-pages";
      wrapper = mountPageWithoutPrivateLocations();
      mockRoute.query.section = "private";
      await nextTick();
      expect((wrapper.vm as any).activeSection).toBe("checks");
      expect(wrapper.find('[data-test="synthetic-monitoring-new-check-btn"]').exists()).toBe(true);
    });

    it("falls back to Checks when the URL changes to an unknown section", async () => {
      mockRoute.query.section = "variables";
      wrapper = mountPage();
      mockRoute.query.section = "nope";
      await nextTick();
      expect((wrapper.vm as any).activeSection).toBe("checks");
    });

    it("lazy-loads private locations when mounted with ?section=private", async () => {
      wrapper = mountPage();
      await flushPromises();
      const plainMountCalls = mockServiceGetLocations.mock.calls.length;
      wrapper.unmount();
      mockServiceGetLocations.mockClear();

      mockRoute.query.section = "private";
      wrapper = mountPage();
      await flushPromises();
      expect((wrapper.vm as any).activeSection).toBe("private");
      expect(mockServiceGetLocations.mock.calls.length).toBe(plainMountCalls + 1);
    });

    it("opens the status page editor with the active folder, on edit and after create", async () => {
      vi.mocked(getFoldersListByType).mockResolvedValue([
        { folderId: "default", name: "Default" },
        { folderId: "f-ops", name: "Ops" },
      ]);
      Object.assign(mockRoute.query, { section: "status-pages", folder: "f-ops" });
      wrapper = mountPage();
      await flushPromises();
      const vm = wrapper.vm as any;
      for (const open of [vm.openStatusPageEdit, vm.onStatusPageCreated]) {
        mockRouterPush.mockClear();
        await open({ id: "page-1", name: "Acme" });
        expect(mockRouterPush).toHaveBeenCalledExactlyOnceWith({
          name: "synthetics-status-page-edit",
          params: { id: "page-1" },
          query: expect.objectContaining({ folder: "f-ops" }),
        });
      }
    });

    it("opens the status page editor with the URL's folder while folders still load", async () => {
      vi.mocked(getFoldersListByType).mockReturnValue(new Promise(() => {}));
      Object.assign(mockRoute.query, { section: "status-pages", folder: "f-ops" });
      wrapper = mountPage();
      await flushPromises();
      (wrapper.vm as any).openStatusPageEdit({ id: "page-1", name: "Acme" });
      expect(mockRouterPush.mock.calls.at(-1)?.[0].query).toMatchObject({ folder: "f-ops" });
    });

    it("lazy-loads status pages when mounted with ?section=status-pages", async () => {
      mockRoute.query.section = "status-pages";
      wrapper = mountPage();
      await flushPromises();
      expect((wrapper.vm as any).activeSection).toBe("status-pages");
      expect(mockStatusPagesList).toHaveBeenCalledTimes(1);
    });

    it("flags the status pages list as license-denied on a 40001 403", async () => {
      mockStatusPagesList.mockRejectedValueOnce({
        response: { status: 403, data: { code: 40001, error_detail: "synthetics" } },
      });
      mockRoute.query.section = "status-pages";
      wrapper = mountPage();
      await flushPromises();
      expect((wrapper.vm as any).statusPagesForbidden).toEqual(["synthetics"]);
    });

    it("flags the private locations list as license-denied on a 40001 403", async () => {
      mockRoute.query.section = "private";
      mockServiceGetLocations.mockRejectedValueOnce({
        response: { status: 403, data: { code: 40001, error_detail: "synthetics" } },
      });
      wrapper = mountPage();
      await flushPromises();
      expect((wrapper.vm as any).locationsForbidden).toEqual(["synthetics"]);
    });

    it("lazy-loads private locations when the tab is reached through the URL", async () => {
      wrapper = mountPage();
      await flushPromises();
      const callsBefore = mockServiceGetLocations.mock.calls.length;
      mockRoute.query.section = "private";
      await flushPromises();
      expect((wrapper.vm as any).activeSection).toBe("private");
      expect(mockServiceGetLocations.mock.calls.length).toBe(callsBefore + 1);
    });
  });

  describe("domains deep link", () => {
    const PAGES = [
      { id: "page-1", name: "Acme Status" },
      { id: "page-2", name: "Other Status" },
    ];
    const stubMounts = { count: 0 };
    const withDialogStub = {
      ...baseStubs,
      DomainsDialog: {
        template:
          '<div data-test="domains-dialog-stub" :data-page="pageId" :data-name="pageName" :data-seeded="initialDomains?.length" />',
        props: ["open", "orgIdentifier", "pageId", "pageName", "initialDomains"],
        created() {
          stubMounts.count += 1;
        },
      },
    };
    const dialog = () => wrapper.find('[data-test="domains-dialog-stub"]');
    const replacedQueries = () =>
      mockRouterReplace.mock.calls.map((c) => c[0]?.query as Record<string, string>);
    // The writes that only drop ?domains; the folder pick is written separately.
    const removals = () => replacedQueries().filter((q) => !("folder" in q));
    const savedBuild = { isCloud: config.isCloud, isEnterprise: config.isEnterprise };

    async function mountWithLink(query: Record<string, string>) {
      Object.assign(mockRoute.query, query);
      wrapper = mountPage(withDialogStub);
      await flushPromises();
    }

    beforeEach(() => {
      mockStatusPagesList.mockResolvedValue({ data: { pages: PAGES } });
      mockListDomains.mockResolvedValue({ data: [] });
      stubMounts.count = 0;
      config.isEnterprise = "true";
    });

    afterEach(() => {
      Object.assign(config, savedBuild);
      mockRouterPush.mockResolvedValue(undefined);
      mockRouterReplace.mockResolvedValue(undefined);
    });

    // A router with a history stack, so Back can be taken: push adds an entry, replace swaps the top.
    // `gate` holds every navigation uncommitted until it resolves, as a slow route guard would.
    function simulateHistory(gate: Promise<void> = Promise.resolve()) {
      const stack: Record<string, string>[] = [{ ...mockRoute.query }];
      const show = (query: Record<string, string>) => {
        for (const key of Object.keys(mockRoute.query)) delete mockRoute.query[key];
        Object.assign(mockRoute.query, query);
      };
      mockRouterPush.mockImplementation(async ({ query }) => {
        await gate;
        stack.push({ ...query });
        show(query);
      });
      mockRouterReplace.mockImplementation(async ({ query }) => {
        await gate;
        stack[stack.length - 1] = { ...query };
        show(query);
      });
      return stack;
    }

    it("opens the dialog for the page once the list has loaded, then drops only domains", async () => {
      await mountWithLink({
        org_identifier: "default",
        section: "status-pages",
        folder: "f-ops",
        domains: "page-2",
      });

      expect(dialog().attributes("data-page")).toBe("page-2");
      expect(dialog().attributes("data-name")).toBe("Other Status");
      expect(replacedQueries()).toEqual([
        { org_identifier: "default", section: "status-pages", folder: "f-ops" },
      ]);
      expect(mockListDomains).toHaveBeenCalledWith(expect.anything(), "page-2", {
        silentForbidden: true,
      });
      expect(dialog().attributes("data-seeded")).toBe("0");
    });

    it("waits for the list: nothing opens while it is still loading", async () => {
      const list = Promise.withResolvers<{ data: { pages: typeof PAGES } }>();
      mockStatusPagesList.mockReturnValue(list.promise);
      await mountWithLink({ section: "status-pages", domains: "page-1" });
      expect(dialog().exists()).toBe(false);
      expect(replacedQueries().every((q) => q.domains === "page-1")).toBe(true);

      list.resolve({ data: { pages: PAGES } });
      await flushPromises();

      expect(dialog().attributes("data-page")).toBe("page-1");
    });

    it("opens it once, not again when the list refreshes", async () => {
      await mountWithLink({ section: "status-pages", domains: "page-1" });
      await (wrapper.vm as any).loadStatusPages();
      await flushPromises();

      expect(wrapper.findAll('[data-test="domains-dialog-stub"]')).toHaveLength(1);
      expect(removals()).toHaveLength(1);
    });

    it("opens nothing for an unknown page id, shows no error, and still drops domains", async () => {
      await mountWithLink({ section: "status-pages", domains: "no-such-page" });

      expect(dialog().exists()).toBe(false);
      expect(vi.mocked(toast)).not.toHaveBeenCalled();
      expect(removals()).toEqual([{ section: "status-pages" }]);
    });

    it("opens nothing when the user has no access to the list, and adds no error of its own", async () => {
      mockStatusPagesList.mockRejectedValue({
        response: { status: 403, data: { code: 40001, error_detail: "synthetics" } },
      });
      vi.spyOn(console, "error").mockImplementation(() => {});
      await mountWithLink({ section: "status-pages", domains: "page-1" });

      expect(dialog().exists()).toBe(false);
      expect(vi.mocked(toast)).not.toHaveBeenCalled();
      expect((wrapper.vm as any).statusPagesForbidden).toEqual(["synthetics"]);
      expect(removals()).toEqual([{ section: "status-pages" }]);
    });

    it("opens nothing in a build that is neither Cloud nor Enterprise", async () => {
      config.isEnterprise = "false";
      config.isCloud = "false";
      await mountWithLink({ section: "status-pages", domains: "page-1" });

      expect(dialog().exists()).toBe(false);
    });

    it("ignores domains on another tab: no list request, no dialog, key left alone", async () => {
      await mountWithLink({ section: "variables", domains: "page-1" });

      expect(dialog().exists()).toBe(false);
      expect(mockStatusPagesList).not.toHaveBeenCalled();
      expect(replacedQueries().every((q) => q.domains === "page-1")).toBe(true);
    });

    it("does nothing without a domains key", async () => {
      await mountWithLink({ section: "status-pages" });

      expect(dialog().exists()).toBe(false);
      expect(mockRouterReplace).not.toHaveBeenCalled();
    });

    it("opens nothing when the user may list the page but not read its domains, with no toast", async () => {
      mockListDomains.mockRejectedValue({ response: { status: 403 } });
      vi.spyOn(console, "error").mockImplementation(() => {});
      await mountWithLink({ section: "status-pages", domains: "page-1" });

      expect(mockListDomains).toHaveBeenCalledTimes(1);
      expect(dialog().exists()).toBe(false);
      expect(vi.mocked(toast)).not.toHaveBeenCalled();
      expect(removals()).toEqual([{ section: "status-pages" }]);
    });

    // The mailed link has no folder, so the page picks one. Whichever write lands first, no
    // history entry may still hold ?domains, or Back would open the dialog again.
    it.each(["the folder is picked first", "the list loads first"])(
      "leaves no entry holding the link when %s",
      async (order) => {
        const gate = Promise.withResolvers<void>();
        const folders = [{ folderId: "default", name: "Default" }];
        if (order === "the folder is picked first") {
          mockStatusPagesList.mockImplementation(async () => {
            await gate.promise;
            return { data: { pages: PAGES } };
          });
        } else {
          vi.mocked(getFoldersListByType).mockImplementation(async () => {
            await gate.promise;
            return folders;
          });
        }
        Object.assign(mockRoute.query, {
          org_identifier: "default",
          section: "status-pages",
          domains: "page-1",
        });
        const stack = simulateHistory();
        wrapper = mountPage(withDialogStub);
        await flushPromises();
        gate.resolve();
        await flushPromises();

        expect(dialog().attributes("data-page")).toBe("page-1");
        expect(stack.some((entry) => "domains" in entry)).toBe(false);
        expect(stack.at(-1)).toEqual({
          org_identifier: "default",
          section: "status-pages",
          folder: "default",
        });
        expect(mockRoute.query.domains).toBeUndefined();
      },
    );

    it("still pushes the folder for an ordinary visit with no link", async () => {
      Object.assign(mockRoute.query, { org_identifier: "default", section: "status-pages" });
      const stack = simulateHistory();
      wrapper = mountPage(withDialogStub);
      await flushPromises();

      expect(stack).toHaveLength(2);
      expect(stack[1]).toMatchObject({ folder: "default" });
    });

    it("shows only the new page's domains when a second link arrives with a dialog open", async () => {
      mockListDomains.mockImplementation(async (_org: string, id: string) => ({
        data: [{ id: `row-of-${id}` }],
      }));
      await mountWithLink({ section: "status-pages", domains: "page-1" });
      expect(dialog().attributes("data-page")).toBe("page-1");
      expect(stubMounts.count).toBe(1);

      mockRoute.query.domains = "page-2";
      await flushPromises();

      expect(wrapper.findAll('[data-test="domains-dialog-stub"]')).toHaveLength(1);
      expect(dialog().attributes("data-page")).toBe("page-2");
      expect(dialog().attributes("data-name")).toBe("Other Status");
      expect(stubMounts.count).toBe(2);
    });

    it("applies a second link to the page already open, with its fresher rows", async () => {
      mockListDomains
        .mockResolvedValueOnce({ data: [{ id: "a" }] })
        .mockResolvedValueOnce({ data: [{ id: "a" }, { id: "b" }] });
      await mountWithLink({ section: "status-pages", domains: "page-1" });
      expect(dialog().attributes("data-seeded")).toBe("1");

      delete mockRoute.query.domains;
      await nextTick();
      mockRoute.query.domains = "page-1";
      await flushPromises();

      expect(stubMounts.count).toBe(1);
      expect(dialog().attributes("data-seeded")).toBe("2");
    });

    it("does not let a slow link replace a dialog opened from the list meanwhile", async () => {
      const read = Promise.withResolvers<{ data: { id: string }[] }>();
      mockListDomains.mockReturnValue(read.promise);
      await mountWithLink({ section: "status-pages", domains: "page-1" });
      expect(dialog().exists()).toBe(false);

      wrapper.findComponent(StatusPagesList).vm.$emit("manage-domains", PAGES[1]);
      await flushPromises();
      expect(dialog().attributes("data-page")).toBe("page-2");
      read.resolve({ data: [] });
      await flushPromises();

      expect(dialog().attributes("data-page")).toBe("page-2");
      expect(dialog().attributes("data-seeded")).toBeUndefined();
    });

    it("does not open a slow link's dialog after the user leaves Status Pages", async () => {
      const read = Promise.withResolvers<{ data: { id: string }[] }>();
      mockListDomains.mockReturnValue(read.promise);
      await mountWithLink({ section: "status-pages", domains: "page-1" });

      (wrapper.vm as any).activeSection = "variables";
      await nextTick();
      read.resolve({ data: [] });
      await flushPromises();

      expect(dialog().exists()).toBe(false);
    });

    it("keeps the link out of the next tab when the user switches while its removal is uncommitted", async () => {
      const gate = Promise.withResolvers<void>();
      const read = Promise.withResolvers<{ data: { id: string }[] }>();
      mockListDomains.mockReturnValue(read.promise);
      Object.assign(mockRoute.query, {
        org_identifier: "default",
        section: "status-pages",
        domains: "page-1",
      });
      const stack = simulateHistory(gate.promise);
      wrapper = mountPage(withDialogStub);
      await flushPromises();
      expect(mockRoute.query.domains).toBe("page-1");

      (wrapper.vm as any).activeSection = "variables";
      await nextTick();
      gate.resolve();
      read.resolve({ data: [] });
      await flushPromises();

      expect(stack.some((entry) => "domains" in entry)).toBe(false);
      expect(stack.at(-1)).toMatchObject({ section: "variables" });
      expect(mockRoute.query.domains).toBeUndefined();

      (wrapper.vm as any).activeSection = "status-pages";
      await flushPromises();
      expect(dialog().exists()).toBe(false);
      expect(mockListDomains).toHaveBeenCalledTimes(1);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Conditional #actions slot: New Check vs Add Variable vs Setup an agent
  // ═══════════════════════════════════════════════════════════════════════
  describe("conditional header action button", () => {
    it("shows New Check button when on Checks tab and hides Setup agent button", () => {
      wrapper = mountPage();
      expect(wrapper.find('[data-test="synthetic-monitoring-new-check-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="synthetic-monitoring-setup-agent-btn"]').exists()).toBe(
        false,
      );
    });

    it("shows Setup an agent button when on Private tab and hides New Check button", async () => {
      wrapper = mountPage();
      (wrapper.vm as any).activeSection = "private";
      await nextTick();

      expect(wrapper.find('[data-test="synthetic-monitoring-new-check-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="synthetic-monitoring-setup-agent-btn"]').exists()).toBe(
        true,
      );
    });

    it("shows Add Variable button on the Environments & Variables tab", async () => {
      wrapper = mountPage();
      (wrapper.vm as any).activeSection = "variables";
      await nextTick();

      expect(wrapper.find('[data-test="synthetic-monitoring-add-variable-btn"]').exists()).toBe(
        true,
      );
      expect(wrapper.find('[data-test="synthetic-monitoring-new-check-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="synthetic-monitoring-setup-agent-btn"]').exists()).toBe(
        false,
      );
    });

    it("clicking New Check button sets showTypePicker to true", async () => {
      wrapper = mountPage();
      expect((wrapper.vm as any).showTypePicker).toBe(false);

      await wrapper.find('[data-test="synthetic-monitoring-new-check-btn"]').trigger("click");

      expect((wrapper.vm as any).showTypePicker).toBe(true);
    });

    it("clicking Setup an agent button sets showSetupDrawer to true", async () => {
      wrapper = mountPage();
      (wrapper.vm as any).activeSection = "private";
      await nextTick();

      await wrapper.find('[data-test="synthetic-monitoring-setup-agent-btn"]').trigger("click");

      // openSetupDrawer sets showSetupDrawer synchronously before any async call
      expect((wrapper.vm as any).showSetupDrawer).toBe(true);
      // Confirm getAgentSetup was called as part of openSetupDrawer
      expect(mockServiceGetAgentSetup).toHaveBeenCalled();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Sidebar, main content, and PrivateLocations visibility per activeSection
  // ═══════════════════════════════════════════════════════════════════════
  describe("sidebar and main content visibility", () => {
    it("shows sidebar folder list only on Checks tab", async () => {
      wrapper = mountPage();
      expect(wrapper.find('[data-test="synthetic-monitoring-folder-list"]').exists()).toBe(true);

      (wrapper.vm as any).activeSection = "private";
      await nextTick();

      expect(wrapper.find('[data-test="synthetic-monitoring-folder-list"]').exists()).toBe(false);
    });

    it("shows MonitorTable only on Checks tab", async () => {
      wrapper = mountPage();
      expect(wrapper.find('[data-test="synthetic-monitoring-monitors-table"]').exists()).toBe(true);

      (wrapper.vm as any).activeSection = "private";
      await nextTick();

      expect(wrapper.find('[data-test="synthetic-monitoring-monitors-table"]').exists()).toBe(
        false,
      );
    });

    it("renders PrivateLocations on Private Locations tab", async () => {
      wrapper = mountPage();
      expect(
        wrapper.find('[data-test="synthetic-monitoring-private-locations-stub"]').exists(),
      ).toBe(false);

      (wrapper.vm as any).activeSection = "private";
      await nextTick();

      expect(
        wrapper.find('[data-test="synthetic-monitoring-private-locations-stub"]').exists(),
      ).toBe(true);
    });

    it("shows sidebar and MonitorTable again after switching back to Checks", async () => {
      wrapper = mountPage();
      (wrapper.vm as any).activeSection = "private";
      await nextTick();
      (wrapper.vm as any).activeSection = "checks";
      await nextTick();

      expect(wrapper.find('[data-test="synthetic-monitoring-folder-list"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="synthetic-monitoring-monitors-table"]').exists()).toBe(true);
      expect(
        wrapper.find('[data-test="synthetic-monitoring-private-locations-stub"]').exists(),
      ).toBe(false);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // PrivateLocations: old @setup listener removed, replaced by @copy-setup
  // ═══════════════════════════════════════════════════════════════════════
  describe("PrivateLocations no longer emits setup", () => {
    it("uses @copy-setup instead of the old @setup to open the setup drawer", async () => {
      wrapper = mountPage();
      (wrapper.vm as any).activeSection = "private";
      await nextTick();

      const plWrapper = wrapper.findComponent(
        '[data-test="synthetic-monitoring-private-locations-stub"]',
      );
      expect(plWrapper.exists()).toBe(true);

      // Emit copy-setup (the replacement for the old @setup listener).
      plWrapper.vm.$emit("copy-setup", { id: "loc1", name: "Test Location" });

      // @copy-setup calls openSetupDrawer which sets showSetupDrawer = true
      expect((wrapper.vm as any).showSetupDrawer).toBe(true);
    });

    it("does not respond to a 'setup' emit on PrivateLocations", async () => {
      wrapper = mountPage();
      (wrapper.vm as any).activeSection = "private";
      await nextTick();

      const plWrapper = wrapper.findComponent(
        '[data-test="synthetic-monitoring-private-locations-stub"]',
      );
      expect((wrapper.vm as any).showSetupDrawer).toBe(false);

      // Emitting the old "setup" event should have no effect — it is unbound.
      plWrapper.vm.$emit("setup", { id: "loc1", name: "Test Location" });
      await nextTick();

      expect((wrapper.vm as any).showSetupDrawer).toBe(false);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════
  // Duplicate Check dialog — folder picker, folder-scoped requests
  // ═══════════════════════════════════════════════════════════════════════
  describe("duplicate check dialog", () => {
    const row = { id: "m-1", name: "Checkout flow", folderId: "f-2" };

    const findTable = () =>
      wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
    const findDialog = () =>
      wrapper.findComponent('[data-test="synthetic-monitoring-duplicate-dialog"]');
    const findFolderSelect = () => wrapper.findComponent({ name: "SelectFolderDropDown" });

    /** Opens the dialog for a row and waits for the source fetch to settle. */
    const openDuplicate = async (monitor: any = row) => {
      findTable().vm.$emit("duplicate", monitor);
      await flushPromises();
    };

    beforeEach(() => {
      mockServiceGet.mockResolvedValue({
        data: { id: "m-1", name: "Checkout flow", target: "https://example.com" },
      });
      mockServiceCreate.mockResolvedValue({ data: { id: "m-2" } });
    });

    it("prefills the folder dropdown with the row's own folder", async () => {
      wrapper = mountPage();
      await flushPromises();
      await openDuplicate();

      expect(findDialog().exists()).toBe(true);
      expect(
        wrapper.find('[data-test="synthetic-monitoring-duplicate-folder-select"]').exists(),
      ).toBe(true);
      expect(findFolderSelect().props("activeFolderId")).toBe("f-2");
      expect(findFolderSelect().props("type")).toBe("synthetics");
    });

    it("falls back to the active folder when the row carries no folderId", async () => {
      wrapper = mountPage();
      await flushPromises();
      await openDuplicate({ id: "m-9", name: "No folder" });

      expect(findFolderSelect().props("activeFolderId")).toBe("default");
    });

    it("fetches the source check scoped to the row's folder when opened", async () => {
      wrapper = mountPage();
      await flushPromises();
      await openDuplicate();

      expect(mockServiceGet).toHaveBeenCalledTimes(1);
      const [, id, folderId] = mockServiceGet.mock.calls[0];
      expect(id).toBe("m-1");
      expect(folderId).toBe("f-2");
    });

    it("closes the dialog and does not create when the source fetch fails", async () => {
      mockServiceGet.mockRejectedValueOnce({ response: { data: { message: "boom" } } });
      wrapper = mountPage();
      await flushPromises();
      await openDuplicate();

      expect(findDialog().exists()).toBe(false);
      expect(mockServiceCreate).not.toHaveBeenCalled();
    });

    it("creates the copy in the folder chosen in the dropdown", async () => {
      wrapper = mountPage();
      await flushPromises();
      await openDuplicate();

      findFolderSelect().vm.$emit("folder-selected", { label: "Ops", value: "f-9" });
      await nextTick();

      findDialog().vm.$emit("click:primary");
      await flushPromises();

      expect(mockServiceCreate).toHaveBeenCalledTimes(1);
      const [, payload, folderId] = mockServiceCreate.mock.calls[0];
      // The payload folder and the ?folder= RBAC scope must agree.
      expect((payload as any).folder).toBe("f-9");
      expect(folderId).toBe("f-9");
      expect((payload as any).id).toBeUndefined();
    });

    it("follows the copy into its destination folder with a single reload", async () => {
      wrapper = mountPage();
      await flushPromises();
      const listCallsAfterMount = mockServiceList.mock.calls.length;

      await openDuplicate();
      findFolderSelect().vm.$emit("folder-selected", { label: "Ops", value: "f-9" });
      await nextTick();
      findDialog().vm.$emit("click:primary");
      await flushPromises();

      expect((wrapper.vm as any).activeFolderId).toBe("f-9");
      expect(mockServiceList.mock.calls.length - listCallsAfterMount).toBe(1);
    });

    // buildCreateBrowserTestPayload hardcodes type: "browser", so a protocol
    // check run through it would come back as a browser check.
    describe("check type", () => {
      const duplicateWithType = async (type: string) => {
        mockServiceGet.mockResolvedValue({
          data: { id: "m-1", name: "API health", type, schedule: {} },
        });
        wrapper = mountPage();
        await flushPromises();
        await openDuplicate();
        findDialog().vm.$emit("click:primary");
        await flushPromises();
        return mockServiceCreate.mock.calls[0][1] as any;
      };

      it.each(["http", "tcp", "tls", "ssh"])("preserves a %s check's type", async (type) => {
        const payload = await duplicateWithType(type);

        expect(payload.type).toBe(type);
        expect(vi.mocked(buildCreateProtocolCheckPayload)).toHaveBeenCalled();
        expect(vi.mocked(buildCreateBrowserTestPayload)).not.toHaveBeenCalled();
      });

      it("uses the browser builder for a browser check", async () => {
        const payload = await duplicateWithType("browser");

        expect(payload.type).toBe("browser");
        expect(vi.mocked(buildCreateBrowserTestPayload)).toHaveBeenCalled();
        expect(vi.mocked(buildCreateProtocolCheckPayload)).not.toHaveBeenCalled();
      });
    });

    // The API rejects a start in the past, and mapFrequencyToSchedule reports
    // every saved check as "Schedule Later" with the date it originally started.
    describe("schedule start rebasing", () => {
      const pastStart = 1_600_000_000_000_000; // µs — Sep 2020

      it("resets a past start to 'Schedule Now'", async () => {
        mockServiceGet.mockResolvedValue({
          data: {
            id: "m-1",
            name: "Checkout flow",
            start: pastStart,
            schedule: { startType: "later", startDate: "2020-09-13", startTime: "12:26" },
          },
        });
        wrapper = mountPage();
        await flushPromises();
        await openDuplicate();
        findDialog().vm.$emit("click:primary");
        await flushPromises();

        const [, payload] = mockServiceCreate.mock.calls[0];
        expect((payload as any).schedule.startType).toBe("now");
        expect((payload as any).schedule.startDate).toBeUndefined();
        expect((payload as any).schedule.startTime).toBeUndefined();
      });

      // buildPayload is mocked to identity above, so the tests around this one
      // only prove the view sets startType. This one pins the contract the fix
      // relies on, using the real builder.
      it("real buildCreateBrowserTestPayload emits a current start for 'now' and replays a past one for 'later'", async () => {
        const actual = await vi.importActual<typeof import("@/utils/synthetics/buildPayload")>(
          "@/utils/synthetics/buildPayload",
        );
        const source = actual.mapResponseToBrowserCheck({
          name: "Checkout flow",
          target: "https://example.com",
          folder_id: "f-2",
          start: pastStart,
          frequency: { type: "minutes", interval: 5, timezone: "UTC" },
          config: { steps: [] },
        });

        // As read back from the API: "later", replaying the original start —
        // in the past, which is what the server rejects. (Not exactly
        // pastStart: the round-trip through HH:mm truncates to the minute.)
        expect(source.schedule.startType).toBe("later");
        const asIs = actual.buildCreateBrowserTestPayload({ ...source }) as any;
        expect(asIs.start).toBeLessThan(Date.now() * 1000);
        expect(asIs.start).toBeCloseTo(pastStart, -8); // same minute

        // What saveDuplicate submits instead. computeStart truncates to the
        // minute, so allow up to 60s of backdating.
        const rebased = actual.buildCreateBrowserTestPayload({
          ...source,
          schedule: { ...source.schedule, startType: "now" },
        } as any) as any;
        expect(rebased.start).toBeGreaterThan((Date.now() - 60_000) * 1000);
      });

      it("preserves a start that is still in the future", async () => {
        const futureStart = (Date.now() + 7 * 24 * 60 * 60 * 1000) * 1000;
        mockServiceGet.mockResolvedValue({
          data: {
            id: "m-1",
            name: "Checkout flow",
            start: futureStart,
            schedule: { startType: "later", startDate: "2099-01-01", startTime: "09:00" },
          },
        });
        wrapper = mountPage();
        await flushPromises();
        await openDuplicate();
        findDialog().vm.$emit("click:primary");
        await flushPromises();

        const [, payload] = mockServiceCreate.mock.calls[0];
        expect((payload as any).schedule).toEqual({
          startType: "later",
          startDate: "2099-01-01",
          startTime: "09:00",
        });
      });
    });

    it("closes the dialog without an extra error toast on a 403", async () => {
      mockServiceCreate.mockRejectedValueOnce({ response: { status: 403 } });
      wrapper = mountPage();
      await flushPromises();
      await openDuplicate();

      findDialog().vm.$emit("click:primary");
      await flushPromises();

      expect(findDialog().exists()).toBe(false);
      expect(vi.mocked(toast)).not.toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error" }),
      );
    });
  });

  // Regression coverage for the routing audit: every hop out of this page must
  // carry `org_identifier` (otherwise a refresh/share resolves against whatever
  // org is in localStorage), and `?folder=` must carry the folder *ID* — the
  // server documents it as "Current folder ID of the synthetic (for RBAC)" and
  // this page used to send the display name, which is "—" before folders load.
  describe("navigation out of the list", () => {
    // Shaped like a row emitted by MonitorTable: `folderId` is the KSUID,
    // `folder_name` the display string the page used to send by mistake.
    const row = {
      id: "mon-9",
      name: "Checkout flow",
      folderId: "f_ksuid_prod",
      folder_name: "Production",
      lastTriggeredAt: 1_700_000_000_000_000,
      enabled: true,
    };

    const findTable = () =>
      wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');

    const mountReady = async () => {
      wrapper = mountPage();
      await flushPromises();
    };

    it("sends org_identifier and the folder ID when opening a monitor's results", async () => {
      await mountReady();
      findTable().vm.$emit("row-click", row);

      expect(mockRouterPush).toHaveBeenCalledWith({
        name: "synthetic-monitor-results",
        params: { id: "mon-9" },
        query: {
          org_identifier: "default",
          folder: "f_ksuid_prod",
          name: "Checkout flow",
          last_triggered_at: "1700000000000000",
        },
      });
    });

    it("sends org_identifier and the folder ID when editing a monitor", async () => {
      await mountReady();
      findTable().vm.$emit("edit", row);

      expect(mockRouterPush).toHaveBeenCalledWith({
        name: "synthetics-edit",
        params: { id: "mon-9" },
        query: { org_identifier: "default", folder: "f_ksuid_prod" },
      });
    });

    it("sends org_identifier and the active folder when creating a check", async () => {
      await mountReady();
      // The picker lives in a dialog, so it only renders once opened.
      await wrapper.find('[data-test="synthetic-monitoring-new-check-btn"]').trigger("click");
      await nextTick();
      wrapper
        .findComponent('[data-test="synthetic-monitoring-check-type-picker-modal"]')
        .vm.$emit("select", "http");
      await nextTick();

      expect(mockRouterPush).toHaveBeenCalledWith({
        name: "synthetics-add",
        query: { org_identifier: "default", folder: "default", type: "http" },
      });
    });

    it("passes the folder ID — not the display name — to per-check API calls", async () => {
      await mountReady();
      findTable().vm.$emit("run", row);
      await flushPromises();

      expect(mockServiceRun).toHaveBeenCalledWith("default", "mon-9", {}, "f_ksuid_prod");
    });
  });

  describe("run class", () => {
    const table = () => wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
    const base = {
      type: "http",
      frequency: { type: "minutes", interval: 5 },
      last_response_ms: null,
      last_check_at: null,
      enabled: true,
      folder_id: "default",
    };

    it("badges the run class and falls back to last_check_status without one", async () => {
      mockServiceList.mockResolvedValue({
        data: {
          monitors: [
            {
              ...base,
              id: "a",
              name: "a",
              status: "error",
              last_run_class: 4,
              last_run_class_at: 7,
            },
            { ...base, id: "b", name: "b", status: "failed", last_run_class: 2 },
            { ...base, id: "c", name: "c", status: "error", last_run_class: 0 },
            { ...base, id: "d", name: "d", status: "passed" },
          ],
        },
      });
      wrapper = mountPage();
      await flushPromises();

      const rows = table().props("data") as { id: string; status: string; statusSince: number }[];
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(byId.a.status).toBe("not_measured");
      expect(byId.a.statusSince).toBe(7);
      expect(byId.b.status).toBe("partial");
      expect(byId.c.status).toBe("error");
      expect(byId.d.status).toBe("passed");
    });
  });

  describe("product analytics", () => {
    const table = () => wrapper.findComponent('[data-test="synthetic-monitoring-monitors-table"]');
    const runs = () =>
      vi.mocked(analytics.track).mock.calls.filter((c) => c[0] === "synthetic_test_run_triggered");
    const monitors = ["m1", "m2", "m3"].map((id) => ({
      id,
      name: id,
      type: "http",
      frequency: { type: "minutes", interval: 5 },
      last_response_ms: null,
      last_check_at: null,
      enabled: true,
      folder_id: "default",
    }));

    it("tracks a single run once it is accepted", async () => {
      wrapper = mountPage();
      await flushPromises();

      table().vm.$emit("run", { id: "m1", name: "m1", enabled: true });
      await flushPromises();

      expect(runs()).toEqual([["synthetic_test_run_triggered", { count: 1 }]]);
    });

    it("tracks one bulk run counting only the accepted runs", async () => {
      mockServiceList.mockResolvedValue({ data: { monitors } });
      mockServiceRun
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValueOnce({});
      wrapper = mountPage();
      await flushPromises();
      table().vm.$emit("update:selected-ids", ["m1", "m2", "m3"]);
      await flushPromises();

      table().vm.$emit("trigger-selected");
      await flushPromises();

      expect(mockServiceRun).toHaveBeenCalledTimes(3);
      expect(runs()).toEqual([["synthetic_test_run_triggered", { count: 2 }]]);
    });

    it("does not track a bulk run in which every run was rejected", async () => {
      mockServiceList.mockResolvedValue({ data: { monitors } });
      mockServiceRun.mockRejectedValue(new Error("boom"));
      wrapper = mountPage();
      await flushPromises();
      table().vm.$emit("update:selected-ids", ["m1", "m2"]);
      await flushPromises();

      table().vm.$emit("trigger-selected");
      await flushPromises();

      expect(mockServiceRun).toHaveBeenCalledTimes(2);
      expect(runs()).toEqual([]);
      mockServiceRun.mockResolvedValue({});
    });

    it("tracks synthetic_test_deleted once a single delete succeeds", async () => {
      wrapper = mountPage();
      await flushPromises();

      table().vm.$emit("delete", { id: "m1", name: "n" });
      await flushPromises();

      expect(mockServiceDelete).toHaveBeenCalled();
      expect(analytics.track).toHaveBeenCalledWith("synthetic_test_deleted", { count: 1 });
    });

    it("does not track synthetic_test_deleted when a single delete fails", async () => {
      mockServiceDelete.mockRejectedValueOnce(new Error("boom"));
      wrapper = mountPage();
      await flushPromises();

      table().vm.$emit("delete", { id: "m1", name: "n" });
      await flushPromises();

      expect(analytics.track).not.toHaveBeenCalledWith("synthetic_test_deleted", expect.anything());
    });

    it("tracks synthetic_test_deleted with the selected count on bulk delete", async () => {
      wrapper = mountPage();
      await flushPromises();
      table().vm.$emit("update:selected-ids", ["a", "b"]);

      await (wrapper.vm as any).bulkDeleteMonitors();

      expect(mockServiceBulkDelete).toHaveBeenCalled();
      expect(analytics.track).toHaveBeenCalledWith("synthetic_test_deleted", { count: 2 });
    });

    const draftScope = (kind: EditorDraftKind, entityId: string | null): EditorDraftScope => ({
      kind,
      org: "default",
      entityId,
      userEmail: "example@gmail.com",
    });

    it("passes each check's newest draft to the table and marks New check for a new draft", async () => {
      localStorage.clear();
      writeEditorDraft(draftScope("synthetic_check", "m1"), { data: {} });
      writeEditorDraft(draftScope("synthetic_browser", null), { data: {} });
      wrapper = mountPage();
      await flushPromises();

      expect(Object.keys(table().props("draftSavedAt") as Record<string, number>)).toEqual(["m1"]);
      const button = wrapper.find('[data-test="synthetic-monitoring-new-check-btn"]');
      expect(button.find('[data-test="synthetic-monitoring-new-check-draft-dot"]').exists()).toBe(
        true,
      );
      // This suite's i18n returns keys, so the label is checked by key.
      expect(button.attributes("aria-label")).toBe("common.editorDraft.newDot");
      localStorage.clear();
    });

    it("marks New check for a new protocol check draft kept under its type", async () => {
      localStorage.clear();
      writeEditorDraft({ ...draftScope("synthetic_check", null), variant: "tcp" }, { data: {} });
      wrapper = mountPage();
      await flushPromises();

      expect(wrapper.find('[data-test="synthetic-monitoring-new-check-draft-dot"]').exists()).toBe(
        true,
      );
      // The dot's tooltip dates the variant's draft.
      const dot = wrapper
        .findAllComponents(EditorDraftDot)
        .find((c) => c.props("dataTest") === "synthetic-monitoring-new-check-draft-dot");
      expect(dot?.props("savedAt")).toBe(
        readEditorDraft({ ...draftScope("synthetic_check", null), variant: "tcp" })?.savedAt,
      );
      localStorage.clear();
    });

    interface DeleteVm {
      bulkDeleteMonitors: () => Promise<void>;
      confirmDeleteStatusPage: (page: { id: string; name: string }) => Promise<void>;
    }
    const deleteVm = () => wrapper.vm as unknown as DeleteVm;

    it("drops the drafts of checks that were deleted, singly or in bulk", async () => {
      localStorage.clear();
      for (const id of ["m1", "a", "b"]) {
        writeEditorDraft(draftScope("synthetic_check", id), { data: {} });
        writeEditorDraft(draftScope("synthetic_browser", id), { data: {} });
      }
      wrapper = mountPage();
      await flushPromises();

      table().vm.$emit("delete", { id: "m1", name: "n" });
      await flushPromises();
      table().vm.$emit("update:selected-ids", ["a"]);
      await deleteVm().bulkDeleteMonitors();

      expect(readEditorDraft(draftScope("synthetic_check", "m1"))).toBeNull();
      expect(readEditorDraft(draftScope("synthetic_browser", "m1"))).toBeNull();
      expect(readEditorDraft(draftScope("synthetic_browser", "a"))).toBeNull();
      expect(readEditorDraft(draftScope("synthetic_check", "b"))).not.toBeNull();
      localStorage.clear();
    });

    it("drops a deleted status page's drafts, and keeps them when the delete fails", async () => {
      localStorage.clear();
      writeEditorDraft(draftScope("status_page", "sp1"), { data: {} });
      writeEditorDraft(draftScope("status_page", "sp2"), { data: {} });
      wrapper = mountPage();
      await flushPromises();

      confirmMock.mockResolvedValueOnce(true);
      await deleteVm().confirmDeleteStatusPage({ id: "sp1", name: "Public" });
      mockStatusPagesDelete.mockRejectedValueOnce(new Error("boom"));
      confirmMock.mockResolvedValueOnce(true);
      await deleteVm().confirmDeleteStatusPage({ id: "sp2", name: "Internal" });

      expect(readEditorDraft(draftScope("status_page", "sp1"))).toBeNull();
      expect(readEditorDraft(draftScope("status_page", "sp2"))).not.toBeNull();
      localStorage.clear();
    });

    it("does not track synthetic_test_deleted when the bulk delete fails", async () => {
      mockServiceBulkDelete.mockRejectedValueOnce(new Error("boom"));
      wrapper = mountPage();
      await flushPromises();
      table().vm.$emit("update:selected-ids", ["a", "b"]);

      await (wrapper.vm as any).bulkDeleteMonitors();

      expect(analytics.track).not.toHaveBeenCalledWith("synthetic_test_deleted", expect.anything());
    });

    it("keeps the bulk count after the selection clears on delete", async () => {
      wrapper = mountPage();
      await flushPromises();
      table().vm.$emit("update:selected-ids", ["a", "b"]);
      table().vm.$emit("delete-selected");
      const vm = wrapper.vm as any;
      expect(vm.showBulkDeleteConfirm).toBe(true);

      await vm.bulkDeleteMonitors();

      expect(vm.selectedMonitorIds).toEqual([]);
      expect(vm.showBulkDeleteConfirm).toBe(false);
      expect(vm.bulkDeleteCount).toBe(2);
    });
  });

  describe("delete dialogs name the item", () => {
    it("asks to delete a check by name with a destructive confirm", async () => {
      confirmMock.mockResolvedValueOnce(false);
      wrapper = mountPage();
      await flushPromises();
      wrapper
        .findComponent('[data-test="synthetic-monitoring-monitors-table"]')
        .vm.$emit("delete", { id: "m1", name: "checkout-flow" });
      await flushPromises();

      expect(confirmMock).toHaveBeenCalledWith(
        expect.objectContaining({
          messageKeypath: "synthetics.dialog.deleteSingleBody",
          messageName: "checkout-flow",
          confirmVariant: "destructive",
        }),
      );
      expect(mockServiceDelete).not.toHaveBeenCalled();
    });

    it("asks to delete a status page by name with a destructive confirm", async () => {
      confirmMock.mockResolvedValueOnce(false);
      wrapper = mountPage();
      await flushPromises();
      await (wrapper.vm as any).confirmDeleteStatusPage({ id: "sp1", name: "Public status" });

      expect(confirmMock).toHaveBeenCalledWith(
        expect.objectContaining({
          messageKeypath: "statusPages.dialog.deleteBody",
          messageName: "Public status",
          confirmVariant: "destructive",
        }),
      );
    });

    it("names the private location in bold in its delete dialog", async () => {
      wrapper = mountPage();
      await flushPromises();
      (wrapper.vm as any).confirmDeleteLocation({ id: "loc1", label: "eu-west-agents" });
      await flushPromises();

      const dialog = wrapper.find('[data-test="synthetic-monitoring-delete-location-dialog"]');
      const name = dialog.find('[data-test="synthetic-monitoring-delete-location-name"]');
      expect(name.text()).toBe("eu-west-agents");
      expect(name.classes()).toContain("font-semibold");
      const stub = wrapper
        .findAllComponents(baseStubs.ODialog)
        .find((d) => d.attributes("data-test") === "synthetic-monitoring-delete-location-dialog");
      expect(stub?.props("primaryButtonVariant")).toBe("destructive");
    });
  });

  describe("Command K create picks", () => {
    const pick = (action: string, section: string, intent = "a") =>
      Object.assign(mockRoute.query, { section, action, palette_intent: intent });
    const addVariable = vi.fn();
    const withVariablesTab = {
      ...baseStubs,
      SyntheticsVariablesTab: defineComponent({
        setup(_, { expose }) {
          expose({ addVariable });
          return () => h("div", { "data-test": "variables-tab-stub" });
        },
      }),
    };

    beforeEach(() => addVariable.mockClear());

    it("opens the new status page dialog for a pick that arrives with the page, and drops the params", async () => {
      pick("addStatusPage", "status-pages");
      wrapper = mountPage();
      await flushPromises();
      expect((wrapper.vm as any).showCreateStatusPage).toBe(true);
      const query = mockRouterReplace.mock.calls.at(-1)?.[0]?.query;
      expect(query).toEqual({ section: "status-pages" });
    });

    it("opens the dialog again on a repeat pick made while the page is open", async () => {
      wrapper = mountPage();
      await flushPromises();
      pick("addStatusPage", "status-pages", "a");
      await nextTick();
      expect((wrapper.vm as any).showCreateStatusPage).toBe(true);
      (wrapper.vm as any).showCreateStatusPage = false;
      mockRoute.query.palette_intent = "b";
      await nextTick();
      expect((wrapper.vm as any).showCreateStatusPage).toBe(true);
    });

    it("opens the new variable form once the Variables tab is mounted", async () => {
      pick("addVariable", "variables");
      wrapper = mountPage(withVariablesTab);
      await flushPromises();
      expect(addVariable).toHaveBeenCalledTimes(1);
    });

    it("opens the new variable form for a pick made on another tab of the open page", async () => {
      wrapper = mountPage(withVariablesTab);
      await flushPromises();
      pick("addVariable", "variables");
      await flushPromises();
      expect(addVariable).toHaveBeenCalledTimes(1);
    });

    it("ignores a variable pick that lands on a section without the Variables tab", async () => {
      pick("addVariable", "checks");
      wrapper = mountPage(withVariablesTab);
      await flushPromises();
      (wrapper.vm as any).activeSection = "variables";
      await flushPromises();
      expect(addVariable).not.toHaveBeenCalled();
    });

    it("opens nothing for a pick without a nonce, which is a plain link", async () => {
      Object.assign(mockRoute.query, { section: "status-pages", action: "addStatusPage" });
      wrapper = mountPage();
      await flushPromises();
      expect((wrapper.vm as any).showCreateStatusPage).toBe(false);
    });
  });
});
