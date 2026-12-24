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
//
// @vitest-environment jsdom
//
// A Command K pick opens the new dataset or import dataset drawer the page's own buttons open.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { route, mockReplace } = vi.hoisted(() => ({
  route: { name: "aiDatasets", query: {} as Record<string, string> },
  mockReplace: vi.fn(),
}));

vi.mock("@/services/llm-datasets.service", () => ({
  default: { list: vi.fn(() => Promise.resolve([])) },
  DATASET_IMPORT_MAX_FILE_SIZE: 10 * 1024 * 1024,
  DATASET_ITEMS_MAX_PAGE_SIZE: 100,
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({ state: { selectedOrganization: { identifier: "test-org" } } })),
}));
vi.mock("vue-router", async () => {
  const { reactive } = await import("vue");
  route.query = reactive(route.query);
  return {
    useRoute: () => route,
    useRouter: () => ({ push: vi.fn(), replace: mockReplace, back: vi.fn() }),
  };
});
vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: { name: "OTable", props: ["data", "columns", "loading"], template: "<div />" },
}));

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import DatasetsPage from "./DatasetsPage.vue";

let wrapper: VueWrapper;
const state = () => wrapper.vm as unknown as { createOpen: boolean; importMode: boolean };
const mountPage = async () => {
  wrapper = mount(DatasetsPage, { attachTo: document.body });
  await flushPromises();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  for (const key of Object.keys(route.query)) delete route.query[key];
  mockReplace.mockReset();
});
afterEach(() => {
  wrapper?.unmount();
  vi.useRealTimers();
});

describe("DatasetsPage Command K picks", () => {
  it("opens the new dataset drawer for a pick that arrives with the page, and drops the params", async () => {
    Object.assign(route.query, { org_identifier: "o", action: "add", palette_intent: "a" });
    await mountPage();
    expect(state()).toMatchObject({ createOpen: true, importMode: false });
    expect(mockReplace).toHaveBeenCalledWith({ query: { org_identifier: "o" } });
  });

  it("opens the import drawer for an import pick, on arrival and on a repeat", async () => {
    Object.assign(route.query, { action: "import", palette_intent: "a" });
    await mountPage();
    expect(state()).toMatchObject({ createOpen: true, importMode: true });
    state().createOpen = false;
    Object.assign(route.query, { action: "import", palette_intent: "b" });
    await nextTick();
    expect(state()).toMatchObject({ createOpen: true, importMode: true });
  });

  it("opens the plain drawer again on a repeat add pick after an import one", async () => {
    await mountPage();
    Object.assign(route.query, { action: "import", palette_intent: "a" });
    await nextTick();
    Object.assign(route.query, { action: "add", palette_intent: "b" });
    await nextTick();
    expect(state()).toMatchObject({ createOpen: true, importMode: false });
  });

  it("opens nothing for a link without a nonce", async () => {
    Object.assign(route.query, { action: "add" });
    await mountPage();
    expect(state().createOpen).toBe(false);
  });
});
