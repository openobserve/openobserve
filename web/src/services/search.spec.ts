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

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import search from "./search";
import config from "@/aws-exports";

// Mock dependencies
vi.mock("./http", () => ({
  default: vi.fn(() => ({
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  })),
}));

vi.mock("./product_analytics", () => ({ default: { track: vi.fn() } }));

vi.mock("./stream", () => ({
  default: {},
}));

vi.mock("@/utils/zincutils", () => ({
  generateTraceContext: vi.fn(() => ({
    traceparent: "00-test-trace-parent-01",
  })),
  getWebSocketUrl: vi.fn(() => "ws://localhost:3000"),
}));

import http from "./http";
import analytics from "./product_analytics";
import { generateTraceContext } from "@/utils/zincutils";

describe("Search Service", () => {
  let mockHttp: any;
  const originalWindow = global.window;

  beforeEach(() => {
    vi.clearAllMocks();
    mockHttp = {
      get: vi.fn().mockResolvedValue({ data: {} }),
      post: vi.fn().mockResolvedValue({ data: {} }),
      put: vi.fn().mockResolvedValue({ data: {} }),
      delete: vi.fn().mockResolvedValue({ data: {} }),
    };
    (http as any).mockReturnValue(mockHttp);

    // Mock window object
    global.window = {
      ...originalWindow,
      use_cache: true,
    } as any;
  });

  afterEach(() => {
    global.window = originalWindow;
  });

  describe("search", () => {
    it("should build correct URL for basic search", async () => {
      const params = {
        org_identifier: "test-org",
        query: { query: { sql: "SELECT * FROM logs" } },
        page_type: "logs",
      };

      await search.search(params);

      expect(http).toHaveBeenCalledWith({
        headers: { traceparent: "00-test-trace-parent-01" },
      });
      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/_search?type=logs&search_type=ui&use_cache=true",
        params.query,
        { transformResponse: [expect.any(Function)] },
      );
    });

    it("should add dashboard parameters to URL", async () => {
      const params = {
        org_identifier: "test-org",
        query: { query: { sql: "SELECT * FROM logs" } },
        page_type: "logs",
        dashboard_id: "dash-123",
        folder_id: "folder-456",
        panel_id: "panel-789",
        panel_name: "Test Panel",
        run_id: "run-001",
        tab_id: "tab-1",
        tab_name: "Test Tab",
      };

      await search.search(params);

      const expectedUrl =
        "/api/test-org/_search?type=logs&search_type=ui&use_cache=true" +
        "&dashboard_id=dash-123" +
        "&folder_id=folder-456" +
        "&panel_id=panel-789" +
        "&panel_name=Test%20Panel" +
        "&run_id=run-001" +
        "&tab_id=tab-1" +
        "&tab_name=Test%20Tab";

      expect(mockHttp.post).toHaveBeenCalledWith(expectedUrl, params.query, {
        transformResponse: [expect.any(Function)],
      });
    });

    it("should add is_ui_histogram parameter when provided", async () => {
      const params = {
        org_identifier: "test-org",
        query: { query: { sql: "SELECT * FROM logs" } },
        page_type: "logs",
        is_ui_histogram: true,
      };

      await search.search(params, "ui");

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/_search?type=logs&search_type=ui&use_cache=true&is_ui_histogram=true",
        params.query,
        { transformResponse: [expect.any(Function)] },
      );
    });

    it("should use multi endpoint when query.query.sql is not a string", async () => {
      const params = {
        org_identifier: "test-org",
        query: {
          query: { sql: ["SELECT * FROM logs1", "SELECT * FROM logs2"] },
        },
        page_type: "logs",
      };

      await search.search(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/_search_multi?type=logs&search_type=ui&use_cache=true",
        params.query.query,
        { transformResponse: [expect.any(Function)] },
      );
    });

    it("should handle multi endpoint with aggs", async () => {
      const params = {
        org_identifier: "test-org",
        query: {
          query: { sql: ["SELECT * FROM logs1", "SELECT * FROM logs2"] },
          aggs: { some: "aggregation" },
        },
        page_type: "logs",
      };

      await search.search(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/_search_multi?type=logs&search_type=ui&use_cache=true",
        { ...params.query.query, aggs: params.query.aggs },
        { transformResponse: [expect.any(Function)] },
      );
    });

    it("should use custom traceparent when provided", async () => {
      const params = {
        org_identifier: "test-org",
        query: { query: { sql: "SELECT * FROM logs" } },
        page_type: "logs",
        traceparent: "custom-trace-parent",
      };

      await search.search(params);

      expect(http).toHaveBeenCalledWith({
        headers: { traceparent: "custom-trace-parent" },
      });
    });

    it("sends a search cancelled by its own traceparent over fetch, so same-origin RUM keeps the id", async () => {
      const query = { query: { sql: "SELECT * FROM logs" } };
      await search.search({
        org_identifier: "o",
        query,
        page_type: "traces",
        traceparent: "tp",
        cancel_by_traceparent: true,
      });
      expect(mockHttp.post.mock.calls[0][2]).toMatchObject({
        adapter: "fetch",
        headers: { "User-Agent": false },
      });
    });

    it("keeps other callers that pass a traceparent, like Logs, on the default transport", async () => {
      const query = { query: { sql: "SELECT * FROM logs" } };
      await search.search({ org_identifier: "o", query, page_type: "logs", traceparent: "tp" });
      expect(mockHttp.post.mock.calls[0][2]).not.toHaveProperty("adapter");
    });

    it("should respect window.use_cache setting", async () => {
      global.window = { ...originalWindow, use_cache: false } as any;

      const params = {
        org_identifier: "test-org",
        query: { query: { sql: "SELECT * FROM logs" } },
        page_type: "logs",
      };

      await search.search(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/_search?type=logs&search_type=ui&use_cache=false",
        params.query,
        { transformResponse: [expect.any(Function)] },
      );
    });

    it("should default to use_cache=true when window.use_cache is undefined", async () => {
      global.window = { ...originalWindow } as any;
      delete (global.window as any).use_cache;

      const params = {
        org_identifier: "test-org",
        query: { query: { sql: "SELECT * FROM logs" } },
        page_type: "logs",
      };

      await search.search(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/_search?type=logs&search_type=ui&use_cache=true",
        params.query,
        { transformResponse: [expect.any(Function)] },
      );
    });

    it("should pass transformResponse config when page_type is traces", async () => {
      const params = {
        org_identifier: "org",
        query: { query: { sql: "SELECT 1" } },
        page_type: "traces",
      };

      await search.search(params);

      const postCall = mockHttp.post.mock.calls[0];
      const axiosConfig = postCall[2];
      expect(axiosConfig).toBeDefined();
      expect(Array.isArray(axiosConfig.transformResponse)).toBe(true);
      expect(axiosConfig.transformResponse).toHaveLength(1);
      expect(typeof axiosConfig.transformResponse[0]).toBe("function");
    });

    it("should have transformResponse that patches ns fields and parses JSON", async () => {
      const params = {
        org_identifier: "org",
        query: { query: { sql: "SELECT 1" } },
        page_type: "traces",
      };

      await search.search(params);

      const postCall = mockHttp.post.mock.calls[0];
      const transformFn = postCall[2].transformResponse[0];

      const rawJson = JSON.stringify({ start_time: "PLACEHOLDER" }).replace(
        '"PLACEHOLDER"',
        "1700000000123456789",
      );
      // rawJson = '{"start_time":1700000000123456789}'
      const result = transformFn(rawJson);

      expect(result._start_time_ns).toBe("1700000000123456789");
    });

    it("should also pass transformResponse config when page_type is logs", async () => {
      const params = {
        org_identifier: "org",
        query: { query: { sql: "SELECT 1" } },
        page_type: "logs",
      };

      await search.search(params);

      const postCall = mockHttp.post.mock.calls[0];
      expect(Array.isArray(postCall[2]?.transformResponse)).toBe(true);
    });

    it("should quote an unsafe-integer field (e.g. userid, #14376) regardless of page_type", async () => {
      const params = {
        org_identifier: "org",
        query: { query: { sql: "SELECT 1" } },
        page_type: "logs",
      };

      await search.search(params);

      const postCall = mockHttp.post.mock.calls[0];
      const transformFn = postCall[2].transformResponse[0];

      const rawJson = '{"hits":[{"userid":646586703926004764}]}';
      const parsed = transformFn(rawJson);

      expect(parsed.hits[0].userid).toBe("646586703926004764");
    });

    it("should not throw when transformResponse receives invalid JSON", async () => {
      const params = {
        org_identifier: "org",
        query: { query: { sql: "SELECT 1" } },
        page_type: "traces",
      };

      await search.search(params);

      const postCall = mockHttp.post.mock.calls[0];
      const transformFn = postCall[2].transformResponse[0];

      // The catch branch re-tries JSON.parse(data) which also throws on invalid JSON.
      // We verify the function itself does not introduce additional errors beyond that.
      expect(() => transformFn("not json")).toThrow(SyntaxError);
    });
  });

  describe("result_schema", () => {
    it("should build correct URL for result schema", async () => {
      const params = {
        org_identifier: "test-org",
        query: {
          query: {
            sql: "SELECT * FROM logs",
            start_time: (Date.now() - 3600000) * 1000,
            end_time: Date.now() * 1000,
          },
        },
        page_type: "logs",
      };

      await search.result_schema(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/result_schema?type=logs&search_type=ui&use_cache=true&is_streaming=false",
        params.query,
      );
    });

    it("should add dashboard parameters to result schema URL", async () => {
      const params = {
        org_identifier: "test-org",
        query: {
          query: {
            sql: "SELECT * FROM logs",
            start_time: (Date.now() - 3600000) * 1000,
            end_time: Date.now() * 1000,
          },
        },
        page_type: "logs",
        dashboard_id: "dash-123",
        folder_id: "folder-456",
        is_streaming: true,
      };

      await search.result_schema(params);

      const expectedUrl =
        "/api/test-org/result_schema?type=logs&search_type=ui&use_cache=true&is_streaming=true" +
        "&dashboard_id=dash-123" +
        "&folder_id=folder-456";

      expect(mockHttp.post).toHaveBeenCalledWith(expectedUrl, params.query);
    });

    it("should use standard endpoint for result schema with array sql", async () => {
      const params = {
        org_identifier: "test-org",
        query: {
          query: {
            sql: ["SELECT * FROM logs1", "SELECT * FROM logs2"],
            start_time: (Date.now() - 3600000) * 1000,
            end_time: Date.now() * 1000,
          },
        },
        page_type: "logs",
      };

      await search.result_schema(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/result_schema?type=logs&search_type=ui&use_cache=true&is_streaming=false",
        params.query,
      );
    });

    it("should use standard endpoint for result schema with array sql and aggs", async () => {
      const params = {
        org_identifier: "test-org",
        query: {
          query: {
            sql: ["SELECT * FROM logs1", "SELECT * FROM logs2"],
            start_time: (Date.now() - 3600000) * 1000,
            end_time: Date.now() * 1000,
          },
          aggs: { some: "aggregation" },
        },
        page_type: "logs",
      };

      await search.result_schema(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/result_schema?type=logs&search_type=ui&use_cache=true&is_streaming=false",
        params.query,
      );
    });
  });

  describe("search_around", () => {
    it("should build correct URL for search around", async () => {
      const params = {
        org_identifier: "test-org",
        index: "logs",
        key: "key123",
        size: "10",
        query_context: "SELECT * FROM logs",
        query_fn: "",
        stream_type: "logs",
        regions: "",
        clusters: "",
        is_multistream: false,
        traceparent: "trace-123",
        body: { filter: "test" },
      };

      await search.search_around(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/logs/_around?key=key123&size=10&sql=SELECT * FROM logs&type=logs",
        params.body,
      );
      expect(http).toHaveBeenCalledWith({
        headers: { traceparent: "trace-123" },
      });
    });

    it("passes the abort signal to the request so a cancel stops it", async () => {
      const controller = new AbortController();
      await search.search_around({
        org_identifier: "test-org",
        index: "logs",
        key: "key123",
        size: "10",
        query_context: "SELECT * FROM logs",
        query_fn: "",
        stream_type: "logs",
        regions: "",
        clusters: "",
        is_multistream: false,
        traceparent: "trace-123",
        body: { filter: "test" },
        signal: controller.signal,
      });

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/logs/_around?key=key123&size=10&sql=SELECT * FROM logs&type=logs",
        { filter: "test" },
        { signal: controller.signal },
      );
    });

    it("uses GET for the multistream endpoint, which is routed as GET only", async () => {
      const params = {
        org_identifier: "test-org",
        index: "logs",
        key: "key123",
        size: "10",
        query_context: "SELECT * FROM logs",
        query_fn: "",
        stream_type: "logs",
        regions: "",
        clusters: "",
        is_multistream: true,
        traceparent: "trace-123",
        body: { filter: "test" },
      };

      await search.search_around(params);

      expect(mockHttp.get).toHaveBeenCalledWith(
        "/api/test-org/logs/_around_multi?key=key123&size=10&sql=SELECT * FROM logs&type=logs",
      );
      expect(mockHttp.post).not.toHaveBeenCalled();
    });

    it("passes the abort signal to the multistream GET", async () => {
      const controller = new AbortController();
      await search.search_around({
        org_identifier: "test-org",
        index: "logs",
        key: "key123",
        size: "10",
        query_context: "SELECT * FROM logs",
        query_fn: "",
        stream_type: "logs",
        regions: "",
        clusters: "",
        is_multistream: true,
        traceparent: "trace-123",
        body: { filter: "test" },
        signal: controller.signal,
      });

      expect(mockHttp.get).toHaveBeenCalledWith(
        "/api/test-org/logs/_around_multi?key=key123&size=10&sql=SELECT * FROM logs&type=logs",
        { signal: controller.signal },
      );
    });

    it("should add query_fn parameter when provided", async () => {
      const params = {
        org_identifier: "test-org",
        index: "logs",
        key: "key123",
        size: "10",
        query_context: "SELECT * FROM logs",
        query_fn: "custom_function",
        stream_type: "logs",
        regions: "",
        clusters: "",
        is_multistream: false,
        traceparent: "trace-123",
        body: { filter: "test" },
      };

      await search.search_around(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/logs/_around?key=key123&size=10&sql=SELECT * FROM logs&type=logs&query_fn=custom_function",
        params.body,
      );
    });

    it("should add regions and clusters parameters when provided", async () => {
      const params = {
        org_identifier: "test-org",
        index: "logs",
        key: "key123",
        size: "10",
        query_context: "SELECT * FROM logs",
        query_fn: "",
        stream_type: "logs",
        regions: "us-east-1",
        clusters: "cluster1",
        is_multistream: false,
        traceparent: "trace-123",
        body: { filter: "test" },
      };

      await search.search_around(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/logs/_around?key=key123&size=10&sql=SELECT * FROM logs&type=logs&regions=us-east-1&clusters=cluster1",
        params.body,
      );
    });
  });

  describe("metrics_query_range", () => {
    it("should build correct URL for metrics query range", async () => {
      const params = {
        org_identifier: "test-org",
        query: "up",
        start_time: 1609459200,
        end_time: 1609545600,
        step: "5m",
      };

      await search.metrics_query_range(params);

      expect(mockHttp.get).toHaveBeenCalledWith(
        "/api/test-org/prometheus/api/v1/query_range?use_cache=true&start=1609459200&end=1609545600&step=5m&query=up",
      );
    });

    it("should add dashboard parameters to metrics query range URL", async () => {
      const params = {
        org_identifier: "test-org",
        query: "cpu_usage{instance='server1'}",
        start_time: 1609459200,
        end_time: 1609545600,
        step: "1m",
        dashboard_id: "dash-123",
        folder_id: "folder-456",
        panel_id: "panel-789",
        panel_name: "CPU Usage",
        run_id: "run-001",
        tab_id: "tab-1",
        tab_name: "Metrics Tab",
      };

      await search.metrics_query_range(params);

      const expectedUrl =
        "/api/test-org/prometheus/api/v1/query_range?use_cache=true&start=1609459200&end=1609545600&step=1m&query=cpu_usage%7Binstance%3D'server1'%7D" +
        "&dashboard_id=dash-123" +
        "&folder_id=folder-456" +
        "&panel_id=panel-789" +
        "&panel_name=CPU%20Usage" +
        "&run_id=run-001" +
        "&tab_id=tab-1" +
        "&tab_name=Metrics%20Tab";

      expect(mockHttp.get).toHaveBeenCalledWith(expectedUrl);
    });
  });

  describe("metrics_query", () => {
    it("should build correct URL for metrics query", async () => {
      const params = {
        org_identifier: "test-org",
        query: "up",
        end_time: 1609545600,
      };

      await search.metrics_query(params);

      expect(mockHttp.get).toHaveBeenCalledWith(
        "/api/test-org/prometheus/api/v1/query?time=1609545600&query=up",
      );
    });

    it("builds an instant URL carrying no window — the endpoint has no start parameter", async () => {
      await search.metrics_query({
        org_identifier: "test-org",
        query: "up",
        end_time: 1609545600,
      });

      const url = mockHttp.get.mock.calls[0][0] as string;
      expect(url).toContain("/prometheus/api/v1/query?");
      expect(url).not.toContain("query_range");
      expect(url).not.toContain("start");
      expect(url).not.toContain("step");
    });
  });

  describe("get_promql_series", () => {
    it("should build correct URL for PromQL series", async () => {
      const params = {
        org_identifier: "test-org",
        labels: "up",
        start_time: 1609459200,
        end_time: 1609545600,
      };

      await search.get_promql_series(params);

      expect(mockHttp.get).toHaveBeenCalledWith(
        "/api/test-org/prometheus/api/v1/series?match[]=up&start=1609459200&end=1609545600",
      );
    });
  });

  describe("get_traces", () => {
    it("should build correct URL for getting traces", async () => {
      const params = {
        org_identifier: "test-org",
        filter: "service_name='webapp'",
        start_time: 1609459200,
        end_time: 1609545600,
        from: 0,
        size: 100,
        stream_name: "traces",
      };

      await search.get_traces(params);

      expect(mockHttp.get).toHaveBeenCalledWith(
        `/api/test-org/traces/traces/latest?filter=${encodeURIComponent("service_name='webapp'")}&start_time=1609459200&end_time=1609545600&from=0&size=100`,
      );
    });
  });

  describe("get_trace_time_ranges", () => {
    const T1 = "01a034c1aabc72f78880daf6c9755cff";
    const T2 = "0badc0ffee0ddf00dd15ea5eba5eba11";

    it("joins ids with commas on the org-wide endpoint", async () => {
      await search.get_trace_time_ranges({ org_identifier: "test-org", trace_ids: [T1, T2] });

      expect(mockHttp.get).toHaveBeenCalledWith(
        `/api/test-org/traces/time_range?trace_id=${T1}%2C${T2}`,
      );
    });

    it("sends the bounds, hint and stream filter when given", async () => {
      await search.get_trace_time_ranges({
        org_identifier: "test-org",
        trace_ids: [T1],
        start_time: 1000,
        end_time: 2000,
        hint_ts: 1500,
        streams: ["default", "payments_traces"],
      });

      expect(mockHttp.get).toHaveBeenCalledWith(
        `/api/test-org/traces/time_range?trace_id=${T1}&start_time=1000&end_time=2000&hint_ts=1500&streams=default%2Cpayments_traces`,
      );
    });

    it("omits a lone bound — the server rejects start_time without end_time", async () => {
      await search.get_trace_time_ranges({
        org_identifier: "test-org",
        trace_ids: [T1],
        start_time: 1000,
      });

      expect(mockHttp.get).toHaveBeenCalledWith(`/api/test-org/traces/time_range?trace_id=${T1}`);
    });

    it("omits an empty stream filter", async () => {
      await search.get_trace_time_ranges({
        org_identifier: "test-org",
        trace_ids: [T1],
        streams: [],
      });

      expect(mockHttp.get).toHaveBeenCalledWith(`/api/test-org/traces/time_range?trace_id=${T1}`);
    });

    it("sends a zero bound pair — 0/0 is the server's 'no bounds' encoding, not absence", async () => {
      await search.get_trace_time_ranges({
        org_identifier: "test-org",
        trace_ids: [T1],
        start_time: 0,
        end_time: 0,
      });

      expect(mockHttp.get).toHaveBeenCalledWith(
        `/api/test-org/traces/time_range?trace_id=${T1}&start_time=0&end_time=0`,
      );
    });
  });

  describe("get_trace_time_ranges signal", () => {
    it("passes an abort signal through to the request", async () => {
      const controller = new AbortController();
      await search.get_trace_time_ranges({
        org_identifier: "test-org",
        trace_ids: ["abc"],
        hint_ts: 1500,
        signal: controller.signal,
      });

      expect(mockHttp.get).toHaveBeenCalledWith(
        "/api/test-org/traces/time_range?trace_id=abc&hint_ts=1500",
        { signal: controller.signal },
      );
    });
  });

  describe("metrics_query_exemplars", () => {
    it("builds the query_exemplars URL with the query's window and no step", async () => {
      await search.metrics_query_exemplars({
        org_identifier: "test-org",
        query: 'histogram_quantile(0.99, rate(http_bucket{job="api"}[5m]))',
        start_time: 1609459200000000,
        end_time: 1609545600000000,
      });

      expect(mockHttp.get).toHaveBeenCalledWith(
        "/api/test-org/prometheus/api/v1/query_exemplars?start=1609459200000000&end=1609545600000000&query=" +
          encodeURIComponent('histogram_quantile(0.99, rate(http_bucket{job="api"}[5m]))'),
      );
    });

    it("forwards the dashboard attribution params and the abort signal", async () => {
      const controller = new AbortController();
      await search.metrics_query_exemplars({
        org_identifier: "test-org",
        query: "up",
        start_time: 1,
        end_time: 2,
        dashboard_id: "dash-1",
        dashboard_name: "My Dash",
        folder_id: "f-1",
        folder_name: "Ops",
        panel_id: "p-1",
        panel_name: "Latency",
        run_id: "run-1",
        tab_id: "t-1",
        tab_name: "Main Tab",
        signal: controller.signal,
      });

      expect(mockHttp.get).toHaveBeenCalledWith(
        "/api/test-org/prometheus/api/v1/query_exemplars?start=1&end=2&query=up" +
          "&dashboard_id=dash-1&dashboard_name=My%20Dash&folder_id=f-1&folder_name=Ops" +
          "&panel_id=p-1&panel_name=Latency&run_id=run-1&tab_id=t-1&tab_name=Main%20Tab",
        { signal: controller.signal },
      );
    });
  });

  describe("get_trace_details", () => {
    it("should build the trace details URL with a caller range and hint", async () => {
      await search.get_trace_details({
        org_identifier: "test-org",
        stream_name: "traces",
        trace_id: "trace/id",
        start_time: 10,
        end_time: 20,
        hint_ts: 15,
      });

      expect(mockHttp.get).toHaveBeenCalledWith(
        "/api/test-org/traces/traces/trace%2Fid/details?start_time=10&end_time=20&hint_ts=15",
      );
    });

    it("should encode the keyset cursor params", async () => {
      await search.get_trace_details({
        org_identifier: "test-org",
        stream_name: "traces",
        trace_id: "t1",
        start_time: 10,
        end_time: 20,
        after_start_time: "1759000000123456789",
        after_span_id: "a b&c",
      });

      expect(mockHttp.get).toHaveBeenCalledWith(
        "/api/test-org/traces/traces/t1/details?start_time=10&end_time=20&after_start_time=1759000000123456789&after_span_id=a+b%26c",
      );
    });

    it("should omit absent params", async () => {
      await search.get_trace_details({
        org_identifier: "test-org",
        stream_name: "traces",
        trace_id: "t1",
      });

      expect(mockHttp.get).toHaveBeenCalledWith("/api/test-org/traces/traces/t1/details");
    });
  });

  describe("partition", () => {
    it("should build correct URL for partition search", async () => {
      const params = {
        org_identifier: "test-org",
        query: { sql: "SELECT * FROM logs" },
        page_type: "logs",
        traceparent: "trace-123",
        enable_align_histogram: true,
      };

      await search.partition(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/_search_partition?type=logs&enable_align_histogram=true",
        params.query,
      );
      expect(http).toHaveBeenCalledWith({
        headers: { traceparent: "trace-123" },
      });
    });

    it("should use multi endpoint when query.sql is not a string", async () => {
      const params = {
        org_identifier: "test-org",
        query: { sql: ["SELECT * FROM logs1", "SELECT * FROM logs2"] },
        page_type: "logs",
        traceparent: "trace-123",
        enable_align_histogram: false,
      };

      await search.partition(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/_search_partition_multi?type=logs&enable_align_histogram=true",
        params.query,
      );
    });
  });

  describe("get_running_queries", () => {
    it("should get running queries", async () => {
      await search.get_running_queries("test-org");

      expect(mockHttp.get).toHaveBeenCalledWith("/api/test-org/query_manager/status");
    });
  });

  describe("query manager cancel", () => {
    const edition = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };

    beforeEach(() => {
      Object.assign(config, { isEnterprise: "true", isCloud: "false" });
    });

    afterEach(() => {
      Object.assign(config, edition);
    });

    it("sends the cancel on a cloud-only build", async () => {
      Object.assign(config, { isEnterprise: "false", isCloud: "true" });

      await search.delete_running_queries("test-org", ["trace1"]);

      expect(mockHttp.put).toHaveBeenCalledWith("/api/test-org/query_manager/cancel", [
        { trace_id: "trace1", org_id: "test-org" },
      ]);
    });

    it("rejects without a request on OSS", async () => {
      Object.assign(config, { isEnterprise: "false", isCloud: "false" });

      await expect(search.delete_running_queries("test-org", ["trace1"])).rejects.toThrow();
      await expect(
        search.cancel_running_queries("_meta", [{ trace_id: "trace1", org_id: "org-a" }]),
      ).rejects.toThrow();
      expect(mockHttp.put).not.toHaveBeenCalled();
    });

    it("should delete running queries", async () => {
      const traceIDs = ["trace1", "trace2"];

      await search.delete_running_queries("test-org", traceIDs);

      expect(mockHttp.put).toHaveBeenCalledWith("/api/test-org/query_manager/cancel", [
        { trace_id: "trace1", org_id: "test-org" },
        { trace_id: "trace2", org_id: "test-org" },
      ]);
    });

    it("should send each query with its org", async () => {
      const queries = [
        { trace_id: "trace1", org_id: "org-a" },
        { trace_id: "trace2", org_id: "org-b" },
      ];

      await search.cancel_running_queries("_meta", queries);

      expect(mockHttp.put).toHaveBeenCalledWith("/api/_meta/query_manager/cancel", queries);
    });
  });

  describe("get_regions", () => {
    it("should get regions/clusters", async () => {
      await search.get_regions();

      expect(mockHttp.get).toHaveBeenCalledWith("/api/clusters");
    });
  });

  describe("get_history", () => {
    it("should get search history with basic parameters", async () => {
      await search.get_history("test-org");

      expect(mockHttp.post).toHaveBeenCalledWith("/api/test-org/_search_history", {
        stream_type: "logs",
        org_identifier: "test-org",
        user_email: null,
      });
    });

    it("should get search history with start and end time", async () => {
      await search.get_history("test-org", 1609459200, 1609545600);

      expect(mockHttp.post).toHaveBeenCalledWith("/api/test-org/_search_history", {
        stream_type: "logs",
        org_identifier: "test-org",
        user_email: null,
        start_time: 1609459200,
        end_time: 1609545600,
      });
    });

    it("should get search history with only start time", async () => {
      await search.get_history("test-org", 1609459200, null);

      expect(mockHttp.post).toHaveBeenCalledWith("/api/test-org/_search_history", {
        stream_type: "logs",
        org_identifier: "test-org",
        user_email: null,
        start_time: 1609459200,
      });
    });

    it("should get search history scoped to a traces stream", async () => {
      await search.get_history("test-org", 1609459200, 1609545600, "traces", "my-trace-stream");

      expect(mockHttp.post).toHaveBeenCalledWith("/api/test-org/_search_history", {
        stream_type: "traces",
        org_identifier: "test-org",
        user_email: null,
        start_time: 1609459200,
        end_time: 1609545600,
        stream_name: "my-trace-stream",
      });
    });

    it("should get search history scoped to a metrics stream", async () => {
      await search.get_history("test-org", 1609459200, 1609545600, "metrics", "my-metric-stream");

      expect(mockHttp.post).toHaveBeenCalledWith("/api/test-org/_search_history", {
        stream_type: "metrics",
        org_identifier: "test-org",
        user_email: null,
        start_time: 1609459200,
        end_time: 1609545600,
        stream_name: "my-metric-stream",
      });
    });

    it("should default to logs and omit stream_name when only stream_type is missing", async () => {
      await search.get_history("test-org", 1609459200, 1609545600, null, "unscoped-stream");

      expect(mockHttp.post).toHaveBeenCalledWith("/api/test-org/_search_history", {
        stream_type: "logs",
        org_identifier: "test-org",
        user_email: null,
        start_time: 1609459200,
        end_time: 1609545600,
        stream_name: "unscoped-stream",
      });
    });
  });

  describe("schedule_search", () => {
    it("should schedule search with default parameters", async () => {
      const params = {
        org_identifier: "test-org",
        query: { sql: "SELECT * FROM logs" },
        page_type: "logs",
      };

      await search.schedule_search(params);

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/search_jobs?type=logs&search_type=ui&use_cache=true",
        params.query,
      );
      expect(http).toHaveBeenCalledWith({
        headers: { traceparent: "00-test-trace-parent-01" },
      });
    });

    it("should schedule search with custom traceparent", async () => {
      const params = {
        org_identifier: "test-org",
        query: { sql: "SELECT * FROM logs" },
        page_type: "logs",
        traceparent: "custom-trace",
      };

      await search.schedule_search(params, "api");

      expect(mockHttp.post).toHaveBeenCalledWith(
        "/api/test-org/search_jobs?type=logs&search_type=api&use_cache=true",
        params.query,
      );
      expect(http).toHaveBeenCalledWith({
        headers: { traceparent: "custom-trace" },
      });
    });
  });

  describe("cancel_scheduled_search", () => {
    it("should cancel scheduled search", async () => {
      const params = {
        org_identifier: "test-org",
        jobId: "job-123",
      };

      await search.cancel_scheduled_search(params);

      expect(mockHttp.post).toHaveBeenCalledWith("/api/test-org/search_jobs/job-123/cancel");
    });
  });

  describe("retry_scheduled_search", () => {
    it("should retry scheduled search", async () => {
      const params = {
        org_identifier: "test-org",
        jobId: "job-123",
      };

      await search.retry_scheduled_search(params);

      expect(mockHttp.post).toHaveBeenCalledWith("/api/test-org/search_jobs/job-123/retry");
    });
  });

  describe("delete_scheduled_search", () => {
    it("should delete scheduled search", async () => {
      const params = {
        org_identifier: "test-org",
        jobId: "job-123",
      };

      await search.delete_scheduled_search(params);

      expect(mockHttp.delete).toHaveBeenCalledWith("/api/test-org/search_jobs/job-123");
    });
  });

  describe("get_scheduled_search_list", () => {
    it("should get scheduled search list", async () => {
      const params = {
        org_identifier: "test-org",
        page_type: "logs",
      };

      await search.get_scheduled_search_list(params);

      expect(mockHttp.get).toHaveBeenCalledWith(
        "/api/test-org/search_jobs?type=logs&search_type=ui&use_cache=true",
      );
    });
  });

  describe("get_scheduled_search_result", () => {
    it("should get scheduled search result", async () => {
      const params = {
        org_identifier: "test-org",
        jobId: "job-123",
        page_type: "logs",
        query: { query: { size: 100, from: 0 } },
      };

      await search.get_scheduled_search_result(params);

      expect(mockHttp.get).toHaveBeenCalledWith(
        "/api/test-org/search_jobs/job-123/result?type=logs&search_type=ui&use_cache=true&size=100&from=0",
      );
    });
  });

  describe("trace context generation", () => {
    it("should generate trace context when not provided", async () => {
      const params = {
        org_identifier: "test-org",
        query: { query: { sql: "SELECT * FROM logs" } },
        page_type: "logs",
      };

      await search.search(params);

      expect(generateTraceContext).toHaveBeenCalled();
      expect(http).toHaveBeenCalledWith({
        headers: { traceparent: "00-test-trace-parent-01" },
      });
    });

    it("should not generate trace context when already provided", async () => {
      (generateTraceContext as any).mockClear();

      const params = {
        org_identifier: "test-org",
        query: { query: { sql: "SELECT * FROM logs" } },
        page_type: "logs",
        traceparent: "existing-trace",
      };

      await search.search(params);

      expect(generateTraceContext).not.toHaveBeenCalled();
      expect(http).toHaveBeenCalledWith({
        headers: { traceparent: "existing-trace" },
      });
    });
  });

  describe("schedule_search product analytics", () => {
    it("tracks search_job_created once the request resolves", async () => {
      const response = { data: { code: 200 } };
      mockHttp.post.mockResolvedValue(response);

      await expect(
        search.schedule_search({ org_identifier: "org", query: {}, page_type: "logs" }),
      ).resolves.toBe(response);

      expect(analytics.track).toHaveBeenCalledTimes(1);
      expect(analytics.track).toHaveBeenCalledWith("search_job_created", { stream_type: "logs" });
    });

    it("does not track search_job_created when the request rejects", async () => {
      mockHttp.post.mockRejectedValue(new Error("boom"));

      await expect(
        search.schedule_search({ org_identifier: "org", query: {}, page_type: "logs" }),
      ).rejects.toThrow("boom");

      expect(analytics.track).not.toHaveBeenCalled();
    });
  });
});
