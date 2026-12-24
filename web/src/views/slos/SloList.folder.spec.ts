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

// A Command K folder pick lands on the SLO list with ?folder=, on arrival or while it is mounted.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

vi.mock("@/services/slos", () => ({
  default: { list: vi.fn(), get: vi.fn(), delete: vi.fn(), move: vi.fn(), setEnabled: vi.fn() },
}));
vi.mock("@/services/alerts", () => ({ default: { list_by_slo: vi.fn() } }));

import SloList from "@/views/slos/SloList.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import sloService from "@/services/slos";
import { queryClient } from "@/composables/query/queryClient";

const ORG = store.state.selectedOrganization.identifier;

const mountList = async () => {
  const wrapper = mount(SloList, {
    attachTo: document.body,
    global: {
      plugins: [i18n, store, router],
      stubs: {
        FolderList: { template: '<div data-test="stub-folder-list"></div>' },
        SelectFolderDropDown: true,
        IacRegistryLinks: true,
      },
    },
  });
  await flushPromises();
  await new Promise((r) => setTimeout(r, 50));
  await flushPromises();
  return wrapper;
};

describe("SloList folder from the URL", () => {
  let wrapper: VueWrapper | null = null;

  beforeEach(() => {
    vi.mocked(sloService.list).mockReset();
    vi.mocked(sloService.list).mockResolvedValue({ data: { list: [] } } as never);
    queryClient.clear();
  });
  afterEach(async () => {
    wrapper?.unmount();
    wrapper = null;
    await router.replace({ query: {} });
  });

  it("reads the folder of ?folder= when the list arrives with it", async () => {
    await router.replace({ query: { org_identifier: ORG, folder: "team-a" } });
    wrapper = await mountList();
    expect(vi.mocked(sloService.list)).toHaveBeenCalledWith(ORG, "team-a");
  });

  it("follows ?folder= when the list is already mounted", async () => {
    await router.replace({ query: { org_identifier: ORG, folder: "team-a" } });
    wrapper = await mountList();
    await router.replace({ query: { org_identifier: ORG, folder: "team-b" } });
    await flushPromises();
    await new Promise((r) => setTimeout(r, 50));
    expect(vi.mocked(sloService.list)).toHaveBeenLastCalledWith(ORG, "team-b");
  });

  it("does not read a folder twice when the rail itself switched to it", async () => {
    await router.replace({ query: { org_identifier: ORG, folder: "team-a" } });
    wrapper = await mountList();
    vi.mocked(sloService.list).mockClear();
    (wrapper.vm as any).onFolderChange("team-b");
    await flushPromises();
    await new Promise((r) => setTimeout(r, 50));
    expect(vi.mocked(sloService.list)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sloService.list)).toHaveBeenCalledWith(ORG, "team-b");
  });
});
