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
import { b64DecodeUnicode } from "@/utils/zincutils";

const { labelValues, labels, metricsQuery } = vi.hoisted(() => ({
  labelValues: vi.fn(),
  labels: vi.fn(),
  metricsQuery: vi.fn(),
}));

vi.mock("@/services/metrics", () => ({ default: { labelValues, labels } }));
vi.mock("@/services/search", () => ({ default: { metrics_query: metricsQuery } }));

import {
  clearMetricScanCache,
  getQueryVariableErrorMessage,
  loadQueryVariableValues,
  QueryVariableCancelledError,
  runSqlVariableQueryOnStream,
  toPromSeconds,
  type QueryVariableLoadParams,
} from "./queryVariableLoader";
import { buildAutoPromqlQuery, substituteQueryVariables } from "./queryVariableUtils";

const baseParams = (overrides: Partial<QueryVariableLoadParams>): QueryVariableLoadParams => ({
  query: "",
  language: "promql",
  maxRecords: 10,
  startTime: 1000,
  endTime: 2000,
  orgId: "org",
  runSql: vi.fn(),
  ...overrides,
});

const promOk = (data: unknown) => ({ data: { status: "success", data } });

describe("loadQueryVariableValues — PromQL", () => {
  beforeEach(() => {
    labelValues.mockReset();
    labels.mockReset();
    metricsQuery.mockReset();
    clearMetricScanCache();
  });

  it("label_values(label) asks /label/{label}/values without a matcher", async () => {
    labelValues.mockResolvedValue(promOk(["api", "web", "api"]));
    const result = await loadQueryVariableValues(baseParams({ query: "label_values(job)" }));
    expect(labelValues).toHaveBeenCalledWith({
      org_identifier: "org",
      start_time: 1000,
      end_time: 2000,
      label: "job",
      match: undefined,
    });
    expect(result.options).toEqual([
      { label: "api", value: "api" },
      { label: "web", value: "web" },
    ]);
  });

  it("sends Prometheus unix seconds whatever unit the caller passes", async () => {
    expect(toPromSeconds(1_792_062_830_486_000)).toBe(1_792_062_830);
    expect(toPromSeconds(1_792_062_830_486)).toBe(1_792_062_830);
    expect(toPromSeconds(1_792_062_830)).toBe(1_792_062_830);

    labelValues.mockResolvedValue(promOk(["api"]));
    metricsQuery.mockResolvedValue({ data: { status: "success", data: { result: [] } } });
    const dashboardRange = { startTime: 1_792_059_230_486_000, endTime: 1_792_062_830_486_000 };
    await loadQueryVariableValues(
      baseParams({ query: "label_values(up, job)", ...dashboardRange }),
    );
    expect(labelValues).toHaveBeenCalledWith(
      expect.objectContaining({ start_time: 1_792_059_230, end_time: 1_792_062_830 }),
    );
    await loadQueryVariableValues(baseParams({ query: "query_result(up)", ...dashboardRange }));
    expect(metricsQuery).toHaveBeenCalledWith(expect.objectContaining({ end_time: 1_792_062_830 }));
  });

  it("runs an auto PromQL variable as one scoped label lookup with its filters as matchers", async () => {
    labelValues.mockResolvedValue(promOk(["api", "web"]));
    const query = substituteQueryVariables(
      buildAutoPromqlQuery({
        stream: "http_requests_total",
        field: "job",
        filter: [
          { name: "env", operator: "=", value: "$env" },
          { name: "code", operator: "!=", value: "500" },
        ],
      }),
      [{ name: "env", value: ["prod", "stage"], multiSelect: true, isVariablePartialLoaded: true }],
      "promql",
    );
    const result = await loadQueryVariableValues(baseParams({ query }));
    expect(labelValues).toHaveBeenCalledTimes(1);
    expect(labelValues).toHaveBeenCalledWith(
      expect.objectContaining({
        label: "job",
        match: 'http_requests_total{env=~"prod|stage",code!="500"}',
      }),
    );
    expect(result.options.map((o) => o.value)).toEqual(["api", "web"]);
  });

  it("label_values(label) unions the label across metrics when the backend needs a metric", async () => {
    labelValues.mockImplementation(async ({ label, match }: any) => {
      if (label === "__name__") return promOk(["up", "kube_pod_info", "no_job"]);
      if (!match) return { data: { status: "error", error: "match[] must specify a metric" } };
      if (match === "no_job") throw new Error("label not found");
      return promOk(match === "up" ? ["web", "api"] : ["api", "kube"]);
    });
    const result = await loadQueryVariableValues(baseParams({ query: "label_values(job)" }));
    expect(result.options.map((o) => o.value)).toEqual(["api", "kube", "web"]);
    expect(labelValues).toHaveBeenCalledWith(
      expect.objectContaining({ label: "job", match: "up" }),
    );
  });

  it("label_values(selector, label) passes the selector as match[]", async () => {
    labelValues.mockResolvedValue(promOk(["a", "b", "c"]));
    const result = await loadQueryVariableValues(
      baseParams({ query: 'label_values(up{job="api"}, instance)', maxRecords: 2 }),
    );
    expect(labelValues).toHaveBeenCalledWith(
      expect.objectContaining({ label: "instance", match: 'up{job="api"}' }),
    );
    expect(result.options.map((o) => o.value)).toEqual(["a", "b"]);
    expect(result.capped).toBe(true);
  });

  it("keeps only values holding the search text before capping", async () => {
    const hosts = Array.from({ length: 15 }, (_, i) => `host${i + 1}`);
    labelValues.mockResolvedValue(promOk(hosts));
    const result = await loadQueryVariableValues(
      baseParams({ query: "label_values(up, instance)", maxRecords: 2, search: "host15" }),
    );
    expect(result.options.map((o) => o.value)).toEqual(["host15"]);
    expect(result.capped).toBe(false);
  });

  it("counts only matching values while it unions a label across metrics", async () => {
    labelValues.mockImplementation(async ({ label, match }: any) => {
      if (label === "__name__") return promOk(["a", "b"]);
      if (!match) return { data: { status: "error", error: "match[] must specify a metric" } };
      return promOk(match === "a" ? ["x1", "x2", "x3"] : ["y9"]);
    });
    const result = await loadQueryVariableValues(
      baseParams({ query: "label_values(job)", maxRecords: 1, search: "y" }),
    );
    expect(result.options.map((o) => o.value)).toEqual(["y9"]);
  });

  it("serves search updates from one cached scan across metrics", async () => {
    const names = Array.from({ length: 200 }, (_, i) => `m${String(i).padStart(3, "0")}`);
    labelValues.mockImplementation(async ({ label, match }: { label: string; match?: string }) => {
      if (label === "__name__") return promOk(names);
      if (!match) return { data: { status: "error", error: "match[] must specify a metric" } };
      return promOk([`job-${match}`]);
    });
    const params = baseParams({ query: "label_values(job)", maxRecords: 1000 });
    const loaded = await loadQueryVariableValues(params);
    expect(loaded.options).toHaveLength(200);
    for (let i = 0; i < 10; i++) {
      const result = await loadQueryVariableValues({ ...params, search: `m${i}` });
      expect(result.options.every((o) => o.value.includes(`m${i}`))).toBe(true);
    }
    // The unscoped lookup, the metric names, then one lookup per metric.
    expect(labelValues).toHaveBeenCalledTimes(202);
  });

  it("stops the scan once a value past the cap is found and resumes it for a search", async () => {
    const names = Array.from({ length: 40 }, (_, i) => `m${i}`);
    labelValues.mockImplementation(async ({ label, match }: { label: string; match?: string }) => {
      if (label === "__name__") return promOk(names);
      if (!match) return { data: { status: "error", error: "match[] must specify a metric" } };
      return promOk([`job-${match}`]);
    });
    const params = baseParams({ query: "label_values(job)", maxRecords: 5 });
    const loaded = await loadQueryVariableValues(params);
    expect(loaded.capped).toBe(true);
    expect(labelValues).toHaveBeenCalledTimes(10);

    const found = await loadQueryVariableValues({ ...params, search: "m39" });
    expect(found.options.map((o) => o.value)).toEqual(["job-m39"]);
    expect(found.capped).toBe(false);
    expect(labelValues).toHaveBeenCalledTimes(42);
  });

  it("marks the scan capped when the label exists only past the scanned metric names", async () => {
    const names = Array.from({ length: 203 }, (_, i) => `m${String(i + 1).padStart(3, "0")}`);
    labelValues.mockImplementation(async ({ label, match }: { label: string; match?: string }) => {
      if (label === "__name__") return promOk(names);
      if (!match) return { data: { status: "error", error: "match[] must specify a metric" } };
      if (Number(match.slice(1)) <= 200) throw new Error("label not found");
      return promOk([`job-${match}`]);
    });
    const result = await loadQueryVariableValues(baseParams({ query: "label_values(job)" }));
    expect(result.options).toEqual([]);
    expect(result.capped).toBe(true);
    expect(result.metricsTruncated).toBe(true);
  });

  it("does not mark the scan capped when every metric name was read", async () => {
    labelValues.mockImplementation(async ({ label, match }: { label: string; match?: string }) => {
      if (label === "__name__") return promOk(["a", "b"]);
      if (!match) return { data: { status: "error", error: "match[] must specify a metric" } };
      return promOk([match]);
    });
    const result = await loadQueryVariableValues(baseParams({ query: "label_values(job)" }));
    expect(result.capped).toBe(false);
  });

  it("retries the unscoped lookup once the cached scan expires", async () => {
    let unscopedFails = true;
    labelValues.mockImplementation(async ({ label, match }: { label: string; match?: string }) => {
      if (label === "__name__") return promOk(["a"]);
      if (!match) {
        if (unscopedFails) throw new Error("transient");
        return promOk(["direct"]);
      }
      return promOk(["scanned"]);
    });
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const params = baseParams({ query: "label_values(job)" });
      await loadQueryVariableValues(params);
      unscopedFails = false;
      const cached = await loadQueryVariableValues(params);
      expect(cached.options.map((o) => o.value)).toEqual(["scanned"]);
      const unscopedCalls = () => labelValues.mock.calls.filter(([args]) => !args.match).length;
      // The unscoped lookup and the metric names.
      expect(unscopedCalls()).toBe(2);

      now.mockReturnValue(1_000_000 + 60_001);
      const fresh = await loadQueryVariableValues(params);
      expect(fresh.options.map((o) => o.value)).toEqual(["direct"]);
      expect(fresh.metricsTruncated).toBeFalsy();
      expect(unscopedCalls()).toBe(3);
    } finally {
      now.mockRestore();
    }
  });

  it("shares one metric-name lookup between concurrent loads", async () => {
    labelValues.mockImplementation(async ({ label, match }: { label: string; match?: string }) => {
      if (label === "__name__") return promOk(["a", "b"]);
      if (!match) return { data: { status: "error", error: "match[] must specify a metric" } };
      return promOk([`job-${match}`]);
    });
    const params = baseParams({ query: "label_values(job)" });
    const [first, second] = await Promise.all([
      loadQueryVariableValues(params),
      loadQueryVariableValues(params),
    ]);
    expect(first.options.map((o) => o.value)).toEqual(["job-a", "job-b"]);
    expect(second.options.map((o) => o.value)).toEqual(["job-a", "job-b"]);
    const nameCalls = labelValues.mock.calls.filter(([args]) => args.label === "__name__");
    expect(nameCalls).toHaveLength(1);
  });

  it("does not cache a failed metric-name lookup", async () => {
    let namesFail = true;
    labelValues.mockImplementation(async ({ label, match }: { label: string; match?: string }) => {
      if (label === "__name__") {
        if (namesFail) throw new Error("names down");
        return promOk(["a"]);
      }
      if (!match) return { data: { status: "error", error: "match[] must specify a metric" } };
      return promOk(["job-a"]);
    });
    const params = baseParams({ query: "label_values(job)" });
    await expect(loadQueryVariableValues(params)).rejects.toThrow("names down");
    namesFail = false;
    const result = await loadQueryVariableValues(params);
    expect(result.options.map((o) => o.value)).toEqual(["job-a"]);
  });

  it("label_names() reads /labels", async () => {
    labels.mockResolvedValue(promOk(["job", "instance"]));
    const result = await loadQueryVariableValues(baseParams({ query: "label_names()" }));
    expect(labels).toHaveBeenCalledWith(expect.objectContaining({ match: undefined }));
    expect(result.options.map((o) => o.value)).toEqual(["job", "instance"]);
  });

  it("metrics(regex) filters metric names", async () => {
    labelValues.mockResolvedValue(promOk(["node_cpu", "up", "node_memory"]));
    const result = await loadQueryVariableValues(baseParams({ query: "metrics(^node_)" }));
    expect(labelValues).toHaveBeenCalledWith(expect.objectContaining({ label: "__name__" }));
    expect(result.options.map((o) => o.value)).toEqual(["node_cpu", "node_memory"]);
  });

  it("looks up label_names() and metrics() over 30 days so stream-stats lag can't hide live metrics", async () => {
    const end = 1_794_552_452;
    const window = { startTime: end - 3600, endTime: end };
    const monthStart = end - 30 * 24 * 3600;
    // A fresh metric is visible in the short window while older live ones only show over the long one.
    const lagged =
      (fresh: unknown[], all: unknown[]) =>
      async ({ start_time }: any) =>
        promOk(start_time <= monthStart ? all : fresh);
    labels.mockImplementation(lagged(["cluster"], ["cluster", "job"]));
    labelValues.mockImplementation(lagged(["new_metric"], ["new_metric", "up", "kube_pod_info"]));

    const names = await loadQueryVariableValues(baseParams({ query: "label_names()", ...window }));
    expect(names.options.map((o) => o.value)).toEqual(["cluster", "job"]);
    expect(labels.mock.calls.map(([args]) => args.start_time)).toEqual([monthStart]);

    const metrics = await loadQueryVariableValues(baseParams({ query: "metrics(.*)", ...window }));
    expect(metrics.options.map((o) => o.value)).toEqual(["new_metric", "up", "kube_pod_info"]);
  });

  it("metrics with an invalid regex fails with a readable message", async () => {
    labelValues.mockResolvedValue(promOk([]));
    await expect(loadQueryVariableValues(baseParams({ query: "metrics([)" }))).rejects.toThrow(
      "Invalid regular expression",
    );
  });

  it("query_result renders each series as text from an instant query at the end time", async () => {
    metricsQuery.mockResolvedValue({
      data: {
        status: "success",
        data: {
          resultType: "vector",
          result: [{ metric: { __name__: "up", job: "api" }, value: [1700000000, "1"] }],
        },
      },
    });
    const result = await loadQueryVariableValues(baseParams({ query: "query_result(up)" }));
    expect(metricsQuery).toHaveBeenCalledWith({
      org_identifier: "org",
      query: "up",
      end_time: 2000,
    });
    expect(result.options).toEqual([
      { label: 'up{job="api"} 1 1700000000000', value: 'up{job="api"} 1 1700000000000' },
    ]);
  });

  it("rejects an unsupported query before calling the API", async () => {
    await expect(loadQueryVariableValues(baseParams({ query: "up" }))).rejects.toThrow(
      "label_values",
    );
    expect(labelValues).not.toHaveBeenCalled();
  });

  it("surfaces a Prometheus error body", async () => {
    labelValues.mockResolvedValue({ data: { status: "error", error: "bad matcher" } });
    await expect(
      loadQueryVariableValues(baseParams({ query: "label_values(job)" })),
    ).rejects.toThrow("bad matcher");
  });
});

