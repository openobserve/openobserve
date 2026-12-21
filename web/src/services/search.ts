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

import { generateTraceContext } from "@/utils/zincutils";
import { patchLargeNumbersInJson } from "@/utils/nsFieldsPatch";
import http from "./http";
import { ownTraceparentConfig } from "./ownTraceparent";
import { hasQueryManager } from "@/utils/queryManager";
import analytics from "./product_analytics";
import type {
  OrgTraceTimeRangeResponse,
  TraceTimeRangeOptions,
} from "@/ts/interfaces/traces/traceTimeRange.types";
import type { ExemplarApiResponse } from "@/ts/interfaces/exemplars";
import type { AxiosResponse } from "axios";

const search = {
  search: (
    {
      org_identifier,
      query,
      page_type = "logs",
      traceparent,
      dashboard_id,
      dashboard_name,
      folder_id,
      folder_name,
      panel_id,
      panel_name,
      run_id,
      tab_id,
      tab_name,
      is_ui_histogram,
      validate,
      signal,
      security_scope,
      cancel_by_traceparent,
    }: {
      org_identifier: string;
      query: any;
      page_type: string;
      traceparent?: string;
      dashboard_id?: string;
      dashboard_name?: string;
      folder_id?: string;
      folder_name?: string;
      panel_id?: string;
      panel_name?: string;
      run_id?: string;
      tab_id?: string;
      tab_name?: string;
      is_ui_histogram?: boolean;
      validate?: boolean;
      /** A Security page's search, which Security read may run on the org's Security sources. */
      security_scope?: boolean;
      /**
       * Aborts the request. Callers that leave a view mid-query should pass one and
       * abort on unmount: an abandoned search still occupies a slot in the server's
       * work-group concurrency queue until it completes, and queries that queue behind
       * a full group and are then cancelled come back as HTTP 429
       * (ErrorCodes::SearchCancelQuery maps to 429). Optional, so existing callers are
       * unaffected.
       */
      signal?: AbortSignal;
      /** The caller cancels this search on the server by its own `traceparent`. */
      cancel_by_traceparent?: boolean;
    },
    search_type: string = "ui",
    useCache?: boolean,
  ) => {
    const ownTrace = cancel_by_traceparent ? ownTraceparentConfig(traceparent) : {};
    if (!traceparent) traceparent = generateTraceContext()?.traceparent;
    const use_cache: boolean =
      useCache ?? ((window as any).use_cache !== undefined ? (window as any).use_cache : true);
    // const url = `/api/${org_identifier}/_search?type=${page_type}&search_type=${search_type}`;
    let url = `/api/${org_identifier}/_search?type=${page_type}&search_type=${search_type}&use_cache=${use_cache}`;
    if (dashboard_id) url += `&dashboard_id=${dashboard_id}`;
    if (dashboard_name) url += `&dashboard_name=${encodeURIComponent(dashboard_name)}`;
    if (folder_id) url += `&folder_id=${folder_id}`;
    if (folder_name) url += `&folder_name=${encodeURIComponent(folder_name)}`;
    if (panel_id) url += `&panel_id=${panel_id}`;
    if (panel_name) url += `&panel_name=${encodeURIComponent(panel_name)}`;
    if (run_id) url += `&run_id=${run_id}`;
    if (tab_id) url += `&tab_id=${tab_id}`;
    if (tab_name) url += `&tab_name=${encodeURIComponent(tab_name)}`;
    if (is_ui_histogram) url += `&is_ui_histogram=${is_ui_histogram}`;
    if (validate) url += `&validate=${validate}`;
    if (security_scope) url += `&security_scope=true`;
    // Built once and reused by every post() branch below, so the signal reaches the
    // multi-stream and aggs paths too — not just the default one. Always patches
    // large integers (any field, e.g. a user-defined `userid`, #14376) so
    // JSON.parse can't silently round them — not just for page_type "traces".
    const baseAxiosConfig = {
      transformResponse: [
        (data: string) => {
          try {
            return JSON.parse(patchLargeNumbersInJson(data));
          } catch {
            return JSON.parse(data);
          }
        },
      ],
    };
    const axiosConfig = { ...baseAxiosConfig, ...ownTrace, ...(signal ? { signal } : {}) };
    if (typeof query.query.sql != "string") {
      url = `/api/${org_identifier}/_search_multi?type=${page_type}&search_type=${search_type}&use_cache=${use_cache}`;
      if (dashboard_id) url += `&dashboard_id=${dashboard_id}`;
      if (dashboard_name) url += `&dashboard_name=${encodeURIComponent(dashboard_name)}`;
      if (folder_id) url += `&folder_id=${folder_id}`;
      if (folder_name) url += `&folder_name=${encodeURIComponent(folder_name)}`;
      if (panel_id) url += `&panel_id=${panel_id}`;
      if (panel_name) url += `&panel_name=${encodeURIComponent(panel_name)}`;
      if (run_id) url += `&run_id=${run_id}`;
      if (tab_id) url += `&tab_id=${tab_id}`;
      if (tab_name) url += `&tab_name=${encodeURIComponent(tab_name)}`;
      if (validate) url += `&validate=${validate}`;
      if (Object.hasOwn(query, "aggs")) {
        return http({ headers: { traceparent } }).post(
          url,
          { ...query.query, aggs: query.aggs },
          axiosConfig,
        );
      } else {
        return http({ headers: { traceparent } }).post(url, query.query, axiosConfig);
      }
    }
    return http({ headers: { traceparent } }).post(url, query, axiosConfig);
  },

  promql_parse_tree: (org_identifier: string, query: string) =>
    http().post(`/api/${org_identifier}/prometheus/api/v1/parse_tree`, { query }),

  result_schema: (
    {
      org_identifier,
      query,
      page_type = "logs",
      traceparent,
      dashboard_id,
      folder_id,
      is_streaming = false,
      cross_linking = false,
    }: {
      org_identifier: string;
      query: any;
      page_type: string;
      traceparent?: string;
      dashboard_id?: string;
      folder_id?: string;
      is_streaming?: boolean;
      cross_linking?: boolean;
    },
    search_type: string = "ui",
  ) => {
    if (!traceparent) traceparent = generateTraceContext()?.traceparent;
    const use_cache: boolean =
      (window as any).use_cache !== undefined ? (window as any).use_cache : true;
    // const url = `/api/${org_identifier}/_search?type=${page_type}&search_type=${search_type}`;
    let url = `/api/${org_identifier}/result_schema?type=${page_type}&search_type=${search_type}&use_cache=${use_cache}&is_streaming=${is_streaming}`;
    if (dashboard_id) url += `&dashboard_id=${dashboard_id}`;
    if (folder_id) url += `&folder_id=${folder_id}`;
    if (cross_linking) url += `&cross_linking=true`;

    return http({ headers: { traceparent } }).post(url, query);
  },

  search_around: ({
    org_identifier,
    index,
    key,
    size,
    query_context,
    query_fn,
    stream_type,
    regions,
    clusters,
    is_multistream,
    traceparent,
    body,
    signal,
  }: {
    org_identifier: string;
    index: string;
    key: string;
    size: string;
    query_context: any;
    query_fn: any;
    stream_type: string;
    regions: string;
    clusters: string;
    is_multistream: boolean;
    traceparent: string;
    body: any;
    signal?: AbortSignal;
  }) => {
    // let url = `/api/${org_identifier}/${index}/_around?key=${key}&size=${size}&sql=${query_context}&type=${stream_type}`;
    let url: string = "";
    if (is_multistream) {
      url = `/api/${org_identifier}/${index}/_around_multi?key=${key}&size=${size}&sql=${query_context}&type=${stream_type}`;
    } else {
      url = `/api/${org_identifier}/${index}/_around?key=${key}&size=${size}&sql=${query_context}&type=${stream_type}`;
    }
    if (query_fn.trim() != "") {
      url = url + `&query_fn=${query_fn}`;
    }

    if (regions.trim() != "") {
      url = url + `&regions=${regions}`;
    }

    if (clusters.trim() != "") {
      url = url + `&clusters=${clusters}`;
    }
    const client = http({ headers: { traceparent } });
    // `_around_multi` is GET-only and reads everything from the URL.
    if (is_multistream) return signal ? client.get(url, { signal }) : client.get(url);
    return signal ? client.post(url, body, { signal }) : client.post(url, body);
  },
  metrics_query_range: ({
    org_identifier,
    query,
    start_time,
    end_time,
    step,
    dashboard_id,
    dashboard_name,
    folder_id,
    folder_name,
    panel_id,
    panel_name,
    run_id,
    tab_id,
    tab_name,
    signal,
  }: {
    org_identifier: string;
    query: string;
    start_time: number;
    end_time: number;
    step: string;
    dashboard_id?: string;
    dashboard_name?: string;
    folder_id?: string;
    folder_name?: string;
    panel_id?: string;
    panel_name?: string;
    run_id?: string;
    tab_id?: string;
    tab_name?: string;
    /**
     * Aborts the request. The metrics explorer cancels preview queries on
     * scroll-away, filter change and dialog close; `useCancelQuery` cannot help
     * there, since it only cancels registered server-side trace ids.
     */
    signal?: AbortSignal;
  }) => {
    const use_cache = (window as any).use_cache !== undefined ? (window as any).use_cache : true;
    let url = `/api/${org_identifier}/prometheus/api/v1/query_range?use_cache=${use_cache}&start=${start_time}&end=${end_time}&step=${step}&query=${encodeURIComponent(
      query,
    )}`;
    if (dashboard_id) url += `&dashboard_id=${dashboard_id}`;
    if (dashboard_name) url += `&dashboard_name=${encodeURIComponent(dashboard_name)}`;
    if (folder_id) url += `&folder_id=${folder_id}`;
    if (folder_name) url += `&folder_name=${encodeURIComponent(folder_name)}`;
    if (panel_id) url += `&panel_id=${panel_id}`;
    if (panel_name) url += `&panel_name=${encodeURIComponent(panel_name)}`;
    if (run_id) url += `&run_id=${run_id}`;
    if (tab_id) url += `&tab_id=${tab_id}`;
    if (tab_name) url += `&tab_name=${encodeURIComponent(tab_name)}`;
    // Only pass a config object when there is actually a signal, so callers
    // that don't cancel keep the exact single-argument call they had before.
    return signal ? http().get(url, { signal }) : http().get(url);
  },
  /** Exemplars for the selectors of `query`; the endpoint takes no step and is never cached. */
  metrics_query_exemplars: ({
    org_identifier,
    query,
    start_time,
    end_time,
    dashboard_id,
    dashboard_name,
    folder_id,
    folder_name,
    panel_id,
    panel_name,
    run_id,
    tab_id,
    tab_name,
    signal,
  }: {
    org_identifier: string;
    query: string;
    start_time: number;
    end_time: number;
    dashboard_id?: string;
    dashboard_name?: string;
    folder_id?: string;
    folder_name?: string;
    panel_id?: string;
    panel_name?: string;
    run_id?: string;
    tab_id?: string;
    tab_name?: string;
    signal?: AbortSignal;
  }): Promise<AxiosResponse<ExemplarApiResponse>> => {
    let url = `/api/${org_identifier}/prometheus/api/v1/query_exemplars?start=${start_time}&end=${end_time}&query=${encodeURIComponent(
      query,
    )}`;
    if (dashboard_id) url += `&dashboard_id=${dashboard_id}`;
    if (dashboard_name) url += `&dashboard_name=${encodeURIComponent(dashboard_name)}`;
    if (folder_id) url += `&folder_id=${folder_id}`;
    if (folder_name) url += `&folder_name=${encodeURIComponent(folder_name)}`;
    if (panel_id) url += `&panel_id=${panel_id}`;
    if (panel_name) url += `&panel_name=${encodeURIComponent(panel_name)}`;
    if (run_id) url += `&run_id=${run_id}`;
    if (tab_id) url += `&tab_id=${tab_id}`;
    if (tab_name) url += `&tab_name=${encodeURIComponent(tab_name)}`;
    return signal
      ? http().get<ExemplarApiResponse>(url, { signal })
      : http().get<ExemplarApiResponse>(url);
  },
  /**
   * A Prometheus INSTANT query: one sample evaluated at `end_time`. The
   * endpoint takes no range, so a caller that needs a window must use
   * `metrics_query_range` instead of expecting this to aggregate one.
   */
  metrics_query: ({
    org_identifier,
    query,
    end_time,
    signal,
  }: {
    org_identifier: string;
    query: string;
    end_time: number;
    signal?: AbortSignal;
  }) => {
    const url = `/api/${org_identifier}/prometheus/api/v1/query?time=${end_time}&query=${query}`;
    return signal ? http().get(url, { signal }) : http().get(url);
  },
  get_promql_series: ({
    org_identifier,
    labels,
    start_time,
    end_time,
  }: {
    org_identifier: string;
    labels: string;
    start_time: number;
    end_time: number;
  }) => {
    const url = `/api/${org_identifier}/prometheus/api/v1/series?match[]=${labels}&start=${start_time}&end=${end_time}`;
    return http().get(url);
  },

  get_traces: ({
    org_identifier,
    filter,
    start_time,
    end_time,
    from,
    size,
    stream_name,
  }: {
    org_identifier: string;
    filter: string;
    start_time: number;
    end_time: number;
    from: number;
    size: number;
    stream_name: string;
  }) => {
    const url = `/api/${org_identifier}/${stream_name}/traces/latest?filter=${encodeURIComponent(filter)}&start_time=${start_time}&end_time=${end_time}&from=${from}&size=${size}`;
    return http().get(url);
  },
  get_trace_details: ({
    org_identifier,
    stream_name,
    trace_id,
    start_time,
    end_time,
    hint_ts,
    after_start_time,
    after_span_id,
  }: {
    org_identifier: string;
    stream_name: string;
    trace_id: string;
    start_time?: number;
    end_time?: number;
    hint_ts?: number;
    after_start_time?: string;
    after_span_id?: string;
  }) => {
    const params = new URLSearchParams();
    if (start_time != null) params.set("start_time", String(start_time));
    if (end_time != null) params.set("end_time", String(end_time));
    if (hint_ts != null) params.set("hint_ts", String(hint_ts));
    if (after_start_time != null) params.set("after_start_time", after_start_time);
    if (after_span_id != null) params.set("after_span_id", after_span_id);
    const query = params.toString();
    const url = `/api/${org_identifier}/${stream_name}/traces/${encodeURIComponent(trace_id)}/details${query ? `?${query}` : ""}`;
    return http().get(url);
  },
  /** Which stream holds each trace id, and the time range it actually ran in. */
  get_trace_time_ranges: ({
    org_identifier,
    trace_ids,
    start_time,
    end_time,
    hint_ts,
    streams,
    signal,
  }: TraceTimeRangeOptions) => {
    const params = new URLSearchParams({ trace_id: trace_ids.join(",") });
    if (start_time != null && end_time != null) {
      params.set("start_time", String(start_time));
      params.set("end_time", String(end_time));
    }
    if (hint_ts != null) params.set("hint_ts", String(hint_ts));
    if (streams?.length) params.set("streams", streams.join(","));
    const url = `/api/${org_identifier}/traces/time_range?${params.toString()}`;
    return signal
      ? http().get<OrgTraceTimeRangeResponse>(url, { signal })
      : http().get<OrgTraceTimeRangeResponse>(url);
  },
  getTraceDAG: (
    org_identifier: string,
    stream_name: string,
    trace_id: string,
    start_time: number,
    end_time: number,
  ) => {
    const url = `/api/${org_identifier}/${stream_name}/traces/${trace_id}/dag?start_time=${start_time}&end_time=${end_time}`;
    return http().get(url);
  },
  partition: ({
    org_identifier,
    query,
    page_type = "logs",
    traceparent,
    enable_align_histogram,
  }: {
    org_identifier: string;
    query: any;
    page_type: string;
    traceparent: string;
    enable_align_histogram: boolean;
  }) => {
    // const url = `/api/${org_identifier}/_search_partition?type=${page_type}`;

    let url = `/api/${org_identifier}/_search_partition?type=${page_type}&enable_align_histogram=${enable_align_histogram}`;
    if (typeof query.sql != "string") {
      // this condition will be true for multi-stream search non-sql mode.
      url = `/api/${org_identifier}/_search_partition_multi?type=${page_type}&enable_align_histogram=true`;
    }

    return http({
      headers: { traceparent },
    }).post(url, query);
  },
  get_running_queries: (org_identifier: string) => {
    const url = `/api/${org_identifier}/query_manager/status`;
    return http().get(url);
  },
  delete_running_queries: (org_identifier: string, traceIDs: string[]) =>
    search.cancel_running_queries(
      org_identifier,
      traceIDs.map((trace_id) => ({ trace_id, org_id: org_identifier })),
    ),
  cancel_running_queries: (
    org_identifier: string,
    queries: { trace_id: string; org_id: string }[],
  ) => {
    if (!hasQueryManager()) return Promise.reject(new Error("Query manager is not available"));
    const url = `/api/${org_identifier}/query_manager/cancel`;
    return http().put(url, queries);
  },
  get_regions: () => {
    const url = `/api/clusters`;
    return http().get(url);
  },
  /** A null/empty stream_type defaults to "logs"; a falsy stream_name is omitted, scoping history to all streams of that type. */
  get_history: (
    org_identifier: string,
    startTime = null,
    endTime = null,
    stream_type: string | null = null,
    stream_name: string | null = null,
  ) => {
    const payload: any = {
      stream_type: stream_type || "logs",
      org_identifier,
      user_email: null,
    };
    // Add startTime and endTime to the payload if provided
    if (startTime) {
      payload.start_time = startTime;
    }

    if (endTime) {
      payload.end_time = endTime;
    }

    if (stream_name) {
      payload.stream_name = stream_name;
    }

    return http().post(
      `/api/${org_identifier}/_search_history`,
      payload, // Send the payload as the request body
    );
  },
  schedule_search: (
    {
      org_identifier,
      query,
      page_type = "logs",
      traceparent,
    }: {
      org_identifier: string;
      query: any;
      page_type: string;
      traceparent?: string;
    },
    search_type: string = "ui",
  ) => {
    if (!traceparent) traceparent = generateTraceContext()?.traceparent;
    const use_cache: boolean =
      (window as any).use_cache !== undefined ? (window as any).use_cache : true;
    const url = `/api/${org_identifier}/search_jobs?type=${page_type}&search_type=${search_type}&use_cache=${use_cache}`;
    return http({ headers: { traceparent } })
      .post(url, query)
      .then((res) => {
        analytics.track("search_job_created", { stream_type: page_type });
        return res;
      });
  },
  cancel_scheduled_search: ({
    org_identifier,
    jobId,
    traceparent,
  }: {
    org_identifier: string;
    jobId: string;
    traceparent?: string;
  }) => {
    if (!traceparent) traceparent = generateTraceContext()?.traceparent;
    const url = `/api/${org_identifier}/search_jobs/${jobId}/cancel`;
    return http({ headers: { traceparent } }).post(url);
  },
  retry_scheduled_search: ({
    org_identifier,
    jobId,
    traceparent,
  }: {
    org_identifier: string;
    jobId: string;
    traceparent?: string;
  }) => {
    if (!traceparent) traceparent = generateTraceContext()?.traceparent;
    const url = `/api/${org_identifier}/search_jobs/${jobId}/retry`;
    return http({ headers: { traceparent } }).post(url);
  },
  delete_scheduled_search: ({
    org_identifier,
    jobId,
    traceparent,
  }: {
    org_identifier: string;
    jobId: string;
    traceparent?: string;
  }) => {
    if (!traceparent) traceparent = generateTraceContext()?.traceparent;
    const url = `/api/${org_identifier}/search_jobs/${jobId}`;
    return http({ headers: { traceparent } }).delete(url);
  },
  get_scheduled_search_list: (
    {
      org_identifier,
      page_type = "logs",
      traceparent,
    }: {
      org_identifier: string;
      page_type: string;
      traceparent?: string;
    },
    search_type: string = "ui",
  ) => {
    if (!traceparent) traceparent = generateTraceContext()?.traceparent;
    const use_cache: boolean =
      (window as any).use_cache !== undefined ? (window as any).use_cache : true;
    const url = `/api/${org_identifier}/search_jobs?type=${page_type}&search_type=${search_type}&use_cache=${use_cache}`;
    return http({ headers: { traceparent } }).get(url);
  },
  get_scheduled_search_result: (
    {
      org_identifier,
      page_type = "logs",
      jobId,
      traceparent,
      query,
    }: {
      org_identifier: string;
      jobId: string;
      page_type: string;
      traceparent?: string;
      query: any;
    },
    search_type: string = "ui",
  ) => {
    if (!traceparent) traceparent = generateTraceContext()?.traceparent;
    const { size, from } = query.query;
    const use_cache: boolean =
      (window as any).use_cache !== undefined ? (window as any).use_cache : true;
    let url = `/api/${org_identifier}/search_jobs/${jobId}/result?type=${page_type}&search_type=${search_type}&use_cache=${use_cache}`;
    url += `&size=${size}&from=${from}`;

    return http({ headers: { traceparent } }).get(url);
  },
  get_search_profile: (
    org_identifier: string,
    trace_id: string,
    start_time?: number,
    end_time?: number,
  ) => {
    let url = `/api/${org_identifier}/search/profile?trace_id=${trace_id}`;
    if (start_time) url += `&start_time=${start_time}`;
    if (end_time) url += `&end_time=${end_time}`;
    return http().get(url);
  },
};

export default search;
