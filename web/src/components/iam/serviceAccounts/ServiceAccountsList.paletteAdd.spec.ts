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

vi.mock("@/services/service_accounts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { list: vi.fn(), delete: vi.fn(), bulkDelete: vi.fn(), refresh_token: vi.fn() },
  });
});

vi.mock("@/composables/iam/usePermissions", () => ({
  default: () => ({ serviceAccountsState: { service_accounts_users: [] } }),
}));

import ServiceAccountsList from "@/components/iam/serviceAccounts/ServiceAccountsList.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import service_accounts from "@/services/service_accounts";
import { makePaletteRouter, addPick } from "@/test/unit/helpers/paletteRouter";

const stubs = {
  "router-link": true,
  AddServiceAccount: {
    name: "AddServiceAccount",
    template: "<div />",
    props: ["open", "modelValue", "isUpdated"],
  },
  ODialog: { template: "<div />", props: ["open"] },
  ODrawer: { template: "<div />", props: ["open"] },
};

describe("ServiceAccountsList Command K create pick", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("serviceAccounts");
    await router.push({ name: "serviceAccounts", query });
    wrapper = mount(ServiceAccountsList, {
      global: { plugins: [router, i18n], provide: { store }, stubs },
      attachTo: document.body,
    });
    await flushPromises();
  };
  const opened = async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    await flushPromises();
    return wrapper.vm.showAddUserDialog as boolean;
  };

  beforeEach(() => {
    vi.mocked(service_accounts.list).mockResolvedValue({ data: { data: [] } } as any);
    store.state.selectedOrganization = { identifier: "test-org", name: "Test Org" };
    store.state.userInfo = { email: "test@example.com" };
  });
  afterEach(() => wrapper?.unmount());

  it("opens the add form for a pick that arrives with the page, and drops the params", async () => {
    await mountAt({ org_identifier: "test-org", action: "add", palette_intent: "a" });
    expect(await opened()).toBe(true);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "test-org" });
  });

  it("opens the form again on a repeat pick after it was closed", async () => {
    await mountAt();
    await router.push(addPick("serviceAccounts", "a"));
    expect(await opened()).toBe(true);
    wrapper.vm.showAddUserDialog = false;
    await router.push(addPick("serviceAccounts", "b"));
    expect(await opened()).toBe(true);
  });

  it("leaves a half-filled form as it is on a repeat pick", async () => {
    await mountAt();
    await router.push(addPick("serviceAccounts", "a"));
    expect(await opened()).toBe(true);
    wrapper.vm.selectedUser = { first_name: "half" };
    await router.push(addPick("serviceAccounts", "b"));
    await opened();
    expect(wrapper.vm.selectedUser).toEqual({ first_name: "half" });
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt();
    await router.push({ name: "elsewhere", query: { action: "add", palette_intent: "a" } });
    expect(await opened()).toBe(false);
  });
});
