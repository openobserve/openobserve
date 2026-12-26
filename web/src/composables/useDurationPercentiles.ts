// Copyright 2026 OpenObserve Inc.

import { ref } from "vue";
import type { TranslateFn } from "@/types/i18n";
import store from "@/stores";
import { b64EncodeUnicode, generateTraceContext } from "@/utils/zincutils";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { rewriteWhereLiterals, type LiteralNode } from "@/utils/traces/sqlLiteralRewrite";

export interface DurationPercentiles {
  p25: number | null;
  p50: number | null;
  p75: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

const percentilesOf = (row: Partial<DurationPercentiles>): DurationPercentiles => ({
  p25: row.p25 ?? null,
  p50: row.p50 ?? null,
  p75: row.p75 ?? null,
  p95: row.p95 ?? null,
  p99: row.p99 ?? null,
  max: row.max ?? null,
});

export interface FetchPercentilesPayload {
  streamName: string;
  startTime: number;
  endTime: number;
  whereClause?: string;
}

const DURATION_UNIT_MULTIPLIERS: Record<string, number> = {
  us: 1,
  ms: 1_000,
  s: 1_000_000,
  m: 60 * 1_000_000,
};

/** Maps every accepted unit spelling to a canonical key in DURATION_UNIT_MULTIPLIERS. */
const UNIT_ALIASES: Record<string, string> = {
  // Microseconds
  us: "us",
  µs: "us",
  usec: "us",
  usecs: "us",
  microsecond: "us",
  microseconds: "us",
  micros: "us",
  // Milliseconds
  ms: "ms",
  msec: "ms",
  msecs: "ms",
  millisecond: "ms",
  milliseconds: "ms",
  millis: "ms",
  // Seconds
  s: "s",
  sec: "s",
  secs: "s",
  second: "s",
  seconds: "s",
  // Minutes
  m: "m",
  min: "m",
  mins: "m",
  minute: "m",
  minutes: "m",
};

export type ParseDurationResult = string | { error: string };

/** Rewrites quoted duration literals (e.g. '1.5 ms') in a WHERE clause to microseconds via the SQL AST. */
export const parseDurationWhereClause = (
  whereClause: string,
  parser: any,
  streamName: string = "x",
): ParseDurationResult => {
  if (!parser || !whereClause.trim()) return whereClause;

  try {
    let unknownUnit: string | null = null;

    const result = rewriteWhereLiterals(whereClause, parser, streamName, (where) => {
      const replacements = new Map<LiteralNode, string>();

      const convert = (strNode: any) => {
        if (unknownUnit) return;
        if (strNode?.type !== "single_quote_string" && strNode?.type !== "string") return;
        const strVal = String(strNode.value).trim();
        // Allow optional whitespace between number and unit; unit may be multi-char.
        const match = strVal.match(/^(\d+(?:\.\d+)?)\s*([a-zµ]+)$/i);
        if (!match) return;
        const rawUnit = match[2].toLowerCase();
        const canonicalUnit = UNIT_ALIASES[rawUnit];
        if (!canonicalUnit) {
          unknownUnit = rawUnit;
          return;
        }
        const num = parseFloat(match[1]);
        const us = Math.round(num * (DURATION_UNIT_MULTIPLIERS[canonicalUnit] ?? 1));
        replacements.set(strNode, String(us));
      };

      const processNode = (node: any) => {
        if (!node || node.type !== "binary_expr" || unknownUnit) return;

        if (node.left?.column === "duration" || node.left?.column?.expr?.value === "duration") {
          if (node.right?.type === "expr_list" && Array.isArray(node.right.value)) {
            node.right.value.forEach(convert);
          } else {
            convert(node.right);
          }
        }

        processNode(node.left);
        processNode(node.right);
      };

      processNode(where);
      return replacements;
    });

    if (unknownUnit !== null) {
      return { error: `Unknown duration unit: "${unknownUnit}"` };
    }
    return result ?? whereClause;
  } catch {
    return whereClause;
  }
};

/**
 * Fetches P25/P50/P75/P95/P99 percentile values for the duration field
 * using a single aggregation SQL query against the traces stream.
 *
 * Values are returned in raw microseconds (µs), matching how duration is
 * stored in the stream. Formatting for display is the caller's responsibility.
 */
const useDurationPercentiles = (t: TranslateFn) => {
  const { fetchQueryDataWithHttpStream, cancelStreamQueryBasedOnRequestId } = useHttpStreaming();

  const percentiles = ref<DurationPercentiles>(percentilesOf({}));
  const isLoading = ref(false);
  const errMsg = ref("");

  let currentTraceId: string | null = null;
  // Set while the numbers shown are a part of a request that has not ended.
  let showsPart = false;

  /** Percentiles already shown stay until the whole request ends; `onLoaded` runs only if it succeeds. */
  const fetchPercentiles = (payload: FetchPercentilesPayload, onLoaded?: () => void) => {
    const orgId = store.state.selectedOrganization.identifier;

    if (currentTraceId) {
      cancelStreamQueryBasedOnRequestId({
        trace_id: currentTraceId,
        org_id: orgId,
      });
      currentTraceId = null;
    }

    isLoading.value = true;
    errMsg.value = "";
    const keepShown = Object.values(percentiles.value).some((value) => value !== null);
    let loaded = percentilesOf({});

    const { traceId } = generateTraceContext();
    currentTraceId = traceId;

    const where = payload.whereClause?.trim() ? ` WHERE ${payload.whereClause.trim()}` : "";
    const sql =
      `SELECT approx_percentile_cont(duration, 0.25) as p25,` +
      ` approx_percentile_cont(duration, 0.50) as p50,` +
      ` approx_percentile_cont(duration, 0.75) as p75,` +
      ` approx_percentile_cont(duration, 0.95) as p95,` +
      ` approx_percentile_cont(duration, 0.99) as p99,` +
      ` max(duration) as max` +
      ` FROM "${payload.streamName}"${where}`;

    fetchQueryDataWithHttpStream(
      {
        queryReq: {
          query: {
            sql: b64EncodeUnicode(sql),
            start_time: payload.startTime,
            end_time: payload.endTime,
            from: 0,
            size: 10,
          },
          encoding: "base64",
        },
        type: "search",
        traceId,
        org_id: orgId,
        pageType: "traces",
        searchType: "ui",
      },
      {
        data: (_p: any, response: any) => {
          if (currentTraceId !== traceId) return;
          if (
            response.type !== "search_response_hits" &&
            response.type !== "search_response_metadata"
          ) {
            return;
          }
          const [row] = response.content?.results?.hits ?? [];
          if (!row) return;
          loaded = percentilesOf(row);
          if (keepShown) return;
          percentiles.value = loaded;
          showsPart = true;
        },
        error: () => {
          if (currentTraceId !== traceId) return;
          errMsg.value = t("traces.failedToLoadPercentiles");
          isLoading.value = false;
          currentTraceId = null;
        },
        complete: () => {
          if (currentTraceId !== traceId) return;
          percentiles.value = loaded;
          showsPart = false;
          isLoading.value = false;
          currentTraceId = null;
          onLoaded?.();
        },
        reset: () => {
          // no-op — percentile fetches are not retriable via reset
        },
      },
    );
  };

  const cancelFetch = () => {
    const orgId = store.state.selectedOrganization.identifier;
    if (currentTraceId) {
      cancelStreamQueryBasedOnRequestId({
        trace_id: currentTraceId,
        org_id: orgId,
      });
      currentTraceId = null;
    }
    if (showsPart) percentiles.value = percentilesOf({});
    showsPart = false;
    isLoading.value = false;
  };

  return { percentiles, isLoading, errMsg, fetchPercentiles, cancelFetch };
};

export default useDurationPercentiles;
