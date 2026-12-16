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

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGet, mockPost, mockPut, mockDelete } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPost: vi.fn(),
  mockPut: vi.fn(),
  mockDelete: vi.fn(),
}));

vi.mock("./product_analytics", () => ({ default: { track: vi.fn() } }));

vi.mock("@/services/http", () => ({
  default: () => ({
    get: mockGet,
    post: mockPost,
    put: mockPut,
    delete: mockDelete,
  }),
}));

import llmDatasetsService, { commonInputFields, inputFieldVariables } from "./llm-datasets.service";
import analytics from "./product_analytics";

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
  mockPut.mockReset();
  mockDelete.mockReset();
});

/** One row as the items API returns it (camelCase, JSON input/expectedOutput). */
function itemRow(overrides: Record<string, unknown> = {}) {
  return {
    rowId: "row-2",
    logicalId: "item-1",
    orgId: "acme",
    datasetId: "dataset-1",
    input: "is a refund allowed after 30 days?",
    expectedOutput: "No — beyond 30 days requires manual review.",
    globalVersion: 7,
    isDeleted: false,
    source: "annotation",
    sourceRef: "queue:refund/trace-48",
    tags: ["refund", "policy"],
    updatedBy: "sam@openobserve.ai",
    updatedAt: 1_700_000_000,
    ...overrides,
  };
}

describe("inputFieldVariables", () => {
  it("binds each templatable top-level field, rendered as the runner renders it", () => {
    expect(
      inputFieldVariables({
        question: "q",
        n: 2,
        meta: { a: 1 },
        input: "x",
        expected_output: "y",
        "bad-key": 1,
      }),
    ).toEqual({ question: "q", n: "2", meta: '{"a":1}' });
  });

  it("renders null as the literal the runner sends, not empty", () => {
    expect(inputFieldVariables({ context: null })).toEqual({ context: "null" });
  });

  it("binds no fields for a string, a messages array or null", () => {
    expect(inputFieldVariables("text")).toEqual({});
    expect(inputFieldVariables([{ role: "user", content: "x" }])).toEqual({});
    expect(inputFieldVariables(null)).toEqual({});
  });
});

describe("commonInputFields", () => {
  const rows = [{ rawInput: { question: "a", context: "b" } }, { rawInput: { question: "c" } }];

  it("offers only the fields every row has", () => {
    expect(commonInputFields(rows)).toEqual(["question"]);
  });

  it("offers nothing once any row's input is not an object, or with no rows", () => {
    expect(commonInputFields([...rows, { rawInput: "plain text" }])).toEqual([]);
    expect(commonInputFields([])).toEqual([]);
  });

  it("does not mistake an inherited property for a field a row lacks", () => {
    expect(
      commonInputFields([{ rawInput: { constructor: "a" } }, { rawInput: { other: "b" } }]),
    ).toEqual([]);
  });
});

