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
//
// @vitest-environment jsdom
//
// Items are MVCC and the update endpoint replaces the whole row, so the write
// path is where this page can lose data silently. These pin what an edit must
// carry through, and the one-overlay-at-a-time rule between the detail drawer
// and the edit form.

import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGet = vi.fn();
const mockListItems = vi.fn();
const mockUpdateItem = vi.fn();
const mockAddItem = vi.fn();
const mockImportItems = vi.fn();
const mockRemoveItem = vi.fn();
const mockListExperiments = vi.fn();
const mockToast = vi.fn();
const mockConfirm = vi.fn();
const mockRouterPush = vi.fn();
const mockRouterBack = vi.fn();

vi.mock("@/services/llm-datasets.service", () => ({
  default: {
    get: (...args: any[]) => mockGet(...args),
    listItems: (...args: any[]) => mockListItems(...args),
    updateItem: (...args: any[]) => mockUpdateItem(...args),
    addItem: (...args: any[]) => mockAddItem(...args),
    importItems: (...args: any[]) => mockImportItems(...args),
    removeItem: (...args: any[]) => mockRemoveItem(...args),
  },
  DATASET_IMPORT_MAX_FILE_SIZE: 10 * 1024 * 1024,
  DATASET_ITEMS_MAX_PAGE_SIZE: 100,
}));

vi.mock("@/services/llm-experiments.service", () => ({
  default: { list: (...args: any[]) => mockListExperiments(...args), get: vi.fn() },
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockToast(...args),
}));

vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: (...args: any[]) => mockConfirm(...args) }),
}));

vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({ state: { selectedOrganization: { identifier: "test-org" } } })),
}));

vi.mock("vue-router", () => ({
  useRoute: vi.fn(() => ({ params: { id: "dataset-1" }, query: {} })),
  useRouter: vi.fn(() => ({ push: mockRouterPush, replace: vi.fn(), back: mockRouterBack })),
}));

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

vi.mock("@/lib/core/PageLayout/OPageLayout.vue", () => ({
  default: {
    name: "OPageLayout",
    props: ["back"],
    template: `<div class="o-page-layout">
      <button v-if="back" data-test="app-page-header-back" @click="back.onClick?.()" />
      <slot name="actions-overflow" /><slot name="actions" /><slot />
    </div>`,
  },
}));

vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: ["data", "columns", "loading"],
    emits: ["update:currentPage", "update:pageSize", "rowClick"],
    template: `<div class="o-table" :data-rows="(data || []).length"><div v-for="row in data" :key="row.id" class="o-row"><slot name="cell-tags" :row="row" /></div></div>`,
  },
}));

vi.mock("@/enterprise/components/AIObservability/DatasetItemDetail.vue", () => ({
  default: {
    name: "DatasetItemDetail",
    props: ["item", "datasetId"],
    emits: ["close", "edit", "delete"],
    template: `<div class="item-detail" :data-item="item.id" />`,
  },
}));

import { mount, flushPromises } from "@vue/test-utils";
import DatasetDetailPage from "./DatasetDetailPage.vue";

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: "item-1",
    rowId: "row-2",
    datasetId: "dataset-1",
    input: "why was my refund declined?",
    inputPreview: "why was my refund declined?",
    expectedOutput: "Beyond 30 days needs manual review.",
    rawInput: [{ role: "user", content: "why was my refund declined?" }],
    rawExpectedOutput: "Beyond 30 days needs manual review.",
    source: "annotation",
    tags: ["refund"],
    version: 2,
    metadata: { difficulty: "easy" },
    sourceRef: "trace-48",
    sourceSpanId: "span-9",
    reviewSubmissionId: null,
    importFilename: null,
    isDeleted: false,
    ...overrides,
  };
}

