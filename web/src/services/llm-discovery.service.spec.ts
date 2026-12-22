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

const { mockGet, mockPost } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPost: vi.fn(),
}));

vi.mock("@/services/http", () => ({
  default: () => ({
    get: mockGet,
    post: mockPost,
  }),
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

import { AxiosError, type AxiosResponse } from "axios";
import analytics from "@/services/product_analytics";
import llmDiscoveryService, { DISCOVERY_MAX_PAGE_SIZE } from "./llm-discovery.service";

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
  vi.mocked(analytics.track).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function response(item: Record<string, unknown>) {
  return {
    data: {
      list: [item],
      total: 42,
      scopeTotals: { span: 216, trace: 42, session: 11 },
      from: 0,
      size: 20,
      hasMore: true,
    },
  };
}

const relevanceIssue = {
  scoreConfigId: "cfg-entity-1",
  scoreConfigName: "Relevance",
  scoreConfigVersion: "3",
  value: 0.2,
  healthy: { kind: "numeric", direction: "gte", value: 0.7 },
  sourceType: "llm_judge",
  evaluatorTraceId: "judge-1",
  timestamp: 1_760_000_000_000_000,
};

describe("llmDiscoveryService.search", () => {
  it("sends the documented query params and caps size at the API ceiling", async () => {
    mockGet.mockResolvedValue({ data: { list: [] } });

    await llmDiscoveryService.search("acme", {
      scope: "span",
      startTime: 10,
      endTime: 20,
      from: 40,
      size: 500,
      queueStatus: "reviewed",
    });

    expect(mockGet).toHaveBeenCalledWith("/api/acme/discovery", {
      params: {
        scope: "span",
        queue_status: "reviewed",
        start_time: 10,
        end_time: 20,
        from: 40,
        size: 100,
      },
    });
  });

  it("defaults the queue filter to the triage backlog", async () => {
    mockGet.mockResolvedValue({ data: { list: [] } });

    await llmDiscoveryService.search("acme", { scope: "trace", startTime: 1, endTime: 2 });

    expect(mockGet.mock.calls[0][1].params.queue_status).toBe("not_enqueued");
  });

  it("returns scope totals and paging state alongside the rows", async () => {
    mockGet.mockResolvedValue(response({ targetId: "trace-1", scope: "trace" }));

    const result = await llmDiscoveryService.search("acme", {
      scope: "trace",
      startTime: 1,
      endTime: 2,
    });

    expect(result.total).toBe(42);
    expect(result.scopeTotals).toEqual({ span: 216, trace: 42, session: 11 });
    expect(result.hasMore).toBe(true);
  });

  it("folds a trace row's context into the flat shape", async () => {
    mockGet.mockResolvedValue(
      response({
        scope: "trace",
        targetId: "trace-1",
        traceId: "trace-1",
        refTimestamp: 1_700_000_000_000_000,
        sourceStream: "default",
        quality: "multiple",
        issueCount: 2,
        context: {
          input: "why was my refund declined?",
          serviceName: "support-api",
          operationName: "gen_ai.chat.completions deepseek-v4-pro",
          genAiOperationName: "chat",
          spanKind: "INTERNAL",
        },
        queues: [],
      }),
    );

    const [item] = (
      await llmDiscoveryService.search("acme", { scope: "trace", startTime: 1, endTime: 2 })
    ).items;

    expect(item).toMatchObject({
      targetId: "trace-1",
      input: "why was my refund declined?",
      serviceName: "support-api",
      operationName: "gen_ai.chat.completions deepseek-v4-pro",
      genAiOperationName: "chat",
      spanKind: "INTERNAL",
      quality: "multiple",
      issueCount: 2,
      inQueue: false,
    });
  });

  it("maps the failing score and its live healthy rule without exposing extra fields", async () => {
    mockGet.mockResolvedValue(
      response({ issues: [{ ...relevanceIssue, reasoning: "not part of the row" }] }),
    );

    const [item] = (
      await llmDiscoveryService.search("acme", { scope: "trace", startTime: 1, endTime: 2 })
    ).items;

    expect(item.issues).toEqual([relevanceIssue]);
  });

  it("keeps the valid issues and warns once about the malformed ones", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tone = {
      ...relevanceIssue,
      scoreConfigId: "cfg-tone",
      scoreConfigName: "Tone",
      value: "poor",
      healthy: { kind: "categorical", categories: ["good"] },
    };
    mockGet.mockResolvedValue(
      response({
        targetId: "trace-1",
        issues: [
          relevanceIssue,
          { ...relevanceIssue, sourceType: "human" },
          { ...relevanceIssue, healthy: { kind: "numeric", direction: "gte", value: null } },
          tone,
        ],
      }),
    );

    const [item] = (
      await llmDiscoveryService.search("acme", { scope: "trace", startTime: 1, endTime: 2 })
    ).items;

    expect(item.issues).toEqual([relevanceIssue, tone]);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain("Dropped 2");
    expect(warn.mock.calls[0][0]).toContain("trace-1");
  });

  it("falls back to no issue details, with a warning, when every issue is malformed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockGet.mockResolvedValue(response({ issues: [null, { value: 0.2 }] }));

    const [item] = (
      await llmDiscoveryService.search("acme", { scope: "trace", startTime: 1, endTime: 2 })
    ).items;

    expect(item.issues).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each([
    { label: "missing", issues: undefined },
    { label: "not an array", issues: { kind: "numeric" } },
  ])("falls back to no issue details if the list is $label", async ({ issues }) => {
    mockGet.mockResolvedValue(response(issues === undefined ? {} : { issues }));

    const [item] = (
      await llmDiscoveryService.search("acme", { scope: "trace", startTime: 1, endTime: 2 })
    ).items;

    expect(item.issues).toEqual([]);
  });

  it("folds a span row's context (kind + duration, no service)", async () => {
    mockGet.mockResolvedValue(
      response({
        scope: "span",
        targetId: "span-9",
        traceId: "trace-1",
        context: {
          input: "retrieve policy docs",
          operationName: "retriever.query",
          genAiOperationName: "execute_tool",
          spanKind: "CLIENT",
          duration: 148_000,
        },
      }),
    );

    const [item] = (
      await llmDiscoveryService.search("acme", { scope: "span", startTime: 1, endTime: 2 })
    ).items;

    expect(item).toMatchObject({
      targetId: "span-9",
      operationName: "retriever.query",
      genAiOperationName: "execute_tool",
      spanKind: "CLIENT",
      durationUs: 148_000,
      serviceName: "",
    });
  });

  it("folds a session row's context including agent parameters", async () => {
    mockGet.mockResolvedValue(
      response({
        scope: "session",
        targetId: "session-3",
        context: {
          input: "hi, I need help",
          sessionId: "session-3",
          userEmail: "user@acme.io",
          traceCount: 7,
          duration: 9_000_000,
          agentParameters: { name: "support-agent", id: "agent-1", version: "3" },
        },
      }),
    );

    const [item] = (
      await llmDiscoveryService.search("acme", { scope: "session", startTime: 1, endTime: 2 })
    ).items;

    expect(item).toMatchObject({
      sessionId: "session-3",
      userEmail: "user@acme.io",
      traceCount: 7,
      durationUs: 9_000_000,
      agentName: "support-agent",
    });
  });

  it("stringifies a JSON input payload and survives a missing context", async () => {
    mockGet.mockResolvedValue(
      response({
        scope: "trace",
        targetId: "trace-2",
        context: { input: [{ role: "user", content: "hello" }] },
      }),
    );

    const [withJson] = (
      await llmDiscoveryService.search("acme", { scope: "trace", startTime: 1, endTime: 2 })
    ).items;
    expect(withJson.input).toBe('[{"role":"user","content":"hello"}]');

    mockGet.mockResolvedValue(response({ scope: "trace", targetId: "trace-3" }));
    const [withoutContext] = (
      await llmDiscoveryService.search("acme", { scope: "trace", startTime: 1, endTime: 2 })
    ).items;
    expect(withoutContext).toMatchObject({
      targetId: "trace-3",
      input: "",
      serviceName: "",
      durationUs: null,
      agentName: null,
    });
  });

  it("keeps only pending/reviewed memberships and derives inQueue", async () => {
    mockGet.mockResolvedValue(
      response({
        scope: "trace",
        targetId: "trace-4",
        queues: [
          { queueId: "q1", queueName: "Safety", status: "pending" },
          { queueId: "q2", queueName: null, status: "reviewed" },
          { queueId: "q3", queueName: "Legacy", status: "in_review" },
          { queueName: "no id", status: "pending" },
        ],
      }),
    );

    const [item] = (
      await llmDiscoveryService.search("acme", { scope: "trace", startTime: 1, endTime: 2 })
    ).items;

    expect(item.queues).toEqual([
      { queueId: "q1", queueName: "Safety", status: "pending" },
      { queueId: "q2", queueName: null, status: "reviewed" },
    ]);
    expect(item.inQueue).toBe(true);
  });
});

/** The rejection axios raises for an HTTP error answer. */
function httpError(status: number, data: unknown = "") {
  return new AxiosError("failed", undefined, undefined, undefined, {
    status,
    data,
  } as AxiosResponse);
}

const traceRefs = (...ids: string[]) =>
  ids.map((targetId, i) => ({
    scope: "trace" as const,
    targetId,
    traceId: null,
    refTimestamp: i + 1,
  }));

const ITEMS_URL = "/api/acme/annotation_queues/queue-1/items";

describe("llmDiscoveryService.addToQueue", () => {
  it("adds one item through the single-item endpoint, which every server has", async () => {
    mockPost.mockResolvedValue({ data: { id: "item-1" } });

    const result = await llmDiscoveryService.addToQueue("acme", "queue-1", traceRefs("t1"));

    expect(result).toEqual({ enqueued: 1, skipped: 0, errors: [] });
    expect(mockPost.mock.calls).toEqual([
      [ITEMS_URL, { refType: "trace", refId: "t1", refTraceId: undefined, refTraceStartTime: 1 }],
    ]);
  });

  it("leaves the trace out for a session, which the server refuses to take with one", async () => {
    mockPost.mockResolvedValue({ data: { id: "item-1" } });
    const session = { ...traceRefs("s1")[0], scope: "session" as const, traceId: "trace-1" };

    await llmDiscoveryService.addToQueue("acme", "queue-1", [session]);

    expect(mockPost.mock.calls[0][1]).toEqual({
      refType: "session",
      refId: "s1",
      refTraceStartTime: 1,
    });
  });

  it("counts a single conflict as already queued and passes other failures on", async () => {
    mockPost.mockRejectedValueOnce(httpError(409, { message: "already queued" }));
    await expect(
      llmDiscoveryService.addToQueue("acme", "queue-1", traceRefs("t1")),
    ).resolves.toEqual({ enqueued: 0, skipped: 1, errors: [] });

    mockPost.mockRejectedValueOnce(httpError(403));
    await expect(
      llmDiscoveryService.addToQueue("acme", "queue-1", traceRefs("t1")),
    ).rejects.toThrow("failed");
    expect(analytics.track).not.toHaveBeenCalled();
  });

  it.each([
    ["405", httpError(405)],
    ["an empty 404", httpError(404)],
  ])("adds items one by one when the batch route answers %s", async (_, missing) => {
    mockPost.mockImplementation((url: string, body: { refId: string }) => {
      if (url === `${ITEMS_URL}/batch`) return Promise.reject(missing);
      if (body.refId === "known") return Promise.reject(httpError(409));
      if (body.refId === "denied") return Promise.reject(httpError(403));
      return Promise.resolve({ data: {} });
    });

    const items = traceRefs("new", "known", "denied");
    const result = await llmDiscoveryService.addToQueue("acme", "queue-1", items);

    expect(result).toMatchObject({
      enqueued: 1,
      skipped: 1,
      errors: [{ index: 2, refType: "trace", refId: "denied", status: 403 }],
    });
    expect(mockPost.mock.calls.map(([url]) => url)).toEqual([
      `${ITEMS_URL}/batch`,
      ITEMS_URL,
      ITEMS_URL,
      ITEMS_URL,
    ]);
    expect(analytics.track).toHaveBeenCalledWith("llm_discovery_items_queued", { count: 1 });
  });

  it.each([
    ["a missing queue", httpError(404, { code: 404, message: "Annotation Queue not found" })],
    ["a refusal", httpError(403)],
    ["a server failure", httpError(500)],
    ["a lost connection", new AxiosError("failed")],
  ])("does not retry a batch one by one after %s", async (_, error) => {
    mockPost.mockRejectedValue(error);
    await expect(
      llmDiscoveryService.addToQueue("acme", "queue-1", traceRefs("a", "b")),
    ).rejects.toBe(error);
    expect(mockPost).toHaveBeenCalledTimes(1);
  });

  it("posts one batch request for N items", async () => {
    mockPost.mockResolvedValue({ data: { enqueued: 2, skipped: 0, errors: [] } });

    const result = await llmDiscoveryService.addToQueue("acme", "queue-1", [
      { scope: "span", targetId: "span-1", traceId: "trace-1", refTimestamp: 100 },
      { scope: "trace", targetId: "trace-2", traceId: null, refTimestamp: 200 },
    ]);

    expect(result).toEqual({ enqueued: 2, skipped: 0, errors: [] });
    expect(analytics.track).toHaveBeenCalledWith("llm_discovery_items_queued", { count: 2 });
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledWith("/api/acme/annotation_queues/queue-1/items/batch", {
      items: [
        {
          refType: "span",
          refId: "span-1",
          refTraceId: "trace-1",
          refTraceStartTime: 100,
        },
        {
          refType: "trace",
          refId: "trace-2",
          refTraceId: undefined,
          refTraceStartTime: 200,
        },
      ],
    });
  });

  it("sends the largest page selection in one request", async () => {
    mockPost.mockResolvedValue({ data: { enqueued: 60, skipped: 40, errors: [] } });
    const items = Array.from({ length: DISCOVERY_MAX_PAGE_SIZE }, (_, i) => ({
      scope: "trace" as const,
      targetId: `trace-${i}`,
      traceId: null,
      refTimestamp: i + 1,
    }));

    const result = await llmDiscoveryService.addToQueue("acme", "queue-1", items);

    expect(result).toEqual({ enqueued: 60, skipped: 40, errors: [] });
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].items).toHaveLength(DISCOVERY_MAX_PAGE_SIZE);
    expect(analytics.track).toHaveBeenCalledWith("llm_discovery_items_queued", { count: 60 });
  });

  it("rejects empty, count-mismatched, out-of-range, or duplicate-index batch responses", async () => {
    const twoItems = [
      { scope: "trace" as const, targetId: "trace-1", traceId: null, refTimestamp: 100 },
      { scope: "trace" as const, targetId: "trace-2", traceId: null, refTimestamp: 200 },
    ];
    for (const badData of [
      {},
      { enqueued: 1, skipped: 0, errors: [] },
      {
        enqueued: 0,
        skipped: 0,
        errors: [
          { index: 0, refType: "trace", refId: "trace-1", status: 400, error: "bad" },
          { index: 0, refType: "trace", refId: "trace-1", status: 400, error: "dup" },
        ],
      },
      {
        enqueued: 1,
        skipped: 0,
        errors: [{ index: 2, refType: "trace", refId: "trace-2", status: 400, error: "oob" }],
      },
    ]) {
      mockPost.mockResolvedValueOnce({ data: badData });
      await expect(llmDiscoveryService.addToQueue("acme", "queue-1", twoItems)).rejects.toThrow(
        "Malformed batch enqueue response",
      );
    }
    expect(analytics.track).not.toHaveBeenCalled();
  });
});