describe("llmDatasetsService.listItems", () => {
  it("pages server-side and caps size at the API ceiling", async () => {
    mockGet.mockResolvedValue({ data: { list: [], total: 0, from: 0, size: 20, hasMore: false } });

    await llmDatasetsService.listItems("acme", "dataset-1", { from: 40, size: 500 });

    expect(mockGet).toHaveBeenCalledWith("/api/acme/datasets/dataset-1/items", {
      params: { from: 40, size: 100, includeDeleted: false },
    });
  });

  it("returns the page envelope with the rows normalized", async () => {
    mockGet.mockResolvedValue({
      data: { list: [itemRow()], total: 42, from: 0, size: 20, hasMore: true },
    });

    const page = await llmDatasetsService.listItems("acme", "dataset-1");

    expect(page).toMatchObject({ total: 42, from: 0, size: 20, hasMore: true });
    expect(page.items[0]).toMatchObject({
      // The LOGICAL id addresses the item; rowId is this one immutable version.
      id: "item-1",
      rowId: "row-2",
      datasetId: "dataset-1",
      source: "annotation",
      tags: ["refund", "policy"],
      version: 7,
      sourceRef: "queue:refund/trace-48",
      isDeleted: false,
    });
  });

  it("preserves a missing expected output as absence", async () => {
    mockGet.mockResolvedValue({
      data: { list: [itemRow({ expectedOutput: null })] },
    });

    const [item] = (await llmDatasetsService.listItems("acme", "dataset-1")).items;

    expect(item.expectedOutput).toBeNull();
    expect(item.rawExpectedOutput).toBeNull();
  });

  it("flattens a structured input for display but keeps the original value", async () => {
    const input = [{ role: "user", content: "hello" }];
    mockGet.mockResolvedValue({ data: { list: [itemRow({ input })] } });

    const [item] = (await llmDatasetsService.listItems("acme", "dataset-1")).items;

    // The stored payload is preserved verbatim for editing and re-sending...
    expect(item.input).toBe('[{"role":"user","content":"hello"}]');
    expect(item.rawInput).toEqual(input);
    // ...while the table shows just the content of a single message.
    expect(item.inputPreview).toBe("hello");
  });

  it("keeps roles in the preview once a conversation has more than one message", async () => {
    mockGet.mockResolvedValue({
      data: {
        list: [
          itemRow({
            input: [
              { role: "system", content: "be terse" },
              { role: "user", content: "hello" },
            ],
          }),
        ],
      },
    });

    const [item] = (await llmDatasetsService.listItems("acme", "dataset-1")).items;

    expect(item.inputPreview).toBe("system: be terse\nuser: hello");
  });

  it("falls back to the raw JSON when the payload is not a message list", async () => {
    mockGet.mockResolvedValue({ data: { list: [itemRow({ input: { foo: "bar" } })] } });

    const [item] = (await llmDatasetsService.listItems("acme", "dataset-1")).items;

    expect(item.inputPreview).toBe('{"foo":"bar"}');
  });

  // An annotation push writes BOTH a trace ref and a review submission, so each
  // lineage pointer is kept separately rather than folded into one field.
  it("keeps every lineage pointer separately", async () => {
    mockGet.mockResolvedValue({
      data: {
        list: [
          itemRow({
            sourceSpanId: "span-7",
            reviewSubmissionId: "sub-9",
            importFilename: "a.csv",
          }),
        ],
      },
    });

    const [item] = (await llmDatasetsService.listItems("acme", "dataset-1")).items;

    expect(item).toMatchObject({
      sourceRef: "queue:refund/trace-48",
      sourceSpanId: "span-7",
      reviewSubmissionId: "sub-9",
      importFilename: "a.csv",
    });
  });

  it("carries the item's metadata through, and drops a non-object value", async () => {
    mockGet.mockResolvedValue({
      data: {
        list: [itemRow({ metadata: { difficulty: "easy" } }), itemRow({ metadata: "nope" })],
      },
    });

    const { items } = await llmDatasetsService.listItems("acme", "dataset-1");

    expect(items[0].metadata).toEqual({ difficulty: "easy" });
    expect(items[1].metadata).toBeNull();
  });
});

describe("llmDatasetsService item writes", () => {
  it("adds an item through the manual entry point", async () => {
    mockPost.mockResolvedValue({ data: { created: true, item: itemRow() } });

    const item = await llmDatasetsService.addItem("acme", "dataset-1", {
      input: "question",
      expectedOutput: "answer",
      tags: ["refund"],
    });

    expect(mockPost).toHaveBeenCalledWith("/api/acme/datasets/dataset-1/items", {
      entryPoint: "manual",
      input: "question",
      expectedOutput: "answer",
      metadata: null,
      tags: ["refund"],
    });
    // The push response wraps the row in { created, item }.
    expect(item.id).toBe("item-1");
  });

  it("omits expectedOutput when adding a reference-free item", async () => {
    mockPost.mockResolvedValue({
      data: { created: true, item: itemRow({ expectedOutput: null }) },
    });

    const item = await llmDatasetsService.addItem("acme", "dataset-1", {
      input: "question",
    });

    expect(mockPost).toHaveBeenCalledWith("/api/acme/datasets/dataset-1/items", {
      entryPoint: "manual",
      input: "question",
      metadata: null,
      tags: [],
    });
    expect(item.expectedOutput).toBeNull();
  });

  it("updates an item by its LOGICAL id and sends tags", async () => {
    mockPut.mockResolvedValue({ data: itemRow({ globalVersion: 8 }) });

    const item = await llmDatasetsService.updateItem("acme", "dataset-1", "item-1", {
      input: "question",
      expectedOutput: "better answer",
      tags: ["refund", "policy"],
    });

    expect(mockPut).toHaveBeenCalledWith("/api/acme/datasets/dataset-1/items/item-1", {
      input: "question",
      expectedOutput: "better answer",
      metadata: null,
      tags: ["refund", "policy"],
    });
    expect(item.version).toBe(8);
  });

  it("re-sends a structured value untouched when only the answer changed", async () => {
    mockPut.mockResolvedValue({ data: itemRow() });
    const structuredInput = [{ role: "user", content: "hello" }];

    await llmDatasetsService.updateItem("acme", "dataset-1", "item-1", {
      input: structuredInput,
      expectedOutput: "new answer",
      tags: [],
    });

    expect(mockPut.mock.calls[0][1].input).toEqual(structuredInput);
  });

  it("soft-deletes an item by its logical id", async () => {
    mockDelete.mockResolvedValue({ data: itemRow({ isDeleted: true }) });

    await llmDatasetsService.removeItem("acme", "dataset-1", "item-1");

    expect(mockDelete).toHaveBeenCalledWith("/api/acme/datasets/dataset-1/items/item-1");
  });
});

