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

vi.mock("@/services/iam", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    getGroups: vi.fn(async () => ({ data: [] })),
    deleteGroup: vi.fn(),
    bulkDeleteGroups: vi.fn(),
    getGroup: vi.fn(),
    updateGroup: vi.fn(),
  });
});
vi.mock("@/services/users", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock((await importOriginal()) as any, {
    default: { getUserGroups: vi.fn(async () => ({ data: [] })) },
  });
});
vi.mock("@/services/reodotdev_analytics", () => ({ useReo: () => ({ track: vi.fn() }) }));
vi.mock("@/composables/iam/usePermissions", () => ({
  default: () => ({
    groupsState: { groups: [] },
    permissionsState: { permissions: [], selectedResources: {} },
    rolesState: { roles: [] },
    usersState: { users: [], getOrgUsers: vi.fn() },
    serviceAccountsState: { service_accounts_users: [], getServiceAccounts: vi.fn() },
    resetPermissionsState: vi.fn(),
    resetGroupsState: vi.fn(),
    resetRolesState: vi.fn(),
    resetUsersState: vi.fn(),
  }),
}));
vi.mock("./AddGroup.vue", () => ({
  default: {
    name: "AddGroup",
    template: `<div data-test="add-group-mock" :data-open="open"></div>`,
    props: ["open", "org_identifier"],
  },
}));

import AppGroups from "@/components/iam/groups/AppGroups.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { resetListViewState } from "@/composables/useListViewState";
import { queryClient } from "@/composables/query/queryClient";
import { makePaletteRouter, addPick } from "@/test/unit/helpers/paletteRouter";

describe("AppGroups Command K create pick", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("groups");
    await router.push({ name: "groups", query });
    wrapper = mount(AppGroups, { global: { plugins: [router, i18n], provide: { store } } });
    await flushPromises();
  };

  beforeEach(() => {
    resetListViewState();
    queryClient.clear();
    store.state.selectedOrganization = { identifier: "test-org", name: "Test Org" };
  });
  afterEach(() => wrapper?.unmount());

  it("opens the add dialog for a pick that arrives with the page, and drops the params", async () => {
    await mountAt({ org_identifier: "test-org", action: "add", palette_intent: "a" });
    expect(wrapper.vm.showAddGroup).toBe(true);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "test-org" });
  });

  it("opens the dialog again on a repeat pick after it was closed", async () => {
    await mountAt();
    await router.push(addPick("groups", "a"));
    await flushPromises();
    expect(wrapper.vm.showAddGroup).toBe(true);
    wrapper.vm.showAddGroup = false;
    await router.push(addPick("groups", "b"));
    await flushPromises();
    expect(wrapper.vm.showAddGroup).toBe(true);
  });

  it("keeps an open dialog, and what was typed in it, on a repeat pick", async () => {
    await mountAt();
    await router.push(addPick("groups", "a"));
    await flushPromises();
    const dialog = wrapper.find('[data-test="add-group-mock"]').element;
    await router.push(addPick("groups", "b"));
    await flushPromises();
    expect(wrapper.vm.showAddGroup).toBe(true);
    expect(wrapper.find('[data-test="add-group-mock"]').element).toBe(dialog);
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt();
    await router.push({ name: "elsewhere", query: { action: "add", palette_intent: "a" } });
    await flushPromises();
    expect(wrapper.vm.showAddGroup).toBe(false);
  });
});
