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
// Import Dataset is two writes behind one button (create, then CSV upload), so
// the order and what a failure of either half leaves on screen are pinned here.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockList = vi.fn();
const mockCreate = vi.fn();
const mockRemove = vi.fn();
const mockImportItems = vi.fn();
const mockToast = vi.fn();
const mockRouterPush = vi.fn();

vi.mock("@/services/llm-datasets.service", () => ({
  default: {
    list: (...args: unknown[]) => mockList(...args),
    create: (...args: unknown[]) => mockCreate(...args),
    update: vi.fn(),
    remove: (...args: unknown[]) => mockRemove(...args),
    importItems: (...args: unknown[]) => mockImportItems(...args),
  },
  DATASET_IMPORT_MAX_FILE_SIZE: 10 * 1024 * 1024,
  DATASET_ITEMS_MAX_PAGE_SIZE: 100,
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: unknown[]) => mockToast(...args),
}));

vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));

vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({ state: { selectedOrganization: { identifier: "test-org" } } })),
}));

vi.mock("vue-router", () => ({
  useRoute: vi.fn(() => ({ params: {}, query: {} })),
  useRouter: vi.fn(() => ({ push: mockRouterPush, replace: vi.fn(), back: vi.fn() })),
}));

vi.mock("vue-i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: ["data", "columns", "loading"],
    emits: ["rowClick"],
    template: `<div class="o-table" :data-rows="(data || []).length" />`,
  },
}));

import { DOMWrapper, mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import DatasetsPage from "./DatasetsPage.vue";

const DETAIL_ROUTE = {
  name: "aiDatasetDetail",
  params: { id: "dataset-9" },
  query: { org_identifier: "test-org" },
};
const DRAWER = '[data-test="ai-datasets-create-drawer"]';
const FILE_FIELD = '[data-test="ai-datasets-import-file"]';

const csv = (name: string) => new File(["input\nquestion"], name, { type: "text/csv" });

let wrapper: VueWrapper;

// The drawer portals to <body>, so nothing in it is reachable through the mount wrapper.
const page = () => new DOMWrapper(document.body);
const nameInput = () => page().get<HTMLInputElement>('[data-test="ai-datasets-create-name-field"]');

// TanStack Form runs schema validation behind a zero-delay timer, so a submit
// reaches the save handler only once timers have run.
async function settle() {
  await vi.advanceTimersByTimeAsync(0);
  await flushPromises();
}

async function openDrawer(button: "import" | "new") {
  wrapper = mount(DatasetsPage, { attachTo: document.body });
  await settle();
  await page().get(`[data-test="ai-datasets-${button}-btn"]`).trigger("click");
  await settle();
}

async function chooseFile(file: File) {
  const input = page().get(`${FILE_FIELD} input[type="file"]`);
  Object.defineProperty(input.element, "files", { value: [file], configurable: true });
  await input.trigger("change");
  await settle();
}

async function submit() {
  await page().get(`${DRAWER} [data-test="o-drawer-primary-btn"]`).trigger("click");
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  mockList.mockReset().mockResolvedValue([]);
  mockCreate.mockReset().mockResolvedValue({ id: "dataset-9", name: "goldens" });
  mockRemove.mockReset();
  mockImportItems
    .mockReset()
    .mockResolvedValue({ filename: "goldens.csv", importedCount: 2, skippedCount: 0 });
  mockToast.mockReset();
  mockRouterPush.mockReset();
});

afterEach(() => {
  wrapper?.unmount();
  vi.useRealTimers();
});

