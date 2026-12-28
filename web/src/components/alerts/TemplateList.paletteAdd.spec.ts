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
import TemplateList from "@/components/alerts/TemplateList.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { queryClient } from "@/composables/query/queryClient";
import { resetListViewState } from "@/composables/useListViewState";
import { makePaletteRouter, addPick } from "@/test/unit/helpers/paletteRouter";
import { toast } from "@/lib/feedback/Toast/useToast";

vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, toast: vi.fn((...args: unknown[]) => actual.toast(...args)) };
});

describe("TemplateList Command K create pick on the page itself", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("alertTemplates");
    await router.push({ name: "alertTemplates", query });
    wrapper = mount(TemplateList, {
      attachTo: document.body,
      global: { plugins: [router, i18n], provide: { store } },
    });
    await flushPromises();
  };

  beforeEach(() => {
    resetListViewState();
    queryClient.clear();
  });
  afterEach(() => wrapper?.unmount());

  it("opens the template editor on a pick while the list is showing, and drops only the nonce", async () => {
    await mountAt({ org_identifier: "default" });
    expect(wrapper.vm.showTemplateEditor).toBe(false);
    await router.push(addPick("alertTemplates", "a", "default"));
    await flushPromises();
    expect(wrapper.vm.showTemplateEditor).toBe(true);
    expect(router.currentRoute.value.query.palette_intent).toBeUndefined();
    expect(router.currentRoute.value.query.action).toBe("add");
  });

  it("opens the editor again on a repeat pick after it was closed", async () => {
    await mountAt({ org_identifier: "default" });
    await router.push(addPick("alertTemplates", "a", "default"));
    await flushPromises();
    await router.push({ name: "alertTemplates", query: { org_identifier: "default" } });
    await flushPromises();
    expect(wrapper.vm.showTemplateEditor).toBe(false);
    await router.push(addPick("alertTemplates", "b", "default"));
    await flushPromises();
    expect(wrapper.vm.showTemplateEditor).toBe(true);
  });

  it("keeps a template that is being edited on a repeat pick", async () => {
    await mountAt({ org_identifier: "default" });
    const template = { name: "half", type: "http", body: "x" };
    wrapper.vm.editTemplate(template);
    await flushPromises();
    await router.push(addPick("alertTemplates", "a", "default"));
    await flushPromises();
    expect(wrapper.vm.showTemplateEditor).toBe(true);
    expect(wrapper.vm.editingTemplate).toMatchObject({ name: "half" });
  });

  it("opens the import page on an import pick while the list is showing, and again after it closed", async () => {
    const importPick = (intent: string) => ({
      name: "alertTemplates",
      query: { org_identifier: "default", action: "import", palette_intent: intent },
    });
    await mountAt({ org_identifier: "default" });
    await router.push(importPick("a"));
    await flushPromises();
    expect(wrapper.vm.showImportTemplate).toBe(true);
    expect(wrapper.vm.showTemplateEditor).toBe(false);
    await router.push({ name: "alertTemplates", query: { org_identifier: "default" } });
    await flushPromises();
    expect(wrapper.vm.showImportTemplate).toBe(false);
    await router.push(importPick("b"));
    await flushPromises();
    expect(wrapper.vm.showImportTemplate).toBe(true);
  });

  describe("a pick while the editor is open", () => {
    const pick = (extra: Record<string, string>) => ({
      name: "alertTemplates",
      query: { ...router.currentRoute.value.query, palette_intent: "p1", ...extra },
    });
    const openEdit = async () => {
      await mountAt({ org_identifier: "default" });
      wrapper.vm.editTemplate({ name: "half", type: "http", body: "x" });
      await flushPromises();
      vi.mocked(toast).mockClear();
    };

    it("keeps the template being edited and its URL when New template is picked", async () => {
      await openEdit();
      expect(router.currentRoute.value.query).toMatchObject({ action: "update", name: "half" });
      await router.push(pick({ action: "add" }));
      await flushPromises();

      expect(wrapper.vm.editingTemplate).toMatchObject({ name: "half" });
      expect(router.currentRoute.value.query).toMatchObject({ action: "update", name: "half" });
      expect(router.currentRoute.value.query.palette_intent).toBeUndefined();
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "info" }));
    });

    it("keeps the edit when an import is picked, instead of swapping it for the import page", async () => {
      await openEdit();
      await router.push(pick({ action: "import" }));
      await flushPromises();

      expect(wrapper.vm.showImportTemplate).toBe(false);
      expect(wrapper.vm.editingTemplate).toMatchObject({ name: "half" });
      expect(router.currentRoute.value.query).toMatchObject({ action: "update", name: "half" });
    });
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt({ org_identifier: "default" });
    await router.push({ name: "elsewhere", query: { action: "add", palette_intent: "a" } });
    await flushPromises();
    expect(wrapper.vm.showTemplateEditor).toBe(false);
  });
});
