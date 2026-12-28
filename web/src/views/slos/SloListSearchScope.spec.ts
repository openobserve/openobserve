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

import { describe, expect, it, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";

vi.mock("@/services/slos", () => ({
  default: { list: vi.fn(), delete: vi.fn(), move: vi.fn(), setEnabled: vi.fn() },
}));
vi.mock("@/services/alerts", () => ({ default: { list_by_slo: vi.fn() } }));
vi.mock("@/utils/commons", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getFoldersListByType: vi.fn().mockResolvedValue([]),
}));

import SloList from "@/views/slos/SloList.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import sloService from "@/services/slos";
import { resetListViewState } from "@/composables/useListViewState";

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

const row = (id: string, folder_id: string) => ({
  id,
  name: `slo-${id}`,
  enabled: true,
  target: 99.9,
  window_secs: 30 * 86400,
  slice_interval_secs: 300,
  tags: [],
  folder_id,
  status: { sli: 99.9, error_budget_remaining: 0.6, burn_rate: 0.4, coverage: 1, no_data: false },
});

describe("SloList search scope toggle", () => {
  let wrapper: any;

  afterEach(() => {
    wrapper?.unmount();
    resetListViewState();
    vi.clearAllMocks();
  });

  async function mountList({ realFolderList = false } = {}) {
    vi.mocked(sloService.list).mockResolvedValue({
      data: { list: [row("a", "default"), row("b", "other")] },
    } as any);
    wrapper = mount(SloList, {
      attachTo: node,
      global: {
        plugins: [i18n, store, router],
        stubs: {
          ...(realFolderList ? {} : { FolderList: { template: "<div></div>" } }),
          SelectFolderDropDown: true,
        },
      },
    });
    await flushPromises();
  }

  const columnIds = () => wrapper.vm.columns.map((c: any) => c.id);

  it("stays scoped while the search term is empty", async () => {
    await mountList();
    await wrapper.find('[data-test="slos-slolist-search-all-folders"]').trigger("click");
    await flushPromises();
    expect(wrapper.vm.searchAcrossFolders).toBe(true);
    expect(vi.mocked(sloService.list)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sloService.list).mock.calls[0][1]).toBe("default");
    expect(columnIds()).not.toContain("crossFolder");
  });

  it("reads the unscoped list and shows the Folder column once a term is typed", async () => {
    await mountList();
    await wrapper.find('[data-test="slos-slolist-search-all-folders"]').trigger("click");
    wrapper.vm.search = "slo";
    await flushPromises();
    expect(vi.mocked(sloService.list).mock.calls.at(-1)?.[1]).toBeUndefined();
    expect(columnIds()[1]).toBe("crossFolder");
    expect(columnIds()).not.toContain("folder");

    wrapper.vm.search = "";
    await flushPromises();
    expect(columnIds()).not.toContain("crossFolder");
  });

  it("sorts the Folder column by folder name", async () => {
    await mountList();
    const folderCol = wrapper.vm.columns.find((c: any) => c.id === "folder");
    expect(folderCol.accessorFn(row("a", "default"))).toBe(wrapper.vm.folderName("default"));
  });

  it("keeps All folders when the real FolderList announces its folder on mount", async () => {
    await mountList();
    wrapper.vm.searchAcrossFolders = true;
    await flushPromises();
    wrapper.unmount();
    await mountList({ realFolderList: true });
    expect(wrapper.vm.searchAcrossFolders).toBe(true);
  });

  it("keeps All folders when the mobile drawer remounts FolderList", async () => {
    await mountList({ realFolderList: true });
    wrapper.vm.searchAcrossFolders = true;
    wrapper.vm.onFolderListMounted();
    wrapper.vm.onFolderChange(wrapper.vm.activeFolderId);
    await flushPromises();
    expect(wrapper.vm.searchAcrossFolders).toBe(true);
  });

  it("returns to the folder scope on a click on the open folder", async () => {
    await mountList({ realFolderList: true });
    await wrapper.find('[data-test="slos-slolist-search-all-folders"]').trigger("click");
    expect(wrapper.vm.searchAcrossFolders).toBe(true);
    wrapper.vm.onFolderChange(wrapper.vm.activeFolderId);
    await flushPromises();
    expect(wrapper.vm.searchAcrossFolders).toBe(false);
  });

  it("drops the selection when the scope changes", async () => {
    await mountList();
    wrapper.vm.selectedIds = ["a"];
    await wrapper.find('[data-test="slos-slolist-search-all-folders"]').trigger("click");
    wrapper.vm.search = "slo";
    await flushPromises();
    expect(wrapper.vm.selectedIds).toEqual([]);
  });

  it("disables move only when every selected row is already in the target folder", async () => {
    await mountList();
    wrapper.vm.pendingMove = [row("a", "default"), row("b", "other")];
    wrapper.vm.moveTarget = "other";
    wrapper.vm.moveDialog = true;
    await flushPromises();
    const btn = () =>
      document.body.querySelector('[data-test="slos-slolist-move-confirm"]') as HTMLButtonElement;
    expect(btn().disabled).toBe(false);
    wrapper.vm.pendingMove = [row("b", "other")];
    await flushPromises();
    expect(btn().disabled).toBe(true);
  });
});