describe("llmDatasetsService.importItems", () => {
  it("uploads the CSV in the backend's multipart file field", async () => {
    mockPost.mockResolvedValue({
      data: { filename: "goldens.csv", imported_count: 2, skipped_count: 1 },
    });
    const file = new File(["input,expected_output\nquestion,answer"], "goldens.csv", {
      type: "text/csv",
    });

    const result = await llmDatasetsService.importItems("acme", "dataset-1", file);

    expect(mockPost).toHaveBeenCalledWith(
      "/api/acme/datasets/dataset-1/items/import",
      expect.any(FormData),
      { headers: { "Content-Type": "multipart/form-data" } },
    );
    expect((mockPost.mock.calls[0][1] as FormData).get("file")).toBe(file);
    expect(result).toEqual({ filename: "goldens.csv", importedCount: 2, skippedCount: 1 });
  });
});

describe("llmDatasetsService.getItemVersions", () => {
  it("returns every immutable version of one logical item", async () => {
    mockGet.mockResolvedValue({
      data: {
        list: [
          itemRow({ rowId: "row-v1", globalVersion: 1, expectedOutput: "old answer" }),
          itemRow({ rowId: "row-v2", globalVersion: 3, expectedOutput: "new answer" }),
        ],
      },
    });

    const versions = await llmDatasetsService.getItemVersions("acme", "dataset-1", "item-1");

    expect(mockGet).toHaveBeenCalledWith("/api/acme/datasets/dataset-1/items/item-1");
    expect(versions.map(({ rowId, id, version }) => ({ rowId, id, version }))).toEqual([
      { rowId: "row-v1", id: "item-1", version: 1 },
      { rowId: "row-v2", id: "item-1", version: 3 },
    ]);
  });
});

describe("llmDatasetsService.list", () => {
  it("carries the server-derived aggregates through onto each row", async () => {
    mockGet.mockResolvedValue({
      data: {
        list: [
          {
            id: "dataset-1",
            orgId: "acme",
            name: "Goldens",
            description: null,
            tags: ["rag"],
            // 46 stored revisions collapse to 29 live items server-side, so the
            // count is deliberately unrelated to the version.
            globalVersion: 46,
            itemCount: 29,
            sources: { trace: 4, annotation: 5, manual: 20 },
          },
        ],
      },
    });

    const [dataset] = await llmDatasetsService.list("acme");

    expect(mockGet).toHaveBeenCalledWith("/api/acme/datasets", { signal: undefined });
    expect(dataset.itemCount).toBe(29);
    expect(dataset.sources).toEqual({ trace: 4, annotation: 5, manual: 20 });
    expect(dataset.globalVersion).toBe(46);
  });

  it("shows zeroes rather than blanks when a row omits the aggregates", async () => {
    mockGet.mockResolvedValue({ data: { list: [{ id: "dataset-1", name: "Goldens" }] } });

    const [dataset] = await llmDatasetsService.list("acme");

    expect(dataset.itemCount).toBe(0);
    expect(dataset.sources).toEqual({ trace: 0, annotation: 0, manual: 0 });
  });
});

describe("llmDatasetsService dataset writes", () => {
  it("sends dataset-level tags on create", async () => {
    mockPost.mockResolvedValue({ data: { id: "dataset-1", name: "Goldens", tags: ["rag"] } });

    const dataset = await llmDatasetsService.create("acme", {
      name: "Goldens",
      description: null,
      tags: ["rag"],
    });

    expect(mockPost).toHaveBeenCalledWith("/api/acme/datasets", {
      name: "Goldens",
      description: null,
      tags: ["rag"],
    });
    expect(dataset.tags).toEqual(["rag"]);
  });

  it("sends an empty tag array on update so tags can be cleared", async () => {
    mockPut.mockResolvedValue({ data: { id: "dataset-1", name: "Goldens", tags: [] } });

    await llmDatasetsService.update("acme", "dataset-1", { name: "Goldens" });

    expect(mockPut).toHaveBeenCalledWith("/api/acme/datasets/dataset-1", {
      name: "Goldens",
      description: null,
      tags: [],
    });
  });
});

describe("create() analytics", () => {
  beforeEach(() => vi.mocked(analytics.track).mockClear());

  it("tracks llm_dataset_created once the server confirms", async () => {
    mockPost.mockResolvedValue({ data: { id: "dataset-1", name: "d" } });
    await llmDatasetsService.create("acme", { name: "d" });
    expect(analytics.track).toHaveBeenCalledWith("llm_dataset_created");
  });

  it("does not track when the create is rejected", async () => {
    mockPost.mockRejectedValue(new Error("boom"));
    await expect(llmDatasetsService.create("acme", { name: "d" })).rejects.toThrow("boom");
    expect(analytics.track).not.toHaveBeenCalled();
  });
});
