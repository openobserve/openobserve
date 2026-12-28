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

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/synthetics", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { getLocations: vi.fn(() => Promise.resolve({ data: { locations: [] } })) },
  });
});

import SyntheticsLocationsList from "@/components/settings/SyntheticsLocationsList.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { resetListViewState } from "@/composables/useListViewState";
import { makePaletteRouter, addPick } from "@/test/unit/helpers/paletteRouter";

const importPick = (intent: string) => ({
  name: "syntheticsLocations",
  query: { org_identifier: "test-org", action: "import", palette_intent: intent },
});

describe("SyntheticsLocationsList Command K picks", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("syntheticsLocations");
    await router.push({ name: "syntheticsLocations", query });
    wrapper = mount(SyntheticsLocationsList, {
      global: {
        plugins: [router, store, i18n],
        stubs: {
          OTable: true,
          SyntheticsLocationForm: true,
          ImportSyntheticsLocations: true,
        },
      },
    });
    await flushPromises();
  };

  beforeEach(() => {
    resetListViewState();
    store.state.selectedOrganization = { identifier: "test-org", name: "Test Org" };
  });
  afterEach(() => wrapper?.unmount());

  it("opens the create form for a pick that arrives with the page, and drops the params", async () => {
    await mountAt({ org_identifier: "test-org", action: "add", palette_intent: "a" });
    expect(wrapper.vm.formDialog).toMatchObject({ show: true, isEdit: false });
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "test-org" });
  });

  it("opens the create form again on a repeat pick after it was closed", async () => {
    await mountAt();
    await router.push(addPick("syntheticsLocations", "a"));
    await flushPromises();
    expect(wrapper.vm.formDialog.show).toBe(true);
    wrapper.vm.formDialog.show = false;
    await router.push(addPick("syntheticsLocations", "b"));
    await flushPromises();
    expect(wrapper.vm.formDialog.show).toBe(true);
  });

  it("opens the import page for an import pick, on arrival and on a repeat", async () => {
    await mountAt({ org_identifier: "test-org", action: "import", palette_intent: "a" });
    expect(wrapper.vm.showImportDialog).toBe(true);
    expect(wrapper.vm.formDialog.show).toBe(false);
    wrapper.vm.showImportDialog = false;
    await router.push(importPick("b"));
    await flushPromises();
    expect(wrapper.vm.showImportDialog).toBe(true);
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt();
    await router.push({ name: "elsewhere", query: { action: "add", palette_intent: "a" } });
    await flushPromises();
    expect(wrapper.vm.formDialog.show).toBe(false);
  });
});