describe("DatasetsPage import dataset", () => {
  it("creates the dataset named after the file, uploads the file into it, then opens it", async () => {
    const created = Promise.withResolvers<{ id: string; name: string }>();
    const imported = Promise.withResolvers<Record<string, unknown>>();
    mockCreate.mockReturnValue(created.promise);
    mockImportItems.mockReturnValue(imported.promise);
    const file = csv("goldens.csv");
    await openDrawer("import");

    await chooseFile(file);
    await submit();

    expect(mockCreate).toHaveBeenCalledWith("test-org", {
      name: "goldens",
      description: null,
      tags: [],
    });
    expect(mockImportItems).not.toHaveBeenCalled();

    created.resolve({ id: "dataset-9", name: "goldens" });
    await settle();

    expect(mockImportItems).toHaveBeenCalledWith("test-org", "dataset-9", file);
    expect(mockRouterPush).not.toHaveBeenCalled();

    imported.resolve({ filename: "goldens.csv", importedCount: 2, skippedCount: 0 });
    await settle();

    expect(mockRouterPush).toHaveBeenCalledWith(DETAIL_ROUTE);
    expect(page().find(DRAWER).exists()).toBe(false);
  });

  // The dataset already exists when the upload fails; the detail page retries the CSV.
  it("keeps the created dataset and opens it when the upload is rejected", async () => {
    mockImportItems.mockRejectedValue(new Error("bad csv"));
    await openDrawer("import");

    await chooseFile(csv("goldens.csv"));
    await submit();

    expect(mockToast.mock.calls).toEqual([
      [{ variant: "error", message: "aiObservability.datasets.import.itemsError" }],
    ]);
    expect(mockRemove).not.toHaveBeenCalled();
    expect(mockRouterPush).toHaveBeenCalledWith(DETAIL_ROUTE);
  });

  it("uploads nothing and keeps the drawer open when the dataset cannot be created", async () => {
    mockCreate.mockRejectedValue(new Error("conflict"));
    await openDrawer("import");

    await chooseFile(csv("goldens.csv"));
    await submit();

    expect(mockToast.mock.calls).toEqual([
      [{ variant: "error", message: "aiObservability.datasets.create.error" }],
    ]);
    expect(mockImportItems).not.toHaveBeenCalled();
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(page().find(DRAWER).exists()).toBe(true);
  });

  it("marks the name as taken instead of a generic toast when the name is already in use", async () => {
    mockCreate.mockRejectedValue(
      Object.assign(new Error("conflict"), {
        response: { status: 409, data: { message: "A Dataset with this name already exists" } },
      }),
    );
    await openDrawer("import");

    await chooseFile(csv("goldens.csv"));
    await submit();

    expect(page().get('[data-test="ai-datasets-create-name-error"]').text()).toContain(
      "aiObservability.datasets.create.errors.nameInUse",
    );
    expect(mockToast).not.toHaveBeenCalled();
    expect(mockImportItems).not.toHaveBeenCalled();
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(page().find(DRAWER).exists()).toBe(true);
  });

  it("refuses Escape and the close button while the import runs", async () => {
    const imported = Promise.withResolvers<Record<string, unknown>>();
    mockImportItems.mockReturnValue(imported.promise);
    await openDrawer("import");

    await chooseFile(csv("goldens.csv"));
    await submit();
    expect(mockImportItems).toHaveBeenCalled();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await page().get(`${DRAWER} [data-test="o-drawer-close-btn"]`).trigger("click");
    await settle();
    expect(page().find(DRAWER).exists()).toBe(true);

    imported.resolve({ filename: "goldens.csv", importedCount: 2, skippedCount: 0 });
    await settle();

    expect(mockRouterPush).toHaveBeenCalledWith(DETAIL_ROUTE);
    expect(page().find(DRAWER).exists()).toBe(false);
  });

  it("reads the datasets list once more after an import, not twice", async () => {
    await openDrawer("import");
    await chooseFile(csv("goldens.csv"));
    const readsBefore = mockList.mock.calls.length;

    await submit();

    expect(mockRouterPush).toHaveBeenCalledWith(DETAIL_ROUTE);
    expect(mockList.mock.calls.length - readsBefore).toBe(1);
  });

  it("asks for a file instead of creating an empty dataset", async () => {
    await openDrawer("import");

    await nameInput().setValue("refund goldens");
    await submit();

    expect(mockCreate).not.toHaveBeenCalled();
    expect(page().get('[data-test="ai-datasets-import-file-error"]').text()).toContain(
      "aiObservability.datasets.import.errors.file",
    );
  });

  it("keeps a name the user typed before choosing a file", async () => {
    await openDrawer("import");

    await nameInput().setValue("refund goldens");
    await chooseFile(csv("goldens.csv"));

    expect(nameInput().element.value).toBe("refund goldens");
  });

  it("keeps a suggested name the user edited when another file is chosen", async () => {
    await openDrawer("import");

    await chooseFile(csv("goldens.csv"));
    await nameInput().setValue("goldens v2");
    await chooseFile(csv("regressions.csv"));

    expect(nameInput().element.value).toBe("goldens v2");
  });

  it("drops the suggested name when the file is removed or rejected", async () => {
    await openDrawer("import");

    await chooseFile(csv("goldens.csv"));
    await page().get('[data-test="o-file-chip-0-remove-btn"]').trigger("click");
    await settle();
    expect(nameInput().element.value).toBe("");

    await chooseFile(csv("goldens.csv"));
    await chooseFile(new File(["notes"], "notes.txt", { type: "text/plain" }));
    expect(nameInput().element.value).toBe("");
  });

  it("keeps a typed name when the file is removed", async () => {
    await openDrawer("import");

    await chooseFile(csv("goldens.csv"));
    await nameInput().setValue("refund goldens");
    await page().get('[data-test="o-file-chip-0-remove-btn"]').trigger("click");
    await settle();

    expect(nameInput().element.value).toBe("refund goldens");
  });

  it("renames an auto-filled dataset when a different file is chosen", async () => {
    await openDrawer("import");

    await chooseFile(csv("goldens.csv"));
    expect(nameInput().element.value).toBe("goldens");
    await chooseFile(csv("regressions.csv"));

    expect(nameInput().element.value).toBe("regressions");
  });
});

describe("DatasetsPage new dataset", () => {
  it("creates without a file field, an upload, or a jump to the detail page", async () => {
    await openDrawer("new");

    expect(page().find(FILE_FIELD).exists()).toBe(false);

    await nameInput().setValue("refund goldens");
    await submit();

    expect(mockCreate).toHaveBeenCalledWith("test-org", {
      name: "refund goldens",
      description: null,
      tags: [],
    });
    expect(mockImportItems).not.toHaveBeenCalled();
    expect(mockRouterPush).not.toHaveBeenCalled();
  });
});
