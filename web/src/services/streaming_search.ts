import { generateTraceContext } from "@/utils/zincutils";
import http from "./http";
import { hasQueryManager } from "@/utils/queryManager";

const stream = {
  // Start a streaming search request
  search: ({
    org_identifier,
    query,
    page_type = "logs",
    search_type = "ui",
    traceId,
    clear_cache = false,
    signal,
  }: {
    org_identifier: string;
    query: any;
    page_type: string;
    search_type?: string;
    traceId?: string;
    clear_cache?: boolean;
    signal?: AbortSignal;
  }) => {
    const trace = generateTraceContext();
    traceId ||= trace.traceId;

    const use_cache: boolean =
      (window as any).use_cache !== undefined ? (window as any).use_cache : true;

    const url = `/api/${org_identifier}/_search_stream?type=${page_type}&search_type=${search_type}&use_cache=${use_cache}&trace_id=${traceId}&clear_cache=${clear_cache}`;
    // The server takes the trace id (used by cancel) only from a header, not from `trace_id=`.
    const client = http({ headers: { traceparent: `00-${traceId}-${trace.spanId}-01` } });
    return signal ? client.post(url, query, { signal }) : client.post(url, query);
  },

  // Cancel an ongoing HTTP/2 stream
  cancelStream: async ({
    org_identifier,
    traceId,
  }: {
    org_identifier: string;
    traceId: string;
  }) => {
    if (!hasQueryManager()) throw new Error("Query manager is not available");
    const url = `/api/${org_identifier}/query_manager/cancel`;
    return http().put(url, [{ trace_id: traceId, org_id: org_identifier }]);
  },
};

export default stream;