describe("loadQueryVariableValues — SQL", () => {
  it("asks for one row past the cap and maps value and label columns", async () => {
    const runSql = vi.fn().mockResolvedValue([
      { id: "1", name: "One" },
      { id: "2", name: "Two" },
      { id: "3", name: "Three" },
    ]);
    const result = await loadQueryVariableValues(
      baseParams({
        language: "sql",
        query: "SELECT id, name FROM t",
        streamType: "logs",
        valueField: "id",
        labelField: "name",
        maxRecords: 2,
        runSql,
      }),
    );
    expect(runSql).toHaveBeenCalledWith({
      sql: "SELECT id, name FROM t",
      streamType: "logs",
      startTime: 1000,
      endTime: 2000,
      size: 3,
    });
    expect(result.options).toEqual([
      { label: "One", value: "1" },
      { label: "Two", value: "2" },
    ]);
    expect(result.capped).toBe(true);
    expect(result.columns).toEqual(["id", "name"]);
  });

  const sqlLoad = (runSql: QueryVariableLoadParams["runSql"], overrides = {}) =>
    loadQueryVariableValues(
      baseParams({
        language: "sql",
        query: "SELECT v FROM t;",
        maxRecords: 2,
        runSql,
        ...overrides,
      }),
    );

  it("asks again for one row per value when duplicate rows fill the cap", async () => {
    const rawRows = [
      { _timestamp: 3, v: "a" },
      { _timestamp: 2, v: "a" },
      { _timestamp: 1, v: "a" },
    ];
    const runSql = vi
      .fn()
      .mockResolvedValueOnce(rawRows)
      .mockResolvedValueOnce([{ v: "a" }, { v: "b" }]);
    const result = await sqlLoad(runSql);
    expect(runSql).toHaveBeenCalledTimes(2);
    expect(runSql.mock.calls[1][0]).toMatchObject({
      sql: 'SELECT "v" FROM (SELECT v FROM t) GROUP BY "v" ORDER BY "v"',
      size: 3,
    });
    expect(result.options.map((o) => o.value)).toEqual(["a", "b"]);
    expect(result.capped).toBe(false);
    expect(result.rows).toEqual(rawRows);
    expect(result.columns).toEqual(["_timestamp", "v"]);
  });

  it("caps on distinct values and keeps the label column in the distinct query", async () => {
    const runSql = vi
      .fn()
      .mockResolvedValueOnce([
        { id: "1", name: "One" },
        { id: "1", name: "One" },
        { id: "1", name: "One" },
      ])
      .mockResolvedValueOnce([
        { id: "1", name: "One" },
        { id: "2", name: "Two" },
        { id: "3", name: "Three" },
      ]);
    const result = await sqlLoad(runSql, { valueField: "id", labelField: "name" });
    expect(runSql.mock.calls[1][0].sql).toBe(
      'SELECT "id", MIN("name") AS "name" FROM (SELECT v FROM t) GROUP BY "id" ORDER BY "id"',
    );
    expect(result.options).toEqual([
      { value: "1", label: "One" },
      { value: "2", label: "Two" },
    ]);
    expect(result.capped).toBe(true);
  });

  it("runs once when the rows fit, or already hold more values than the cap", async () => {
    const fits = vi.fn().mockResolvedValue([{ v: "a" }, { v: "a" }]);
    expect((await sqlLoad(fits)).capped).toBe(false);
    const full = vi.fn().mockResolvedValue([{ v: "a" }, { v: "b" }, { v: "c" }]);
    expect((await sqlLoad(full)).capped).toBe(true);
    expect(fits).toHaveBeenCalledTimes(1);
    expect(full).toHaveBeenCalledTimes(1);
  });

  it("keeps the first result, marked capped, when the distinct query fails", async () => {
    const runSql = vi
      .fn()
      .mockResolvedValueOnce([{ v: "a" }, { v: "a" }, { v: "b" }])
      .mockRejectedValueOnce(new Error("subquery not supported"));
    const result = await sqlLoad(runSql);
    expect(result.options.map((o) => o.value)).toEqual(["a", "b"]);
    expect(result.capped).toBe(true);
  });

  it("searches the shown column of the query's own result on the server", async () => {
    const runSql = vi.fn().mockResolvedValue([{ host: "h15", svc: "host15" }]);
    const result = await sqlLoad(runSql, {
      query: "SELECT host, svc FROM t;",
      valueField: "host",
      labelField: "svc",
      search: "host'15",
      searchColumn: "svc",
    });
    expect(runSql.mock.calls[0][0].sql).toBe(
      `SELECT * FROM (SELECT host, svc FROM t) WHERE str_match("svc", 'host''15')`,
    );
    expect(result.options).toEqual([{ value: "h15", label: "host15" }]);
  });

  it("keeps a quote after a backslash inside the search literal", async () => {
    const runSql = vi.fn().mockResolvedValue([]);
    await sqlLoad(runSql, {
      query: "SELECT host, svc FROM t",
      valueField: "host",
      labelField: "svc",
      search: "a\\'b",
      searchColumn: "svc",
    });
    expect(runSql.mock.calls[0][0].sql).toBe(
      `SELECT * FROM (SELECT host, svc FROM t) WHERE str_match("svc", 'a' || chr(92) || '''b')`,
    );
  });

  it("passes a cancel of the distinct query through", async () => {
    const runSql = vi
      .fn()
      .mockResolvedValueOnce([{ v: "a" }, { v: "a" }, { v: "a" }])
      .mockRejectedValueOnce(new QueryVariableCancelledError());
    await expect(sqlLoad(runSql)).rejects.toBeInstanceOf(QueryVariableCancelledError);
  });
});

