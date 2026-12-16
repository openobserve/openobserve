import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import stream from "@/services/streaming_search";
import http from "@/services/http";
import config from "@/aws-exports";

vi.mock("@/services/http", () => ({
  default: vi.fn(() => ({
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  })),
}));

vi.mock("@/utils/zincutils", () => ({
  generateTraceContext: vi.fn(() => ({
    traceId: "generated-trace-id-abc",
    spanId: "span-1",
  })),
}));

import { generateTraceContext } from "@/utils/zincutils";

describe("streaming_search service", () => {
  let mockHttpInstance: any;
  const originalWindow = global.window;

  beforeEach(() => {
    vi.clearAllMocks();
    mockHttpInstance = {
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    };
    (http as any).mockReturnValue(mockHttpInstance);

    global.window = {
      ...originalWindow,
      use_cache: true,
    } as any;
  });

  afterEach(() => {
    global.window = originalWindow;
  });

  describe("search", () => {
    it("should make POST request with correct URL and query payload", async () => {
      const query = { sql: "SELECT * FROM logs" };
      mockHttpInstance.post.mockResolvedValue({ data: {} });

      await stream.search({
        org_identifier: "test-org",
        query,
        page_type: "logs",
        traceId: "trace-s-1",
      });

      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        "/api/test-org/_search_stream?type=logs&search_type=ui&use_cache=true&trace_id=trace-s-1&clear_cache=false",
        query,
      );
    });

    it("should include clear_cache=true in URL when clear_cache is true", async () => {
      const query = { sql: "SELECT * FROM logs" };
      mockHttpInstance.post.mockResolvedValue({ data: {} });

      await stream.search({
        org_identifier: "test-org",
        query,
        page_type: "logs",
        traceId: "trace-s-2",
        clear_cache: true,
      });

      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        "/api/test-org/_search_stream?type=logs&search_type=ui&use_cache=true&trace_id=trace-s-2&clear_cache=true",
        query,
      );
    });

    it("should send the trace id in a traceparent header, which is where cancel looks it up", async () => {
      mockHttpInstance.post.mockResolvedValue({ data: {} });

      await stream.search({
        org_identifier: "test-org",
        query: {},
        page_type: "logs",
        traceId: "trace-s-5",
      });

      expect(http).toHaveBeenCalledWith({ headers: { traceparent: "00-trace-s-5-span-1-01" } });
    });

    it("should generate traceId when not provided", async () => {
      const query = { sql: "SELECT * FROM logs" };
      mockHttpInstance.post.mockResolvedValue({ data: {} });

      await stream.search({
        org_identifier: "test-org",
        query,
        page_type: "logs",
      });

      expect(generateTraceContext).toHaveBeenCalled();
      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        expect.stringContaining("trace_id=generated-trace-id-abc"),
        query,
      );
    });

    it("should use provided search_type", async () => {
      const query = { sql: "SELECT * FROM metrics" };
      mockHttpInstance.post.mockResolvedValue({ data: {} });

      await stream.search({
        org_identifier: "test-org",
        query,
        page_type: "metrics",
        search_type: "api",
        traceId: "trace-s-3",
      });

      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        expect.stringContaining("search_type=api"),
        query,
      );
    });

    it("should use use_cache=false from window", async () => {
      (global.window as any).use_cache = false;
      const query = { sql: "SELECT * FROM logs" };
      mockHttpInstance.post.mockResolvedValue({ data: {} });

      await stream.search({
        org_identifier: "test-org",
        query,
        page_type: "logs",
        traceId: "trace-s-4",
      });

      expect(mockHttpInstance.post).toHaveBeenCalledWith(
        expect.stringContaining("use_cache=false"),
        query,
      );
    });

    it("should propagate errors", async () => {
      mockHttpInstance.post.mockRejectedValue(new Error("Search failed"));

      await expect(
        stream.search({
          org_identifier: "test-org",
          query: {},
          page_type: "logs",
          traceId: "trace-err",
        }),
      ).rejects.toThrow("Search failed");
    });
  });

  describe("cancelStream", () => {
    const edition = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };

    beforeEach(() => {
      Object.assign(config, { isEnterprise: "true", isCloud: "false" });
    });

    afterEach(() => {
      Object.assign(config, edition);
    });

    it("sends the cancel on a cloud-only build", async () => {
      Object.assign(config, { isEnterprise: "false", isCloud: "true" });
      mockHttpInstance.put.mockResolvedValue({ data: {} });

      await stream.cancelStream({ org_identifier: "test-org", traceId: "trace-cloud" });

      expect(mockHttpInstance.put).toHaveBeenCalledWith("/api/test-org/query_manager/cancel", [
        { trace_id: "trace-cloud", org_id: "test-org" },
      ]);
    });

    it("rejects without a request on OSS", async () => {
      Object.assign(config, { isEnterprise: "false", isCloud: "false" });

      await expect(
        stream.cancelStream({ org_identifier: "test-org", traceId: "trace-oss" }),
      ).rejects.toThrow();
      expect(mockHttpInstance.put).not.toHaveBeenCalled();
    });

    it("should make PUT request with the trace id and its org in the body", async () => {
      mockHttpInstance.put.mockResolvedValue({ data: {} });

      await stream.cancelStream({
        org_identifier: "test-org",
        traceId: "trace-cancel-1",
      });

      expect(mockHttpInstance.put).toHaveBeenCalledWith("/api/test-org/query_manager/cancel", [
        { trace_id: "trace-cancel-1", org_id: "test-org" },
      ]);
    });

    it("should handle different trace IDs", async () => {
      mockHttpInstance.put.mockResolvedValue({ data: {} });

      const traceIds = ["abc-123", "uuid-def-456", "long-trace-id-xyz"];
      for (const traceId of traceIds) {
        await stream.cancelStream({ org_identifier: "test-org", traceId });
        expect(mockHttpInstance.put).toHaveBeenCalledWith("/api/test-org/query_manager/cancel", [
          { trace_id: traceId, org_id: "test-org" },
        ]);
      }
    });

    it("should propagate errors", async () => {
      mockHttpInstance.put.mockRejectedValue(new Error("Cancel failed"));

      await expect(
        stream.cancelStream({
          org_identifier: "test-org",
          traceId: "trace-cancel-err",
        }),
      ).rejects.toThrow("Cancel failed");
    });
  });
});
