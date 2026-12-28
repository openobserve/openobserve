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

vi.mock("@/services/alert_destination", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { list: vi.fn(async () => ({ data: [] })), delete: vi.fn() },
  });
});
vi.mock("@/services/alert_templates", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { list: vi.fn(async () => ({ data: [] })) },
  });
});
vi.mock("@/services/reodotdev_analytics", () => ({ useReo: () => ({ track: vi.fn() }) }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn(() => vi.fn()) }));

import PipelinesDestinationList from "@/components/alerts/PipelinesDestinationList.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { resetListViewState } from "@/composables/useListViewState";
import { queryClient } from "@/composables/query/queryClient";
import { makePaletteRouter, addPick } from "@/test/unit/helpers/paletteRouter";
import { toast } from "@/lib/feedback/Toast/useToast";

describe("PipelinesDestinationList Command K create pick on the page itself", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("pipelineDestinations");
    await router.push({ name: "pipelineDestinations", query });
    wrapper = mount(PipelinesDestinationList, {
      global: {
        plugins: [router, i18n],
        provide: { store },
        stubs: { PipelineDestinationEditor: true, ConfirmDialog: true },
      },
    });
    await flushPromises();
  };

  beforeEach(() => {
    resetListViewState();
    queryClient.clear();
    store.state.selectedOrganization = { identifier: "test-org", name: "Test Org" };
  });
  afterEach(() => wrapper?.unmount());

  it("opens the editor on a pick while the list is showing", async () => {
    await mountAt({ org_identifier: "test-org" });
    expect(wrapper.vm.showDestinationEditor).toBe(false);
    await router.push(addPick("pipelineDestinations", "a"));
    await flushPromises();
    expect(wrapper.vm.showDestinationEditor).toBe(true);
    expect(wrapper.vm.editingDestination).toBeNull();
  });

  it("opens the editor again on a repeat pick after it was closed", async () => {
    await mountAt({ org_identifier: "test-org" });
    await router.push(addPick("pipelineDestinations", "a"));
    await flushPromises();
    await router.push({ name: "pipelineDestinations", query: { org_identifier: "test-org" } });
    await flushPromises();
    expect(wrapper.vm.showDestinationEditor).toBe(false);
    await router.push(addPick("pipelineDestinations", "b"));
    await flushPromises();
    expect(wrapper.vm.showDestinationEditor).toBe(true);
  });

  it("leaves a destination that is being edited as it is on a repeat pick", async () => {
    await mountAt({ org_identifier: "test-org" });
    wrapper.vm.editDestination({ name: "half", url: "https://x" });
    await flushPromises();
    await router.push(addPick("pipelineDestinations", "a"));
    await flushPromises();
    expect(wrapper.vm.showDestinationEditor).toBe(true);
    expect(wrapper.vm.editingDestination).toMatchObject({ name: "half" });
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt({ org_identifier: "test-org" });
    await router.push({ name: "elsewhere", query: { action: "add", palette_intent: "a" } });
    await flushPromises();
    expect(wrapper.vm.showDestinationEditor).toBe(false);
  });
  describe("a pick while the editor is open", () => {
    const pick = (extra: Record<string, string>) => ({
      name: "pipelineDestinations",
      query: { ...router.currentRoute.value.query, palette_intent: "p1", ...extra },
    });

    it("keeps the destination being edited and its URL when New destination is picked", async () => {
      await mountAt({ org_identifier: "test-org" });
      wrapper.vm.editDestination({ name: "ops", url: "https://x.example", method: "post" });
      await flushPromises();
      vi.mocked(toast).mockClear();
      expect(router.currentRoute.value.query).toMatchObject({ action: "update", name: "ops" });

      await router.push(pick({ action: "add" }));
      await flushPromises();

      expect(wrapper.vm.editingDestination).toMatchObject({ name: "ops" });
      expect(router.currentRoute.value.query).toMatchObject({ action: "update", name: "ops" });
      expect(router.currentRoute.value.query.palette_intent).toBeUndefined();
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "info" }));
    });
  });
});
