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

// The Command K "New SLO folder" pick opens the alert-folder form of the rail the SLO list mounts.

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

vi.mock("@/services/slos", () => ({
  default: { list: vi.fn(() => Promise.resolve({ data: { list: [] } })) },
}));
vi.mock("@/services/alerts", () => ({ default: { list_by_slo: vi.fn() } }));
vi.mock("@/utils/commons", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getFoldersListByType: vi.fn(() => Promise.resolve([])),
}));

import SloList from "@/views/slos/SloList.vue";
import FolderList from "@/components/common/sidebar/FolderList.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { creationRoute } from "@/components/commandPalette/creationRoute";

const ORG = store.state.selectedOrganization.identifier;

describe("SloList Command K folder create", () => {
  let wrapper: VueWrapper | null = null;
  afterEach(async () => {
    wrapper?.unmount();
    wrapper = null;
    await router.replace({ query: {} });
  });

  it("opens the new folder form of the alert folder rail and drops the pick from the URL", async () => {
    const pick = creationRoute("folder:slo", ORG) as {
      name: string;
      query: Record<string, string>;
    };
    expect(pick.name).toBe("sloList");
    await router.replace({ query: pick.query });
    wrapper = mount(SloList, {
      attachTo: document.body,
      global: {
        plugins: [i18n, store, router],
        stubs: { AddFolder: true, SelectFolderDropDown: true, IacRegistryLinks: true },
      },
    });
    await flushPromises();
    const rail = wrapper.findComponent(FolderList);
    expect(rail.props("type")).toBe("alerts");
    expect((rail.vm as any).showAddFolderDialog).toBe(true);
    expect(router.currentRoute.value.query.action).toBeUndefined();
  });
});
