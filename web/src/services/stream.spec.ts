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

import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import stream from "@/services/stream";
import http from "@/services/http";
import analytics from "@/services/product_analytics";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

// Mock the http service
vi.mock("@/services/http", () => ({
  default: vi.fn(() => ({
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  })),
}));

describe("stream service", () => {
  let mockHttpInstance: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockHttpInstance = {
      get: vi.fn(),
      post: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
    };
    (http as any).mockReturnValue(mockHttpInstance);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("nameList", () => {
    it("should make GET request with basic parameters", async () => {
      const params = {
        org_identifier: "org123",
        type: "logs",
        schema: false,
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.nameList(params.org_identifier, params.type, params.schema);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams?type=${params.type}`,
      );
    });

    it("should make GET request with offset and limit parameters", async () => {
      const params = {
        org_identifier: "org123",
        type: "logs",
        schema: false,
        offset: 0,
        limit: 10,
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.nameList(
        params.org_identifier,
        params.type,
        params.schema,
        params.offset,
        params.limit,
      );

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams?type=${params.type}&offset=${params.offset}&limit=${params.limit}`,
      );
    });

    it("should make GET request with keyword parameter", async () => {
      const params = {
        org_identifier: "org123",
        type: "logs",
        schema: false,
        offset: -1,
        limit: -1,
        keyword: "test",
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.nameList(
        params.org_identifier,
        params.type,
        params.schema,
        params.offset,
        params.limit,
        params.keyword,
      );

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams?type=${params.type}&keyword=${params.keyword}`,
      );
    });

    it("should make GET request with sort parameters", async () => {
      const params = {
        org_identifier: "org123",
        type: "logs",
        schema: false,
        offset: -1,
        limit: -1,
        keyword: "",
        sort: "name",
        asc: true,
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.nameList(
        params.org_identifier,
        params.type,
        params.schema,
        params.offset,
        params.limit,
        params.keyword,
        params.sort,
        params.asc,
      );

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams?type=${params.type}&sort=${params.sort}&asc=${params.asc}`,
      );
    });

    it("should make GET request with schema parameter when schema is true", async () => {
      const params = {
        org_identifier: "org123",
        type: "logs",
        schema: true,
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.nameList(params.org_identifier, params.type, params.schema);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams?type=${params.type}&fetchSchema=${params.schema}`,
      );
    });

    it("should handle empty type parameter", async () => {
      const params = {
        org_identifier: "org123",
        type: "",
        schema: false,
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.nameList(params.org_identifier, params.type, params.schema);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(`/api/${params.org_identifier}/streams`);
    });

    it("should make GET request with all parameters combined", async () => {
      const params = {
        org_identifier: "org123",
        type: "logs",
        schema: true,
        offset: 0,
        limit: 20,
        keyword: "test",
        sort: "name",
        asc: false,
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.nameList(
        params.org_identifier,
        params.type,
        params.schema,
        params.offset,
        params.limit,
        params.keyword,
        params.sort,
        params.asc,
      );

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams?type=${params.type}&offset=${params.offset}&limit=${params.limit}&keyword=${params.keyword}&sort=${params.sort}&asc=${params.asc}&fetchSchema=${params.schema}`,
      );
    });
  });

  describe("schema", () => {
    it("should make GET request for stream schema with type", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        type: "logs",
      };

      mockHttpInstance.get.mockResolvedValue({ data: { fields: [] } });

      await stream.schema(params.org_identifier, params.stream_name, params.type);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams/${params.stream_name}/schema?type=${params.type}`,
      );
    });

    it("passes a request config through, so a prefetch can keep a 403 quiet", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: { fields: [] } });

      await stream.schema("org123", "test_stream", "logs", { silentForbidden: true });

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        "/api/org123/streams/test_stream/schema?type=logs",
        { silentForbidden: true },
      );
    });

    it("should make GET request for stream schema without type", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        type: "",
      };

      mockHttpInstance.get.mockResolvedValue({ data: { fields: [] } });

      await stream.schema(params.org_identifier, params.stream_name, params.type);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams/${params.stream_name}/schema`,
      );
    });
  });

  describe("path segments", () => {
    const hostile = "../../../config/logout?";

    it("keeps a traversal stream name inside /api/{org}/streams/ for schema", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: {} });

      await stream.schema("default", hostile, "logs");

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        "/api/default/streams/..%2F..%2F..%2Fconfig%2Flogout%3F/schema?type=logs",
      );
    });

    it("encodes the org identifier too", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: {} });

      await stream.schema("../x", "logs_stream", "logs");

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        "/api/..%2Fx/streams/logs_stream/schema?type=logs",
      );
    });

    it("encodes the stream name for settings, create, delete and delete_fields", async () => {
      mockHttpInstance.put.mockResolvedValue({ data: {} });
      mockHttpInstance.post.mockResolvedValue({ data: {} });
      mockHttpInstance.delete.mockResolvedValue({ data: {} });

      await stream.updateSettings("default", hostile, "logs", {});
      await stream.createStream("default", hostile, "logs", {});
      await stream.delete("default", hostile, "logs");
      await stream.deleteFields("default", hostile, "logs", [] as any);

      const encoded = "..%2F..%2F..%2Fconfig%2Flogout%3F";
      expect(mockHttpInstance.put.mock.calls[0][0]).toBe(
        `/api/default/streams/${encoded}/settings?type=logs`,
      );
      expect(mockHttpInstance.post.mock.calls[0][0]).toBe(
        `/api/default/streams/${encoded}?type=logs`,
      );
      expect(mockHttpInstance.delete.mock.calls[0][0]).toBe(
        `/api/default/streams/${encoded}?type=logs&delete_all=true`,
      );
      expect(mockHttpInstance.put.mock.calls[1][0]).toBe(
        `/api/default/streams/${encoded}/delete_fields?type=logs`,
      );
    });

    it("encodes the stream name for field values", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: {} });

      await stream.fieldValues({
        org_identifier: "default",
        stream_name: hostile,
        fields: ["a"],
        size: 10,
        start_time: 1,
        end_time: 2,
      });

      expect(mockHttpInstance.get.mock.calls[0][0]).toMatch(
        /^\/api\/default\/\.\.%2F\.\.%2F\.\.%2Fconfig%2Flogout%3F\/_values\?/,
      );
    });

    it.each([
      [".", "%252E"],
      ["..", "%252E%252E"],
    ])("sends the dot segment %j as an inert name, not a path step", async (name, sent) => {
      mockHttpInstance.get.mockResolvedValue({ data: {} });

      await stream.schema("default", name, "logs");
      await stream.schema(name, "s", "logs");

      expect(mockHttpInstance.get.mock.calls[0][0]).toBe(
        `/api/default/streams/${sent}/schema?type=logs`,
      );
      expect(mockHttpInstance.get.mock.calls[1][0]).toBe(`/api/${sent}/streams/s/schema?type=logs`);
    });

    it("keeps dots inside a longer name unchanged", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: {} });

      await stream.schema("default", "app.v2", "logs");

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        "/api/default/streams/app.v2/schema?type=logs",
      );
    });

    it.each(["../../../config/logout?", "a/../../b", "%2e%2e"])(
      "resolves the schema URL for %j to a path under /api/default/streams/",
      async (name) => {
        mockHttpInstance.get.mockResolvedValue({ data: {} });

        await stream.schema("default", name, "logs");

        const { pathname } = new URL(mockHttpInstance.get.mock.calls[0][0], "http://host");
        expect(pathname.startsWith("/api/default/streams/")).toBe(true);
        expect(pathname.endsWith("/schema")).toBe(true);
      },
    );

    it("encodes the org of a stream list request", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: {} });

      await stream.nameList("../x", "logs", false);

      expect(mockHttpInstance.get.mock.calls[0][0]).toBe("/api/..%2Fx/streams?type=logs");
    });

    it("encodes the org and label of a label-values request", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: {} });

      await stream.labelValues({
        org_identifier: "../x",
        stream_name: "s",
        start_time: 1,
        end_time: 2,
        label: "a/b",
      });

      expect(mockHttpInstance.get.mock.calls[0][0]).toMatch(
        /^\/api\/\.\.%2Fx\/prometheus\/api\/v1\/label\/a%2Fb\/values\?/,
      );
    });

    it("keeps a colon in a stream name literal, which the permission check reads from the raw path", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: {} });
      mockHttpInstance.put.mockResolvedValue({ data: {} });
      mockHttpInstance.delete.mockResolvedValue({ data: {} });

      await stream.schema("default", "job:http_requests:rate5m", "metrics");
      await stream.updateSettings("default", "job:http_requests:rate5m", "metrics", {});
      await stream.delete("default", "job:http_requests:rate5m", "metrics");

      expect(mockHttpInstance.get.mock.calls[0][0]).toBe(
        "/api/default/streams/job:http_requests:rate5m/schema?type=metrics",
      );
      expect(mockHttpInstance.put.mock.calls[0][0]).toBe(
        "/api/default/streams/job:http_requests:rate5m/settings?type=metrics",
      );
      expect(mockHttpInstance.delete.mock.calls[0][0]).toBe(
        "/api/default/streams/job:http_requests:rate5m?type=metrics&delete_all=true",
      );
    });

    it("encodes the stream name for trace field values", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: {} });

      await stream.tracesFieldValues({
        org_identifier: "default",
        stream_name: hostile,
        fields: ["a"],
        size: 10,
        start_time: 1,
        end_time: 2,
      });

      expect(mockHttpInstance.get.mock.calls[0][0]).toMatch(
        /^\/api\/default\/\.\.%2F\.\.%2F\.\.%2Fconfig%2Flogout%3F\/_values\?/,
      );
    });
  });

  describe("updateSettings", () => {
    it("should make PUT request to update stream settings with type", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        type: "logs",
        data: { partition_keys: ["timestamp"] },
      };

      mockHttpInstance.put.mockResolvedValue({ data: { success: true } });

      await stream.updateSettings(
        params.org_identifier,
        params.stream_name,
        params.type,
        params.data,
      );

      expect(mockHttpInstance.put).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams/${params.stream_name}/settings?type=${params.type}`,
        params.data,
      );
    });

    it("should make PUT request to update stream settings without type", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        type: "",
        data: { partition_keys: ["timestamp"] },
      };

      mockHttpInstance.put.mockResolvedValue({ data: { success: true } });

      await stream.updateSettings(
        params.org_identifier,
        params.stream_name,
        params.type,
        params.data,
      );

      expect(mockHttpInstance.put).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams/${params.stream_name}/settings`,
        params.data,
      );
    });
  });

  describe("createSettings", () => {
    it("should make POST request to create stream settings with type", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        type: "logs",
        data: { partition_keys: ["timestamp"] },
      };

      mockHttpInstance.put.mockResolvedValue({ data: { success: true } });

      await stream.updateSettings(
        params.org_identifier,
        params.stream_name,
        params.type,
        params.data,
      );

      expect(mockHttpInstance.put).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams/${params.stream_name}/settings?type=${params.type}`,
        params.data,
      );
    });

    it("should make POST request to create stream settings without type", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        type: "",
        data: { partition_keys: ["timestamp"] },
      };

      mockHttpInstance.put.mockResolvedValue({ data: { success: true } });

      await stream.updateSettings(
        params.org_identifier,
        params.stream_name,
        params.type,
        params.data,
      );

      expect(mockHttpInstance.put).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams/${params.stream_name}/settings`,
        params.data,
      );
    });
  });

  describe("fieldValues", () => {
    it("should make GET request with basic parameters", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        fields: ["field1", "field2"],
        size: 100,
        start_time: 1640995200,
        end_time: 1641081600,
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.fieldValues(params);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/${params.stream_name}/_values?fields=field1,field2&size=${params.size}&start_time=${params.start_time}&end_time=${params.end_time}`,
      );
    });

    it("should make GET request with all parameters", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        fields: ["field1"],
        size: 50,
        start_time: 1640995200,
        end_time: 1641081600,
        query_context: "SELECT * FROM table",
        query_fn: "test_fn",
        type: "logs",
        regions: "us-west-1",
        clusters: "cluster1",
        no_count: true,
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.fieldValues(params);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/${params.stream_name}/_values?fields=field1&size=${params.size}&start_time=${params.start_time}&end_time=${params.end_time}&sql=${params.query_context}&no_count=${params.no_count}&query_fn=${params.query_fn}&type=${params.type}&regions=${params.regions}&clusters=${params.clusters}`,
      );
    });

    it("sends a typed keyword URL-encoded, so quotes and spaces reach the server intact", async () => {
      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.fieldValues({
        org_identifier: "org123",
        stream_name: "test_stream",
        fields: ["service_name"],
        size: 10,
        start_time: 1,
        end_time: 2,
        keyword: "open obs&x",
      });

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        "/api/org123/test_stream/_values?fields=service_name&size=10&start_time=1&end_time=2&keyword=open%20obs%26x",
      );
    });

    it("should handle empty query_fn", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        fields: ["field1"],
        size: 50,
        start_time: 1640995200,
        end_time: 1641081600,
        query_fn: "",
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.fieldValues(params);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/${params.stream_name}/_values?fields=field1&size=${params.size}&start_time=${params.start_time}&end_time=${params.end_time}`,
      );
    });
  });

  describe("tracesFieldValues", () => {
    it("should make GET request with basic parameters", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "traces",
        fields: ["service_name", "operation_name"],
        size: 100,
        start_time: 1640995200,
        end_time: 1641081600,
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.tracesFieldValues(params);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/${params.stream_name}/_values?fields=service_name,operation_name&size=${params.size}&start_time=${params.start_time}&end_time=${params.end_time}`,
      );
    });

    it("should make GET request with all parameters", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "traces",
        fields: ["service_name"],
        size: 50,
        start_time: 1640995200,
        end_time: 1641081600,
        filter: "status_code=200",
        type: "traces",
        keyword: "user",
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.tracesFieldValues(params);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/${params.stream_name}/_values?fields=service_name&size=${params.size}&start_time=${params.start_time}&end_time=${params.end_time}&filter=${params.filter}&type=${params.type}&keyword=${params.keyword}`,
      );
    });
  });

  describe("labelValues", () => {
    it("should make GET request for prometheus label values", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "metrics_stream",
        start_time: 1640995200,
        end_time: 1641081600,
        label: "job",
      };

      mockHttpInstance.get.mockResolvedValue({ data: [] });

      await stream.labelValues(params);

      expect(mockHttpInstance.get).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/prometheus/api/v1/label/${params.label}/values?&match[]=${params.stream_name}&start=${params.start_time}&end=${params.end_time}`,
      );
    });
  });

  describe("delete", () => {
    it("should make DELETE request with default deleteAssociatedAlertsPipelines", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        stream_type: "logs",
      };

      mockHttpInstance.delete.mockResolvedValue({ data: { success: true } });

      await stream.delete(params.org_identifier, params.stream_name, params.stream_type);

      expect(mockHttpInstance.delete).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams/${params.stream_name}?type=${params.stream_type}&delete_all=true`,
      );
    });

    it("should make DELETE request with deleteAssociatedAlertsPipelines set to false", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        stream_type: "logs",
        deleteAssociatedAlertsPipelines: false,
      };

      mockHttpInstance.delete.mockResolvedValue({ data: { success: true } });

      await stream.delete(
        params.org_identifier,
        params.stream_name,
        params.stream_type,
        params.deleteAssociatedAlertsPipelines,
      );

      expect(mockHttpInstance.delete).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams/${params.stream_name}?type=${params.stream_type}&delete_all=false`,
      );
    });
  });

  describe("deleteFields", () => {
    it("should make PUT request to delete stream fields", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        stream_type: "metrics",
        fields: ["field1", "field2"],
      };

      mockHttpInstance.put.mockResolvedValue({ data: { success: true } });

      await stream.deleteFields(
        params.org_identifier,
        params.stream_name,
        params.stream_type,
        params.fields as [],
      );

      expect(mockHttpInstance.put).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams/${params.stream_name}/delete_fields?type=${params.stream_type}`,
        {
          fields: params.fields,
        },
      );
    });

    it("should make PUT request with empty fields array", async () => {
      const params = {
        org_identifier: "org123",
        stream_name: "test_stream",
        stream_type: "traces",
        fields: [],
      };

      mockHttpInstance.put.mockResolvedValue({ data: { success: true } });

      await stream.deleteFields(
        params.org_identifier,
        params.stream_name,
        params.stream_type,
        params.fields as [],
      );

      expect(mockHttpInstance.put).toHaveBeenCalledWith(
        `/api/${params.org_identifier}/streams/${params.stream_name}/delete_fields?type=${params.stream_type}`,
        {
          fields: [],
        },
      );
    });
  });

  describe("error handling", () => {
    it("should handle API errors gracefully for nameList method", async () => {
      const error = new Error("Network error");
      mockHttpInstance.get.mockRejectedValue(error);

      await expect(stream.nameList("org123", "logs", false)).rejects.toThrow("Network error");
    });

    it("should handle API errors gracefully for schema method", async () => {
      const error = new Error("Not found");
      mockHttpInstance.get.mockRejectedValue(error);

      await expect(stream.schema("org123", "test_stream", "logs")).rejects.toThrow("Not found");
    });

    it("should handle API errors gracefully for updateSettings method", async () => {
      const error = new Error("Forbidden");
      mockHttpInstance.put.mockRejectedValue(error);

      await expect(stream.updateSettings("org123", "test_stream", "logs", {})).rejects.toThrow(
        "Forbidden",
      );
    });

    it("should handle API errors gracefully for delete method", async () => {
      const error = new Error("Internal server error");
      mockHttpInstance.delete.mockRejectedValue(error);

      await expect(stream.delete("org123", "test_stream", "logs")).rejects.toThrow(
        "Internal server error",
      );
    });

    it("should handle API errors gracefully for fieldValues method", async () => {
      const error = new Error("Bad request");
      mockHttpInstance.get.mockRejectedValue(error);

      await expect(
        stream.fieldValues({
          org_identifier: "org123",
          stream_name: "test",
          fields: ["field1"],
          size: 100,
          start_time: 123,
          end_time: 456,
        }),
      ).rejects.toThrow("Bad request");
    });
  });

  describe("product analytics", () => {
    it("delete does not track, since its callers decide what counts as deleted", async () => {
      mockHttpInstance.delete.mockResolvedValue({ data: { code: 200 } });

      await stream.delete("org", "s", "logs");

      expect(analytics.track).not.toHaveBeenCalled();
    });

    it.each([
      ["createStream", "post", ["org", "s", "logs", {}], "stream_created", { stream_type: "logs" }],
      [
        "updateSettings",
        "put",
        ["org", "s", "logs", {}],
        "stream_settings_updated",
        { stream_type: "logs" },
      ],
      [
        "deleteFields",
        "put",
        ["org", "s", "logs", ["a", "b"]],
        "stream_fields_deleted",
        { stream_type: "logs", count: 2 },
      ],
    ])("%s tracks its event once the request resolves", async (fn, method, args, event, props) => {
      const response = { data: { code: 200 } };
      mockHttpInstance[method].mockResolvedValue(response);

      await expect((stream as any)[fn](...(args as any[]))).resolves.toBe(response);

      expect(analytics.track).toHaveBeenCalledTimes(1);
      expect(analytics.track).toHaveBeenCalledWith(event, props);
    });

    it.each([
      ["createStream", "post", ["org", "s", "logs", {}]],
      ["updateSettings", "put", ["org", "s", "logs", {}]],
      ["deleteFields", "put", ["org", "s", "logs", ["a"]]],
    ])("%s does not track when the request rejects", async (fn, method, args) => {
      mockHttpInstance[method].mockRejectedValue(new Error("boom"));

      await expect((stream as any)[fn](...(args as any[]))).rejects.toThrow("boom");

      expect(analytics.track).not.toHaveBeenCalled();
    });
  });
});
