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

const config = vi.hoisted(() => ({ isEnterprise: "true" }));
vi.mock("@/aws-exports", () => ({ default: config }));
vi.mock("@/services/regex_pattern", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { list: vi.fn(async () => ({ data: { patterns: [] } })), delete: vi.fn() },
  });
});

import RegexPatternList from "@/components/settings/RegexPatternList.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { resetListViewState } from "@/composables/useListViewState";
import { queryClient } from "@/composables/query/queryClient";
import { makePaletteRouter, addPick } from "@/test/unit/helpers/paletteRouter";

const stubs = {
  AddRegexPattern: { template: "<div />", props: ["open", "data", "isEdit"] },
  ImportRegexPattern: true,
  ConfirmDialog: true,
  OTable: { template: "<div><slot /></div>" },
};

describe("RegexPatternList Command K create pick", () => {
  let router: Router;
  let wrapper: VueWrapper<any>;

  const mountAt = async (query: Record<string, string> = {}) => {
    router = makePaletteRouter("regexPatterns");
    await router.push({ name: "regexPatterns", query });
    wrapper = mount(RegexPatternList, {
      global: { plugins: [router, i18n, store], provide: { store }, stubs },
    });
    await flushPromises();
  };

  beforeEach(() => {
    config.isEnterprise = "true";
    resetListViewState();
    queryClient.clear();
    store.state.selectedOrganization = { identifier: "test-org", name: "Test Org" };
  });
  afterEach(() => wrapper?.unmount());

  it("opens the create form for a pick that arrives with the page, and drops the params", async () => {
    await mountAt({ org_identifier: "test-org", action: "add", palette_intent: "a" });
    expect(wrapper.vm.showAddRegexPatternDialog).toMatchObject({ show: true, isEdit: false });
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "test-org" });
  });

  it("opens the form again on a repeat pick after it was closed", async () => {
    await mountAt();
    await router.push(addPick("regexPatterns", "a"));
    await flushPromises();
    expect(wrapper.vm.showAddRegexPatternDialog.show).toBe(true);
    wrapper.vm.showAddRegexPatternDialog.show = false;
    await router.push(addPick("regexPatterns", "b"));
    await flushPromises();
    expect(wrapper.vm.showAddRegexPatternDialog.show).toBe(true);
  });

  it("leaves a half-filled form as it is on a repeat pick", async () => {
    await mountAt();
    await router.push(addPick("regexPatterns", "a"));
    await flushPromises();
    wrapper.vm.showAddRegexPatternDialog.data = { name: "half" };
    await router.push(addPick("regexPatterns", "b"));
    await flushPromises();
    expect(wrapper.vm.showAddRegexPatternDialog.data).toEqual({ name: "half" });
  });

  it("opens nothing in an edition that does not run pattern management", async () => {
    config.isEnterprise = "false";
    await mountAt({ org_identifier: "test-org", action: "add", palette_intent: "a" });
    expect(wrapper.vm.showAddRegexPatternDialog.show).toBe(false);
  });

  it("opens the import page for an import pick, on arrival and on a repeat", async () => {
    const importPick = (intent: string) => ({
      name: "regexPatterns",
      query: { org_identifier: "test-org", action: "import", palette_intent: intent },
    });
    await mountAt({ org_identifier: "test-org", action: "import", palette_intent: "a" });
    expect(wrapper.vm.showImportRegexPatternDialog).toBe(true);
    expect(wrapper.vm.showAddRegexPatternDialog.show).toBe(false);
    wrapper.vm.showImportRegexPatternDialog = false;
    await router.push(importPick("b"));
    await flushPromises();
    expect(wrapper.vm.showImportRegexPatternDialog).toBe(true);
  });

  it("opens no import page in an edition that does not run pattern management", async () => {
    config.isEnterprise = "false";
    await mountAt({ org_identifier: "test-org", action: "import", palette_intent: "a" });
    expect(wrapper.vm.showImportRegexPatternDialog).toBe(false);
  });

  it("ignores a pick that carries the reader to another page", async () => {
    await mountAt();
    await router.push({ name: "elsewhere", query: { action: "add", palette_intent: "a" } });
    await flushPromises();
    expect(wrapper.vm.showAddRegexPatternDialog.show).toBe(false);
  });
});