async function mountPage() {
  const wrapper = mount(DatasetDetailPage, {
    global: {
      stubs: {
        OButton: true,
        OTag: true,
        OTooltip: true,
        OSearchInput: true,
        ExperimentBrowser: true,
        OEmptyState: true,
        ODrawer: true,
        OForm: true,
        OFormTextarea: true,
        OFormTagInput: true,
        OFile: true,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  mockGet.mockReset().mockResolvedValue({ id: "dataset-1", name: "RAG regression set" });
  mockListItems
    .mockReset()
    .mockResolvedValue({ items: [item()], total: 1, from: 0, size: 20, hasMore: false });
  mockUpdateItem.mockReset().mockResolvedValue(item({ version: 3 }));
  mockAddItem.mockReset().mockResolvedValue(item());
  mockImportItems
    .mockReset()
    .mockResolvedValue({ filename: "goldens.csv", importedCount: 2, skippedCount: 1 });
  mockRemoveItem.mockReset().mockResolvedValue(undefined);
  mockListExperiments.mockReset().mockResolvedValue([]);
  mockToast.mockReset();
  mockConfirm.mockReset().mockResolvedValue(true);
});

describe("DatasetDetailPage navigation", () => {
  it("uses real browser back when there's history to pop, instead of the bare Datasets list", async () => {
    window.history.pushState({ back: "/previous" }, "", "/previous-fake-url");
    const wrapper = await mountPage();
    mockRouterPush.mockClear();

    await wrapper.get('[data-test="app-page-header-back"]').trigger("click");

    expect(mockRouterBack).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).not.toHaveBeenCalled();
    window.history.replaceState(null, "");
  });
});

describe("DatasetDetailPage experiments", () => {
  it("requests summarized experiments for this dataset", async () => {
    await mountPage();

    expect(mockListExperiments).toHaveBeenCalledWith("test-org", {
      includeSummary: true,
      datasetId: "dataset-1",
      signal: expect.any(AbortSignal),
    });
  });
});

describe("DatasetDetailPage playground", () => {
  it("opens the playground preset to this dataset", async () => {
    const wrapper = await mountPage();

    await wrapper.get('[data-test="ai-dataset-detail-try-playground"]').trigger("click");

    expect(mockRouterPush).toHaveBeenCalledWith({
      name: "aiPlayground",
      query: { org_identifier: "test-org", dataset: "dataset-1" },
    });
  });
});
describe("DatasetDetailPage item writes", () => {
  // The update endpoint replaces the row, so an edit that omits metadata wipes
  // the item's subset-filter dimensions.
  it("re-sends the item's metadata when only the answer changed", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    state.openEditItem(state.items[0]);
    await state.saveItem({
      input: state.items[0].input,
      expectedOutput: "a better answer",
      tags: ["refund"],
    });
    await flushPromises();

    expect(mockUpdateItem).toHaveBeenCalledWith("test-org", "dataset-1", "item-1", {
      // Untouched input goes back as the ORIGINAL structured value.
      input: state.items[0].rawInput,
      expectedOutput: "a better answer",
      metadata: { difficulty: "easy" },
      tags: ["refund"],
    });
  });

  it("sends no metadata when adding a brand-new item", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    state.openAddItem();
    await state.saveItem({ input: "q", expectedOutput: "a", tags: [] });
    await flushPromises();

    expect(mockAddItem).toHaveBeenCalledWith("test-org", "dataset-1", {
      input: "q",
      expectedOutput: "a",
      metadata: null,
      tags: [],
    });
  });

  it("adds a reference-free item without rewriting absence to an empty string", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    state.openAddItem();
    await state.saveItem({ input: "q", expectedOutput: "   ", tags: [] });
    await flushPromises();

    expect(mockAddItem).toHaveBeenCalledWith("test-org", "dataset-1", {
      input: "q",
      expectedOutput: undefined,
      metadata: null,
      tags: [],
    });
  });
});

describe("DatasetDetailPage CSV import", () => {
  it("offers CSV upload from the item-tab header", async () => {
    const wrapper = await mountPage();

    expect(wrapper.find('[data-test="ai-dataset-detail-upload-csv"]').exists()).toBe(true);
  });

  it("imports the selected CSV and refreshes the dataset", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;
    const file = new File(["input\nquestion"], "goldens.csv", { type: "text/csv" });

    state.importFile = file;
    await state.importCsv();
    await flushPromises();

    expect(mockImportItems).toHaveBeenCalledWith("test-org", "dataset-1", file);
    expect(mockListItems).toHaveBeenCalledTimes(2);
  });
});

describe("DatasetDetailPage item detail", () => {
  it("fits an item's tags on one line with a +N count, so a long tag list can't stretch the row", async () => {
    mockListItems.mockResolvedValue({
      items: [item({ tags: ["control", "difficulty:easy", "granularity:easy", "orca-bench"] })],
      total: 1,
      from: 0,
      size: 20,
      hasMore: false,
    });
    const wrapper = await mountPage();
    const fit = wrapper.findComponent({ name: "FitItems" });
    expect(fit.exists()).toBe(true);
    expect(fit.props("items")).toEqual([
      "control",
      "difficulty:easy",
      "granularity:easy",
      "orca-bench",
    ]);
  });

  it("opens the detail drawer for a clicked row", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    state.openItemDetail(state.items[0]);
    await flushPromises();

    expect(wrapper.find(".item-detail").attributes("data-item")).toBe("item-1");
  });

  // Only one overlay at a time — editing from the detail closes it and opens
  // the form, so the two drawers never stack.
  it("swaps the detail for the edit form", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    state.openItemDetail(state.items[0]);
    state.editFromDetail(state.items[0]);
    await flushPromises();

    expect(wrapper.find(".item-detail").exists()).toBe(false);
    expect(state.itemOpen).toBe(true);
    expect(state.editingItemId).toBe("item-1");
  });

  it("closes the detail once its item is deleted", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    state.openItemDetail(state.items[0]);
    await state.deleteFromDetail(state.items[0]);
    await flushPromises();

    expect(mockRemoveItem).toHaveBeenCalledWith("test-org", "dataset-1", "item-1");
    expect(wrapper.find(".item-detail").exists()).toBe(false);
  });

  it("leaves the detail open when the delete is cancelled", async () => {
    mockConfirm.mockResolvedValue(false);
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    state.openItemDetail(state.items[0]);
    await state.deleteFromDetail(state.items[0]);
    await flushPromises();

    expect(mockRemoveItem).not.toHaveBeenCalled();
    expect(wrapper.find(".item-detail").exists()).toBe(true);
  });

  it("asks to delete an item with a destructive confirm button", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    await state.deleteFromDetail(state.items[0]);
    await flushPromises();

    expect(mockConfirm).toHaveBeenCalledWith(
      expect.objectContaining({ confirmVariant: "destructive" }),
    );
  });
});