describe("runSqlVariableQueryOnStream", () => {
  const stream = () => {
    const calls: any[] = [];
    const fetchStream = vi.fn((payload: any, handlers: any) => {
      calls.push({ payload, handlers });
    });
    return { fetchStream, calls };
  };
  const request = {
    sql: "SELECT 1",
    startTime: 1,
    endTime: 2,
    size: 11,
    orgId: "org",
    traceId: "trace",
  };

  it("posts a base64 search request and collects the hits of every partition", async () => {
    const { fetchStream, calls } = stream();
    const promise = runSqlVariableQueryOnStream(fetchStream, { ...request, streamType: "traces" });
    const { payload, handlers } = calls[0];
    expect(payload.type).toBe("search");
    expect(payload.pageType).toBe("traces");
    expect(payload.queryReq.encoding).toBe("base64");
    expect(payload.queryReq.query.size).toBe(11);
    expect(b64DecodeUnicode(payload.queryReq.query.sql)).toBe("SELECT 1");

    handlers.data(payload, {
      type: "search_response_hits",
      content: { results: { hits: [{ a: 1 }] } },
    });
    handlers.data(payload, {
      type: "search_response_hits",
      content: { results: { hits: [{ a: 2 }] } },
    });
    handlers.data(payload, { type: "end" });
    await expect(promise).resolves.toEqual([{ a: 1 }, { a: 2 }]);
  });

  it("replaces rows on each partition of a streaming aggregation", async () => {
    const { fetchStream, calls } = stream();
    const promise = runSqlVariableQueryOnStream(fetchStream, request);
    const { payload, handlers } = calls[0];
    handlers.data(payload, {
      type: "search_response_metadata",
      content: { results: { streaming_aggs: true } },
    });
    handlers.data(payload, {
      type: "search_response_hits",
      content: { results: { hits: [{ a: 1 }] } },
    });
    handlers.data(payload, {
      type: "search_response_hits",
      content: { results: { hits: [{ a: 3 }] } },
    });
    handlers.complete(payload, {});
    await expect(promise).resolves.toEqual([{ a: 3 }]);
  });

  it("rejects with the server message on an error event", async () => {
    const { fetchStream, calls } = stream();
    const promise = runSqlVariableQueryOnStream(fetchStream, request);
    const { payload, handlers } = calls[0];
    handlers.data(payload, {
      type: "error",
      content: { message: "Search error", error_detail: "column x not found" },
    });
    await expect(promise).rejects.toThrow("column x not found");
  });

  it("rejects with a cancelled error on cancel_response", async () => {
    const { fetchStream, calls } = stream();
    const promise = runSqlVariableQueryOnStream(fetchStream, request);
    calls[0].handlers.data(calls[0].payload, { type: "cancel_response", content: {} });
    await expect(promise).rejects.toBeInstanceOf(QueryVariableCancelledError);
  });

  it("rejects when the stream errors", async () => {
    const { fetchStream, calls } = stream();
    const promise = runSqlVariableQueryOnStream(fetchStream, request);
    calls[0].handlers.error(calls[0].payload, { status: 400, message: "bad sql" });
    await expect(promise).rejects.toThrow("bad sql");
  });
});

