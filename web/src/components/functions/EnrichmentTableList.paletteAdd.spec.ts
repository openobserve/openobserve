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
import { createStore } from "vuex";
import type { Router } from "vue-router";

vi.mock("@/services/jstransform", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { get_all_enrichment_table_statuses: vi.fn().mockResolvedValue({ data: {} }) },
  });
});
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: vi.fn().mockResolvedValue({ list: [] }),
    getStreamsFetchedAt: vi.fn(async () => undefined),
    resetStreamType: vi.fn(),
    getStream: vi.fn(),
  }),
}));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/reodotdev_analytics", () => ({ useReo: () => ({ track: vi.fn() }) }));

import EnrichmentTableList from "@/components/functions/EnrichmentTableList.vue";
import i18n from "@/locales";
import { resetListViewState } from "@/composables/useListViewState";
import { makePaletteRouter, addPick } from "@/test/unit/helpers/paletteRouter";

const stubs = {
  AddEnrichmentTable: { template: "<div />", props: ["open", "modelValue", "isUpdating"] },
  NoData: true,
  ConfirmDialog: true,
  EnrichmentSchema: true,
  ODrawer: { template: "<div />", props: ["open", "size"] },
};

describe("EnrichmentTableList Command K create pick on the page itself", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("enrichmentTables");
    await router.push({ name: "enrichmentTables", query });
    const store = createStore({
      state: {
        selectedOrganization: { identifier: "test-org" },
        userInfo: { email: "test@test.com" },
        organizations: [],
        theme: "light",
      },
      modules: { logs: { namespaced: true, actions: { setIsInitialized: vi.fn() } } },
    });
    wrapper = mount(EnrichmentTableList, {
      global: { plugins: [router, i18n, store], stubs },
    });
    await flushPromises();
  };

  beforeEach(() => resetListViewState());
  afterEach(() => wrapper?.unmount());

  it("opens the form on a pick while the list is showing", async () => {
    await mountAt({ org_identifier: "test-org" });
    expect(wrapper.vm.showAddJSTransformDialog).toBe(false);
    await router.push(addPick("enrichmentTables", "a"));
    await flushPromises();
    expect(wrapper.vm.showAddJSTransformDialog).toBe(true);
    expect(wrapper.vm.isUpdated).toBe(false);
  });

  it("opens the form again on a repeat pick after it was closed", async () => {
    await mountAt({ org_identifier: "test-org" });
    await router.push(addPick("enrichmentTables", "a"));
    await flushPromises();
    wrapper.vm.hideForm();
    await flushPromises();
    expect(wrapper.vm.showAddJSTransformDialog).toBe(false);
    await router.push(addPick("enrichmentTables", "b"));
    await flushPromises();
    expect(wrapper.vm.showAddJSTransformDialog).toBe(true);
  });

  it("leaves a form that is already open as it is on a repeat pick", async () => {
    await mountAt({ org_identifier: "test-org" });
    wrapper.vm.showAddUpdateFn({ name: "half_edit" });
    await flushPromises();
    await router.push(addPick("enrichmentTables", "a"));
    await flushPromises();
    expect(wrapper.vm.isUpdated).toBe(true);
    expect(wrapper.vm.formData).toEqual({ name: "half_edit" });
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt({ org_identifier: "test-org" });
    await router.push({ name: "elsewhere", query: { action: "add", palette_intent: "a" } });
    await flushPromises();
    expect(wrapper.vm.showAddJSTransformDialog).toBe(false);
  });
});
