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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import type { Router } from "vue-router";

vi.mock("@/utils/commons", () => ({
  getFoldersListByType: vi.fn(() => Promise.resolve([])),
  deleteFolderByIdByType: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/composables/useNotifications", () => ({
  default: () => ({ showPositiveNotification: vi.fn(), showErrorNotification: vi.fn() }),
}));
vi.mock("@/services/reodotdev_analytics", () => ({ useReo: () => ({ track: vi.fn() }) }));

import FolderList from "@/components/common/sidebar/FolderList.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { makePaletteRouter } from "@/test/unit/helpers/paletteRouter";

const folderPick = (intent: string) => ({
  name: "dashboards",
  query: { org_identifier: "test-org", action: "addFolder", palette_intent: intent },
});

describe("FolderList Command K folder pick", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("dashboards");
    await router.push({ name: "dashboards", query });
    store.state.organizationData.foldersByType = {
      dashboards: [{ folderId: "default", name: "Default" }],
    };
    wrapper = mount(FolderList, {
      props: { type: "dashboards" },
      global: {
        plugins: [router, i18n],
        provide: { store },
        stubs: {
          AddFolder: { template: "<div />", props: ["open", "editMode", "folderId", "type"] },
        },
      },
    });
    await flushPromises();
  };

  beforeEach(() => {
    store.state.selectedOrganization = { identifier: "test-org", name: "Test Org" };
  });
  afterEach(() => wrapper?.unmount());

  it("opens the new folder dialog for a pick that arrives with the page, and drops the params", async () => {
    await mountAt({ org_identifier: "test-org", action: "addFolder", palette_intent: "a" });
    expect(wrapper.vm.showAddFolderDialog).toBe(true);
    expect(wrapper.vm.isFolderEditMode).toBe(false);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "test-org" });
  });

  it("opens the dialog again on a repeat pick after it was closed", async () => {
    await mountAt();
    await router.push(folderPick("a"));
    await flushPromises();
    expect(wrapper.vm.showAddFolderDialog).toBe(true);
    wrapper.vm.showAddFolderDialog = false;
    await router.push(folderPick("b"));
    await flushPromises();
    expect(wrapper.vm.showAddFolderDialog).toBe(true);
  });

  it("leaves a folder that is being edited as it is on a repeat pick", async () => {
    await mountAt();
    wrapper.vm.editFolder("default");
    await router.push(folderPick("a"));
    await flushPromises();
    expect(wrapper.vm.isFolderEditMode).toBe(true);
    expect(wrapper.vm.showAddFolderDialog).toBe(true);
  });

  it("does not take the add-dashboard pick for its own", async () => {
    await mountAt();
    await router.push({ name: "dashboards", query: { action: "add", palette_intent: "a" } });
    await flushPromises();
    expect(wrapper.vm.showAddFolderDialog).toBe(false);
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt();
    await router.push({ name: "elsewhere", query: { action: "addFolder", palette_intent: "a" } });
    await flushPromises();
    expect(wrapper.vm.showAddFolderDialog).toBe(false);
  });
});