describe("getQueryVariableErrorMessage", () => {
  it("prefers the detailed message", () => {
    expect(getQueryVariableErrorMessage({ response: { data: { message: "m" } } })).toBe("m");
    expect(getQueryVariableErrorMessage(new Error("boom"))).toBe("boom");
  });
});

describe("loadQueryVariableValues — PromQL cancellation", () => {
  beforeEach(() => {
    labelValues.mockReset();
    labels.mockReset();
    metricsQuery.mockReset();
    clearMetricScanCache();
  });

  it("sends the caller's signal with every metrics request", async () => {
    const { signal } = new AbortController();
    labelValues.mockResolvedValue(promOk(["a"]));
    labels.mockResolvedValue(promOk(["job"]));
    metricsQuery.mockResolvedValue({ data: { status: "success", data: { result: [] } } });
    await loadQueryVariableValues(baseParams({ query: "label_values(up, job)", signal }));
    await loadQueryVariableValues(baseParams({ query: "label_names(up)", signal }));
    await loadQueryVariableValues(baseParams({ query: "metrics(.*)", signal }));
    await loadQueryVariableValues(baseParams({ query: "query_result(up)", signal }));
    expect(labelValues.mock.calls.every(([args]) => args.signal === signal)).toBe(true);
    expect(labels).toHaveBeenCalledWith(expect.objectContaining({ signal }));
    expect(metricsQuery).toHaveBeenCalledWith(expect.objectContaining({ signal }));
  });

  it("stops the scan across metrics once the signal aborts", async () => {
    const controller = new AbortController();
    const names = Array.from({ length: 40 }, (_, i) => `m${i}`);
    labelValues.mockImplementation(async ({ label, match }: any) => {
      if (label === "__name__") return promOk(names);
      if (!match) return { data: { status: "error", error: "match[] must specify a metric" } };
      controller.abort();
      return promOk([]);
    });
    await expect(
      loadQueryVariableValues(
        baseParams({ query: "label_values(job)", signal: controller.signal }),
      ),
    ).rejects.toBeInstanceOf(QueryVariableCancelledError);
    // The unscoped lookup, the metric names, then one batch of eight.
    expect(labelValues).toHaveBeenCalledTimes(10);
  });

  it("loads its own scan when another caller cancels the shared one", async () => {
    const controller = new AbortController();
    let nameCalls = 0;
    labelValues.mockImplementation(async ({ label, match }: { label: string; match?: string }) => {
      if (label === "__name__") {
        nameCalls += 1;
        if (nameCalls === 1) controller.abort();
        return promOk(["a"]);
      }
      if (!match) return { data: { status: "error", error: "match[] must specify a metric" } };
      return promOk(["job-a"]);
    });
    const [cancelled, kept] = await Promise.allSettled([
      loadQueryVariableValues(
        baseParams({ query: "label_values(job)", signal: controller.signal }),
      ),
      loadQueryVariableValues(baseParams({ query: "label_values(job)" })),
    ]);
    expect(cancelled.status).toBe("rejected");
    expect(kept.status === "fulfilled" && kept.value.options.map((o) => o.value)).toEqual([
      "job-a",
    ]);
    expect(nameCalls).toBe(2);
  });

  it("does not fall back to the scan when the first lookup was cancelled", async () => {
    const controller = new AbortController();
    labelValues.mockImplementation(async () => {
      controller.abort();
      throw new Error("canceled");
    });
    await expect(
      loadQueryVariableValues(
        baseParams({ query: "label_values(job)", signal: controller.signal }),
      ),
    ).rejects.toBeInstanceOf(QueryVariableCancelledError);
    expect(labelValues).toHaveBeenCalledTimes(1);
  });
});
