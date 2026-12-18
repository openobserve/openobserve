import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGet, mockPost, mockPut, mockDelete } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPost: vi.fn(),
  mockPut: vi.fn(),
  mockDelete: vi.fn(),
}));

vi.mock("@/services/http", () => ({
  default: () => ({
    get: mockGet,
    post: mockPost,
    put: mockPut,
    delete: mockDelete,
  }),
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

import analytics from "@/services/product_analytics";
import llmQueuesService from "./llm-queues.service";

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
  mockPut.mockReset();
  mockDelete.mockReset();
  vi.mocked(analytics.track).mockClear();
});

describe("llmQueuesService queue and item contracts", () => {
  it("normalizes queue bindings returned by the backend", async () => {
    mockGet.mockResolvedValue({
      data: {
        list: [
          {
            id: "queue-1",
            orgId: "acme",
            name: "Safety",
            description: null,
            targetDatasetId: "dataset-1",
            targetDatasetName: "Golden answers",
            allowedRefTypes: ["trace"],
            reviewedCount: 3,
            totalCount: 8,
            scoreConfigs: [
              {
                rowId: "score-row-v2",
                entityId: "score-config-1",
                name: "faithfulness",
                version: 2,
                dataType: "numeric",
              },
            ],
            createdAt: 10,
            updatedAt: 20,
          },
        ],
      },
    });

    const queues = await llmQueuesService.list("acme");

    expect(mockGet).toHaveBeenCalledWith("/api/acme/annotation_queues");
    expect(queues[0]).toMatchObject({
      id: "queue-1",
      targetDatasetId: "dataset-1",
      targetDatasetName: "Golden answers",
      reviewedCount: 3,
      totalCount: 8,
      scoreConfigs: [
        {
          rowId: "score-row-v2",
          scoreConfigId: "score-config-1",
          version: 2,
          dataType: "numeric",
        },
      ],
    });
  });

  it("lists one queue's active items with the backend query parameter", async () => {
    mockGet.mockResolvedValue({
      data: {
        list: [
          {
            id: "item-1",
            queueId: "queue-1",
            refType: "trace",
            refId: "trace-1",
            refTraceStartTime: 1_700_000_000_000_000,
            inputPreview: "How do I rotate keys?",
            status: "pending",
            archivedAt: null,
            createdAt: 10,
            updatedAt: 10,
          },
          {
            id: "item-archived",
            queueId: "queue-1",
            refType: "trace",
            refId: "trace-2",
            refTraceStartTime: 1_700_000_000_000_000,
            status: "reviewed",
            archivedAt: 20,
            createdAt: 10,
            updatedAt: 20,
          },
        ],
      },
    });

    const items = await llmQueuesService.listItems("acme", "queue-1");

    expect(mockGet).toHaveBeenCalledWith("/api/acme/annotation_queues/items", {
      params: { queue_id: "queue-1" },
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "item-1",
      queueId: "queue-1",
      refTraceStartTime: 1_700_000_000_000_000,
      inputPreview: "How do I rotate keys?",
    });
  });
});

describe("llmQueuesService Workbench contracts", () => {
  it("hydrates item content and machine scores from the detail endpoint", async () => {
    mockGet.mockResolvedValue({
      data: {
        item: {
          id: "item-1",
          queueId: "queue-1",
          refType: "span",
          refId: "span-1",
          refTraceId: "trace-1",
          refTraceStartTime: 123,
          status: "pending",
          createdAt: 1,
          updatedAt: 1,
        },
        sourceStream: "otel_traces",
        content: {
          input: { question: "hello" },
          output: "world",
          trace: [{ trace_id: "trace-1" }],
        },
        machineScores: [
          {
            id: "score-1",
            name: "faithfulness",
            valueNumeric: 0.8,
            dataType: "numeric",
            sourceType: "llm_judge",
            timestamp: 456,
          },
        ],
        reviews: [
          {
            submissionId: "submission-1",
            reviewer: "reviewer@example.com",
            comments: null,
            submittedAt: 789,
            scores: [{ name: "faithfulness", value_numeric: 1 }],
          },
        ],
      },
    });

    const detail = await llmQueuesService.getItemDetail("acme", "queue-1", "item-1");

    expect(mockGet).toHaveBeenCalledWith("/api/acme/annotation_queues/queue-1/items/item-1");
    expect(detail.sourceStream).toBe("otel_traces");
    expect(detail.content.input).toEqual({ question: "hello" });
    expect(detail.machineScores[0]).toMatchObject({
      name: "faithfulness",
      value: 0.8,
      sourceType: "llm_judge",
    });
    expect(detail.reviews).toHaveLength(1);
    expect(detail.reviews[0]).toMatchObject({
      submissionId: "submission-1",
      scores: [{ name: "faithfulness", value: 1 }],
    });
  });

  it("normalizes authoritative prior review Scores", async () => {
    mockGet.mockResolvedValue({
      data: {
        list: [
          {
            submissionId: "submission-1",
            reviewer: "reviewer@example.com",
            comments: "looks good",
            submittedAt: 1_700_000_000_000_000,
            scores: [
              { name: "faithfulness", value_numeric: 0.9 },
              { name: "grounded", value_boolean: false },
            ],
          },
        ],
      },
    });

    const reviews = await llmQueuesService.listReviews("acme", "queue-1", "item-1");

    expect(mockGet).toHaveBeenCalledWith(
      "/api/acme/annotation_queues/queue-1/items/item-1/reviews",
    );
    expect(reviews[0].scores).toEqual([
      { name: "faithfulness", value: 0.9 },
      { name: "grounded", value: false },
    ]);
  });

  it("posts a complete N/N review to the item reviews endpoint", async () => {
    mockPost.mockResolvedValue({
      data: { annotationId: "submission-1", scoreIds: ["score-1"], annotatedAt: 123 },
    });
    const payload = {
      submissionId: "submission-1",
      sourceStream: "otel_traces",
      scores: [{ scoreConfigRowId: "row-1", value: true }],
      comments: "confirmed",
    };

    const result = await llmQueuesService.submitReview("acme", "queue-1", "item-1", payload);

    expect(mockPost).toHaveBeenCalledWith(
      "/api/acme/annotation_queues/queue-1/items/item-1/reviews",
      payload,
    );
    expect(result.annotationId).toBe("submission-1");
    expect(analytics.track).toHaveBeenCalledWith("llm_queue_review_submitted", {
      score_count: 1,
      has_comment: true,
    });
  });

  it("tracks a dataset push with whether a new item was created", async () => {
    mockPost.mockResolvedValue({ data: { created: true, item: { logicalId: "item-9" } } });

    await llmQueuesService.pushToDataset("acme", "queue-1", "item-1", {
      datasetId: "dataset-1",
      reviewSubmissionId: "submission-1",
      expectedOutput: "ok",
    });

    expect(analytics.track).toHaveBeenCalledWith("llm_queue_item_pushed_to_dataset", {
      created: true,
    });
  });
});

describe("llmQueuesService Score Config version contracts", () => {
  it("uses the catalog row for latest-only annotations without requesting versions", async () => {
    mockGet.mockResolvedValueOnce({
      data: {
        list: [
          {
            id: "row-v3",
            entityId: "config-1",
            version: 3,
            name: "quality",
            dataType: "numeric",
            numericRange: { min: 1, max: 5 },
          },
        ],
      },
    });
    const options = await llmQueuesService.listScoreConfigOptions("acme", { latestOnly: true });
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockGet).toHaveBeenCalledWith("/api/acme/score_configs");
    expect(options).toMatchObject([
      {
        id: "config-1",
        latestVersion: 3,
        versions: [3],
        versionDetails: { 3: { rowId: "row-v3", numericRange: { min: 1, max: 5 } } },
      },
    ]);
  });

  it("only requests history for catalog rows missing a version", async () => {
    mockGet
      .mockResolvedValueOnce({
        data: {
          list: [
            { id: "a1", entityId: "a", name: "A", version: 1 },
            { id: "b2", entityId: "b", name: "B" },
          ],
        },
      })
      .mockResolvedValueOnce({ data: { versions: [{ id: "b2", version: 2 }] } });
    const options = await llmQueuesService.listScoreConfigOptions("acme", { latestOnly: true });
    expect(mockGet).toHaveBeenCalledTimes(2);
    expect(mockGet).toHaveBeenLastCalledWith("/api/acme/score_configs/b/versions");
    expect(options.map((option) => option.latestVersion)).toEqual([1, 2]);
  });

  it("scopes version lookups to requested entityIds and skips versions already at latest", async () => {
    expect(await llmQueuesService.listScoreConfigOptions("acme", { entityIds: [] })).toEqual([]);
    expect(mockGet).not.toHaveBeenCalled();

    mockGet
      .mockResolvedValueOnce({
        data: {
          list: [
            { id: "a2", entityId: "a", name: "A", version: 2 },
            { id: "b3", entityId: "b", name: "B", version: 3 },
            { id: "c1", entityId: "c", name: "C", version: 1 },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: {
          versions: [
            { id: "b1", version: 1, name: "B" },
            { id: "b3", version: 3, name: "B" },
          ],
        },
      });
    const options = await llmQueuesService.listScoreConfigOptions("acme", {
      entityIds: ["a", "b"],
      versionsByEntity: { a: [2], b: [1] },
    });
    expect(mockGet).toHaveBeenCalledTimes(2);
    expect(mockGet).toHaveBeenLastCalledWith("/api/acme/score_configs/b/versions");
    expect(options.map((option) => option.id)).toEqual(["a", "b"]);
    expect(options[0].versions).toEqual([2]);
    expect(options[1].versions).toEqual([1, 3]);
  });

  it("loads version rows and creates a queue with physical row IDs", async () => {
    mockGet.mockImplementation((url: string) => {
      if (url === "/api/acme/score_configs") {
        return Promise.resolve({
          data: {
            list: [
              {
                id: "row-v2",
                entityId: "config-1",
                name: "faithfulness",
                version: 2,
                dataType: "numeric",
              },
            ],
          },
        });
      }
      return Promise.resolve({
        data: {
          versions: [
            {
              id: "row-v1",
              entityId: "config-1",
              name: "faithfulness",
              version: 1,
              dataType: "numeric",
              numericRange: { min: 0, max: 5 },
              healthyThreshold: { direction: "gte", value: 4 },
            },
            {
              id: "row-v2",
              entityId: "config-1",
              name: "faithfulness",
              version: 2,
              dataType: "numeric",
              numericRange: { min: 0, max: 1 },
            },
          ],
        },
      });
    });
    mockPost.mockResolvedValue({
      data: {
        id: "queue-1",
        name: "Review",
        scoreConfigs: [],
        allowedRefTypes: [],
      },
    });

    const options = await llmQueuesService.listScoreConfigOptions("acme");
    await llmQueuesService.create("acme", {
      name: "Review",
      scoreConfigs: [{ scoreConfigId: "config-1", version: 1 }],
    });

    expect(mockGet).toHaveBeenCalledWith("/api/acme/score_configs/config-1/versions");
    expect(analytics.track).toHaveBeenCalledWith("llm_queue_created", {
      score_config_count: 1,
      has_target_dataset: false,
    });
    expect(options[0]).toMatchObject({
      id: "config-1",
      versions: [1, 2],
      latestVersion: 2,
      versionDetails: {
        1: {
          rowId: "row-v1",
          numericRange: { min: 0, max: 5 },
          healthyThreshold: { direction: "gte", value: 4 },
        },
      },
    });
    expect(mockPost).toHaveBeenCalledWith("/api/acme/annotation_queues", {
      name: "Review",
      description: null,
      targetDatasetId: null,
      scoreConfigRowIds: ["row-v1"],
    });
  });
});

describe("llmQueuesService edit and delete contracts", () => {
  const current = [
    {
      rowId: "row-pinned",
      scoreConfigId: "config-gone",
      name: "tone",
      version: 3,
      dataType: "categorical" as const,
    },
  ];

  it("updates a queue against its current bindings, keeping a pinned version the catalog no longer lists", async () => {
    mockPut.mockResolvedValue({ data: { id: "queue-1", name: "Renamed", scoreConfigs: [] } });

    await llmQueuesService.update(
      "acme",
      "queue-1",
      {
        name: "Renamed",
        description: "",
        scoreConfigs: [{ scoreConfigId: "config-gone", version: 3 }],
      },
      current,
    );

    expect(mockPut).toHaveBeenCalledWith("/api/acme/annotation_queues/queue-1", {
      name: "Renamed",
      description: "",
      targetDatasetId: null,
      expectedScoreConfigRowIds: ["row-pinned"],
      scoreConfigRowIds: ["row-pinned"],
    });
  });

  it("refuses an update naming a version it cannot resolve", async () => {
    await expect(
      llmQueuesService.update(
        "acme",
        "queue-1",
        { name: "Q", scoreConfigs: [{ scoreConfigId: "config-gone", version: 4 }] },
        current,
      ),
    ).rejects.toThrow();
    expect(mockPut).not.toHaveBeenCalled();
  });

  it("deletes a queue", async () => {
    mockDelete.mockResolvedValue({ data: {} });

    await llmQueuesService.remove("acme", "queue-1");

    expect(mockDelete).toHaveBeenCalledWith("/api/acme/annotation_queues/queue-1");
  });

  it("removes items through the clear endpoint, which lets the same target be queued again", async () => {
    mockDelete.mockResolvedValue({ data: { clearedCount: 2 } });

    const cleared = await llmQueuesService.removeItems("acme", "queue-1", ["item-1", "item-2"]);

    expect(mockDelete).toHaveBeenCalledWith("/api/acme/annotation_queues/queue-1/items", {
      data: { itemIds: ["item-1", "item-2"] },
    });
    expect(cleared).toBe(2);
  });
});
