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
import { flushPromises, mount } from "@vue/test-utils";
import LlmProvidersSettings from "./LlmProvidersSettings.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { resetListViewState, useListViewState } from "@/composables/useListViewState";
import analytics from "@/services/product_analytics";
import type { Router } from "vue-router";
import { makePaletteRouter } from "@/test/unit/helpers/paletteRouter";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/services/online-evals.service.queries", () => ({
  providersQuery: (org: string) => ({
    queryKey: ["llm-providers-spec", org],
    queryFn: async () => [],
  }),
  deleteProviderMutation: () => ({ mutationFn: async () => ({}) }),
}));

const mountPage = () =>
  mount(LlmProvidersSettings, {
    global: {
      plugins: [i18n, store, router],
      provide: { store },
      stubs: { ProviderFormPage: true, ConfirmDialog: true, OTable: true },
    },
  });

describe("LlmProvidersSettings list view state", () => {
  beforeEach(() => resetListViewState());

  it("restores saved search, page size, page and sort", async () => {
    Object.assign(useListViewState("llm-providers", {}), {
      searchQuery: "abc",
      pageSize: 50,
      currentPage: 2,
      sortBy: "name",
      sortOrder: "desc",
    });
    const w: any = mountPage();
    await flushPromises();
    expect([
      w.vm.searchQuery,
      w.vm.pageSize,
      w.vm.currentPage,
      w.vm.sortBy,
      w.vm.sortOrder,
    ]).toEqual(["abc", 50, 2, "name", "desc"]);
    w.unmount();
  });

  it("saves changes so they survive unmount", async () => {
    const w: any = mountPage();
    await flushPromises();
    w.vm.searchQuery = "xyz";
    w.vm.pageSize = 100;
    await flushPromises();
    w.unmount();
    expect(useListViewState("llm-providers", {})).toMatchObject({
      searchQuery: "xyz",
      pageSize: 100,
    });
  });
});

describe("LlmProvidersSettings delete dialog", () => {
  it("names the provider in bold and makes the confirm button destructive", async () => {
    const w: any = mount(LlmProvidersSettings, {
      attachTo: document.body,
      global: {
        plugins: [i18n, store, router],
        provide: { store },
        stubs: { ProviderFormPage: true, OTable: true },
      },
    });
    await flushPromises();
    w.vm.confirmDelete({ id: "p1", name: "openai-prod" });
    await flushPromises();

    const name = document.querySelector('[data-test="confirm-dialog-name"]');
    expect(name?.textContent).toBe("openai-prod");
    expect(name?.closest(".para")?.textContent).toBe(
      "Are you sure you want to delete openai-prod? This action cannot be undone.",
    );
    const dialog = w.findComponent({ name: "ODialog" });
    expect(dialog.props("primaryButtonVariant")).toBe("destructive");
    w.unmount();
  });

  it("tracks a confirmed delete", async () => {
    const w: any = mount(LlmProvidersSettings, {
      global: {
        plugins: [i18n, store, router],
        provide: { store },
        stubs: { ProviderFormPage: true, ConfirmDialog: true, OTable: true },
      },
    });
    await flushPromises();
    w.vm.confirmDelete({ id: "p1", name: "openai-prod" });
    await w.vm.performDelete();

    expect(analytics.track).toHaveBeenCalledWith("llm_provider_deleted");
    w.unmount();
  });
});

describe("LlmProvidersSettings Command K provider pick", () => {
  let wrapper: any;
  let pickRouter: Router;

  const mountAt = async (query: Record<string, string> = { org_identifier: "default" }) => {
    pickRouter = makePaletteRouter("llmProviders");
    await pickRouter.push({ name: "llmProviders", query });
    wrapper = mount(LlmProvidersSettings, {
      global: {
        plugins: [i18n, store, pickRouter],
        provide: { store },
        stubs: { ProviderFormPage: true, ConfirmDialog: true, OTable: true },
      },
    });
    await flushPromises();
  };
  const pick = (type: string, intent: string) => ({
    name: "llmProviders",
    query: {
      org_identifier: "default",
      action: "add",
      provider_type: type,
      palette_intent: intent,
    },
  });

  afterEach(() => wrapper?.unmount());

  it("opens the form on the picked type from the list, and drops the pick from the URL", async () => {
    await mountAt();
    await pickRouter.push(pick("anthropic", "a"));
    await flushPromises();
    expect(wrapper.vm.formPage).toMatchObject({ mode: "create", providerType: "anthropic" });
    const query = pickRouter.currentRoute.value.query;
    expect(query.provider_type).toBeUndefined();
    expect(query.palette_intent).toBeUndefined();
    expect(query.action).toBe("add");
  });

  it("opens on the picked type when the page loads with the pick", async () => {
    await mountAt(pick("vllm", "a").query);
    expect(wrapper.vm.formPage).toMatchObject({ mode: "create", providerType: "vllm" });
  });

  it("keeps a half-filled form when a pick arrives while it is open", async () => {
    await mountAt();
    await pickRouter.push(pick("anthropic", "a"));
    await flushPromises();
    const open = wrapper.vm.formPage;
    await pickRouter.push(pick("ollama", "b"));
    await flushPromises();
    expect(wrapper.vm.formPage).toBe(open);
    expect(pickRouter.currentRoute.value.query.provider_type).toBeUndefined();
  });

  it("keeps an open edit form with its typed values when a pick arrives", async () => {
    await mountAt();
    wrapper.vm.formPage = { mode: "edit", row: { id: 7, name: "typed" } };
    const open = wrapper.vm.formPage;
    await pickRouter.push(pick("anthropic", "a"));
    await flushPromises();
    expect(wrapper.vm.formPage).toBe(open);
    expect(wrapper.vm.formPage.mode).toBe("edit");
    expect(pickRouter.currentRoute.value.query.provider_type).toBeUndefined();
    expect(pickRouter.currentRoute.value.query.palette_intent).toBeUndefined();
  });

  it("opens the plain form from the Add button after a pick was closed", async () => {
    await mountAt();
    await pickRouter.push(pick("anthropic", "a"));
    await flushPromises();
    wrapper.vm.leaveForm();
    await flushPromises();
    expect(wrapper.vm.formPage).toBeNull();
    wrapper.vm.openCreate();
    await flushPromises();
    expect(wrapper.vm.formPage.providerType).toBeUndefined();
  });

  it("ignores a pick that carries the page to another one, and leaves that page's URL alone", async () => {
    await mountAt();
    await pickRouter.push({
      name: "elsewhere",
      query: { org_identifier: "default", action: "add", palette_intent: "a" },
    });
    await flushPromises();
    expect(wrapper.vm.formPage).toBeNull();
    expect(pickRouter.currentRoute.value.query).toMatchObject({
      action: "add",
      palette_intent: "a",
    });
  });

  it("opens the form again on a repeat pick of the same type after closing", async () => {
    await mountAt();
    for (const intent of ["a", "b"]) {
      await pickRouter.push(pick("ollama", intent));
      await flushPromises();
      expect(wrapper.vm.formPage?.providerType).toBe("ollama");
      wrapper.vm.leaveForm();
      await flushPromises();
    }
  });
});
