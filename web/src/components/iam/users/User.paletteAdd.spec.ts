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

const config = vi.hoisted(() => ({ isEnterprise: "false", isCloud: "false" }));
vi.mock("@/aws-exports", () => ({ default: config }));
vi.mock("@/services/users", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});
vi.mock("@/services/organizations", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});
vi.mock("@/services/iam", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});
vi.mock("@/services/product_analytics");
vi.mock("@/services/oncall", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal());
});
vi.mock("@/composables/iam/usePermissions", () => ({
  default: () => ({ usersState: { users: [] } }),
}));

import User from "@/components/iam/users/User.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import usersService from "@/services/users";
import { getRoles } from "@/services/iam";
import { resetListViewState } from "@/composables/useListViewState";
import { queryClient } from "@/composables/query/queryClient";
import { makePaletteRouter, addPick } from "@/test/unit/helpers/paletteRouter";

const stubs = {
  ODialog: { template: "<div />", props: ["open"] },
  AddUser: { template: "<div />", props: ["open", "modelValue", "isUpdated"] },
  UpdateUserRole: { template: "<div />", props: ["open", "modelValue"] },
  InviteMembersDialog: { template: "<div />", props: ["open", "initialEmail"] },
  NoData: true,
  Pagination: true,
};

describe("User Command K create pick", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("users");
    await router.push({ name: "users", query });
    wrapper = mount(User, {
      global: { plugins: [router, i18n, store], provide: { store }, stubs },
    });
    await flushPromises();
  };
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    await flushPromises();
  };

  beforeEach(() => {
    config.isCloud = "false";
    queryClient.clear();
    store.state.selectedOrganization = { identifier: "test-org", name: "Test Org" };
    store.state.userInfo = { email: "me@example.com" };
    vi.mocked(usersService.orgUsers).mockResolvedValue({
      data: { data: [{ email: "me@example.com", role: "admin", is_external: false }] },
    } as any);
    vi.mocked(usersService.invitedUsers).mockResolvedValue({ status: 200, data: [] } as any);
    vi.mocked(usersService.getRoles).mockResolvedValue({ data: [] } as any);
    vi.mocked(usersService.getAllUserRoles).mockResolvedValue({ data: {} } as any);
    vi.mocked(getRoles).mockResolvedValue({ data: [] } as any);
  });
  afterEach(() => {
    wrapper?.unmount();
    resetListViewState();
  });

  it("opens the add form for a pick that arrives with the page, and drops the params", async () => {
    await mountAt({ org_identifier: "test-org", action: "add", palette_intent: "a" });
    await settle();
    expect(wrapper.vm.showAddUserDialog).toBe(true);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "test-org" });
  });

  it("opens the form again on a repeat pick after it was closed", async () => {
    await mountAt();
    await router.push(addPick("users", "a"));
    await settle();
    expect(wrapper.vm.showAddUserDialog).toBe(true);
    wrapper.vm.showAddUserDialog = false;
    await router.push(addPick("users", "b"));
    await settle();
    expect(wrapper.vm.showAddUserDialog).toBe(true);
  });

  it("leaves a half-filled form as it is on a repeat pick", async () => {
    await mountAt();
    await router.push(addPick("users", "a"));
    await settle();
    wrapper.vm.selectedUser = { first_name: "half" };
    await router.push(addPick("users", "b"));
    await settle();
    expect(wrapper.vm.selectedUser).toEqual({ first_name: "half" });
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt();
    await router.push({ name: "elsewhere", query: { action: "add", palette_intent: "a" } });
    await settle();
    expect(wrapper.vm.showAddUserDialog).toBe(false);
  });

  it("opens the invite dialog on cloud once the caller is known to be an admin", async () => {
    config.isCloud = "true";
    await mountAt({ org_identifier: "test-org", action: "add", palette_intent: "a" });
    await settle();
    expect(wrapper.vm.showInviteDialog).toBe(true);
    expect(wrapper.vm.showAddUserDialog).toBe(false);
  });

  it("does nothing on cloud for a caller who cannot invite", async () => {
    config.isCloud = "true";
    vi.mocked(usersService.orgUsers).mockResolvedValue({
      data: { data: [{ email: "me@example.com", role: "member", is_external: false }] },
    } as any);
    await mountAt({ org_identifier: "test-org", action: "add", palette_intent: "a" });
    await settle();
    expect(wrapper.vm.showInviteDialog).toBe(false);
    expect(wrapper.vm.showAddUserDialog).toBe(false);
  });
});
