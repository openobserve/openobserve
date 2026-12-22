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
import { defineComponent, h } from "vue";
import type { Router } from "vue-router";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/organizations", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_organization_settings: vi.fn(() => Promise.resolve({ data: { data: {} } })),
    },
  });
});

import OrgDomainManagement from "@/components/settings/OrgDomainManagement.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { createTestQueryClient, withQueryClient } from "@/test/unit/helpers/queryClient";
import { makePaletteRouter } from "@/test/unit/helpers/paletteRouter";

const opened = vi.hoisted(() => ({ link: vi.fn(), mapping: vi.fn(), block: vi.fn() }));
const child = (name: string, method: string, spy: () => void) =>
  defineComponent({
    name,
    setup(_, { expose }) {
      expose({ [method]: spy });
      return () => h("div", { "data-test": name });
    },
  });
const stubs = {
  OrgLinkedDomains: child("OrgLinkedDomains", "openLink", () => opened.link()),
  OrgDomainMappings: child("OrgDomainMappings", "openAdd", () => opened.mapping()),
  OrgDomainRestrictions: child("OrgDomainRestrictions", "openPickedAdd", () => opened.block()),
  SignInMethods: true,
  OrgDomainRequests: true,
};

const pick = (tab: string, intent: string) => ({
  name: "orgDomainMapping",
  query: { org_identifier: "test-org", tab, action: "add", palette_intent: intent },
});

describe("OrgDomainManagement Command K add picks", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = { org_identifier: "test-org" }) => {
    router = makePaletteRouter("orgDomainMapping");
    await router.push({ name: "orgDomainMapping", query });
    wrapper = mount(OrgDomainManagement, {
      global: { plugins: [router, store, i18n, withQueryClient(createTestQueryClient())], stubs },
    });
    await flushPromises();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    store.state.selectedOrganization = { identifier: "test-org", name: "Test Org" };
  });
  afterEach(() => wrapper?.unmount());

  it("opens the link dialog for a Link domain pick, and drops the add params but keeps the tab", async () => {
    await mountAt();
    await router.push(pick("linked", "a"));
    await flushPromises();
    expect(opened.link).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "test-org", tab: "linked" });
  });

  it("opens the mapping dialog once the Mappings tab and its settings have loaded", async () => {
    await mountAt();
    await router.push(pick("mappings", "a"));
    await flushPromises();
    expect(opened.mapping).toHaveBeenCalledTimes(1);
    expect(opened.link).not.toHaveBeenCalled();
  });

  it("opens the block-users dialog on the Access tab", async () => {
    await mountAt();
    await router.push(pick("access", "a"));
    await flushPromises();
    expect(opened.block).toHaveBeenCalledTimes(1);
  });

  it("opens the dialog for a pick that arrives with the page", async () => {
    await mountAt(pick("mappings", "a").query);
    expect(opened.mapping).toHaveBeenCalledTimes(1);
  });

  it("opens the dialog again on a repeat pick of the same tab", async () => {
    await mountAt();
    await router.push(pick("linked", "a"));
    await flushPromises();
    await router.push(pick("linked", "b"));
    await flushPromises();
    expect(opened.link).toHaveBeenCalledTimes(2);
  });

  it("opens nothing for a pick on a tab with no add flow", async () => {
    await mountAt();
    await router.push(pick("signin", "a"));
    await flushPromises();
    await router.push({
      name: "orgDomainMapping",
      query: { org_identifier: "test-org", tab: "linked" },
    });
    await flushPromises();
    expect(opened.link).not.toHaveBeenCalled();
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt();
    await router.push({
      name: "elsewhere",
      query: { tab: "linked", action: "add", palette_intent: "a" },
    });
    await flushPromises();
    expect(opened.link).not.toHaveBeenCalled();
  });
});
