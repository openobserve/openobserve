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

vi.mock("@/services/organizations", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn(async () => ({ data: { data: [] } })),
      get_admin_org: vi.fn(async () => ({ data: { data: [] } })),
      resurrect_org: vi.fn(),
      delete_org: vi.fn(),
    },
  });
});
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/aws-exports", () => ({ default: { isCloud: "false" } }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn(() => vi.fn()) }));

import ListOrganizations from "@/components/iam/organizations/ListOrganizations.vue";
import i18n from "@/locales";
import { resetListViewState } from "@/composables/useListViewState";
import { makePaletteRouter, addPick } from "@/test/unit/helpers/paletteRouter";

const store = {
  state: {
    selectedOrganization: { identifier: "test-org" },
    zoConfig: { meta_org: "_meta" },
    userInfo: { email: "test@example.com" },
    theme: "light",
  },
  dispatch: vi.fn(),
  commit: vi.fn(),
};

describe("ListOrganizations Command K create pick", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("organizations");
    await router.push({ name: "organizations", query });
    wrapper = mount(ListOrganizations, {
      global: {
        plugins: [i18n, router],
        provide: { store },
        stubs: {
          AddUpdateOrganization: { template: "<div />", props: ["open", "modelValue"] },
          NoData: true,
        },
      },
    });
    await flushPromises();
  };

  beforeEach(() => resetListViewState());
  afterEach(() => wrapper?.unmount());

  it("opens the create dialog for a pick that arrives with the page, and drops the params", async () => {
    await mountAt({ org_identifier: "test-org", action: "add", palette_intent: "a" });
    expect(wrapper.vm.showAddOrganizationDialog).toBe(true);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "test-org" });
  });

  it("opens the dialog again on a repeat pick after it was closed", async () => {
    await mountAt();
    await router.push(addPick("organizations", "a"));
    await flushPromises();
    expect(wrapper.vm.showAddOrganizationDialog).toBe(true);
    wrapper.vm.showAddOrganizationDialog = false;
    await router.push(addPick("organizations", "b"));
    await flushPromises();
    expect(wrapper.vm.showAddOrganizationDialog).toBe(true);
  });

  it("keeps an organization that is being edited on a repeat pick", async () => {
    await mountAt();
    wrapper.vm.showAddOrganizationDialog = true;
    wrapper.vm.toBeUpdatedOrganization = { id: "x", name: "Half", identifier: "x" };
    await router.push(addPick("organizations", "a"));
    await flushPromises();
    expect(wrapper.vm.toBeUpdatedOrganization).toEqual({ id: "x", name: "Half", identifier: "x" });
  });

  it("opens in create mode after a rename was abandoned by closing the dialog", async () => {
    await mountAt({ org_identifier: "test-org" });
    wrapper.vm.renameOrganization({ identifier: "old", name: "Old org" });
    await flushPromises();
    expect(wrapper.vm.toBeUpdatedOrganization.id).toBe("old");
    wrapper.vm.onDrawerOpenChange(false);
    await flushPromises();
    expect(wrapper.vm.showAddOrganizationDialog).toBe(false);
    await router.push(addPick("organizations", "a"));
    await flushPromises();
    expect(wrapper.vm.showAddOrganizationDialog).toBe(true);
    expect(wrapper.vm.toBeUpdatedOrganization).toEqual({ id: "", name: "", identifier: "" });
  });

  it("does not open on a plain action=add, as a refresh of that URL must not", async () => {
    await mountAt({ org_identifier: "test-org", action: "add" });
    expect(wrapper.vm.showAddOrganizationDialog).toBe(false);
  });

  it("leaves the URL of another page alone", async () => {
    await mountAt();
    await router.push({ name: "elsewhere", query: { action: "add", palette_intent: "a" } });
    await flushPromises();
    expect(router.currentRoute.value.query).toEqual({ action: "add", palette_intent: "a" });
  });
});
